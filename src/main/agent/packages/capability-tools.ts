import { randomUUID } from 'node:crypto'

import { normalizeServerAlias as normalizeMcpServerKey } from '../engine/phi-extension/lib/capability-text-utils'
import type { PhiHostRequestContext, PhiTool, PhiToolResult } from '../engine/types'
import {
  listWrapperCompositionCatalog,
  resetWrapperCompositionCatalogCache
} from '../wrappers/composition/discovery'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'
import {
  formatCanonicalWrapperId,
  formatCapabilitySearchResultForModel
} from './capability-search-state'
export const CAPABILITY_HOST_METHODS = {
  search: 'capabilities.search',
  install: 'capabilities.install',
  findSkills: 'capabilities.findSkills',
  cancel: 'capabilities.cancel'
} as const

type HostRequest = (
  method: string,
  params: unknown,
  context?: PhiHostRequestContext
) => Promise<unknown>

export interface CapabilityMcpRuntimeSummary {
  readonly name: string
  readonly active: boolean
  readonly server?: string
  readonly tool?: string
}

export function buildCapabilityTools(
  request: HostRequest,
  options: {
    runtimeSessionId: string
    agentRunId?: string
    onInstalled?: (result: unknown, signal?: AbortSignal) => Promise<void>
    wrapperInvokeMode?: 'delegate' | 'direct'
    inspectMcpRuntime?: () => {
      summaries: readonly CapabilityMcpRuntimeSummary[]
      unavailableServers: readonly string[]
    }
    /** PlanStep can never activate MCP servers or delegate to specialists; hints say so. */
    caller?: 'main' | 'planStep'
    /** Live check of the calling session's enabled tools (planning disables install and activate). */
    isToolActive?: (name: string) => boolean
  }
): PhiTool[] {
  const toolActive = (name: string): boolean => options.isToolActive?.(name) ?? true
  const mcpActivation = (): McpActivation =>
    options.caller === 'planStep'
      ? 'mainAgentOnly'
      : toolActive('capability_activate')
        ? 'available'
        : 'laterStep'
  const pendingRefreshByCandidateId = new Map<string, unknown>()
  const searchProperties = {
    query: { type: 'string', minLength: 1, maxLength: 500 },
    limit: { type: 'integer', minimum: 1, maximum: 20 }
  }
  return [
    tool({
      name: 'capability_search',
      label: '查找应用模块',
      description:
        'Search Phi wrappers, MCP connectors, skills, and plugins. Turn 1 returns up to limit candidates (default 10, max 20, <= 4,000 chars): standard wrapper modules list compact tool name + status + detailRef (plus competing diff on scope collision), while subworkflows/workflows/custom wrappers, plugins, skills, and MCP include concise summary, status, detailRef, and candidateId when installable/enableable; paginate with cursor="<nextCursor>" if needed. Turn 2: pass detail="<detailRef>" or detail="<kind:name>" (e.g. "module:samtools-sort") to progressively load full version, source, useWhen/avoidWhen, inputs/outputs, requiredSteps/optionalSteps, executionLocality, and invocation guidance (<= 2,000 chars). STOP as soon as a matching capability is confirmed—immediately answer or call capability_install; NEVER run redundant exploratory searches. Set includeExternal=true only when official catalogs have no suitable skill.',
      method: CAPABILITY_HOST_METHODS.search,
      required: [],
      properties: {
        ...searchProperties,
        type: { type: 'string', enum: ['wrapper', 'mcp', 'connector', 'skill', 'plugin'] },
        wrapperKind: {
          type: 'string',
          enum: ['module', 'subworkflow', 'workflow'],
          description:
            'Optional: narrow wrapper search when the user explicitly requests module, subworkflow, or workflow (type=wrapper only). Omit when unsure so one search shows all matching kinds.'
        },
        familyId: {
          type: 'string',
          minLength: 1,
          maxLength: 80,
          description:
            'Optional: restrict to single-step module operations inside one tool family (e.g. "samtools"). Omit when looking for multi-step subworkflows or workflows.'
        },
        inputs: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 120 },
          maxItems: 10,
          description:
            'Available input types/states (e.g. ["sorted BAM", "index"]) for subworkflow stage disambiguation.'
        },
        outputs: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 120 },
          maxItems: 10,
          description:
            'Requested target deliverables (e.g. ["stats", "flagstat", "idxstats"]) for subworkflow stage disambiguation.'
        },
        detail: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description:
            'Read-only detailRef (cap:<indexGeneration>:<type>:<id>) or candidate name (e.g. "module:samtools-sort") to fetch full metadata, constraints, inputs/outputs, invocation method, and candidateId. Pass detail alone—omit query, cursor, and filter parameters.'
        },
        cursor: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description:
            'Opaque pagination cursor returned by a prior capability_search. Pass cursor alone—omit query, detail, and filter parameters.'
        },
        includeExternal: {
          type: 'boolean',
          description:
            'When true (for skills), also search external skill registries after checking official catalogs (requires user confirmation).'
        }
      },
      loadMode: 'essential'
    }),
    tool({
      name: 'capability_install',
      label: '请求安装模块',
      description:
        'Install, enable, or authenticate a candidate from capability_search or an official:<type>:<id> candidateId from <phi_task_candidates>. Official plugins, skills, wrappers, and MCPs hot-load into the current session immediately upon user approval (no restart needed in normal cases). Call this BEFORE falling back to env_request or ad-hoc scripts whenever a matching official capability exists. Explain why the task needs it; always asks user approval (or inline OAuth/API key for MCP) and respect any denial or cancellation.',
      method: CAPABILITY_HOST_METHODS.install,
      required: ['candidateId', 'reason'],
      properties: {
        candidateId: { type: 'string', minLength: 1, maxLength: 200 },
        reason: { type: 'string', minLength: 1, maxLength: 500 },
        refreshOnly: {
          type: 'boolean',
          description:
            'Idempotently retry session hot-refresh for an already-installed candidate without re-downloading or re-installing.'
        }
      },
      loadMode: 'essential',
      concurrency: 'exclusive'
    })
  ]

  async function runRefreshOnlyInstall(
    candidateId: string,
    cachedPendingRefresh: unknown,
    signal?: AbortSignal
  ): Promise<PhiToolResult> {
    if (!candidateId) return failure('refreshOnly 需要有效的 candidateId。')
    if (!cachedPendingRefresh) {
      return failure(
        `未找到候选 "${candidateId}" 的待刷新安装记录；请先通过 capability_search 确认安装状态后再决定是否安装。`
      )
    }
    if (!options.onInstalled) {
      return failure(
        '模块已安装，当前会话待刷新，但未提供热刷新回调。请重新打开当前会话后使用新模块。',
        cachedPendingRefresh
      )
    }
    try {
      await options.onInstalled(cachedPendingRefresh, signal)
      if (signal?.aborted) {
        return failure('操作已取消，请通过模块搜索确认当前安装状态。', cachedPendingRefresh)
      }
      pendingRefreshByCandidateId.delete(candidateId)
      const enriched = isRecord(cachedPendingRefresh)
        ? enrichInstalledWrapperReceipt(cachedPendingRefresh, {
            refreshCache: false,
            invokeMode: options.wrapperInvokeMode
          })
        : cachedPendingRefresh
      const finalPayload = isRecord(enriched)
        ? { ...enriched, status: 'refreshed', idempotentRefresh: true }
        : { status: 'refreshed', idempotentRefresh: true, candidateId }
      return {
        content: [{ type: 'text', text: JSON.stringify(finalPayload) }],
        details: finalPayload
      }
    } catch (error) {
      pendingRefreshByCandidateId.set(candidateId, cachedPendingRefresh)
      const pendingDetails = {
        ...(isRecord(cachedPendingRefresh) ? cachedPendingRefresh : {}),
        status: 'installed_pending_refresh',
        requiresSessionRefresh: true,
        retryRefreshWith: { candidateId, refreshOnly: true }
      }
      return failure(
        `已安装，当前会话待刷新：${message(error)}。可使用 refreshOnly=true 幂等重试刷新而无需重新安装。`,
        pendingDetails
      )
    }
  }

  async function runPostInstallRefresh(
    result: Record<string, unknown>,
    candidateId: string,
    signal?: AbortSignal
  ): Promise<PhiToolResult | undefined> {
    if (!options.onInstalled) {
      const receipt = {
        ...enrichInstalledWrapperReceipt(result, {
          refreshCache: true,
          invokeMode: options.wrapperInvokeMode
        }),
        status: 'installed_pending_refresh',
        requiresSessionRefresh: true,
        notice: '已安装，当前会话待刷新。请重新打开当前会话后使用新模块。'
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(receipt) }],
        details: receipt
      }
    }
    try {
      await options.onInstalled(result, signal)
      if (candidateId) pendingRefreshByCandidateId.delete(candidateId)
      return undefined
    } catch (error) {
      if (candidateId) pendingRefreshByCandidateId.set(candidateId, result)
      const pendingDetails = {
        ...(isRecord(result) ? result : {}),
        status: 'installed_pending_refresh',
        requiresSessionRefresh: true,
        retryRefreshWith: { candidateId, refreshOnly: true }
      }
      return failure(
        `已安装，当前会话待刷新：${message(error)}。可使用 refreshOnly=true 幂等重试刷新而无需重新安装。`,
        pendingDetails
      )
    }
  }

  function buildForwardedRequest(
    name: string,
    method: string,
    params: Record<string, unknown>,
    identity: { runtimeSessionId: string; toolCallId: string; requestId: string }
  ): { resolvedMethod: string; forwardedParams: Record<string, unknown> } {
    const canInstall = toolActive('capability_install')
    const isExternalSkillSearch =
      name === 'capability_search' &&
      params.includeExternal === true &&
      (params.type === undefined || params.type === 'skill')
    if (isExternalSkillSearch) {
      return {
        resolvedMethod: CAPABILITY_HOST_METHODS.findSkills,
        forwardedParams: {
          query: params.query,
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(!canInstall ? { canInstall: false } : {}),
          ...identity
        }
      }
    }
    const rest = { ...params }
    delete rest.includeExternal
    delete rest.refreshOnly
    return {
      resolvedMethod: method,
      forwardedParams: {
        ...rest,
        ...(rest.type === 'connector' ? { type: 'mcp' } : {}),
        ...(name === 'capability_search' && !canInstall ? { canInstall: false } : {}),
        ...identity
      }
    }
  }

  function formatToolResponse(name: string, result: unknown): PhiToolResult {
    const searchEnriched =
      name === 'capability_search'
        ? enrichReadyWrapperSearchCandidates(
            applyPluginDelegationToDetail(
              applyWrapperInvokeModeToDetail(
                options.inspectMcpRuntime
                  ? enrichMcpSearchCandidates(result, options.inspectMcpRuntime(), mcpActivation())
                  : result,
                options.wrapperInvokeMode
              ),
              options.caller
            ),
            options.wrapperInvokeMode
          )
        : result
    const payload = needsPostInstallRefresh(result)
      ? enrichInstalledWrapperReceipt(result, {
          refreshCache: false,
          invokeMode: options.wrapperInvokeMode
        })
      : searchEnriched
    const text =
      name === 'capability_search'
        ? formatCapabilitySearchResultForModel(payload)
        : JSON.stringify(payload)
    return {
      content: [{ type: 'text', text }],
      details: payload,
      ...(isRecord(result) && result.ok === false ? { isError: true } : {})
    }
  }

  function tool(spec: {
    name: string
    label: string
    description: string
    method: string
    required: string[]
    properties: Record<string, unknown>
    loadMode: PhiTool['loadMode']
    concurrency?: PhiTool['concurrency']
  }): PhiTool {
    const { name, label, description, method, required, properties, loadMode, concurrency } = spec
    return {
      name,
      label,
      description,
      site: 'host',
      loadMode,
      // Installation has its own mandatory, plan-specific confirmation in the host.
      approval: 'read',
      ...(concurrency === undefined ? {} : { concurrency }),
      parameters: { type: 'object', additionalProperties: false, required, properties },
      async execute(toolCallId, params, _update, _ctx, signal) {
        if (signal?.aborted) return failure('操作已取消')
        const requestId = randomUUID()
        const identity = { runtimeSessionId: options.runtimeSessionId, toolCallId, requestId }
        const context = {
          originSessionId: options.runtimeSessionId,
          toolCallId,
          ...(options.agentRunId ? { agentRunId: options.agentRunId } : {})
        }
        const cancel = (): void => {
          void request(CAPABILITY_HOST_METHODS.cancel, identity, context).catch(() => undefined)
        }
        signal?.addEventListener('abort', cancel, { once: true })
        let result: unknown
        const tryRefreshOnly = async (): Promise<ReturnType<typeof failure> | undefined> => {
          if (name !== 'capability_install') return undefined
          const candidateId =
            typeof params.candidateId === 'string' ? params.candidateId.trim() : ''
          const cachedPendingRefresh = candidateId
            ? pendingRefreshByCandidateId.get(candidateId)
            : undefined
          if (params.refreshOnly === true || cachedPendingRefresh !== undefined) {
            return await runRefreshOnlyInstall(candidateId, cachedPendingRefresh, signal)
          }
          return undefined
        }
        try {
          const refreshOnlyResult = await tryRefreshOnly()
          if (refreshOnlyResult) return refreshOnlyResult
          const candidateId =
            name === 'capability_install' && typeof params.candidateId === 'string'
              ? params.candidateId.trim()
              : ''
          const { resolvedMethod, forwardedParams } = buildForwardedRequest(
            name,
            method,
            params,
            identity
          )
          result = await request(resolvedMethod, forwardedParams, context)
          if (signal?.aborted)
            return failure('操作已取消，请通过模块搜索确认当前安装状态。', result)
          if (needsPostInstallRefresh(result)) {
            const refreshResult = await runPostInstallRefresh(result, candidateId, signal)
            if (refreshResult) return refreshResult
          }
          return formatToolResponse(name, result)
        } catch (error) {
          return failure(message(error), result)
        } finally {
          signal?.removeEventListener('abort', cancel)
        }
      }
    }
  }
}

