import type { AgentEventSummary, ChatItem } from '../../../types'
import { extractToolText } from '../../../lib/chatItems'
import { outputPreviewText } from '../../../lib/toolOutputPresentation'
import type { AgentEventReducerState } from '../../../lib/agentEventReducer'
import {
  completedAtField,
  createdAtField,
  eventTimestampMs
} from './agentEventTiming'
import {
  recordTranscriptContentRevision,
  recordTranscriptTailRevision
} from './agentEventContentRevision'
import {
  carryFirstToolPrefixFacts,
  firstToolIndexInBatch,
  SegmentedChatTranscript,
  type ChatTranscriptSource
} from './chatTranscriptSource'
import {
  isOrdinaryToolName,
  tailToolOperation,
  type TailToolOperation
} from './plainToolOutputUpdate'
import {
  completeToolItem,
  createOrdinaryToolItem,
  parseStreamingToolCallDelta,
  startExistingToolItem,
  updateExistingStreamingToolCall
} from './toolEventReduction'
import { uiBlocksItemFromToolEvent, unavailableUiBlocksItemFromToolEvent } from './uiBlocks'

export type AgentEventBlockState = Omit<AgentEventReducerState, 'messages'>

function createBlockId(prefix: string, contentIndex: number, nextId: number): string {
  return `${prefix}-${nextId}-${contentIndex}`
}

function findMessageIndexReverse(messages: readonly ChatItem[], id: string): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].id === id) return i
  }
  return -1
}

function createStreamingDeltaBlock(
  state: AgentEventBlockState,
  next: ChatItem[],
  event: AgentEventSummary,
  isThinking: boolean,
  contentIndex: number
): AgentEventBlockState {
  const targetId = createBlockId(isThinking ? 'thinking' : 'assistant', contentIndex, state.nextId)
  const nextId = state.nextId + 1
  let textBlockIds = state.textBlockIds
  let thinkingBlockIds = state.thinkingBlockIds
  let thinkingStartedAtMs = state.thinkingStartedAtMs

  if (isThinking) {
    thinkingBlockIds = new Map(state.thinkingBlockIds)
    thinkingBlockIds.set(contentIndex, targetId)
    if (!state.thinkingStartedAtMs.has(contentIndex)) {
      thinkingStartedAtMs = new Map(state.thinkingStartedAtMs)
      thinkingStartedAtMs.set(contentIndex, eventTimestampMs(event))
    }
    next.push({
      id: targetId,
      role: 'thinking',
      content: '',
      ...createdAtField(event.createdAt),
      durationMs: 0
    })
  } else {
    textBlockIds = new Map(state.textBlockIds)
    textBlockIds.set(contentIndex, targetId)
    next.push({ id: targetId, role: 'assistant', content: '', ...createdAtField(event.createdAt) })
  }

  const delta = event.assistantMessageEvent?.delta
  if (typeof delta === 'string') {
    appendStreamingDeltaToMessage(next, {
      index: next.length - 1,
      event,
      delta,
      isThinking,
      contentIndex,
      thinkingStartedAtMs
    })
  }
  return { textBlockIds, thinkingBlockIds, thinkingStartedAtMs, nextId }
}

function appendStreamingDeltaToMessage(
  next: ChatItem[],
  params: {
    index: number
    event: AgentEventSummary
    delta: string
    isThinking: boolean
    contentIndex: number
    thinkingStartedAtMs: Map<number, number>
  }
): void {
  const { index, event, delta, isThinking, contentIndex, thinkingStartedAtMs } = params
  const current = index >= 0 ? next[index] : null
  if (!current || (current.role !== 'assistant' && current.role !== 'thinking')) return

  const timestamp = isThinking ? eventTimestampMs(event) : 0
  const startedAt = isThinking ? (thinkingStartedAtMs.get(contentIndex) ?? timestamp) : 0
  next[index] = {
    ...current,
    ...(isThinking ? completedAtField(event.createdAt) : {}),
    content: `${current.content}${delta}`,
    ...(isThinking ? { durationMs: Math.max(0, timestamp - startedAt) } : {})
  }
}

