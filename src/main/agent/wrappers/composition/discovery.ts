import { declaresResearchQc } from './research-qc'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'

import type { WrapperCompositionCatalogItem } from '../../../../shared/wrapperCompositionManifestTypes'
import { getEnablementPath, getEnablementSnapshot } from '../../enablement'
import { getPhiAgentDir } from '../../runtime-paths'
import { resolveCuratedResourceIcon } from '../../curated-icons'
import { findResourceIcon } from '../../resource-icons'
import type { ResourceIconRef } from '../../../../shared/resourceIconTypes'
import {
  readWrapperTreeRegistry,
  wrapperTreeDir,
  wrapperTreeRegistryPath
} from '../../packages/wrapper-tree'
import { parseWrapperCompositionManifest, type WrapperCompositionManifest } from './manifest'
import type { WrapperModuleDetails } from '../../../../shared/wrapperModuleDetailsTypes'
import { readModuleDetails, readWrapperDag, type ReadComponentFile } from './module-files'

/**
 * Discovery for the agent-composition wrapper layout — see
 * resources/skills/create-wrapper/references/guide.md section 4: scan
 * `modules/**\/wrapper/wrapper.yaml` and `subworkflows/**\/wrapper/wrapper.yaml`
 * under the assembled installed tree, plus the same layout under
 * `wrappers/custom/` for user-authored wrappers. Package ownership and
 * enablement come from `wrappers/tree.json`.
 *
 * Extended with a third root, `workflows/**\/wrapper/wrapper.yaml`, beyond
 * what the design doc's own scan targets list — for a *complete* pipeline
 * (e.g. `workflows/nf-core/rnaseq/`), not a single module/subworkflow. A
 * full nf-core pipeline is self-contained (its own vendored `modules/`/
 * `subworkflows/`, `nextflow_schema.json`, `conf/*.config`) rather than
 * something to hand-decompose into our modules/subworkflows tiers, so it
 * gets the same `wrapper/` adapter convention at its own third tier,
 * matching nf-core's own modules/subworkflows/workflows repo layout.
 */

export interface WrapperCompositionEntry {
  manifest: WrapperCompositionManifest
  /** The `wrapper/` adapter directory — where main.nf/params.json/wrapper.yaml live. */
  wrapperDir: string
  /** The module/subworkflow's own root directory (wrapperDir's parent). */
  componentDir: string
  /** Bounded module family root, derived from the provider/family layout. */
  familyDir?: string
  /** Tool family name for modules (e.g. `deeptools` from `modules/nf-core/deeptools/plotheatmap`). */
  toolFamily?: string
  /** Stable icon seed shared across every subcommand of a module tool family. */
  familyIconKey?: string
  /** Installed package owner; absent for user-authored wrappers. */
  packageId?: string
  /** Stable identifier for the existing wrapper enablement API. */
  enablementId?: string
  /** Why agent tools must hide this wrapper. */
  hiddenReason?: string
}

const COMPONENT_ROOTS = ['modules', 'subworkflows', 'workflows']
const MAX_SCAN_DEPTH = 6

function findWrapperYamlFiles(rootDir: string): string[] {
  const results: string[] = []

  function walk(dir: string, depth: number): void {
    if (depth > MAX_SCAN_DEPTH) return
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      const full = join(dir, name)
      let stats: ReturnType<typeof statSync>
      try {
        stats = statSync(full)
      } catch {
        continue
      }
      if (stats.isDirectory()) {
        walk(full, depth + 1)
      } else if (name === 'wrapper.yaml' && basename(dir) === 'wrapper') {
        results.push(full)
      }
    }
  }

  walk(rootDir, 0)
  return results
}

export interface WrapperCompositionDiscoveryOptions {
  agentDir?: string
  projectDir?: string
  /** Explicit source tree for tooling/tests that do not run desktop startup installation. */
  sourceRoot?: string
}

interface ScannedCompositionTree {
  agentDir: string
  treeRevision: string
  packagedEntries: WrapperCompositionEntry[]
  customEntries: WrapperCompositionEntry[]
  registry: ReturnType<typeof readWrapperTreeRegistry>
}

