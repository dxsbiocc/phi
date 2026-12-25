import {
  KERNEL_EVENT_CONTROLLER_SUPERSEDED,
  type KernelEventFrame
} from '../../../shared/kernel-protocol'
import { reportConnection } from '../connection-events'
import type { PhiHostRequestHandler, PhiSessionCreateParams } from './types'
import { subscribeReportingReplayGap, type KernelRequestOptions } from './kernel-client'
import type { KernelSessionFactory } from './kernel-session-factory'
import {
  KernelEngineError,
  abortableSleep,
  engineError,
  kernelRpcTimeoutMs,
  record,
  stringValue,
  type KernelRpcTimeouts,
  type KernelSessionClient,
  type KernelSessionConnection,
  type KernelSessionLauncher,
  type RunCompletion
} from './kernel-session-support'

export interface KernelExecutionHostOptions {
  readonly reconnectMaxAttempts?: number
  readonly reconnectBackoffMs?: readonly number[]
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly rpcTimeouts?: KernelRpcTimeouts
  readonly earlyCompletionLimit?: number
}

export interface WaitForRunOptions {
  readonly sessionId?: string
  readonly kernelInstanceId?: string
}

export interface SnapshotSettlementScope extends WaitForRunOptions {
  /** Only waiters registered with `seq <= maxWaiterSeq` are converged when activeRunId omits them. */
  readonly maxWaiterSeq?: number
}

const DEFAULT_RECONNECT_MAX_ATTEMPTS = 3
const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [500, 1_500]
const DEFAULT_EARLY_COMPLETION_LIMIT = 256

const TERMINAL_RUN_STATUSES = new Set<RunCompletion['status']>([
  'completed',
  'failed',
  'cancelled',
  'unknown'
])

type RunWaiter = {
  readonly seq: number
  readonly runId: string
  readonly sessionId?: string
  readonly kernelInstanceId?: string
  resolve(completion: RunCompletion): void
}

type EarlyCompletionEntry = {
  readonly runId: string
  readonly sessionId?: string
  readonly kernelInstanceId?: string
  readonly completion: RunCompletion
}

function isTerminalRunStatus(value: string | undefined): value is RunCompletion['status'] {
  return value !== undefined && TERMINAL_RUN_STATUSES.has(value as RunCompletion['status'])
}

function scopeMatches(expected: WaitForRunOptions, actual: WaitForRunOptions): boolean {
  if (
    expected.kernelInstanceId !== undefined &&
    actual.kernelInstanceId !== undefined &&
    expected.kernelInstanceId !== actual.kernelInstanceId
  ) {
    return false
  }
  if (
    expected.sessionId !== undefined &&
    actual.sessionId !== undefined &&
    expected.sessionId !== actual.sessionId
  ) {
    return false
  }
  return true
}

const NON_RETRYABLE_RECONNECT_CODES = new Set<string>([
  'INVALID_ARGUMENT',
  'INVALID_MANIFEST',
  'UNSUPPORTED_PLATFORM',
  'HASH_MISMATCH',
  'PERMISSION_DENIED',
  'INSUFFICIENT_SPACE',
  'HELPER_UNAVAILABLE',
  'CAPABILITY_UNAVAILABLE',
  'AUTH_REQUIRED',
  'PROTOCOL_MISMATCH',
  'VERSION_UNSUPPORTED',
  'INVALID_PARAMS',
  'NOT_CONTROLLER'
])

function isNonRetryableReconnectError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5; depth += 1) {
    if (!current || typeof current !== 'object') return false
    const code = Reflect.get(current, 'code')
    if (typeof code === 'string' && NON_RETRYABLE_RECONNECT_CODES.has(code)) {
      return true
    }
    current = Reflect.get(current, 'cause')
  }
  return false
}

