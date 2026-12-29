import { ModelAccessWaitCancelledError, ModelConnectionLostError } from './errors'

export const DEFAULT_MODEL_PROXY_STREAM_IDLE_TIMEOUT_MS = 300_000

export interface ModelProxyRoute {
  readonly endpoint: string
  readonly bearerToken: string
  readonly generation: number
}

export interface ModelProxyReconnectControllerOptions {
  fetch?: typeof globalThis.fetch
  onStateChanged?: () => void
  /**
   * Maximum time in milliseconds to wait for the next non-empty stream chunk
   * before aborting a stalled response body. Defaults to 300_000 (5 minutes);
   * pass `0` or `Infinity` to disable.
   */
  streamIdleTimeoutMs?: number
}

type Waiter = {
  resolve(route: ModelProxyRoute): void
  reject(error: unknown): void
  signal?: AbortSignal
  abort?: () => void
}

const PRE_RESPONSE_CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'FailedToOpenSocket',
  'ConnectionRefused',
  'EHOSTUNREACH'
])

const PRE_RESPONSE_CONNECTION_ERROR_NAMES = new Set(['FailedToOpenSocket', 'ConnectionRefused'])

const SOCKET_CLOSED_MESSAGE_PATTERN =
  /socket connection was closed unexpectedly|socket hang up|other side closed|unable to connect\. is the computer able to access the url\?|failed to open socket|connection refused/i

const HTTP_STATUS_MESSAGE_PATTERN =
  /\bhttp(?:\/\d(?:\.\d)?)?\s+[45]\d\d\b|\bstatus(?:\s+code)?\s*[:=]?\s*[45]\d\d\b/i

class StreamIdleTimeoutError extends Error {
  constructor() {
    super('model stream idle timeout')
    this.name = 'StreamIdleTimeoutError'
  }
}

function isAbortObject(value: object): boolean {
  const name = Reflect.get(value, 'name')
  const code = Reflect.get(value, 'code')
  return name === 'AbortError' || code === 'ABORT_ERR' || code === 'ERR_ABORTED'
}

function isAbortError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5; depth += 1) {
    if (!current || typeof current !== 'object') return false
    if (isAbortObject(current)) return true
    current = Reflect.get(current, 'cause')
  }
  return false
}

function isHttpErrorObject(value: object): boolean {
  const status = Reflect.get(value, 'status') ?? Reflect.get(value, 'statusCode')
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
}

function matchesConnectionFailureObject(value: object): boolean {
  const code = Reflect.get(value, 'code')
  if (typeof code === 'string' && PRE_RESPONSE_CONNECTION_ERROR_CODES.has(code)) return true
  const name = Reflect.get(value, 'name')
  if (typeof name === 'string' && PRE_RESPONSE_CONNECTION_ERROR_NAMES.has(name)) return true
  const message = Reflect.get(value, 'message')
  return (
    typeof message === 'string' &&
    !HTTP_STATUS_MESSAGE_PATTERN.test(message) &&
    SOCKET_CLOSED_MESSAGE_PATTERN.test(message)
  )
}

export function isPreResponseConnectionFailure(error: unknown): boolean {
  if (isAbortError(error)) return false
  let current: unknown = error
  for (let depth = 0; depth < 5; depth += 1) {
    if (!current || typeof current !== 'object') return false
    if (isHttpErrorObject(current)) return false
    if (matchesConnectionFailureObject(current)) return true
    current = Reflect.get(current, 'cause')
  }
  return false
}

function resolveStreamIdleTimeoutMs(value: number | undefined): number | undefined {
  if (value === undefined) return DEFAULT_MODEL_PROXY_STREAM_IDLE_TIMEOUT_MS
  if (value === 0 || value === Number.POSITIVE_INFINITY) return undefined
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  return DEFAULT_MODEL_PROXY_STREAM_IDLE_TIMEOUT_MS
}

function toStreamError(error: unknown, sawBytes: boolean): unknown {
  if (error instanceof StreamIdleTimeoutError) return new ModelConnectionLostError()
  if (sawBytes && !isAbortError(error)) return new ModelConnectionLostError()
  return error
}

function releaseLockSafely(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reader.releaseLock()
  } catch {
    /* Reader may already be cancelling or released. */
  }
}

