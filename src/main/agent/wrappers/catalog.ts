import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { stringify as stringifyYaml } from 'yaml'

import { getPhiAgentDir } from '../runtime-paths'
import { findResourceIcon } from '../resource-icons'
import { getWrapperCustomDir } from '../packages/wrapper-tree'
import { getInstalledWrappersDir } from './store'
import { parseWrapperManifest } from './manifest'
import type { WrapperManifest } from './manifest-types'
import type { WrapperTrustTier } from './types'
import type { WrapperCatalogEntry } from '../../../shared/wrapperCatalogTypes'
import { isRecord } from '../../../shared/guards'

export type { WrapperCatalogEntry } from '../../../shared/wrapperCatalogTypes'

/**
 * Sidecar file recording how a wrapper got onto disk — bundled (shipped with
 * the app) or custom (a user-provided dev path). This, not anything inside
 * `wrapper.yaml` itself, is what trust tier resolution reads. See technical
 * design's "Trust And Registry": a manifest's own `verification:` block is
 * never trusted as a self-report.
 */
interface WrapperSourceMarker {
  trustTier: WrapperTrustTier
  installedAt: string
  /** Only set for `custom` wrappers — the local folder the user pointed at. */
  sourcePath?: string
}

const SOURCE_MARKER_FILE = '.source.json'
const MANIFEST_FILE = 'wrapper.yaml'

function ensureDir(path: string): void {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true })
  }
}

function installedDirFor(manifest: Pick<WrapperManifest, 'id' | 'version'>, agentDir: string): string {
  return join(getInstalledWrappersDir(agentDir), ...manifest.id.split('/'), manifest.version)
}

function writeSourceMarker(installedPath: string, marker: WrapperSourceMarker): void {
  writeFileSync(
    join(installedPath, SOURCE_MARKER_FILE),
    `${JSON.stringify(marker, null, 2)}\n`,
    'utf-8'
  )
}

function readSourceMarker(installedPath: string): WrapperSourceMarker | undefined {
  const path = join(installedPath, SOURCE_MARKER_FILE)
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as WrapperSourceMarker
  } catch {
    return undefined
  }
}

/**
 * Copies every file in `sourceDir` into `installedPath` — not just
 * `wrapper.yaml`. Real pipeline code (`main.nf`, `workflows/`, `conf/`,
 * etc.) has to physically exist under `installedPath` for anything to
 * actually execute: `executor-nextflow.ts` resolves `engine.entrypoint`
 * relative to it, and the remote submit orchestrators upload its entire
 * contents (`uploadWrapperBundle`). Both bundled and custom installs used
 * to write only `wrapper.yaml` — invisible until now because the only
 * wrapper ever exercised (the fastq-qc demo fixture) never shipped a real
 * `main.nf` to begin with, so nothing ever needed the rest of the tree.
 * `.git` is excluded — a custom wrapper's source directory pointing at a
 * real git checkout shouldn't drag its whole history into `installed/`.
 */
function copyWrapperSourceTree(sourceDir: string, installedPath: string): void {
  cpSync(sourceDir, installedPath, {
    recursive: true,
    filter: (src) => !src.split(/[\\/]/).includes('.git')
  })
}

function loadManifestFromDir(dir: string): WrapperManifest {
  const manifestPath = join(dir, MANIFEST_FILE)
  if (!existsSync(manifestPath)) {
    throw new Error(`wrapper.yaml not found: ${manifestPath}`)
  }
  const result = parseWrapperManifest(readFileSync(manifestPath, 'utf-8'))
  if (!result.valid || !result.manifest) {
    throw new Error(
      `wrapper.yaml validation failed (${manifestPath}):\n${result.errors.join('\n')}`
    )
  }
  return result.manifest
}

export { startLegacyBundledCleanup } from './legacy-bundled-cleanup'