interface CachedCatalog {
  agentDir: string
  sourceRoot?: string
  projectDir?: string
  revision?: string
  entries: WrapperCompositionEntry[]
  statusItems?: WrapperCompositionCatalogItem[]
  packageEnabled: Map<string, boolean>
  packageSelected: Set<string>
  packageVersion: Map<string, string>
}

const MAX_SCOPED_CATALOG_CACHE = 32
let cachedScannedTree: ScannedCompositionTree | undefined
let cachedSourceRootCatalog: CachedCatalog | undefined
const cachedCatalogsByScope = new Map<string, CachedCatalog>()

function statStamp(path: string): string {
  try {
    const stat = statSync(path)
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
  } catch {
    return 'missing'
  }
}

function customWrappersRevision(root: string): string {
  if (!existsSync(root)) return 'missing'
  const files = findWrapperYamlFiles(root).sort()
  return files.map((file) => `${file}=${statStamp(file)}`).join(';')
}

function treeScanRevision(agentDir: string): string {
  return `${statStamp(wrapperTreeRegistryPath(agentDir))}|${customWrappersRevision(customWrappersDir(agentDir))}`
}

function catalogRevision(agentDir: string, projectDir?: string): string {
  return `${treeScanRevision(agentDir)}|${statStamp(getEnablementPath(agentDir))}|${projectDir ?? ''}`
}

function customWrappersDir(agentDir: string): string {
  return join(dirname(wrapperTreeRegistryPath(agentDir)), 'custom')
}

function scanCompositionRoot(
  root: string,
  packageByPath?: ReadonlyMap<string, string>
): WrapperCompositionEntry[] {
  const entries: WrapperCompositionEntry[] = []
  for (const componentRoot of COMPONENT_ROOTS) {
    const rootDir = join(root, componentRoot)
    if (!existsSync(rootDir)) continue
    for (const wrapperYamlPath of findWrapperYamlFiles(rootDir)) {
      try {
        const manifest = parseWrapperCompositionManifest(readFileSync(wrapperYamlPath, 'utf-8'))
        const wrapperDir = join(wrapperYamlPath, '..')
        const componentDir = dirname(wrapperDir)
        const familyParts = relative(rootDir, componentDir).split(/[\\/]/)
        const familyDir =
          familyParts.length >= 2 ? join(rootDir, ...familyParts.slice(0, 2)) : undefined
        // Only multi-subcommand module directories (`modules/<provider>/<family>/<subcommand>`)
        // have a parent tool-family folder; flat single-module directories (`modules/local/reference_genome_fetch`)
        // fall back to their normalized package id so sidebar names stay consistent with the catalog.
        const toolFamily =
          componentRoot === 'modules' && familyParts.length >= 3 ? familyParts[1] : undefined
        const familyIconKey =
          componentRoot === 'modules' && familyParts.length >= 2
            ? `module-${familyParts[0]}-${familyParts[1]}`
            : undefined
        const path = relative(root, wrapperYamlPath).split('\\').join('/')
        const packageId = packageByPath?.get(path)
        entries.push({
          manifest,
          wrapperDir,
          componentDir,
          ...(familyDir ? { familyDir } : {}),
          ...(toolFamily ? { toolFamily } : {}),
          ...(familyIconKey ? { familyIconKey } : {}),
          ...(packageId ? { packageId } : {})
        })
      } catch {
        // A malformed wrapper.yaml never blocks discovery of the others.
      }
    }
  }
  return entries
}

function getScannedTree(agentDir: string): ScannedCompositionTree {
  const treeRevision = treeScanRevision(agentDir)
  if (
    cachedScannedTree &&
    cachedScannedTree.agentDir === agentDir &&
    cachedScannedTree.treeRevision === treeRevision
  ) {
    return cachedScannedTree
  }
  const registry = readWrapperTreeRegistry(agentDir)
  const treeRoot = wrapperTreeDir(agentDir)
  const packageByPath = new Map<string, string>()
  for (const [id, state] of Object.entries(registry.packages)) {
    for (const path of state.paths) packageByPath.set(path, id)
  }
  const packagedEntries = scanCompositionRoot(treeRoot, packageByPath)
  const seenIds = new Set(packagedEntries.map((entry) => entry.manifest.id))
  const customEntries = scanCompositionRoot(customWrappersDir(agentDir)).filter(
    (entry) => !seenIds.has(entry.manifest.id)
  )
  cachedScannedTree = {
    agentDir,
    treeRevision,
    packagedEntries,
    customEntries,
    registry
  }
  return cachedScannedTree
}

