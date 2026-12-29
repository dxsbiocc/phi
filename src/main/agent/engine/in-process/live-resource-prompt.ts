import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import { stableCompare } from '../phi-extension/lib/capability-text-utils'
import type { DefaultResourceLoader } from './session-factory'
import type { SessionResourceSnapshot } from './session-resource-input'
import { getCapabilityIndexEpoch } from '../../packages/capability-index-store'
import { buildAgentLeaderPrompt } from '../../agents/leader-prompt'
import { supportsDelegationTool } from './session-agent-tools'
import {
  parseMcpToolName,
  projectCatalogPackagesForGroupedBlock,
  renderCapabilitiesBlock,
  renderGroupedCapabilitiesBlock,
  type CapabilityMcpToolSummary,
  type CapabilitySkillSummary
} from '../phi-extension/lib/capabilities-block'
import type { ExecutionProfile } from '../phi-extension/lib/execution-profile'
import {
  getDefaultCapabilityDiagnostics,
  nowHighResMs,
  recordCapabilityDiagnostic,
  type CapabilityDiagnosticsCollector
} from '../phi-extension/lib/capability-diagnostics'
import {
  buildDiscoveryContextKey,
  buildDiscoveryDeliveryDedupKey,
  discoverTaskCapabilities,
  type CapabilitySource,
  type CatalogCapabilityEntry,
  type DiscoveryContext,
  type DiscoveryDeliveryRecord,
  type ExecutionLocality
} from '../phi-extension/lib/capability-discovery'

const LIVE_RESOURCE_PREFIX = '<phi_live_resource_snapshot>'
const CAPABILITY_HINT_PREFIX = '<phi_capability_hint>'
const TASK_CANDIDATES_PREFIX = '<phi_task_candidates'
const TASK_SPEC_BASENAME_RE =
  /^(?:task|prompt|instructions?|brief|spec|readme)\.(?:json|ya?ml|md|txt)$/i
const MAX_TASK_SPEC_DISCOVERY_CHARS = 2_000
const EMBEDDED_PHI_AGENTS_BLOCK = /<phi_agents>[\s\S]*?<\/phi_agents>\s*/g
const EMBEDDED_CAPABILITY_HINT_BLOCK = /<phi_capability_hint>[\s\S]*?<\/phi_capability_hint>\s*/g
const EMBEDDED_TASK_CANDIDATES_BLOCK =
  /<phi_task_candidates[^>]*>[\s\S]*?<\/phi_task_candidates>\s*/g
const EMBEDDED_SKILLS_BLOCK =
  /(?:Matching skill → MUST read `skill:\/\/<name>` first\.\s*)?<skills>[\s\S]*?<\/skills>\s*/g

function toSkillSummary(skill: unknown): CapabilitySkillSummary | undefined {
  if (!skill || typeof skill !== 'object') return undefined
  const value = skill as {
    name?: unknown
    description?: unknown
    filePath?: unknown
    hide?: unknown
    attachTo?: unknown
    platforms?: unknown
    hasScripts?: unknown
    scripts?: unknown
  }
  if (value.hide === true || typeof value.name !== 'string' || !value.name) return undefined
  const attachTo = Array.isArray(value.attachTo)
    ? value.attachTo.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0
      )
    : undefined
  const platforms = Array.isArray(value.platforms)
    ? value.platforms.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0
      )
    : undefined
  const scripts = Array.isArray(value.scripts) ? value.scripts : undefined
  const hasScripts =
    value.hasScripts === true || (scripts !== undefined && scripts.length > 0)
  return {
    name: value.name,
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
    ...(typeof value.filePath === 'string' ? { filePath: value.filePath } : {}),
    ...(attachTo && attachTo.length > 0 ? { attachTo } : {}),
    ...(platforms && platforms.length > 0 ? { platforms } : {}),
    ...(hasScripts ? { hasScripts: true } : {}),
    ...(scripts && scripts.length > 0 ? { scripts } : {}),
    hide: false
  }
}

/**
 * Returns the delegatable specialist names that exclusively own `skill` when its
 * `phi.attachTo` omits `'main'`. Such skills belong behind their specialist tool
 * (e.g. `omics-visualization` → `Visualization`) so the main agent delegates
 * instead of reading the skill directly without the specialist's attached tools.
 */
export function specialistOwnersForMain(
  skill: Pick<CapabilitySkillSummary, 'attachTo'>,
  delegatableSpecialists: ReadonlySet<string>
): string[] {
  if (!skill.attachTo || skill.attachTo.length === 0) return []
  if (skill.attachTo.includes('main')) return []
  return skill.attachTo.filter((target) => delegatableSpecialists.has(target))
}

export interface LiveResourceBlockOptions {
  readonly mcpTools?: readonly CapabilityMcpToolSummary[]
  readonly unavailableMcpServers?: readonly string[]
  readonly executionProfile?: Pick<
    ExecutionProfile,
    'platform' | 'hostKind' | 'wrapperSupported' | 'activeTools'
  >
  readonly capabilitiesLayout?: 'grouped' | 'legacy'
}