export class KernelExecutionHost {
  private connection?: KernelSessionConnection
  private pendingConnection?: KernelSessionConnection
  private candidateClient?: KernelSessionClient
  private connecting?: Promise<KernelSessionConnection>
  private recovering?: Promise<void>
  private recoveryRequested = false
  private cleanup: Array<() => void> = []
  private stopped = false
  private superseded = false
  private lastSeq = 0
  private waiterSeq = 0
  private committedKernelInstanceId?: string
  private currentActiveKernelInstanceId?: string
  private launchParams?: PhiSessionCreateParams
  // The connection, its model gateway and its tunnels serve every session on this host, so they
  // live until the host closes. A session's own signal only stops that session waiting.
  private readonly lifetime = new AbortController()
  private readonly activeWaiters = new Map<string, Set<RunWaiter>>()
  private readonly earlyCompletions = new Map<string, EarlyCompletionEntry>()
  private readonly hostHandlerDisposers = new Map<string, () => void>()
  private readonly reconnectMaxAttempts: number
  private readonly reconnectBackoffMs: readonly number[]
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly rpcTimeouts?: KernelRpcTimeouts
  private readonly earlyCompletionLimit: number

  constructor(
    readonly key: string,
    private readonly factory: KernelSessionFactory,
    private readonly launcher: KernelSessionLauncher,
    options?: KernelExecutionHostOptions
  ) {
    const rawAttempts = options?.reconnectMaxAttempts
    this.reconnectMaxAttempts =
      typeof rawAttempts === 'number' && Number.isFinite(rawAttempts)
        ? Math.max(1, Math.floor(rawAttempts))
        : DEFAULT_RECONNECT_MAX_ATTEMPTS
    this.reconnectBackoffMs = options?.reconnectBackoffMs ?? DEFAULT_RECONNECT_BACKOFF_MS
    this.sleep = options?.sleep ?? abortableSleep
    this.rpcTimeouts = options?.rpcTimeouts
    const rawLimit = options?.earlyCompletionLimit
    this.earlyCompletionLimit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(0, Math.floor(rawLimit))
        : DEFAULT_EARLY_COMPLETION_LIMIT
  }

  get activeWaiterCount(): number {
    let count = 0
    for (const set of this.activeWaiters.values()) count += set.size
    return count
  }

  get earlyCompletionCount(): number {
    return this.earlyCompletions.size
  }

  get isSuperseded(): boolean {
    return this.superseded
  }

  currentWaiterSeq(): number {
    return this.waiterSeq
  }

  rpcTimeoutMs(method: string): number | undefined {
    return kernelRpcTimeoutMs(method, this.rpcTimeouts)
  }

  private requestOptions(method: string, signal?: AbortSignal): KernelRequestOptions | undefined {
    const timeoutMs = this.rpcTimeoutMs(method)
    if (timeoutMs === undefined && signal === undefined) return undefined
    return {
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(signal === undefined ? {} : { signal })
    }
  }

  async client(params: PhiSessionCreateParams, signal: AbortSignal): Promise<KernelSessionClient> {
    signal.throwIfAborted()
    if (this.stopped || this.lifetime.signal.aborted) {
      throw new KernelEngineError('INTERNAL', 'Kernel execution host closed.')
    }
    if (this.superseded) {
      throw new KernelEngineError(
        'NOT_CONTROLLER',
        'Another connection took over this remote kernel instance.'
      )
    }
    if (this.connection) return this.connection.client
    return (await untilAborted(this.connect(params), signal)).client
  }

  currentConnection(): KernelSessionConnection | undefined {
    return this.connection
  }

  activeKernelInstanceId(): string | undefined {
    return (
      this.currentActiveKernelInstanceId ??
      this.connection?.greeting.kernelInstanceId ??
      this.committedKernelInstanceId
    )
  }

  reconnectOnWedged(client: KernelSessionClient, reason: string): void {
    if (this.stopped || this.superseded || this.connection?.client !== client) return
    const connection = this.connection
    reportConnection({
      layer: 'kernel',
      change: 'closed',
      target: this.key,
      reason: 'lost'
    })
    this.clearConnection()
    void connection.close().catch(() => undefined)
    if (this.shouldAbortRecovery() || !this.launchParams) {
      this.settleAllWaiters({
        status: 'unknown',
        detail: `Kernel connection wedged (${reason}).`
      })
      return
    }
    this.startRecovery(this.launchParams)
  }

