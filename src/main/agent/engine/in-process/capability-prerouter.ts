import { createHash } from 'node:crypto'

import { isEnabled } from '../../enablement'
import { loadOrBuildCapabilityIndex, type WrapperKind } from '../../packages/capability-index-store'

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
  packageId?: string
  wrapperKind?: WrapperKind
  familyId?: string
  primaryTool?: string
  operation?: string
  stage?: string
  requiredSteps?: readonly string[]
  includedTools?: readonly string[]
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

/**
 * Build a compact, JSON-serializable snapshot of installed wrappers, enabled
 * installed plugins, and cached official catalogs by projecting from the
 * unified Capability Index (`<agentDir>/cache/capabilities/`).
 */
export function buildCapabilityCatalogSnapshot(
  agentDir: string,
  cwd?: string
): CapabilityCatalogSnapshot {
  if (process.env.PHI_UNIFIED_INDEX === '0') {
    return {
      installedWrappers: [],
      catalogPackages: []
    }
  }
  const index = loadOrBuildCapabilityIndex(agentDir, cwd ? { cwd } : {})

  const installedWrappers: PrerouterInstalledWrapper[] = []
  const installedPluginIds: string[] = []
  const catalogPackages: PrerouterCatalogPackage[] = []
  const seenCatalogKeys = new Set<string>()

  for (const entry of index.entries) {
    if (entry.type === 'wrapper' && entry.installed) {
      if (installedWrappers.length >= MAX_SNAPSHOT_WRAPPERS) continue
      installedWrappers.push({
        id: entry.id,
        title: entry.name,
        summary: entry.summary,
        ...(entry.packageId ? { packageId: entry.packageId } : {}),
        ...(entry.wrapperKind ? { wrapperKind: entry.wrapperKind } : {}),
        ...(entry.familyId ? { familyId: entry.familyId } : {}),
        ...(entry.primaryTool ? { primaryTool: entry.primaryTool } : {}),
        ...(entry.operation ? { operation: entry.operation } : {}),
        ...(entry.stage ? { stage: entry.stage } : {}),
        ...(entry.requiredSteps ? { requiredSteps: entry.requiredSteps } : {}),
        ...(entry.includedTools ? { includedTools: entry.includedTools } : {}),
        ...(entry.tags ? { tags: entry.tags } : {}),
        ...(entry.tools ? { tools: entry.tools } : {}),
        ...(entry.version ? { version: entry.version } : {}),
        ...(entry.source ? { source: entry.source } : {}),
        ...(entry.platforms ? { platforms: entry.platforms } : {}),
        ...(entry.executionLocality ? { executionLocality: entry.executionLocality } : {}),
        ...(entry.inputs ? { inputs: entry.inputs } : {}),
        ...(entry.outputs ? { outputs: entry.outputs } : {})
      })
      continue
    }

    if (entry.type === 'plugin' && entry.installed) {
      const enabled = isEnabled(
        { key: `plugin:${entry.id}`, source: 'plugin' },
        { agentDir, ...(cwd ? { projectDir: cwd } : {}), logger: silentLogger }
      )
      if (enabled) installedPluginIds.push(entry.id)
      continue
    }

    if (!entry.installed || entry.type === 'mcp') {
      if (catalogPackages.length >= MAX_SNAPSHOT_PACKAGES) continue
      const key = `${entry.source ?? 'official_package'}:${entry.type}:${entry.id}`
      if (seenCatalogKeys.has(key)) continue
      seenCatalogKeys.add(key)
      catalogPackages.push({
        type: entry.type,
        id: entry.id,
        title: entry.name,
        summary: entry.summary,
        ...(entry.installed ? { installed: true } : {}),
        ...(entry.authRequired !== undefined ? { authRequired: entry.authRequired } : {}),
        ...(entry.entry ? { entry: entry.entry } : {}),
        ...(entry.category ? { category: entry.category } : {}),
        ...(entry.wrapperKind ? { wrapperKind: entry.wrapperKind } : {}),
        ...(entry.familyId ? { familyId: entry.familyId } : {}),
        ...(entry.primaryTool ? { primaryTool: entry.primaryTool } : {}),
        ...(entry.operation ? { operation: entry.operation } : {}),
        ...(entry.stage ? { stage: entry.stage } : {}),
        ...(entry.requiredSteps ? { requiredSteps: entry.requiredSteps } : {}),
        ...(entry.includedTools ? { includedTools: entry.includedTools } : {}),
        ...(entry.version ? { version: entry.version } : {}),
        ...(entry.source ? { source: entry.source } : {}),
        ...(entry.tags ? { tags: entry.tags } : {}),
        ...(entry.aliases ? { aliases: entry.aliases } : {}),
        ...(entry.tools ? { tools: entry.tools } : {}),
        ...(entry.platforms ? { platforms: entry.platforms } : {}),
        ...(entry.executionLocality ? { executionLocality: entry.executionLocality } : {}),
        ...(entry.inputs ? { inputs: entry.inputs } : {}),
        ...(entry.outputs ? { outputs: entry.outputs } : {})
      })
    }
  }

  installedPluginIds.sort()

  const generation = createHash('sha256')
    .update(`${index.metadata.indexGeneration}|ep:${installedPluginIds.join(',')}`)
    .digest('hex')
    .slice(0, 16)

  return {
    generation,
    installedWrappers,
    ...(installedPluginIds.length > 0 ? { installedPluginIds } : {}),
    catalogPackages
  }
}
