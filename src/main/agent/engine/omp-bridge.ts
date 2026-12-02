import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  PHI_COMPILED_WORKER_SELECTORS,
  PHI_RESOURCES_PATH_ENV,
  resolvePhiResourcesPath,
  stripBunBeBunEnv
} from '../../../shared/compiled-worker-selectors'
import { CodedError } from '../../../shared/errorCodes'
import { writeAppLog } from '../app-logger'
import { getPhiAgentDir } from '../runtime-paths'
import { findExternalWorkerScript, sourceCheckoutPath } from '../../source-checkout-path'
import { findBunExecutable, resolveBunExecutable, workerPathWithBun } from './bun-executable'
import {
  resolveDesktopWorkerLaunch,
  type DesktopWorkerLaunchSpec
} from './kernel-client/packaged-worker-launch'
import { ConfiguredStdioProbeError } from './mcp/configured-stdio-probe-error'
import { resolveWorkerProxyEnv } from './worker-proxy-env'
import { phiEventFromWire } from './events'
import type { PhiAgentEvent } from './types'
import { HostServiceRegistry } from './host-service-registry'
import {
  parseModelGatewayLease,
  type CreateModelGatewayLeaseParams,
  type ModelGatewayLease
} from './model-gateway-types'

import { errorMessage } from '../../../shared/errorCodes'
export interface OwnedModelGatewayLease extends ModelGatewayLease {
  readonly closed: Promise<void>
  close(): Promise<void>
}

type PendingRequest = {
  child: ChildProcessWithoutNullStreams
  keepsWorkerAlive: boolean
  method: string
  params?: unknown
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

type BridgeResponse =
  | {
      id: string
      ok: true
      result?: unknown
    }
  | {
      id: string
      ok: false
      error: string
      stack?: string
      detail?: string
    }

type BridgeEvent = {
  type: 'event'
  event: string
  sessionId?: string
  requestId?: string
  payload?: unknown
}

type BridgeHostRequest = {
  type: 'hostRequest'
  id: string
  method: string
  params?: unknown
  context?: unknown
}

type BridgeHostResponse =
  | {
      type: 'hostResponse'
      id: string
      ok: true
      result?: unknown
    }
  | {
      type: 'hostResponse'
      id: string
      ok: false
      error: string
      stack?: string
    }

export interface HostRequestContext {
  readonly originSessionId?: string
  readonly agentRunId?: string
  readonly toolCallId?: string
}

type HostRequestHandler = (
  params: unknown,
  context: HostRequestContext
) => unknown | Promise<unknown>

const MAX_HOST_CONTEXT_ID_LENGTH = 512

// Short control calls answer from memory or a small file; a worker that cannot
// answer one within this window is hung. Methods that run a whole model turn,
// load resources, or wait on a user (prompt, create, compact, login, mcp.*) have
// no entry here on purpose.
const CONTROL_CALL_TIMEOUT_MS = 15_000
const MODEL_GATEWAY_TIMEOUT_MS = 15_000
// After SIGTERM the worker gets this long to exit before SIGKILL; both waits stay
// inside the app's 2s quit budget.
const STOP_TERM_GRACE_MS = 1000
const STOP_KILL_WAIT_MS = 500

type RequestPolicy = { readonly timeoutMs: number; readonly stopsWorkerOnTimeout: boolean }

const controlPolicy: RequestPolicy = {
  timeoutMs: CONTROL_CALL_TIMEOUT_MS,
  stopsWorkerOnTimeout: false
}
const REQUEST_POLICIES: ReadonlyMap<string, RequestPolicy> = new Map([
  // An abort that cannot be delivered means the worker is stuck: stop it so the
  // session fails visibly instead of spinning forever.
  ['session.abort', { timeoutMs: CONTROL_CALL_TIMEOUT_MS, stopsWorkerOnTimeout: true }],
  // A late lease from a timed-out create would be unowned, so drop the worker with it.
  ['modelGateway.create', { timeoutMs: MODEL_GATEWAY_TIMEOUT_MS, stopsWorkerOnTimeout: true }],
  ['modelGateway.revoke', { timeoutMs: MODEL_GATEWAY_TIMEOUT_MS, stopsWorkerOnTimeout: false }],
  ['agentRun.stop', controlPolicy],
  ['agentRun.steer', controlPolicy],
  ['agentRun.start', controlPolicy],
  ['agentRuns.list', controlPolicy],
  ['shellJobs.list', controlPolicy],
  ['shellJobs.cancel', controlPolicy],
  ['toolApproval.result', controlPolicy],
  ['auth.promptResult', controlPolicy],
  ['modelRuntime.cancelLogin', controlPolicy],
  ['session.contextUsage', controlPolicy],
  ['session.setThinkingLevel', controlPolicy],
  ['session.rename', controlPolicy],
  ['settings.autoCompactionDefaults', controlPolicy],
  ['settings.webSearch.get', controlPolicy]
])

export interface OmpRequestOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export class OmpBridgeTimeoutError extends CodedError {
  constructor(
    readonly method: string,
    readonly timeoutMs: number
  ) {
    super('TIMEOUT_UNKNOWN', `OMP worker request timed out: ${method} (${timeoutMs}ms)`)
    this.name = 'OmpBridgeTimeoutError'
  }
}

export class OmpBridgeAbortError extends CodedError {
  constructor(readonly method: string) {
    super('ABORTED', `OMP worker request aborted: ${method}`)
    this.name = 'OmpBridgeAbortError'
  }
}

function isBridgeResponse(value: unknown): value is BridgeResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    'ok' in value &&
    typeof (value as { id?: unknown }).id === 'string'
  )
}

