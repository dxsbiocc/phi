/**
 * Main-session dynamic discovery context & Direct/Auto capability catalog
 * helpers (§3.1 / §4.2), extracted from `session-creation.ts` to keep
 * main-process files cohesive and below the 1000-line boundary.
 */

import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'
import {
  buildDiscoveryContextKey,
  discoverTaskCapabilities,
  scanWorkspaceFileExtensions,
  type DiscoveryContext,
  type KnownDirectCapability,
  type PhiExtensionEnvironmentBinding
} from '../phi-extension'
import {
  filterReadOnlyPlanningToolNames,
  type PlanningCustomToolDescriptor
} from '../phi-extension/lib/plan-mode'
import { isPureReadOnlyScriptToolSchema } from '../../content/script-tools'
import { buildDiscoveryDeliveryDedupKey } from '../phi-extension/lib/capability-discovery'
import {
  parseMcpToolName,
  type CapabilityMcpToolSummary,
  type CapabilitySkillSummary
} from '../phi-extension/lib/capabilities-block'
import { toCatalogEntriesFromSnapshot } from './live-resource-prompt'
import {
  buildCapabilityCatalogSnapshot,
  type CapabilityCatalogSnapshot
} from './capability-prerouter'
import {
  resolveSessionExecutionProfile,
  type SessionResourceSnapshot
} from './session-resource-input'
import { stringValue, isRecord } from './common'

export function extractInstalledPluginIdsFromInstallResult(result: unknown): string[] {
  if (
    !isRecord(result) ||
    result.ok !== true ||
    (result.installed !== true && result.reconciled !== true)
  ) {
    return []
  }
  const ids = new Set<string>()
  const collect = (item: unknown): void => {
    if (!isRecord(item)) return
    if (item.type === 'plugin' && typeof item.id === 'string' && item.id.trim().length > 0) {
      ids.add(item.id.trim())
    }
  }
  collect(result.root)
  if (Array.isArray(result.packages)) {
    for (const pkg of result.packages) collect(pkg)
  }
  return [...ids].sort()
}

const DIRECT_CATALOG_TYPES = new Set(['wrapper', 'skill', 'mcp'])

function addWrapperCapabilities(
  wrappers: readonly { id: string; source?: string; packageId?: string }[],
  pushUnique: (cap: KnownDirectCapability) => void
): void {
  for (const w of wrappers) {
    pushUnique({
      kind: 'wrapper',
      id: w.id,
      ...(w.source ? { source: w.source as KnownDirectCapability['source'] } : {}),
      ...(w.packageId ? { packageId: w.packageId } : {})
    })
  }
}

export function collectKnownDirectCapabilities(options: {
  readonly snapshot: SessionResourceSnapshot
  readonly mcpSummaries: readonly CapabilityMcpToolSummary[]
  readonly skillNames?: readonly string[]
}): KnownDirectCapability[] {
  const caps: KnownDirectCapability[] = []
  const seenKeys = new Set<string>()
  const pushUnique = (cap: KnownDirectCapability): void => {
    const key = `${cap.kind}:${cap.id.toLowerCase()}`
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    caps.push(cap)
  }
  addWrapperCapabilities(options.snapshot.capabilityCatalog?.installedWrappers ?? [], pushUnique)
  // Plugins are bundles rather than single directly-executable tools that emit `kind: 'plugin'`
  // receipts, so exclude them from hard direct-intent completion constraints.
  for (const pkg of options.snapshot.capabilityCatalog?.catalogPackages ?? []) {
    if (!DIRECT_CATALOG_TYPES.has(pkg.type)) continue
    pushUnique({
      kind: pkg.type as 'wrapper' | 'skill' | 'mcp',
      id: pkg.id,
      source: 'official_package',
      packageId: pkg.id
    })
  }
  for (const skillName of options.skillNames ?? []) {
    const trimmed = skillName.trim()
    if (trimmed) pushUnique({ kind: 'skill', id: trimmed })
  }
  for (const m of options.mcpSummaries) {
    const parsed = parseMcpToolName(m.name)
    const server = m.server ?? parsed.server ?? m.name
    const tool = m.tool ?? parsed.tool ?? m.name
    pushUnique({ kind: 'mcp', id: `${server}/${tool}`, server, tool })
  }
  return caps
}

