import {
  createAssistantMessageEventStream,
  type AssistantMessageEvent,
  type AssistantMessageEventStream
} from '@oh-my-pi/pi-ai'
import type { StreamFn } from '@oh-my-pi/pi-agent-core'
import { isPreResponseConnectionFailure } from '../../../../kernel/model-access/reconnect'
import { withCurrentCursorRoute } from '../cursor-model-routing'
import { withNativeWireProjection } from './native-wire-stream'
import { reconstructCompactPiNativeStream } from './pi-native-compact-wire'

export interface CursorStreamReconnectAccess {
  cursorBaseUrl?: () => string | undefined
  waitUntilReady?: (signal?: AbortSignal) => Promise<unknown>
  onChange?: (listener: () => void) => () => void
}

export interface ModelAccessStreamWiring extends CursorStreamReconnectAccess {
  requestFetch?: typeof globalThis.fetch
}

export interface CursorStreamReconnectOptions {
  maxRetries?: number
  retryDelaysMs?: readonly number[]
}

const DEFAULT_MAX_RETRIES = 5
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1_000, 1_500, 2_000]

const CONNECTION_ERROR_MESSAGE_PATTERN =
  /\b(?:ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|ECONNABORTED|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|FailedToOpenSocket|ConnectionRefused|EHOSTUNREACH)\b|socket connection was closed unexpectedly|socket hang up|other side closed|unable to connect\. is the computer able to access the url\?|failed to open socket|connection refused/i

const HTTP_STATUS_OR_AUTH_PATTERN =
  /\bhttp(?:\/\d(?:\.\d)?)?\s+[45]\d\d\b|\bstatus(?:\s+code)?\s*[:=]?\s*[45]\d\d\b|\b(?:401|403|429|500|502|503|504)\b/i

function isAbortObject(value: object): boolean {
  const name = Reflect.get(value, 'name')
  const code = Reflect.get(value, 'code')
  const stopReason = Reflect.get(value, 'stopReason')
  return (
    name === 'AbortError' ||
    code === 'ABORT_ERR' ||
    code === 'ERR_ABORTED' ||
    stopReason === 'aborted'
  )
}

function isAbortLike(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5; depth += 1) {
    if (!current || typeof current !== 'object') return false
    if (isAbortObject(current)) return true
    current = Reflect.get(current, 'cause')
  }
  return false
}

function isHttpStatusObject(value: object): boolean {
  const status = Reflect.get(value, 'status') ?? Reflect.get(value, 'statusCode')
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
}

function matchesConnectionErrorMessage(message: unknown): boolean {
  return (
    typeof message === 'string' &&
    !HTTP_STATUS_OR_AUTH_PATTERN.test(message) &&
    CONNECTION_ERROR_MESSAGE_PATTERN.test(message)
  )
}

/**
 * Classifies whether a thrown error or Cursor `AssistantMessage` error payload represents
 * a pre-response transport/tunnel connection failure (e.g. `connect ECONNREFUSED 127.0.0.1:...`)
 * rather than an HTTP 4xx/5xx API error or an abort.
 */
export function isCursorPreResponseConnectionError(error: unknown): boolean {
  if (isAbortLike(error)) return false
  if (isPreResponseConnectionFailure(error)) return true
  if (typeof error === 'string') return matchesConnectionErrorMessage(error)
  let current: unknown = error
  for (let depth = 0; depth < 5; depth += 1) {
    if (!current || typeof current !== 'object') return false
    if (isHttpStatusObject(current)) return false
    if (matchesConnectionErrorMessage(Reflect.get(current, 'errorMessage'))) return true
    if (matchesConnectionErrorMessage(Reflect.get(current, 'message'))) return true
    current = Reflect.get(current, 'cause')
  }
  return false
}

function waitWithChangeOrAbort(
  delayMs: number,
  onChange: ((listener: () => void) => () => void) | undefined,
  signal: AbortSignal | undefined
): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let unsubscribe: (() => void) | undefined

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      unsubscribe?.()
      unsubscribe = undefined
    }

    const finish = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }

    const onAbort = signal
      ? (): void => {
          if (settled) return
          settled = true
          cleanup()
          reject(signal.reason)
        }
      : undefined

    if (onAbort) signal?.addEventListener('abort', onAbort, { once: true })
    if (onChange) {
      unsubscribe = onChange(() => finish())
    }
    timer = setTimeout(finish, delayMs)
    timer.unref?.()
  })
}

