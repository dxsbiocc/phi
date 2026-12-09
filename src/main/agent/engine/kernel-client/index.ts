import {
  KERNEL_EVENT_INTERACTION_CANCELLED,
  KERNEL_HOST_CAPABILITY_REGISTRY,
  PHI_KERNEL_PROTOCOL_VERSION,
  encodeFrame,
  interactionCancelledPayloadSchema,
  isKernelHostCapabilityName,
  parseFrame,
  type HostRequestFrame,
  type HostProgressFrame,
  type JsonValue,
  type KernelHostCapabilityName,
  type KernelHostCapabilityParams,
  type KernelHostCapabilityResult,
  type KernelEventFrame,
  type KernelHelloResult,
  type KernelRequestFrame,
  type KernelV1Method,
  type ProtocolError,
  type ProtocolErrorCode
} from '../../../../shared/kernel-protocol'

export interface KernelClientTransport {
  send(line: string): void
  onLine(callback: (line: string) => void): void
  onClose(callback: () => void): void
  close?(): void | Promise<void>
}

export type KernelRequestContext = Pick<
  KernelRequestFrame,
  'sessionId' | 'runId' | 'conversationId' | 'taskId'
>

export interface KernelRequestOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export const KERNEL_RPC_TIMEOUT_REASON = 'kernel_rpc_timeout'
export const KERNEL_RPC_ABORTED_REASON = 'kernel_rpc_aborted'

export type KernelHostRequestContext = Pick<
  HostRequestFrame,
  'sessionId' | 'runId' | 'agentRunId'
> & {
  readonly frameId?: string
  readonly signal: AbortSignal
  readonly progress?: (progress: JsonValue) => void
}

export type KernelHostHandler<Name extends KernelHostCapabilityName = KernelHostCapabilityName> = (
  params: KernelHostCapabilityParams<Name>,
  context: KernelHostRequestContext
) => KernelHostCapabilityResult<Name> | Promise<KernelHostCapabilityResult<Name>>

type UntypedKernelHostHandler = (
  params: JsonValue,
  context: KernelHostRequestContext
) => JsonValue | undefined | Promise<JsonValue | undefined>

export class KernelClientError extends Error {
  readonly code: ProtocolErrorCode
  readonly detail?: JsonValue

  constructor(error: ProtocolError) {
    super(error.message)
    this.name = 'KernelClientError'
    this.code = error.code
    this.detail = error.detail
  }
}

/**
 * True when the kernel no longer holds the requested events. It still enables live events in that
 * case, so the caller only has to rebuild its state from a snapshot.
 */
export async function subscribeReportingReplayGap(
  client: { subscribe(afterSeq?: number, options?: KernelRequestOptions): Promise<unknown> },
  afterSeq: number,
  options?: KernelRequestOptions
): Promise<boolean> {
  try {
    await (options !== undefined ? client.subscribe(afterSeq, options) : client.subscribe(afterSeq))
    return false
  } catch (error) {
    if (error instanceof KernelClientError && error.code === 'REPLAY_GAP') return true
    throw error
  }
}

type PendingRequest = {
  resolve(value: JsonValue): void
  reject(error: Error): void
}

function internalError(message: string): KernelClientError {
  return new KernelClientError({ code: 'INTERNAL', message })
}

function rpcTimeoutError(method: KernelV1Method, timeoutMs: number): KernelClientError {
  return new KernelClientError({
    code: 'INTERNAL',
    message: `Kernel RPC '${method}' timed out after ${timeoutMs}ms.`,
    detail: { reason: KERNEL_RPC_TIMEOUT_REASON, method, timeoutMs }
  })
}

function rpcAbortError(method: KernelV1Method, signal: AbortSignal): KernelClientError {
  const reason = signal.reason
  const message =
    reason instanceof Error && reason.message
      ? reason.message
      : typeof reason === 'string' && reason.length > 0
        ? reason
        : `Kernel RPC '${method}' was aborted.`
  return new KernelClientError({
    code: 'CANCELLED',
    message,
    detail: { reason: KERNEL_RPC_ABORTED_REASON, method }
  })
}

