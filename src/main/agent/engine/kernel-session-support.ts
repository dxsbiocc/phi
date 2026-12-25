import { createHash } from 'node:crypto'
import type {
  PlanRunFinishedEvent,
  PlanRunTimelineSnapshot,
  ResearchPlanPausedEvent
} from '../../../shared/planRunTypes'
import { isAbsolute, relative, sep } from 'node:path'

import {
  StreamingMessageAccumulator,
  type JsonValue,
  type KernelEventFrame,
  type KernelHelloResult,
  type KernelV1Method,
  type ProtocolErrorCode
} from '../../../shared/kernel-protocol'
import type { RemoteSessionSyncSummary } from '../packages/capability-install-receipt'
import type { ToolPolicySnapshot } from '../../../shared/tool-policy'
import type {
  PhiHostRequestHandler,
  PhiSessionCreateParams,
  RuntimeModel,
  ThinkingLevel,
  ToolApprovalRequest,
  WorkerSessionState
} from './types'
import type { RoutedSessionSink } from './session-routing-engine'
import {
  KERNEL_RPC_ABORTED_REASON,
  KERNEL_RPC_TIMEOUT_REASON,
  KernelClientError,
  type KernelHostRequestContext,
  type KernelProtocolClient,
  type KernelRequestOptions
} from './kernel-client'
import { phiOnlySessionPath } from '../session/sessions'
import type { PhiSessionManifest } from '../session/session-store'
import type { KernelRuntimeRef } from '../session/runtime-reference'
import { buildCapabilityCatalogSnapshot } from './in-process/capability-prerouter'
import type { KernelHistoryPlan } from './kernel-history'

/** Normalize the trusted JSON boundary once, dropping optional `undefined` fields recursively. */
export function jsonSafeResourceSnapshot<T>(value: T): T {
  if (value === undefined) return value
  return JSON.parse(JSON.stringify(value)) as T
}

export interface KernelRpcTimeouts {
  /** Short budget for control and recovery RPCs (subscribe, snapshot, approval, abort, etc.). */
  readonly controlMs?: number
  /** Medium budget for session open/create/adopt/fork and prompt acceptance. */
  readonly sessionLifecycleMs?: number
  /** Extended budget for context compaction (large-context LLM summarization). */
  readonly compactMs?: number
}

export const DEFAULT_KERNEL_RPC_TIMEOUTS: Required<KernelRpcTimeouts> = {
  controlMs: 20_000,
  sessionLifecycleMs: 90_000,
  compactMs: 300_000
}

const LONG_WAIT_RPC_METHODS = new Set<string>(['agentRuns.wait'])

const COMPACT_RPC_METHODS = new Set<string>(['session.compact'])

const SESSION_LIFECYCLE_RPC_METHODS = new Set<string>([
  'session.create',
  'session.open',
  'session.adopt',
  'session.fork',
  'session.prompt',
  'resources.reload'
])

const POSITIVE_TIMEOUT = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback

export function resolveKernelRpcTimeouts(
  overrides?: KernelRpcTimeouts
): Required<KernelRpcTimeouts> {
  return {
    controlMs: POSITIVE_TIMEOUT(overrides?.controlMs, DEFAULT_KERNEL_RPC_TIMEOUTS.controlMs),
    sessionLifecycleMs: POSITIVE_TIMEOUT(
      overrides?.sessionLifecycleMs,
      DEFAULT_KERNEL_RPC_TIMEOUTS.sessionLifecycleMs
    ),
    compactMs: POSITIVE_TIMEOUT(overrides?.compactMs, DEFAULT_KERNEL_RPC_TIMEOUTS.compactMs)
  }
}

/**
 * Tiered machine RPC budgets by method category:
 * - Explicit long-wait RPCs (`agentRuns.wait`) return `undefined` (governed by params/signal).
 * - Context compaction (`session.compact`) uses the extended compaction budget (`compactMs`).
 * - Session lifecycle / prompt acceptance use the medium lifecycle budget.
 * - Control and recovery RPCs (`events.subscribe`, `session.snapshot`, `approval.respond`, etc.)
 *   use the short control budget.
 */