async function waitForCursorReconnectOrBackoff(
  access: CursorStreamReconnectAccess,
  failedBaseUrl: string | undefined,
  delayMs: number,
  signal: AbortSignal | undefined
): Promise<void> {
  if (signal?.aborted) throw signal.reason
  if (access.waitUntilReady) {
    await access.waitUntilReady(signal)
  }
  const nextBaseUrl = access.cursorBaseUrl?.()
  if (nextBaseUrl && nextBaseUrl !== failedBaseUrl) return
  if (delayMs <= 0) return
  await waitWithChangeOrAbort(delayMs, access.onChange, signal)
}

function retryDelayForAttempt(retryDelaysMs: readonly number[], attempt: number): number {
  if (retryDelaysMs.length === 0) return 0
  return retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? 0
}

interface CursorAttemptContext {
  readonly outer: AssistantMessageEventStream
  readonly upstream: StreamFn
  readonly model: Parameters<StreamFn>[0]
  readonly context: Parameters<StreamFn>[1]
  readonly streamOptions: Parameters<StreamFn>[2]
  readonly access: CursorStreamReconnectAccess
  readonly maxRetries: number
  readonly retryDelaysMs: readonly number[]
}

type AttemptOutcome =
  | { readonly kind: 'done' }
  | {
      readonly kind: 'retry'
      readonly failedBaseUrl: string | undefined
    }

function isRetryableErrorEvent(
  event: Extract<AssistantMessageEvent, { type: 'error' }>,
  emittedSubstantive: boolean,
  canRetryAttempt: boolean,
  signal: AbortSignal | undefined
): boolean {
  return (
    !emittedSubstantive &&
    canRetryAttempt &&
    !signal?.aborted &&
    event.reason === 'error' &&
    event.error.stopReason !== 'aborted' &&
    isCursorPreResponseConnectionError(event.error)
  )
}

async function forwardAttemptEvents(
  inner: AssistantMessageEventStream,
  outer: AssistantMessageEventStream,
  canRetryAttempt: boolean,
  signal: AbortSignal | undefined
): Promise<{ readonly retry: boolean; readonly emittedSubstantive: boolean }> {
  let pendingStart: AssistantMessageEvent | undefined
  let emittedSubstantive = false
  let terminalReached = false

  const flushStart = (): void => {
    if (!pendingStart) return
    outer.push(pendingStart)
    pendingStart = undefined
  }

  const handleEvent = (event: AssistantMessageEvent): 'continue' | 'done' | 'retry' => {
    if (event.type === 'start') {
      if (!emittedSubstantive) pendingStart = event
      return 'continue'
    }
    if (event.type === 'error') {
      terminalReached = true
      if (isRetryableErrorEvent(event, emittedSubstantive, canRetryAttempt, signal)) return 'retry'
      flushStart()
      outer.push(event)
      return 'done'
    }
    if (event.type === 'done') {
      terminalReached = true
      flushStart()
      outer.push(event)
      return 'done'
    }
    emittedSubstantive = true
    flushStart()
    outer.push(event)
    return 'continue'
  }

  outer.forwardLocalWorkFrom(inner)
  try {
    for await (const event of inner) {
      const action = handleEvent(event)
      if (action === 'retry') return { retry: true, emittedSubstantive }
      if (action === 'done') return { retry: false, emittedSubstantive }
    }
  } finally {
    outer.forwardLocalWorkFrom(undefined)
  }

  if (!terminalReached) {
    flushStart()
    outer.end()
  }
  return { retry: false, emittedSubstantive }
}

