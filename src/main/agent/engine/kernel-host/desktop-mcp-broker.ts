import type {
  JsonValue,
  KernelHostCapabilityParams,
  KernelHostCapabilityResult
} from '../../../../shared/kernel-protocol'
import type { PhiToolResult } from '../types'
import { createDesktopMcpAdapter } from '../rpc/desktop-mcp-adapter'
import type { DesktopMcpAdapter, DesktopMcpOptions } from '../rpc/desktop-mcp-types'
import {
  KernelClientError,
  type KernelHostRequestContext,
  type KernelProtocolClient
} from '../kernel-client'
import type { DesktopMcpApprovalGate, DesktopMcpPermissionMode } from './desktop-mcp-approval-gate'

export const DESKTOP_MCP_HOST_CAPABILITIES = [
  'mcp.desktop.list',
  'mcp.desktop.call',
  'mcp.desktop.cancel',
  'mcp.desktop.close'
] as const

export interface DesktopMcpBrokerResolveInput {
  readonly bindingId: string
  readonly kernelSessionId: string
  readonly cwd: string
  readonly signal: AbortSignal
}

/** The session is bound correctly but the desktop has no MCP servers selected for it. */
export const NO_DESKTOP_MCP_SERVERS = 'no-desktop-mcp-servers'

export interface DesktopMcpBrokerSessionMetadata {
  readonly logicalSessionId?: string
  readonly phiSessionId?: string
  readonly cwd?: string
  readonly approvalEnabled?: boolean
  readonly resolvePermissionMode?: () => DesktopMcpPermissionMode | undefined
}

export interface DesktopMcpHostBrokerOptions {
  resolve(
    input: DesktopMcpBrokerResolveInput
  ): Promise<DesktopMcpOptions | typeof NO_DESKTOP_MCP_SERVERS | undefined>
  createAdapter?: typeof createDesktopMcpAdapter
  state?: DesktopMcpHostBrokerState
  /** Reattach unbinds one client without retiring desktop MCP processes. */
  retainStateOnClose?: boolean
  onSessionClosed?: (kernelSessionId: string) => Promise<void> | void
  /** Fail-closed approval and live policy verification gate for writable tools. */
  approvalGate?: DesktopMcpApprovalGate
  describeSession?: (kernelSessionId: string) => DesktopMcpBrokerSessionMetadata | undefined
}

export interface DesktopMcpHostBroker {
  closeSession(sessionId: string): Promise<void>
  close(): Promise<void>
}

interface OwnedDesktopMcp {
  readonly bindingId: string
  readonly adapter: DesktopMcpAdapter
  readonly calls: Map<string, AbortController>
  readonly seenCalls: Set<string>
}

export interface DesktopMcpHostBrokerState {
  readonly owned: Map<string, OwnedDesktopMcp>
}

const MAX_SEEN_CALLS_PER_SESSION = 1024

export function createDesktopMcpHostBrokerState(): DesktopMcpHostBrokerState {
  return { owned: new Map() }
}

export async function closeDesktopMcpHostBrokerState(
  state: DesktopMcpHostBrokerState,
  approvalGate?: DesktopMcpApprovalGate
): Promise<void> {
  const sessions = [...state.owned]
  state.owned.clear()
  await Promise.allSettled(
    sessions.map(async ([kernelSessionId, current]) => {
      approvalGate?.unregisterSession(kernelSessionId)
      for (const controller of current.calls.values()) controller.abort(new Error('MCP closed'))
      current.calls.clear()
      current.seenCalls.clear()
      current.adapter.retire(new Error('Kernel session closed'))
      await current.adapter.close()
    })
  )
}

function unavailable(reason: string, message: string): KernelClientError {
  return new KernelClientError({
    code: 'CAPABILITY_UNAVAILABLE',
    message,
    detail: { reason }
  })
}

function cancelledCall(): KernelClientError {
  return new KernelClientError({
    code: 'CANCELLED',
    message: 'Desktop MCP tool call was cancelled.',
    detail: { reason: 'desktop_mcp_call_cancelled' }
  })
}

function duplicateCall(): KernelClientError {
  return new KernelClientError({
    code: 'DUPLICATE_REQUEST',
    message: 'Desktop MCP tool call was already dispatched.',
    detail: { reason: 'desktop_mcp_call_already_dispatched' }
  })
}

function sessionId(context: KernelHostRequestContext): string {
  if (!context.sessionId) {
    throw unavailable('session_binding_required', 'Desktop MCP requires a kernel session binding.')
  }
  return context.sessionId
}

