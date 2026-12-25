import { isRecord } from '../../../shared/guards'
import { isStreamedErrorText } from '../../../shared/streamErrorText'
import { isOpaqueExecutionTool } from '../deliverables/run-artifact-ledger'
import { isThinkingLoopInterruptedMessage } from '../engine/phi-extension/lib/thinking-loop-guard'
import type {
  SessionEventPersistenceDeps,
  SessionEventPersistenceRun
} from './session-event-persistence'
import { summaryTimestampMs, toolArgsForPersistence } from './session-event-payload-projection'

function authoritativeThinkingText(part: Record<string, unknown>): string | undefined {
  if (typeof part.thinking === 'string' && part.thinking.length > 0) return part.thinking
  if (typeof part.text === 'string' && part.text.length > 0) return part.text
  return undefined
}

function authoritativeThinkingDurationMs(part: unknown): number | undefined {
  if (!isRecord(part)) return undefined
  const raw = part.duration
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : undefined
}

function resolveThinkingDurationMs(
  run: SessionEventPersistenceRun,
  streamedIndex: number | undefined,
  endedAtMs: number,
  fallbackDurationMs?: number
): number | undefined {
  const startedAtMs =
    streamedIndex !== undefined ? run.thinkingBlockStartedAtMs.get(streamedIndex) : undefined
  if (startedAtMs !== undefined) return Math.max(0, endedAtMs - startedAtMs)
  return fallbackDurationMs
}

interface MatchedThinkingBlocks {
  readonly partToStreamedIndex: Map<number, number>
  readonly orphanStreamedIndices: number[]
}

function matchThinkingBlocks(
  run: SessionEventPersistenceRun,
  contentParts: readonly unknown[],
  suppressOrphans = false
): MatchedThinkingBlocks {
  const authoritativeIndices: number[] = []
  for (let i = 0; i < contentParts.length; i += 1) {
    const part = contentParts[i]
    if (isRecord(part) && part.type === 'thinking') {
      authoritativeIndices.push(i)
    }
  }
  const streamedIndices = [...run.thinkingBlocks.keys()].sort((left, right) => left - right)
  const partToStreamedIndex = new Map<number, number>()
  const matchedStreamed = new Set<number>()

  // Pass 1: exact contentIndex alignment preserves identity when earlier blocks were dropped.
  for (const partIndex of authoritativeIndices) {
    if (run.thinkingBlocks.has(partIndex) && !matchedStreamed.has(partIndex)) {
      partToStreamedIndex.set(partIndex, partIndex)
      matchedStreamed.add(partIndex)
    }
  }

  // Pass 2: ordered fallback pairs remaining streamed entries with shifted authoritative parts.
  const unmatchedAuth = authoritativeIndices.filter((index) => !partToStreamedIndex.has(index))
  const unmatchedStreamed = streamedIndices.filter((index) => !matchedStreamed.has(index))
  const fallbackCount = Math.min(unmatchedAuth.length, unmatchedStreamed.length)
  for (let i = 0; i < fallbackCount; i += 1) {
    partToStreamedIndex.set(unmatchedAuth[i], unmatchedStreamed[i])
    matchedStreamed.add(unmatchedStreamed[i])
  }

  return {
    partToStreamedIndex,
    orphanStreamedIndices: suppressOrphans
      ? []
      : streamedIndices.filter((index) => !matchedStreamed.has(index))
  }
}

function collectCompletedThinkingBlocks(
  run: SessionEventPersistenceRun,
  message: unknown
): Array<{ streamedIndex?: number; content: string; fallbackDurationMs?: number }> {
  const record = isRecord(message) ? message : undefined
  const contentParts =
    record?.role === 'assistant' && Array.isArray(record.content) ? record.content : []
  const matched = matchThinkingBlocks(run, contentParts, isThinkingLoopInterruptedMessage(message))
  const blocks: Array<{
    orderIndex: number
    streamedIndex?: number
    content: string
    fallbackDurationMs?: number
    orphan: boolean
  }> = []
  for (let partIndex = 0; partIndex < contentParts.length; partIndex += 1) {
    const part = contentParts[partIndex]
    if (!isRecord(part) || part.type !== 'thinking') continue
    const streamedIndex = matched.partToStreamedIndex.get(partIndex)
    const content =
      authoritativeThinkingText(part) ??
      (streamedIndex !== undefined ? run.thinkingBlocks.get(streamedIndex) : undefined)
    if (typeof content === 'string' && content) {
      blocks.push({
        orderIndex: partIndex,
        streamedIndex,
        content,
        fallbackDurationMs: authoritativeThinkingDurationMs(part),
        orphan: false
      })
    }
  }
  for (const streamedIndex of matched.orphanStreamedIndices) {
    const content = run.thinkingBlocks.get(streamedIndex)
    if (content) {
      blocks.push({ orderIndex: streamedIndex, streamedIndex, content, orphan: true })
    }
  }
  blocks.sort(
    (left, right) =>
      left.orderIndex - right.orderIndex || Number(right.orphan) - Number(left.orphan)
  )
  return blocks
}