async function readNonEmptyChunk(options: {
  reader: ReadableStreamDefaultReader<Uint8Array>
  timeoutMs: number | undefined
  signal: AbortSignal | undefined
  isCancelled: () => boolean
  setCleanup: (cleanup: (() => void) | undefined) => void
}): Promise<ReadableStreamReadResult<Uint8Array>> {
  const { reader, timeoutMs, signal, isCancelled, setCleanup } = options
  if (signal?.aborted) {
    void reader.cancel(signal.reason).catch(() => undefined)
    throw signal.reason
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  let timedOut = false
  let rejectWait!: (error: unknown) => void
  const waitRace = new Promise<never>((_, reject) => {
    rejectWait = reject
  })
  waitRace.catch(() => undefined)

  const cleanup = (): void => {
    settled = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    setCleanup(undefined)
  }

  const failWait = (error: unknown): void => {
    if (settled) return
    cleanup()
    rejectWait(error)
    void reader.cancel(error).catch(() => undefined)
  }

  const onAbort = signal ? (): void => failWait(signal.reason) : undefined
  setCleanup(cleanup)
  if (onAbort) signal?.addEventListener('abort', onAbort, { once: true })
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      failWait(new StreamIdleTimeoutError())
    }, timeoutMs)
    timer.unref?.()
  }

  try {
    while (!isCancelled()) {
      const readPromise = reader.read()
      readPromise.catch(() => undefined)
      const result = await Promise.race([readPromise, waitRace])
      if (timedOut) throw new StreamIdleTimeoutError()
      if (signal?.aborted) throw signal.reason
      if (result.done || result.value.byteLength > 0) return result
    }
    return { done: true, value: undefined }
  } finally {
    cleanup()
  }
}

function requestSignal(input: RequestInfo | URL, init?: RequestInit): AbortSignal | undefined {
  return init?.signal ?? (input instanceof Request ? input.signal : undefined)
}

function replaceAuthorization(headers: HeadersInit | undefined, bearerToken: string): Headers {
  const result = new Headers(headers)
  result.set('authorization', `Bearer ${bearerToken}`)
  return result
}

function inputForRoute(input: RequestInfo | URL, route: ModelProxyRoute): RequestInfo | URL {
  if (input instanceof Request) return route.endpoint
  return route.endpoint
}

export class ModelProxyReconnectController {
  private readonly waiters = new Set<Waiter>()
  private readonly streamIdleTimeoutMs: number | undefined
  private attached = false
  private attachGeneration = 0
  private configuredAttachGeneration = 0
  private route?: ModelProxyRoute
  private cancelled?: unknown

  constructor(private readonly options: ModelProxyReconnectControllerOptions = {}) {
    this.streamIdleTimeoutMs = resolveStreamIdleTimeoutMs(options.streamIdleTimeoutMs)
  }

  get ready(): boolean {
    return (
      this.attached &&
      this.route !== undefined &&
      this.configuredAttachGeneration === this.attachGeneration
    )
  }

  get currentRoute(): ModelProxyRoute | undefined {
    return this.route
  }

  controllerAttached(): void {
    this.attached = true
    this.attachGeneration += 1
    this.configuredAttachGeneration = 0
    this.cancelled = undefined
    this.options.onStateChanged?.()
  }

  controllerDetached(): void {
    if (!this.attached) return
    this.attached = false
    this.configuredAttachGeneration = 0
    this.options.onStateChanged?.()
  }

  configured(endpoint: string, bearerToken: string): ModelProxyRoute {
    const route = Object.freeze({
      endpoint,
      bearerToken,
      generation: (this.route?.generation ?? 0) + 1
    })
    this.route = route
    if (this.attached) this.configuredAttachGeneration = this.attachGeneration
    this.options.onStateChanged?.()
    if (this.ready) this.resolveWaiters(route)
    return route
  }

  cancelWaiting(reason: unknown = new ModelAccessWaitCancelledError()): void {
    this.cancelled = reason
    for (const waiter of [...this.waiters]) {
      this.removeWaiter(waiter)
      waiter.reject(reason)
    }
  }

