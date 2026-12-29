/**
 * Shared pure projection from lightweight capability snapshots (local or SSH RPC)
 * into `CatalogCapabilityEntry[]` for L1 discovery.
 *
 * Zero Node/Electron dependencies so local Main and remote SSH worker share
 * identical normalization, MCP alias matching, and v6 routing field propagation.
 */

import type { CapabilityMcpToolSummary } from './capabilities-block'
import type { CatalogCapabilityEntry } from './capability-discovery-types'
import type { RpcPromptCapabilities, RpcPromptCapabilityCatalogPackage } from './rpc-prompt-policy'

export function normalizeMcpCatalogAlias(value: string): string {
  return value.trim().toLowerCase().replaceAll('_', '-')
}

function filterValidPlatforms(
  platforms: readonly string[] | undefined
): readonly ('darwin' | 'linux' | 'win32')[] | undefined {
  if (!platforms || platforms.length === 0) return undefined
  const valid = platforms.filter(
    (p): p is 'darwin' | 'linux' | 'win32' => p === 'darwin' || p === 'linux' || p === 'win32'
  )
  return valid.length > 0 ? valid : undefined
}

export function inferCatalogExecutionLocality(
  type: 'wrapper' | 'skill' | 'mcp' | 'plugin',
  explicit?: string
): CatalogCapabilityEntry['executionLocality'] {
  if (
    explicit === 'worker_local' ||
    explicit === 'target_bound' ||
    explicit === 'desktop_remote_safe' ||
    explicit === 'desktop_host_bound' ||
    explicit === 'remote_worker_supported'
  ) {
    return explicit
  }
  if (type === 'wrapper') return 'target_bound'
  if (type === 'mcp') return 'desktop_host_bound'
  return 'remote_worker_supported'
}

function optionalNonEmptyArray<T>(values: readonly T[] | undefined): readonly T[] | undefined {
  return values && values.length > 0 ? values : undefined
}

export function projectCatalogPackageToDiscoveryEntry(
  pkg: RpcPromptCapabilityCatalogPackage,
  generation: string
): CatalogCapabilityEntry {
  const mergedAliases = [
    ...(pkg.aliases ?? []),
    ...(pkg.tools ?? []),
    ...(pkg.includedTools ?? []),
    ...(pkg.entry ? [pkg.entry] : [])
  ]
  const platforms = filterValidPlatforms(pkg.platforms)
  const requiredSteps = optionalNonEmptyArray(pkg.requiredSteps)
  const includedTools = optionalNonEmptyArray(pkg.includedTools)
  const tags = optionalNonEmptyArray(pkg.tags)
  const inputs = optionalNonEmptyArray(pkg.inputs)
  const outputs = optionalNonEmptyArray(pkg.outputs)
  return {
    ref: { kind: pkg.type, source: 'official_package', packageId: pkg.id, id: pkg.id },
    title: pkg.title,
    summary: pkg.summary,
    ...(pkg.wrapperKind ? { wrapperKind: pkg.wrapperKind } : {}),
    ...(pkg.familyId ? { familyId: pkg.familyId } : {}),
    ...(pkg.operation ? { operation: pkg.operation } : {}),
    ...(pkg.stage ? { stage: pkg.stage } : {}),
    ...(requiredSteps ? { requiredSteps } : {}),
    ...(includedTools ? { includedTools } : {}),
    ...(platforms ? { platforms } : {}),
    ...(tags ? { tags } : {}),
    ...(mergedAliases.length > 0 ? { aliases: [...new Set(mergedAliases)] } : {}),
    ...(inputs ? { inputs } : {}),
    ...(outputs ? { outputs } : {}),
    generation,
    executionLocality: inferCatalogExecutionLocality(pkg.type, pkg.executionLocality),
    installed: pkg.installed === true,
    active: pkg.installed === true
  }
}

function recordSpecialistSkillAliases(
  skill: NonNullable<RpcPromptCapabilities['skills']>[number],
  installedSpecialistNames: ReadonlySet<string>,
  specialistSkillAliases: Map<string, string[]>
): boolean {
  if (!skill.attachTo || skill.attachTo.length === 0 || skill.attachTo.includes('main')) {
    return false
  }
  const matchingOwners = skill.attachTo.filter((owner) => installedSpecialistNames.has(owner))
  if (matchingOwners.length === 0) return false
  for (const owner of matchingOwners) {
    const list = specialistSkillAliases.get(owner) ?? []
    list.push(skill.name)
    if (skill.description) list.push(skill.description)
    specialistSkillAliases.set(owner, list)
  }
  return true
}

function shouldSkipCatalogPackage(
  pkg: RpcPromptCapabilityCatalogPackage,
  installed: {
    wrappers: ReadonlySet<string>
    skills: ReadonlySet<string>
    specialists: ReadonlySet<string>
    mcpServers: ReadonlySet<string>
  }
): boolean {
  if (pkg.type === 'wrapper') {
    return (
      installed.wrappers.has(pkg.id) ||
      (pkg.entry !== undefined && installed.wrappers.has(pkg.entry))
    )
  }
  if (pkg.type === 'skill') return installed.skills.has(pkg.id)
  if (pkg.type === 'mcp') return installed.mcpServers.has(normalizeMcpCatalogAlias(pkg.id))
  if (pkg.type === 'plugin') {
    return (
      pkg.installed === true ||
      installed.specialists.has(pkg.id) ||
      (pkg.entry !== undefined && installed.specialists.has(pkg.entry))
    )
  }
  return false
}