const FNV_OFFSET_1 = 0x811c9dc5
const FNV_PRIME_1 = 0x01000193
const FNV_OFFSET_2 = 0x9e3779b9
const FNV_PRIME_2 = 0x85ebca6b

interface FingerprintHasher {
  feedString(value: string): void
  feedNumber(value: number): void
  digest(): string
}

function createFingerprintHasher(): FingerprintHasher {
  let h1 = FNV_OFFSET_1
  let h2 = FNV_OFFSET_2
  let totalChars = 0

  const feedCode = (code: number): void => {
    h1 ^= code & 0xffff
    h1 = Math.imul(h1, FNV_PRIME_1)
    h2 ^= (code ^ (code >>> 8)) & 0xffff
    h2 = Math.imul(h2, FNV_PRIME_2)
  }

  return {
    feedString(value: string): void {
      const len = value.length
      totalChars += len
      feedCode(len & 0xffff)
      feedCode((len >>> 16) & 0xffff)
      for (let i = 0; i < len; i += 1) {
        feedCode(value.charCodeAt(i))
      }
      feedCode(0xfffe)
    },
    feedNumber(value: number): void {
      feedCode(value & 0xffff)
      feedCode((value >>> 16) & 0xffff)
      feedCode(0xfffd)
    },
    digest(): string {
      return `${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}:${totalChars}`
    }
  }
}

const catalogPackagesHashCache = new WeakMap<readonly unknown[], string>()

function hashCatalogPackagesArray(
  catalogPackages: readonly NonNullable<
    NonNullable<SessionResourceSnapshot['capabilityCatalog']>['catalogPackages']
  >[number][]
): string {
  const cached = catalogPackagesHashCache.get(catalogPackages)
  if (cached !== undefined) return cached
  const sub = createFingerprintHasher()
  sub.feedNumber(catalogPackages.length)
  for (const pkg of catalogPackages) {
    sub.feedString(pkg.id)
    sub.feedString(pkg.type)
    sub.feedString(pkg.entry ?? '')
    sub.feedString(pkg.wrapperKind ?? '')
    sub.feedString(pkg.stage ?? '')
    sub.feedString(pkg.version ?? '')
    sub.feedString(pkg.summary ?? '')
    sub.feedString((pkg.tags ?? []).join(','))
    sub.feedString((pkg.aliases ?? []).join(','))
    sub.feedString((pkg.tools ?? []).join(','))
  }
  const digest = sub.digest()
  catalogPackagesHashCache.set(catalogPackages, digest)
  return digest
}

function feedSkillsFingerprint(
  hasher: ReturnType<typeof createFingerprintHasher>,
  skills: readonly unknown[]
): void {
  hasher.feedNumber(skills.length)
  for (const rawSkill of skills) {
    if (!rawSkill || typeof rawSkill !== 'object') {
      hasher.feedNumber(0)
      continue
    }
    const skill = rawSkill as {
      name?: unknown
      description?: unknown
      hide?: unknown
      attachTo?: unknown
    }
    hasher.feedNumber(1)
    hasher.feedString(typeof skill.name === 'string' ? skill.name : '')
    hasher.feedString(typeof skill.description === 'string' ? skill.description : '')
    hasher.feedNumber(skill.hide === true ? 1 : 0)
    const attachTo = Array.isArray(skill.attachTo)
      ? skill.attachTo.filter((item): item is string => typeof item === 'string').join(',')
      : ''
    hasher.feedString(attachTo)
  }
}

function feedCatalogFingerprint(
  hasher: ReturnType<typeof createFingerprintHasher>,
  catalog: SessionResourceSnapshot['capabilityCatalog']
): void {
  hasher.feedString(catalog?.generation ?? '')
  const installedPluginIds = [...(catalog?.installedPluginIds ?? [])].sort(stableCompare)
  hasher.feedNumber(installedPluginIds.length)
  for (const pluginId of installedPluginIds) hasher.feedString(pluginId)
  const wrappers = catalog?.installedWrappers ?? []
  hasher.feedNumber(wrappers.length)
  for (const wrapper of wrappers) {
    hasher.feedString(wrapper.id)
    for (const field of [
      wrapper.title,
      wrapper.summary,
      wrapper.wrapperKind,
      wrapper.stage,
      wrapper.version,
      wrapper.executionLocality
    ]) {
      hasher.feedString(field ?? '')
    }
    hasher.feedString((wrapper.tags ?? []).join(','))
    hasher.feedString((wrapper.tools ?? []).join(','))
  }
  hasher.feedString(hashCatalogPackagesArray(catalog?.catalogPackages ?? []))
}