function loadCatalog(agentDir: string, projectDir?: string): CachedCatalog {
  const { registry, packagedEntries, customEntries } = getScannedTree(agentDir)
  const packageEnabled = new Map<string, boolean>()
  const packageSelected = new Set<string>()
  const packageVersion = new Map<string, string>()
  const enablement = getEnablementSnapshot({ agentDir, ...(projectDir ? { projectDir } : {}) })
  const configured = (id: string): boolean | undefined =>
    enablement.project[`wrapper:${id}`] ?? enablement.global[`wrapper:${id}`]
  for (const [id, state] of Object.entries(registry.packages)) {
    // The former startup installer used this registry for every bundled package.
    // Retain its payloads, but require a user choice before exposing them to tools.
    const wasAutomaticallyInstalled = state.source.registry === 'bundled-wrappers'
    const value = configured(id)
    packageEnabled.set(id, value ?? !wasAutomaticallyInstalled)
    if (value !== undefined || !wasAutomaticallyInstalled) packageSelected.add(id)
    if (state.manifest.version) packageVersion.set(id, state.manifest.version)
  }

  const resolvedDependencies = new Set<string>()
  const enableDependencies = (id: string): void => {
    if (resolvedDependencies.has(id) || packageEnabled.get(id) !== true) return
    resolvedDependencies.add(id)
    for (const dependency of registry.packages[id]?.manifest.dependsOn ?? []) {
      if (dependency.type !== 'wrapper' || !registry.packages[dependency.id]) continue
      packageSelected.add(dependency.id)
      // An explicit dependency override always wins over the selected root.
      if (configured(dependency.id) !== false) packageEnabled.set(dependency.id, true)
      enableDependencies(dependency.id)
    }
  }
  for (const id of packageSelected) enableDependencies(id)

  const reasonCache = new Map<string, string | undefined>()
  const unavailableReason = (id: string, visiting = new Set<string>()): string | undefined => {
    if (reasonCache.has(id)) return reasonCache.get(id)
    if (visiting.has(id)) return `Dependency cycle: ${id}`
    if (packageEnabled.get(id) === false) {
      const reason = `Package ${id} is disabled`
      reasonCache.set(id, reason)
      return reason
    }
    const state = registry.packages[id]
    if (!state) return `Required package ${id} is not installed`
    const nextVisiting = new Set(visiting).add(id)
    for (const dependency of state.manifest.dependsOn ?? []) {
      if (dependency.type !== 'wrapper') continue
      const dependencyReason = unavailableReason(dependency.id, nextVisiting)
      if (!dependencyReason) continue
      const reason = `Dependency ${dependency.id} is unavailable (${dependencyReason})`
      reasonCache.set(id, reason)
      return reason
    }
    reasonCache.set(id, undefined)
    return undefined
  }

  const packaged = packagedEntries.map((entry) => {
    if (!entry.packageId) {
      return { ...entry, hiddenReason: 'Wrapper tree path has no package owner.' }
    }
    const hiddenReason = unavailableReason(entry.packageId)
    return {
      ...entry,
      enablementId: entry.packageId,
      ...(hiddenReason ? { hiddenReason } : {})
    }
  })
  const custom = customEntries.map((entry) => {
    const enablementId = `custom-${createHash('sha256').update(entry.manifest.id).digest('hex').slice(0, 24)}`
    const enabled = configured(enablementId) ?? true
    packageEnabled.set(enablementId, enabled)
    packageSelected.add(enablementId)
    return {
      ...entry,
      enablementId,
      ...(!enabled ? { hiddenReason: `Custom Wrapper ${entry.manifest.name} is disabled` } : {})
    }
  })
  const entries = [...packaged, ...custom].sort((left, right) =>
    left.manifest.id.localeCompare(right.manifest.id)
  )
  return { agentDir, projectDir, entries, packageEnabled, packageSelected, packageVersion }
}

