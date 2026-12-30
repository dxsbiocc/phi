import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync
} from 'node:fs'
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
const MAX_WRAPPER_CATALOG_CACHE_ROOTS = 16

interface FileStatStamp {
  readonly ino: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly size: number
}

interface CachedWrapperDirRecord {
  readonly dirStamp: FileStatStamp
  readonly markerStamp: FileStatStamp | null
  readonly manifestStamp: FileStatStamp | null
  readonly entry: WrapperCatalogEntry | undefined
  validatedAtMs: number
}

const DIRECT_STAT_BURST_TTL_MS = 25

interface CachedWrapperCatalogSnapshot {
  readonly treeSignature: string
  readonly dirRecords: ReadonlyMap<string, CachedWrapperDirRecord>
  readonly entries: readonly WrapperCatalogEntry[]
  readonly bundledEntries: readonly WrapperCatalogEntry[]
  readonly byIdVersion: ReadonlyMap<string, WrapperCatalogEntry>
}

const MAX_DIRECT_WRAPPER_DIR_CACHE = 256
const wrapperCatalogCacheByRoot = new Map<string, CachedWrapperCatalogSnapshot>()
const directWrapperDirCache = new Map<string, CachedWrapperDirRecord>()

export function invalidateWrapperCatalogCache(agentDir?: string): void {
  if (!agentDir) {
    wrapperCatalogCacheByRoot.clear()
    directWrapperDirCache.clear()
    return
  }
  const root = getInstalledWrappersDir(agentDir)
  wrapperCatalogCacheByRoot.delete(root)
  const prefix = `${root}/`
  const winPrefix = `${root}\\`
  for (const dir of directWrapperDirCache.keys()) {
    if (dir === root || dir.startsWith(prefix) || dir.startsWith(winPrefix)) {
      directWrapperDirCache.delete(dir)
    }
  }
}

function readFileStatStamp(targetPath: string): FileStatStamp | null {
  try {
    const st = statSync(targetPath)
    return { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size }
  } catch {
    return null
  }
}

function sameFileStatStamp(a: FileStatStamp | null, b: FileStatStamp | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size
}

function cloneCatalogEntry(entry: WrapperCatalogEntry): WrapperCatalogEntry {
  return { ...entry }
}

function ensureDir(path: string): void {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true })
  }
}

function installedDirFor(
  manifest: Pick<WrapperManifest, 'id' | 'version'>,
  agentDir: string
): string {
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
  for (const dir of findManifestDirs(getInstalledWrappersDir(agentDir)).dirs) {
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
  invalidateWrapperCatalogCache(agentDir)
  const icon = findResourceIcon(installedPath)
  return { manifest, trustTier: 'custom', installedPath, installedAt, ...(icon ? { icon } : {}) }
}

function findManifestDirs(root: string): { dirs: string[]; treeSignature: string } {
  const rootStamp = readFileStatStamp(root)
  if (!rootStamp) return { dirs: [], treeSignature: 'missing' }
  const found: string[] = []
  const sigParts: string[] = [`${root}:${rootStamp.ino}:${rootStamp.mtimeMs}:${rootStamp.ctimeMs}`]

  const walk = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i]!.name === MANIFEST_FILE) {
        found.push(dir)
        return
      }
    }
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!
      if (entry.isDirectory()) {
        const sub = join(dir, entry.name)
        const st = readFileStatStamp(sub)
        if (st) {
          sigParts.push(`${sub}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}`)
          walk(sub)
        }
      }
    }
  }
  walk(root)
  return { dirs: found, treeSignature: sigParts.join('\n') }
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

function rememberDirectWrapperDirRecord(dir: string, record: CachedWrapperDirRecord): void {
  directWrapperDirCache.delete(dir)
  directWrapperDirCache.set(dir, record)
  if (directWrapperDirCache.size > MAX_DIRECT_WRAPPER_DIR_CACHE) {
    const oldest = directWrapperDirCache.keys().next().value
    if (oldest !== undefined) directWrapperDirCache.delete(oldest)
  }
}

