import { isRecord } from '../../shared/guards'

export const DEFAULT_STREAMING_COALESCE_INTERVAL_MS = 24

export interface StreamingEventCoalescerOptions {
  onEmit: (payload: Record<string, unknown>) => void
  intervalMs?: number
  now?: () => number
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

interface CoalesceableDeltaInfo {
  deltaType: 'text_delta' | 'thinking_delta'
  delta: string
  contentIndexKey: string
  assistantMessageEvent: Record<string, unknown>
}

interface PendingDeltaBuffer {
  sessionKey: string
  phiSessionId: string
  sessionGeneration: number | undefined
  streamKey: string
  chunks: string[]
  latestPayload: Record<string, unknown>
  latestAssistantMessageEvent: Record<string, unknown>
}

interface LastEmittedStream {
  sessionKey: string
  phiSessionId: string
  sessionGeneration: number | undefined
  streamKey: string
  atMs: number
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
  const assistantMessageEvent = payload.assistantMessageEvent
  if (!isRecord(assistantMessageEvent)) return null
  const deltaType = assistantMessageEvent.type
  if (deltaType !== 'text_delta' && deltaType !== 'thinking_delta') return null
  if (typeof assistantMessageEvent.delta !== 'string') return null
  const contentIndexKey =
    typeof assistantMessageEvent.contentIndex === 'number' &&
    Number.isFinite(assistantMessageEvent.contentIndex)
      ? String(assistantMessageEvent.contentIndex)
      : ''
  return {
    deltaType,
    delta: assistantMessageEvent.delta,
    contentIndexKey,
    assistantMessageEvent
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
  deltaType: 'text_delta' | 'thinking_delta'
}): string {
  return `${parts.sessionKey}\0${parts.phiSessionId}\0${parts.sessionGeneration ?? ''}\0${parts.runId}\0${parts.contentIndexKey}\0${parts.deltaType}`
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

function materializePendingPayload(pending: PendingDeltaBuffer): Record<string, unknown> {
  if (pending.chunks.length === 1) return pending.latestPayload
  return {
    ...pending.latestPayload,
    assistantMessageEvent: {
      ...pending.latestAssistantMessageEvent,
      delta: pending.chunks.join('')
    }
  }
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
    return this.pending ? this.pending.chunks.length : 0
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

  publish(payload: Record<string, unknown>, sessionKey?: string): void {
    if (this.intervalMs <= 0) {
      this.onEmit(payload)
      return
    }

    const deltaInfo = extractCoalesceableDelta(payload)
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
      deltaType: deltaInfo.deltaType
    })

    if (this.pending !== null) {
      if (this.pending.streamKey === streamKey) {
        this.pending.chunks.push(deltaInfo.delta)
        this.pending.latestPayload = payload
        this.pending.latestAssistantMessageEvent = deltaInfo.assistantMessageEvent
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
      this.emitImmediateDelta(
        payload,
        {
          sessionKey: resolvedSessionKey,
          phiSessionId,
          sessionGeneration,
          streamKey
        },
        nowMs
      )
      return
    }

    this.pending = {
      sessionKey: resolvedSessionKey,
      phiSessionId,
      sessionGeneration,
      streamKey,
      chunks: [deltaInfo.delta],
      latestPayload: payload,
      latestAssistantMessageEvent: deltaInfo.assistantMessageEvent
    }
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