export interface WrapperInvokeHint {
  tool: 'Wrapper' | 'wrapper_inspect'
  wrapperId?: string
  nextStep: string
}

export function resolveCanonicalWrapperId(
  packageOrWrapperId: string,
  options?: { refreshCache?: boolean }
): string | undefined {
  const trimmed = packageOrWrapperId.trim()
  if (!trimmed) return undefined
  const canonical = formatCanonicalWrapperId(trimmed)
  if (canonical === trimmed) return trimmed
  try {
    if (options?.refreshCache !== false) resetWrapperCompositionCatalogCache()
    const matches = listWrapperCompositionCatalog().filter((entry) => entry.packageId === trimmed)
    if (matches.length === 1 && matches[0]?.manifest.id) return matches[0].manifest.id
  } catch {
    // Catalog inspection is best-effort; fall back to deterministic package ID mapping.
  }
  return canonical
}

function enrichInstalledWrapperReceipt(
  result: Record<string, unknown>,
  options?: { refreshCache?: boolean; invokeMode?: 'delegate' | 'direct' }
): Record<string, unknown> {
  const root = isRecord(result.root) ? result.root : undefined
  if (!root || root.type !== 'wrapper') return result
  const rootId = typeof root.id === 'string' ? root.id : ''
  const wrapperId = rootId ? resolveCanonicalWrapperId(rootId, options) : undefined
  const direct = options?.invokeMode === 'direct'
  const invokeHint: WrapperInvokeHint = direct
    ? {
        tool: 'wrapper_inspect',
        ...(wrapperId ? { wrapperId } : {}),
        nextStep: wrapperId
          ? `Call \`wrapper_inspect\` for \`${wrapperId}\` then \`wrapper_run\`. Pass \`resources\` (\`cpus\`, \`memory\`, \`time\`) to \`wrapper_run\` to override default limits instead of calling \`nextflow run\` via \`bash\`.`
          : 'Call `wrapper_inspect` then `wrapper_run`. Pass `resources` (`cpus`, `memory`, `time`) to `wrapper_run` to override default limits instead of calling `nextflow run` via `bash`.'
      }
    : {
        tool: 'Wrapper',
        ...(wrapperId ? { wrapperId } : {}),
        nextStep: wrapperId
          ? `Delegate execution to the \`Wrapper\` tool for \`${wrapperId}\` (\`wrapper_inspect\` then \`wrapper_run\`). Pass \`resources\` (\`cpus\`, \`memory\`, \`time\`) to \`wrapper_run\` to override default limits instead of calling \`nextflow run\` via \`bash\`.`
          : 'Delegate execution to the `Wrapper` tool (`wrapper_search`, `wrapper_inspect`, then `wrapper_run`). Pass `resources` (`cpus`, `memory`, `time`) to `wrapper_run` to override default limits instead of calling `nextflow run` via `bash`.'
      }
  return { ...result, invokeHint }
}