export function isApprovalLifecycleKernelEvent(event: KernelEventFrame): boolean {
  return event.type === 'approval.requested' || event.type === 'interaction.cancelled'
}

/**
 * Buffers an early event before a session binding is registered. Ordinary noisy events stop at
 * `limit`, while approval lifecycle events (`approval.requested`, `interaction.cancelled`) are
 * never dropped (evicting the oldest non-approval event first when full).
 */
export function enqueueEarlySessionEvent<T extends { readonly event: KernelEventFrame }>(
  pending: T[],
  entry: T,
  limit = 128
): void {
  if (pending.length < limit) {
    pending.push(entry)
    return
  }
  if (!isApprovalLifecycleKernelEvent(entry.event)) return
  const evictIndex = pending.findIndex((item) => !isApprovalLifecycleKernelEvent(item.event))
  if (evictIndex >= 0) pending.splice(evictIndex, 1)
  pending.push(entry)
}

export function kernelRpcTimeoutMs(
  method: string,
  overrides?: KernelRpcTimeouts
): number | undefined {
  if (LONG_WAIT_RPC_METHODS.has(method)) return undefined
  const timeouts = resolveKernelRpcTimeouts(overrides)
  if (COMPACT_RPC_METHODS.has(method)) return timeouts.compactMs
  if (SESSION_LIFECYCLE_RPC_METHODS.has(method)) return timeouts.sessionLifecycleMs
  return timeouts.controlMs
}

export function kernelRequestOptions(
  method: string,
  overrides?: KernelRpcTimeouts,
  signal?: AbortSignal
): KernelRequestOptions | undefined {
  const timeoutMs = kernelRpcTimeoutMs(method, overrides)
  return timeoutMs === undefined && signal === undefined ? undefined : { timeoutMs, signal }
}

export const DEFAULT_SNAPSHOT_BUSY_RETRY_BACKOFF_MS: readonly number[] = [50, 100, 200, 400, 800]

export function isSessionBusyError(error: unknown): boolean {
  return (
    (error instanceof KernelClientError || error instanceof KernelEngineError) &&
    error.code === 'SESSION_BUSY'
  )
}

function awaitWithAbortSignal<T>(
  signal: AbortSignal,
  operation: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    let pending: Promise<T>
    try {
      pending = Promise.resolve(operation(signal))
    } catch (error) {
      settled = true
      signal.removeEventListener('abort', onAbort)
      reject(error)
      return
    }
    pending.then(
      (value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

export async function withRecoveryTimeoutSignal<T>(
  timeoutMs: number | undefined,
  parentSignal: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  parentSignal?.throwIfAborted()
  const controller = new AbortController()
  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason ?? new Error('Kernel recovery aborted.'))
  }
  parentSignal?.addEventListener('abort', onParentAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(
        new KernelEngineError(
          'INTERNAL',
          `Kernel session resource sync timed out after ${timeoutMs}ms.`,
          { reason: KERNEL_RPC_TIMEOUT_REASON, method: 'syncSessionResources', timeoutMs }
        )
      )
    }, timeoutMs)
    timer.unref?.()
  }
  try {
    return await awaitWithAbortSignal(controller.signal, operation)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onParentAbort)
  }
}

async function sleepForClient(
  isCurrent: () => boolean,
  client: KernelSessionClient,
  ms: number,
  signal: AbortSignal | undefined,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
): Promise<void> {
  if (!isCurrent()) {
    throw new KernelEngineError('INTERNAL', 'Kernel connection closed during snapshot retry.')
  }
  if (signal?.aborted) throw signal.reason
  const controller = new AbortController()
  const onAbort = (): void => {
    controller.abort(signal?.reason ?? new Error('Kernel recovery aborted.'))
  }
  const removeClose = client.onClose(() => {
    controller.abort(
      new KernelEngineError('INTERNAL', 'Kernel transport closed during snapshot retry.')
    )
  })
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await sleep(ms, controller.signal)
  } finally {
    removeClose()
    signal?.removeEventListener('abort', onAbort)
  }
  if (!isCurrent()) {
    throw new KernelEngineError('INTERNAL', 'Kernel connection changed during snapshot retry.')
  }
  signal?.throwIfAborted()
}