function isBridgeEvent(value: unknown): value is BridgeEvent {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'event' &&
    typeof (value as { event?: unknown }).event === 'string'
  )
}

function isBridgeHostRequest(value: unknown): value is BridgeHostRequest {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'hostRequest' &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { method?: unknown }).method === 'string'
  )
}

function hostRequestContext(value: unknown): HostRequestContext {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const context = value as Record<string, unknown>
  const originSessionId = boundedContextId(context.originSessionId)
  const agentRunId = boundedContextId(context.agentRunId)
  const toolCallId = boundedContextId(context.toolCallId)
  return {
    ...(originSessionId ? { originSessionId } : {}),
    ...(agentRunId ? { agentRunId } : {}),
    ...(toolCallId ? { toolCallId } : {})
  }
}

function boundedContextId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_HOST_CONTEXT_ID_LENGTH
    ? value
    : undefined
}

function resolveWorkerPath(): string {
  const explicit = process.env.PHI_OMP_WORKER_PATH
  if (explicit) return explicit

  const bundleDir = dirname(fileURLToPath(import.meta.url))
  const sourcePath = sourceCheckoutPath('src/main/agent/engine/in-process/main.ts', bundleDir)
  if (sourcePath) return sourcePath

  const candidates = [
    join(bundleDir, 'agent', 'engine', 'in-process', 'main.ts'),
    join(bundleDir, 'engine', 'in-process', 'main.ts')
  ]
  return pickOmpWorkerScript(candidates)
}

export function pickOmpWorkerScript(
  candidates: readonly string[],
  exists: (path: string) => boolean = existsSync
): string {
  const worker = findExternalWorkerScript(candidates, exists)
  if (!worker) throw new Error('OMP worker script is missing from the application files')
  return worker
}

function hasExited(child: ChildProcessWithoutNullStreams): boolean {
  return typeof child.exitCode === 'number' || typeof child.signalCode === 'string'
}

function waitForExit(child: ChildProcessWithoutNullStreams, ms: number): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit)
      resolve(false)
    }, ms)
    timer.unref?.()
    const onExit = (): void => {
      clearTimeout(timer)
      resolve(true)
    }
    child.once('exit', onExit)
  })
}

function createBridgeError(message: string, stack?: string, detail?: string): Error {
  const error = detail
    ? new ConfiguredStdioProbeError(message, detail.slice(0, 4096))
    : new Error(message)
  if (stack) error.stack = stack
  return error
}

export type WorkerSpawner = (workerPath: string, agentDir: string) => ChildProcessWithoutNullStreams

export interface OmpWorkerSpawnConfig {
  readonly command: string
  readonly args: string[]
  readonly env: NodeJS.ProcessEnv
}

export interface OmpWorkerSpawnOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly resourcesPath?: string
  readonly findBun?: () => string | undefined
  readonly resolveBun?: () => string
}

