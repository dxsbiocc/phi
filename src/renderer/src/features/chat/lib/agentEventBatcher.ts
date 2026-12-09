import { extractToolText } from '../../../lib/chatItems'
import { sessionStateKeyFromAgentEvent } from '../../../stores/sessionStore'
import type { AgentEventSummary } from '../../../types'
import { isPlainToolOutputUpdate } from './plainToolOutputUpdate'

export const DEFAULT_AGENT_EVENT_BATCH_WINDOW_MS = 100

type CoalesceKind = 'text_delta' | 'thinking_delta' | 'toolcall_delta' | 'tool_update'

interface QueuedDeltaEntry {
  event: AgentEventSummary
  /**
   * True for the first thinking_delta queued for a slot when a subsequent
   * thinking_delta in the same window arrives with a different `createdAt`.
   * Preserving the initial timestamp keeps thinking block `createdAt` and
   * `durationMs` identical to unbatched reduction.
   */
  thinkingSeed?: boolean
}

export interface AgentEventBatcherOptions {
  /** Called with a non-empty, coalesced batch of streaming delta events. */
  onFlushBatch: (events: readonly AgentEventSummary[]) => void
  /** Called immediately for boundary events after flushing any buffered deltas. */
  onImmediateEvent: (event: AgentEventSummary) => void
  /** Coalescing window in milliseconds for the default timer scheduler. */
  windowMs?: number
  /** Custom flush scheduler (returns a cancel function). Primarily for deterministic tests. */
  scheduleFlush?: (callback: () => void) => () => void
}

export interface AgentEventBatcher {
  /** Enqueues coalescable streaming deltas or flushes immediately before boundary events. */
  push: (event: AgentEventSummary) => void
  /** Synchronously flushes any buffered deltas and cancels the pending flush timer. */
  flush: () => void
  /** Cancels any pending flush timer and discards buffered deltas without emitting them. */
  cancel: () => void
  /** Returns the number of coalesced events currently buffered. */
  pendingCount: () => number
}

function coalesceKindOf(event: AgentEventSummary): CoalesceKind | null {
  if (event.type === 'message_update' && event.message?.role === 'assistant') {
    const ame = event.assistantMessageEvent
    if (
      (ame?.type === 'text_delta' || ame?.type === 'thinking_delta') &&
      typeof ame.delta === 'string'
    ) {
      return ame.type
    }
    if (
      ame?.type === 'toolcall_delta' &&
      (typeof ame.delta === 'string' ||
        typeof ame.receivedBytes === 'number' ||
        typeof ame.previewHead === 'string')
    ) {
      return 'toolcall_delta'
    }
    return null
  }

  if (isPlainToolOutputUpdate(event)) {
    return 'tool_update'
  }

  return null
}

/** True when a modern session event is a streaming delta safe to coalesce within a frame. */
export function isCoalescableAgentEvent(event: AgentEventSummary): boolean {
  return Boolean(event.phiSessionId) && coalesceKindOf(event) !== null
}

function slotKeyFor(sessionKey: string, kind: CoalesceKind, event: AgentEventSummary): string {
  if (kind === 'tool_update') {
    return `${sessionKey}\0tool\0${event.toolCallId ?? ''}`
  }
  const contentIndex = event.assistantMessageEvent?.contentIndex ?? 0
  if (kind === 'toolcall_delta') {
    const toolCallId = event.assistantMessageEvent?.toolCallId ?? ''
    return `${sessionKey}\0toolcall_delta\0${contentIndex}\0${toolCallId}`
  }
  return `${sessionKey}\0${kind}\0${contentIndex}`
}

function mergeDeltaEvent(
  existing: AgentEventSummary,
  incoming: AgentEventSummary,
  updateTimestamp: boolean
): AgentEventSummary {
  const prevDelta = existing.assistantMessageEvent?.delta ?? ''
  const nextDelta = incoming.assistantMessageEvent?.delta ?? ''
  return {
    ...existing,
    ...(updateTimestamp && incoming.createdAt !== undefined
      ? { createdAt: incoming.createdAt }
      : {}),
    assistantMessageEvent: {
      ...existing.assistantMessageEvent,
      ...incoming.assistantMessageEvent,
      delta: `${prevDelta}${nextDelta}`
    }
  }
}

