import { isRecord } from '../../shared/guards'

export const DEFAULT_STREAMING_COALESCE_INTERVAL_MS = 24

export interface StreamingEventCoalescerOptions {
  onEmit: (payload: Record<string, unknown>) => void
  intervalMs?: number
  now?: () => number
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

type CoalesceableDeltaType = 'text_delta' | 'thinking_delta' | 'toolcall_delta'

interface CoalesceableDeltaInfo {
  deltaType: CoalesceableDeltaType
  delta: string
  contentIndexKey: string
  toolCallId: string
  assistantMessageEvent: Record<string, unknown>
}

interface PendingDeltaBuffer {
  deltaType: CoalesceableDeltaType
  sessionKey: string
  phiSessionId: string
  sessionGeneration: number | undefined
  streamKey: string
  chunkCount: number
  chunks: string[]
  toolCallId?: string
  toolName?: string
  latestPayload: Record<string, unknown>
  latestAssistantMessageEvent: Record<string, unknown>
}

interface LastEmittedStream {
  sessionKey: string
  phiSessionId: string
  sessionGeneration: number | undefined
  streamKey: string
  toolName?: string
  atMs: number
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function finiteNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function compactToolcallDeltaPayload(
  payload: Record<string, unknown>,
  ame: Record<string, unknown>,
  fallbackMeta?: { toolCallId?: string; toolName?: string }
): Record<string, unknown> {
  const assistantMessageEvent: Record<string, unknown> = {
    type: 'toolcall_delta',
    delta: ''
  }
  if (typeof ame.contentIndex === 'number' && Number.isFinite(ame.contentIndex)) {
    assistantMessageEvent.contentIndex = ame.contentIndex
  }
  const toolCallId = nonEmptyString(ame.toolCallId) ?? fallbackMeta?.toolCallId
  const toolName = nonEmptyString(ame.toolName) ?? fallbackMeta?.toolName
  const receivedBytes = finiteNonNegativeNumber(ame.receivedBytes)
  if (toolCallId) assistantMessageEvent.toolCallId = toolCallId
  if (toolName) assistantMessageEvent.toolName = toolName
  if (receivedBytes !== undefined) assistantMessageEvent.receivedBytes = receivedBytes
  if (typeof ame.previewHead === 'string') assistantMessageEvent.previewHead = ame.previewHead

  const rawMessage = isRecord(payload.message) ? payload.message : undefined
  const message: Record<string, unknown> = { role: 'assistant', content: [] }
  if (rawMessage && typeof rawMessage.timestamp === 'number') {
    message.timestamp = rawMessage.timestamp
  }

  return { ...payload, message, assistantMessageEvent }
}

/**
 * Strips O(accumulated_message) `message.content` and `assistantMessageEvent.partial`
 * from `text_delta` / `thinking_delta` IPC frames while preserving non-content metadata,
 * turning O(N^2) Electron structured-clone IPC traffic on long streams into O(N).
 */
function compactTextOrThinkingDeltaPayload(
  payload: Record<string, unknown>,
  ame: Record<string, unknown>,
  deltaType: 'text_delta' | 'thinking_delta',
  delta: string
): Record<string, unknown> {
  const rawPartial = isRecord(ame.partial) ? ame.partial : undefined
  const hasPartialContent = rawPartial !== undefined && Array.isArray(rawPartial.content)
  let nextAme: Record<string, unknown>
  if (hasPartialContent) {
    const restAme = { ...ame }
    delete restAme.partial
    nextAme = { ...restAme, type: deltaType, delta }
  } else if (ame.delta === delta && ame.type === deltaType) {
    nextAme = ame
  } else {
    nextAme = { ...ame, type: deltaType, delta }
  }

  const rawMessage = isRecord(payload.message) ? payload.message : undefined
  const hasMessageContent =
    rawMessage !== undefined && Array.isArray(rawMessage.content) && rawMessage.content.length > 0
  if (!hasMessageContent && nextAme === ame) {
    return payload
  }
  const nextMessage = hasMessageContent ? { ...rawMessage, content: [] } : payload.message
  return {
    ...payload,
    ...(nextMessage !== payload.message ? { message: nextMessage } : {}),
    ...(nextAme !== ame ? { assistantMessageEvent: nextAme } : {})
  }
}

function isCoalesceableDeltaType(value: unknown): value is CoalesceableDeltaType {
  return value === 'text_delta' || value === 'thinking_delta' || value === 'toolcall_delta'
}

function hasValidDeltaPayload(
  deltaType: CoalesceableDeltaType,
  ame: Record<string, unknown>
): boolean {
  if (typeof ame.delta === 'string') return true
  if (deltaType !== 'toolcall_delta') return false
  return (
    finiteNonNegativeNumber(ame.receivedBytes) !== undefined || typeof ame.previewHead === 'string'
  )
}

function extractCoalesceableDelta(payload: Record<string, unknown>): CoalesceableDeltaInfo | null {
  if (payload.type !== 'message_update') return null
  if (
    isRecord(payload.message) &&
    typeof payload.message.role === 'string' &&
    payload.message.role !== 'assistant'
  ) {
    return null
  }
  const ame = payload.assistantMessageEvent
  if (!isRecord(ame) || !isCoalesceableDeltaType(ame.type)) return null
  if (!hasValidDeltaPayload(ame.type, ame)) return null
  const contentIndexKey =
    typeof ame.contentIndex === 'number' && Number.isFinite(ame.contentIndex)
      ? String(ame.contentIndex)
      : ''
  return {
    deltaType: ame.type,
    delta: typeof ame.delta === 'string' ? ame.delta : '',
    contentIndexKey,
    toolCallId: ame.type === 'toolcall_delta' ? (nonEmptyString(ame.toolCallId) ?? '') : '',
    assistantMessageEvent: ame
  }
}

function resolveSessionKey(payload: Record<string, unknown>, explicitSessionKey?: string): string {
  if (explicitSessionKey !== undefined) return explicitSessionKey
  if (typeof payload.phiSessionId === 'string') return payload.phiSessionId
  if (typeof payload.sessionPath === 'string') return payload.sessionPath
  return ''
}

function resolveSessionGeneration(payload: Record<string, unknown>): number | undefined {
  return typeof payload.sessionGeneration === 'number' && Number.isFinite(payload.sessionGeneration)
    ? payload.sessionGeneration
    : undefined
}

function buildStreamKey(parts: {
  sessionKey: string
  phiSessionId: string
  sessionGeneration: number | undefined
  runId: string
  contentIndexKey: string
  toolCallId: string
  deltaType: CoalesceableDeltaType
}): string {
  return `${parts.sessionKey}\0${parts.phiSessionId}\0${parts.sessionGeneration ?? ''}\0${parts.runId}\0${parts.contentIndexKey}\0${parts.toolCallId}\0${parts.deltaType}`
}

function matchesSessionTarget(
  targetSessionKey: string,
  targetGeneration: number | undefined,
  entry: { sessionKey: string; phiSessionId: string; sessionGeneration: number | undefined }
): boolean {
  const keyMatches =
    entry.sessionKey === targetSessionKey ||
    (entry.phiSessionId !== '' && entry.phiSessionId === targetSessionKey)
  if (!keyMatches) return false
  return targetGeneration === undefined || entry.sessionGeneration === targetGeneration
}

function compactSingleDeltaPayload(
  payload: Record<string, unknown>,
  deltaInfo: CoalesceableDeltaInfo
): Record<string, unknown> {
  return deltaInfo.deltaType === 'toolcall_delta'
    ? compactToolcallDeltaPayload(payload, deltaInfo.assistantMessageEvent)
    : compactTextOrThinkingDeltaPayload(
        payload,
        deltaInfo.assistantMessageEvent,
        deltaInfo.deltaType,
        deltaInfo.delta
      )
}

function materializePendingPayload(pending: PendingDeltaBuffer): Record<string, unknown> {
  if (pending.deltaType === 'toolcall_delta') {
    return compactToolcallDeltaPayload(pending.latestPayload, pending.latestAssistantMessageEvent, {
      toolCallId: pending.toolCallId,
      toolName: pending.toolName
    })
  }
  const mergedDelta = pending.chunks.length === 1 ? pending.chunks[0] : pending.chunks.join('')
  return compactTextOrThinkingDeltaPayload(
    pending.latestPayload,
    pending.latestAssistantMessageEvent,
    pending.deltaType,
    mergedDelta
  )
}

/**
 * Leading+trailing main-process IPC coalescer for high-frequency LLM streaming deltas.
 *
 * Emits the first token of a stream (or after idle/non-delta events) with 0 ms latency,
 * buffers subsequent deltas for the same stream key into an O(1) chunk list within
 * `intervalMs`, and flushes synchronously in strict FIFO order before any stream switch
 * or non-delta boundary event.
 */
export class StreamingEventCoalescer {
  private readonly onEmit: (payload: Record<string, unknown>) => void
  private readonly intervalMs: number
  private readonly now: () => number
  private readonly setTimer: (
    callback: () => void,
    delayMs: number
  ) => ReturnType<typeof setTimeout>
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void
  private pending: PendingDeltaBuffer | null = null
  private timer: ReturnType<typeof setTimeout> | undefined = undefined
  private lastEmitted: LastEmittedStream | null = null