export function buildMainDiscoveryContext(options: {
  readonly record: Record<string, unknown>
  readonly cwd: string
  readonly prompt: string
  readonly workMode: string
  readonly isPlanReview: boolean
  readonly hasActivePlanExecution: boolean
  readonly snapshot: SessionResourceSnapshot
  readonly permissionVersion: number
  readonly wslAvailable?: boolean
  readonly environmentBinding?: PhiExtensionEnvironmentBinding
  readonly customToolNames: readonly string[]
  readonly sessionToolNames: readonly string[]
  readonly activeIntents?: readonly import('../../../../shared/planRunTypes').PlanMethodIntent[]
}): DiscoveryContext {
  const executionHost: 'local' | 'ssh' =
    options.record.executionHost === 'ssh' || options.record.remoteProject != null ? 'ssh' : 'local'
  const mode: DiscoveryContext['mode'] = options.isPlanReview
    ? 'plan_review'
    : options.hasActivePlanExecution || options.workMode === 'plan_execute'
      ? 'plan_execute'
      : 'direct'
  const forbiddenIds: string[] = []
  const preferredIds: string[] = []
  const requiredRefs: import('../phi-extension').CanonicalCapabilityRef[] = []
  for (const intent of options.activeIntents ?? []) {
    if (intent.target.kind === 'methodology') {
      if (intent.mode === 'forbidden') forbiddenIds.push(intent.target.name)
      continue
    }
    const cap = intent.target
    const capId =
      cap.kind === 'mcp'
        ? cap.server && cap.tool
          ? `${cap.server}/${cap.tool}`
          : (cap.server ?? cap.tool ?? cap.id ?? '')
        : (cap.id ?? '')
    if (!capId) continue
    if (intent.mode === 'forbidden') forbiddenIds.push(capId)
    else if (intent.mode === 'preferred') preferredIds.push(capId)
    else if (intent.mode === 'required' && cap.kind !== 'inspect' && cap.kind !== 'script') {
      requiredRefs.push({
        kind: cap.kind,
        id: capId,
        ...(cap.server ? { server: cap.server } : {}),
        ...(cap.tool ? { tool: cap.tool } : {}),
        ...(cap.source ? { source: cap.source } : {}),
        ...(cap.packageId ? { packageId: cap.packageId } : {})
      })
    }
  }
  const workspaceFileExtensions = scanWorkspaceFileExtensions(options.cwd)
  return {
    projectId: stringValue(options.record.projectId, options.cwd),
    taskGoal: options.prompt,
    role: 'main',
    mode,
    executionHost,
    platform: process.platform,
    catalogGeneration: options.snapshot.capabilityCatalog?.generation ?? 'default',
    permissionVersion: options.permissionVersion,
    envFingerprint: options.environmentBinding?.ref ?? 'unbound',
    egressAuthorized: options.record.mcpEgressAuthorized === true,
    ...(options.wslAvailable ? { wslAvailable: true } : {}),
    registeredTools: [...new Set([...options.customToolNames, ...options.sessionToolNames])],
    ...(workspaceFileExtensions.length > 0 ? { workspaceFileExtensions } : {}),
    ...(forbiddenIds.length > 0 ? { forbiddenIds } : {}),
    ...(preferredIds.length > 0 ? { preferredIds } : {}),
    ...(requiredRefs.length > 0 ? { requiredRefs } : {})
  }
}

/**
 * Enforces §2.3 MCP execution locality gating on SSH sessions:
 * - `desktop_host_bound` (and undeclared locality, fail-closed) are blocked on SSH.
 * - `desktop_remote_safe` is permitted on SSH only when `record.mcpEgressAuthorized === true`.
 * - `remote_worker_supported` / `worker_local` / `target_bound` are permitted.
 */
export function filterDesktopMcpToolsForHost<T extends { readonly name: string }>(
  tools: T[],
  record: Record<string, unknown>,
  snapshot?: SessionResourceSnapshot
): void {
  if (record.executionHost !== 'ssh' && record.remoteProject == null) return
  const catalogPackages = snapshot?.capabilityCatalog?.catalogPackages ?? []
  const normalizeAlias = (value: string): string => value.trim().toLowerCase().replaceAll('_', '-')
  const egressAuthorized = record.mcpEgressAuthorized === true
  const filtered = tools.filter((tool) => {
    const rawLabel = (tool as { label?: unknown }).label
    const label = typeof rawLabel === 'string' ? rawLabel : undefined
    const serverName = tool.name.startsWith('mcp__')
      ? parseMcpToolName(tool.name, label).server
      : undefined
    const serverNorm = serverName ? normalizeAlias(serverName) : undefined
    const toolNorm = normalizeAlias(tool.name)
    const pkg = catalogPackages.find(
      (p) =>
        p.type === 'mcp' &&
        ((serverNorm !== undefined && normalizeAlias(p.id) === serverNorm) ||
          normalizeAlias(p.id) === toolNorm)
    )
    const toolLocality =
      typeof (tool as { executionLocality?: unknown }).executionLocality === 'string'
        ? (tool as { executionLocality?: string }).executionLocality
        : undefined
    const locality = pkg?.executionLocality ?? toolLocality ?? 'desktop_host_bound'
    if (locality === 'desktop_remote_safe') return egressAuthorized
    return (
      locality === 'remote_worker_supported' ||
      locality === 'worker_local' ||
      locality === 'target_bound'
    )
  })
  tools.splice(0, tools.length, ...filtered)
}