function validateTimeoutMs(
  method: KernelV1Method,
  timeoutMs: number | undefined
):
  | { readonly ok: true; readonly timeoutMs: number | undefined }
  | { readonly ok: false; readonly error: KernelClientError } {
  if (timeoutMs === undefined) return { ok: true, timeoutMs: undefined }
  if (timeoutMs === 0) return { ok: false, error: rpcTimeoutError(method, 0) }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    return {
      ok: false,
      error: new KernelClientError({
        code: 'INVALID_PARAMS',
        message: `Invalid Kernel RPC timeoutMs for '${method}': ${String(timeoutMs)}`,
        detail: { reason: 'invalid_rpc_timeout', method }
      })
    }
  }
  return { ok: true, timeoutMs }
}

function protocolError(error: unknown): ProtocolError {
  if (error instanceof KernelClientError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.detail === undefined ? {} : { detail: error.detail })
    }
  }
  return {
    code: 'INTERNAL',
    message: error instanceof Error ? error.message : String(error)
  }
}

export class KernelProtocolClient {
  private readonly pending = new Map<string, PendingRequest>()
  private readonly eventListeners = new Set<(event: KernelEventFrame) => void>()
  private readonly closeListeners = new Set<() => void>()
  private readonly hostHandlers = new Map<KernelHostCapabilityName, UntypedKernelHostHandler>()
  private readonly hostRequestControllers = new Map<string, AbortController>()
  private requestCounter = 0
  private generation = 0
  private closed = false
  private transportClosePromise?: Promise<void>

  constructor(private readonly transport: KernelClientTransport) {
    transport.onLine((line) => this.handleLine(line))
    transport.onClose(() => this.handleClose())
  }

  get controllerGeneration(): number {
    return this.generation
  }

  get pendingRequestCount(): number {
    return this.pending.size
  }

  async hello(
    options: {
      client?: { name: string; version: string }
      hostCapabilities?: string[]
      hostInstanceId?: string
      takeover?: boolean
      timeoutMs?: number
      signal?: AbortSignal
    } = {}
  ): Promise<KernelHelloResult> {
    const requestOptions: KernelRequestOptions | undefined =
      options.timeoutMs !== undefined || options.signal !== undefined
        ? {
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            ...(options.signal === undefined ? {} : { signal: options.signal })
          }
        : undefined
    const result = await this.sendRequest(
      'kernel.hello',
      {
        protocol: PHI_KERNEL_PROTOCOL_VERSION,
        client: options.client ?? { name: 'phi-kernel-client', version: '1.0.0' },
        ...(options.hostCapabilities ? { hostCapabilities: options.hostCapabilities } : {}),
        ...(options.hostInstanceId ? { hostInstanceId: options.hostInstanceId } : {}),
        ...(options.takeover === undefined ? {} : { takeover: options.takeover })
      },
      {},
      0,
      requestOptions
    )
    const greeting = result as KernelHelloResult
    this.generation = greeting.controllerGeneration
    return greeting
  }

  request(
    method: Exclude<KernelV1Method, 'kernel.hello'>,
    params: JsonValue,
    context: KernelRequestContext = {},
    options?: KernelRequestOptions
  ): Promise<JsonValue> {
    if (this.generation === 0) {
      return Promise.reject(internalError('Kernel hello must complete before business requests.'))
    }
    return this.sendRequest(method, params, context, this.generation, options)
  }

  subscribe(afterSeq = 0, options?: KernelRequestOptions): Promise<JsonValue> {
    return this.request('events.subscribe', { afterSeq }, {}, options)
  }