function jsonToolResult(result: PhiToolResult): KernelHostCapabilityResult<'mcp.desktop.call'> {
  return {
    content: result.content.map((part) => {
      if (part.type === 'text' || part.type === 'image') return { ...part }
      if (part.type === 'audio') return { type: 'text' as const, text: `[audio: ${part.mimeType}]` }
      return { type: 'text' as const, text: `[video: ${part.sourcePath}]` }
    }),
    ...(result.details === undefined ? {} : { details: result.details as JsonValue }),
    ...(result.isError === undefined ? {} : { isError: result.isError })
  }
}

function listResult(adapter: DesktopMcpAdapter): KernelHostCapabilityResult<'mcp.desktop.list'> {
  return {
    tools: adapter.catalog.map((tool) => ({
      ...tool,
      parameters: structuredClone(tool.parameters) as Record<string, JsonValue>
    })),
    skipped: adapter.skipped.map((server) => ({ ...server }))
  }
}

function recentImages(
  params: KernelHostCapabilityParams<'mcp.desktop.call'>
): NonNullable<KernelHostCapabilityParams<'mcp.desktop.call'>['recentUserImages']> {
  return (params.recentUserImages ?? []).map((image) => ({ ...image }))
}

function recordSeenCall(seenCalls: Set<string>, replayKey: string): void {
  seenCalls.delete(replayKey)
  while (seenCalls.size >= MAX_SEEN_CALLS_PER_SESSION) {
    const oldest = seenCalls.values().next().value
    if (oldest === undefined) break
    seenCalls.delete(oldest)
  }
  seenCalls.add(replayKey)
}

function registerGateSession(
  options: DesktopMcpHostBrokerOptions,
  kernelSessionId: string,
  bindingId: string,
  adapter: DesktopMcpAdapter
): void {
  if (!options.approvalGate) return
  const meta = options.describeSession?.(kernelSessionId)
  options.approvalGate.registerSession({
    kernelSessionId,
    bindingId,
    adapter,
    ...(meta?.logicalSessionId ? { logicalSessionId: meta.logicalSessionId } : {}),
    ...(meta?.phiSessionId ? { phiSessionId: meta.phiSessionId } : {}),
    ...(meta?.cwd ? { cwd: meta.cwd } : {}),
    ...(meta?.approvalEnabled !== undefined ? { approvalEnabled: meta.approvalEnabled } : {}),
    ...(meta?.resolvePermissionMode ? { resolvePermissionMode: meta.resolvePermissionMode } : {})
  })
}

async function handleDesktopMcpList(
  owned: Map<string, OwnedDesktopMcp>,
  createAdapter: typeof createDesktopMcpAdapter,
  options: DesktopMcpHostBrokerOptions,
  params: KernelHostCapabilityParams<'mcp.desktop.list'>,
  context: KernelHostRequestContext
): Promise<KernelHostCapabilityResult<'mcp.desktop.list'>> {
  const kernelSessionId = sessionId(context)
  const existing = owned.get(kernelSessionId)
  if (existing) {
    if (existing.bindingId !== params.bindingId) {
      throw unavailable('session_binding_changed', 'Desktop MCP session binding changed.')
    }
    registerGateSession(options, kernelSessionId, params.bindingId, existing.adapter)
    return listResult(existing.adapter)
  }

  const resolved = await options.resolve({
    bindingId: params.bindingId,
    kernelSessionId,
    cwd: params.cwd,
    signal: context.signal
  })
  if (!resolved) {
    throw unavailable('desktop_mcp_unavailable', 'Desktop MCP is unavailable for this session.')
  }
  // Having no MCP servers is an ordinary setup; the session runs without desktop MCP tools.
  if (resolved === NO_DESKTOP_MCP_SERVERS) return { tools: [], skipped: [] }
  if (
    resolved.identity.runtimeSessionId !== kernelSessionId ||
    resolved.identity.cwd !== params.cwd
  ) {
    throw unavailable('session_binding_mismatch', 'Desktop MCP resolved a different session.')
  }

  let adapter: DesktopMcpAdapter
  try {
    adapter = await createAdapter({ ...resolved, signal: context.signal })
  } catch {
    throw unavailable('desktop_mcp_discovery_failed', 'Desktop MCP discovery failed.')
  }
  const registered = new Set(params.registeredToolNames)
  const conflict = adapter.catalog.find((tool) => registered.has(tool.name))
  if (conflict) {
    adapter.retire(new Error('MCP tool name conflict'))
    await adapter.close().catch(() => undefined)
    throw unavailable('tool_name_conflict', `Desktop MCP tool conflicts with ${conflict.name}.`)
  }
  owned.set(kernelSessionId, {
    bindingId: params.bindingId,
    adapter,
    calls: new Map(),
    seenCalls: new Set()
  })
  registerGateSession(options, kernelSessionId, params.bindingId, adapter)
  return listResult(adapter)
}