function mergeToolCallDeltaEvent(
  existing: AgentEventSummary,
  incoming: AgentEventSummary
): AgentEventSummary {
  const prevAme = existing.assistantMessageEvent ?? {}
  const nextAme = incoming.assistantMessageEvent ?? {}
  return {
    ...existing,
    assistantMessageEvent: {
      ...prevAme,
      ...nextAme,
      toolCallId: nextAme.toolCallId ?? prevAme.toolCallId,
      toolName: nextAme.toolName ?? prevAme.toolName,
      receivedBytes: nextAme.receivedBytes ?? prevAme.receivedBytes,
      previewHead: nextAme.previewHead ?? prevAme.previewHead,
      delta: ''
    }
  }
}

function defaultScheduleFlush(windowMs: number): (callback: () => void) => () => void {
  return (callback: () => void) => {
    const timer = globalThis.setTimeout(callback, windowMs)
    return () => {
      globalThis.clearTimeout(timer)
    }
  }
}

function coalesceIntoQueue(
  queue: QueuedDeltaEntry[],
  tailIndexBySlot: Map<string, number>,
  event: AgentEventSummary,
  kind: CoalesceKind,
  sessionKey: string
): boolean {
  const slotKey = slotKeyFor(sessionKey, kind, event)
  const existingIndex = tailIndexBySlot.get(slotKey)

  if (existingIndex === undefined) {
    tailIndexBySlot.set(slotKey, queue.length)
    queue.push({
      event,
      ...(kind === 'thinking_delta' ? { thinkingSeed: true } : {})
    })
    return true
  }

  const existing = queue[existingIndex]

  if (kind === 'text_delta') {
    // text_delta only consumes createdAt when creating the block, so preserve the earliest one.
    existing.event = mergeDeltaEvent(existing.event, event, false)
    return false
  }

  if (kind === 'thinking_delta') {
    if (existing.thinkingSeed && event.createdAt !== existing.event.createdAt) {
      // Keep the seed entry at the earliest timestamp so thinkingStartedAtMs/createdAt match
      // unbatched execution, and coalesce all remaining deltas in this window into one tail entry.
      tailIndexBySlot.set(slotKey, queue.length)
      queue.push({ event, thinkingSeed: false })
      return false
    }
    existing.event = mergeDeltaEvent(existing.event, event, true)
    return false
  }

  if (kind === 'toolcall_delta') {
    existing.event = mergeToolCallDeltaEvent(existing.event, event)
    return false
  }

  // Plain tool_execution_update carries cumulative partial output. Replace the buffered event
  // when the newer update has non-empty text (or when the buffered one also had no text).
  const incomingText = extractToolText(event.partialResult)
  const existingText = extractToolText(existing.event.partialResult)
  if (incomingText || !existingText) {
    existing.event = event
  }
  return false
}

/**
 * Coalesces high-frequency streaming agent events (`text_delta`, `thinking_delta`,
 * `toolcall_delta`, and plain `tool_execution_update`) per session within a short frame
 * window (<= 10Hz by default) while flushing synchronously before any non-delta
 * lifecycle/boundary event.
 */
export function createAgentEventBatcher(options: AgentEventBatcherOptions): AgentEventBatcher {
  const windowMs = options.windowMs ?? DEFAULT_AGENT_EVENT_BATCH_WINDOW_MS
  const schedule = options.scheduleFlush ?? defaultScheduleFlush(windowMs)

  let queue: QueuedDeltaEntry[] = []
  const tailIndexBySlot = new Map<string, number>()
  let cancelScheduled: (() => void) | null = null

  const clearScheduled = (): void => {
    if (!cancelScheduled) return
    const cancel = cancelScheduled
    cancelScheduled = null
    cancel()
  }

  const flush = (): void => {
    clearScheduled()
    if (queue.length === 0) return
    const drained = queue.map((entry) => entry.event)
    queue = []
    tailIndexBySlot.clear()
    options.onFlushBatch(drained)
  }

  const ensureScheduled = (): void => {
    if (cancelScheduled) return
    cancelScheduled = schedule(() => {
      cancelScheduled = null
      flush()
    })
  }

  return {
    push(event: AgentEventSummary): void {
      const kind = coalesceKindOf(event)
      // Legacy events without a canonical Phi identity may belong to the same active
      // session as a keyed delta. Flush before routing them to prevent AB + X = ABX
      // when the real stream order was A, X, B.
      const sessionKey = event.phiSessionId && sessionStateKeyFromAgentEvent(event)
      if (kind !== null && sessionKey) {
        if (coalesceIntoQueue(queue, tailIndexBySlot, event, kind, sessionKey)) ensureScheduled()
        return
      }
      flush()
      options.onImmediateEvent(event)
    },

    flush,

    cancel(): void {
      clearScheduled()
      queue = []
      tailIndexBySlot.clear()
    },

    pendingCount(): number {
      return queue.length
    }
  }
}
