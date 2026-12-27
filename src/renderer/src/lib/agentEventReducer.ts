import { chatCopy } from '../features/chat/lib/chatCopy'
import { chatEventCopy } from '../features/chat/lib/chatEventCopy'
import type { AgentEventSummary, ChatItem } from '../types'
import {
  chatItemFromPhiTimelineEvent,
  extractToolText,
  extractWrapperPlanId,
  findEquivalentErrorMessageIndex,
  isDisplayableAssistantText,
  isTodoToolName,
  isWrapperToolName,
  mergeEquivalentErrorDetail,
  runLifecycleItemFromPhiTimelineEvent
} from './chatItems'
import { latestTodoSnapshot } from './todoPanel'
import {
  applyProviderToolCallCompleted,
  applyStreamingToolCallEvent,
  completeToolItem,
  createOrdinaryToolItem,
  startExistingToolItem
} from '../features/chat/lib/toolEventReduction'
import { workspaceChangesItemFromPhiTimelineEvent } from '../features/chat/lib/workspaceChanges'
import { presentedFilesItemFromPhiTimelineEvent } from '../features/chat/lib/presentedFiles'
import { applyPlanReviewDecision, planReviewItemFromEvent } from '../features/plan/lib/planReview'
import {
  uiBlocksItemFromToolEvent,
  unavailableUiBlocksItemFromToolEvent
} from '../features/chat/lib/uiBlocks'
import { outputPreviewText } from './toolOutputPresentation'
import { applyApprovalTimelineEvent } from '../features/chat/lib/approvalTimeline'
import { applyChatShellJobEvent } from '../features/chat/lib/chatShellTimeline'
import {
  applyRemoteKernelDeploymentProgress,
  clearRemoteKernelDeploymentProgress
} from '../features/chat/lib/remoteKernelDeploymentProgress'

import {
  completedAtField,
  createdAtField,
  durationBetween,
  eventTimestampMs
} from '../features/chat/lib/agentEventTiming'
import { applyAgentExecutionUpdate } from '../features/chat/lib/agentExecutionEvents'
import {
  recordTranscriptContentRevision,
  recordTranscriptTailRevision
} from '../features/chat/lib/agentEventContentRevision'
import {
  SegmentedChatTranscript,
  type ChatTranscriptSource
} from '../features/chat/lib/chatTranscriptSource'
import {
  reduceAssistantDeltaFastPath,
  reduceSegmentedDeltaBatch,
  type AgentEventBlockState
} from '../features/chat/lib/assistantStreamingDeltaReduction'
import {
  agentTaskFromArgs,
  ensureAgentExecution,
  finalizeRunningChatItem,
  terminalToolStatusForRunEvent
} from './agentExecutionRestore'
import { isAgentToolName } from '../../../shared/agentDisplayName'
import {
  applyAssistantMessageError,
  assistantMessageWasRecovered,
  removeRetryErrorItems
} from './assistantMessageError'
import { reconcileAssistantMessageContent } from '../features/chat/lib/assistantMessageReconciliation'
export interface AgentEventReducerState {
  readonly messages: ChatItem[]
  textBlockIds: Map<number, string>
  thinkingBlockIds: Map<number, string>
  thinkingStartedAtMs: Map<number, number>
  nextId: number
}

// Keep storage metadata out of the existing state object shape. The public
// `messages` property remains an ordinary array when actually requested, even
// for a segmented snapshot. Only the renderer's hot path consumes the source.
const segmentedTranscripts = new WeakMap<AgentEventReducerState, SegmentedChatTranscript>()
// Below this size the native flat-array copy is typically cheaper than a
// segmented snapshot's fixed bookkeeping. Promote long histories only.
const MIN_SEGMENTED_HISTORY_ITEMS = 16_384

export function agentEventTranscript(state: AgentEventReducerState): ChatTranscriptSource {
  return segmentedTranscripts.get(state) ?? state.messages
}

function createSegmentedState(
  base: AgentEventBlockState,
  source: SegmentedChatTranscript
): AgentEventReducerState {
  const next: AgentEventReducerState = {
    get messages() {
      return source.materialize()
    },
    textBlockIds: base.textBlockIds,
    thinkingBlockIds: base.thinkingBlockIds,
    thinkingStartedAtMs: base.thinkingStartedAtMs,
    nextId: base.nextId
  }
  segmentedTranscripts.set(next, source)
  return next
}

function createBlockId(prefix: string, contentIndex: number, nextId: number): string {
  return `${prefix}-${nextId}-${contentIndex}`
}