function loadOrReuseWrapperDirRecord(
  dir: string,
  prev: CachedWrapperDirRecord | undefined
): { record: CachedWrapperDirRecord; reused: boolean } | null {
  const now = Date.now()
  if (prev && now - prev.validatedAtMs < DIRECT_STAT_BURST_TTL_MS) {
    return { record: prev, reused: true }
  }
  const dirStamp = readFileStatStamp(dir)
  if (!dirStamp) {
    directWrapperDirCache.delete(dir)
    return null
  }
  const markerStamp = readFileStatStamp(join(dir, SOURCE_MARKER_FILE))
  const manifestStamp = readFileStatStamp(join(dir, MANIFEST_FILE))
  if (
    prev &&
    sameFileStatStamp(prev.dirStamp, dirStamp) &&
    sameFileStatStamp(prev.markerStamp, markerStamp) &&
    sameFileStatStamp(prev.manifestStamp, manifestStamp)
  ) {
    prev.validatedAtMs = now
    rememberDirectWrapperDirRecord(dir, prev)
    return { record: prev, reused: true }
  }
  const record: CachedWrapperDirRecord = {
    dirStamp,
    markerStamp,
    manifestStamp,
    entry: markerStamp && manifestStamp ? loadCatalogEntryFromDir(dir) : undefined,
    validatedAtMs: now
  }
  rememberDirectWrapperDirRecord(dir, record)
  return { record, reused: false }
}

function readCachedWrapperCatalogSnapshot(agentDir: string): CachedWrapperCatalogSnapshot {
  const root = getInstalledWrappersDir(agentDir)
  const existing = wrapperCatalogCacheByRoot.get(root)
  const { dirs, treeSignature } = findManifestDirs(root)

  const dirRecords = new Map<string, CachedWrapperDirRecord>()
  const entries: WrapperCatalogEntry[] = []
  const bundledEntries: WrapperCatalogEntry[] = []
  const byIdVersion = new Map<string, WrapperCatalogEntry>()
  let allReusedFromExisting =
    existing !== undefined &&
    existing.treeSignature === treeSignature &&
    existing.dirRecords.size === dirs.length

  for (let i = 0; i < dirs.length; i += 1) {
    const dir = dirs[i]!
    const prevFromExisting = existing?.dirRecords.get(dir)
    const loaded = loadOrReuseWrapperDirRecord(
      dir,
      prevFromExisting ?? directWrapperDirCache.get(dir)
    )
    if (!loaded) {
      allReusedFromExisting = false
      continue
    }
    if (!prevFromExisting || !loaded.reused) {
      allReusedFromExisting = false
    }
    dirRecords.set(dir, loaded.record)
    const entry = loaded.record.entry
    if (!entry) continue
    entries.push(entry)
    if (entry.trustTier === 'bundled') bundledEntries.push(entry)
    const key = `${entry.manifest.id}\0${entry.manifest.version}`
    if (!byIdVersion.has(key)) byIdVersion.set(key, entry)
  }

  if (allReusedFromExisting && existing) {
    return existing
  }

  const snapshot: CachedWrapperCatalogSnapshot = {
    treeSignature,
    dirRecords,
    entries,
    bundledEntries,
    byIdVersion
  }
  wrapperCatalogCacheByRoot.delete(root)
  wrapperCatalogCacheByRoot.set(root, snapshot)
  if (wrapperCatalogCacheByRoot.size > MAX_WRAPPER_CATALOG_CACHE_ROOTS) {
    const oldest = wrapperCatalogCacheByRoot.keys().next().value
    if (oldest !== undefined) wrapperCatalogCacheByRoot.delete(oldest)
  }
  return snapshot
}

/** Lists every installed wrapper (bundled and custom) with stat-stamped YAML/schema memoization. */
export function listWrapperCatalog(agentDir = getPhiAgentDir()): WrapperCatalogEntry[] {
  return readCachedWrapperCatalogSnapshot(agentDir).entries.map(cloneCatalogEntry)
}

export function findWrapperCatalogEntry(
  canonicalId: string,
  version: string,
  agentDir = getPhiAgentDir()
): WrapperCatalogEntry | undefined {
  const root = getInstalledWrappersDir(agentDir)
  const existing = wrapperCatalogCacheByRoot.get(root)
  const directDir = installedDirFor({ id: canonicalId, version }, agentDir)
  const directLoaded = loadOrReuseWrapperDirRecord(
    directDir,
    existing?.dirRecords.get(directDir) ?? directWrapperDirCache.get(directDir)
  )
  if (
    directLoaded?.record.entry &&
    directLoaded.record.entry.manifest.id === canonicalId &&
    directLoaded.record.entry.manifest.version === version
  ) {
    return cloneCatalogEntry(directLoaded.record.entry)
  }
  const hit = readCachedWrapperCatalogSnapshot(agentDir).byIdVersion.get(
    `${canonicalId}\0${version}`
  )
  return hit ? cloneCatalogEntry(hit) : undefined
}

/**
 * Wrappers eligible to become default agent tools (see technical design's
 * Agent Tool Registration): `bundled` only. `custom` wrappers always require
 * explicit user allowance and are never returned here.
 */
export function listDefaultAgentToolWrappers(agentDir = getPhiAgentDir()): WrapperCatalogEntry[] {
  return readCachedWrapperCatalogSnapshot(agentDir).bundledEntries.map(cloneCatalogEntry)
}