function resolveDirectWrapperTarget(d: Record<string, unknown> & { id: string }): string {
  if (typeof d.canonicalWrapperId === 'string' && d.canonicalWrapperId) return d.canonicalWrapperId
  return resolveCanonicalWrapperId(d.id, { refreshCache: false }) || d.id
}

function isDirectWrapperDetailReady(d: Record<string, unknown>): boolean {
  return (
    d.installed === true &&
    d.enabled === true &&
    d.nextAction !== 'install' &&
    d.nextAction !== 'enable' &&
    d.nextAction !== 'authenticate'
  )
}

function applyWrapperInvokeModeToDetail(
  result: unknown,
  invokeMode?: 'delegate' | 'direct'
): unknown {
  if (invokeMode !== 'direct' || !isRecord(result) || !isRecord(result.detail)) return result
  const d = result.detail
  if (d.type !== 'wrapper' || typeof d.id !== 'string') return result
  const target = resolveDirectWrapperTarget(d as Record<string, unknown> & { id: string })
  if (isDirectWrapperDetailReady(d)) {
    return {
      ...result,
      detail: { ...d, invoke: `Call wrapper_inspect for "${target}" then wrapper_run.` }
    }
  }
  const candidateId = typeof d.candidateId === 'string' ? d.candidateId.trim() : ''
  if (!candidateId) return result
  const verb = d.installed === true ? 'Enable' : 'Install'
  const familyHint =
    d.installed !== true && typeof d.familyId === 'string' && d.familyId
      ? ` Once ${d.familyId} is installed, other ${d.familyId} subcommands can be wrapped or run directly in the environment without re-searching.`
      : ''
  const invoke = `${verb} via capability_install({ candidateId: "${candidateId}", reason: "..." }), then call wrapper_inspect for "${target}" and wrapper_run.${familyHint}`
  return { ...result, detail: { ...d, invoke } }
}