  constructor(options: StreamingEventCoalescerOptions) {
    this.onEmit = options.onEmit
    this.intervalMs = options.intervalMs ?? DEFAULT_STREAMING_COALESCE_INTERVAL_MS
    this.now = options.now ?? (() => Date.now())
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer))
  }

  get hasPending(): boolean {
    return this.pending !== null
  }

  get pendingChunkCount(): number {
    return this.pending ? this.pending.chunkCount : 0
  }

  get pendingTimerCount(): number {
    return this.timer !== undefined ? 1 : 0
  }

  private cancelTimer(): void {
    if (this.timer === undefined) return
    const activeTimer = this.timer
    this.timer = undefined
    this.clearTimer(activeTimer)
  }

  private scheduleFlush(delayMs: number): void {
    if (this.timer !== undefined) return
    const timer = this.setTimer(
      () => {
        this.timer = undefined
        this.flush()
      },
      Math.max(0, delayMs)
    )
    timer.unref?.()
    this.timer = timer
  }

  private emitImmediateDelta(
    payload: Record<string, unknown>,
    stream: Omit<LastEmittedStream, 'atMs'>,
    atMs: number
  ): void {
    this.lastEmitted = { ...stream, atMs }
    this.onEmit(payload)
  }

  private appendToPending(
    pending: PendingDeltaBuffer,
    payload: Record<string, unknown>,
    deltaInfo: CoalesceableDeltaInfo
  ): void {
    pending.chunkCount += 1
    if (deltaInfo.deltaType === 'toolcall_delta') {
      pending.toolCallId =
        nonEmptyString(deltaInfo.assistantMessageEvent.toolCallId) ?? pending.toolCallId
      pending.toolName =
        nonEmptyString(deltaInfo.assistantMessageEvent.toolName) ?? pending.toolName
    } else {
      pending.chunks.push(deltaInfo.delta)
    }
    pending.latestPayload = payload
    pending.latestAssistantMessageEvent = deltaInfo.assistantMessageEvent
  }

