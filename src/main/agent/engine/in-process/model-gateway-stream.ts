import {
  classifyProviderError,
  mergeProviderErrorDetails,
  parseProviderErrorDetail,
  type ProviderErrorDetail
} from '../../../../shared/providerErrors'

export interface GatewayStreamLimits {
  readonly maxEventBytes: number
  readonly maxQueuedBytes: number
  readonly maxQueuedEvents: number
  /**
   * Maximum time in milliseconds allowed without receiving a non-empty upstream
   * chunk before the stream is aborted as stalled. Omit to use
   * `DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS`; pass `0` to disable.
   */
  readonly idleTimeoutMs?: number
}
export const DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS = 300_000

export function gatewayFailurePayload(status: number): {
  readonly type: string
  readonly message: string
} {
  if (status === 401) {
    return { type: 'authentication_error', message: 'Model gateway authentication failed' }
  }
  if (status === 402) {
    return { type: 'billing_error', message: '402 Insufficient balance' }
  }
  if (status === 429) {
    return { type: 'rate_limit_error', message: '429 Too many requests' }
  }
  if (status === 413) {
    return { type: 'context_length_error', message: 'Model request exceeds its input limit' }
  }
  if (status === 403) {
    return { type: 'configuration_error', message: 'Model request unavailable' }
  }
  if (status === 404) {
    return { type: 'configuration_error', message: '404 Model unavailable or not found' }
  }
  if (status === 408) {
    return { type: 'timeout_error', message: '408 Model request timed out' }
  }
  if (status === 400) {
    return { type: 'model_gateway_error', message: 'Invalid model request' }
  }
  if (status >= 500 && status <= 599) {
    return { type: 'service_unavailable_error', message: `${status} Model service unavailable` }
  }
  return { type: 'model_gateway_error', message: 'Model request unavailable' }
}
export const GATEWAY_STREAM_LIMITS: GatewayStreamLimits = Object.freeze({
  maxEventBytes: 64 * 1024 * 1024,
  maxQueuedBytes: 64 * 1024 * 1024,
  // Memory is bounded by bytes. A reply can outrun an SSH tunnel by thousands of small events.
  maxQueuedEvents: 65_536
})
const encoder = new TextEncoder()
const eventTypes = new Set([
  'start',
  'text_start',
  'text_delta',
  'text_end',
  'thinking_start',
  'thinking_delta',
  'thinking_end',
  'image_end',
  'toolcall_start',
  'toolcall_delta',
  'toolcall_end',
  'done',
  'error'
])
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function classifyGatewayError(
  source: Record<string, unknown>,
  identity?: GatewayModelIdentity
): ProviderErrorDetail | undefined {
  const existing = parseProviderErrorDetail(source.providerError)
  const classified = classifyProviderError({
    message: source.errorMessage,
    classificationMessage: source.errorClassificationMessage,
    status: source.errorStatus ?? source.status ?? source.statusCode,
    api: identity?.api ?? source.api,
    provider: identity?.provider ?? source.provider,
    model: identity?.id ?? source.model
  })
  return mergeProviderErrorDetails(existing, classified)
}