  rebindHostHandler(method: string, handler: PhiHostRequestHandler | undefined): void {
    this.hostHandlerDisposers.get(method)?.()
    this.hostHandlerDisposers.delete(method)
    const targetClient =
      this.connection?.client ?? this.pendingConnection?.client ?? this.candidateClient
    if (!handler || !targetClient) return
    this.hostHandlerDisposers.set(
      method,
      this.factory.bindHostHandler(targetClient, method, handler, this.key)
    )
  }

  waitForRun(runId: string, options?: WaitForRunOptions): Promise<RunCompletion> {
    const expectedSessionId = options?.sessionId
    const expectedInstanceId = options?.kernelInstanceId ?? this.currentActiveKernelInstanceId
    const expectedScope: WaitForRunOptions = {
      ...(expectedSessionId ? { sessionId: expectedSessionId } : {}),
      ...(expectedInstanceId ? { kernelInstanceId: expectedInstanceId } : {})
    }
    const early = this.earlyCompletions.get(runId)
    if (early && scopeMatches(expectedScope, early)) {
      this.earlyCompletions.delete(runId)
      return Promise.resolve(early.completion)
    }
    const immediate = this.immediateWaiterFailure(options?.kernelInstanceId)
    if (immediate) return Promise.resolve(immediate)
    return new Promise<RunCompletion>((resolve) => {
      let settled = false
      const waiter: RunWaiter = {
        seq: ++this.waiterSeq,
        runId,
        ...expectedScope,
        resolve: (completion) => {
          if (settled) return
          settled = true
          const set = this.activeWaiters.get(runId)
          if (set) {
            set.delete(waiter)
            if (set.size === 0) this.activeWaiters.delete(runId)
          }
          resolve(completion)
        }
      }
      const set = this.activeWaiters.get(runId) ?? new Set<RunWaiter>()
      set.add(waiter)
      this.activeWaiters.set(runId, set)
    })
  }

  private immediateWaiterFailure(requestedInstanceId?: string): RunCompletion | undefined {
    if (this.stopped || this.lifetime.signal.aborted) {
      return { status: 'unknown', detail: 'Kernel execution host closed.' }
    }
    if (this.superseded) {
      return {
        status: 'unknown',
        detail: 'Another connection took over this remote kernel instance.',
        errorCode: 'NOT_CONTROLLER'
      }
    }
    const currentInstanceId = this.currentActiveKernelInstanceId ?? this.committedKernelInstanceId
    if (
      requestedInstanceId !== undefined &&
      currentInstanceId !== undefined &&
      requestedInstanceId !== currentInstanceId
    ) {
      return {
        status: 'unknown',
        detail: `Kernel instance changed from ${requestedInstanceId} to ${currentInstanceId}; in-flight run outcome is unconfirmed.`
      }
    }
    if (!this.connection && !this.pendingConnection && !this.connecting && !this.recovering) {
      return {
        status: 'unknown',
        detail: 'Kernel connection is closed and not recovering.'
      }
    }
    return undefined
  }

  settleRunFromSnapshot(value: unknown, scope?: SnapshotSettlementScope): void {
    const snapshotRecord = record(value)
    if (!snapshotRecord) return
    const sessionId = scope?.sessionId ?? stringValue(snapshotRecord.sessionId)
    const kernelInstanceId = scope?.kernelInstanceId ?? this.currentActiveKernelInstanceId
    const effectiveScope: WaitForRunOptions = { sessionId, kernelInstanceId }
    this.settleLastRunFromSnapshot(record(snapshotRecord.lastRun), effectiveScope)
    if (scope?.maxWaiterSeq !== undefined && sessionId) {
      this.settleInactiveSnapshotWaiters(
        stringValue(snapshotRecord.activeRunId),
        scope.maxWaiterSeq,
        effectiveScope
      )
    }
  }

