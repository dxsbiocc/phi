import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { getEnablementPath, isEnabled } from '../../enablement'
import { loadOrBuildCapabilityIndex, type WrapperKind } from '../../packages/capability-index-store'
import { listWrapperCompositionCatalog } from '../../wrappers/composition/discovery'

const silentLogger = { info: (): void => undefined, warn: (): void => undefined }

export interface PrerouterCatalogPackage {
  type: string
  id: string
  title: string
  summary: string
  entry?: string
  category?: string
  wrapperKind?: WrapperKind
  familyId?: string
  primaryTool?: string
  operation?: string
  stage?: string
  requiredSteps?: readonly string[]
  includedTools?: readonly string[]
  version?: string
  source?: string
  tags?: readonly string[]
  aliases?: readonly string[]
  tools?: readonly string[]
  platforms?: readonly string[]
  executionLocality?: string
  inputs?: readonly string[]
  outputs?: readonly string[]
  installed?: boolean
  authRequired?: boolean
}

export interface PrerouterInstalledWrapper {
  id: string
  title: string
  summary: string
  entry?: string
  packageId?: string
  wrapperKind?: WrapperKind
  familyId?: string
  primaryTool?: string
  operation?: string
  stage?: string
  requiredSteps?: readonly string[]
  includedTools?: readonly string[]
  aliases?: readonly string[]
  tags?: readonly string[]
  tools?: readonly string[]
  version?: string
  source?: string
  platforms?: readonly string[]
  executionLocality?: string
  inputs?: readonly string[]
  outputs?: readonly string[]
  installed?: boolean
  authRequired?: boolean
}

export interface CapabilityCatalogSnapshot {
  readonly generation?: string
  readonly installedWrappers: readonly PrerouterInstalledWrapper[]
  readonly installedPluginIds?: readonly string[]
  readonly catalogPackages: readonly PrerouterCatalogPackage[]
}

const MAX_SNAPSHOT_WRAPPERS = 512
const MAX_SNAPSHOT_PACKAGES = 4096

const SNAPSHOT_OPTIONAL_KEYS = [
  'packageId',
  'entry',
  'category',
  'wrapperKind',
  'familyId',
  'primaryTool',
  'operation',
  'stage',
  'requiredSteps',
  'includedTools',
  'version',
  'source',
  'tags',
  'aliases',
  'tools',
  'platforms',
  'executionLocality',
  'inputs',
  'outputs'
] as const

function copySnapshotFields(
  entry: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    if (entry[key]) out[key] = entry[key]
  }
  return out
}

const WRAPPER_SNAPSHOT_KEYS = SNAPSHOT_OPTIONAL_KEYS.filter((k) => k !== 'category')
const CATALOG_SNAPSHOT_KEYS = SNAPSHOT_OPTIONAL_KEYS.filter((k) => k !== 'packageId')

/**
 * Build a compact, JSON-serializable snapshot of installed wrappers, enabled
 * installed plugins, and cached official catalogs by projecting from the
 * unified Capability Index (`<agentDir>/cache/capabilities/`).
 */
function appendSnapshotCatalogEntry(
  entry: ReturnType<typeof loadOrBuildCapabilityIndex>['entries'][number],
  catalogPackages: PrerouterCatalogPackage[],
  seenCatalogKeys: Set<string>
): void {
  if (catalogPackages.length >= MAX_SNAPSHOT_PACKAGES) return
  const key = `${entry.source ?? 'official_package'}:${entry.type}:${entry.id}`
  if (seenCatalogKeys.has(key)) return
  seenCatalogKeys.add(key)
  catalogPackages.push({
    type: entry.type,
    id: entry.id,
    title: entry.name,
    summary: entry.summary,
    ...(entry.installed ? { installed: true } : {}),
    ...(entry.authRequired !== undefined ? { authRequired: entry.authRequired } : {}),
    ...copySnapshotFields(entry as unknown as Record<string, unknown>, CATALOG_SNAPSHOT_KEYS)
  } as PrerouterCatalogPackage)
}

function collectActiveWrapperIds(agentDir: string, cwd?: string): Set<string> {
  const activeWrapperIds = new Set<string>()
  for (const entry of listWrapperCompositionCatalog({
    agentDir,
    ...(cwd ? { projectDir: cwd } : {})
  })) {
    activeWrapperIds.add(entry.manifest.id)
    if (entry.packageId) activeWrapperIds.add(entry.packageId)
  }
  if (cwd && existsSync(join(cwd, '.phi', 'wrappers'))) {
    for (const entry of listWrapperCompositionCatalog({
      sourceRoot: join(cwd, '.phi', 'wrappers')
    })) {
      activeWrapperIds.add(entry.manifest.id)
      if (entry.packageId) activeWrapperIds.add(entry.packageId)
    }
  }
  return activeWrapperIds
}

