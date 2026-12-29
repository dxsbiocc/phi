import { stableCompare } from '../phi-extension/lib/capability-text-utils'
import type { SessionResourceSnapshot } from './session-resource-input'
import { getCapabilityIndexEpoch } from '../../packages/capability-index-store'
import type { CapabilityMcpToolSummary } from '../phi-extension/lib/capabilities-block'
import type { ExecutionProfile } from '../phi-extension/lib/execution-profile'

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
    for (const f of [pkg.entry, pkg.wrapperKind, pkg.stage, pkg.version, pkg.summary]) {
      sub.feedString(f ?? '')
    }
    sub.feedString((pkg.tags ?? []).join(','))
    sub.feedString((pkg.aliases ?? []).join(','))
    sub.feedString((pkg.tools ?? []).join(','))
  }
  const digest = sub.digest()
  catalogPackagesHashCache.set(catalogPackages, digest)
  return digest
}

function feedSkillsFingerprint(hasher: FingerprintHasher, skills: readonly unknown[]): void {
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
  hasher: FingerprintHasher,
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
      wrapper.entry,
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
  hasher: FingerprintHasher,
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

export interface FingerprintEvalInput {
  readonly revision: number
  readonly includeSkills: boolean
  readonly agentsFiles: readonly { path: string; content: string }[]
  readonly snapshot: SessionResourceSnapshot
  readonly unavailableMcpServers?: readonly string[]
  readonly mcpTools?: readonly CapabilityMcpToolSummary[]
  readonly baseProfile?: Pick<
    ExecutionProfile,
    'platform' | 'hostKind' | 'wrapperSupported' | 'activeTools'
  >
  readonly activeTools?: ReadonlySet<string>
  readonly capabilitiesLayout?: 'grouped' | 'legacy'
}

function resolveCanActivateFlag(input: FingerprintEvalInput): boolean {
  const tools = input.activeTools ?? input.baseProfile?.activeTools
  return !tools || tools.has('capability_activate')
}

function feedProfileHeaderFingerprint(
  hasher: FingerprintHasher,
  input: FingerprintEvalInput
): void {
  hasher.feedNumber(input.revision)
  hasher.feedNumber(getCapabilityIndexEpoch())
  hasher.feedNumber(input.includeSkills ? 1 : 0)
  hasher.feedString(input.capabilitiesLayout ?? '')
  hasher.feedString(input.baseProfile?.platform ?? '')
  hasher.feedString(input.baseProfile?.hostKind ?? '')
  hasher.feedNumber(input.baseProfile?.wrapperSupported === false ? 0 : 1)
  hasher.feedNumber(resolveCanActivateFlag(input) ? 1 : 0)
  hasher.feedString(input.snapshot.personaMarkdown ?? '')
}

function feedAgentsAndFilesFingerprint(
  hasher: FingerprintHasher,
  agentsFiles: readonly { path: string; content: string }[],
  phiAgents: SessionResourceSnapshot['phiAgents']
): void {
  hasher.feedNumber(agentsFiles.length)
  for (const file of agentsFiles) {
    hasher.feedString(file.path)
    hasher.feedString(file.content)
  }
  const agents = phiAgents ?? []
  hasher.feedNumber(agents.length)
  for (const agent of agents) {
    hasher.feedString(agent.name)
    hasher.feedString(agent.description)
    hasher.feedString(agent.delegation ?? '')
    hasher.feedString(agent.invocation ?? '')
  }
}

export function computeLiveResourceFingerprint(input: FingerprintEvalInput): string {
  const hasher = createFingerprintHasher()
  feedProfileHeaderFingerprint(hasher, input)
  feedAgentsAndFilesFingerprint(hasher, input.agentsFiles, input.snapshot.phiAgents)
  feedSkillsFingerprint(hasher, input.includeSkills ? (input.snapshot.skills ?? []) : [])
  feedCatalogFingerprint(hasher, input.snapshot.capabilityCatalog)
  feedMcpFingerprint(hasher, input.unavailableMcpServers, input.mcpTools)
  return hasher.digest()
}

export interface FastResourceSnapshot {
  readonly digest: string
  readonly revision: number
  readonly epoch: number
  readonly includeSkills: boolean
  readonly layout: string
  readonly platform: string
  readonly hostKind: string
  readonly wrapperSupported: boolean
  readonly toolsRef: unknown
  readonly canActivate: boolean
  readonly persona: string
  readonly catalogGeneration: string
  readonly catalogPackagesRef: unknown
  readonly filePaths: readonly string[]
  readonly fileContents: readonly string[]
  readonly skillNames: readonly unknown[]
  readonly skillDescs: readonly unknown[]
  readonly skillHides: readonly boolean[]
  readonly skillAttachRefs: readonly unknown[]
  readonly agentRefs: readonly unknown[]
  readonly agentDelegations: readonly unknown[]
  readonly pluginIds: readonly string[]
  readonly wrapperRefs: readonly unknown[]
  readonly wrapperIds: readonly string[]
  readonly wrapperSummaries: readonly (string | undefined)[]
  readonly unavailServers: readonly string[]
  readonly hasMcpTools: boolean
  readonly mcpRefs: readonly unknown[]
  readonly mcpNames: readonly string[]
  readonly mcpActives: readonly boolean[]
}

function captureSkillFieldArrays(skills: readonly unknown[]): {
  skillNames: unknown[]
  skillDescs: unknown[]
  skillHides: boolean[]
  skillAttachRefs: unknown[]
} {
  const len = skills.length
  const skillNames: unknown[] = new Array(len)
  const skillDescs: unknown[] = new Array(len)
  const skillHides: boolean[] = new Array(len)
  const skillAttachRefs: unknown[] = new Array(len)
  for (let i = 0; i < len; i += 1) {
    const raw = skills[i]
    if (raw && typeof raw === 'object') {
      const s = raw as { name?: unknown; description?: unknown; hide?: unknown; attachTo?: unknown }
      skillNames[i] = s.name
      skillDescs[i] = s.description
      skillHides[i] = s.hide === true
      skillAttachRefs[i] = s.attachTo
    } else {
      skillNames[i] = null
      skillDescs[i] = null
      skillHides[i] = false
      skillAttachRefs[i] = null
    }
  }
  return { skillNames, skillDescs, skillHides, skillAttachRefs }
}

function captureMcpFieldArrays(mcpTools: readonly CapabilityMcpToolSummary[] | undefined): {
  hasMcpTools: boolean
  mcpRefs: unknown[]
  mcpNames: string[]
  mcpActives: boolean[]
} {
  if (!mcpTools) {
    return { hasMcpTools: false, mcpRefs: [], mcpNames: [], mcpActives: [] }
  }
  return {
    hasMcpTools: true,
    mcpRefs: mcpTools.slice(),
    mcpNames: mcpTools.map((t) => t.name),
    mcpActives: mcpTools.map((t) => t.active)
  }
}

export function captureFastResourceSnapshot(
  input: FingerprintEvalInput,
  digest: string
): FastResourceSnapshot {
  const skills = input.includeSkills ? (input.snapshot.skills ?? []) : []
  const agents = input.snapshot.phiAgents ?? []
  const catalog = input.snapshot.capabilityCatalog
  const wrappers = catalog?.installedWrappers ?? []
  const tools = input.activeTools ?? input.baseProfile?.activeTools
  return {
    digest,
    revision: input.revision,
    epoch: getCapabilityIndexEpoch(),
    includeSkills: input.includeSkills,
    layout: input.capabilitiesLayout ?? '',
    platform: input.baseProfile?.platform ?? '',
    hostKind: input.baseProfile?.hostKind ?? '',
    wrapperSupported: input.baseProfile?.wrapperSupported !== false,
    toolsRef: tools,
    canActivate: resolveCanActivateFlag(input),
    persona: input.snapshot.personaMarkdown ?? '',
    catalogGeneration: catalog?.generation ?? '',
    catalogPackagesRef: catalog?.catalogPackages,
    filePaths: input.agentsFiles.map((f) => f.path),
    fileContents: input.agentsFiles.map((f) => f.content),
    ...captureSkillFieldArrays(skills),
    agentRefs: agents.slice(),
    agentDelegations: agents.map((a) => a.delegation),
    pluginIds: (catalog?.installedPluginIds ?? []).slice(),
    wrapperRefs: wrappers.slice(),
    wrapperIds: wrappers.map((w) => w.id),
    wrapperSummaries: wrappers.map((w) => w.summary),
    unavailServers: (input.unavailableMcpServers ?? []).slice(),
    ...captureMcpFieldArrays(input.mcpTools)
  }
}

function matchesSkillsArrayFast(skills: readonly unknown[], prev: FastResourceSnapshot): boolean {
  const { skillNames, skillDescs, skillHides, skillAttachRefs } = prev
  const skillLen = skills.length
  if (skillLen !== skillNames.length) return false
  for (let i = 0; i < skillLen; i += 1) {
    const raw = skills[i]
    if (!raw || typeof raw !== 'object') {
      if (skillNames[i] !== null) return false
      continue
    }
    const s = raw as { name?: unknown; description?: unknown; hide?: unknown; attachTo?: unknown }
    if (
      s.name !== skillNames[i] ||
      s.description !== skillDescs[i] ||
      (s.hide === true) !== skillHides[i] ||
      s.attachTo !== skillAttachRefs[i]
    ) {
      return false
    }
  }
  return true
}

function matchesAgentsFast(
  phiAgents: SessionResourceSnapshot['phiAgents'],
  prev: FastResourceSnapshot
): boolean {
  const agents = phiAgents ?? []
  const { agentRefs, agentDelegations } = prev
  if (agents.length !== agentRefs.length) return false
  for (let i = 0; i < agents.length; i += 1) {
    const a = agents[i]!
    if (a !== agentRefs[i] || a.delegation !== agentDelegations[i]) return false
  }
  return true
}

function matchesStringListFast(
  current: readonly string[] | undefined,
  cached: readonly string[]
): boolean {
  const list = current ?? []
  if (list.length !== cached.length) return false
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] !== cached[i]) return false
  }
  return true
}