  private settleLastRunFromSnapshot(
    lastRun: Record<string, unknown> | undefined,
    scope: WaitForRunOptions
  ): void {
    const lastRunId = stringValue(lastRun?.runId)
    const lastRunStatus = stringValue(lastRun?.status)
    if (!lastRunId || !isTerminalRunStatus(lastRunStatus)) return
    const completion: RunCompletion = { status: lastRunStatus }
    if (this.resolveMatchingWaiters(lastRunId, completion, scope) === 0) {
      this.recordEarlyCompletion({ runId: lastRunId, ...scope, completion })
    }
  }

  private settleInactiveSnapshotWaiters(
    activeRunId: string | undefined,
    maxWaiterSeq: number,
    scope: WaitForRunOptions
  ): void {
    for (const set of [...this.activeWaiters.values()]) {
      for (const waiter of [...set]) {
        if (waiter.seq > maxWaiterSeq || waiter.runId === activeRunId) continue
        if (
          !waiter.sessionId ||
          waiter.sessionId !== scope.sessionId ||
          !scopeMatches(waiter, scope)
        )
          continue
        waiter.resolve({
          status: 'unknown',
          detail: 'Session snapshot no longer reports this run as active.'
        })
      }
    }
  }

  settleSessionWaiters(sessionId: string, completion: RunCompletion): void {
    for (const set of [...this.activeWaiters.values()]) {
      for (const waiter of [...set]) {
        if (waiter.sessionId === sessionId) waiter.resolve(completion)
      }
    }
    for (const [runId, entry] of [...this.earlyCompletions.entries()]) {
      if (entry.sessionId === sessionId) this.earlyCompletions.delete(runId)
    }
  }

  isCurrent(client: KernelSessionClient): boolean {
    return this.connection?.client === client || this.pendingConnection?.client === client
  }

  async close(): Promise<void> {
    this.stopped = true
    this.lifetime.abort(new Error('Kernel execution host closed'))
    this.settleAllWaiters({ status: 'unknown', detail: 'Kernel execution host closed.' })
    const connection = this.connection ?? this.pendingConnection
    if (this.connection)
      reportConnection({
        layer: 'kernel',
        change: 'closed',
        target: this.key,
        reason: 'app_closed'
      })
    this.clearConnection()
    await connection?.close().catch(() => undefined)
  }

  private connect(params: PhiSessionCreateParams): Promise<KernelSessionConnection> {
    if (this.connection) return Promise.resolve(this.connection)
    if (this.connecting) return this.connecting
    this.superseded = false
    this.launchParams = structuredClone(params)
    const configured = new WeakSet<object>()
    const configureClient = (client: KernelSessionClient): void => {
      if (configured.has(client as object)) return
      configured.add(client as object)
      if (this.candidateClient && this.candidateClient !== client) {
        this.disposeClientBindings()
        this.superseded = false
      }
      this.candidateClient = client
      this.cleanup.push(
        this.factory.configureClient(client, this.key, (method, dispose) => {
          this.hostHandlerDisposers.get(method)?.()
          this.hostHandlerDisposers.set(method, dispose)
        }),
        client.onEvent((event) => this.onEvent(client, event)),
        client.onClose(() => this.onClose(client))
      )
    }
    let createdConnection: KernelSessionConnection | undefined
    this.connecting = this.launcher(
      params,
      {
        hostCapabilities: this.factory.hostCapabilityNames(),
        afterSeq: this.lastSeq,
        configureClient
      },
      this.lifetime.signal
    )
      .then(async (connection) => {
        createdConnection = connection
        return this.initializeConnection(params, connection, configureClient)
      })
      .catch(async (error) => {
        const wasSuperseded = this.superseded
        if (!this.connection || this.connection === createdConnection) {
          this.clearConnection()
        }
        await createdConnection?.close().catch(() => undefined)
        if (wasSuperseded) {
          throw new KernelEngineError(
            'NOT_CONTROLLER',
            'Another connection took over this remote kernel instance.'
          )
        }
        throw engineError(error)
      })
      .finally(() => {
        this.connecting = undefined
        if (!this.connection && !this.pendingConnection) {
          this.candidateClient = undefined
        }
      })
    return this.connecting
  }