/** Preserve user-authored legacy wrappers without installing the bundled catalogue. */
export function migrateLegacyCustomWrappers(agentDir: string): string[] {
  const migrated: string[] = []
  for (const dir of findManifestDirs(getInstalledWrappersDir(agentDir))) {
    const marker = readSourceMarker(dir)
    if (marker?.trustTier !== 'custom') continue
    let manifest: WrapperManifest
    try {
      manifest = loadManifestFromDir(dir)
    } catch {
      continue
    }
    const provider = manifest.id.split('/')[0]
    const name = manifest.shortId
    if (
      !provider ||
      !/^[a-z][a-z0-9-]*$/.test(provider) ||
      !/^[a-z][a-z0-9-]*$/.test(name) ||
      manifest.engine.entrypoint !== 'main.nf' ||
      !manifest.outputs.some((output) => output.primary === true)
    ) {
      continue
    }
    const componentDir = join(getWrapperCustomDir(agentDir), 'modules', provider, name)
    const wrapperDir = join(componentDir, 'wrapper')
    if (existsSync(wrapperDir)) continue
    ensureDir(componentDir)
    cpSync(dir, wrapperDir, {
      recursive: true,
      errorOnExist: true,
      filter: (source) => !['.source.json', 'wrapper.yaml'].includes(basename(source))
    })
    const schema = manifest.parameters.schema
    const properties = isRecord(schema.properties) ? schema.properties : {}
    const required = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((value): value is string => typeof value === 'string')
        : []
    )
    const params: Record<string, Record<string, unknown>> = {}
    const defaults: Record<string, unknown> = {}
    for (const input of manifest.inputs) {
      params[input.id] = {
        kind: 'input',
        type: input.type,
        required: input.required
      }
    }
    for (const [id, value] of Object.entries(properties)) {
      if (!isRecord(value) || !/^[a-z][a-z0-9_]*$/.test(id)) continue
      const numeric = value.type === 'integer' || value.type === 'number'
      params[id] = {
        kind: params[id]?.kind ?? 'option',
        type: typeof value.type === 'string' && value.type ? value.type : 'string',
        required: required.has(id) || params[id]?.required === true,
        ...(typeof value.description === 'string' ? { description: value.description } : {}),
        ...(numeric && typeof value.minimum === 'number' ? { minimum: value.minimum } : {}),
        ...(numeric && typeof value.maximum === 'number' ? { maximum: value.maximum } : {}),
        ...(Array.isArray(value.enum) && value.enum.every((item) => typeof item === 'string')
          ? { enum: value.enum }
          : {})
      }
      if (Object.hasOwn(value, 'default')) defaults[id] = value.default
    }
    const outputs = Object.fromEntries(
      manifest.outputs.map((output) => [
        output.id,
        {
          type: output.type,
          path: output.path,
          ...(output.primary === true ? { primary: true } : {})
        }
      ])
    )
    writeFileSync(
      join(wrapperDir, 'wrapper.yaml'),
      stringifyYaml({
        id: `${provider}/modules/${name}`,
        name: manifest.name,
        summary: manifest.summary,
        params,
        outputs
      }),
      'utf8'
    )
    writeFileSync(join(wrapperDir, 'params.json'), `${JSON.stringify(defaults, null, 2)}\n`, 'utf8')
    migrated.push(manifest.id)
  }
  return migrated.sort()
}

/**
 * Parses and installs a wrapper from a local directory as `custom`. Never
 * registers as a default agent tool — see technical design's Agent Tool
 * Registration.
 */
export function addCustomWrapper(
  sourceDir: string,
  agentDir = getPhiAgentDir()
): WrapperCatalogEntry {
  const manifest = loadManifestFromDir(sourceDir)
  const installedPath = installedDirFor(manifest, agentDir)
  ensureDir(installedPath)
  copyWrapperSourceTree(sourceDir, installedPath)
  const installedAt = new Date().toISOString()
  writeSourceMarker(installedPath, { trustTier: 'custom', installedAt, sourcePath: sourceDir })
  const icon = findResourceIcon(installedPath)
  return { manifest, trustTier: 'custom', installedPath, installedAt, ...(icon ? { icon } : {}) }
}

function findManifestDirs(root: string): string[] {
  if (!existsSync(root)) return []
  const found: string[] = []
  const walk = (dir: string): void => {
    if (existsSync(join(dir, MANIFEST_FILE))) {
      found.push(dir)
      return
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(join(dir, entry.name))
      }
    }
  }
  walk(root)
  return found
}

function loadCatalogEntryFromDir(dir: string): WrapperCatalogEntry | undefined {
  const marker = readSourceMarker(dir)
  if (!marker) return undefined
  try {
    const manifest = loadManifestFromDir(dir)
    const icon = findResourceIcon(dir)
    return {
      manifest,
      trustTier: marker.trustTier,
      installedPath: dir,
      installedAt: marker.installedAt,
      ...(icon ? { icon } : {})
    }
  } catch {
    return undefined
  }
}

/** Lists every installed wrapper (bundled and custom) by scanning `installed/` for `wrapper.yaml` files. */
export function listWrapperCatalog(agentDir = getPhiAgentDir()): WrapperCatalogEntry[] {
  const root = getInstalledWrappersDir(agentDir)
  return findManifestDirs(root)
    .map((dir) => loadCatalogEntryFromDir(dir))
    .filter((entry): entry is WrapperCatalogEntry => entry !== undefined)
}

export function findWrapperCatalogEntry(
  canonicalId: string,
  version: string,
  agentDir = getPhiAgentDir()
): WrapperCatalogEntry | undefined {
  const directDir = installedDirFor({ id: canonicalId, version }, agentDir)
  if (existsSync(join(directDir, MANIFEST_FILE))) {
    const direct = loadCatalogEntryFromDir(directDir)
    if (direct && direct.manifest.id === canonicalId && direct.manifest.version === version) {
      return direct
    }
  }
  return listWrapperCatalog(agentDir).find(
    (entry) => entry.manifest.id === canonicalId && entry.manifest.version === version
  )
}

/**
 * Wrappers eligible to become default agent tools (see technical design's
 * Agent Tool Registration): `bundled` only. `custom` wrappers always require
 * explicit user allowance and are never returned here.
 */
export function listDefaultAgentToolWrappers(agentDir = getPhiAgentDir()): WrapperCatalogEntry[] {
  return listWrapperCatalog(agentDir).filter((entry) => entry.trustTier === 'bundled')
}