function feedMcpFingerprint(
  hasher: ReturnType<typeof createFingerprintHasher>,
  unavailableMcpServers: readonly string[] | undefined,
  mcpTools: readonly CapabilityMcpToolSummary[] | undefined
): void {
  const sortedUnavailable = [
    ...new Set(
      (unavailableMcpServers ?? [])
        .map((server) => server.trim())
        .filter((server) => server.length > 0)
    )
  ].sort(stableCompare)
  hasher.feedNumber(sortedUnavailable.length)
  for (const server of sortedUnavailable) hasher.feedString(server)
  if (mcpTools === undefined) return
  const sortedMcp = [...mcpTools].sort((a, b) => stableCompare(a.name, b.name))
  hasher.feedNumber(sortedMcp.length)
  for (const tool of sortedMcp) {
    hasher.feedString(tool.name)
    hasher.feedNumber(tool.active ? 1 : 0)
    hasher.feedString(tool.server ?? '')
    hasher.feedString(tool.tool ?? '')
  }
}

function computeLiveResourceFingerprint(input: {
  revision: number
  includeSkills: boolean
  agentsFiles: readonly { path: string; content: string }[]
  snapshot: SessionResourceSnapshot
  unavailableMcpServers?: readonly string[]
  mcpTools?: readonly CapabilityMcpToolSummary[]
  executionProfile?: Pick<
    ExecutionProfile,
    'platform' | 'hostKind' | 'wrapperSupported' | 'activeTools'
  >
  capabilitiesLayout?: 'grouped' | 'legacy'
}): string {
  const hasher = createFingerprintHasher()
  hasher.feedNumber(input.revision)
  hasher.feedNumber(getCapabilityIndexEpoch())
  hasher.feedNumber(input.includeSkills ? 1 : 0)
  hasher.feedString(input.capabilitiesLayout ?? '')
  hasher.feedString(input.executionProfile?.platform ?? '')
  hasher.feedString(input.executionProfile?.hostKind ?? '')
  hasher.feedNumber(input.executionProfile?.wrapperSupported === false ? 0 : 1)
  hasher.feedNumber(
    !input.executionProfile?.activeTools ||
      input.executionProfile.activeTools.has('capability_activate')
      ? 1
      : 0
  )
  hasher.feedString(input.snapshot.personaMarkdown ?? '')

  hasher.feedNumber(input.agentsFiles.length)
  for (const file of input.agentsFiles) {
    hasher.feedString(file.path)
    hasher.feedString(file.content)
  }

  feedSkillsFingerprint(hasher, input.includeSkills ? (input.snapshot.skills ?? []) : [])

  const phiAgents = input.snapshot.phiAgents ?? []
  hasher.feedNumber(phiAgents.length)
  for (const agent of phiAgents) {
    hasher.feedString(agent.name)
    hasher.feedString(agent.description)
    hasher.feedString(agent.delegation ?? '')
    hasher.feedString(agent.invocation ?? '')
  }

  feedCatalogFingerprint(hasher, input.snapshot.capabilityCatalog)
  feedMcpFingerprint(hasher, input.unavailableMcpServers, input.mcpTools)

  return hasher.digest()
}

interface LiveResourceBlockStats {
  readonly capabilitiesChars: number
  readonly activeMcpCount: number
  readonly deferredMcpCount: number
  readonly unavailableMcpCount: number
}

function summarizeMcpTelemetry(
  mcpTools: readonly CapabilityMcpToolSummary[] | undefined,
  unavailableMcpServers: readonly string[] | undefined
): Pick<LiveResourceBlockStats, 'activeMcpCount' | 'deferredMcpCount' | 'unavailableMcpCount'> {
  let activeMcpCount = 0
  let deferredMcpCount = 0
  const connectedServers = new Set<string>()
  for (const item of mcpTools ?? []) {
    if (!item.name) continue
    if (item.active) activeMcpCount += 1
    else deferredMcpCount += 1
    const explicitServer = item.server?.trim()
    const explicitTool = item.tool?.trim()
    const server =
      explicitServer && explicitTool ? explicitServer : parseMcpToolName(item.name).server
    if (server) connectedServers.add(server)
  }
  const unavailableSet = new Set(
    (unavailableMcpServers ?? [])
      .map((name) => name.trim())
      .filter((name) => name.length > 0 && !connectedServers.has(name))
  )
  return {
    activeMcpCount,
    deferredMcpCount,
    unavailableMcpCount: unavailableSet.size
  }
}

function isWorkflowWrapperEntry(w: { wrapperKind?: string; id: string }): boolean {
  return (
    w.wrapperKind === 'workflow' || w.id.startsWith('workflow-') || w.id.includes('/workflows/')
  )
}

function shouldUseGroupedCapabilitiesLayout(options: LiveResourceBlockOptions): boolean {
  if (process.env.PHI_GROUPED_CAPABILITIES === '0') return false
  if (options.capabilitiesLayout === 'grouped') return true
  return options.capabilitiesLayout !== 'legacy' && options.executionProfile !== undefined
}