function safeAssistant(value: unknown, identity?: GatewayModelIdentity): unknown {
  if (!record(value)) return value
  const result = { ...value }
  const hasErrorSignal =
    result.stopReason === 'error' ||
    result.errorMessage !== undefined ||
    result.errorClassificationMessage !== undefined ||
    result.errorStatus !== undefined
  const providerError = hasErrorSignal
    ? classifyGatewayError(result, identity)
    : parseProviderErrorDetail(result.providerError)
  delete result.fallbackCreditHandle
  delete result.errorClassificationMessage
  delete result.providerError
  if (
    result.errorStatus !== undefined &&
    (typeof result.errorStatus !== 'number' ||
      !Number.isInteger(result.errorStatus) ||
      result.errorStatus < 400 ||
      result.errorStatus > 599)
  ) {
    delete result.errorStatus
  }
  if (result.errorMessage !== undefined) result.errorMessage = 'Model request failed'
  if (providerError) result.providerError = providerError
  return result
}
const contentFields: Record<string, readonly string[]> = {
  text: ['type', 'text', 'textSignature'],
  thinking: ['type', 'thinking', 'thinkingSignature', 'itemId', 'summary'],
  redactedThinking: ['type', 'data'],
  image: ['type', 'data', 'mimeType', 'detail', 'providerFile', 'url'],
  toolCall: [
    'type',
    'id',
    'name',
    'arguments',
    'thoughtSignature',
    'intent',
    'rawBlock',
    'customWireName',
    'providerMetadata'
  ],
  fallback: ['type', 'from', 'to'],
  anthropicServerTool: ['type', 'block']
}
function safeErrorContent(value: unknown): unknown[] {
  if (!Array.isArray(value)) return []
  return value.map((block) => {
    if (
      !record(block) ||
      typeof block.type !== 'string' ||
      !Object.hasOwn(contentFields, block.type)
    )
      throw new Error('Invalid model content')
    return Object.fromEntries(
      contentFields[block.type]
        .filter((key) => Object.hasOwn(block, key))
        .map((key) => [key, block[key]])
    )
  })
}
function safeUsage(value: unknown): Record<string, unknown> {
  const source = record(value) ? value : {}
  const number = (item: unknown): number =>
    typeof item === 'number' && Number.isFinite(item) && item >= 0 ? item : 0
  const cost = record(source.cost) ? source.cost : {}
  return {
    ...Object.fromEntries(
      ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'].map((key) => [
        key,
        number(source[key])
      ])
    ),
    cost: Object.fromEntries(
      ['input', 'output', 'cacheRead', 'cacheWrite', 'total'].map((key) => [key, number(cost[key])])
    )
  }
}
function safeReplayMetadata(source: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  if (
    record(source.providerPayload) &&
    ['openaiResponsesHistory', 'anthropicMessage', 'anthropicCompaction', 'cursorHistory'].includes(
      String(source.providerPayload.type)
    )
  )
    result.providerPayload = source.providerPayload
  if (record(source.requestControls)) result.requestControls = source.requestControls
  for (const key of ['duration', 'ttft', 'completedAt', 'elidedOutputTokens']) {
    if (typeof source[key] === 'number' && Number.isFinite(source[key]) && Number(source[key]) >= 0)
      result[key] = source[key]
  }
  for (const key of ['disabledFeatures', 'inputTransformations'])
    if (Array.isArray(source[key])) result[key] = source[key]
  if (typeof source.serviceTier === 'string') result.serviceTier = source.serviceTier
  return result
}

interface GatewayModelIdentity {
  provider: string
  id: string
  api: string
}

type GatewayEventProjector = (event: Record<string, unknown>) => Record<string, unknown> | undefined

function safeErrorMessage(reason: string, api: string, errorMessage: unknown): string {
  if (reason === 'aborted') return 'Model request aborted'
  // Preserve this fixed SDK diagnostic so the remote session can continue
  // retained Cursor output. Arbitrary provider text stays private.
  if (api === 'cursor-agent' && errorMessage === 'Cursor stream ended before turnEnded') {
    return 'Cursor stream ended before turnEnded'
  }
  return 'Model request failed'
}

function safeErrorExtras(original: Record<string, unknown>): Record<string, unknown> {
  const extras: Record<string, unknown> = {}
  if (
    typeof original.errorId === 'number' &&
    Number.isSafeInteger(original.errorId) &&
    original.errorId >= 0
  ) {
    extras.errorId = original.errorId
  }
  if (original.requestBodyReadTimeoutFullReplay === true) {
    extras.requestBodyReadTimeoutFullReplay = true
  }
  if (
    typeof original.errorStatus === 'number' &&
    Number.isInteger(original.errorStatus) &&
    original.errorStatus >= 400 &&
    original.errorStatus <= 599
  ) {
    extras.errorStatus = original.errorStatus
  }
  return extras
}