function isPluginEntryEnabled(id: string, agentDir: string, cwd?: string): boolean {
  return isEnabled(
    { key: `plugin:${id}`, source: 'plugin' },
    { agentDir, ...(cwd ? { projectDir: cwd } : {}), logger: silentLogger }
  )
}

const MAX_SNAPSHOT_CACHE_ENTRIES = 32
const catalogSnapshotCache = new Map<
  string,
  { fingerprint: string; snapshot: CapabilityCatalogSnapshot }
>()

function enablementStamp(agentDir: string): string {
  try {
    const st = statSync(getEnablementPath(agentDir))
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
  } catch {
    return 'missing'
  }
}

function isActiveWrapperIndexEntry(
  entry: ReturnType<typeof loadOrBuildCapabilityIndex>['entries'][number],
  activeWrapperIds: ReadonlySet<string>
): boolean {
  return (
    activeWrapperIds.has(entry.id) ||
    (entry.entry !== undefined && activeWrapperIds.has(entry.entry)) ||
    (entry.packageId !== undefined && activeWrapperIds.has(entry.packageId))
  )
}

function computeCapabilityCatalogSnapshot(
  index: ReturnType<typeof loadOrBuildCapabilityIndex>,
  agentDir: string,
  cwd?: string
): CapabilityCatalogSnapshot {
  const activeWrapperIds = collectActiveWrapperIds(agentDir, cwd)
  const installedWrappers: PrerouterInstalledWrapper[] = []
  const installedPluginIds: string[] = []
  const catalogPackages: PrerouterCatalogPackage[] = []
  const seenCatalogKeys = new Set<string>()

  for (const entry of index.entries) {
    if (entry.type === 'wrapper' && entry.installed) {
      if (
        isActiveWrapperIndexEntry(entry, activeWrapperIds) &&
        installedWrappers.length < MAX_SNAPSHOT_WRAPPERS
      ) {
        installedWrappers.push({
          id: entry.id,
          title: entry.name,
          summary: entry.summary,
          ...copySnapshotFields(entry as unknown as Record<string, unknown>, WRAPPER_SNAPSHOT_KEYS)
        } as PrerouterInstalledWrapper)
      }
      continue
    }
    if (entry.type === 'plugin' && entry.installed) {
      if (isPluginEntryEnabled(entry.id, agentDir, cwd)) installedPluginIds.push(entry.id)
      continue
    }
    if (!entry.installed || entry.type === 'mcp') {
      appendSnapshotCatalogEntry(entry, catalogPackages, seenCatalogKeys)
    }
  }

  installedPluginIds.sort()
  const enabledWrapperDigest = installedWrappers
    .map((item) => item.id)
    .sort()
    .join(',')
  const generation = createHash('sha256')
    .update(
      `${index.metadata.indexGeneration}|ep:${installedPluginIds.join(',')}|ew:${enabledWrapperDigest}`
    )
    .digest('hex')
    .slice(0, 16)

  return {
    generation,
    installedWrappers,
    ...(installedPluginIds.length > 0 ? { installedPluginIds } : {}),
    catalogPackages
  }
}

export function buildCapabilityCatalogSnapshot(
  agentDir: string,
  cwd?: string
): CapabilityCatalogSnapshot {
  if (process.env.PHI_UNIFIED_INDEX === '0') {
    return { installedWrappers: [], catalogPackages: [] }
  }
  const index = loadOrBuildCapabilityIndex(agentDir, cwd ? { cwd } : {})
  const cacheKey = `${agentDir}\0${cwd ?? ''}`
  const snapshotFingerprint = `${index.metadata.sourceFingerprint}|${enablementStamp(agentDir)}`
  const cached = catalogSnapshotCache.get(cacheKey)
  if (cached && cached.fingerprint === snapshotFingerprint) return cached.snapshot

  const snapshot = computeCapabilityCatalogSnapshot(index, agentDir, cwd)
  if (catalogSnapshotCache.size >= MAX_SNAPSHOT_CACHE_ENTRIES) {
    const oldest = catalogSnapshotCache.keys().next().value
    if (oldest !== undefined) catalogSnapshotCache.delete(oldest)
  }
  catalogSnapshotCache.set(cacheKey, { fingerprint: snapshotFingerprint, snapshot })
  return snapshot
}

export function resolveOrientationActiveTools(
  toolNames: readonly string[],
  desktopHostCapabilities: unknown
): Set<string> {
  const names = new Set(toolNames)
  if (
    Array.isArray(desktopHostCapabilities) &&
    !desktopHostCapabilities.includes('capabilities.search')
  ) {
    names.delete('capability_search')
  }
  return names
}