  onEvent(listener: (event: KernelEventFrame) => void): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  onClose(listener: () => void): () => void {
    if (this.closed) queueMicrotask(listener)
    else this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  registerHostCapability<Name extends KernelHostCapabilityName>(
    capability: Name,
    handler: KernelHostHandler<Name>
  ): () => void {
    if (!isKernelHostCapabilityName(capability)) {
      throw new TypeError(`Unknown kernel host capability: ${capability}`)
    }
    const registered = handler as unknown as UntypedKernelHostHandler
    this.hostHandlers.set(capability, registered)
    return () => {
      if (this.hostHandlers.get(capability) === registered) this.hostHandlers.delete(capability)
    }
  }

  /** Compatibility alias for callers that have not migrated to the typed registration API yet. */
  registerHostHandler(capability: string, handler: UntypedKernelHostHandler): () => void {
    if (!isKernelHostCapabilityName(capability)) {
      throw new TypeError(`Unknown kernel host capability: ${capability}`)
    }
    return this.registerHostCapability(
      capability,
      handler as unknown as KernelHostHandler<typeof capability>
    )
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true
      this.abortHostRequests('Kernel client closed.')
      this.rejectPending(internalError('Kernel client closed.'))
      this.notifyCloseListeners()
    }
    await this.closeTransport()
  }

  private closeTransport(): Promise<void> {
    if (!this.transportClosePromise) {
      try {
        this.transportClosePromise = Promise.resolve(this.transport.close?.())
      } catch (error) {
        this.transportClosePromise = Promise.reject(error)
      }
    }
    return this.transportClosePromise
  }