  private async initializeConnection(
    params: PhiSessionCreateParams,
    connection: KernelSessionConnection,
    configureClient: (client: KernelSessionClient) => void
  ): Promise<KernelSessionConnection> {
    if (this.stopped || this.lifetime.signal.aborted) {
      await connection.close().catch(() => undefined)
      throw this.lifetime.signal.reason ?? new Error('Kernel execution host closed')
    }
    configureClient(connection.client)
    this.factory.assertConnectionIdentity(params, connection)
    this.pendingConnection = connection
    const previousCommittedInstanceId = this.committedKernelInstanceId
    const sameInstance =
      previousCommittedInstanceId !== undefined &&
      previousCommittedInstanceId === connection.greeting.kernelInstanceId
    const replayFrom = sameInstance ? this.lastSeq : 0
    if (replayFrom === 0) this.lastSeq = 0
    this.currentActiveKernelInstanceId = connection.greeting.kernelInstanceId
    if (previousCommittedInstanceId !== undefined && !sameInstance) {
      this.factory.resetHostStreamingAccumulators?.(this.key)
      this.settleInstanceWaiters(previousCommittedInstanceId, {
        status: 'unknown',
        detail: `Kernel instance changed from ${previousCommittedInstanceId} to ${connection.greeting.kernelInstanceId}; in-flight run outcome is unconfirmed.`
      })
    }
    // reopenHostSessions below rebuilds every session from a snapshot, which covers a gap.
    const replayGap = await subscribeReportingReplayGap(
      connection.client,
      replayFrom,
      this.requestOptions('events.subscribe', this.lifetime.signal)
    )
    if (replayGap) this.factory.resetHostStreamingAccumulators?.(this.key)
    const commitReopened = await this.factory.reopenHostSessions(this, connection.client, {
      sameInstance,
      replayGap,
      signal: this.lifetime.signal,
      connection,
      deferNotifications: true
    })
    if (this.superseded) {
      throw new KernelEngineError(
        'NOT_CONTROLLER',
        'Another connection took over this remote kernel instance.'
      )
    }
    if (this.stopped || this.lifetime.signal.aborted || this.pendingConnection !== connection) {
      throw this.lifetime.signal.reason ?? new Error('Kernel connection closed during recovery.')
    }
    if (replayGap) {
      this.lastSeq = Math.max(this.lastSeq, connection.greeting.lastSeq)
    }
    this.pendingConnection = undefined
    this.candidateClient = undefined
    this.connection = connection
    this.committedKernelInstanceId = connection.greeting.kernelInstanceId
    this.currentActiveKernelInstanceId = connection.greeting.kernelInstanceId
    reportConnection({ layer: 'kernel', change: 'opened', target: this.key })
    this.factory.notifyHostConnected?.(this.key)
    commitReopened?.()
    return connection
  }

  private disposeClientBindings(): void {
    for (const remove of this.hostHandlerDisposers.values()) remove()
    this.hostHandlerDisposers.clear()
    for (const dispose of this.cleanup.splice(0)) dispose()
  }

  private clearConnection(): void {
    this.disposeClientBindings()
    this.connection = undefined
    this.pendingConnection = undefined
    this.candidateClient = undefined
    this.currentActiveKernelInstanceId = this.committedKernelInstanceId
  }

  private shouldAbortRecovery(): boolean {
    return this.stopped || this.lifetime.signal.aborted || !this.factory.hasLiveSessions(this.key)
  }

  private reconnectDelayMs(retryIndex: number): number {
    if (this.reconnectBackoffMs.length === 0) return 0
    const delay =
      this.reconnectBackoffMs[Math.min(retryIndex, this.reconnectBackoffMs.length - 1)] ?? 0
    return Number.isFinite(delay) ? Math.max(0, delay) : 0
  }