function runIdField(runId?: unknown): { runId: string } | Record<string, never> {
  return typeof runId === 'string' && runId ? { runId } : {}
}

function shouldFinalizeItemForRun(
  item: ChatItem,
  runId: string | undefined
): item is Extract<ChatItem, { role: 'tool' | 'wrapper_plan' | 'agent_execution' }> {
  if (
    (item.role !== 'tool' && item.role !== 'wrapper_plan' && item.role !== 'agent_execution') ||
    item.status !== 'running'
  ) {
    return false
  }
  // A background agent carries on after the chat run that started it; its own end completes it.
  if (item.role === 'agent_execution' && item.background) return false
  return !runId || !item.runId || item.runId === runId
}

function finalizeRunningItemsForRun(
  edit: () => ChatItem[],
  items: readonly ChatItem[],
  event: AgentEventSummary
): void {
  const status = terminalToolStatusForRunEvent(event.type)
  if (!status) return

  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (!shouldFinalizeItemForRun(item, event.runId)) continue
    edit()[index] = finalizeRunningChatItem(
      item,
      status,
      event.createdAt,
      durationBetween(item.createdAt, event)
    )
  }
}

export function createAgentEventReducerState(
  messages: ChatItem[] = [],
  nextId = 0
): AgentEventReducerState {
  return {
    messages,
    textBlockIds: new Map(),
    thinkingBlockIds: new Map(),
    thinkingStartedAtMs: new Map(),
    nextId
  }
}

export function replaceAgentEventMessages(
  state: AgentEventReducerState,
  messages: ChatItem[]
): AgentEventReducerState {
  return createAgentEventReducerState(messages, state.nextId)
}

export function updateAgentEventMessages(
  state: AgentEventReducerState,
  updater: (messages: ChatItem[]) => ChatItem[]
): AgentEventReducerState {
  return {
    ...state,
    messages: updater(state.messages)
  }
}

function findLastUserIndex(messages: readonly ChatItem[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') return i
  }
  return -1
}

function isSafeTailOnlyProjectionItem(item: ChatItem): boolean {
  if (
    item.role === 'thinking' ||
    item.role === 'assistant' ||
    item.role === 'agent_execution' ||
    item.role === 'wrapper_plan'
  ) {
    return true
  }
  if (item.role === 'run') {
    return item.event === 'started'
  }
  if (item.role === 'tool') {
    return !isTodoToolName(item.toolName)
  }
  return false
}
function findMessageIndexReverse(messages: readonly ChatItem[], id: string): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].id === id) return i
  }
  return -1
}

function findFirstDiffIndexFromEnd(
  prevMessages: readonly ChatItem[],
  nextMessages: readonly ChatItem[],
  stopBelow: number
): number {
  const limit = Math.min(prevMessages.length, nextMessages.length)
  let firstDiff = limit
  for (let i = limit - 1; i >= stopBelow; i -= 1) {
    if (prevMessages[i] !== nextMessages[i]) firstDiff = i
  }
  return firstDiff
}

/** Process ordered events for one session, committing one immutable transcript snapshot.
 * A certified content-only batch copies only its active tail. The fallback private
 * array is copied on its first edit. Historical items are never mutated.
 * Empty/ignored events reuse state.
 */
function tryRecordActiveTurnTailRevision(
  prevMessages: readonly ChatItem[],
  nextMessages: readonly ChatItem[]
): void {
  if (nextMessages === prevMessages || nextMessages.length < prevMessages.length) return
  const lastUserIndex = findLastUserIndex(prevMessages)
  if (lastUserIndex < 0) return
  // First verify the active tail items are safe tail-only items in O(tail).
  for (let i = lastUserIndex + 1; i < nextMessages.length; i += 1) {
    if (!isSafeTailOnlyProjectionItem(nextMessages[i])) return
  }
  if (prevMessages[lastUserIndex] !== nextMessages[lastUserIndex]) return
  // Verify the prefix [0..lastUserIndex] was not mutated.
  for (let i = 0; i < lastUserIndex; i += 1) {
    if (prevMessages[i] !== nextMessages[i]) return
  }
  void findFirstDiffIndexFromEnd
  recordTranscriptTailRevision(prevMessages, nextMessages, lastUserIndex)
}