  private sendRequest(
    method: KernelV1Method,
    params: JsonValue,
    context: KernelRequestContext,
    generation: number,
    options?: KernelRequestOptions
  ): Promise<JsonValue> {
    if (this.closed) return Promise.reject(internalError('Kernel client is closed.'))
    const signal = options?.signal
    if (signal?.aborted) {
      return Promise.reject(rpcAbortError(method, signal))
    }
    const validatedTimeout = validateTimeoutMs(method, options?.timeoutMs)
    if (!validatedTimeout.ok) {
      return Promise.reject(validatedTimeout.error)
    }
    const timeoutMs = validatedTimeout.timeoutMs
    const id = `client-${++this.requestCounter}`
    const frame: KernelRequestFrame = {
      kind: 'request',
      id,
      method,
      params,
      generation,
      ...context
    }
    return new Promise<JsonValue>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => {
        fail(rpcAbortError(method, signal!))
      }
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        signal?.removeEventListener('abort', onAbort)
      }
      const succeed = (value: JsonValue): void => {
        if (settled) return
        settled = true
        this.pending.delete(id)
        cleanup()
        resolve(value)
      }
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        this.pending.delete(id)
        cleanup()
        reject(error)
      }
      this.pending.set(id, { resolve: succeed, reject: fail })
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          fail(rpcTimeoutError(method, timeoutMs))
        }, timeoutMs)
        timer.unref?.()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        this.transport.send(encodeFrame(frame))
      } catch (error) {
        fail(error instanceof Error ? error : internalError(String(error)))
      }
    })
  }

  private handleLine(line: string): void {
    const frame = parseFrame(line)
    if (!('kind' in frame)) {
      this.rejectPending(new KernelClientError(frame))
      return
    }
    if (frame.kind === 'response') {
      const pending = this.pending.get(frame.id)
      if (!pending) return
      this.pending.delete(frame.id)
      if (frame.ok) pending.resolve(frame.result)
      else pending.reject(new KernelClientError(frame.error))
      return
    }
    if (frame.kind === 'event') {
      if (frame.type === KERNEL_EVENT_INTERACTION_CANCELLED) {
        const cancelled = interactionCancelledPayloadSchema.safeParse(frame.payload)
        if (cancelled.success && cancelled.data.kind === 'host') {
          this.hostRequestControllers
            .get(cancelled.data.id)
            ?.abort(new Error(cancelled.data.reason))
        }
      }
      for (const listener of this.eventListeners) listener(frame)
      return
    }
    if (frame.kind === 'host.request') {
      void this.handleHostRequest(frame)
    }
  }

  private async handleHostRequest(frame: HostRequestFrame): Promise<void> {
    if (this.closed) return
    if (!isKernelHostCapabilityName(frame.capability)) {
      this.sendHostError(
        frame.id,
        'CAPABILITY_UNAVAILABLE',
        `Host capability is not registered: ${frame.capability}`
      )
      return
    }
    const handler = this.hostHandlers.get(frame.capability)
    if (!handler) {
      this.sendHostError(
        frame.id,
        'CAPABILITY_UNAVAILABLE',
        `Host capability is not registered: ${frame.capability}`
      )
      return
    }
    const parsedParams = KERNEL_HOST_CAPABILITY_REGISTRY[frame.capability].params.safeParse(
      frame.params
    )
    if (!parsedParams.success) {
      const issue = parsedParams.error.issues[0]
      this.sendHostError(frame.id, 'INVALID_PARAMS', 'Invalid host capability parameters.', {
        path: issue?.path.length ? issue.path.map(String).join('.') : '$'
      })
      return
    }
    if (this.hostRequestControllers.has(frame.id)) {
      this.sendHostError(frame.id, 'DUPLICATE_REQUEST', 'Duplicate host request identifier.')
      return
    }
    const controller = new AbortController()
    this.hostRequestControllers.set(frame.id, controller)
    try {
      const result = await handler(parsedParams.data as JsonValue, {
        frameId: frame.id,
        ...(frame.sessionId ? { sessionId: frame.sessionId } : {}),
        ...(frame.runId ? { runId: frame.runId } : {}),
        ...(frame.agentRunId ? { agentRunId: frame.agentRunId } : {}),
        signal: controller.signal,
        ...this.hostProgressContext(frame, controller)
      })
      if (controller.signal.aborted || this.closed) return
      // Existing desktop handlers use `undefined` for void and absent optional values. The wire
      // format is JSON, so normalize those established results to the registry's explicit null.
      this.trySendHostFrame(
        encodeFrame({ kind: 'host.response', id: frame.id, ok: true, result: result ?? null })
      )
    } catch (error) {
      if (controller.signal.aborted || this.closed) return
      this.trySendHostFrame(
        encodeFrame({ kind: 'host.response', id: frame.id, ok: false, error: protocolError(error) })
      )
    } finally {
      if (this.hostRequestControllers.get(frame.id) === controller) {
        this.hostRequestControllers.delete(frame.id)
      }
    }
  }

  private hostProgressContext(
    frame: HostRequestFrame,
    controller: AbortController
  ): Pick<KernelHostRequestContext, 'progress'> {
    const definition = KERNEL_HOST_CAPABILITY_REGISTRY[frame.capability]
    if (!('progress' in definition) || definition.progress !== true) return {}
    return {
      progress: (progress: JsonValue) => {
        if (controller.signal.aborted || this.closed) return
        const progressFrame: HostProgressFrame = {
          kind: 'host.progress',
          id: frame.id,
          progress
        }
        this.trySendHostFrame(encodeFrame(progressFrame))
      }
    }
  }

  private sendHostError(
    id: string,
    code: ProtocolErrorCode,
    message: string,
    detail?: JsonValue
  ): void {
    this.trySendHostFrame(
      encodeFrame({
        kind: 'host.response',
        id,
        ok: false,
        error: { code, message, ...(detail === undefined ? {} : { detail }) }
      })
    )
  }

  private trySendHostFrame(line: string): void {
    if (this.closed) return
    try {
      this.transport.send(line)
    } catch {
      // Transport closed mid-send; host request cannot be answered.
    }
  }

  private handleClose(): void {
    if (this.closed) return
    this.closed = true
    this.abortHostRequests('Kernel transport closed.')
    this.rejectPending(internalError('Kernel transport closed.'))
    this.notifyCloseListeners()
  }

  private notifyCloseListeners(): void {
    const listeners = [...this.closeListeners]
    this.closeListeners.clear()
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        // One close listener must not break other listeners or transport teardown.
      }
    }
  }

  private abortHostRequests(reason: string): void {
    for (const controller of this.hostRequestControllers.values()) {
      controller.abort(new Error(reason))
    }
    this.hostRequestControllers.clear()
  }

  private rejectPending(error: Error): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const pending of entries) pending.reject(error)
  }
}

export * from './stdio'
export * from './local'