async function runSingleAttempt(
  ctx: CursorAttemptContext,
  attempt: number
): Promise<AttemptOutcome> {
  const signal = ctx.streamOptions?.signal
  const canRetryAttempt = attempt < ctx.maxRetries
  const routed = withCurrentCursorRoute(ctx.model, ctx.access.cursorBaseUrl?.())
  let emittedSubstantive = false

  try {
    const inner = await ctx.upstream(routed, ctx.context, ctx.streamOptions)
    const outcome = await forwardAttemptEvents(inner, ctx.outer, canRetryAttempt, signal)
    emittedSubstantive = outcome.emittedSubstantive
    if (outcome.retry) {
      return { kind: 'retry', failedBaseUrl: routed.baseUrl }
    }
    return { kind: 'done' }
  } catch (error) {
    const shouldRetry =
      !emittedSubstantive &&
      canRetryAttempt &&
      !signal?.aborted &&
      isCursorPreResponseConnectionError(error)
    if (shouldRetry) {
      return { kind: 'retry', failedBaseUrl: routed.baseUrl }
    }
    ctx.outer.fail(error)
    return { kind: 'done' }
  }
}

async function driveCursorReconnectStream(ctx: CursorAttemptContext): Promise<void> {
  const signal = ctx.streamOptions?.signal
  try {
    for (let attempt = 0; ; attempt += 1) {
      if (ctx.access.waitUntilReady) {
        await ctx.outer.trackLocalWork(ctx.access.waitUntilReady(signal))
      }
      if (signal?.aborted) {
        ctx.outer.fail(signal.reason)
        return
      }
      const outcome = await runSingleAttempt(ctx, attempt)
      if (outcome.kind === 'done') return
      const delayMs = retryDelayForAttempt(ctx.retryDelaysMs, attempt)
      await ctx.outer.trackLocalWork(
        waitForCursorReconnectOrBackoff(ctx.access, outcome.failedBaseUrl, delayMs, signal)
      )
    }
  } catch (error) {
    ctx.outer.fail(error)
  }
}

/**
 * Wraps a `StreamFn` so Cursor (`provider === 'cursor'`) requests wait for
 * `ModelProxyReconnectController` readiness while detached and transparently retry
 * pre-response tunnel connection failures once the SSH tunnel reattaches on a new port.
 * Non-Cursor models pass straight through with zero overhead.
 */
export function wrapStreamFnWithCursorReconnect(
  upstream: StreamFn,
  access: CursorStreamReconnectAccess,
  options: CursorStreamReconnectOptions = {}
): StreamFn {
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES)
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS

  return (model, context, streamOptions) => {
    if (model.provider !== 'cursor') {
      return upstream(model, context, streamOptions)
    }
    const outer = createAssistantMessageEventStream()
    void driveCursorReconnectStream({
      outer,
      upstream,
      model,
      context,
      streamOptions,
      access,
      maxRetries,
      retryDelaysMs
    })
    return outer
  }
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

/**
 * Composes model-access routing for both pi-native proxy models (`requestFetch`)
 * and Cursor tunnel models (`cursorBaseUrl` + reconnect retry).
 */
export function createModelAccessStreamFn(
  upstream: StreamFn,
  access: ModelAccessStreamWiring
): StreamFn {
  const requestFetch = access.requestFetch
  const baseStreamFn: StreamFn = (model, context, options) => {
    const routed = withCurrentCursorRoute(model, access.cursorBaseUrl?.())
    if (requestFetch && routed.transport === 'pi-native') {
      let compactNegotiated = false
      const result = upstream(routed, context, {
        ...options,
        fetch: withNativeWireProjection(requestFetch, routed, {
          compactWire: true,
          onCompactWireNegotiated: (negotiated) => {
            compactNegotiated = negotiated
          }
        })
      })
      const reconstructOptions = {
        isCompactNegotiated: () => compactNegotiated
      }
      return isPromiseLike(result)
        ? Promise.resolve(result).then((inner) =>
            reconstructCompactPiNativeStream(inner, routed, reconstructOptions)
          )
        : reconstructCompactPiNativeStream(result, routed, reconstructOptions)
    }
    return upstream(
      routed,
      context,
      requestFetch ? { ...options, fetch: withNativeWireProjection(requestFetch, routed) } : options
    )
  }
  if (!access.cursorBaseUrl && !access.waitUntilReady) return baseStreamFn
  return wrapStreamFnWithCursorReconnect(baseStreamFn, access)
}