  private createPendingBuffer(
    stream: Omit<LastEmittedStream, 'atMs'>,
    payload: Record<string, unknown>,
    deltaInfo: CoalesceableDeltaInfo
  ): PendingDeltaBuffer {
    const isToolCall = deltaInfo.deltaType === 'toolcall_delta'
    const inheritedToolName =
      isToolCall && this.lastEmitted?.streamKey === stream.streamKey
        ? this.lastEmitted.toolName
        : undefined
    return {
      ...stream,
      deltaType: deltaInfo.deltaType,
      chunkCount: 1,
      chunks: isToolCall ? [] : [deltaInfo.delta],
      ...(isToolCall
        ? {
            toolCallId: nonEmptyString(deltaInfo.assistantMessageEvent.toolCallId),
            toolName: nonEmptyString(deltaInfo.assistantMessageEvent.toolName) ?? inheritedToolName
          }
        : {}),
      latestPayload: payload,
      latestAssistantMessageEvent: deltaInfo.assistantMessageEvent
    }
  }

  publish(payload: Record<string, unknown>, sessionKey?: string): void {
    const deltaInfo = extractCoalesceableDelta(payload)
    if (this.intervalMs <= 0) {
      this.onEmit(deltaInfo ? compactSingleDeltaPayload(payload, deltaInfo) : payload)
      return
    }

    if (!deltaInfo) {
      this.flush()
      this.lastEmitted = null
      this.onEmit(payload)
      return
    }

    const resolvedSessionKey = resolveSessionKey(payload, sessionKey)
    const phiSessionId = typeof payload.phiSessionId === 'string' ? payload.phiSessionId : ''
    const sessionGeneration = resolveSessionGeneration(payload)
    const runId = typeof payload.runId === 'string' ? payload.runId : ''
    const streamKey = buildStreamKey({
      sessionKey: resolvedSessionKey,
      phiSessionId,
      sessionGeneration,
      runId,
      contentIndexKey: deltaInfo.contentIndexKey,
      toolCallId: deltaInfo.toolCallId,
      deltaType: deltaInfo.deltaType
    })
    const stream: Omit<LastEmittedStream, 'atMs'> = {
      sessionKey: resolvedSessionKey,
      phiSessionId,
      sessionGeneration,
      streamKey,
      ...(deltaInfo.deltaType === 'toolcall_delta'
        ? { toolName: nonEmptyString(deltaInfo.assistantMessageEvent.toolName) }
        : {})
    }

    if (this.pending !== null) {
      if (this.pending.streamKey === streamKey) {
        this.appendToPending(this.pending, payload, deltaInfo)
        return
      }
      this.flush()
    }

    const nowMs = this.now()
    const elapsed =
      this.lastEmitted !== null && this.lastEmitted.streamKey === streamKey
        ? nowMs - this.lastEmitted.atMs
        : this.intervalMs

    if (elapsed < 0 || elapsed >= this.intervalMs) {
      this.emitImmediateDelta(compactSingleDeltaPayload(payload, deltaInfo), stream, nowMs)
      return
    }

    this.pending = this.createPendingBuffer(stream, payload, deltaInfo)
    this.scheduleFlush(this.intervalMs - elapsed)
  }

  flush(): void {
    this.cancelTimer()
    const current = this.pending
    if (!current) return
    this.pending = null
    this.lastEmitted = {
      sessionKey: current.sessionKey,
      phiSessionId: current.phiSessionId,
      sessionGeneration: current.sessionGeneration,
      streamKey: current.streamKey,
      ...(current.toolName ? { toolName: current.toolName } : {}),
      atMs: this.now()
    }
    this.onEmit(materializePendingPayload(current))
  }

  flushSession(sessionKey: string, sessionGeneration?: number): void {
    if (
      this.pending !== null &&
      matchesSessionTarget(sessionKey, sessionGeneration, this.pending)
    ) {
      this.flush()
    }
    if (
      this.lastEmitted !== null &&
      matchesSessionTarget(sessionKey, sessionGeneration, this.lastEmitted)
    ) {
      this.lastEmitted = null
    }
  }

  clear(): void {
    this.cancelTimer()
    this.pending = null
    this.lastEmitted = null
  }
}