/** PlanStep has no delegation tools, so an installed plugin's specialists are main-agent only. */
function applyPluginDelegationToDetail(result: unknown, caller?: 'main' | 'planStep'): unknown {
  if (caller !== 'planStep' || !isRecord(result) || !isRecord(result.detail)) return result
  const d = result.detail
  if (d.type !== 'plugin') return result
  const name = (typeof d.title === 'string' && d.title) || String(d.id ?? 'this plugin')
  if (d.installed === true && d.enabled === true) {
    const invoke = `Its specialist agents can only be delegated by the main agent. Use this plugin's skills (\`skill://<name>\`) or tools if they are available in this step; otherwise state in your step result that the main agent should delegate to ${JSON.stringify(name)}.`
    return { ...result, detail: { ...d, invoke } }
  }
  const candidateId =
    typeof d.candidateId === 'string' && d.candidateId.trim() ? d.candidateId.trim() : undefined
  if (!candidateId || typeof d.invoke !== 'string') return result
  const invoke = `${d.invoke} Note: in a plan step, installing/enabling exposes this plugin's skills and tools here, while specialist delegation remains main-agent only.`
  return { ...result, detail: { ...d, invoke } }
}

type McpActivation = 'available' | 'mainAgentOnly' | 'laterStep'

function unactivatableMcpHint(
  serverId: string,
  activeTools: readonly string[],
  activation: Exclude<McpActivation, 'available'>
): string {
  const later =
    activation === 'laterStep'
      ? `\`capability_activate\` is disabled while planning; plan to activate ${JSON.stringify(serverId)} in an execution step.`
      : `\`capability_activate\` is main-agent only; finish with the tools you have, or state in your step result that the main agent should activate ${JSON.stringify(serverId)}.`
  return activeTools.length > 0
    ? `Only these tools of this MCP server are available now; call them directly: ${activeTools.join(', ')}. ${later}`
    : `This MCP server's tools are not available now. ${later}`
}

