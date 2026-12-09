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
function safeAssistant(value: unknown): unknown {
  if (!record(value)) return value
  const result = { ...value }
  delete result.fallbackCreditHandle
  delete result.errorClassificationMessage
  if (result.errorMessage !== undefined) result.errorMessage = 'Model request failed'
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
  const original = record(value.error) ? value.error : {}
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

function safeEvent(
  json: string,
  identity: GatewayModelIdentity,
  project?: GatewayEventProjector
): { bytes: Uint8Array; terminal: boolean } {
  let value: unknown = JSON.parse(json)
  if (!record(value) || typeof value.type !== 'string' || !eventTypes.has(value.type))
    throw new Error('Invalid model stream')
  if (project) {
    const projected = project(value)
    if (!projected)
      return { bytes: new Uint8Array(), terminal: value.type === 'done' || value.type === 'error' }
    value = projected
  }
  if (!record(value)) throw new Error('Invalid model projection')
  if (value.type === 'error') return safeErrorEvent(value, identity)
  if (value.partial !== undefined) value.partial = safeAssistant(value.partial)
  if (value.message !== undefined) value.message = safeAssistant(value.message)
  return {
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
  private readonly queue: Uint8Array[] = []
  private queuedBytes = 0
  private pendingText = ''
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

  private fail(errorOutput = true, reason = 'Model stream stopped'): void {
    if (this.stopped) return
    this.stopped = true
    this.clearIdleTimer()
    this.queue.length = 0
    this.queuedBytes = 0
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

  private push(bytes: Uint8Array): void {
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
      this.queue.length >= this.limits.maxQueuedEvents
    ) {
      this.fail()
      return
    }
    this.queue.push(bytes)
    this.queuedBytes += bytes.byteLength
  }

  private handleDone(): void {
    this.clearIdleTimer()
    this.pendingText += this.decoder.decode()
    if (this.pendingText.trim() || !this.seenDone) throw new Error('Incomplete model stream')
    this.ended = true
    if (!this.queue.length) {
      this.output.close()
      this.demand?.resolve()
      this.demand = undefined
      this.finish()
    }
  }

  private consumeFrame(frame: string, boundary: number): boolean {
    const frameBytes = encoder.encode(frame).byteLength + 2
    if (frameBytes > this.limits.maxEventBytes) {
      this.fail()
      return false
    }
    this.pendingText = this.pendingText.slice(boundary + 2)
    this.pendingBytes -= frameBytes
    const lines = frame.split('\n').filter((line) => line.startsWith('data:'))
    if (lines.length !== 1 || this.seenDone) throw new Error('Invalid model stream')
    const payload = lines[0].slice(5).trimStart()
    if (payload === '[DONE]') {
      if (!this.seenTerminal) throw new Error('Incomplete model stream')
      this.seenDone = true
      this.push(encoder.encode('data: [DONE]\n\n'))
      return true
    }
    if (this.seenTerminal) throw new Error('Invalid model stream')
    const event = safeEvent(payload, this.identity, this.project)
    this.seenTerminal = event.terminal
    this.push(event.bytes)
    return true
  }

  private processPart(part: Uint8Array): void {
    this.pendingBytes += part.byteLength
    this.pendingText += this.decoder.decode(part, { stream: true })
    let boundary: number
    while (!this.stopped && (boundary = this.pendingText.indexOf('\n\n')) !== -1) {
      const frame = this.pendingText.slice(0, boundary)
      if (!this.consumeFrame(frame, boundary)) break
    }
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
    const next = this.queue.shift()
    if (next) {
      this.queuedBytes -= next.byteLength
      controller.enqueue(next)
      if (this.ended && !this.queue.length) {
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
  project?: (event: Record<string, unknown>) => Record<string, unknown> | undefined
): ReadableStream<Uint8Array> {
  return new BoundedGatewayStream({
    source,
    abortController,
    identity,
    onFinish,
    limits,
    project
  }).createStream()
}