  waitUntilReady(signal?: AbortSignal): Promise<ModelProxyRoute> {
    if (this.ready && this.route) return Promise.resolve(this.route)
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (this.cancelled !== undefined) return Promise.reject(this.cancelled)
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, ...(signal ? { signal } : {}) }
      if (signal) {
        waiter.abort = () => {
          this.removeWaiter(waiter)
          reject(signal.reason)
        }
        signal.addEventListener('abort', waiter.abort, { once: true })
      }
      this.waiters.add(waiter)
    })
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const fetchImpl = this.options.fetch ?? globalThis.fetch
    const signal = requestSignal(input, init)
    const initialRoute = this.route
    const initialAttachGeneration = this.attachGeneration
    const attempt = (route: ModelProxyRoute | undefined): Promise<Response> => {
      if (!route) return fetchImpl(input, init)
      return fetchImpl(inputForRoute(input, route), {
        ...init,
        headers: replaceAuthorization(init?.headers, route.bearerToken)
      })
    }

    let response: Response
    let alreadyRetried = false
    try {
      response = await attempt(initialRoute)
    } catch (error) {
      if (
        !isPreResponseConnectionFailure(error) ||
        !this.isStaleOrDetached(initialAttachGeneration, initialRoute)
      ) {
        throw error
      }
      const route = await this.waitUntilReady(signal)
      response = await attempt(route)
      alreadyRetried = true
    }
    if (!response.body) return response
    const body = this.retryingBody(
      response.body,
      async () => {
        const route = await this.waitUntilReady(signal)
        const retry = await attempt(route)
        if (!retry.ok || !retry.body) throw new ModelConnectionLostError()
        return retry.body
      },
      signal,
      alreadyRetried,
      initialAttachGeneration,
      initialRoute
    )
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    })
  }

  private isStaleOrDetached(
    initialAttachGeneration: number,
    initialRoute: ModelProxyRoute | undefined
  ): boolean {
    if (!this.ready) return true
    if (this.attachGeneration !== initialAttachGeneration) return true
    if (initialRoute !== undefined && this.route?.generation !== initialRoute.generation) {
      return true
    }
    return false
  }

  private canRetryStreamRead(
    error: unknown,
    sawBytes: boolean,
    retried: boolean,
    initialAttachGeneration: number,
    initialRoute: ModelProxyRoute | undefined
  ): boolean {
    return (
      !sawBytes &&
      !retried &&
      this.isStaleOrDetached(initialAttachGeneration, initialRoute) &&
      (error instanceof StreamIdleTimeoutError || isPreResponseConnectionFailure(error))
    )
  }

  private retryingBody(
    initial: ReadableStream<Uint8Array>,
    retry: () => Promise<ReadableStream<Uint8Array>>,
    signal?: AbortSignal,
    alreadyRetried = false,
    initialAttachGeneration = this.attachGeneration,
    initialRoute = this.route
  ): ReadableStream<Uint8Array> {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined = initial.getReader()
    let sawBytes = false
    let retried = alreadyRetried
    let cancelled = false
    let clearActiveTimer: (() => void) | undefined

    const readAndEnqueue = async (
      activeReader: ReadableStreamDefaultReader<Uint8Array>,
      controller: ReadableStreamDefaultController<Uint8Array>
    ): Promise<void> => {
      const result = await readNonEmptyChunk({
        reader: activeReader,
        timeoutMs: this.streamIdleTimeoutMs,
        signal,
        isCancelled: () => cancelled,
        setCleanup: (fn) => {
          clearActiveTimer = fn
        }
      })
      if (cancelled) return
      if (result.done) {
        controller.close()
        return
      }
      sawBytes = true
      controller.enqueue(result.value)
    }

    const retryOnce = async (
      controller: ReadableStreamDefaultController<Uint8Array>
    ): Promise<void> => {
      retried = true
      const previous = reader
      reader = undefined
      if (previous) releaseLockSafely(previous)
      try {
        const nextBody = await retry()
        if (cancelled) {
          void nextBody.cancel().catch(() => undefined)
          return
        }
        reader = nextBody.getReader()
        await readAndEnqueue(reader, controller)
      } catch (retryError) {
        if (!cancelled) controller.error(toStreamError(retryError, sawBytes))
      }
    }

    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (!reader) {
          controller.close()
          return
        }
        try {
          await readAndEnqueue(reader, controller)
        } catch (error) {
          if (cancelled) return
          if (this.canRetryStreamRead(error, sawBytes, retried, initialAttachGeneration, initialRoute)) {
            await retryOnce(controller)
            return
          }
          controller.error(toStreamError(error, sawBytes))
        }
      },
      cancel: async (reason) => {
        cancelled = true
        clearActiveTimer?.()
        const active = reader
        reader = undefined
        if (active) await active.cancel(reason)
      }
    })
  }

  private resolveWaiters(route: ModelProxyRoute): void {
    for (const waiter of [...this.waiters]) {
      this.removeWaiter(waiter)
      waiter.resolve(route)
    }
  }

  private removeWaiter(waiter: Waiter): void {
    this.waiters.delete(waiter)
    if (waiter.signal && waiter.abort) waiter.signal.removeEventListener('abort', waiter.abort)
  }
}