function isReadyWrapperCandidate(
  candidate: unknown
): candidate is Record<string, unknown> & { id: string } {
  return (
    isRecord(candidate) &&
    candidate.type === 'wrapper' &&
    candidate.installed === true &&
    candidate.enabled === true &&
    typeof candidate.id === 'string' &&
    candidate.id.trim().length > 0 &&
    (candidate.nextAction === undefined || candidate.nextAction === 'ready') &&
    candidate.invokeHint === undefined
  )
}

function enrichReadyWrapperSearchCandidates(
  result: unknown,
  invokeMode?: 'delegate' | 'direct'
): unknown {
  if (!isRecord(result) || !Array.isArray(result.candidates)) return result
  let changed = false
  const direct = invokeMode === 'direct'
  const candidates = result.candidates.map((candidate) => {
    if (!isReadyWrapperCandidate(candidate)) return candidate
    changed = true
    const rawId = candidate.id.trim()
    const explicitCanonical =
      typeof candidate.canonicalWrapperId === 'string' && candidate.canonicalWrapperId.trim()
        ? candidate.canonicalWrapperId.trim()
        : undefined
    const target = explicitCanonical ?? formatCanonicalWrapperId(rawId) ?? rawId
    const invokeHint: WrapperInvokeHint = direct
      ? {
          tool: 'wrapper_inspect',
          wrapperId: target,
          nextStep: `Ready — call \`wrapper_inspect\` for \`${target}\` then \`wrapper_run\` (Phi runs Nextflow/containers automatically).`
        }
      : {
          tool: 'Wrapper',
          wrapperId: target,
          nextStep: `Ready — delegate execution to \`Wrapper\` for \`${target}\` (Phi provisions Nextflow/containers automatically; do not run nextflow/docker via bash).`
        }
    return { ...candidate, invokeHint }
  })
  return changed ? { ...result, candidates } : result
}