async function handleDesktopMcpCall(
  owned: Map<string, OwnedDesktopMcp>,
  options: DesktopMcpHostBrokerOptions,
  params: KernelHostCapabilityParams<'mcp.desktop.call'>,
  context: KernelHostRequestContext
): Promise<KernelHostCapabilityResult<'mcp.desktop.call'>> {
  const kernelSessionId = sessionId(context)
  const current = owned.get(kernelSessionId)
  if (!current || current.bindingId !== params.bindingId) {
    throw unavailable('desktop_mcp_not_initialized', 'Desktop MCP is not initialized.')
  }
  const metadata = current.adapter.catalog.find((tool) => tool.name === params.name)
  const tool = current.adapter.tools.find((candidate) => candidate.name === params.name)
  if (!metadata || !tool || metadata.signature !== params.signature) {
    throw unavailable('tool_schema_changed', 'Desktop MCP tool schema changed.')
  }
  const replayKey = `${params.bindingId}\0${params.toolCallId}`
  if (current.calls.has(params.toolCallId) || current.seenCalls.has(replayKey)) {
    throw duplicateCall()
  }
  if (context.signal.aborted) {
    throw cancelledCall()
  }
  if (options.approvalGate) {
    const decision = options.approvalGate.authorizeCall({
      kernelSessionId,
      bindingId: params.bindingId,
      toolCallId: params.toolCallId,
      toolName: params.name,
      signature: params.signature,
      input: params.input as Record<string, unknown>,
      adapter: current.adapter
    })
    if (!decision.allowed) {
      throw unavailable(decision.reason, decision.message)
    }
  }
  recordSeenCall(current.seenCalls, replayKey)
  const controller = new AbortController()
  current.calls.set(params.toolCallId, controller)
  const signal = AbortSignal.any([context.signal, controller.signal])
  try {
    try {
      const result = await tool.execute(
        params.toolCallId,
        params.input as Record<string, unknown>,
        context.progress ? (progress) => context.progress?.(jsonToolResult(progress)) : undefined,
        { cwd: current.adapter.identity.cwd, recentUserImages: () => recentImages(params) },
        signal
      )
      return jsonToolResult(result)
    } catch {
      if (signal.aborted) throw cancelledCall()
      throw unavailable('desktop_mcp_call_failed', 'Desktop MCP tool call failed.')
    }
  } finally {
    if (current.calls.get(params.toolCallId) === controller) {
      current.calls.delete(params.toolCallId)
    }
  }
}

export function registerDesktopMcpHostBroker(
  client: KernelProtocolClient,
  options: DesktopMcpHostBrokerOptions
): DesktopMcpHostBroker {
  const createAdapter = options.createAdapter ?? createDesktopMcpAdapter
  const owned = options.state?.owned ?? new Map<string, OwnedDesktopMcp>()

  const closeSession = async (kernelSessionId: string): Promise<void> => {
    options.approvalGate?.unregisterSession(kernelSessionId)
    const current = owned.get(kernelSessionId)
    if (current) {
      owned.delete(kernelSessionId)
      for (const controller of current.calls.values()) controller.abort(new Error('MCP closed'))
      current.calls.clear()
      current.seenCalls.clear()
      current.adapter.retire(new Error('Kernel session closed'))
      await current.adapter.close()
    }
    await options.onSessionClosed?.(kernelSessionId)
  }

  const unregister = [
    client.registerHostCapability('mcp.desktop.list', (params, context) =>
      handleDesktopMcpList(owned, createAdapter, options, params, context)
    ),
    client.registerHostCapability('mcp.desktop.call', (params, context) =>
      handleDesktopMcpCall(owned, options, params, context)
    ),
    client.registerHostCapability('mcp.desktop.cancel', async (params, context) => {
      const current = owned.get(sessionId(context))
      if (current?.bindingId === params.bindingId) {
        current.calls.get(params.toolCallId)?.abort(new Error('MCP tool call cancelled'))
      }
      return null
    }),
    client.registerHostCapability('mcp.desktop.close', async (params, context) => {
      const kernelSessionId = sessionId(context)
      const current = owned.get(kernelSessionId)
      if (current && current.bindingId !== params.bindingId) {
        throw unavailable('session_binding_changed', 'Desktop MCP session binding changed.')
      }
      await closeSession(kernelSessionId)
      return null
    })
  ]

  return {
    closeSession,
    async close() {
      for (const remove of unregister.reverse()) remove()
      if (!options.retainStateOnClose) await Promise.allSettled([...owned.keys()].map(closeSession))
    }
  }
}