export function resolveCapabilityCatalogWithDiskFallback(
  explicit: CapabilityCatalogSnapshot | undefined,
  agentDir: string,
  cwd?: string
): CapabilityCatalogSnapshot | undefined {
  if (explicit) return explicit
  try {
    return buildCapabilityCatalogSnapshot(agentDir, cwd)
  } catch {
    return undefined
  }
}

const PLAN_STEP_TASK_CANDIDATES_PREFIX = '<phi_task_candidates'

export function extractForbiddenIntentIds(
  intents: readonly import('../../../../shared/planRunTypes').PlanMethodIntent[] | undefined
): string[] {
  const forbiddenIds: string[] = []
  for (const intent of intents ?? []) {
    if (intent.mode !== 'forbidden') continue
    if (intent.target.kind === 'methodology') {
      if (intent.target.name) forbiddenIds.push(intent.target.name)
      continue
    }
    const cap = intent.target
    const capId =
      cap.kind === 'mcp'
        ? cap.server && cap.tool
          ? `${cap.server}/${cap.tool}`
          : (cap.server ?? cap.tool ?? cap.id ?? '')
        : (cap.id ?? '')
    if (capId) forbiddenIds.push(capId)
  }
  return forbiddenIds
}

/**
 * Injects task-scoped `<phi_task_candidates>` into PlanStep subagent prompts
 * using the step's actual allowed skills, catalog snapshot, MCP proxies, and toolset.
 */
export interface PlanStepDiscoveryState {
  skills: CapabilitySkillSummary[]
  tools: string[]
  mcpTools: CapabilityMcpToolSummary[]
  catalog: CapabilityCatalogSnapshot | undefined
  readonly extension: ExtensionFactory
}

export function createPlanStepDiscoveryState(options: {
  readonly cwd: string
  readonly agentDir: string
  readonly executionHost?: 'local' | 'ssh'
  readonly mode?: 'shadow' | 'inject'
  readonly explicitCatalog?: CapabilityCatalogSnapshot
  readonly getCapabilityCatalog?: () => CapabilityCatalogSnapshot | undefined
  readonly getEnvironmentRef: () => string | undefined
  readonly getEgressAuthorized?: () => boolean
  readonly planForbiddenIntents?: readonly import('../../../../shared/planRunTypes').PlanMethodIntent[]
}): PlanStepDiscoveryState {
  const state: Omit<PlanStepDiscoveryState, 'extension'> = {
    skills: [],
    tools: [],
    mcpTools: [],
    catalog: resolveCapabilityCatalogWithDiskFallback(
      options.getCapabilityCatalog?.() ?? options.explicitCatalog,
      options.agentDir,
      options.cwd
    )
  }
  const extension = createPlanStepDiscoveryExtension({
    cwd: options.cwd,
    executionHost: options.executionHost,
    mode: options.mode,
    getCapabilityCatalog: () => options.getCapabilityCatalog?.() ?? state.catalog,
    getSkills: () => state.skills,
    getMcpTools: () => state.mcpTools,
    getEgressAuthorized: options.getEgressAuthorized,
    getRegisteredTools: () => state.tools,
    getEnvironmentRef: options.getEnvironmentRef,
    getForbiddenIds: () => extractForbiddenIntentIds(options.planForbiddenIntents)
  })
  return {
    get skills() {
      return state.skills
    },
    set skills(next) {
      state.skills = next
    },
    get tools() {
      return state.tools
    },
    set tools(next) {
      state.tools = next
    },
    get mcpTools() {
      return state.mcpTools
    },
    set mcpTools(next) {
      state.mcpTools = next
    },
    get catalog() {
      return state.catalog
    },
    set catalog(next) {
      state.catalog = next
    },
    extension
  }
}

function buildPlanStepDiscoveryContext(params: {
  cwd: string
  prompt: string
  executionHost: 'local' | 'ssh'
  wslAvailable: boolean
  capabilityCatalog: CapabilityCatalogSnapshot | undefined
  getEgressAuthorized?: () => boolean
  getRegisteredTools: () => readonly string[]
  getEnvironmentRef: () => string | undefined
  getForbiddenIds?: () => readonly string[]
}): DiscoveryContext {
  const forbiddenIds = params.getForbiddenIds?.()
  const egressAuthorized = params.getEgressAuthorized?.()
  const workspaceFileExtensions = scanWorkspaceFileExtensions(params.cwd)
  return {
    projectId: params.cwd,
    taskGoal: params.prompt,
    role: 'PlanStep',
    mode: 'plan_execute',
    executionHost: params.executionHost,
    ...(egressAuthorized !== undefined ? { egressAuthorized } : {}),
    ...(params.wslAvailable ? { wslAvailable: true } : {}),
    platform: process.platform,
    catalogGeneration: params.capabilityCatalog?.generation ?? 'default',
    permissionVersion: 1,
    envFingerprint: params.getEnvironmentRef() ?? 'unbound',
    registeredTools: [...params.getRegisteredTools()],
    ...(workspaceFileExtensions.length > 0 ? { workspaceFileExtensions } : {}),
    ...(forbiddenIds && forbiddenIds.length > 0 ? { forbiddenIds } : {})
  }
}