function safeErrorEvent(
  value: Record<string, unknown>,
  identity: GatewayModelIdentity
): { bytes: Uint8Array; terminal: boolean } {
  const reason = value.reason === 'aborted' ? 'aborted' : 'error'
  const original: Record<string, unknown> = record(value.error)
    ? value.error
    : {
        ...(typeof value.errorMessage === 'string' ? { errorMessage: value.errorMessage } : {}),
        ...(typeof value.errorClassificationMessage === 'string'
          ? { errorClassificationMessage: value.errorClassificationMessage }
          : {}),
        ...(value.errorStatus !== undefined ? { errorStatus: value.errorStatus } : {}),
        ...(value.status !== undefined ? { status: value.status } : {}),
        ...(value.statusCode !== undefined ? { statusCode: value.statusCode } : {}),
        ...(value.providerError !== undefined ? { providerError: value.providerError } : {})
      }
  const providerError = reason === 'aborted' ? undefined : classifyGatewayError(original, identity)
  const error = {
    role: 'assistant',
    content: safeErrorContent(original.content),
    api: identity.api,
    provider: identity.provider,
    model: identity.id,
    usage: safeUsage(original.usage),
    ...safeReplayMetadata(original),
    stopReason: reason,
    errorMessage: safeErrorMessage(reason, identity.api, original.errorMessage),
    ...(providerError ? { providerError } : {}),
    timestamp:
      typeof original.timestamp === 'number' && Number.isFinite(original.timestamp)
        ? original.timestamp
        : Date.now(),
    ...safeErrorExtras(original)
  }
  return {
    bytes: encoder.encode(`data: ${JSON.stringify({ type: 'error', reason, error })}\n\n`),
    terminal: true
  }
}

export interface GatewayStreamOptions {
  readonly coalesceCompactDeltas?: boolean
}

const COALESCABLE_DELTA_TYPES = new Set<string>(['text_delta', 'thinking_delta', 'toolcall_delta'])
type CoalescableDeltaType = 'text_delta' | 'thinking_delta' | 'toolcall_delta'
type SafeEventResult =
  | { readonly kind: 'raw'; readonly bytes: Uint8Array; readonly terminal: boolean }
  | {
      readonly kind: 'delta'
      readonly type: CoalescableDeltaType
      readonly contentIndex: number
      readonly delta: string
      readonly terminal: false
    }
type QueuedFrame =
  | { readonly kind: 'raw'; readonly bytes: Uint8Array }
  | {
      readonly kind: 'delta'
      readonly type: CoalescableDeltaType
      readonly contentIndex: number
      readonly deltas: string[]
      byteLength: number
    }

function isCoalescableCompactDelta(
  value: Record<string, unknown>
): value is { type: CoalescableDeltaType; contentIndex: number; delta: string } {
  return (
    typeof value.type === 'string' &&
    COALESCABLE_DELTA_TYPES.has(value.type) &&
    typeof value.contentIndex === 'number' &&
    Number.isSafeInteger(value.contentIndex) &&
    value.contentIndex >= 0 &&
    typeof value.delta === 'string' &&
    Object.keys(value).length === 3
  )
}