function appendRemoteWrappersAndMcp(
  capabilities: RpcPromptCapabilities | undefined,
  remoteMcpTools: readonly CapabilityMcpToolSummary[],
  generation: string,
  entries: CatalogCapabilityEntry[]
): { installedWrappers: Set<string>; connectedMcpServers: Set<string> } {
  const installedWrappers = new Set<string>()
  const connectedMcpServers = new Set<string>()
  for (const w of capabilities?.wrappers ?? []) {
    installedWrappers.add(w.id)
    if (w.entry) installedWrappers.add(w.entry)
    if (w.packageId) installedWrappers.add(w.packageId)
    const platforms = filterValidPlatforms(w.platforms)
    const mergedAliases = [
      ...(w.aliases ?? []),
      ...(w.tools ?? []),
      ...(w.includedTools ?? []),
      ...(w.entry ? [w.entry] : [])
    ]
    const requiredSteps = optionalNonEmptyArray(w.requiredSteps)
    const includedTools = optionalNonEmptyArray(w.includedTools)
    const tags = optionalNonEmptyArray(w.tags)
    const inputs = optionalNonEmptyArray(w.inputs)
    const outputs = optionalNonEmptyArray(w.outputs)
    entries.push({
      ref: {
        kind: 'wrapper',
        source: 'official_package',
        id: w.id,
        ...(w.packageId ? { packageId: w.packageId } : {})
      },
      title: w.title ?? w.id,
      summary: w.summary,
      ...(w.wrapperKind ? { wrapperKind: w.wrapperKind } : {}),
      ...(w.familyId ? { familyId: w.familyId } : {}),
      ...(w.operation ? { operation: w.operation } : {}),
      ...(w.stage ? { stage: w.stage } : {}),
      ...(requiredSteps ? { requiredSteps } : {}),
      ...(includedTools ? { includedTools } : {}),
      ...(platforms ? { platforms } : {}),
      ...(tags ? { tags } : {}),
      ...(mergedAliases.length > 0 ? { aliases: [...new Set(mergedAliases)] } : {}),
      ...(inputs ? { inputs } : {}),
      ...(outputs ? { outputs } : {}),
      generation,
      executionLocality: inferCatalogExecutionLocality('wrapper', w.executionLocality),
      installed: true,
      active: true
    })
  }
  for (const mcp of remoteMcpTools) {
    const server = mcp.server ?? mcp.name
    const tool = mcp.tool ?? mcp.name
    connectedMcpServers.add(normalizeMcpCatalogAlias(server))
    entries.push({
      ref: { kind: 'mcp', source: 'plugin', id: mcp.name, server, tool },
      title: `${server}/${tool}`,
      aliases: [`${server}/${tool}`, server, tool],
      generation,
      executionLocality: 'remote_worker_supported',
      installed: true,
      connected: true,
      active: mcp.active
    })
  }
  return { installedWrappers, connectedMcpServers }
}

export function buildRemoteCatalogEntriesFromProjection(
  capabilities: RpcPromptCapabilities | undefined,
  remoteMcpTools: readonly CapabilityMcpToolSummary[],
  generation: string
): CatalogCapabilityEntry[] {
  const entries: CatalogCapabilityEntry[] = []
  const installedSkills = new Set<string>()
  const installedSpecialists = new Set<string>(
    (capabilities?.specialists ?? []).map((sp) => sp.name)
  )
  const specialistSkillAliases = new Map<string, string[]>()
  const { installedWrappers, connectedMcpServers } = appendRemoteWrappersAndMcp(
    capabilities,
    remoteMcpTools,
    generation,
    entries
  )
  for (const s of capabilities?.skills ?? []) {
    if (s.hide === true) continue
    installedSkills.add(s.name)
    if (recordSpecialistSkillAliases(s, installedSpecialists, specialistSkillAliases)) continue
    entries.push({
      ref: { kind: 'skill', source: 'plugin', id: s.name },
      title: s.name,
      summary: s.description,
      generation,
      executionLocality: 'remote_worker_supported',
      installed: true,
      active: true,
      guidanceOnly: true
    })
  }
  for (const sp of capabilities?.specialists ?? []) {
    if (sp.name === 'General') continue
    const extraAliases = optionalNonEmptyArray(specialistSkillAliases.get(sp.name))
    entries.push({
      ref: { kind: 'specialist', source: 'plugin', id: sp.name },
      title: sp.name,
      summary: sp.description ?? sp.delegation,
      ...(extraAliases ? { aliases: [...extraAliases] } : {}),
      generation,
      executionLocality: 'remote_worker_supported',
      installed: true,
      active: true
    })
  }
  const installed = {
    wrappers: installedWrappers,
    skills: installedSkills,
    specialists: installedSpecialists,
    mcpServers: connectedMcpServers
  }
  for (const pkg of capabilities?.catalogPackages ?? []) {
    if (shouldSkipCatalogPackage(pkg, installed)) continue
    entries.push(projectCatalogPackageToDiscoveryEntry(pkg, generation))
  }
  return entries
}