function catalogFor(options: WrapperCompositionDiscoveryOptions = {}): CachedCatalog {
  const agentDir = options.agentDir ?? getPhiAgentDir()
  const sourceRoot = options.sourceRoot
  const projectDir = options.projectDir
  if (sourceRoot) {
    if (
      !cachedSourceRootCatalog ||
      cachedSourceRootCatalog.agentDir !== agentDir ||
      cachedSourceRootCatalog.sourceRoot !== sourceRoot ||
      cachedSourceRootCatalog.projectDir !== projectDir
    ) {
      cachedSourceRootCatalog = {
        agentDir,
        sourceRoot,
        projectDir,
        entries: scanCompositionRoot(sourceRoot).sort((left, right) =>
          left.manifest.id.localeCompare(right.manifest.id)
        ),
        packageEnabled: new Map(),
        packageSelected: new Set(),
        packageVersion: new Map()
      }
    }
    return cachedSourceRootCatalog
  }
  // Enable/install IPC runs in the desktop host, while tool discovery also runs
  // in long-lived agent workers. Observe persisted changes in both processes.
  const scopeKey = `${agentDir}\0${projectDir ?? ''}`
  const revision = catalogRevision(agentDir, projectDir)
  const hit = cachedCatalogsByScope.get(scopeKey)
  if (hit && hit.revision === revision) {
    return hit
  }
  const loaded = loadCatalog(agentDir, projectDir)
  loaded.revision = revision
  if (
    cachedCatalogsByScope.size >= MAX_SCOPED_CATALOG_CACHE &&
    !cachedCatalogsByScope.has(scopeKey)
  ) {
    const oldestKey = cachedCatalogsByScope.keys().next().value
    if (oldestKey !== undefined) cachedCatalogsByScope.delete(oldestKey)
  }
  cachedCatalogsByScope.set(scopeKey, loaded)
  return loaded
}

/** Only available wrappers are exposed to generic agent tools. */
export function listWrapperCompositionCatalog(
  options: WrapperCompositionDiscoveryOptions = {}
): WrapperCompositionEntry[] {
  return catalogFor(options).entries.filter((entry) => !entry.hiddenReason)
}

/** All installed/custom wrapper entries regardless of volatile enablement (`hiddenReason`). */
export function listInstalledWrapperCompositionEntries(
  options: WrapperCompositionDiscoveryOptions = {}
): WrapperCompositionEntry[] {
  return catalogFor(options).entries
}

/**
 * A wrapper that ships no icon gets a stable generated one, but only once the user has it:
 * a package they chose, or a custom wrapper. One package shares one icon across its tools.
 */
function fallbackWrapperIcon(
  entry: WrapperCompositionEntry,
  selectedPackages: ReadonlySet<string>
): ResourceIconRef | undefined {
  if (entry.enablementId && !selectedPackages.has(entry.enablementId)) return undefined
  return resolveCuratedResourceIcon(
    'wrapper',
    entry.familyIconKey ?? entry.enablementId ?? entry.manifest.id
  )
}

/** Includes disabled wrappers so the renderer can explain and change package enablement. */
export function listWrapperCompositionCatalogStatus(
  options: WrapperCompositionDiscoveryOptions = {}
): WrapperCompositionCatalogItem[] {
  const catalog = catalogFor(options)
  if (!options.sourceRoot && catalog.statusItems) return [...catalog.statusItems]
  const items = catalog.entries.map((entry) => {
    const icon =
      findResourceIcon(entry.wrapperDir, [
        entry.componentDir,
        ...(entry.familyDir ? [entry.familyDir] : [])
      ]) ?? fallbackWrapperIcon(entry, catalog.packageSelected)
    const packageVersion = entry.packageId ? catalog.packageVersion.get(entry.packageId) : undefined
    return {
      ...entry.manifest,
      ...(icon ? { icon } : {}),
      ...(entry.toolFamily ? { toolFamily: entry.toolFamily } : {}),
      ...(entry.packageId ? { packageId: entry.packageId } : {}),
      ...(packageVersion ? { packageVersion } : {}),
      ...(entry.enablementId
        ? {
            enablementId: entry.enablementId,
            packageSelected: catalog.packageSelected.has(entry.enablementId),
            packageEnabled: catalog.packageEnabled.get(entry.enablementId) !== false
          }
        : {}),
      ...(entry.hiddenReason ? { hiddenReason: entry.hiddenReason } : {})
    }
  })
  if (!options.sourceRoot) catalog.statusItems = items
  return [...items]
}