function matchMcpSummariesForServer(
  summaries: readonly CapabilityMcpRuntimeSummary[],
  serverId: string,
  serverKey: string
): CapabilityMcpRuntimeSummary[] {
  return summaries.filter((item) => {
    const itemServer = item.server?.trim() ?? ''
    if (itemServer) {
      return (
        itemServer === serverId ||
        (serverKey.length > 0 && normalizeMcpServerKey(itemServer) === serverKey)
      )
    }
    return (
      item.name.startsWith(`mcp__${serverId}__`) ||
      (serverKey.length > 0 && item.name.startsWith(`mcp__${serverKey}__`))
    )
  })
}

function isReadyMcpCandidate(
  candidate: unknown
): candidate is Record<string, unknown> & { id: string } {
  return (
    isRecord(candidate) &&
    candidate.type === 'mcp' &&
    candidate.installed === true &&
    candidate.enabled === true &&
    typeof candidate.id === 'string' &&
    candidate.id.trim().length > 0 &&
    (candidate.nextAction === undefined || candidate.nextAction === 'ready') &&
    !(typeof candidate.invoke === 'string' && /not yet authenticated/i.test(candidate.invoke))
  )
}

function enrichSingleMcpCandidate(
  candidate: unknown,
  runtime: {
    summaries: readonly CapabilityMcpRuntimeSummary[]
    unavailableServers: readonly string[]
  },
  activation: McpActivation
): { value: unknown; changed: boolean } {
  if (!isReadyMcpCandidate(candidate)) {
    return { value: candidate, changed: false }
  }
  const serverId = candidate.id.trim()
  const serverKey = normalizeMcpServerKey(serverId)
  const matched = matchMcpSummariesForServer(runtime.summaries, serverId, serverKey)
  const activeTools = matched.filter((item) => item.active).map((item) => item.name)
  const deferredTools = matched.filter((item) => !item.active).map((item) => item.name)
  if (activeTools.length > 0 && deferredTools.length === 0) {
    return {
      changed: true,
      value: {
        ...candidate,
        runtimeStatus: 'active',
        activeTools,
        invokeHint: {
          tool: activeTools[0],
          nextStep: `These MCP tools are already active in this session; call them directly: ${activeTools.join(', ')}.`
        }
      }
    }
  }
  if (activation !== 'available') {
    return {
      changed: true,
      value: {
        ...candidate,
        runtimeStatus: activeTools.length > 0 ? 'partial' : 'unavailable',
        ...(activeTools.length > 0 ? { activeTools } : {}),
        invokeHint: {
          server: serverId,
          nextStep: unactivatableMcpHint(serverId, activeTools, activation)
        }
      }
    }
  }
  if (deferredTools.length > 0) {
    const nextStep =
      activeTools.length > 0
        ? `Active tools can be called directly (${activeTools.join(', ')}); call \`capability_activate({ servers: [${JSON.stringify(serverId)}] })\` to expose the remaining deferred tools.`
        : `Call \`capability_activate({ servers: [${JSON.stringify(serverId)}] })\` first to expose its tools as top-level native tools, then call them directly.`
    return {
      changed: true,
      value: {
        ...candidate,
        runtimeStatus: activeTools.length > 0 ? 'partial' : 'deferred',
        ...(activeTools.length > 0 ? { activeTools } : {}),
        deferredTools,
        invokeHint: { tool: 'capability_activate', server: serverId, nextStep }
      }
    }
  }
  const isUnavailable = runtime.unavailableServers.some(
    (name) =>
      name === serverId || (serverKey.length > 0 && normalizeMcpServerKey(name) === serverKey)
  )
  const nextStep = isUnavailable
    ? `This MCP server was unavailable at session startup. Call \`capability_activate({ servers: [${JSON.stringify(serverId)}] })\` to retry connecting and expose its tools on demand (do not read \`~/.phi/\` configs or call it via \`bash\`).`
    : `This MCP server is installed but not yet connected in this session. Call \`capability_activate({ servers: [${JSON.stringify(serverId)}] })\` to connect and expose its tools on demand (do not read \`~/.phi/\` configs or call it via \`bash\`).`
  return {
    changed: true,
    value: {
      ...candidate,
      runtimeStatus: 'disconnected',
      invokeHint: { tool: 'capability_activate', server: serverId, nextStep }
    }
  }
}

