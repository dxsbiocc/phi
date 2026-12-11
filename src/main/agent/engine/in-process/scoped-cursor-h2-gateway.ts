import { createHash, timingSafeEqual } from 'node:crypto'
import http2, {
  type ClientHttp2Session,
  type Http2Server,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream
} from 'node:http2'

import { CURSOR_DEFAULT_BASE_URL, CURSOR_RUN_PATH } from '../omp-cursor-wire'
import { connectCursorUpstream } from './cursor-upstream-connection'

const MAX_FRAME_BYTES = 16 * 1024 * 1024
const MAX_REQUEST_BYTES = 128 * 1024 * 1024
const REQUEST_HEADER_NAMES = [
  'content-type',
  'connect-protocol-version',
  'x-cursor-client-type',
  'x-cursor-client-version',
  'x-ghost-mode',
  'x-request-id',
  'x-original-request-id',
  'te'
] as const
const RESPONSE_HEADER_NAMES = new Set([
  'content-type',
  'content-encoding',
  'connect-content-encoding',
  'connect-accept-encoding'
])

export interface CursorGatewayDiagnostic {
  readonly phase: 'request_rejected' | 'upstream_error' | 'stream_closed'
  readonly status?: number
  readonly reason: string
  readonly model?: string
  readonly clientFramesForwarded: number
  readonly clientBytesForwarded: number
  readonly upstreamChunksForwarded: number
  readonly upstreamBytesForwarded: number
  readonly responded: boolean
  readonly durationMs: number
}

export interface ScopedCursorH2GatewayOptions {
  /** An unpredictable token minted for one remote runtime generation. */
  token: string
  /** Exact modelDetails IDs authorized by that generation's model lease. */
  allowedModelIds: readonly string[]
  /** Resolves the current real credential only after the request model is checked. */
  resolveBearer: (wireModelId: string) => Promise<string>
  signal?: AbortSignal
  /** Only used by local tests; production always uses Cursor's origin. */
  upstreamOrigin?: string
  /** Optional observer invoked on abnormal gateway termination (reject, upstream error, or premature close). */
  onDiagnostic?: (event: CursorGatewayDiagnostic) => void
}

export interface ScopedCursorH2Gateway {
  port: number
  close(): Promise<void>
}

function sameToken(expected: string, received: unknown): boolean {
  if (typeof received !== 'string' || !received.startsWith('Bearer ')) return false
  const supplied = createHash('sha256').update(received.slice(7)).digest()
  const correct = createHash('sha256').update(expected).digest()
  return timingSafeEqual(supplied, correct)
}

function reject(stream: ServerHttp2Stream, status: number): void {
  if (stream.destroyed || stream.headersSent) return
  stream.respond({ ':status': status })
  stream.end()
}