function reduceExistingStreamingDelta(
  state: AgentEventReducerState,
  editMessages: () => ChatItem[],
  markContentChange: (index: number) => void,
  params: {
    targetId: string
    event: AgentEventSummary
    delta: unknown
    isThinking: boolean
    contentIndex: number
  }
): AgentEventReducerState {
  const { targetId, event, delta, isThinking, contentIndex } = params
  if (typeof delta !== 'string' || (!isThinking && delta.length === 0)) return state
  const index = findMessageIndexReverse(state.messages, targetId)
  const current = state.messages[index]
  if (current?.role !== 'assistant' && current?.role !== 'thinking') return state
  markContentChange(index)
  const next = editMessages()
  appendStreamingDeltaToMessage(next, {
    index,
    event,
    delta,
    isThinking,
    contentIndex,
    thinkingStartedAtMs: state.thinkingStartedAtMs
  })
  return next === state.messages ? state : { ...state, messages: next }
}

function reduceToolCallDeltaFastPath(
  state: AgentEventReducerState,
  ame: NonNullable<AgentEventSummary['assistantMessageEvent']>,
  editMessages: () => ChatItem[],
  markContentChange: (index: number) => void
): AgentEventReducerState | null {
  const parsed = parseStreamingToolCallDelta(ame)
  if (!parsed) return state
  const existingIndex = findMessageIndexReverse(state.messages, parsed.toolCallId)
  if (existingIndex < 0) return null
  const updated = updateExistingStreamingToolCall(
    state.messages[existingIndex],
    parsed.previewHead,
    parsed.receivedBytes
  )
  if (!updated) return state
  markContentChange(existingIndex)
  const next = editMessages()
  next[existingIndex] = updated
  return { ...state, messages: next }
}

function applyThinkingEndToMessages(
  next: ChatItem[],
  params: {
    index: number
    event: AgentEventSummary
    content: string
    contentIndex: number
    thinkingStartedAtMs: Map<number, number>
  }
): boolean {
  const { index, event, content, contentIndex, thinkingStartedAtMs } = params
  const current = index >= 0 ? next[index] : null
  if (!current || current.role !== 'thinking') return false
  const timestamp = eventTimestampMs(event)
  const startedAt = thinkingStartedAtMs.get(contentIndex) ?? timestamp
  const nextDurationMs = Math.max(0, timestamp - startedAt)
  const completedPatch = completedAtField(event.createdAt)
  if (
    current.content === content &&
    current.durationMs === nextDurationMs &&
    (!('completedAt' in completedPatch) || current.completedAt === completedPatch.completedAt)
  ) {
    return false
  }
  next[index] = {
    ...current,
    ...completedPatch,
    content,
    durationMs: nextDurationMs
  }
  return true
}