function recordDeliveredKeys(
  recommendedKeys: Set<string>,
  delivered: ReturnType<typeof discoverTaskCapabilities>['delivered'],
  context: DiscoveryContext
): void {
  for (const item of delivered) {
    recommendedKeys.add(
      buildDiscoveryDeliveryDedupKey(
        item.canonicalKey,
        context,
        item.contractVerificationPending ? 'pending' : 'verified'
      )
    )
  }
}

export function createPlanStepDiscoveryExtension(options: {
  readonly cwd: string
  readonly executionHost?: 'local' | 'ssh'
  readonly mode?: 'shadow' | 'inject'
  readonly getCapabilityCatalog: () => CapabilityCatalogSnapshot | undefined
  readonly getSkills: () => readonly CapabilitySkillSummary[] | undefined
  readonly getMcpTools?: () => readonly CapabilityMcpToolSummary[] | undefined
  readonly getEgressAuthorized?: () => boolean
  readonly getRegisteredTools: () => readonly string[]
  readonly getEnvironmentRef: () => string | undefined
  readonly getForbiddenIds?: () => readonly string[]
}): ExtensionFactory {
  let lastContextKey = ''
  const recommendedKeys = new Set<string>()
  const discoveryMode = options.mode === 'shadow' ? 'shadow' : 'inject'
  const executionHost = options.executionHost ?? 'local'
  const wslAvailable =
    resolveSessionExecutionProfile({
      isSshHost: executionHost === 'ssh',
      workMode: 'plan_execute'
    }).hostKind === 'wsl2'

  return (pi) => {
    pi.on('before_agent_start', (event) => {
      if (typeof event.prompt !== 'string' || !event.prompt.trim()) return undefined
      const capabilityCatalog = options.getCapabilityCatalog()
      const skills = options.getSkills()
      const mcpTools = options.getMcpTools?.()
      if (!capabilityCatalog && !skills?.length && !mcpTools?.length) return undefined

      const context = buildPlanStepDiscoveryContext({
        cwd: options.cwd,
        prompt: event.prompt,
        executionHost,
        wslAvailable,
        capabilityCatalog,
        getEgressAuthorized: options.getEgressAuthorized,
        getRegisteredTools: options.getRegisteredTools,
        getEnvironmentRef: options.getEnvironmentRef,
        getForbiddenIds: options.getForbiddenIds
      })
      const contextKey = buildDiscoveryContextKey(context)
      if (contextKey !== lastContextKey) {
        recommendedKeys.clear()
        lastContextKey = contextKey
      }
      const catalogEntries = toCatalogEntriesFromSnapshot(
        { personaMarkdown: '', ...(capabilityCatalog ? { capabilityCatalog } : {}) },
        mcpTools,
        skills
      )
      const delivery = discoverTaskCapabilities({
        catalog: catalogEntries,
        context,
        mode: discoveryMode,
        alreadyRecommendedKeys: recommendedKeys
      })
      const stripped = event.systemPrompt.filter(
        (block) => !block.startsWith(PLAN_STEP_TASK_CANDIDATES_PREFIX)
      )
      if (discoveryMode !== 'inject' || !delivery.injectedBlock) {
        return stripped.length !== event.systemPrompt.length
          ? { systemPrompt: stripped }
          : undefined
      }
      recordDeliveredKeys(recommendedKeys, delivery.delivered, context)
      return { systemPrompt: [...stripped, delivery.injectedBlock] }
    })
  }
}

export function syncReadOnlyToolNames(
  target: Set<string>,
  customTools: readonly PlanningCustomToolDescriptor[],
  agents: readonly { name: string }[]
): void {
  target.clear()
  for (const name of filterReadOnlyPlanningToolNames(
    customTools,
    agents,
    isPureReadOnlyScriptToolSchema
  )) {
    target.add(name)
  }
}

export function collectLeasedMcpUnavailableNames(leasedErrors: unknown): string[] {
  if (leasedErrors instanceof Map) {
    return [...leasedErrors.keys()].filter((k): k is string => typeof k === 'string')
  }
  return isRecord(leasedErrors) ? Object.keys(leasedErrors) : []
}