async function* incomingParts(stream: ServerHttp2Stream): AsyncGenerator<Buffer> {
  const queue: Buffer[] = []
  let ended = false
  let wake: (() => void) | undefined
  const onData = (part: Buffer): void => {
    queue.push(part)
    stream.pause()
    wake?.()
  }
  const onEnd = (): void => {
    ended = true
    wake?.()
  }
  stream.on('data', onData)
  stream.once('end', onEnd)
  stream.once('close', onEnd)
  try {
    while (!ended || queue.length) {
      if (queue.length) yield queue.shift()!
      else {
        stream.resume()
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
      wake = undefined
    }
  } finally {
    stream.off('data', onData)
    stream.off('end', onEnd)
    stream.off('close', onEnd)
  }
}

interface WireField {
  number: number
  wireType: number
  data: Buffer
}

/** Read only the known protobuf envelope. Duplicate fields are rejected instead of last-wins. */
function fields(bytes: Buffer): WireField[] {
  let offset = 0
  const result: WireField[] = []
  function varint(): number {
    let value = 0
    let factor = 1
    for (let count = 0; count < 10 && offset < bytes.length; count++) {
      const octet = bytes[offset++]
      value += (octet & 0x7f) * factor
      if (octet < 0x80) {
        if (!Number.isSafeInteger(value)) throw new Error('invalid protobuf integer')
        return value
      }
      factor *= 128
    }
    throw new Error('invalid protobuf integer')
  }
  while (offset < bytes.length) {
    const tag = varint()
    const number = Math.floor(tag / 8)
    const wireType = tag % 8
    if (number < 1 || number > 100_000 || ![0, 1, 2, 5].includes(wireType)) {
      throw new Error('invalid protobuf tag')
    }
    const start = offset
    if (wireType === 0) varint()
    else if (wireType === 1) offset += 8
    else if (wireType === 5) offset += 4
    else {
      const length = varint()
      if (length > bytes.length - offset) throw new Error('invalid protobuf length')
      result.push({ number, wireType, data: bytes.subarray(offset, offset + length) })
      offset += length
      continue
    }
    if (offset > bytes.length) throw new Error('invalid protobuf length')
    result.push({ number, wireType, data: bytes.subarray(start, offset) })
  }
  return result
}

function onlyField(list: WireField[], number: number): WireField {
  const matches = list.filter((field) => field.number === number)
  if (matches.length !== 1 || matches[0].wireType !== 2)
    throw new Error('missing or duplicate field')
  return matches[0]
}

function modelId(bytes: Buffer, kind: 'details' | 'requested'): string {
  const list = fields(bytes)
  // The generated pi-catalog schema defines credentials as 8-10 or 4-6.
  // Rich parameter routes and max mode need a more precise lease descriptor.
  if (
    list.some((field) =>
      kind === 'details'
        ? field.number > 7 || (field.number === 7 && field.data.some((octet) => octet !== 0))
        : field.number > 2 || (field.number === 2 && field.data.some((octet) => octet !== 0))
    )
  ) {
    throw new Error('unsupported model route or credentials')
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(onlyField(list, 1).data)
}

function checkedModel(payload: Buffer, allowed: ReadonlySet<string>): string {
  const envelope = fields(payload)
  if (envelope.length !== 1) throw new Error('invalid run envelope')
  const run = onlyField(envelope, 1)
  const request = fields(run.data)
  if (request.some((field) => field.number > 9)) throw new Error('unknown run field')
  const details = modelId(onlyField(request, 3).data, 'details')
  const requested = modelId(onlyField(request, 9).data, 'requested')
  // Rich Cursor routes can use different requested and display IDs. Until the lease
  // carries exact route pairs, reject those routes instead of guessing their scope.
  if (!details || details !== requested || !allowed.has(details)) {
    throw new Error('model outside lease')
  }
  return details
}

interface GatewayRequestContext {
  stream: ServerHttp2Stream
  headers: IncomingHttpHeaders
  options: ScopedCursorH2GatewayOptions
  allowed: ReadonlySet<string>
  upstreamSessions: Set<ClientHttp2Session>
  isRetired: () => boolean
}

function isAuthorizedRequest(context: GatewayRequestContext): boolean {
  const { headers, options } = context
  return (
    !context.isRetired() &&
    headers[':method'] === 'POST' &&
    headers[':path'] === CURSOR_RUN_PATH &&
    headers[':scheme'] === 'http' &&
    sameToken(options.token, headers.authorization) &&
    headers['content-type'] === 'application/connect+proto' &&
    headers['connect-protocol-version'] === '1' &&
    (headers.te === undefined || headers.te === 'trailers')
  )
}

function upstreamRequestHeaders(headers: IncomingHttpHeaders, bearer: string): OutgoingHttpHeaders {
  const requestHeaders: OutgoingHttpHeaders = {
    ':method': 'POST',
    ':path': CURSOR_RUN_PATH,
    authorization: `Bearer ${bearer}`
  }
  for (const name of REQUEST_HEADER_NAMES) {
    const value = headers[name]
    if (typeof value === 'string') requestHeaders[name] = value
  }
  return requestHeaders
}

function forwardedResponseHeaders(incoming: IncomingHttpHeaders): OutgoingHttpHeaders {
  const outgoing: OutgoingHttpHeaders = { ':status': incoming[':status'] ?? 502 }
  for (const [name, value] of Object.entries(incoming)) {
    if (RESPONSE_HEADER_NAMES.has(name) && value !== undefined) outgoing[name] = value
  }
  return outgoing
}

function validateContinuationFrame(frame: Buffer): void {
  const message = fields(frame.subarray(5))
  if (
    message.length !== 1 ||
    message[0].number < 2 ||
    message[0].number > 8 ||
    message[0].wireType !== 2
  ) {
    throw new Error('unexpected run')
  }
}

function errorReason(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code
    if (typeof code === 'string' && code.length > 0) return `${code}: ${error.message}`
    return error.message || fallback
  }
  return fallback
}

class ScopedRequestForwarder {
  private readonly startedAt = Date.now()
  private pending = Buffer.alloc(0)
  private total = 0
  private first = true
  private model: string | undefined
  private upstream: ClientHttp2Session | undefined
  private request: ReturnType<ClientHttp2Session['request']> | undefined
  private responded = false
  private upstreamEnded = false
  private diagnosticEmitted = false
  private clientFramesForwarded = 0
  private clientBytesForwarded = 0
  private upstreamChunksForwarded = 0
  private upstreamBytesForwarded = 0
  private trailers: IncomingHttpHeaders = {}

  constructor(private readonly context: GatewayRequestContext) {}

  async run(): Promise<void> {
    this.context.stream.once('close', () => {
      if (!this.upstreamEnded && !this.first) {
        this.emitDiagnostic('stream_closed', 'client_closed_before_upstream_end')
      }
      this.closeUpstream()
    })
    try {
      for await (const part of incomingParts(this.context.stream)) {
        await this.consumePart(part)
      }
      if (this.first || this.pending.length || !this.request) {
        throw new Error('incomplete request')
      }
      this.request.end()
    } catch (error) {
      this.emitDiagnostic('request_rejected', errorReason(error, 'request_rejected'), 403)
      this.fail(403)
    }
  }

  private async consumePart(part: Buffer): Promise<void> {
    if (this.context.isRetired()) throw new Error('retired')
    this.total += part.length
    if (this.total > MAX_REQUEST_BYTES) throw new Error('request too large')
    this.pending = Buffer.concat([this.pending, part])
    while (this.pending.length >= 5) {
      const length = this.pending.readUInt32BE(1)
      if (this.pending[0] !== 0 || length > MAX_FRAME_BYTES) {
        throw new Error('invalid frame')
      }
      if (this.pending.length < length + 5) return
      const frame = this.pending.subarray(0, length + 5)
      this.pending = this.pending.subarray(length + 5)
      await this.forwardFrame(frame)
    }
    if (this.pending.length > MAX_FRAME_BYTES + 5) throw new Error('frame too large')
  }

  private async forwardFrame(frame: Buffer): Promise<void> {
    if (this.first) await this.startRequest(frame)
    else validateContinuationFrame(frame)
    const request = this.request
    if (!request || request.closed) throw new Error('upstream unavailable')
    this.clientFramesForwarded += 1
    this.clientBytesForwarded += frame.length
    if (request.write(frame)) return
    await new Promise<void>((resolve) => {
      request.once('drain', resolve)
      request.once('close', resolve)
    })
  }

  private async startRequest(frame: Buffer): Promise<void> {
    const model = checkedModel(frame.subarray(5), this.context.allowed)
    this.model = model
    this.first = false
    const bearer = await this.context.options.resolveBearer(model)
    if (
      this.context.isRetired() ||
      this.context.options.signal?.aborted ||
      !bearer ||
      /[\r\n]/.test(bearer)
    ) {
      throw new Error('credential unavailable')
    }
    const upstream = await connectCursorUpstream(
      this.context.options.upstreamOrigin ?? CURSOR_DEFAULT_BASE_URL
    )
    if (this.context.isRetired() || this.context.stream.destroyed) {
      upstream.destroy()
      throw new Error('request ended while connecting')
    }
    this.upstream = upstream
    this.context.upstreamSessions.add(upstream)
    upstream.once('close', () => this.context.upstreamSessions.delete(upstream))
    upstream.on('error', (error) => {
      this.emitDiagnostic('upstream_error', errorReason(error, 'upstream_session_error'), 502)
      this.fail(502)
    })
    const request = upstream.request(upstreamRequestHeaders(this.context.headers, bearer))
    this.request = request
    request.on('response', (incoming) => this.forwardResponse(incoming, request))
    request.on('trailers', (value) => {
      this.trailers = value
    })
    this.context.stream.on('wantTrailers', () => this.forwardTrailers())
    request.on('end', () => {
      this.upstreamEnded = true
      if (!this.context.stream.destroyed && !this.context.stream.closed) {
        this.context.stream.end()
      }
      upstream.close()
    })
    request.on('error', (error) => {
      this.emitDiagnostic('upstream_error', errorReason(error, 'upstream_stream_error'), 502)
      this.fail(502)
    })
  }

  private forwardResponse(
    incoming: IncomingHttpHeaders,
    request: ReturnType<ClientHttp2Session['request']>
  ): void {
    const { stream } = this.context
    if (stream.destroyed || stream.closed) return
    stream.respond(forwardedResponseHeaders(incoming), { waitForTrailers: true })
    this.responded = true
    request.on('data', (chunk: Buffer | string) => {
      this.upstreamChunksForwarded += 1
      this.upstreamBytesForwarded +=
        typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
    })
    request.pipe(stream, { end: false })
  }

  private forwardTrailers(): void {
    const { stream } = this.context
    if (stream.destroyed) return
    const forwarded: OutgoingHttpHeaders = {}
    for (const name of ['grpc-status', 'grpc-message']) {
      if (typeof this.trailers[name] === 'string') forwarded[name] = this.trailers[name]
    }
    stream.sendTrailers(forwarded)
  }

  private closeUpstream(): void {
    if (this.request && !this.request.closed) this.request.close()
    if (this.upstream && !this.upstream.closed) this.upstream.destroy()
  }

  private emitDiagnostic(
    phase: CursorGatewayDiagnostic['phase'],
    reason: string,
    status?: number
  ): void {
    if (this.diagnosticEmitted) return
    this.diagnosticEmitted = true
    try {
      this.context.options.onDiagnostic?.({
        phase,
        ...(status === undefined ? {} : { status }),
        reason,
        ...(this.model ? { model: this.model } : {}),
        clientFramesForwarded: this.clientFramesForwarded,
        clientBytesForwarded: this.clientBytesForwarded,
        upstreamChunksForwarded: this.upstreamChunksForwarded,
        upstreamBytesForwarded: this.upstreamBytesForwarded,
        responded: this.responded,
        durationMs: Math.max(0, Date.now() - this.startedAt)
      })
    } catch {
      /* Diagnostics observers must never disrupt stream handling. */
    }
  }

  private fail(status: number): void {
    this.closeUpstream()
    if (!this.responded) reject(this.context.stream, status)
    else if (!this.context.stream.destroyed) this.context.stream.close()
  }
}

/** A desktop-only h2c endpoint that never exposes the real Cursor bearer to the worker. */
export async function createScopedCursorH2Gateway(
  options: ScopedCursorH2GatewayOptions
): Promise<ScopedCursorH2Gateway> {
  if (!options.token || !options.allowedModelIds.length || options.signal?.aborted) {
    throw new Error('Cursor gateway requires an active scoped lease')
  }
  const allowed = new Set(options.allowedModelIds)
  const sessions = new Set<ServerHttp2Session>()
  const upstreamSessions = new Set<ClientHttp2Session>()
  const streams = new Set<ServerHttp2Stream>()
  let retired = false
  let closing: Promise<void> | undefined
  const server: Http2Server = http2.createServer()

  server.on('session', (session) => {
    sessions.add(session)
    session.once('close', () => sessions.delete(session))
  })
  server.on('stream', (stream, headers) => {
    streams.add(stream)
    stream.once('close', () => streams.delete(stream))
    const context: GatewayRequestContext = {
      stream,
      headers,
      options,
      allowed,
      upstreamSessions,
      isRetired: () => retired
    }
    if (!isAuthorizedRequest(context)) {
      reject(stream, 403)
      return
    }

    // Parse and bound every Connect frame before forwarding it. In particular,
    // a second runRequest cannot change models after the first was authorized.
    void new ScopedRequestForwarder(context).run()
  })

  const close = async (): Promise<void> => {
    if (closing) return closing
    retired = true
    options.signal?.removeEventListener('abort', onAbort)
    for (const stream of streams) stream.destroy()
    for (const session of sessions) session.destroy()
    for (const session of upstreamSessions) session.destroy()
    closing = new Promise<void>((resolve) => server.close(() => resolve()))
    return closing
  }
  const onAbort = (): void => {
    void close()
  }
  try {
    await new Promise<void>((resolve, rejectStart) => {
      server.once('error', rejectStart)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', rejectStart)
        resolve()
      })
    })
    server.on('error', () => {
      void close()
    })
    const address = server.address()
    if (!address || typeof address === 'string')
      throw new Error('Cursor gateway address unavailable')
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted) throw new Error('Cursor gateway lease retired')
    return { port: address.port, close }
  } catch (error) {
    await close()
    throw error
  }
}