function buildLiveResourceBlockWithStats(
  loader: DefaultResourceLoader,
  snapshot: SessionResourceSnapshot,
  includeSkills: boolean,
  options: LiveResourceBlockOptions = {}
): { block: string; stats: LiveResourceBlockStats } {
  const wrapperSupported = options.executionProfile?.wrapperSupported !== false
  const specialists = (snapshot.phiAgents ?? [])
    .filter(supportsDelegationTool)
    .filter((agent) => wrapperSupported || agent.name !== 'Wrapper')
    .map((agent) => ({
      name: agent.name,
      description: agent.description,
      delegation: agent.delegation
    }))
  const delegatableSpecialistNames = new Set(specialists.map((agent) => agent.name))
  const skills = (includeSkills ? (snapshot.skills ?? []) : []).flatMap((skill) => {
    const summary = toSkillSummary(skill)
    if (!summary || specialistOwnersForMain(summary, delegatableSpecialistNames).length > 0) {
      return []
    }
    return [summary]
  })
  const wrappers = snapshot.capabilityCatalog?.installedWrappers ?? []
  const useGroupedLayout = shouldUseGroupedCapabilitiesLayout(options)
  const capabilitiesBlock = useGroupedLayout
    ? renderGroupedCapabilitiesBlock({
        executionProfile: options.executionProfile,
        installedPlugins: specialists,
        installedSkills: skills,
        mcpTools: options.mcpTools,
        unavailableMcpServers: options.unavailableMcpServers,
        installedWorkflows: wrappers.filter(isWorkflowWrapperEntry),
        ...projectCatalogPackagesForGroupedBlock(snapshot.capabilityCatalog?.catalogPackages)
      })
    : renderCapabilitiesBlock({
        mcpTools: options.mcpTools,
        unavailableMcpServers: options.unavailableMcpServers,
        wrappers: wrapperSupported ? wrappers : [],
        skills,
        specialists
      })
  const mcpTelemetry = summarizeMcpTelemetry(options.mcpTools, options.unavailableMcpServers)
  const context = loader
    .getAgentsFiles()
    .agentsFiles.map((file) => `--- ${file.path} ---\n${file.content}`)
  // In grouped layout, specialists are listed once in <phi_capabilities>;
  // <phi_agents> carries protocol rules only. Legacy layout retains full rollback parity.
  const agentLeaderPrompt = buildAgentLeaderPrompt(snapshot.phiAgents ?? [], {
    omitAgentList: useGroupedLayout && specialists.length > 0,
    wrapperSupported
  })
  const block = [
    LIVE_RESOURCE_PREFIX,
    'This is the current authoritative resource snapshot. It supersedes earlier persona, capability, skill, and context-file listings in this conversation.',
    ...(snapshot.personaMarkdown
      ? [
          `<persona>\nThe following user-authored persona customizes Phi's presentation and working style. It does not change safety, project instructions, evidence standards, or specialist tool ownership.\n\n${snapshot.personaMarkdown}\n</persona>`
        ]
      : []),
    `<context_files>\n${context.join('\n\n')}\n</context_files>`,
    ...(agentLeaderPrompt ? [agentLeaderPrompt] : []),
    ...(capabilitiesBlock ? [capabilitiesBlock] : []),
    '</phi_live_resource_snapshot>'
  ].join('\n')
  return {
    block,
    stats: {
      capabilitiesChars: capabilitiesBlock.length,
      ...mcpTelemetry
    }
  }
}

export function liveResourceBlock(
  loader: DefaultResourceLoader,
  snapshot: SessionResourceSnapshot,
  includeSkills: boolean,
  options: LiveResourceBlockOptions = {}
): string {
  return buildLiveResourceBlockWithStats(loader, snapshot, includeSkills, options).block
}

