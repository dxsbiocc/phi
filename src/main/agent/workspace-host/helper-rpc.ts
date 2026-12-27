import type { RemoteStdioProcess } from '../wrappers/remote-ssh-session'
import { WorkspaceHostError } from './types'

const DEFAULT_MAX_FRAME_BYTES = 64 * 1024 * 1024
const DEFAULT_CANCEL_TIMEOUT_MS = 5_000
const DOMAIN_ERROR_CODES = new Set(['HASH_MISMATCH', 'INVALID_ARGUMENT', 'PATH_OUTSIDE_ROOT'])

interface RpcError {
  code?: unknown
  message?: unknown
  data?: unknown
}

interface RpcResponse {
  jsonrpc?: unknown
  id?: unknown
  result?: unknown
  error?: RpcError
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

export type HelperRpcCancelStage = 'before-send' | 'in-flight'

export class HelperRpcCancelledError extends Error {
  readonly code = 'HELPER_RPC_CANCELLED'
  readonly errorCode = 'ABORTED' as const
  readonly stage: HelperRpcCancelStage
  readonly dispatched: boolean
  override readonly cause?: unknown

  constructor(stage: HelperRpcCancelStage, reason?: unknown) {
    const message =
      stage === 'before-send'
        ? 'remote helper request cancelled before dispatch'
        : 'remote helper request cancelled while in flight; remote execution state is unconfirmed'
    super(message, reason === undefined ? undefined : { cause: reason })
    this.name = 'HelperRpcCancelledError'
    this.stage = stage
    this.dispatched = stage === 'in-flight'
    if (reason !== undefined) this.cause = reason
  }
}

export class HelperRpcTimeoutError extends Error {
  readonly code = 'HELPER_RPC_TIMEOUT'
  readonly errorCode = 'TIMEOUT_UNKNOWN' as const
  readonly method: string
  readonly timeoutMs: number