function enrichMcpSearchCandidates(
  result: unknown,
  runtime: {
    summaries: readonly CapabilityMcpRuntimeSummary[]
    unavailableServers: readonly string[]
  },
  activation: McpActivation
): unknown {
  if (!isRecord(result)) return result
  let changed = false
  let nextDetail = result.detail
  if (isRecord(result.detail)) {
    const enriched = enrichSingleMcpCandidate(result.detail, runtime, activation)
    if (enriched.changed && isRecord(enriched.value)) {
      changed = true
      const ev = enriched.value
      const invokeHint = isRecord(ev.invokeHint) ? ev.invokeHint : undefined
      const liveTools = [
        ...(Array.isArray(ev.activeTools) ? ev.activeTools : []),
        ...(Array.isArray(ev.deferredTools) ? ev.deferredTools : [])
      ].slice(0, 16)
      nextDetail = {
        ...ev,
        ...(typeof invokeHint?.nextStep === 'string' ? { invoke: invokeHint.nextStep } : {}),
        ...(liveTools.length > 0 ? { tools: liveTools } : {})
      }
    }
  }
  let candidates = result.candidates
  if (Array.isArray(result.candidates)) {
    candidates = result.candidates.map((candidate) => {
      const next = enrichSingleMcpCandidate(candidate, runtime, activation)
      if (next.changed) changed = true
      return next.value
    })
  }
  return changed
    ? { ...result, ...(nextDetail !== undefined ? { detail: nextDetail } : {}), candidates }
    : result
}

function needsPostInstallRefresh(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) && value.ok === true && (value.installed === true || value.reconciled === true)
  )
}

function message(error: unknown): string {
  return errorMessage(error)
}

function failure(text: string, details?: unknown): PhiToolResult {
  return { content: [{ type: 'text' as const, text }], isError: true, details }
}