export function extractLiveSkillsPromptSection(
  systemPrompt: readonly string[]
): string | undefined {
  const liveBlock = systemPrompt.find((block) => block.startsWith(LIVE_RESOURCE_PREFIX))
  if (!liveBlock) return undefined
  const groupedMatch = liveBlock.match(
    /\[Skills · installed\]\n((?:(?!\[|<\/phi_capabilities>)[^\n]+\n?)+)/
  )
  if (groupedMatch?.[1]?.trim()) return groupedMatch[0].trim()
  const unifiedMatch = liveBlock.match(
    /Skills \(read via `read skill:\/\/<name>`\):\n((?:- [^\n]+\n?)+)/
  )
  if (unifiedMatch?.[1]?.trim()) return unifiedMatch[0].trim()
  const legacyMatch = liveBlock.match(/<skills>\n([\s\S]*?)\n<\/skills>/)
  if (!legacyMatch?.[1]?.trim()) return undefined
  return legacyMatch[0]
}

export interface LiveResourceDynamicDiscoveryOptions {
  /** Defaults to `'inject'`; pass `'shadow'` explicitly for telemetry-only opt-out. */
  readonly mode?: 'shadow' | 'inject'
  readonly getContext: (prompt: string) => DiscoveryContext | undefined
  readonly maxCandidates?: number
  readonly onDelivery?: (record: DiscoveryDeliveryRecord) => void
}

export function toCatalogEntriesFromSnapshot(
  snapshot: SessionResourceSnapshot,
  mcpTools: readonly CapabilityMcpToolSummary[] | undefined,
  loaderSkills?: readonly CapabilitySkillSummary[]
): CatalogCapabilityEntry[] {
  const catalog = snapshot.capabilityCatalog
  const generation = catalog?.generation ?? 'default'
  const entries: CatalogCapabilityEntry[] = []
  const installedWrapperIds = new Set<string>()

  for (const wrapper of catalog?.installedWrappers ?? []) {
    installedWrapperIds.add(wrapper.id)
    if (wrapper.packageId) installedWrapperIds.add(wrapper.packageId)
    const wrapperAliases = [
      ...(wrapper.tools ?? []),
      ...(wrapper.packageId && wrapper.packageId !== wrapper.id ? [wrapper.packageId] : [])
    ]
    entries.push({
      ref: {
        kind: 'wrapper',
        id: wrapper.id,
        ...(wrapper.source ? { source: wrapper.source as CapabilitySource } : {}),
        ...(wrapper.packageId ? { packageId: wrapper.packageId } : {})
      },
      title: wrapper.title,
      summary: wrapper.summary,
      ...(wrapper.wrapperKind ? { wrapperKind: wrapper.wrapperKind } : {}),
      ...(wrapper.familyId ? { familyId: wrapper.familyId } : {}),
      ...(wrapper.operation ? { operation: wrapper.operation } : {}),
      ...(wrapper.stage ? { stage: wrapper.stage } : {}),
      ...(wrapper.requiredSteps ? { requiredSteps: wrapper.requiredSteps } : {}),
      ...(wrapper.includedTools ? { includedTools: wrapper.includedTools } : {}),
      ...(wrapperAliases.length > 0 ? { aliases: wrapperAliases } : {}),
      ...(wrapper.tags ? { tags: wrapper.tags } : {}),
      ...(wrapper.version ? { version: wrapper.version } : {}),
      generation,
      ...(wrapper.platforms ? { platforms: wrapper.platforms as NodeJS.Platform[] } : {}),
      executionLocality: (wrapper.executionLocality as ExecutionLocality) ?? 'worker_local',
      ...(wrapper.inputs ? { inputs: wrapper.inputs } : {}),
      ...(wrapper.outputs ? { outputs: wrapper.outputs } : {}),
      installed: true
    })
  }

  const delegatableAgents = (snapshot.phiAgents ?? []).filter(
    (agent) => agent.name !== 'General' && supportsDelegationTool(agent)
  )
  const delegatableSpecialistNames = new Set(delegatableAgents.map((agent) => agent.name))
  const specialistSkillMetadata = new Map<string, { aliases: string[]; summaries: string[] }>()

  const installedSkillIds = new Set<string>()
  for (const skill of loaderSkills ?? []) {
    if (skill.hide === true) continue
    installedSkillIds.add(skill.name)
    const owners = specialistOwnersForMain(skill, delegatableSpecialistNames)
    if (owners.length > 0) {
      owners.forEach((owner) => {
        const bucket = specialistSkillMetadata.get(owner) ?? { aliases: [], summaries: [] }
        bucket.aliases.push(skill.name)
        if (skill.description) bucket.summaries.push(skill.description)
        specialistSkillMetadata.set(owner, bucket)
      })
      continue
    }
    const skillMeta = skill as { hasScripts?: boolean; scripts?: readonly unknown[] }
    const executable =
      skillMeta.hasScripts === true ||
      (Array.isArray(skillMeta.scripts) && skillMeta.scripts.length > 0)
    entries.push({
      ref: {
        kind: 'skill',
        id: skill.name,
        source: 'local_custom'
      },
      title: skill.name,
      summary: skill.description ?? '',
      generation,
      executionLocality: 'worker_local',
      installed: true,
      guidanceOnly: !executable
    })
  }

  for (const agent of delegatableAgents) {
    const attached = specialistSkillMetadata.get(agent.name)
    const mergedAliases = [
      ...(agent.pluginId ? [agent.pluginId] : []),
      ...(attached?.aliases ?? [])
    ]
    const mergedSummary = [agent.description ?? '', ...(attached?.summaries ?? [])]
      .filter((part) => part.trim().length > 0)
      .join(' ')
    entries.push({
      ref: {
        kind: 'specialist',
        id: agent.name,
        source: agent.pluginId ? 'plugin' : 'builtin',
        ...(agent.pluginId ? { packageId: agent.pluginId } : {})
      },
      title: agent.name,
      summary: mergedSummary,
      ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
      generation,
      executionLocality: 'worker_local',
      installed: true
    })
  }

  const connectedMcpServers = new Set<string>()
  const normMcpAlias = (value: string): string => value.trim().toLowerCase().replaceAll('_', '-')
  const mcpPackageByAlias = new Map<
    string,
    NonNullable<
      NonNullable<SessionResourceSnapshot['capabilityCatalog']>['catalogPackages']
    >[number]
  >()
  for (const candidatePkg of catalog?.catalogPackages ?? []) {
    if (candidatePkg.type !== 'mcp') continue
    const key = normMcpAlias(candidatePkg.id)
    if (!mcpPackageByAlias.has(key)) {
      mcpPackageByAlias.set(key, candidatePkg)
    }
  }
  for (const tool of mcpTools ?? []) {
    const parsed =
      tool.server && tool.tool
        ? { server: tool.server, tool: tool.tool }
        : parseMcpToolName(tool.name)
    const serverNorm = parsed.server ? normMcpAlias(parsed.server) : undefined
    if (serverNorm) connectedMcpServers.add(serverNorm)
    const toolNorm = normMcpAlias(tool.name)
    const pkg =
      (serverNorm !== undefined ? mcpPackageByAlias.get(serverNorm) : undefined) ??
      mcpPackageByAlias.get(toolNorm)
    const resolvedLocality =
      (pkg?.executionLocality as ExecutionLocality | undefined) ??
      (tool.executionLocality as ExecutionLocality | undefined) ??
      'desktop_host_bound'
    const mcpSummary = (tool as { description?: string }).description || pkg?.summary || undefined
    const mcpAliases = [
      ...(parsed.server ? [parsed.server] : []),
      ...(pkg?.id && pkg.id !== parsed.server ? [pkg.id] : []),
      ...(pkg?.title ? [pkg.title] : [])
    ]
    entries.push({
      ref: {
        kind: 'mcp',
        id: tool.name,
        server: parsed.server,
        tool: parsed.tool
      },
      title: `${parsed.server}/${parsed.tool}`,
      ...(mcpSummary ? { summary: mcpSummary } : {}),
      ...(mcpAliases.length > 0 ? { aliases: mcpAliases } : {}),
      generation,
      executionLocality: resolvedLocality,
      installed: true,
      active: tool.active,
      connected: true
    })
  }

  const installedPluginIds = new Set<string>(catalog?.installedPluginIds ?? [])
  for (const agent of snapshot.phiAgents ?? []) {
    if (agent.pluginId) installedPluginIds.add(agent.pluginId)
  }

  for (const pkg of catalog?.catalogPackages ?? []) {
    if (
      pkg.type !== 'wrapper' &&
      pkg.type !== 'skill' &&
      pkg.type !== 'mcp' &&
      pkg.type !== 'plugin'
    ) {
      continue
    }
    if (pkg.type === 'wrapper' && installedWrapperIds.has(pkg.id)) continue
    if (pkg.type === 'skill' && installedSkillIds.has(pkg.id)) continue
    if (pkg.type === 'plugin' && installedPluginIds.has(pkg.id)) continue
    if (pkg.type === 'mcp' && connectedMcpServers.has(normMcpAlias(pkg.id))) continue
    const pkgAliases = [
      ...(pkg.aliases ?? []),
      ...(pkg.tools ?? []),
      ...(pkg.entry ? [pkg.entry] : []),
      ...(pkg.wrapperKind === 'module' ? (pkg.includedTools ?? []) : [])
    ]
    entries.push({
      ref: {
        kind: pkg.type,
        id: pkg.id,
        source: (pkg.source as CapabilitySource) ?? 'official_package',
        packageId: pkg.id
      },
      title: pkg.title,
      summary: pkg.summary,
      ...(pkg.wrapperKind ? { wrapperKind: pkg.wrapperKind } : {}),
      ...(pkg.familyId ? { familyId: pkg.familyId } : {}),
      ...(pkg.operation ? { operation: pkg.operation } : {}),
      ...(pkg.stage ? { stage: pkg.stage } : {}),
      ...(pkg.requiredSteps ? { requiredSteps: pkg.requiredSteps } : {}),
      ...(pkg.includedTools ? { includedTools: pkg.includedTools } : {}),
      ...(pkgAliases.length > 0 ? { aliases: pkgAliases } : {}),
      ...(pkg.tags ? { tags: pkg.tags } : {}),
      ...(pkg.version ? { version: pkg.version } : {}),
      generation,
      ...(pkg.platforms ? { platforms: pkg.platforms as NodeJS.Platform[] } : {}),
      executionLocality:
        (pkg.executionLocality as ExecutionLocality) ??
        (pkg.type === 'mcp' ? 'desktop_host_bound' : 'worker_local'),
      ...(pkg.inputs ? { inputs: pkg.inputs } : {}),
      ...(pkg.outputs ? { outputs: pkg.outputs } : {}),
      installed: false
    })
  }

  return entries
}

/** Adds one replaceable, byte-stable resource block while preserving OMP's per-turn memory/policy prompt. */
function extractReadPathFromInput(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const record = input as Record<string, unknown>
  const raw =
    typeof record.path === 'string'
      ? record.path
      : typeof record.file_path === 'string'
        ? record.file_path
        : ''
  return raw.trim()
}

function isTaskSpecReadPath(filePath: string): boolean {
  if (!filePath || filePath.startsWith('skill://')) return false
  // Strip optional line-range suffix like `task.json:1-40`
  const withoutRange = filePath.replace(/:\d+(?:-\d+)?$/, '')
  const base = withoutRange.split(/[\\/]/).pop() ?? ''
  return TASK_SPEC_BASENAME_RE.test(base)
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (part): part is { type: 'text'; text: string } =>
        Boolean(part) &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string'
    )
    .map((part) => part.text)
    .join('\n')
}