export function reduceAgentEventBatch(
  state: AgentEventReducerState,
  events: readonly AgentEventSummary[]
): AgentEventReducerState {
  if (events.length === 0) return state
  const source = agentEventTranscript(state)
  if (source.length >= MIN_SEGMENTED_HISTORY_ITEMS) {
    const segmented = reduceSegmentedDeltaBatch(
      state,
      events,
      source,
      MIN_SEGMENTED_HISTORY_ITEMS,
      createSegmentedState
    )
    if (segmented !== null) return segmented
  }
  let writableMessages: ChatItem[] | undefined
  const editMessages = (): ChatItem[] => (writableMessages ??= [...state.messages])
  let firstContentChange = Number.POSITIVE_INFINITY
  const markContentChange = (index: number): void => {
    firstContentChange = Math.min(firstContentChange, index)
  }
  let next = state
  for (const event of events) next = reduceAgentEvent(next, event, editMessages, markContentChange)
  if (firstContentChange >= 0 && Number.isFinite(firstContentChange)) {
    recordTranscriptContentRevision(state.messages, next.messages, firstContentChange)
  } else {
    tryRecordActiveTurnTailRevision(state.messages, next.messages)
  }
  return next
}

export function reduceAgentEventState(
  state: AgentEventReducerState,
  event: AgentEventSummary
): AgentEventReducerState {
  return reduceAgentEventBatch(state, [event])
}

