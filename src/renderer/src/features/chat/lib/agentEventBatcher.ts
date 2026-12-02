import { isRecord } from '../../../../../shared/guards'
import { extractToolText } from '../../../lib/chatItems'
import { sessionStateKeyFromAgentEvent } from '../../../stores/sessionStore'
import type { AgentEventSummary } from '../../../types'

export const DEFAULT_AGENT_EVENT_BATCH_WINDOW_MS = 32

type CoalesceKind = 'text_delta' | 'thinking_delta' | 'tool_update'

interface QueuedDeltaEntry {
  sessionKey: string
  kind: CoalesceKind
  slotKey: string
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

function isStructuralToolUpdate(event: AgentEventSummary): boolean {
  if (!isRecord(event.partialResult)) return false
  const details = event.partialResult.details
  if (!isRecord(details)) return false
  return details.kind === 'agent_step' || details.kind === 'agent_named'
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
    return null
  }

  if (
    event.type === 'tool_execution_update' &&
    typeof event.toolCallId === 'string' &&
    !isStructuralToolUpdate(event)
  ) {
    return 'tool_update'
  }

  return null
}

/** True when an agent event is a high-frequency streaming delta safe to coalesce within a frame. */
export function isCoalescableAgentEvent(event: AgentEventSummary): boolean {
  return coalesceKindOf(event) !== null
}

function batchSessionKey(event: AgentEventSummary): string {
  const key = sessionStateKeyFromAgentEvent(event)
  if (key) return key
  const path = typeof event.sessionPath === 'string' ? event.sessionPath : ''
  const cwd = typeof event.cwd === 'string' ? event.cwd : ''
  const gen = typeof event.sessionGeneration === 'number' ? String(event.sessionGeneration) : ''
  return `keyless:${path}\0${cwd}\0${gen}`
}

function slotKeyFor(sessionKey: string, kind: CoalesceKind, event: AgentEventSummary): string {
  if (kind === 'tool_update') {
    return `${sessionKey}\0tool\0${event.toolCallId ?? ''}`
  }
  const contentIndex = event.assistantMessageEvent?.contentIndex ?? 0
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
  kind: CoalesceKind
): boolean {
  const sessionKey = batchSessionKey(event)
  const slotKey = slotKeyFor(sessionKey, kind, event)
  const existingIndex = tailIndexBySlot.get(slotKey)

  if (existingIndex === undefined) {
    tailIndexBySlot.set(slotKey, queue.length)
    queue.push({
      sessionKey,
      kind,
      slotKey,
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
      queue.push({ sessionKey, kind, slotKey, event, thinkingSeed: false })
      return false
    }
    existing.event = mergeDeltaEvent(existing.event, event, true)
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
 * and plain `tool_execution_update`) per session within a short frame window while
 * flushing synchronously before any non-delta lifecycle/boundary event.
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
      if (kind !== null) {
        if (coalesceIntoQueue(queue, tailIndexBySlot, event, kind)) ensureScheduled()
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