export function buildOmpWorkerSpawnConfig(
  launch: DesktopWorkerLaunchSpec,
  agentDir: string,
  options: OmpWorkerSpawnOptions = {}
): OmpWorkerSpawnConfig {
  const baseEnv = options.env ?? process.env
  const resourcesPath =
    options.resourcesPath !== undefined
      ? options.resourcesPath || undefined
      : resolvePhiResourcesPath(baseEnv)
  const env: NodeJS.ProcessEnv = {
    ...stripBunBeBunEnv(baseEnv),
    ...resolveWorkerProxyEnv(baseEnv),
    PI_CODING_AGENT_DIR: agentDir,
    OMP_APP_NAME: 'Phi',
    ...(resourcesPath ? { [PHI_RESOURCES_PATH_ENV]: resourcesPath } : {})
  }
  if (launch.mode === 'compiled-kernel') {
    const bunPath = (
      options.findBun ?? (() => findBunExecutable({ env: baseEnv, resourcesPath }))
    )()
    if (bunPath) env.PATH = workerPathWithBun(bunPath, baseEnv.PATH)
    return { command: launch.executable, args: [...launch.args], env }
  }
  const bunPath = (
    options.resolveBun ?? (() => resolveBunExecutable({ env: baseEnv, resourcesPath }))
  )()
  env.PATH = workerPathWithBun(bunPath, baseEnv.PATH)
  return { command: bunPath, args: [launch.scriptPath], env }
}

function resolveOmpWorkerLaunch(): DesktopWorkerLaunchSpec {
  const bundleDir = dirname(fileURLToPath(import.meta.url))
  return resolveDesktopWorkerLaunch({
    selector: PHI_COMPILED_WORKER_SELECTORS.ompWorker,
    sourceRelativePath: 'src/main/agent/engine/in-process/main.ts',
    explicitScriptPath: process.env.PHI_OMP_WORKER_PATH,
    unpackedCandidates: [
      join(bundleDir, 'agent', 'engine', 'in-process', 'main.ts'),
      join(bundleDir, 'engine', 'in-process', 'main.ts')
    ],
    bundleDir,
    label: 'OMP worker'
  })
}

function spawnDefaultOmpWorker(agentDir: string): ChildProcessWithoutNullStreams {
  const config = buildOmpWorkerSpawnConfig(resolveOmpWorkerLaunch(), agentDir)
  return spawn(config.command, config.args, {
    cwd: process.cwd(),
    env: config.env,
    stdio: ['pipe', 'pipe', 'pipe']
  })
}

export class OmpBridge extends EventEmitter {
  private readonly customSpawnWorker?: WorkerSpawner
  private child: ChildProcessWithoutNullStreams | null = null
  // Workers we stopped on purpose, so their exit is not reported as a crash.
  private readonly stoppedChildren = new WeakSet<ChildProcessWithoutNullStreams>()
  private readonly pending = new Map<string, PendingRequest>()
  private readonly activeSessions = new Set<string>()
  private readonly resourceWorkers = new Map<
    object,
    { child: ChildProcessWithoutNullStreams; controller: AbortController }
  >()
  private readonly gatewayLeases = new Map<
    string,
    { child: ChildProcessWithoutNullStreams; invalidate(): void }
  >()
  // Workers being stopped, kept until they really exit so none is orphaned.
  private readonly stopping = new Map<ChildProcessWithoutNullStreams, Promise<void>>()
  private idleTimer: NodeJS.Timeout | null = null
  private stderrTail = ''

  constructor(
    spawnWorker?: WorkerSpawner,
    readonly hostServices = new HostServiceRegistry()
  ) {
    super()
    this.customSpawnWorker = spawnWorker
  }

  /**
   * Whether the running worker still holds this session. Sessions live only in the
   * worker's memory, so a worker that exited (crash, idle stop) has lost all of them.
   */
  hasSession(sessionId: string): boolean {
    return this.activeSessions.has(sessionId)
  }

  /** Hold a session-owned resource service without creating an SDK conversation. */
  retainResourceWorker(): { readonly signal: AbortSignal; release(): void } {
    this.cancelIdleStop()
    const child = this.ensureStarted()
    const token = {}
    const controller = new AbortController()
    this.resourceWorkers.set(token, { child, controller })
    return {
      signal: controller.signal,
      release: () => {
        controller.abort(new Error('Resource worker lease released'))
        this.resourceWorkers.delete(token)
        this.scheduleIdleStop()
      }
    }
  }