  private onClose(client: KernelSessionClient): void {
    if (this.pendingConnection?.client === client) {
      this.clearConnection()
      return
    }
    if (this.connection?.client !== client) return
    const connection = this.connection
    const wasSuperseded = this.superseded
    reportConnection({
      layer: 'kernel',
      change: 'closed',
      target: this.key,
      reason: wasSuperseded ? 'superseded' : 'lost'
    })
    this.clearConnection()
    void connection.close().catch(() => undefined)
    if (wasSuperseded) {
      this.settleAllWaiters({
        status: 'unknown',
        detail: 'Another connection took over this remote kernel instance.',
        errorCode: 'NOT_CONTROLLER'
      })
      if (!this.shouldAbortRecovery()) {
        this.factory.interruptHost(
          this.key,
          new KernelEngineError(
            'NOT_CONTROLLER',
            'Another connection took over this remote kernel instance.'
          )
        )
      }
      return
    }
    if (this.shouldAbortRecovery() || !this.launchParams) {
      this.settleAllWaiters({ status: 'unknown', detail: 'Kernel connection closed.' })
      return
    }
    const hasActiveWork =
      this.activeWaiters.size > 0 || (this.factory.hasActiveSessions?.(this.key) ?? true)
    if (this.key.startsWith('ssh:') && !hasActiveWork) {
      this.factory.notifyHostDisconnected?.(this.key)
      return
    }
    this.startRecovery(this.launchParams)
  }

  private startRecovery(params: PhiSessionCreateParams): void {
    if (this.recovering) {
      this.recoveryRequested = true
      return
    }
    this.recoveryRequested = false
    const slot: { active: boolean; run?: Promise<void> } = { active: true }
    const clear = (): void => {
      if (!slot.active) return
      slot.active = false
      if (slot.run && this.recovering === slot.run) this.recovering = undefined
    }
    slot.run = this.recover(params, clear).finally(clear)
    if (slot.active) this.recovering = slot.run
  }

  private async recover(params: PhiSessionCreateParams, onFinish: () => void): Promise<void> {
    let lastError: unknown
    try {
      for (let attempt = 1; attempt <= this.reconnectMaxAttempts; attempt += 1) {
        if (this.shouldAbortRecovery()) {
          this.settleAllWaiters({ status: 'unknown', detail: 'Kernel recovery aborted.' })
          return
        }
        const result = await this.attemptReconnect(params)
        if (result.ok) {
          this.settleWaitersIfRecoveryAborted()
          return
        }
        lastError = result.error
        if (!result.retryable || attempt >= this.reconnectMaxAttempts) break
        const waited = await this.waitForReconnect(attempt - 1)
        if (waited.error !== undefined) {
          lastError = waited.error
          break
        }
        if (!waited.continue) {
          this.settleAllWaiters({ status: 'unknown', detail: 'Kernel recovery aborted.' })
          return
        }
      }
      if (this.shouldAbortRecovery()) {
        this.settleAllWaiters({ status: 'unknown', detail: 'Kernel recovery aborted.' })
        return
      }
      if (lastError !== undefined) {
        const failure = engineError(lastError)
        this.settleAllWaiters({
          status: 'unknown',
          detail: `Kernel recovery failed: ${failure.message}`
        })
        this.factory.interruptHost(this.key, failure)
      }
    } finally {
      onFinish()
      const retryRequested = this.recoveryRequested
      this.recoveryRequested = false
      if (
        retryRequested &&
        !this.connection &&
        !this.connecting &&
        !this.superseded &&
        !this.shouldAbortRecovery() &&
        this.launchParams
      ) {
        this.startRecovery(this.launchParams)
      }
    }
  }

  private async attemptReconnect(
    params: PhiSessionCreateParams
  ): Promise<{ ok: true } | { ok: false; error?: unknown; retryable: boolean }> {
    try {
      const connection = await this.connect(params)
      if (this.superseded) {
        return {
          ok: false,
          error: new KernelEngineError(
            'NOT_CONTROLLER',
            'Another connection took over this remote kernel instance.'
          ),
          retryable: false
        }
      }
      if (this.isCurrent(connection.client) || this.shouldAbortRecovery()) return { ok: true }
      return {
        ok: false,
        error: new Error('Kernel connection closed during recovery.'),
        retryable: true
      }
    } catch (error) {
      if (this.shouldAbortRecovery()) return { ok: true }
      if (this.superseded) {
        return {
          ok: false,
          error: new KernelEngineError(
            'NOT_CONTROLLER',
            'Another connection took over this remote kernel instance.'
          ),
          retryable: false
        }
      }
      return { ok: false, error, retryable: !isNonRetryableReconnectError(error) }
    }
  }