export function reduceAssistantDeltaFastPath(
  state: AgentEventReducerState,
  event: AgentEventSummary,
  editMessages: () => ChatItem[],
  markContentChange: (index: number) => void
): AgentEventReducerState | null {
  if (event.type !== 'message_update' || event.message?.role !== 'assistant') return null
  const ame = event.assistantMessageEvent
  if (ame?.type === 'toolcall_delta') {
    return reduceToolCallDeltaFastPath(state, ame, editMessages, markContentChange)
  }
  if (ame?.type === 'thinking_start') {
    const contentIndex = ame.contentIndex ?? 0
    if (state.thinkingStartedAtMs.has(contentIndex)) return state
    const thinkingStartedAtMs = new Map(state.thinkingStartedAtMs)
    thinkingStartedAtMs.set(contentIndex, eventTimestampMs(event))
    return { ...state, thinkingStartedAtMs }
  }
  if (ame?.type === 'thinking_end' && typeof ame.content === 'string' && ame.content.length > 0) {
    const contentIndex = ame.contentIndex ?? 0
    const existingTargetId = state.thinkingBlockIds.get(contentIndex)
    if (existingTargetId) {
      const index = findMessageIndexReverse(state.messages, existingTargetId)
      if (index < 0 || state.messages[index]?.role !== 'thinking') return state
      markContentChange(index)
      const next = editMessages()
      const changed = applyThinkingEndToMessages(next, {
        index,
        event,
        content: ame.content,
        contentIndex,
        thinkingStartedAtMs: state.thinkingStartedAtMs
      })
      return changed ? { ...state, messages: next } : state
    }
    markContentChange(-1)
    const next = editMessages()
    const syntheticDeltaEvent: AgentEventSummary = {
      ...event,
      assistantMessageEvent: { ...ame, delta: ame.content }
    }
    const ensured = createStreamingDeltaBlock(state, next, syntheticDeltaEvent, true, contentIndex)
    return {
      messages: next,
      textBlockIds: ensured.textBlockIds,
      thinkingBlockIds: ensured.thinkingBlockIds,
      thinkingStartedAtMs: ensured.thinkingStartedAtMs,
      nextId: ensured.nextId
    }
  }
  if (ame?.type !== 'text_delta' && ame?.type !== 'thinking_delta') return null

  const isThinking = ame.type === 'thinking_delta'
  const contentIndex = ame.contentIndex ?? 0
  const existingTargetId = (isThinking ? state.thinkingBlockIds : state.textBlockIds).get(
    contentIndex
  )
  const delta = ame.delta
  if (existingTargetId) {
    return reduceExistingStreamingDelta(state, editMessages, markContentChange, {
      targetId: existingTargetId,
      event,
      delta,
      isThinking,
      contentIndex
    })
  }

  markContentChange(-1)
  const next = editMessages()
  const ensured = createStreamingDeltaBlock(state, next, event, isThinking, contentIndex)
  return {
    messages: next,
    textBlockIds: ensured.textBlockIds,
    thinkingBlockIds: ensured.thinkingBlockIds,
    thinkingStartedAtMs: ensured.thinkingStartedAtMs,
    nextId: ensured.nextId
  }
}

type TailToolEdit = { index: number; item: ChatItem }

function tailToolEdit(
  source: ChatTranscriptSource,
  tailStart: number,
  tail: readonly ChatItem[],
  operation: TailToolOperation,
  event: AgentEventSummary
): TailToolEdit | undefined | null {
  if (
    operation.kind === 'end' &&
    (uiBlocksItemFromToolEvent(event) || unavailableUiBlocksItemFromToolEvent(event))
  )
    return null
  const absoluteIndex = firstToolIndexInBatch(source, tailStart, tail, operation.id)
  if (absoluteIndex < 0) {
    return operation.kind === 'start'
      ? { index: tail.length, item: createOrdinaryToolItem(event, operation.id, operation.name) }
      : undefined
  }
  if (absoluteIndex < tailStart) return null
  const index = absoluteIndex - tailStart
  const current = tail[index]
  if (current?.id !== operation.id) return null
  return editTailToolItem(current, index, operation, event)
}

function editTailToolItem(
  current: ChatItem,
  index: number,
  operation: TailToolOperation,
  event: AgentEventSummary
): TailToolEdit | undefined | null {
  if (current.role !== 'tool') {
    if (operation.kind === 'start') return current.role === 'agent_execution' ? undefined : null
    return operation.kind === 'end' && current.role === 'wrapper_plan' ? null : undefined
  }
  if (operation.kind === 'update') {
    const partial = extractToolText(event.partialResult)
    const output = partial ? outputPreviewText({ output: partial }) : current.output
    return output === current.output ? undefined : { index, item: { ...current, output } }
  }
  if (!isOrdinaryToolName(current.toolName)) return null
  return {
    index,
    item:
      operation.kind === 'start'
        ? startExistingToolItem(current, event)
        : completeToolItem(current, event)
  }
}

