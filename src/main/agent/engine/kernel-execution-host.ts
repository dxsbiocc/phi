import {
  KERNEL_EVENT_CONTROLLER_SUPERSEDED,
  type KernelEventFrame
} from '../../../shared/kernel-protocol'
import { reportConnection } from '../connection-events'
import type { PhiHostRequestHandler, PhiSessionCreateParams } from './types'
import { subscribeReportingReplayGap } from './kernel-client'
import type { KernelSessionFactory } from './kernel-session-factory'
import {
  KernelEngineError,
  engineError,
  pendingRun,
  record,
  stringValue,
  type KernelSessionClient,
  type KernelSessionConnection,
  type KernelSessionLauncher,
  type PendingRun,
  type RunCompletion
} from './kernel-session-support'

export interface KernelExecutionHostOptions {
  readonly reconnectMaxAttempts?: number
  readonly reconnectBackoffMs?: readonly number[]
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

const DEFAULT_RECONNECT_MAX_ATTEMPTS = 3
const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [500, 1_500]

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

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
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

export class KernelExecutionHost {
  private connection?: KernelSessionConnection
  private connecting?: Promise<KernelSessionConnection>
  private recovering?: Promise<void>
  private cleanup: Array<() => void> = []
  private stopped = false
  private superseded = false
  private lastSeq = 0
  private kernelInstanceId?: string
  private launchParams?: PhiSessionCreateParams
  // The connection, its model gateway and its tunnels serve every session on this host, so they
  // live until the host closes. A session's own signal only stops that session waiting.
  private readonly lifetime = new AbortController()
  private readonly runs = new Map<string, PendingRun>()
  private readonly lateHostHandlers = new Map<string, () => void>()
  private readonly reconnectMaxAttempts: number
  private readonly reconnectBackoffMs: readonly number[]
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>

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
  }

  async client(params: PhiSessionCreateParams, signal: AbortSignal): Promise<KernelSessionClient> {
    signal.throwIfAborted()
    if (this.connection) return this.connection.client
    return (await untilAborted(this.connect(params), signal)).client
  }

  currentConnection(): KernelSessionConnection | undefined {
    return this.connection
  }

  rebindHostHandler(method: string, handler: PhiHostRequestHandler | undefined): void {
    this.lateHostHandlers.get(method)?.()
    this.lateHostHandlers.delete(method)
    if (!handler || !this.connection) return
    this.lateHostHandlers.set(
      method,
      this.factory.bindHostHandler(this.connection.client, method, handler, this.key)
    )
  }

  waitForRun(runId: string): Promise<RunCompletion> {
    let run = this.runs.get(runId)
    if (!run) {
      run = pendingRun()
      this.runs.set(runId, run)
    }
    return run.promise.finally(() => this.runs.delete(runId))
  }

  settleRunFromSnapshot(value: unknown): void {
    const lastRun = record(record(value)?.lastRun)
    const runId = stringValue(lastRun?.runId)
    const status = stringValue(lastRun?.status) as RunCompletion['status'] | undefined
    if (!runId || !status || !['completed', 'failed', 'cancelled', 'unknown'].includes(status)) {
      return
    }
    this.runs.get(runId)?.resolve({ status })
  }

  isCurrent(client: KernelSessionClient): boolean {
    return this.connection?.client === client
  }

  async close(): Promise<void> {
    this.stopped = true
    this.lifetime.abort(new Error('Kernel execution host closed'))
    const connection = this.connection
    if (connection)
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
      this.cleanup.push(
        this.factory.configureClient(client, this.key),
        client.onEvent((event) => this.onEvent(event)),
        client.onClose(() => this.onClose(client))
      )
    }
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
        if (this.stopped || this.lifetime.signal.aborted) {
          await connection.close().catch(() => undefined)
          throw this.lifetime.signal.reason ?? new Error('Kernel execution host closed')
        }
        configureClient(connection.client)
        this.factory.assertConnectionIdentity(params, connection)
        this.connection = connection
        reportConnection({ layer: 'kernel', change: 'opened', target: this.key })
        const sameInstance = this.kernelInstanceId === connection.greeting.kernelInstanceId
        const replayFrom = sameInstance ? this.lastSeq : 0
        if (replayFrom === 0) this.lastSeq = 0
        this.kernelInstanceId = connection.greeting.kernelInstanceId
        // reopenHostSessions below rebuilds every session from a snapshot, which covers a gap.
        const replayGap = await subscribeReportingReplayGap(connection.client, replayFrom)
        await this.factory.reopenHostSessions(this, connection.client, {
          sameInstance,
          replayGap
        })
        return connection
      })
      .catch((error) => {
        this.clearConnection()
        throw engineError(error)
      })
      .finally(() => {
        this.connecting = undefined
      })
    return this.connecting
  }

  private clearConnection(): void {
    for (const remove of this.lateHostHandlers.values()) remove()
    this.lateHostHandlers.clear()
    for (const dispose of this.cleanup.splice(0)) dispose()
    this.connection = undefined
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
    if (!this.isCurrent(client)) return
    const wasSuperseded = this.superseded
    this.superseded = false
    reportConnection({
      layer: 'kernel',
      change: 'closed',
      target: this.key,
      reason: wasSuperseded ? 'superseded' : 'lost'
    })
    this.clearConnection()
    if (wasSuperseded) {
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
    if (this.shouldAbortRecovery() || !this.launchParams) return
    this.startRecovery(this.launchParams)
  }

  private startRecovery(params: PhiSessionCreateParams): void {
    if (this.recovering) return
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
        if (this.shouldAbortRecovery()) return
        const result = await this.attemptReconnect(params)
        if (result.ok) return
        lastError = result.error
        if (!result.retryable || attempt >= this.reconnectMaxAttempts) break
        const waited = await this.waitForReconnect(attempt - 1)
        if (waited.error !== undefined) {
          lastError = waited.error
          break
        }
        if (!waited.continue) return
      }
      if (!this.shouldAbortRecovery() && lastError !== undefined) {
        this.factory.interruptHost(this.key, engineError(lastError))
      }
    } finally {
      onFinish()
    }
  }

  private async attemptReconnect(
    params: PhiSessionCreateParams
  ): Promise<{ ok: true } | { ok: false; error?: unknown; retryable: boolean }> {
    try {
      const connection = await this.connect(params)
      if (this.isCurrent(connection.client) || this.shouldAbortRecovery()) return { ok: true }
      return {
        ok: false,
        error: new Error('Kernel connection closed during recovery.'),
        retryable: true
      }
    } catch (error) {
      if (this.shouldAbortRecovery()) return { ok: true }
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

  private onEvent(event: KernelEventFrame): void {
    if (event.type === KERNEL_EVENT_CONTROLLER_SUPERSEDED) {
      this.superseded = true
      return
    }
    this.lastSeq = Math.max(this.lastSeq, event.seq)
    const payload = record(event.payload)
    if (event.type === 'run.completed' && payload) {
      const runId = stringValue(payload.runId) ?? event.runId
      const status = stringValue(payload.status) as RunCompletion['status'] | undefined
      if (runId && status && ['completed', 'failed', 'cancelled', 'unknown'].includes(status)) {
        let run = this.runs.get(runId)
        if (!run) {
          run = pendingRun()
          this.runs.set(runId, run)
        }
        const detail = stringValue(payload.detail)
        run.resolve({ status, ...(detail ? { detail } : {}) })
      }
    }
    this.factory.projectEvent(this, event, payload)
  }
}

function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop!: () => void
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason)
      signal.addEventListener('abort', stop, { once: true })
    })
  ]).finally(() => signal.removeEventListener('abort', stop))
}