  constructor(method: string, timeoutMs: number) {
    super(`remote helper request "${method}" timed out after ${timeoutMs}ms`)
    this.name = 'HelperRpcTimeoutError'
    this.method = method
    this.timeoutMs = timeoutMs
  }
}

export interface HelperRpcRequestOptions {
  signal?: AbortSignal
  cancellable?: boolean
  /** Optional per-request timeout in ms. Pass `null` to opt out of `defaultTimeoutMs`. */
  timeoutMs?: number | null
}

export interface HelperRpcClientOptions {
  maxFrameBytes?: number
  /** Optional default timeout in ms for requests that omit `options.timeoutMs`. */
  defaultTimeoutMs?: number
  /** Independent bounded timeout in ms for `exec.cancel` control-plane ack and local cancel grace. */
  cancelTimeoutMs?: number
  onDisconnect?: (error: Error) => void
}

function validatePositiveTimeout(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive finite number`)
  }
  return value
}

function responseError(error: RpcError | undefined): Error {
  const message =
    typeof error?.message === 'string' ? error.message : 'remote helper request failed'
  const data =
    typeof error?.data === 'object' && error.data !== null
      ? (error.data as Record<string, unknown>)
      : undefined
  const code = data?.code
  if (typeof code === 'string' && DOMAIN_ERROR_CODES.has(code)) {
    return new WorkspaceHostError(message, code as WorkspaceHostError['code'])
  }
  return new Error(message)
}

function encodeFrame(value: unknown, maxFrameBytes: number): Buffer {
  const payload = Buffer.from(JSON.stringify(value))
  if (payload.byteLength > maxFrameBytes)
    throw new Error('remote helper request frame is too large')
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32BE(payload.byteLength)
  return Buffer.concat([header, payload])
}

export class HelperRpcClient {
  private readonly chunks: Buffer[] = []
  private chunkOffset = 0
  private bufferedBytes = 0
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private readonly maxFrameBytes: number
  private readonly defaultTimeoutMs?: number
  private readonly cancelTimeoutMs: number
  private closed = false

  constructor(
    private readonly process: RemoteStdioProcess,
    private readonly options: HelperRpcClientOptions = {}
  ) {
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES
    this.defaultTimeoutMs =
      options.defaultTimeoutMs === undefined
        ? undefined
        : validatePositiveTimeout(options.defaultTimeoutMs, 'defaultTimeoutMs')
    this.cancelTimeoutMs =
      options.cancelTimeoutMs === undefined
        ? DEFAULT_CANCEL_TIMEOUT_MS
        : validatePositiveTimeout(options.cancelTimeoutMs, 'cancelTimeoutMs')
    process.stdout.on('data', (chunk: Buffer) => this.receive(chunk))
    process.stdout.on('error', (error) => this.fail(error))
    process.stdin.on('error', (error) => this.fail(error))
    process.stderr.on('data', () => undefined)
    void process.closed.then(
      ({ code, signal }) =>
        this.fail(new Error(`remote helper exited (${signal ?? code ?? 'unknown'})`)),
      (error: unknown) => this.fail(error instanceof Error ? error : new Error(String(error)))
    )
  }

  get pendingCount(): number {
    return this.pending.size
  }

  request<T>(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options: HelperRpcRequestOptions = {}
  ): Promise<T> {
    if (options.signal?.aborted) {
      return Promise.reject(new HelperRpcCancelledError('before-send', options.signal.reason))
    }
    if (this.closed) {
      return Promise.reject(new Error('remote helper connection is closed'))
    }

    const effectiveTimeoutMs =
      options.timeoutMs === null ? undefined : (options.timeoutMs ?? this.defaultTimeoutMs)
    if (effectiveTimeoutMs !== undefined) {
      try {
        validatePositiveTimeout(effectiveTimeoutMs, 'timeoutMs')
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    }

    const id = this.nextId
    let encoded: Buffer
    try {
      encoded = encodeFrame({ jsonrpc: '2.0', id, method, params }, this.maxFrameBytes)
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
    this.nextId += 1

    return this.enqueueRequest<T>({
      id,
      method,
      encoded,
      options,
      effectiveTimeoutMs
    })
  }

  private enqueueRequest<T>(input: {
    id: number
    method: string
    encoded: Buffer
    options: HelperRpcRequestOptions
    effectiveTimeoutMs: number | undefined
  }): Promise<T> {
    const { id, method, encoded, options, effectiveTimeoutMs } = input
    return new Promise<T>((resolve, reject) => {
      let settled = false
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined
      let cancelTimer: ReturnType<typeof setTimeout> | undefined
      let removeAbort: (() => void) | undefined

      const cleanup = (): void => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer)
          timeoutTimer = undefined
        }
        if (cancelTimer !== undefined) {
          clearTimeout(cancelTimer)
          cancelTimer = undefined
        }
        removeAbort?.()
        removeAbort = undefined
      }

      const settle = (outcome: () => void): void => {
        if (settled) return
        settled = true
        this.pending.delete(id)
        cleanup()
        outcome()
      }

      const settleReject = (error: Error): void => settle(() => reject(error))
      this.pending.set(id, {
        resolve: (value) => settle(() => resolve(value as T)),
        reject: settleReject
      })

      if (effectiveTimeoutMs !== undefined) {
        timeoutTimer = setTimeout(() => {
          settleReject(
            options.signal?.aborted
              ? new HelperRpcCancelledError('in-flight', options.signal.reason)
              : new HelperRpcTimeoutError(method, effectiveTimeoutMs)
          )
        }, effectiveTimeoutMs)
        timeoutTimer.unref?.()
      }

      if (options.signal) {
        removeAbort = this.bindAbortSignal({
          id,
          signal: options.signal,
          cancellable: Boolean(options.cancellable),
          isSettled: () => settled,
          settleReject,
          armCancelGrace: (reason) => {
            if (settled || this.closed) return
            cancelTimer = setTimeout(() => {
              settleReject(new HelperRpcCancelledError('in-flight', reason))
            }, this.cancelTimeoutMs)
            cancelTimer.unref?.()
          }
        })
      }

      try {
        this.process.stdin.write(encoded)
      } catch (error) {
        settleReject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private bindAbortSignal(input: {
    id: number
    signal: AbortSignal
    cancellable: boolean
    isSettled: () => boolean
    settleReject: (error: Error) => void
    armCancelGrace: (reason: unknown) => void
  }): () => void {
    const { id, signal, cancellable, isSettled, settleReject, armCancelGrace } = input
    const onAbort = (): void => {
      if (isSettled() || this.closed) return
      if (!cancellable) {
        settleReject(new HelperRpcCancelledError('in-flight', signal.reason))
        return
      }
      this.dispatchCancel({
        requestId: id,
        abortReason: signal.reason,
        settleOriginal: settleReject,
        onCancelAck: () => armCancelGrace(signal.reason)
      })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    return () => signal.removeEventListener('abort', onAbort)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.chunks.length = 0
    this.chunkOffset = 0
    this.bufferedBytes = 0
    this.rejectPending(new Error('remote helper connection is closed'))
    await this.process.close()
  }

  private dispatchCancel(input: {
    requestId: number
    abortReason: unknown
    settleOriginal: (error: Error) => void
    onCancelAck: () => void
  }): void {
    const { requestId, abortReason, settleOriginal, onCancelAck } = input
    if (this.closed) return
    void this.request('exec.cancel', { requestId }, { timeoutMs: this.cancelTimeoutMs }).then(
      () => {
        if (this.closed) return
        onCancelAck()
      },
      (error: unknown) => {
        if (this.closed) return
        if (error instanceof HelperRpcTimeoutError) {
          settleOriginal(new HelperRpcCancelledError('in-flight', abortReason))
          this.fail(error)
          return
        }
        settleOriginal(new HelperRpcCancelledError('in-flight', abortReason))
      }
    )
  }

  private peekUInt32BE(): number {
    const first = this.chunks[0]!
    const avail = first.byteLength - this.chunkOffset
    if (avail >= 4) return first.readUInt32BE(this.chunkOffset)
    const header = Buffer.allocUnsafe(4)
    let copied = 0
    let chunkIndex = 0
    let offset = this.chunkOffset
    while (copied < 4) {
      const cur = this.chunks[chunkIndex]!
      const take = Math.min(4 - copied, cur.byteLength - offset)
      cur.copy(header, copied, offset, offset + take)
      copied += take
      chunkIndex += 1
      offset = 0
    }
    return header.readUInt32BE(0)
  }

  private consumeBytes(count: number): Buffer {
    const first = this.chunks[0]!
    const firstAvail = first.byteLength - this.chunkOffset
    if (firstAvail >= count) {
      const slice = first.subarray(this.chunkOffset, this.chunkOffset + count)
      this.chunkOffset += count
      this.bufferedBytes -= count
      if (this.chunkOffset >= first.byteLength) {
        this.chunks.shift()
        this.chunkOffset = 0
      }
      return slice
    }
    const out = Buffer.allocUnsafe(count)
    let written = 0
    while (written < count) {
      const cur = this.chunks[0]!
      const avail = cur.byteLength - this.chunkOffset
      const take = Math.min(count - written, avail)
      cur.copy(out, written, this.chunkOffset, this.chunkOffset + take)
      written += take
      this.chunkOffset += take
      this.bufferedBytes -= take
      if (this.chunkOffset >= cur.byteLength) {
        this.chunks.shift()
        this.chunkOffset = 0
      }
    }
    return out
  }

  private clearBuffer(): void {
    this.chunks.length = 0
    this.chunkOffset = 0
    this.bufferedBytes = 0
  }

  private receive(chunk: Buffer): void {
    if (this.closed || chunk.byteLength === 0) return
    this.chunks.push(chunk)
    this.bufferedBytes += chunk.byteLength
    try {
      while (this.bufferedBytes >= 4) {
        if (this.closed) {
          this.clearBuffer()
          return
        }
        const length = this.peekUInt32BE()
        if (length > this.maxFrameBytes)
          throw new Error('remote helper response frame is too large')
        if (this.bufferedBytes < length + 4) return
        this.consumeBytes(4)
        const payload = this.consumeBytes(length)
        this.handle(JSON.parse(payload.toString('utf8')) as RpcResponse)
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private handle(response: RpcResponse): void {
    if (response.jsonrpc !== '2.0' || typeof response.id !== 'number') {
      throw new Error('remote helper returned an invalid JSON-RPC response')
    }
    const pending = this.pending.get(response.id)
    if (!pending) return
    if (response.error) pending.reject(responseError(response.error))
    else pending.resolve(response.result)
  }

  private fail(error: Error): void {
    if (this.closed) return
    this.closed = true
    this.clearBuffer()
    this.rejectPending(error)
    this.options.onDisconnect?.(error)
    void this.process.close().catch(() => undefined)
  }

  private rejectPending(error: Error): void {
    const requests = [...this.pending.values()]
    this.pending.clear()
    for (const request of requests) {
      request.reject(error)
    }
  }
}