export async function snapshotSameInstanceWithRetry(input: {
  readonly isCurrent: () => boolean
  readonly client: KernelSessionClient
  readonly kernelSessionId: string
  readonly signal?: AbortSignal
  readonly rpcTimeouts?: KernelRpcTimeouts
  readonly backoffMs?: readonly number[]
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}): Promise<JsonValue | undefined> {
  const backoffMs = input.backoffMs ?? DEFAULT_SNAPSHOT_BUSY_RETRY_BACKOFF_MS
  const sleep = input.sleep ?? abortableSleep
  const maxAttempts = backoffMs.length + 1
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (!input.isCurrent()) {
      throw new KernelEngineError('INTERNAL', 'Kernel connection changed during recovery.')
    }
    input.signal?.throwIfAborted()
    try {
      return await input.client.request(
        'session.snapshot',
        {},
        { sessionId: input.kernelSessionId },
        kernelRequestOptions('session.snapshot', input.rpcTimeouts, input.signal)
      )
    } catch (error) {
      if (
        !input.isCurrent() ||
        input.signal?.aborted ||
        isKernelRpcTimeoutError(error) ||
        isKernelRpcAbortedError(error)
      ) {
        throw error
      }
      if (!isSessionBusyError(error) || attempt >= maxAttempts - 1) {
        return undefined
      }
      await sleepForClient(
        input.isCurrent,
        input.client,
        backoffMs[attempt] ?? 0,
        input.signal,
        sleep
      )
    }
  }
  return undefined
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      Math.max(0, ms)
    )
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export interface KernelSessionClient {
  request(
    method: Exclude<KernelV1Method, 'kernel.hello'> | string,
    params: JsonValue,
    context?: { sessionId?: string; runId?: string },
    options?: KernelRequestOptions
  ): Promise<JsonValue>
  subscribe(afterSeq?: number, options?: KernelRequestOptions): Promise<JsonValue>
  onEvent(listener: (event: KernelEventFrame) => void): () => void
  onClose(listener: () => void): () => void
  registerHostHandler(
    capability: string,
    handler: (params: JsonValue, context: KernelHostRequestContext) => unknown | Promise<unknown>
  ): () => void
}

export interface KernelSessionConnection {
  readonly client: KernelSessionClient
  readonly greeting: KernelHelloResult
  readonly configuredBeforeHello?: boolean
  readonly runtimeRoot?: string
  planHistory?(params: PhiSessionCreateParams): Promise<KernelHistoryPlan>
  syncSessionResources?(
    sessionId: string,
    params: PhiSessionCreateParams,
    signal: AbortSignal,
    options?: { reloadAgents?: boolean }
  ): Promise<RemoteSessionSyncSummary>
  close(): Promise<void>
}

export interface KernelSessionLaunchContext {
  readonly hostCapabilities: readonly string[]
  readonly afterSeq: number
  configureClient(client: KernelSessionClient): void
}

export type KernelSessionLauncher = (
  params: PhiSessionCreateParams,
  context: KernelSessionLaunchContext,
  signal: AbortSignal
) => Promise<KernelSessionConnection>