export function persistCompletedThinkingBlocks(
  run: SessionEventPersistenceRun,
  summary: Record<string, unknown>,
  deps: SessionEventPersistenceDeps
): void {
  const thinkingBlocks = collectCompletedThinkingBlocks(run, summary.message)
  const thinkingEndedAtMs = summaryTimestampMs(summary)
  run.thinkingBlocks.clear()
  for (const { streamedIndex, content, fallbackDurationMs } of thinkingBlocks) {
    if (!content) continue
    const durationMs = resolveThinkingDurationMs(
      run,
      streamedIndex,
      thinkingEndedAtMs,
      fallbackDurationMs
    )
    deps.storage.appendSessionEvent(run.phiSessionId, {
      type: 'assistant_thinking_completed',
      runId: run.runId,
      content,
      ...deps.shared.createdAtFromSummary(summary),
      ...(durationMs !== undefined ? { durationMs } : {})
    })
  }
  run.thinkingBlockStartedAtMs.clear()
}

/**
 * An error-ended assistant message can still contain answer text the model finished before the
 * stream failed. Persist that text so reopening the session matches the live timeline, but skip
 * providers that stream their error message as the assistant text.
 */
export function persistStreamedTextBeforeError(
  run: SessionEventPersistenceRun,
  summary: Record<string, unknown>,
  deps: SessionEventPersistenceDeps,
  errorMessage: string | undefined
): void {
  if (!errorMessage?.trim()) return
  const message = summary.message as { content?: unknown }
  const contentParts = Array.isArray(message.content) ? message.content : []
  let sawTextPart = false
  for (const part of contentParts) {
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string' || !part.text) {
      continue
    }
    sawTextPart = true
    if (isStreamedErrorText(part.text, errorMessage)) continue
    deps.storage.appendSessionEvent(run.phiSessionId, {
      type: 'assistant_message_finalized',
      runId: run.runId,
      content: part.text,
      ...deps.shared.createdAtFromSummary(summary)
    })
  }
  if (sawTextPart) return
  const content = deps.shared.extractAssistantText(summary.message)
  if (!content || isStreamedErrorText(content, errorMessage)) return
  deps.storage.appendSessionEvent(run.phiSessionId, {
    type: 'assistant_message_finalized',
    runId: run.runId,
    content,
    ...deps.shared.createdAtFromSummary(summary)
  })
}

interface AssistantContentPart {
  part: Record<string, unknown>
  streamedThinkingIndex?: number
  endedAtMs: number
}

function recordPendingProviderToolCall(
  run: SessionEventPersistenceRun,
  summary: Record<string, unknown>,
  part: Record<string, unknown>,
  endedAtMs: number,
  deps: SessionEventPersistenceDeps
): void {
  if (typeof part.id !== 'string') return
  const toolName = typeof part.name === 'string' ? part.name : 'tool'
  const persistedArgs = toolArgsForPersistence(toolName, part.arguments)
  if (isOpaqueExecutionTool(toolName)) {
    run.opaqueExecution ??= {}
    run.opaqueExecution.startedAtMs ??= endedAtMs
  }
  run.pendingProviderToolCalls.set(part.id, {
    toolName,
    args: persistedArgs,
    ...deps.shared.createdAtFromSummary(summary)
  })
  if (run.persistedToolCallIds.has(part.id)) return
  run.persistedToolCallIds.add(part.id)
  deps.storage.appendSessionEvent(run.phiSessionId, {
    type: 'tool_call_started',
    runId: run.runId,
    toolCallId: part.id,
    toolName,
    args: persistedArgs,
    ...deps.shared.createdAtFromSummary(summary)
  })
}