  private async waitForReconnect(
    retryIndex: number
  ): Promise<{ continue: boolean; error?: unknown }> {
    try {
      await this.sleep(this.reconnectDelayMs(retryIndex), this.lifetime.signal)
    } catch (error) {
      return this.shouldAbortRecovery() ? { continue: false } : { continue: false, error }
    }
    return { continue: !this.shouldAbortRecovery() }
  }

  private resolveMatchingWaiters(
    runId: string,
    completion: RunCompletion,
    scope: WaitForRunOptions
  ): number {
    const set = this.activeWaiters.get(runId)
    if (!set || set.size === 0) return 0
    let matched = 0
    for (const waiter of [...set]) {
      if (scopeMatches(waiter, scope)) {
        matched += 1
        waiter.resolve(completion)
      }
    }
    return matched
  }

  private recordEarlyCompletion(entry: EarlyCompletionEntry): void {
    if (this.earlyCompletionLimit <= 0) return
    if (this.earlyCompletions.has(entry.runId)) return
    while (this.earlyCompletions.size >= this.earlyCompletionLimit) {
      const oldestKey = this.earlyCompletions.keys().next().value
      if (oldestKey === undefined) break
      this.earlyCompletions.delete(oldestKey)
    }
    this.earlyCompletions.set(entry.runId, entry)
  }

  private settleWaitersIfRecoveryAborted(): void {
    if (this.shouldAbortRecovery()) {
      this.settleAllWaiters({ status: 'unknown', detail: 'Kernel recovery aborted.' })
    }
  }

  private settleAllWaiters(completion: RunCompletion): void {
    for (const set of [...this.activeWaiters.values()]) {
      for (const waiter of [...set]) waiter.resolve(completion)
    }
    this.activeWaiters.clear()
    this.earlyCompletions.clear()
  }

  private settleInstanceWaiters(instanceId: string, completion: RunCompletion): void {
    for (const set of [...this.activeWaiters.values()]) {
      for (const waiter of [...set]) {
        if (waiter.kernelInstanceId === undefined || waiter.kernelInstanceId === instanceId) {
          waiter.resolve(completion)
        }
      }
    }
    for (const [runId, entry] of [...this.earlyCompletions.entries()]) {
      if (entry.kernelInstanceId === undefined || entry.kernelInstanceId === instanceId) {
        this.earlyCompletions.delete(runId)
      }
    }
  }

  private onEvent(client: KernelSessionClient, event: KernelEventFrame): void {
    const isActiveClient =
      client === this.connection?.client ||
      client === this.pendingConnection?.client ||
      client === this.candidateClient
    if (!isActiveClient) return
    if (event.type === KERNEL_EVENT_CONTROLLER_SUPERSEDED) {
      this.superseded = true
      this.settleAllWaiters({
        status: 'unknown',
        detail: 'Another connection took over this remote kernel instance.',
        errorCode: 'NOT_CONTROLLER'
      })
      return
    }
    this.lastSeq = Math.max(this.lastSeq, event.seq)
    const payload = record(event.payload)
    if (event.type === 'run.completed' && payload) {
      const runId = stringValue(payload.runId) ?? event.runId
      const status = stringValue(payload.status)
      if (runId && isTerminalRunStatus(status)) {
        const detail = stringValue(payload.detail)
        const completion: RunCompletion = { status, ...(detail ? { detail } : {}) }
        const scope: WaitForRunOptions = {
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
          ...(this.currentActiveKernelInstanceId
            ? { kernelInstanceId: this.currentActiveKernelInstanceId }
            : {})
        }
        const matched = this.resolveMatchingWaiters(runId, completion, scope)
        if (matched === 0) {
          this.recordEarlyCompletion({
            runId,
            ...scope,
            completion
          })
        }
      }
    }
    this.factory.projectEvent(this, event, payload)
  }
}

function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => undefined)
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(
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