function tailStreamingToolCallDeltaEdit(
  source: ChatTranscriptSource,
  tailStart: number,
  tail: readonly ChatItem[],
  ame: NonNullable<AgentEventSummary['assistantMessageEvent']>
): TailToolEdit | undefined | null {
  const parsed = parseStreamingToolCallDelta(ame)
  if (!parsed) return undefined
  const absoluteIndex = firstToolIndexInBatch(source, tailStart, tail, parsed.toolCallId)
  if (absoluteIndex < 0 || absoluteIndex < tailStart) return null
  const index = absoluteIndex - tailStart
  const current = tail[index]
  if (current?.id !== parsed.toolCallId) return null
  const updated = updateExistingStreamingToolCall(current, parsed.previewHead, parsed.receivedBytes)
  return updated ? { index, item: updated } : undefined
}

/** Only selected existing content blocks, plain tools, and thinking appends may use tail storage.
 * A structural event or target outside the current user turn goes through the
 * full existing reducer, retaining tool/retry/approval/background semantics.
 */
export function reduceSegmentedDeltaBatch(
  state: AgentEventReducerState,
  events: readonly AgentEventSummary[],
  source: ChatTranscriptSource,
  minSegmentedHistoryItems: number,
  createSegmentedState: (
    base: AgentEventBlockState,
    segmented: SegmentedChatTranscript
  ) => AgentEventReducerState
): AgentEventReducerState | null {
  let tailStart = -1
  let tail: readonly ChatItem[] = []
  let nextTail: ChatItem[] | undefined
  let firstChangedIndex = Number.POSITIVE_INFINITY
  let blockState: AgentEventBlockState = {
    textBlockIds: state.textBlockIds,
    thinkingBlockIds: state.thinkingBlockIds,
    thinkingStartedAtMs: state.thinkingStartedAtMs,
    nextId: state.nextId
  }
  let blockStateChanged = false
  const prepareTail = (): boolean => {
    if (tailStart >= 0) return true
    tailStart = Array.isArray(source)
      ? source.findLastIndex((item) => item.role === 'user')
      : source.history.length
    if (tailStart < minSegmentedHistoryItems) return false
    tail = Array.isArray(source) ? source.slice(tailStart) : source.tail
    return true
  }
  for (const event of events) {
    const tool = tailToolOperation(event)
    if (tool) {
      if (!prepareTail()) return null
      const edit = tailToolEdit(source, tailStart, nextTail ?? tail, tool, event)
      if (edit === null) return null
      if (!edit) continue
      nextTail ??= tail.slice()
      nextTail[edit.index] = edit.item
      firstChangedIndex = Math.min(firstChangedIndex, tailStart + edit.index)
      continue
    }
    if (event.type === 'message_start' && event.message?.role === 'assistant') {
      if (
        blockState.textBlockIds.size ||
        blockState.thinkingBlockIds.size ||
        blockState.thinkingStartedAtMs.size
      ) {
        blockState = {
          textBlockIds: new Map(),
          thinkingBlockIds: new Map(),
          thinkingStartedAtMs: new Map(),
          nextId: blockState.nextId
        }
        blockStateChanged = true
      }
      continue
    }
    if (event.type !== 'message_update' || event.message?.role !== 'assistant') return null
    const ame = event.assistantMessageEvent
    if (ame?.type === 'toolcall_delta') {
      if (!prepareTail()) return null
      const edit = tailStreamingToolCallDeltaEdit(source, tailStart, nextTail ?? tail, ame)
      if (edit === null) return null
      if (!edit) continue
      nextTail ??= tail.slice()
      nextTail[edit.index] = edit.item
      firstChangedIndex = Math.min(firstChangedIndex, tailStart + edit.index)
      continue
    }
    if (ame?.type === 'thinking_start') {
      const contentIndex = ame.contentIndex ?? 0
      if (!blockState.thinkingStartedAtMs.has(contentIndex)) {
        const thinkingStartedAtMs = new Map(blockState.thinkingStartedAtMs)
        thinkingStartedAtMs.set(contentIndex, eventTimestampMs(event))
        blockState = { ...blockState, thinkingStartedAtMs }
        blockStateChanged = true
      }
      continue
    }
    if (ame?.type === 'thinking_end' && typeof ame.content === 'string' && ame.content.length > 0) {
      if (!prepareTail()) return null
      const contentIndex = ame.contentIndex ?? 0
      const targetId = blockState.thinkingBlockIds.get(contentIndex)
      if (!targetId) {
        nextTail ??= tail.slice()
        firstChangedIndex = Math.min(firstChangedIndex, tailStart + nextTail.length)
        const syntheticDeltaEvent: AgentEventSummary = {
          ...event,
          assistantMessageEvent: { ...ame, delta: ame.content }
        }
        blockState = createStreamingDeltaBlock(
          blockState,
          nextTail,
          syntheticDeltaEvent,
          true,
          contentIndex
        )
        blockStateChanged = true
        continue
      }
      const currentTail = nextTail ?? tail
      const index = findMessageIndexReverse(currentTail, targetId)
      if (index < 0) return null
      if (currentTail[index]?.role !== 'thinking') continue
      nextTail ??= tail.slice()
      if (
        applyThinkingEndToMessages(nextTail, {
          index,
          event,
          content: ame.content,
          contentIndex,
          thinkingStartedAtMs: blockState.thinkingStartedAtMs
        })
      ) {
        firstChangedIndex = Math.min(firstChangedIndex, tailStart + index)
      }
      continue
    }
    if (ame?.type !== 'text_delta' && ame?.type !== 'thinking_delta') return null
    const isThinking = ame.type === 'thinking_delta'
    const contentIndex = ame.contentIndex ?? 0
    const targetId = (isThinking ? blockState.thinkingBlockIds : blockState.textBlockIds).get(
      contentIndex
    )
    const delta = ame.delta
    if (!targetId) {
      // New assistant blocks change fork anchors. Keep those on the exact full
      // path; a thinking append cannot alter the historical auxiliary maps.
      if (!isThinking || !prepareTail()) return null
      nextTail ??= tail.slice()
      firstChangedIndex = Math.min(firstChangedIndex, tailStart + nextTail.length)
      blockState = createStreamingDeltaBlock(blockState, nextTail, event, isThinking, contentIndex)
      blockStateChanged = true
      continue
    }
    if (typeof delta !== 'string' || (!isThinking && delta.length === 0)) continue
    if (!prepareTail()) return null
    const currentTail = nextTail ?? tail
    const index = findMessageIndexReverse(currentTail, targetId)
    // The same block can legitimately be in a historical turn. Do not guess
    // that it is absent; give the complete ordered reducer that entire batch.
    if (index < 0) return null
    const current = currentTail[index]
    if (current.role !== 'assistant' && current.role !== 'thinking') continue
    nextTail ??= tail.slice()
    appendStreamingDeltaToMessage(nextTail, {
      index,
      event,
      delta,
      isThinking,
      contentIndex,
      thinkingStartedAtMs: blockState.thinkingStartedAtMs
    })
    firstChangedIndex = Math.min(firstChangedIndex, tailStart + index)
  }
  if (!nextTail) {
    if (!blockStateChanged) return state
    return Array.isArray(source)
      ? { messages: source, ...blockState }
      : createSegmentedState(blockState, source)
  }

  const history = Array.isArray(source) ? source.slice(0, tailStart) : source.history
  if (Array.isArray(source)) carryFirstToolPrefixFacts(source, history)
  const next = new SegmentedChatTranscript(history, nextTail)
  recordTranscriptContentRevision(source, next, firstChangedIndex)
  recordTranscriptTailRevision(source, next, tailStart)
  return createSegmentedState(blockState, next)
}