function reduceAgentEvent(
  state: AgentEventReducerState,
  event: AgentEventSummary,
  editMessages: () => ChatItem[],
  markContentChange: (index: number) => void
): AgentEventReducerState {
  const fastPath = reduceAssistantDeltaFastPath(state, event, editMessages, markContentChange)
  if (fastPath !== null) return fastPath
  if (event.type === 'tool_execution_update' && typeof event.toolCallId === 'string') {
    const toolIndex = findMessageIndexReverse(state.messages, event.toolCallId)
    const currentTool = toolIndex >= 0 ? state.messages[toolIndex] : null
    if (currentTool?.role === 'tool' && !isTodoToolName(currentTool.toolName)) {
      const partial = extractToolText(event.partialResult)
      const output = partial ? outputPreviewText({ output: partial }) : currentTool.output
      if (output === currentTool.output) return state
      const updated = editMessages()
      updated[toolIndex] = { ...currentTool, output }
      markContentChange(toolIndex)
      return { ...state, messages: updated }
    }
  }
  // Any other event may change the public transcript structure. Do not make an
  // incremental rendering assertion even when the particular event is a no-op.
  markContentChange(-1)

  let next = state.messages
  const edit = (): ChatItem[] => (next = editMessages())
  const { textBlockIds, thinkingBlockIds, thinkingStartedAtMs } = state
  let nextId = state.nextId
  const finish = (): AgentEventReducerState =>
    next === state.messages && nextId === state.nextId
      ? state
      : { ...state, messages: next, nextId }

  if (
    event.type === 'remote_kernel_deployment_progress' &&
    applyRemoteKernelDeploymentProgress(edit(), event)
  ) {
    return finish()
  }

  const terminalRunStatus = terminalToolStatusForRunEvent(event.type)
  const lifecycleItem = runLifecycleItemFromPhiTimelineEvent(event)
  if (lifecycleItem ? lifecycleItem.event !== 'started' : Boolean(terminalRunStatus)) {
    const clearRunId = lifecycleItem?.runId ?? event.runId
    if (
      next.some((item) => item.role === 'warning' && item.noticeKind === 'remote_kernel_deployment')
    ) {
      clearRemoteKernelDeploymentProgress(edit(), clearRunId)
    }
  }
  if (terminalRunStatus) {
    finalizeRunningItemsForRun(edit, next, event)
  }
  if (lifecycleItem && findMessageIndexReverse(next, lifecycleItem.id) < 0) {
    edit().push(lifecycleItem)
  }

  const workspaceChanges = workspaceChangesItemFromPhiTimelineEvent(event)
  if (workspaceChanges) {
    if (findMessageIndexReverse(next, workspaceChanges.id) < 0) edit().push(workspaceChanges)
    return finish()
  }

  const planReview = planReviewItemFromEvent(event)
  if (planReview) {
    if (findMessageIndexReverse(next, planReview.id) < 0) edit().push(planReview)
    return finish()
  }
  if (event.type === 'plan_review_decided' && applyPlanReviewDecision(edit(), event)) {
    return finish()
  }

  const presentedFiles = presentedFilesItemFromPhiTimelineEvent(event)
  if (presentedFiles) {
    if (findMessageIndexReverse(next, presentedFiles.id) < 0) edit().push(presentedFiles)
    return finish()
  }

  if (event.type?.startsWith('approval_') && applyApprovalTimelineEvent(edit(), event)) {
    return finish()
  }

  if (
    (event.type === 'shell_job_started' || event.type === 'shell_job_finished') &&
    applyChatShellJobEvent(edit(), event)
  ) {
    return finish()
  }

  const timelineItem = chatItemFromPhiTimelineEvent(event)
  if (timelineItem) {
    if (
      timelineItem.role === 'error' &&
      !timelineItem.olderKernelBusy &&
      !timelineItem.noticeKind &&
      findEquivalentErrorMessageIndex(next, timelineItem.content, {
        runId: timelineItem.runId
      }) >= 0
    ) {
      mergeEquivalentErrorDetail(edit(), timelineItem.content, timelineItem.providerError, {
        runId: timelineItem.runId
      })
      return finish()
    }
    if (findMessageIndexReverse(next, timelineItem.id) < 0) {
      edit().push(timelineItem)
    }
    return finish()
  }

  if (lifecycleItem) {
    return finish()
  }

  if (event.type === 'auto_retry_end') {
    // The retry succeeded, so the failed attempts no longer belong in the finished turn. Drop the
    // request errors this recovery superseded and keep independent approval/compaction/run failures.
    if (event.success === true)
      removeRetryErrorItems(edit(), event.runId, undefined, event.retryErrors)
    return finish()
  }

  if (event.type === 'auto_compaction_end' || event.type === 'manual_compaction_end') {
    if (event.skipped) {
      return finish()
    }

    edit().push({
      id: createBlockId(event.aborted || event.errorMessage ? 'error' : 'warning', 0, nextId),
      role: event.aborted || event.errorMessage ? 'error' : 'warning',
      get content() {
        return event.aborted || event.errorMessage
          ? chatEventCopy.compactionFailure(event.errorMessage ?? chatCopy.cancelled)
          : chatEventCopy.contextCompacted
      },
      contextCompaction: {
        action:
          typeof event.action === 'string'
            ? event.action
            : event.type === 'manual_compaction_end'
              ? 'manual'
              : 'unknown'
      },
      ...createdAtField(event.createdAt)
    })
    nextId += 1
    return finish()
  }

  if (
    event.type === 'agent_execution_started' ||
    (event.type === 'tool_execution_start' &&
      isAgentToolName(event.toolName) &&
      agentTaskFromArgs(event.args) !== undefined)
  ) {
    if (event.toolCallId) ensureAgentExecution(edit(), event)
    return finish()
  }

  if (applyAgentExecutionUpdate(edit, event)) return finish()

  if (event.type === 'provider_tool_call_completed' && typeof event.toolCallId === 'string') {
    applyProviderToolCallCompleted(next, edit, { ...event, toolCallId: event.toolCallId })
    return finish()
  }

  if (event.type === 'tool_execution_start' && typeof event.toolCallId === 'string') {
    const toolName = typeof event.toolName === 'string' ? event.toolName : 'tool'
    const existingIndex = findMessageIndexReverse(next, event.toolCallId)
    if (existingIndex >= 0 && next[existingIndex].role === 'agent_execution') {
      return finish()
    }
    if (existingIndex >= 0 && next[existingIndex].role === 'tool') {
      const existing = next[existingIndex]
      if (!isTodoToolName(existing.toolName) || existing.status === 'running') {
        edit()[existingIndex] = startExistingToolItem(existing, event)
      }
      return finish()
    }
    if (isWrapperToolName(toolName)) {
      edit().push({
        id: event.toolCallId,
        role: 'wrapper_plan',
        ...runIdField(event.runId),
        toolName,
        status: 'running',
        ...createdAtField(event.createdAt)
      })
      return finish()
    }

    edit().push(createOrdinaryToolItem(event, event.toolCallId, toolName))
    return finish()
  }

  if (
    (event.type === 'tool_execution_update' || event.type === 'tool_execution_end') &&
    typeof event.toolCallId === 'string'
  ) {
    const index = findMessageIndexReverse(next, event.toolCallId)
    const current = index >= 0 ? next[index] : null
    if (current && current.role === 'wrapper_plan') {
      if (event.type === 'tool_execution_end') {
        const planId = extractWrapperPlanId(event.result) ?? current.planId
        const durationMs = durationBetween(current.createdAt, event)
        edit()[index] = {
          ...current,
          ...(planId !== undefined ? { planId } : {}),
          status: event.isError ? 'error' : 'done',
          ...completedAtField(event.createdAt),
          ...(durationMs !== undefined ? { durationMs } : {})
        }
      }
      return finish()
    }
    if (current?.role === 'tool' && event.type === 'tool_execution_update') {
      const partial = extractToolText(event.partialResult)
      const output = partial ? outputPreviewText({ output: partial }) : current.output
      if (output !== current.output) edit()[index] = { ...current, output }
    } else if (current?.role === 'tool') {
      const previousTodo =
        isTodoToolName(current.toolName) && !event.isError
          ? latestTodoSnapshot(next, index)
          : undefined
      edit()[index] = completeToolItem(current, event, previousTodo)
    } else if (
      !current &&
      event.type === 'tool_execution_end' &&
      typeof event.toolName === 'string' &&
      isTodoToolName(event.toolName)
    ) {
      const created = createOrdinaryToolItem(event, event.toolCallId, event.toolName)
      edit().push(
        completeToolItem(created, event, event.isError ? undefined : latestTodoSnapshot(next))
      )
    }
    if (event.type === 'tool_execution_end') {
      const uiBlocks =
        uiBlocksItemFromToolEvent(event) ?? unavailableUiBlocksItemFromToolEvent(event)
      if (uiBlocks && findMessageIndexReverse(next, uiBlocks.id) < 0) edit().push(uiBlocks)
    }
    return finish()
  }

  if (event.type === 'message_start' && event.message?.role === 'assistant') {
    if (textBlockIds.size === 0 && thinkingBlockIds.size === 0 && thinkingStartedAtMs.size === 0)
      return finish()
    return {
      messages: next,
      textBlockIds: new Map(),
      thinkingBlockIds: new Map(),
      thinkingStartedAtMs: new Map(),
      nextId
    }
  }

  if (event.type === 'message_update' && event.message?.role === 'assistant') {
    applyStreamingToolCallEvent(next, edit, event)
    return finish()
  }

  if (event.type === 'message_end' && event.message?.role === 'assistant') {
    const isError = event.message.stopReason === 'error'
    const recovered = isError && assistantMessageWasRecovered(event.message)

    nextId = reconcileAssistantMessageContent({
      getMessages: () => next,
      edit,
      event,
      textBlockIds,
      thinkingBlockIds,
      thinkingStartedAtMs,
      endTimestampMs: thinkingStartedAtMs.size > 0 ? eventTimestampMs(event) : undefined,
      nextId,
      isError,
      recovered
    })

    if (isError) {
      if (recovered) {
        // Replaying a failed attempt that a retry recovered must not resurrect its error. Live,
        // the `auto_retry_end` may already have removed it; either way it stays gone. Pass the
        // message so removal is scoped to that attempt rather than every error in the run.
        removeRetryErrorItems(edit(), event.runId, event.message)
      } else {
        nextId = applyAssistantMessageError(edit(), event, textBlockIds, nextId)
      }
    }

    let thinkingStartedAtById: Map<string, number> | null = null
    if (thinkingBlockIds.size > 0 && thinkingStartedAtMs.size > 0) {
      thinkingStartedAtById = new Map()
      for (const [contentIndex, id] of thinkingBlockIds) {
        const startedAt = thinkingStartedAtMs.get(contentIndex)
        if (startedAt !== undefined) thinkingStartedAtById.set(id, startedAt)
      }
    }
    const endCompletedAt = thinkingStartedAtById?.size ? completedAtField(event.createdAt) : null
    const endTimestampMs = thinkingStartedAtById?.size ? eventTimestampMs(event) : 0

    for (let i = next.length - 1; i >= 0; i -= 1) {
      const item = next[i]
      if (item.role === 'thinking' && thinkingStartedAtById?.size) {
        const startedAt = thinkingStartedAtById.get(item.id)
        if (startedAt !== undefined) {
          thinkingStartedAtById.delete(item.id)
          edit()[i] = {
            ...item,
            ...endCompletedAt,
            durationMs: Math.max(0, endTimestampMs - startedAt)
          }
        }
      }
      if (
        (item.role === 'thinking' && !item.content) ||
        (item.role === 'assistant' && !isDisplayableAssistantText(item.content))
      ) {
        edit().splice(i, 1)
      }
    }

    if (textBlockIds.size === 0 && thinkingBlockIds.size === 0 && thinkingStartedAtMs.size === 0)
      return finish()
    return {
      messages: next,
      textBlockIds: new Map(),
      thinkingBlockIds: new Map(),
      thinkingStartedAtMs: new Map(),
      nextId
    }
  }

  return finish()
}