/** A wrapper's `params.json` (the defaults every run starts from); {} when missing or unreadable. */
export function readWrapperDefaultParams(wrapperDir: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(wrapperDir, 'params.json'), 'utf-8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/**
 * Defaults a run may inherit. `params.json` is the wrapper's smoke test, so its input values
 * point at test data (often nf-core URLs); only outputs and options are real defaults. Inputs
 * must always come from the caller, or a run could silently analyse the test dataset.
 */
export function wrapperRunDefaults(entry: WrapperCompositionEntry): Record<string, unknown> {
  const params = entry.manifest.params
  const research = declaresResearchQc(entry.manifest)
  return Object.fromEntries(
    Object.entries(readWrapperDefaultParams(entry.wrapperDir)).filter(
      ([key]) =>
        params[key]?.kind !== 'input' &&
        !(research && params[key]?.kind === 'option' && params[key]?.required)
    )
  )
}

export function findWrapperCompositionEntry(
  id: string,
  options: WrapperCompositionDiscoveryOptions = {}
): WrapperCompositionEntry | undefined {
  return listWrapperCompositionCatalog(options).find((entry) => entry.manifest.id === id)
}

/** Finds an installed/custom wrapper even when currently disabled, for adopting in-flight runs or reading DAGs. */
export function findInstalledWrapperCompositionEntry(
  id: string,
  options: WrapperCompositionDiscoveryOptions = {}
): WrapperCompositionEntry | undefined {
  return catalogFor(options).entries.find((entry) => entry.manifest.id === id)
}

/**
 * Reads the pre-generated Mermaid DAG next to a wrapper's own `wrapper.yaml`,
 * when one exists — see `scripts/generate-wrapper-dags.mjs` for how it's
 * produced (Nextflow's own `-preview -with-dag`, not hand-authored or
 * derived from the composition manifest, which has no step/DAG concept at
 * all). Returns `undefined` for a wrapper that predates that script or
 * whose generation failed; callers fall back to a generic structure view.
 */
export function readWrapperCompositionDag(
  id: string,
  options: WrapperCompositionDiscoveryOptions = {}
): string | undefined {
  const entry = findInstalledWrapperCompositionEntry(id, options)
  return entry
    ? readWrapperDag(readFromDirectory(entry.wrapperDir), readFromDirectory(entry.componentDir))
    : undefined
}

/** Reads component files from a directory on disk; a missing or unreadable file is `undefined`. */
function readFromDirectory(directory: string): ReadComponentFile {
  return (name) => {
    const path = join(directory, name)
    if (!existsSync(path)) return undefined
    try {
      return readFileSync(path, 'utf-8')
    } catch {
      return undefined
    }
  }
}

/**
 * Reads the curated subset of a wrapper's own `meta.yml`/`environment.yml`
 * — real nf-core module metadata that sits beside `main.nf`, never
 * duplicated into `wrapper.yaml` (see `wrapperModuleDetailsTypes.ts`'s own
 * header comment). For a composed wrapper (one `main.nf` that chains
 * several modules — e.g. `bowtie2-align` also runs `bowtie2/build`
 * internally), this reads only the wrapper's own `componentDir`, i.e. the
 * primary/final module's metadata, not every module it composes — the same
 * scoping `wrapper.yaml`'s own `name`/`summary` already use. Returns
 * `undefined` fields (not an error) when a file is missing, malformed, or
 * doesn't exist at all — full pipelines (`workflows/` tier) have neither.
 */
export function readWrapperModuleDetails(
  id: string,
  options: WrapperCompositionDiscoveryOptions = {}
): WrapperModuleDetails | undefined {
  const entry = findWrapperCompositionEntry(id, options)
  if (!entry) return undefined

  return readModuleDetails(readFromDirectory(entry.componentDir))
}

export function resetWrapperCompositionCatalogCache(): void {
  cachedScannedTree = undefined
  cachedSourceRootCatalog = undefined
  cachedCatalogsByScope.clear()
}
