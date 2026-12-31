import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import type { DefaultResourceLoader } from './session-factory'
import type { SessionResourceSnapshot } from './session-resource-input'
import {
  captureFastResourceSnapshot,
  computeLiveResourceFingerprint,
  matchesFastResourceSnapshot,
  type FastResourceSnapshot,
  type FingerprintEvalInput
} from './live-resource-fingerprint'
import { buildAgentLeaderPrompt } from '../../agents/leader-prompt'
import { supportsDelegationTool } from './session-agent-tools'
import {
  isMainAttachedSkill,
  isWorkflowWrapperSummary,
  parseMcpToolName,
  projectCatalogPackagesForGroupedBlock,
  renderCapabilitiesBlock,
  renderGroupedCapabilitiesBlock,
  type CapabilityMcpToolSummary,
  type CapabilitySkillSummary
} from '../phi-extension/lib/capabilities-block'
import {
  extractEnvDiscoveryGoal,
  extractTaskSpecReadGoal,
  extractTaskSpecReadKey
} from '../phi-extension/lib/passive-discovery-signals'
import type { ExecutionProfile } from '../phi-extension/lib/execution-profile'
import {
  getDefaultCapabilityDiagnostics,
  nowHighResMs,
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
import { extractInterruptedTurnDiscoveryPrompt } from './interrupted-turn-discovery'

const LIVE_RESOURCE_PREFIX = '<phi_live_resource_snapshot>'
const CAPABILITY_HINT_PREFIX = '<phi_capability_hint>'
const TASK_CANDIDATES_PREFIX = '<phi_task_candidates'
const MAX_PASSIVE_READ_DISCOVERY_CHECKS = 8
const MAX_PASSIVE_ENV_DISCOVERY_CHECKS = 12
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
  const hasScripts = value.hasScripts === true || (scripts !== undefined && scripts.length > 0)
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

const isWorkflowWrapperEntry = isWorkflowWrapperSummary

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
    if (
      !summary ||
      !isMainAttachedSkill(summary.attachTo) ||
      specialistOwnersForMain(summary, delegatableSpecialistNames).length > 0
    ) {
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
        installedWrappers: wrappers.filter((w) => !isWorkflowWrapperEntry(w)),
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
    if (wrapper.entry) installedWrapperIds.add(wrapper.entry)
    if (wrapper.packageId) installedWrapperIds.add(wrapper.packageId)
    const wrapperAliases = [
      ...(wrapper.aliases ?? []),
      ...(wrapper.tools ?? []),
      ...(wrapper.entry && wrapper.entry !== wrapper.id ? [wrapper.entry] : []),
      ...(wrapper.packageId && wrapper.packageId !== wrapper.id ? [wrapper.packageId] : []),
      ...(wrapper.wrapperKind === 'module' ? (wrapper.includedTools ?? []) : [])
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
    if (!isMainAttachedSkill(skill.attachTo)) continue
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

function cleanBaseSystemPromptBlocks(
  systemPrompt: readonly string[],
  includeSkills: boolean
): string[] {
  const out: string[] = []
  for (let i = 0; i < systemPrompt.length; i += 1) {
    const block = systemPrompt[i]!
    if (
      block.startsWith(LIVE_RESOURCE_PREFIX) ||
      block.startsWith('<phi_agents>') ||
      block.startsWith(CAPABILITY_HINT_PREFIX) ||
      block.startsWith(TASK_CANDIDATES_PREFIX)
    ) {
      continue
    }
    if (!block.includes('<')) {
      const trimmed = block.trim()
      if (trimmed) out.push(trimmed)
      continue
    }
    let cleaned = block
    if (cleaned.includes('<phi_')) {
      cleaned = cleaned
        .replace(EMBEDDED_PHI_AGENTS_BLOCK, '')
        .replace(EMBEDDED_CAPABILITY_HINT_BLOCK, '')
        .replace(EMBEDDED_TASK_CANDIDATES_BLOCK, '')
    }
    if (includeSkills && cleaned.includes('<skills>')) {
      cleaned = cleaned.replace(EMBEDDED_SKILLS_BLOCK, '')
    }
    const trimmed = cleaned.trim()
    if (trimmed) out.push(trimmed)
  }
  return out
}

interface DiscoveryMemoEntry {
  readonly catalogRef: readonly CatalogCapabilityEntry[]
  readonly contextKey: string
  readonly prompt: string
  readonly mode: 'shadow' | 'inject'
  readonly maxCandidates: number | undefined
  readonly recommendedVersion: number
  readonly delivery: DiscoveryDeliveryRecord
  readonly deliveredIds: readonly string[]
  readonly dedupKeys: readonly string[]
}

function recordNewDedupKeys(dedupKeys: readonly string[], recommendedKeys: Set<string>): boolean {
  let added = false
  for (let i = 0; i < dedupKeys.length; i += 1) {
    const key = dedupKeys[i]!
    if (!recommendedKeys.has(key)) {
      recommendedKeys.add(key)
      added = true
    }
  }
  return added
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
  let lastFastSnap: FastResourceSnapshot | null = null
  let cachedFingerprint = ''
  let cachedBlock = ''
  let cachedStats: LiveResourceBlockStats = {
    capabilitiesChars: 0,
    activeMcpCount: 0,
    deferredMcpCount: 0,
    unavailableMcpCount: 0
  }
  let cachedCatalogKey = ''
  let cachedCatalogRevision = Number.NaN
  let cachedCatalogEntries: CatalogCapabilityEntry[] = []
  let lastDiscoveryContextKey = ''
  const recommendedKeys = new Set<string>()
  let recommendedKeysVersion = 0
  let passiveReadDiscoveryChecks = 0
  let passiveEnvDiscoveryChecks = 0
  const checkedReadKeys = new Set<string>()
  const checkedEnvGoals = new Set<string>()
  let cachedDiscoveryMemo: DiscoveryMemoEntry | null = null
  let cachedBasePromptRef: readonly string[] | null = null
  let cachedCleanedBasePrompt: string[] = []
  let cachedSteadyPromptBlock = ''
  let cachedSteadyPromptArray: string[] = []
  const diagnostics = options.diagnostics ?? getDefaultCapabilityDiagnostics()

  const computeSnapshotCatalogSig = (): string => {
    const cat = options.snapshot.capabilityCatalog
    const agentsSig = (options.snapshot.phiAgents ?? [])
      .map((a) => `${a.name}:${a.pluginId ?? ''}:${a.description ?? ''}`)
      .join('\x1f')
    if (!cat) return `nocat|ag:${agentsSig}`
    const wrapSig = (cat.installedWrappers ?? [])
      .map((w) => `${w.id}:${w.version ?? ''}`)
      .join('\x1f')
    const pkgSig = (cat.catalogPackages ?? [])
      .map((pkg) => `${pkg.id}:${pkg.installed ? 1 : 0}`)
      .join('\x1f')
    const plugSig = (cat.installedPluginIds ?? []).join(',')
    return `gen:${cat.generation ?? ''}|w:${wrapSig}|p:${pkgSig}|ip:${plugSig}|ag:${agentsSig}`
  }

  const refreshCatalogEntries = (
    revision: number,
    liveMcpTools: readonly CapabilityMcpToolSummary[] | undefined
  ): CatalogCapabilityEntry[] => {
    const loader = options.loader()
    const loaderSkills = options.includeSkills
      ? (options.snapshot.skills && options.snapshot.skills.length > 0
          ? options.snapshot.skills
          : (loader?.getSkills?.().skills ?? [])
        )
          .map(toSkillSummary)
          .filter((s): s is CapabilitySkillSummary => s !== undefined)
      : undefined
    const catalogKey = `rev:${revision}|${computeSnapshotCatalogSig()}|ls:${(loaderSkills ?? []).map((s) => `${s.name}:${s.description ?? ''}`).join('\x1f')}|mcp:${(liveMcpTools ?? []).map((m) => `${m.name}:${m.active ? 1 : 0}`).join('\x1f')}`
    if (catalogKey !== cachedCatalogKey) {
      cachedCatalogEntries = toCatalogEntriesFromSnapshot(
        options.snapshot,
        liveMcpTools,
        loaderSkills
      )
      cachedCatalogKey = catalogKey
    }
    cachedCatalogRevision = revision
    return cachedCatalogEntries
  }

  return (pi) => {
    const dynamicDiscovery = options.dynamicDiscovery
    if (dynamicDiscovery && dynamicDiscovery.mode !== 'shadow') {
      pi.on('tool_result', (event) => {
        let boundedPrompt: string | undefined
        let pendingReadKey: string | undefined
        let pendingEnvKey: string | undefined
        if (event.toolName === 'read') {
          if (event.isError === true) return undefined
          if (passiveReadDiscoveryChecks >= MAX_PASSIVE_READ_DISCOVERY_CHECKS) return undefined
          const readKey = extractTaskSpecReadKey(event.input)
          if (!readKey || checkedReadKeys.has(readKey)) return undefined
          boundedPrompt = extractTaskSpecReadGoal(event.input, event.content)
          if (!boundedPrompt) return undefined
          pendingReadKey = readKey
        } else if (event.toolName === 'env_diagnose' || event.toolName === 'env_request') {
          if (passiveEnvDiscoveryChecks >= MAX_PASSIVE_ENV_DISCOVERY_CHECKS) return undefined
          boundedPrompt = extractEnvDiscoveryGoal(event.toolName, event.input)
          if (!boundedPrompt) return undefined
          const envKey = `${event.toolName}:${boundedPrompt.toLowerCase()}`
          if (checkedEnvGoals.has(envKey)) return undefined
          pendingEnvKey = envKey
        }
        if (!boundedPrompt) return undefined
        const liveRevision = options.getRevision?.() ?? -1
        if (
          cachedCatalogEntries.length === 0 ||
          !options.getRevision ||
          liveRevision !== cachedCatalogRevision
        ) {
          refreshCatalogEntries(liveRevision, options.listMcpSummaries?.())
        }
        if (cachedCatalogEntries.length === 0) return undefined
        const discoveryContext = dynamicDiscovery.getContext(boundedPrompt)
        if (!discoveryContext) return undefined
        if (pendingReadKey !== undefined) {
          checkedReadKeys.add(pendingReadKey)
          passiveReadDiscoveryChecks += 1
        } else if (pendingEnvKey !== undefined) {
          checkedEnvGoals.add(pendingEnvKey)
          passiveEnvDiscoveryChecks += 1
        }
        const discStart = nowHighResMs()
        const delivery = discoverTaskCapabilities({
          catalog: cachedCatalogEntries,
          context: discoveryContext,
          mode: 'inject',
          maxCandidates: dynamicDiscovery.maxCandidates,
          alreadyRecommendedKeys: recommendedKeys,
          skipDiscussionFilter: true
        })
        const discMs = Math.max(0, nowHighResMs() - discStart)
        diagnostics.record({
          kind: 'task_discovery',
          timestampMs: 0,
          contextKey: delivery.contextKey,
          catalogGeneration: delivery.catalogGeneration,
          mode: 'inject',
          retrievedCount: delivery.retrieved.length,
          deliveredCount: delivery.delivered.length,
          truncatedCount: delivery.truncatedByBudget.length,
          deliveredIds: delivery.delivered.map((d) => d.capability.id),
          durationMs: discMs
        })
        dynamicDiscovery.onDelivery?.(delivery)
        if (!delivery.injectedBlock) return undefined
        const dedupKeys = delivery.delivered.map((item) =>
          buildDiscoveryDeliveryDedupKey(
            item.canonicalKey,
            discoveryContext,
            item.contractVerificationPending ? 'pending' : 'verified'
          )
        )
        if (recordNewDedupKeys(dedupKeys, recommendedKeys)) recommendedKeysVersion += 1
        return { additionalContext: delivery.injectedBlock }
      })
    }

    pi.on('before_agent_start', (event, ctx) => {
      const loader = options.loader()
      if (!loader) return undefined
      const revision = options.getRevision?.() ?? -1
      const agentsFiles = loader.getAgentsFiles().agentsFiles
      const unavailableMcpServers = options.listUnavailableMcpServers?.()
      const unversionedMcpTools = options.getRevision ? undefined : options.listMcpSummaries?.()
      const activeTools = options.getActiveTools?.()
      const fpInput: FingerprintEvalInput = {
        revision,
        includeSkills: options.includeSkills,
        agentsFiles,
        snapshot: options.snapshot,
        unavailableMcpServers,
        mcpTools: unversionedMcpTools,
        baseProfile: options.executionProfile,
        activeTools,
        capabilitiesLayout: options.capabilitiesLayout
      }
      let fingerprint: string
      let fastHit = false
      if (lastFastSnap && matchesFastResourceSnapshot(fpInput, lastFastSnap)) {
        fingerprint = lastFastSnap.digest
        fastHit = true
      } else {
        fingerprint = computeLiveResourceFingerprint(fpInput)
        lastFastSnap = captureFastResourceSnapshot(fpInput, fingerprint)
      }

      const canReuseCache = cachedBlock.length > 0 && fingerprint === cachedFingerprint
      let renderMs = 0
      if (!canReuseCache) {
        const startedAt = nowHighResMs()
        const effectiveProfile =
          options.executionProfile && activeTools
            ? { ...options.executionProfile, activeTools }
            : options.executionProfile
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
        renderMs = Math.max(0, nowHighResMs() - startedAt)
      } else if (!fastHit) {
        renderMs = 0
      }

      const liveBlock = cachedBlock
      diagnostics.record({
        kind: 'prompt_render',
        timestampMs: 0,
        revision,
        cacheHit: canReuseCache,
        renderMs,
        capabilitiesChars: cachedStats.capabilitiesChars,
        activeMcpCount: cachedStats.activeMcpCount,
        deferredMcpCount: cachedStats.deferredMcpCount,
        unavailableMcpCount: cachedStats.unavailableMcpCount
      })

      let taskCandidatesBlock: string | undefined
      if (options.dynamicDiscovery && typeof event.prompt === 'string' && event.prompt.length > 0) {
        const hasSnapshotSkills =
          !options.includeSkills ||
          Boolean(options.snapshot.skills && options.snapshot.skills.length > 0)
        const canReuseCatalogDirectly =
          canReuseCache &&
          cachedCatalogEntries.length > 0 &&
          Boolean(options.getRevision) &&
          revision === cachedCatalogRevision &&
          hasSnapshotSkills

        const discoveryMode = options.dynamicDiscovery.mode === 'shadow' ? 'shadow' : 'inject'
        if (!canReuseCatalogDirectly) {
          refreshCatalogEntries(revision, unversionedMcpTools ?? options.listMcpSummaries?.())
        }

        const catalogEntries = cachedCatalogEntries
        let memoHit: DiscoveryMemoEntry | null = null
        let discMs = 0
        if (event.prompt.trim().length > 0) {
          const discStart = nowHighResMs()
          const discoveryContext = options.dynamicDiscovery.getContext(event.prompt)
          if (discoveryContext) {
            const nextContextKey = `${buildDiscoveryContextKey(discoveryContext)}|fp:${fingerprint}`
            if (nextContextKey !== lastDiscoveryContextKey) {
              if (recommendedKeys.size > 0) {
                recommendedKeys.clear()
                recommendedKeysVersion += 1
              }
              passiveReadDiscoveryChecks = 0
              passiveEnvDiscoveryChecks = 0
              checkedReadKeys.clear()
              checkedEnvGoals.clear()
              lastDiscoveryContextKey = nextContextKey
            }
            if (
              cachedDiscoveryMemo &&
              cachedDiscoveryMemo.catalogRef === catalogEntries &&
              cachedDiscoveryMemo.contextKey === nextContextKey &&
              cachedDiscoveryMemo.prompt === event.prompt &&
              cachedDiscoveryMemo.mode === discoveryMode &&
              cachedDiscoveryMemo.maxCandidates === options.dynamicDiscovery.maxCandidates &&
              cachedDiscoveryMemo.recommendedVersion === recommendedKeysVersion
            ) {
              memoHit = cachedDiscoveryMemo
            } else {
              const versionAtCompute = recommendedKeysVersion
              const delivery = discoverTaskCapabilities({
                catalog: catalogEntries,
                context: discoveryContext,
                mode: discoveryMode,
                maxCandidates: options.dynamicDiscovery.maxCandidates,
                alreadyRecommendedKeys: recommendedKeys
              })
              memoHit = {
                catalogRef: catalogEntries,
                contextKey: nextContextKey,
                prompt: event.prompt,
                mode: discoveryMode,
                maxCandidates: options.dynamicDiscovery.maxCandidates,
                recommendedVersion: versionAtCompute,
                delivery,
                deliveredIds: delivery.delivered.map((d) => d.capability.id),
                dedupKeys: delivery.delivered.map((item) =>
                  buildDiscoveryDeliveryDedupKey(
                    item.canonicalKey,
                    discoveryContext,
                    item.contractVerificationPending ? 'pending' : 'verified'
                  )
                )
              }
              cachedDiscoveryMemo = memoHit
            }
            if (memoHit && memoHit.delivery.delivered.length === 0) {
              const branch = (
                ctx as { sessionManager?: { getBranch?: () => readonly unknown[] } } | undefined
              )?.sessionManager?.getBranch?.()
              const continuationPrompt = extractInterruptedTurnDiscoveryPrompt(branch, event.prompt)
              const continuationContext = continuationPrompt
                ? options.dynamicDiscovery.getContext(continuationPrompt)
                : undefined
              if (continuationContext) {
                const continuationDelivery = discoverTaskCapabilities({
                  catalog: catalogEntries,
                  context: continuationContext,
                  mode: discoveryMode,
                  maxCandidates: options.dynamicDiscovery.maxCandidates
                })
                if (continuationDelivery.delivered.length > 0) {
                  memoHit = {
                    catalogRef: catalogEntries,
                    contextKey: nextContextKey,
                    prompt: event.prompt,
                    mode: discoveryMode,
                    maxCandidates: options.dynamicDiscovery.maxCandidates,
                    recommendedVersion: recommendedKeysVersion,
                    delivery: continuationDelivery,
                    deliveredIds: continuationDelivery.delivered.map((d) => d.capability.id),
                    dedupKeys: continuationDelivery.delivered.map((item) =>
                      buildDiscoveryDeliveryDedupKey(
                        item.canonicalKey,
                        continuationContext,
                        item.contractVerificationPending ? 'pending' : 'verified'
                      )
                    )
                  }
                }
              }
            }
          }
          discMs = Math.max(0, nowHighResMs() - discStart)
        }

        if (memoHit) {
          const { delivery, deliveredIds, dedupKeys } = memoHit
          if (discoveryMode === 'inject' && delivery.injectedBlock) {
            taskCandidatesBlock = delivery.injectedBlock
            if (recordNewDedupKeys(dedupKeys, recommendedKeys)) recommendedKeysVersion += 1
          }
          diagnostics.record({
            kind: 'task_discovery',
            timestampMs: 0,
            contextKey: delivery.contextKey,
            catalogGeneration: delivery.catalogGeneration,
            mode: discoveryMode,
            retrievedCount: delivery.retrieved.length,
            deliveredCount: delivery.delivered.length,
            truncatedCount: delivery.truncatedByBudget.length,
            deliveredIds,
            durationMs: discMs
          })
          options.dynamicDiscovery.onDelivery?.(delivery)
        }
      }

      if (event.systemPrompt !== cachedBasePromptRef || liveBlock !== cachedSteadyPromptBlock) {
        if (event.systemPrompt !== cachedBasePromptRef) {
          cachedCleanedBasePrompt = cleanBaseSystemPromptBlocks(
            event.systemPrompt,
            options.includeSkills
          )
          cachedBasePromptRef = event.systemPrompt
        }
        cachedSteadyPromptBlock = liveBlock
        cachedSteadyPromptArray = [...cachedCleanedBasePrompt, liveBlock]
      }

      const steadyLen = cachedSteadyPromptArray.length
      if (taskCandidatesBlock) {
        return {
          systemPrompt:
            steadyLen === 2
              ? [cachedSteadyPromptArray[0]!, cachedSteadyPromptArray[1]!, taskCandidatesBlock]
              : [...cachedSteadyPromptArray, taskCandidatesBlock]
        }
      }
      return {
        systemPrompt:
          steadyLen === 2
            ? [cachedSteadyPromptArray[0]!, cachedSteadyPromptArray[1]!]
            : cachedSteadyPromptArray.slice()
      }
    })
  }
}