export interface KernelSessionFactoryOptions {
  readonly launchLocal?: KernelSessionLauncher
  readonly launchRemote?: KernelSessionLauncher
  /** The app's current local agent directory; manifests may still record a moved one. */
  readonly localAgentDir?: () => string
  readonly onDiagnostic?: (error: Error) => void
  /** Called when a host connection drops or fails recovery so project-level connection state can update without injecting chat notices. */
  readonly onHostDisconnected?: (info: {
    readonly hostKey: string
    readonly projectIds: readonly string[]
    readonly error?: Error
  }) => void
  /** Called when a host establishes or re-establishes an active kernel controller connection. */
  readonly onHostConnected?: (info: { readonly hostKey: string }) => void
  /** A kernel plan finished; the desktop persists its card and wakes the conversation. */
  readonly onPlanRunFinished?: (phiSessionId: string, event: PlanRunFinishedEvent) => void
  readonly onResearchPlanUpdate?: (
    phiSessionId: string,
    runId: string,
    pause?: ResearchPlanPausedEvent,
    snapshot?: PlanRunTimelineSnapshot
  ) => void
  readonly hostCapabilities?: readonly string[]
  readonly rpcTimeouts?: KernelRpcTimeouts
  readonly reconnectMaxAttempts?: number
  readonly reconnectBackoffMs?: readonly number[]
  readonly snapshotBusyRetryBackoffMs?: readonly number[]
  readonly earlyCompletionLimit?: number
  /** Closes an execution host (including SSH reverse tunnels and gateway lease) after it has 0 live sessions for this long. */
  readonly idleHostTtlMs?: number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly onBindingRegistered?: (binding: {
    readonly hostKey: string
    readonly kernelSessionId: string
    readonly logicalSessionId: string
    readonly params: PhiSessionCreateParams
  }) => void
  readonly onBindingRemoved?: (binding: {
    readonly hostKey: string
    readonly kernelSessionId: string
    readonly logicalSessionId: string
  }) => void
  readonly buildPolicySnapshot?: (input: {
    readonly logicalSessionId: string
    readonly kernelSessionId?: string
    readonly params: PhiSessionCreateParams
    readonly peekVersion?: boolean
  }) => ToolPolicySnapshot | undefined
  readonly currentPolicyVersion?: (sessionKey: string) => number
  readonly advancePolicyVersionFloor?: (sessionKey: string, floorVersion: number) => boolean
  readonly configureClient?: (
    client: KernelSessionClient,
    context: {
      readonly hostKey: string
      resolveSession(kernelSessionId: string):
        | {
            readonly logicalSessionId: string
            readonly kernelSessionId: string
            readonly params: PhiSessionCreateParams
          }
        | undefined
      snapshotSession(kernelSessionId: string): WorkerSessionState | undefined
      syncSessionResources?(
        kernelSessionId: string,
        signal: AbortSignal,
        options?: { reloadAgents?: boolean }
      ): Promise<RemoteSessionSyncSummary | undefined>
      observeHostBindings?(observer: {
        onBindingRegistered?: (binding: {
          readonly hostKey: string
          readonly kernelSessionId: string
          readonly logicalSessionId: string
          readonly params: PhiSessionCreateParams
        }) => void
        onBindingRemoved?: (binding: {
          readonly hostKey: string
          readonly kernelSessionId: string
          readonly logicalSessionId: string
        }) => void
      }): void
    }
  ) => void | (() => void)
}

export type RunCompletion = {
  readonly status: 'completed' | 'failed' | 'cancelled' | 'unknown'
  readonly detail?: string
  readonly errorCode?: ProtocolErrorCode
}

export type SessionBinding = {
  readonly logicalSessionId: string
  readonly kernelSessionId: string
  readonly hostKey: string
  readonly params: PhiSessionCreateParams
  readonly resources: JsonValue
  readonly sessionFile?: string
  readonly sink: RoutedSessionSink
  kernelInstanceId?: string
  protocolMinor?: number
  model?: RuntimeModel
  state: WorkerSessionState
  disposed: boolean
  activeAgentRuns: number
  readonly activeAgentRunOwners: Map<string, string>
  readonly pendingApprovalIds?: Set<string>
  readonly runIdMap?: Map<string, string>
  pendingHostRunId?: string
  enabledSkillNames?: string[]
  streamingAccumulator?: StreamingMessageAccumulator
  onInterrupt?: (error: Error) => void
  onPolicySynced?: (version: number) => void
}