function persistAssistantContentPart(
  run: SessionEventPersistenceRun,
  summary: Record<string, unknown>,
  input: AssistantContentPart,
  deps: SessionEventPersistenceDeps
): boolean {
  const { part, streamedThinkingIndex, endedAtMs } = input
  if (part.type === 'thinking') {
    const content =
      authoritativeThinkingText(part) ??
      (streamedThinkingIndex !== undefined
        ? run.thinkingBlocks.get(streamedThinkingIndex)
        : undefined)
    if (typeof content === 'string' && content) {
      const durationMs = resolveThinkingDurationMs(
        run,
        streamedThinkingIndex,
        endedAtMs,
        authoritativeThinkingDurationMs(part)
      )
      deps.storage.appendSessionEvent(run.phiSessionId, {
        type: 'assistant_thinking_completed',
        runId: run.runId,
        content,
        ...deps.shared.createdAtFromSummary(summary),
        ...(durationMs !== undefined ? { durationMs } : {})
      })
    }
    return false
  }
  if (part.type === 'text' && typeof part.text === 'string' && part.text) {
    deps.storage.appendSessionEvent(run.phiSessionId, {
      type: 'assistant_message_finalized',
      runId: run.runId,
      content: part.text,
      ...deps.shared.createdAtFromSummary(summary)
    })
    return true
  }
  if (part.type === 'toolCall') {
    recordPendingProviderToolCall(run, summary, part, endedAtMs, deps)
  }
  return false
}

export function persistAssistantContentInOrder(
  run: SessionEventPersistenceRun,
  summary: Record<string, unknown>,
  deps: SessionEventPersistenceDeps
): void {
  const message = summary.message as { content?: unknown }
  const contentParts = Array.isArray(message.content) ? message.content : []
  const matched = matchThinkingBlocks(
    run,
    contentParts,
    isThinkingLoopInterruptedMessage(summary.message)
  )
  const orderedParts: Array<{
    part: unknown
    contentIndex: number
    streamedThinkingIndex?: number
    orphan: boolean
  }> = contentParts.map((part, contentIndex) => ({
    part,
    contentIndex,
    streamedThinkingIndex: matched.partToStreamedIndex.get(contentIndex),
    orphan: false
  }))
  for (const streamedIndex of matched.orphanStreamedIndices) {
    const content = run.thinkingBlocks.get(streamedIndex)
    if (content === undefined) continue
    orderedParts.push({
      part: { type: 'thinking', thinking: content },
      contentIndex: streamedIndex,
      streamedThinkingIndex: streamedIndex,
      orphan: true
    })
  }
  orderedParts.sort(
    (left, right) =>
      left.contentIndex - right.contentIndex || Number(right.orphan) - Number(left.orphan)
  )
  const endedAtMs = summaryTimestampMs(summary)
  let storedText = false
  for (const { part, streamedThinkingIndex } of orderedParts) {
    if (!isRecord(part)) continue
    storedText =
      persistAssistantContentPart(run, summary, { part, streamedThinkingIndex, endedAtMs }, deps) ||
      storedText
  }
  if (!storedText) {
    const content = deps.shared.extractAssistantText(summary.message)
    if (content) {
      deps.storage.appendSessionEvent(run.phiSessionId, {
        type: 'assistant_message_finalized',
        runId: run.runId,
        content,
        ...deps.shared.createdAtFromSummary(summary)
      })
    }
  }
  run.thinkingBlocks.clear()
  run.thinkingBlockStartedAtMs.clear()
}

export function recordStreamedThinkingUpdate(
  run: SessionEventPersistenceRun,
  summary: Record<string, unknown>,
  ame: { type?: string; contentIndex?: unknown; delta?: unknown; content?: unknown } | undefined
): void {
  if (
    ame?.type !== 'thinking_start' &&
    ame?.type !== 'thinking_delta' &&
    ame?.type !== 'thinking_end'
  ) {
    return
  }
  const contentIndex = typeof ame.contentIndex === 'number' ? ame.contentIndex : 0
  if (!run.thinkingBlockStartedAtMs.has(contentIndex)) {
    run.thinkingBlockStartedAtMs.set(contentIndex, summaryTimestampMs(summary))
  }
  if (ame.type === 'thinking_delta' && typeof ame.delta === 'string') {
    const prev = run.thinkingBlocks.get(contentIndex)
    if (prev === undefined || ame.delta.length > 0) {
      run.thinkingBlocks.set(contentIndex, prev === undefined ? ame.delta : `${prev}${ame.delta}`)
    }
  } else if (
    ame.type === 'thinking_end' &&
    typeof ame.content === 'string' &&
    ame.content.length > 0
  ) {
    run.thinkingBlocks.set(contentIndex, ame.content)
  }
}