function encodeCompactDeltaFrame(
  type: CoalescableDeltaType,
  contentIndex: number,
  delta: string
): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify({ type, contentIndex, delta })}\n\n`)
}

function compactDeltaChunkBytes(delta: string): number {
  return encoder.encode(JSON.stringify(delta)).byteLength - 2
}

function safeEvent(
  json: string,
  identity: GatewayModelIdentity,
  project?: GatewayEventProjector,
  coalesceCompactDeltas = false
): SafeEventResult {
  let value: unknown = JSON.parse(json)
  if (!record(value) || typeof value.type !== 'string' || !eventTypes.has(value.type))
    throw new Error('Invalid model stream')
  if (project) {
    const projected = project(value)
    if (!projected)
      return {
        kind: 'raw',
        bytes: new Uint8Array(),
        terminal: value.type === 'done' || value.type === 'error'
      }
    value = projected
  }
  if (!record(value)) throw new Error('Invalid model projection')
  if (value.type === 'error') {
    const errored = safeErrorEvent(value, identity)
    return { kind: 'raw', bytes: errored.bytes, terminal: errored.terminal }
  }
  if (value.partial !== undefined) value.partial = safeAssistant(value.partial, identity)
  if (value.message !== undefined) value.message = safeAssistant(value.message, identity)
  if (coalesceCompactDeltas && isCoalescableCompactDelta(value)) {
    return {
      kind: 'delta',
      type: value.type,
      contentIndex: value.contentIndex,
      delta: value.delta,
      terminal: false
    }
  }
  return {
    kind: 'raw',
    bytes: encoder.encode(`data: ${JSON.stringify(value)}\n\n`),
    terminal: value.type === 'done'
  }
}

function resolveIdleTimeoutMs(idleTimeoutMs: number | undefined): number | undefined {
  if (idleTimeoutMs === undefined) return DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS
  if (idleTimeoutMs === 0) return undefined
  if (typeof idleTimeoutMs === 'number' && Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
    return idleTimeoutMs
  }
  return DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS
}

interface BoundedGatewayStreamOptions {
  source: ReadableStream<Uint8Array>
  abortController: AbortController
  identity: GatewayModelIdentity
  onFinish: () => void
  limits: GatewayStreamLimits
  project?: GatewayEventProjector
  coalesceCompactDeltas?: boolean
}

class BoundedGatewayStream {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly decoder = new TextDecoder('utf-8', { fatal: true })
  private readonly idleTimeoutMs: number | undefined
  private readonly abortController: AbortController
  private readonly identity: GatewayModelIdentity
  private readonly onFinish: () => void
  private readonly limits: GatewayStreamLimits
  private readonly project?: GatewayEventProjector
  private readonly coalesceCompactDeltas: boolean
  private readonly queue: QueuedFrame[] = []
  private queueHead = 0
  private queuedBytes = 0
  private pendingText = ''
  private pendingSearchFrom = 0
  private pendingBytes = 0
  private seenTerminal = false
  private seenDone = false
  private ended = false
  private stopped = false
  private finished = false
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private demand:
    { controller: ReadableStreamDefaultController<Uint8Array>; resolve(): void } | undefined
  private output!: ReadableStreamDefaultController<Uint8Array>
  private readonly onAbort = (): void => this.fail(false)

  constructor(options: BoundedGatewayStreamOptions) {
    this.reader = options.source.getReader()
    this.idleTimeoutMs = resolveIdleTimeoutMs(options.limits.idleTimeoutMs)
    this.abortController = options.abortController
    this.identity = options.identity
    this.onFinish = options.onFinish
    this.limits = options.limits
    this.project = options.project
    this.coalesceCompactDeltas = options.coalesceCompactDeltas === true
  }

  createStream(): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.output = controller
          this.abortController.signal.addEventListener('abort', this.onAbort, { once: true })
          if (this.abortController.signal.aborted) this.fail()
          else void this.drain()
        },
        pull: (controller) => this.pull(controller),
        cancel: () => {
          this.fail(false)
        }
      },
      { highWaterMark: 0 }
    )
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private finish(): void {
    this.clearIdleTimer()
    if (this.finished) return
    this.finished = true
    this.abortController.signal.removeEventListener('abort', this.onAbort)
    try {
      this.onFinish()
    } catch {
      /* Cleanup observers cannot corrupt the stream. */
    }
  }

  private closeOrErrorOutput(errorOutput: boolean, reason: string): void {
    if (errorOutput) {
      try {
        this.output.error(new Error(reason))
      } catch {
        /* The consumer already closed or errored it. */
      }
      return
    }
    // A native HTTP consumer may already be canceling this stream. Turning
    // that lifecycle signal into controller.error creates a rejected pipe.
    try {
      this.output.close()
    } catch {
      /* The consumer already canceled it. */
    }
  }

  private queuedCount(): number {
    return this.queue.length - this.queueHead
  }

  private clearQueue(): void {
    this.queue.length = 0
    this.queueHead = 0
    this.queuedBytes = 0
  }

  private dequeue(): QueuedFrame | undefined {
    if (this.queueHead >= this.queue.length) return undefined
    const next = this.queue[this.queueHead]
    if (this.queueHead + 1 === this.queue.length) {
      this.queue.length = 0
      this.queueHead = 0
      return next
    }
    this.queue[this.queueHead] = undefined as unknown as QueuedFrame
    this.queueHead += 1
    if (this.queueHead >= 64 && this.queueHead * 2 >= this.queue.length) {
      this.queue.splice(0, this.queueHead)
      this.queueHead = 0
    }
    return next
  }

  private fail(errorOutput = true, reason = 'Model stream stopped'): void {
    if (this.stopped) return
    this.stopped = true
    this.clearIdleTimer()
    this.clearQueue()
    if (!this.abortController.signal.aborted) this.abortController.abort(new Error(reason))
    void this.reader.cancel().catch(() => undefined)
    this.closeOrErrorOutput(errorOutput, reason)
    this.demand?.resolve()
    this.demand = undefined
    this.finish()
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (this.stopped || this.ended || this.idleTimeoutMs === undefined) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      this.fail(true, 'Model stream idle timeout')
    }, this.idleTimeoutMs)
  }

  private pushRaw(bytes: Uint8Array): void {
    if (this.stopped || bytes.byteLength === 0) return
    if (bytes.byteLength > this.limits.maxEventBytes) {
      this.fail()
      return
    }
    if (this.demand) {
      const waiting = this.demand
      this.demand = undefined
      waiting.controller.enqueue(bytes)
      waiting.resolve()
      return
    }
    if (
      this.queuedBytes + bytes.byteLength > this.limits.maxQueuedBytes ||
      this.queuedCount() >= this.limits.maxQueuedEvents
    ) {
      this.fail()
      return
    }
    this.queue.push({ kind: 'raw', bytes })
    this.queuedBytes += bytes.byteLength
  }

  private pushCompactDelta(type: CoalescableDeltaType, contentIndex: number, delta: string): void {
    if (this.stopped) return
    const chunkBytes = compactDeltaChunkBytes(delta)
    const singleBytes = encodeCompactDeltaFrame(type, contentIndex, '').byteLength + chunkBytes
    if (singleBytes > this.limits.maxEventBytes) {
      this.fail()
      return
    }
    if (this.demand) {
      const waiting = this.demand
      this.demand = undefined
      waiting.controller.enqueue(encodeCompactDeltaFrame(type, contentIndex, delta))
      waiting.resolve()
      return
    }
    const count = this.queuedCount()
    if (count > 0) {
      const tail = this.queue[this.queue.length - 1]
      if (
        tail.kind === 'delta' &&
        tail.type === type &&
        tail.contentIndex === contentIndex &&
        tail.byteLength + chunkBytes <= this.limits.maxEventBytes
      ) {
        if (delta.length === 0) return
        if (this.queuedBytes + chunkBytes > this.limits.maxQueuedBytes) {
          this.fail()
          return
        }
        tail.deltas.push(delta)
        tail.byteLength += chunkBytes
        this.queuedBytes += chunkBytes
        return
      }
    }
    if (
      this.queuedBytes + singleBytes > this.limits.maxQueuedBytes ||
      count >= this.limits.maxQueuedEvents
    ) {
      this.fail()
      return
    }
    this.queue.push({ kind: 'delta', type, contentIndex, deltas: [delta], byteLength: singleBytes })
    this.queuedBytes += singleBytes
  }

  private handleDone(): void {
    this.clearIdleTimer()
    this.pendingText += this.decoder.decode()
    if (this.pendingText.trim() || !this.seenDone) throw new Error('Incomplete model stream')
    this.ended = true
    if (this.queuedCount() === 0) {
      this.output.close()
      this.demand?.resolve()
      this.demand = undefined
      this.finish()
    }
  }

  private consumeFrame(frame: string): boolean {
    const frameBytes = Buffer.byteLength(frame, 'utf8') + 2
    if (frameBytes > this.limits.maxEventBytes) {
      this.fail()
      return false
    }
    this.pendingBytes -= frameBytes
    const nonEmptyLines = frame.split('\n').filter((line) => line.length > 0)
    if (nonEmptyLines.length > 0 && nonEmptyLines.every((line) => line.startsWith(':'))) {
      if (this.seenDone) throw new Error('Invalid model stream')
      return true
    }
    const lines = frame.split('\n').filter((line) => line.startsWith('data:'))
    if (lines.length !== 1 || this.seenDone) throw new Error('Invalid model stream')
    const payload = lines[0].slice(5).trimStart()
    if (payload === '[DONE]') {
      if (!this.seenTerminal) throw new Error('Incomplete model stream')
      this.seenDone = true
      this.pushRaw(encoder.encode('data: [DONE]\n\n'))
      return true
    }
    if (this.seenTerminal) throw new Error('Invalid model stream')
    const event = safeEvent(payload, this.identity, this.project, this.coalesceCompactDeltas)
    this.seenTerminal = event.terminal
    if (event.kind === 'delta') {
      this.pushCompactDelta(event.type, event.contentIndex, event.delta)
    } else {
      this.pushRaw(event.bytes)
    }
    return true
  }

  private processPart(part: Uint8Array): void {
    this.pendingBytes += part.byteLength
    this.pendingText += this.decoder.decode(part, { stream: true })
    let offset = 0
    let boundary = this.pendingText.indexOf('\n\n', Math.max(0, this.pendingSearchFrom - 1))
    while (!this.stopped && boundary !== -1) {
      const frame = this.pendingText.slice(offset, boundary)
      offset = boundary + 2
      if (!this.consumeFrame(frame)) break
      boundary = this.pendingText.indexOf('\n\n', offset)
    }
    if (offset > 0) {
      this.pendingText = offset < this.pendingText.length ? this.pendingText.slice(offset) : ''
    }
    this.pendingSearchFrom = this.pendingText.length
    if (this.pendingBytes > this.limits.maxEventBytes) this.fail()
  }

  private processChunk(chunk: Uint8Array): void {
    // A read may coalesce multiple frames. Bound each frame rather than
    // rejecting a valid batch solely because its combined bytes are large.
    for (let offset = 0; offset < chunk.byteLength && !this.stopped; offset += 64 * 1024) {
      this.processPart(chunk.subarray(offset, offset + 64 * 1024))
    }
  }

  private async drain(): Promise<void> {
    try {
      this.armIdleTimer()
      while (!this.stopped) {
        const next = await this.reader.read()
        if (this.stopped) break
        if (next.done) {
          this.handleDone()
          break
        }
        // Ignore zero-byte reads so empty chunks cannot reset stall detection.
        if (next.value.byteLength === 0) continue
        this.clearIdleTimer()
        this.processChunk(next.value)
        if (!this.stopped && !this.ended) this.armIdleTimer()
      }
    } catch {
      this.fail()
    } finally {
      this.clearIdleTimer()
      this.reader.releaseLock()
    }
  }

  private pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> | void {
    const next = this.dequeue()
    if (next) {
      if (next.kind === 'raw') {
        this.queuedBytes -= next.bytes.byteLength
        controller.enqueue(next.bytes)
      } else {
        this.queuedBytes -= next.byteLength
        const delta = next.deltas.length === 1 ? next.deltas[0] : next.deltas.join('')
        controller.enqueue(encodeCompactDeltaFrame(next.type, next.contentIndex, delta))
      }
      if (this.ended && this.queuedCount() === 0) {
        controller.close()
        this.finish()
      }
      return
    }
    if (this.ended) {
      controller.close()
      this.finish()
      return
    }
    return new Promise<void>((resolve) => {
      this.demand = { controller, resolve }
    })
  }
}

/** Drain the active SDK encoder immediately; client pull alone cannot bound it. */
export function boundedGatewayStream(
  source: ReadableStream<Uint8Array>,
  abortController: AbortController,
  identity: { provider: string; id: string; api: string },
  onFinish: () => void,
  limits: GatewayStreamLimits = GATEWAY_STREAM_LIMITS,
  project?: (event: Record<string, unknown>) => Record<string, unknown> | undefined,
  options?: GatewayStreamOptions
): ReadableStream<Uint8Array> {
  return new BoundedGatewayStream({
    source,
    abortController,
    identity,
    onFinish,
    limits,
    project,
    coalesceCompactDeltas: options?.coalesceCompactDeltas
  }).createStream()
}