export type PendingRun = {
  readonly promise: Promise<RunCompletion>
  resolve(value: RunCompletion): void
}

export function pendingRun(): PendingRun {
  let resolve!: (value: RunCompletion) => void
  const promise = new Promise<RunCompletion>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

export function record(value: unknown): Record<string, JsonValue> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : undefined
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function errorFrom(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

export class KernelEngineError extends Error {
  constructor(
    readonly code: ProtocolErrorCode,
    message: string,
    readonly detail?: JsonValue
  ) {
    super(`[PHI_KERNEL:${code}] ${message}`)
    this.name = 'KernelEngineError'
  }
}

export function engineError(error: unknown): Error {
  if (error instanceof KernelEngineError) return error
  if (error instanceof KernelClientError) {
    return new KernelEngineError(error.code, error.message, error.detail)
  }
  return errorFrom(error)
}

export function isKernelRpcTimeoutError(error: unknown): boolean {
  if (!(error instanceof KernelClientError || error instanceof KernelEngineError)) return false
  return record(error.detail)?.reason === KERNEL_RPC_TIMEOUT_REASON
}

export function isKernelRpcAbortedError(error: unknown): boolean {
  if (!(error instanceof KernelClientError || error instanceof KernelEngineError)) return false
  return error.code === 'CANCELLED' && record(error.detail)?.reason === KERNEL_RPC_ABORTED_REASON
}

export function promptWireOptions(raw: Record<string, unknown> | undefined): JsonValue {
  const options: Record<string, JsonValue> = { version: 1 }
  if (Array.isArray(raw?.images)) options.images = jsonSafeResourceSnapshot(raw.images) as JsonValue
  if (typeof raw?.expandPromptTemplates === 'boolean') {
    options.expandPromptTemplates = raw.expandPromptTemplates
  }
  if (typeof raw?.skipCompactionCheck === 'boolean') {
    options.skipCompactionCheck = raw.skipCompactionCheck
  }
  return options
}

export function sessionResources(params: PhiSessionCreateParams): JsonValue {
  const resources: Record<string, JsonValue> = {}
  const rawResourceOptions = params.resourceOptions
  const resourceOptions = rawResourceOptions
    ? {
        noExtensions: rawResourceOptions.noExtensions === true,
        noSkills: rawResourceOptions.noSkills === true,
        noContextFiles: rawResourceOptions.noContextFiles === true,
        noPromptTemplates: rawResourceOptions.noPromptTemplates === true,
        noThemes: rawResourceOptions.noThemes === true
      }
    : undefined
  const memory = params.memory
    ? { enabled: params.memory.enabled === true, learn: params.memory.learn === true }
    : undefined
  const autoCompaction = params.autoCompaction
    ? {
        ...(typeof params.autoCompaction.enabled === 'boolean'
          ? { enabled: params.autoCompaction.enabled }
          : {}),
        ...(params.autoCompaction.thresholdPercent === 70 ||
        params.autoCompaction.thresholdPercent === 80 ||
        params.autoCompaction.thresholdPercent === 90
          ? { thresholdPercent: params.autoCompaction.thresholdPercent }
          : {})
      }
    : undefined
  const noTools = params.noTools === 'all' || params.noTools === true
  const capabilityCatalog =
    !noTools && params.agentDir
      ? buildCapabilityCatalogSnapshot(
          params.agentDir,
          params.remoteProject ? undefined : params.cwd
        )
      : undefined
  const entries: Array<[string, unknown]> = [
    ['workMode', params.workMode],
    ['enableToolApproval', params.enableToolApproval],
    [
      'autoCompaction',
      autoCompaction && Object.keys(autoCompaction).length > 0 ? autoCompaction : undefined
    ],
    ['resourceOptions', resourceOptions],
    ['phiAgents', params.phiAgents],
    ['capabilityCatalog', capabilityCatalog],
    ['personaMarkdown', params.personaMarkdown],
    ['projectBound', params.projectBound],
    ['memory', memory],
    ['contextFiles', params.contextFiles ?? params.remoteProject?.contextFiles],
    ['mcpServers', params.mcpServers],
    ['desktopMcp', params.desktopMcp],
    ['mcpEgressAuthorized', params.remoteProject && params.desktopMcp ? true : undefined],
    ['environment', params.environment],
    ['executionHost', params.remoteProject ? 'ssh' : undefined],
    ['noTools', params.noTools]
  ]
  for (const [key, value] of entries) {
    if (value !== undefined) resources[key] = jsonSafeResourceSnapshot(value) as JsonValue
  }
  resources.resourceVersion = createHash('sha256').update(JSON.stringify(resources)).digest('hex')
  return resources
}

export function sessionCreateParams(
  params: PhiSessionCreateParams,
  resources: JsonValue,
  policySnapshot?: ToolPolicySnapshot
): JsonValue {
  const resourceRecord = record(resources) ?? {}
  const cwd = params.remoteProject?.location.canonicalRoot ?? params.cwd
  return {
    cwd,
    model: { provider: params.model!.provider, id: params.model!.id },
    ...(params.thinkingLevel ? { thinkingLevel: params.thinkingLevel } : {}),
    sessionManager: { kind: params.sessionManager.kind === 'memory' ? 'memory' : 'persistent' },
    ...(policySnapshot
      ? { policySnapshot: jsonSafeResourceSnapshot(policySnapshot) as unknown as JsonValue }
      : {}),
    ...resourceRecord
  }
}

export function createSessionBinding(input: {
  readonly params: PhiSessionCreateParams
  readonly kernelSessionId: string
  readonly hostKey: string
  readonly resources: JsonValue
  readonly sessionFile?: string
  readonly sink: RoutedSessionSink
  readonly connection: KernelSessionConnection | undefined
}): SessionBinding {
  const { params, kernelSessionId, hostKey, resources, sessionFile, sink, connection } = input
  return {
    logicalSessionId: params.sessionId,
    kernelSessionId,
    hostKey,
    params: structuredClone(params),
    resources,
    ...(sessionFile ? { sessionFile } : {}),
    sink,
    ...(connection?.greeting.kernelInstanceId
      ? { kernelInstanceId: connection.greeting.kernelInstanceId }
      : {}),
    protocolMinor: connection?.greeting.protocol.minor ?? 0,
    ...(params.sessionManager.kind === 'open' ? {} : { model: structuredClone(params.model) }),
    state: {},
    disposed: false,
    activeAgentRuns: 0,
    activeAgentRunOwners: new Map(),
    pendingApprovalIds: new Set(),
    runIdMap: new Map(),
    streamingAccumulator: new StreamingMessageAccumulator()
  }
}

export function directKernelSessionFromParams(
  params: PhiSessionCreateParams,
  connection: KernelSessionConnection | undefined
): { sessionId: string; sessionFile: string } | undefined {
  const sessionFile = params.sessionManager.path
  if (params.sessionManager.kind !== 'open' || !sessionFile) return undefined
  const runtimeAgentDir = params.remoteProject
    ? connection?.greeting.runtime.agentDir
    : params.agentDir
  const sessionId = runtimeAgentDir
    ? kernelSessionIdFromJournalPath(sessionFile, runtimeAgentDir)
    : undefined
  return sessionId ? { sessionId, sessionFile } : undefined
}

export function kernelSessionIdFromJournalPath(
  path: string | undefined,
  agentDir: string
): string | undefined {
  if (!path || !isAbsolute(path)) return undefined
  const child = relative(`${agentDir}${sep}phi-kernel${sep}sessions`, path)
  const parts = child.split(sep)
  if (
    parts.length !== 2 ||
    parts[1] !== 'journal.jsonl' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(parts[0])
  ) {
    return undefined
  }
  return parts[0]
}

function runtimeModel(
  value: unknown,
  fallback: RuntimeModel | undefined
): RuntimeModel | undefined {
  const item = record(value)
  const provider = stringValue(item?.provider)
  const id = stringValue(item?.id)
  if (!provider || !id) return fallback
  if (fallback?.provider === provider && fallback.id === id) return structuredClone(fallback)
  return { provider, id, name: id, reasoning: false }
}

export function stateFromKernel(
  value: unknown,
  binding: Pick<SessionBinding, 'model' | 'params' | 'sessionFile'>
): WorkerSessionState {
  const item = record(value)
  if (!item) throw new TypeError('Kernel returned an invalid session snapshot.')
  const thinking = stringValue(item.thinkingLevel)
  const model = runtimeModel(item.model, binding.model)
  return {
    ...(Array.isArray(item.messages) ? { messages: structuredClone(item.messages) } : {}),
    ...(model ? { model } : {}),
    ...(thinking ? { thinkingLevel: thinking as ThinkingLevel } : {}),
    ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
    ...(binding.params.phiSessionId
      ? { sessionFile: phiOnlySessionPath(binding.params.phiSessionId) }
      : binding.sessionFile
        ? { sessionFile: binding.sessionFile }
        : binding.params.sessionManager.path
          ? { sessionFile: binding.params.sessionManager.path }
          : {})
  }
}

export type ProjectedToolApprovalRequest = ToolApprovalRequest & {
  runId?: string
}

export function approvalFromEvent(
  payload: Record<string, JsonValue>,
  eventRunId?: string
): ProjectedToolApprovalRequest | undefined {
  const requestId = stringValue(payload.approvalId)
  if (!requestId) return undefined
  const input = record(payload.input)
  const runId = stringValue(eventRunId)
  const policyVersion =
    typeof payload.policyVersion === 'number' &&
    Number.isInteger(payload.policyVersion) &&
    payload.policyVersion >= 1
      ? payload.policyVersion
      : undefined
  const policyReason = stringValue(payload.policyReason)
  return {
    requestId,
    ...(runId ? { runId } : {}),
    ...(stringValue(payload.toolCallId) ? { toolCallId: String(payload.toolCallId) } : {}),
    ...(stringValue(payload.toolName) ? { toolName: String(payload.toolName) } : {}),
    ...(input ? { input: structuredClone(input) } : {}),
    ...(stringValue(payload.agentRunId) ? { agentRunId: String(payload.agentRunId) } : {}),
    ...(stringValue(payload.outsideProject)
      ? { outsideProject: String(payload.outsideProject) }
      : {}),
    ...(policyVersion !== undefined ? { policyVersion } : {}),
    ...(policyReason ? { policyReason } : {})
  }
}

// Compile-time structural proof for the production protocol client.
const _kernelClientCompatibility: KernelSessionClient | undefined = undefined as
  KernelProtocolClient | undefined
void _kernelClientCompatibility

export type KernelHostHandlerEntry = {
  readonly method: string
  readonly handler: PhiHostRequestHandler
}

export type LocalKernelRuntimeRef = Omit<KernelRuntimeRef, 'host'> & {
  host: { kind: 'local'; agentDir: string }
}

export function kernelForkSourceParams(
  phiSessionId: string,
  path: string,
  manifest: PhiSessionManifest,
  reference: LocalKernelRuntimeRef
): PhiSessionCreateParams {
  return {
    sessionId: phiSessionId,
    phiSessionId,
    cwd: manifest.cwd,
    agentDir: reference.host.agentDir,
    ...(manifest.model
      ? {
          model: {
            provider: manifest.model.providerId,
            id: manifest.model.modelId,
            name: manifest.model.modelId,
            reasoning: false
          }
        }
      : {}),
    ...(manifest.thinkingLevel ? { thinkingLevel: manifest.thinkingLevel } : {}),
    ...(manifest.autoCompaction ? { autoCompaction: manifest.autoCompaction } : {}),
    sessionManager: { kind: 'open', cwd: manifest.cwd, path },
    enableToolApproval: manifest.permissionMode === 'ask',
    ...(manifest.workMode ? { workMode: manifest.workMode } : {})
  }
}

export function rewriteLegacyHostParams(
  params: JsonValue,
  binding: Pick<SessionBinding, 'kernelSessionId' | 'logicalSessionId' | 'params'>
): JsonValue {
  const source = record(params)
  if (!source) return params
  const next: Record<string, JsonValue> = structuredClone(source)
  for (const key of ['runtimeSessionId', 'originSessionId']) {
    if (next[key] === binding.kernelSessionId) next[key] = binding.logicalSessionId
  }
  if (binding.params.remoteProject) {
    next.remoteSessionId ??= binding.params.remoteProject.phiSessionId
    next.projectId ??= binding.params.remoteProject.projectId
  }
  const nested = record(next.source)
  if (nested?.sessionId === binding.kernelSessionId) {
    next.source = { ...nested, sessionId: binding.logicalSessionId }
  }
  return next
}

export function sessionOpenParams(
  sessionId: string,
  resources: JsonValue,
  policySnapshot?: ToolPolicySnapshot
): JsonValue {
  return {
    sessionId,
    resources,
    ...(policySnapshot
      ? { policySnapshot: jsonSafeResourceSnapshot(policySnapshot) as unknown as JsonValue }
      : {})
  }
}

export function runtimeReferenceMatchesConnection(
  params: PhiSessionCreateParams,
  connection: KernelSessionConnection | undefined,
  reference: KernelRuntimeRef
): boolean {
  if (!params.remoteProject) {
    return reference.host.kind === 'local' && reference.host.agentDir === params.agentDir
  }
  return Boolean(
    connection?.runtimeRoot &&
    reference.host.kind === 'ssh' &&
    reference.host.hostProfileId === params.remoteProject.location.hostProfileId &&
    reference.host.projectId === params.remoteProject.projectId &&
    reference.host.projectRoot === params.remoteProject.location.canonicalRoot &&
    reference.host.runtimeRoot === connection.runtimeRoot &&
    reference.host.home === connection.greeting.runtime.home &&
    reference.host.agentDir === connection.greeting.runtime.agentDir
  )
}

export function buildKernelRuntimeReference(
  params: PhiSessionCreateParams,
  connection: KernelSessionConnection | undefined,
  kernelSessionId: string
): KernelRuntimeRef {
  if (!connection) throw new Error('Kernel connection disappeared before identity publication.')
  const runtimeRoot = connection.runtimeRoot
  if (params.remoteProject && !runtimeRoot) {
    throw new Error('Remote kernel runtime root disappeared before identity publication.')
  }
  return params.remoteProject
    ? {
        kind: 'phi-kernel',
        version: 1,
        kernelSessionId,
        host: {
          kind: 'ssh',
          hostProfileId: params.remoteProject.location.hostProfileId,
          projectId: params.remoteProject.projectId,
          projectRoot: params.remoteProject.location.canonicalRoot,
          runtimeRoot: runtimeRoot!,
          home: connection.greeting.runtime.home,
          agentDir: connection.greeting.runtime.agentDir
        }
      }
    : {
        kind: 'phi-kernel',
        version: 1,
        kernelSessionId,
        host: { kind: 'local', agentDir: params.agentDir }
      }
}

export function assertKernelConnectionIdentity(
  params: PhiSessionCreateParams,
  connection: KernelSessionConnection
): void {
  const runtime = connection.greeting.runtime
  if (!runtime) return
  if (!params.remoteProject && runtime.agentDir !== params.agentDir) {
    throw new KernelEngineError('STALE_GENERATION', 'Local kernel agent directory changed.')
  }
  if (params.remoteProject && (!runtime.home || !runtime.agentDir)) {
    throw new KernelEngineError('STALE_GENERATION', 'Remote kernel identity is incomplete.')
  }
  if (params.remoteProject && !connection.runtimeRoot) {
    throw new KernelEngineError('STALE_GENERATION', 'Remote kernel runtime root is missing.')
  }
}