export function createLiveResourcePromptExtension(options: {
  snapshot: SessionResourceSnapshot
  loader(): DefaultResourceLoader | undefined
  includeSkills: boolean
  listMcpSummaries?: () => readonly CapabilityMcpToolSummary[]
  listUnavailableMcpServers?: () => readonly string[]
  getRevision?: () => number
  diagnostics?: CapabilityDiagnosticsCollector
  dynamicDiscovery?: LiveResourceDynamicDiscoveryOptions
  executionProfile?: Pick<
    ExecutionProfile,
    'platform' | 'hostKind' | 'wrapperSupported' | 'activeTools'
  >
  getActiveTools?: () => ReadonlySet<string>
  capabilitiesLayout?: 'grouped' | 'legacy'
}): ExtensionFactory {
  let cachedFingerprint = ''
  let cachedBlock = ''
  let cachedStats: LiveResourceBlockStats = {
    capabilitiesChars: 0,
    activeMcpCount: 0,
    deferredMcpCount: 0,
    unavailableMcpCount: 0
  }
  let cachedCatalogKey = ''
  let cachedCatalogEntries: CatalogCapabilityEntry[] = []
  let lastDiscoveryContextKey = ''
  const recommendedKeys = new Set<string>()
  const diagnostics = options.diagnostics ?? getDefaultCapabilityDiagnostics()

  return (pi) => {
    // Silent proactive L1 discovery refresh when the agent reads a task specification file
    // (e.g. `task.json`, `instructions.md`) after a generic user prompt ("Read task.json...").
    // Delivers high-confidence `<phi_task_candidates>` via `additionalContext` with zero
    // blocked tool calls and zero extra LLM turns.
    if (options.dynamicDiscovery && options.dynamicDiscovery.mode !== 'shadow') {
      pi.on('tool_result', (event) => {
        if (!options.dynamicDiscovery || options.dynamicDiscovery.mode === 'shadow')
          return undefined
        if (event.toolName !== 'read' || event.isError === true) return undefined
        const readPath = extractReadPathFromInput(event.input)
        if (!isTaskSpecReadPath(readPath)) return undefined
        if (cachedCatalogEntries.length === 0) return undefined
        const rawText = extractToolResultText(event.content).trim()
        if (!rawText) return undefined
        const boundedPrompt = rawText.slice(0, MAX_TASK_SPEC_DISCOVERY_CHARS)
        const discoveryContext = options.dynamicDiscovery.getContext(boundedPrompt)
        if (!discoveryContext) return undefined
        const discStart = nowHighResMs()
        const delivery = discoverTaskCapabilities({
          catalog: cachedCatalogEntries,
          context: discoveryContext,
          mode: 'inject',
          maxCandidates: options.dynamicDiscovery.maxCandidates,
          alreadyRecommendedKeys: recommendedKeys
        })
        const discMs = Math.max(0, nowHighResMs() - discStart)
        recordCapabilityDiagnostic(
          {
            kind: 'task_discovery',
            contextKey: delivery.contextKey,
            catalogGeneration: delivery.catalogGeneration,
            mode: 'inject',
            retrievedCount: delivery.retrieved.length,
            deliveredCount: delivery.delivered.length,
            truncatedCount: delivery.truncatedByBudget.length,
            deliveredIds: delivery.delivered.map((d) => d.capability.id),
            durationMs: discMs
          },
          diagnostics
        )
        options.dynamicDiscovery.onDelivery?.(delivery)
        if (!delivery.injectedBlock) return undefined
        delivery.delivered.forEach((item) => {
          recommendedKeys.add(
            buildDiscoveryDeliveryDedupKey(
              item.canonicalKey,
              discoveryContext,
              item.contractVerificationPending ? 'pending' : 'verified'
            )
          )
        })
        return { additionalContext: delivery.injectedBlock }
      })
    }

    pi.on('before_agent_start', (event) => {
      const loader = options.loader()
      if (!loader) return undefined
      const startedAt = nowHighResMs()
      const revision = options.getRevision?.() ?? -1
      const agentsFiles = loader.getAgentsFiles().agentsFiles
      const unavailableMcpServers = options.listUnavailableMcpServers?.()
      const unversionedMcpTools = options.getRevision ? undefined : options.listMcpSummaries?.()
      const activeTools = options.getActiveTools?.()
      const effectiveProfile =
        options.executionProfile && activeTools
          ? { ...options.executionProfile, activeTools }
          : options.executionProfile
      const fingerprint = computeLiveResourceFingerprint({
        revision,
        includeSkills: options.includeSkills,
        agentsFiles,
        snapshot: options.snapshot,
        unavailableMcpServers,
        ...(unversionedMcpTools !== undefined ? { mcpTools: unversionedMcpTools } : {}),
        executionProfile: effectiveProfile,
        capabilitiesLayout: options.capabilitiesLayout
      })

      const canReuseCache = cachedBlock.length > 0 && fingerprint === cachedFingerprint
      if (!canReuseCache) {
        const rendered = buildLiveResourceBlockWithStats(
          loader,
          options.snapshot,
          options.includeSkills,
          {
            mcpTools: unversionedMcpTools ?? options.listMcpSummaries?.(),
            unavailableMcpServers,
            executionProfile: effectiveProfile,
            capabilitiesLayout: options.capabilitiesLayout
          }
        )
        cachedFingerprint = fingerprint
        cachedBlock = rendered.block
        cachedStats = rendered.stats
      }
      const liveBlock = cachedBlock
      const renderMs = Math.max(0, nowHighResMs() - startedAt)
      recordCapabilityDiagnostic(
        {
          kind: 'prompt_render',
          revision,
          cacheHit: canReuseCache,
          renderMs,
          capabilitiesChars: cachedStats.capabilitiesChars,
          activeMcpCount: cachedStats.activeMcpCount,
          deferredMcpCount: cachedStats.deferredMcpCount,
          unavailableMcpCount: cachedStats.unavailableMcpCount
        },
        diagnostics
      )

      let taskCandidatesBlock: string | undefined
      if (options.dynamicDiscovery && typeof event.prompt === 'string' && event.prompt.trim()) {
        const discoveryContext = options.dynamicDiscovery.getContext(event.prompt)
        if (discoveryContext) {
          const nextContextKey = `${buildDiscoveryContextKey(discoveryContext)}|fp:${fingerprint}`
          if (nextContextKey !== lastDiscoveryContextKey) {
            recommendedKeys.clear()
            lastDiscoveryContextKey = nextContextKey
          }
          const discStart = nowHighResMs()
          const discoveryMode = options.dynamicDiscovery.mode === 'shadow' ? 'shadow' : 'inject'
          const loaderSkills = options.includeSkills
            ? (options.snapshot.skills && options.snapshot.skills.length > 0
                ? options.snapshot.skills
                : (loader.getSkills?.().skills ?? [])
              )
                .map(toSkillSummary)
                .filter((s): s is CapabilitySkillSummary => s !== undefined)
            : undefined
          const liveMcpTools = unversionedMcpTools ?? options.listMcpSummaries?.()
          const catalogKey = `${fingerprint}|ls:${(loaderSkills ?? []).map((s) => `${s.name}:${s.description ?? ''}`).join('\x1f')}|mcp:${(liveMcpTools ?? []).map((m) => `${m.name}:${m.active ? 1 : 0}`).join('\x1f')}`
          if (catalogKey !== cachedCatalogKey) {
            cachedCatalogEntries = toCatalogEntriesFromSnapshot(
              options.snapshot,
              liveMcpTools,
              loaderSkills
            )
            cachedCatalogKey = catalogKey
          }
          const catalogEntries = cachedCatalogEntries
          const delivery = discoverTaskCapabilities({
            catalog: catalogEntries,
            context: discoveryContext,
            mode: discoveryMode,
            maxCandidates: options.dynamicDiscovery.maxCandidates,
            alreadyRecommendedKeys: recommendedKeys
          })
          const discMs = Math.max(0, nowHighResMs() - discStart)
          if (discoveryMode === 'inject' && delivery.injectedBlock) {
            taskCandidatesBlock = delivery.injectedBlock
            delivery.delivered.forEach((item) => {
              recommendedKeys.add(
                buildDiscoveryDeliveryDedupKey(
                  item.canonicalKey,
                  discoveryContext,
                  item.contractVerificationPending ? 'pending' : 'verified'
                )
              )
            })
          }
          recordCapabilityDiagnostic(
            {
              kind: 'task_discovery',
              contextKey: delivery.contextKey,
              catalogGeneration: delivery.catalogGeneration,
              mode: discoveryMode,
              retrievedCount: delivery.retrieved.length,
              deliveredCount: delivery.delivered.length,
              truncatedCount: delivery.truncatedByBudget.length,
              deliveredIds: delivery.delivered.map((d) => d.capability.id),
              durationMs: discMs
            },
            diagnostics
          )
          options.dynamicDiscovery.onDelivery?.(delivery)
        }
      }

      return {
        systemPrompt: [
          ...event.systemPrompt
            .filter(
              (block) =>
                !block.startsWith(LIVE_RESOURCE_PREFIX) &&
                !block.startsWith('<phi_agents>') &&
                !block.startsWith(CAPABILITY_HINT_PREFIX) &&
                !block.startsWith(TASK_CANDIDATES_PREFIX)
            )
            .map((block) => {
              let cleaned = block
                .replace(EMBEDDED_PHI_AGENTS_BLOCK, '')
                .replace(EMBEDDED_CAPABILITY_HINT_BLOCK, '')
                .replace(EMBEDDED_TASK_CANDIDATES_BLOCK, '')
              if (options.includeSkills) {
                cleaned = cleaned.replace(EMBEDDED_SKILLS_BLOCK, '')
              }
              return cleaned.trim()
            })
            .filter(Boolean),
          liveBlock,
          ...(taskCandidatesBlock ? [taskCandidatesBlock] : [])
        ]
      }
    })
  }
}