  onResourceProgress(scopeId: string, listener: (value: unknown) => void): () => void {
    const event = `resource:${scopeId}:progress`
    this.on(event, listener)
    return () => this.off(event, listener)
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    options: OmpRequestOptions = {}
  ): Promise<T> {
    if (options.signal?.aborted) return Promise.reject(new OmpBridgeAbortError(method))
    this.cancelIdleStop()
    let child: ChildProcessWithoutNullStreams
    try {
      child = this.ensureStarted()
    } catch (error) {
      // e.g. bun is not installed: surface it as a failed request, not a throw.
      return Promise.reject(error)
    }
    const id = randomUUID()
    const policy = REQUEST_POLICIES.get(method)
    const timeoutMs = options.timeoutMs ?? policy?.timeoutMs

    const promise = new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const onAbort = (): void => {
        this.failPending(id, new OmpBridgeAbortError(method))
      }
      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        options.signal?.removeEventListener('abort', onAbort)
      }
      this.pending.set(id, {
        child,
        keepsWorkerAlive: true,
        method,
        params,
        resolve: (value) => {
          cleanup()
          resolve(value as T)
        },
        reject: (error) => {
          cleanup()
          reject(error)
        }
      })
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (!this.failPending(id, new OmpBridgeTimeoutError(method, timeoutMs))) return
          this.onRequestTimeout(child, method, policy)
        }, timeoutMs)
        timer.unref?.()
      }
    })

    try {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`, (error) => {
        if (error) this.retireChild(child, error)
      })
    } catch (error) {
      this.failPending(id, error instanceof Error ? error : new Error('OMP worker input failed'))
    }
    return promise
  }

  /** Drop a still-pending request; a response arriving later finds no entry and is ignored. */
  private failPending(id: string, error: Error): boolean {
    const pending = this.pending.get(id)
    if (!pending) return false
    this.pending.delete(id)
    pending.reject(error)
    this.scheduleIdleStop()
    return true
  }

  private onRequestTimeout(
    child: ChildProcessWithoutNullStreams,
    method: string,
    policy: RequestPolicy | undefined
  ): void {
    writeAppLog({
      level: 'error',
      event: 'omp_worker_request_timeout',
      metadata: { method, stopsWorker: policy?.stopsWorkerOnTimeout === true }
    })
    if (policy?.stopsWorkerOnTimeout && this.child === child)
      void this.stop().catch(() => undefined)
  }

  /** The bearer stays inside the main process and its owning remote generation. */
  async createModelGatewayLease(
    params: CreateModelGatewayLeaseParams,
    signal?: AbortSignal
  ): Promise<OwnedModelGatewayLease> {
    signal?.throwIfAborted()
    const request = Object.freeze({
      sessionId: params.sessionId,
      generation: params.generation,
      models: Object.freeze(
        params.models.map(({ provider, id }) => Object.freeze({ provider, id }))
      )
    })
    const acquiring = this.request<unknown>('modelGateway.create', request)
    const child = this.child
    let abort: (() => void) | undefined
    let owned: OwnedModelGatewayLease | undefined
    const acquisition = acquiring.then((raw): OwnedModelGatewayLease => {
      if (!child || this.child !== child || child.killed) {
        throw new Error('Model gateway worker changed during preparation')
      }
      let lease: ModelGatewayLease
      try {
        lease = parseModelGatewayLease(raw, request)
      } catch (error) {
        // A malformed successful result must not leave its worker-owned listener alive.
        const leaseId =
          typeof raw === 'object' &&
          raw !== null &&
          'leaseId' in raw &&
          typeof raw.leaseId === 'string'
            ? raw.leaseId
            : undefined
        if (leaseId) void this.request('modelGateway.revoke', { leaseId }).catch(() => undefined)
        throw error
      }
      let finish!: () => void
      const closed = new Promise<void>((resolve) => {
        finish = resolve
      })
      let closing: Promise<void> | undefined
      const invalidate = (): void => {
        if (this.gatewayLeases.get(lease.leaseId)?.invalidate !== invalidate) return
        this.gatewayLeases.delete(lease.leaseId)
        signal?.removeEventListener('abort', onAbort)
        finish()
        this.scheduleIdleStop()
      }
      const onAbort = (): void => {
        void result.close().catch(() => undefined)
      }
      const result: OwnedModelGatewayLease = {
        ...lease,
        closed,
        close: () => {
          if (!closing) {
            // Detach before awaiting the worker: tunnel and RPC owners react at once.
            invalidate()
            closing =
              this.child === child && !child.killed
                ? this.request<void>('modelGateway.revoke', { leaseId: lease.leaseId })
                : Promise.resolve()
          }
          return closing
        }
      }
      this.gatewayLeases.set(lease.leaseId, { child, invalidate })
      this.cancelIdleStop()
      signal?.addEventListener('abort', onAbort, { once: true })
      owned = result
      if (signal?.aborted) onAbort()
      return result
    })
    // Cancellation settles now; a late successful worker result is still owned
    // by this acquisition and is immediately revoked in the continuation above.
    try {
      return await (signal
        ? Promise.race([
            acquisition,
            new Promise<never>((_, reject) => {
              abort = () => {
                // Keep the result continuation for late revocation, but a
                // cancelled acquisition alone must not retain an idle worker.
                for (const pending of this.pending.values()) {
                  if (pending.method === 'modelGateway.create' && pending.params === request)
                    pending.keepsWorkerAlive = false
                }
                this.scheduleIdleStop()
                reject(signal.reason)
              }
              signal.addEventListener('abort', abort, { once: true })
              if (signal.aborted) abort()
            })
          ])
        : acquisition)
    } finally {
      if (abort) signal?.removeEventListener('abort', abort)
      if (signal?.aborted) void owned?.close().catch(() => undefined)
    }
  }

  registerHostHandler(method: string, handler: HostRequestHandler): () => void {
    return this.hostServices.register(method, handler)
  }

  onSessionEvent(sessionId: string, listener: (event: PhiAgentEvent) => void): () => void {
    const eventName = `session:${sessionId}:event`
    this.on(eventName, listener)
    return () => this.off(eventName, listener)
  }

  onSessionState(sessionId: string, listener: (state: unknown) => void): () => void {
    const eventName = `session:${sessionId}:state`
    this.on(eventName, listener)
    return () => this.off(eventName, listener)
  }

  onSessionToolApproval(sessionId: string, listener: (request: unknown) => void): () => void {
    const eventName = `session:${sessionId}:toolApproval`
    this.on(eventName, listener)
    return () => this.off(eventName, listener)
  }

  onAuthPrompt(
    listener: (request: {
      requestId: string
      attemptId: string
      providerId: string
      prompt: unknown
    }) => void
  ): () => void {
    this.on('auth:prompt', listener)
    return () => this.off('auth:prompt', listener)
  }

  onAuthNotify(
    listener: (request: { attemptId: string; providerId: string; event: unknown }) => void
  ): () => void {
    this.on('auth:notify', listener)
    return () => this.off('auth:notify', listener)
  }

  async sendToolApprovalResult(requestId: string, result: unknown): Promise<void> {
    await this.request('toolApproval.result', {
      requestId,
      result: result ?? null
    })
  }

  async sendAuthPromptResult(requestId: string, value: string): Promise<void> {
    await this.request('auth.promptResult', {
      requestId,
      value
    })
  }

  async sendAuthPromptError(requestId: string, error: unknown): Promise<void> {
    await this.request('auth.promptResult', {
      requestId,
      error: errorMessage(error)
    })
  }

  async stop(): Promise<void> {
    const child = this.child
    this.cancelIdleStop()
    if (!child) {
      // A stop already in flight still has to finish before callers may proceed.
      await Promise.all(this.stopping.values())
      return
    }
    this.child = null
    this.stderrTail = ''

    this.stoppedChildren.add(child)
    this.activeSessions.clear()
    this.invalidateResources(child)
    this.invalidateGateways(child)
    this.rejectAll(new Error('OMP worker stopped'), child)
    const stopped = this.terminate(child).finally(() => this.stopping.delete(child))
    this.stopping.set(child, stopped)
    await stopped
  }

  /** SIGTERM, then SIGKILL after the grace period, waiting for the real exit each time. */
  private async terminate(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (hasExited(child)) return
    child.kill()
    if (await waitForExit(child, STOP_TERM_GRACE_MS)) return
    child.kill('SIGKILL')
    if (!(await waitForExit(child, STOP_KILL_WAIT_MS))) {
      writeAppLog({ level: 'error', event: 'omp_worker_kill_unconfirmed' })
    }
  }

  /** The worker's pipe broke: treat it like a death of that generation. */
  private retireChild(child: ChildProcessWithoutNullStreams, error: Error): void {
    this.invalidateResources(child)
    this.invalidateGateways(child)
    if (this.child === child) {
      this.child = null
      this.stderrTail = ''
      this.activeSessions.clear()
      this.cancelIdleStop()
    }
    this.stoppedChildren.add(child)
    this.rejectAll(error, child)
    if (!this.stopping.has(child)) {
      const stopped = this.terminate(child).finally(() => this.stopping.delete(child))
      this.stopping.set(child, stopped)
    }
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed) {
      return this.child
    }

    const previous = this.child
    if (previous) {
      this.invalidateResources(previous)
      this.invalidateGateways(previous)
      this.activeSessions.clear()
      this.cancelIdleStop()
    }
    const agentDir = getPhiAgentDir()
    this.stderrTail = ''
    const child = this.customSpawnWorker
      ? this.customSpawnWorker(resolveWorkerPath(), agentDir)
      : spawnDefaultOmpWorker(agentDir)
    this.child = child

    const stdout = createInterface({ input: child.stdout })
    stdout.on('line', (line) => {
      if (this.child === child) this.handleLine(line)
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (this.child === child) this.stderrTail = `${this.stderrTail}${chunk}`.slice(-8000)
    })

    // A write after the worker died raises EPIPE here; unhandled it would crash the main process.
    child.stdin.on('error', (error) => this.retireChild(child, error))

    child.on('error', (error) => {
      stdout.close()
      this.invalidateResources(child)
      this.invalidateGateways(child)
      if (this.child === child) {
        this.child = null
        this.stderrTail = ''
        this.activeSessions.clear()
        this.cancelIdleStop()
      }
      this.rejectAll(error, child)
    })

    child.on('exit', (code, signal) => {
      this.invalidateResources(child)
      // A worker we replaced can exit after its successor started (stop() then a new
      // request). It must not wipe the successor's sessions or fail its requests.
      const superseded = this.child !== null && this.child !== child
      const reason = `${signal ?? code ?? 'unknown'}`
      const stderrTail = superseded ? '' : this.stderrTail
      if (!this.stoppedChildren.has(child)) {
        writeAppLog({
          level: 'error',
          event: 'omp_worker_exited',
          metadata: {
            reason,
            lostSessions: superseded ? 0 : this.activeSessions.size,
            stderrTail: stderrTail.slice(-2000)
          }
        })
      }
      this.invalidateGateways(child)
      if (superseded) {
        this.rejectAll(new Error('OMP worker replaced'), child)
        return
      }
      if (this.child === child) {
        this.child = null
      }
      this.stderrTail = ''
      this.activeSessions.clear()
      this.cancelIdleStop()
      this.rejectAll(
        createBridgeError(`OMP worker exited (${reason})${stderrTail ? `: ${stderrTail}` : ''}`),
        child
      )
    })

    return child
  }

  private handleLine(line: string): void {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      this.stderrTail = `${this.stderrTail}${line}\n`.slice(-8000)
      return
    }

    if (isBridgeHostRequest(message)) {
      void this.handleHostRequest(message)
      return
    }

    if (isBridgeResponse(message)) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)

      if (message.ok) {
        this.recordSuccessfulRequest(pending, message.result)
        pending.resolve(message.result)
      } else {
        pending.reject(
          createBridgeError(
            message.error,
            message.stack,
            typeof message.detail === 'string' ? message.detail : undefined
          )
        )
      }
      this.scheduleIdleStop()
      return
    }

    if (!isBridgeEvent(message)) return

    if (message.event === 'sessionEvent' && message.sessionId) {
      const event = phiEventFromWire(message.payload)
      if (event) this.emit(`session:${message.sessionId}:event`, event)
    } else if (message.event === 'desktopMcpProgress' && message.sessionId) {
      this.emit(`resource:${message.sessionId}:progress`, message.payload)
    } else if (message.event === 'sessionState' && message.sessionId) {
      this.emit(`session:${message.sessionId}:state`, message.payload)
    } else if (message.event === 'toolApproval' && message.sessionId) {
      this.emit(`session:${message.sessionId}:toolApproval`, message.payload)
    } else if (
      message.event === 'authPrompt' &&
      message.requestId &&
      typeof message.payload === 'object' &&
      message.payload !== null
    ) {
      const payload = message.payload as {
        attemptId?: unknown
        providerId?: unknown
        prompt?: unknown
      }
      if (typeof payload.attemptId !== 'string') return
      this.emit('auth:prompt', {
        requestId: message.requestId,
        attemptId: payload.attemptId,
        providerId: typeof payload.providerId === 'string' ? payload.providerId : '',
        prompt: payload.prompt
      })
    } else if (
      message.event === 'authNotify' &&
      typeof message.payload === 'object' &&
      message.payload !== null
    ) {
      const payload = message.payload as {
        attemptId?: unknown
        providerId?: unknown
        event?: unknown
      }
      if (typeof payload.attemptId !== 'string') return
      this.emit('auth:notify', {
        attemptId: payload.attemptId,
        providerId: typeof payload.providerId === 'string' ? payload.providerId : '',
        event: payload.event
      })
    }
  }

  private async handleHostRequest(request: BridgeHostRequest): Promise<void> {
    const child = this.child
    if (!child || child.killed) return
    const respond = (payload: BridgeHostResponse): void => {
      if (this.child !== child || child.killed || child.stdin.destroyed) return
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    }
    try {
      const result = await this.hostServices.invoke(
        request.method,
        request.params,
        hostRequestContext(request.context)
      )
      respond({ type: 'hostResponse', id: request.id, ok: true, result })
    } catch (error) {
      respond({
        type: 'hostResponse',
        id: request.id,
        ok: false,
        error: errorMessage(error),
        stack: error instanceof Error ? error.stack : undefined
      })
    }
  }

  private invalidateGateways(child: ChildProcessWithoutNullStreams): void {
    for (const lease of this.gatewayLeases.values()) {
      if (lease.child === child) lease.invalidate()
    }
  }

  private rejectAll(error: Error, child: ChildProcessWithoutNullStreams): void {
    for (const [id, pending] of this.pending) {
      if (pending.child !== child) continue
      this.pending.delete(id)
      pending.reject(error)
    }
  }

  private recordSuccessfulRequest(pending: PendingRequest, result: unknown): void {
    if (pending.method === 'session.create' && typeof result === 'object' && result !== null) {
      const sessionId = (result as { sessionId?: unknown }).sessionId
      if (typeof sessionId === 'string') {
        this.activeSessions.add(sessionId)
      }
      return
    }

    if (
      pending.method === 'session.dispose' &&
      typeof pending.params === 'object' &&
      pending.params
    ) {
      const sessionId = (pending.params as { sessionId?: unknown }).sessionId
      if (typeof sessionId === 'string') {
        this.activeSessions.delete(sessionId)
      }
    }
  }

  private hasKeepingPendingRequest(): boolean {
    for (const request of this.pending.values()) {
      if (request.keepsWorkerAlive) return true
    }
    return false
  }

  private scheduleIdleStop(): void {
    if (
      this.hasKeepingPendingRequest() ||
      this.activeSessions.size > 0 ||
      this.resourceWorkers.size > 0 ||
      this.gatewayLeases.size > 0 ||
      !this.child
    )
      return
    this.cancelIdleStop()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      void this.stop()
    }, 2000)
    this.idleTimer.unref?.()
  }

  private invalidateResources(child: ChildProcessWithoutNullStreams): void {
    for (const [token, resource] of this.resourceWorkers) {
      if (resource.child !== child) continue
      this.resourceWorkers.delete(token)
      resource.controller.abort(new Error('Resource worker generation ended'))
    }
  }

  private cancelIdleStop(): void {
    if (!this.idleTimer) return
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }
}

let bridge: OmpBridge | null = null

export function getOmpBridge(): OmpBridge {
  bridge ??= new OmpBridge()
  return bridge
}