function matchesWrappersFast(
  catalog: SessionResourceSnapshot['capabilityCatalog'],
  prev: FastResourceSnapshot
): boolean {
  const wrappers = catalog?.installedWrappers ?? []
  const { wrapperRefs, wrapperIds, wrapperSummaries } = prev
  if (wrappers.length !== wrapperRefs.length) return false
  for (let i = 0; i < wrappers.length; i += 1) {
    const w = wrappers[i]!
    if (w !== wrapperRefs[i] || w.id !== wrapperIds[i] || w.summary !== wrapperSummaries[i]) {
      return false
    }
  }
  return true
}

function matchesMcpFast(
  unavailableMcpServers: readonly string[] | undefined,
  mcpTools: readonly CapabilityMcpToolSummary[] | undefined,
  prev: FastResourceSnapshot
): boolean {
  if (!matchesStringListFast(unavailableMcpServers, prev.unavailServers)) return false
  if ((mcpTools !== undefined) !== prev.hasMcpTools) return false
  if (!mcpTools) return true
  const { mcpRefs, mcpNames, mcpActives } = prev
  if (mcpTools.length !== mcpRefs.length) return false
  for (let i = 0; i < mcpTools.length; i += 1) {
    const t = mcpTools[i]!
    if (t !== mcpRefs[i] || t.name !== mcpNames[i] || t.active !== mcpActives[i]) return false
  }
  return true
}

function matchesHeaderScalarsFast(
  input: FingerprintEvalInput,
  prev: FastResourceSnapshot
): boolean {
  const tools = input.activeTools ?? input.baseProfile?.activeTools
  const canActivate =
    tools === prev.toolsRef ? prev.canActivate : !tools || tools.has('capability_activate')
  const base = input.baseProfile
  return (
    input.revision === prev.revision &&
    input.includeSkills === prev.includeSkills &&
    input.agentsFiles.length === prev.filePaths.length &&
    (input.snapshot.personaMarkdown ?? '') === prev.persona &&
    (input.capabilitiesLayout ?? '') === prev.layout &&
    (base?.platform ?? '') === prev.platform &&
    (base?.hostKind ?? '') === prev.hostKind &&
    (base?.wrapperSupported !== false) === prev.wrapperSupported &&
    canActivate === prev.canActivate &&
    getCapabilityIndexEpoch() === prev.epoch
  )
}

function matchesAgentsFilesFast(
  agentsFiles: readonly { path: string; content: string }[],
  prev: FastResourceSnapshot
): boolean {
  const { filePaths, fileContents } = prev
  for (let i = 0; i < agentsFiles.length; i += 1) {
    const f = agentsFiles[i]!
    if (f.path !== filePaths[i] || f.content !== fileContents[i]) return false
  }
  return true
}

/** Zero-allocation monomorphic comparison against the cached resource snapshot. */
export function matchesFastResourceSnapshot(
  input: FingerprintEvalInput,
  prev: FastResourceSnapshot
): boolean {
  if (!matchesHeaderScalarsFast(input, prev)) return false
  if (!matchesAgentsFilesFast(input.agentsFiles, prev)) return false
  const { snapshot, includeSkills } = input
  const skills = includeSkills ? (snapshot.skills ?? []) : []
  if (!matchesSkillsArrayFast(skills, prev) || !matchesAgentsFast(snapshot.phiAgents, prev)) {
    return false
  }
  const catalog = snapshot.capabilityCatalog
  if (
    catalog?.catalogPackages !== prev.catalogPackagesRef ||
    (catalog?.generation ?? '') !== prev.catalogGeneration ||
    !matchesStringListFast(catalog?.installedPluginIds, prev.pluginIds) ||
    !matchesWrappersFast(catalog, prev)
  ) {
    return false
  }
  return matchesMcpFast(input.unavailableMcpServers, input.mcpTools, prev)
}
