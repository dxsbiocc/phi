import { chatCopy } from '../features/chat/lib/chatCopy'
import { chatEventCopy } from '../features/chat/lib/chatEventCopy'
import type { AgentEventSummary, ChatItem } from '../types'
import {
  chatItemFromPhiTimelineEvent,
  extractNotebookToolSummary,
  extractTodoSnapshot,
  extractToolText,
  extractWrapperPlanId,
  hasEquivalentErrorMessage,
  isDisplayableAssistantText,
  isNotebookToolName,
  isTodoToolName,
  isWrapperToolName,
  runLifecycleItemFromPhiTimelineEvent,
  toolArgsPreview
} from './chatItems'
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
  carryFirstToolPrefixFacts,
  firstToolIndexInBatch,
  SegmentedChatTranscript,
  type ChatTranscriptSource
} from '../features/chat/lib/chatTranscriptSource'
import {
  isOrdinaryToolName,
  tailToolOperation,
  type TailToolOperation
} from '../features/chat/lib/plainToolOutputUpdate'
import { agentTaskFromArgs, ensureAgentExecution } from './agentExecutionRestore'
import { isAgentToolName } from '../../../shared/agentDisplayName'
import {
  applyAssistantMessageError,
  assistantMessageWasRecovered,
  removeRetryErrorItems
} from './assistantMessageError'
export interface AgentEventReducerState {
  readonly messages: ChatItem[]
  textBlockIds: Map<number, string>
  thinkingBlockIds: Map<number, string>
  thinkingStartedAtMs: Map<number, number>
  nextId: number
}

type AgentEventBlockState = Omit<AgentEventReducerState, 'messages'>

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

function extractTextFromMessage(message: AgentEventSummary['message']): string {
  if (!message || !Array.isArray(message.content)) {
    return ''
  }

  return message.content
    .map((part) => {
      if (part.type === 'text' && typeof part.text === 'string') {
        return part.text
      }
      return ''
    })
    .join('')
}

function createBlockId(prefix: string, contentIndex: number, nextId: number): string {
  return `${prefix}-${nextId}-${contentIndex}`
}

function runIdField(runId?: unknown): { runId: string } | Record<string, never> {
  return typeof runId === 'string' && runId ? { runId } : {}
}

function terminalToolStatusForRunEvent(eventType: string): 'done' | 'error' | null {
  if (eventType === 'run_completed') return 'done'
  if (eventType === 'run_failed' || eventType === 'run_interrupted') return 'error'
  return null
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

function finalizeRunningItemsForRun(next: ChatItem[], event: AgentEventSummary): void {
  const status = terminalToolStatusForRunEvent(event.type)
  if (!status) return

  for (let index = next.length - 1; index >= 0; index -= 1) {
    const item = next[index]
    if (!shouldFinalizeItemForRun(item, event.runId)) continue
    const durationMs = durationBetween(item.createdAt, event)
    next[index] = {
      ...item,
      status,
      ...completedAtField(event.createdAt),
      ...(durationMs !== undefined ? { durationMs } : {})
    }
  }
}

function toolOutputMetadataFrom(
  result: unknown
): Pick<
  Extract<ChatItem, { role: 'tool' }>,
  'outputPath' | 'outputBytes' | 'outputTruncated' | 'outputArtifact'
> {
  if (!result || typeof result !== 'object') return {}
  const record = result as {
    outputPath?: unknown
    outputBytes?: unknown
    truncated?: unknown
    outputArtifact?: unknown
  }
  const artifact =
    record.outputArtifact && typeof record.outputArtifact === 'object'
      ? (record.outputArtifact as { kind?: unknown; path?: unknown; bytes?: unknown })
      : null
  const outputArtifact =
    artifact?.kind === 'tool_output' &&
    typeof artifact.path === 'string' &&
    typeof artifact.bytes === 'number'
      ? { kind: 'tool_output' as const, path: artifact.path, bytes: artifact.bytes }
      : undefined
  return {
    outputPath: typeof record.outputPath === 'string' ? record.outputPath : outputArtifact?.path,
    outputBytes:
      typeof record.outputBytes === 'number' ? record.outputBytes : outputArtifact?.bytes,
    outputTruncated: record.truncated === true ? true : undefined,
    outputArtifact
  }
}

function createOrdinaryToolItem(
  event: AgentEventSummary,
  toolCallId: string,
  toolName: string
): Extract<ChatItem, { role: 'tool' }> {
  let argsJson = ''
  try {
    argsJson = JSON.stringify(event.args, null, 2) ?? ''
  } catch {
    argsJson = ''
  }
  return {
    id: toolCallId,
    role: 'tool',
    ...runIdField(event.runId),
    toolName,
    argsPreview: toolArgsPreview(event.args),
    argsJson,
    output: '',
    status: 'running',
    ...createdAtField(event.createdAt)
  }
}

function completeToolItem(
  current: Extract<ChatItem, { role: 'tool' }>,
  event: AgentEventSummary
): Extract<ChatItem, { role: 'tool' }> {
  const output = extractToolText(event.result)
  const outputMetadata = toolOutputMetadataFrom(event.result)
  const durationMs = durationBetween(current.createdAt, event)
  return {
    ...current,
    output: output || current.output,
    ...outputMetadata,
    ...(isNotebookToolName(current.toolName)
      ? { notebook: extractNotebookToolSummary(event.result) ?? current.notebook }
      : {}),
    ...(isTodoToolName(current.toolName) && !event.isError
      ? { todo: extractTodoSnapshot(event.result) ?? current.todo }
      : {}),
    status: event.isError ? 'error' : 'done',
    ...completedAtField(event.createdAt),
    ...(durationMs !== undefined ? { durationMs } : {})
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
): {
  textBlockIds: Map<number, string>
  thinkingBlockIds: Map<number, string>
  thinkingStartedAtMs: Map<number, number>
  nextId: number
} {
  const targetId = createBlockId(isThinking ? 'thinking' : 'assistant', contentIndex, state.nextId)
  const nextId = state.nextId + 1
  let textBlockIds = state.textBlockIds
  let thinkingBlockIds = state.thinkingBlockIds
  let thinkingStartedAtMs = state.thinkingStartedAtMs

  if (isThinking) {
    thinkingBlockIds = new Map(state.thinkingBlockIds)
    thinkingBlockIds.set(contentIndex, targetId)
    thinkingStartedAtMs = new Map(state.thinkingStartedAtMs)
    thinkingStartedAtMs.set(contentIndex, eventTimestampMs(event))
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

function reduceAssistantDeltaFastPath(
  state: AgentEventReducerState,
  event: AgentEventSummary,
  editMessages: () => ChatItem[],
  markContentChange: (index: number) => void
): AgentEventReducerState | null {
  if (event.type !== 'message_update' || event.message?.role !== 'assistant') return null
  const ame = event.assistantMessageEvent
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
        ? { ...current, status: 'running' }
        : completeToolItem(current, event)
  }
}

/** Only selected existing content blocks, plain tools, and thinking appends may use tail storage.
 * A structural event or target outside the current user turn goes through the
 * full existing reducer, retaining tool/retry/approval/background semantics.
 */
function reduceSegmentedDeltaBatch(
  state: AgentEventReducerState,
  events: readonly AgentEventSummary[],
  source: ChatTranscriptSource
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
    if (tailStart < MIN_SEGMENTED_HISTORY_ITEMS) return false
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

/** Process ordered events for one session, committing one immutable transcript snapshot.
 * A certified content-only batch copies only its active tail. The fallback private
 * array is copied on its first edit. Historical items are never mutated.
 * Empty/ignored events reuse state.
 */
export function reduceAgentEventBatch(
  state: AgentEventReducerState,
  events: readonly AgentEventSummary[]
): AgentEventReducerState {
  if (events.length === 0) return state
  const source = agentEventTranscript(state)
  if (source.length >= MIN_SEGMENTED_HISTORY_ITEMS) {
    const segmented = reduceSegmentedDeltaBatch(state, events, source)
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

  if (event.type === 'project_parallel_warning') {
    const count = typeof event.activeCount === 'number' ? event.activeCount : 1
    edit().push({
      id: createBlockId('warning', 0, nextId),
      role: 'warning',
      get content() {
        return chatEventCopy.parallelWarning(count)
      },
      ...createdAtField(event.createdAt)
    })
    nextId += 1
    return finish()
  }

  if (
    event.type === 'remote_kernel_deployment_progress' &&
    applyRemoteKernelDeploymentProgress(edit(), event)
  ) {
    return finish()
  }

  const lifecycleItem = runLifecycleItemFromPhiTimelineEvent(event)
  if (lifecycleItem) {
    if (lifecycleItem.event !== 'started') {
      clearRemoteKernelDeploymentProgress(edit(), lifecycleItem.runId)
    }
    finalizeRunningItemsForRun(edit(), event)
  }
  if (lifecycleItem && !next.some((item) => item.id === lifecycleItem.id)) {
    edit().push(lifecycleItem)
  }

  const workspaceChanges = workspaceChangesItemFromPhiTimelineEvent(event)
  if (workspaceChanges) {
    if (!next.some((item) => item.id === workspaceChanges.id)) edit().push(workspaceChanges)
    return finish()
  }

  const planReview = planReviewItemFromEvent(event)
  if (planReview) {
    if (!next.some((item) => item.id === planReview.id)) edit().push(planReview)
    return finish()
  }
  if (event.type === 'plan_review_decided' && applyPlanReviewDecision(edit(), event)) {
    return finish()
  }

  const presentedFiles = presentedFilesItemFromPhiTimelineEvent(event)
  if (presentedFiles) {
    if (!next.some((item) => item.id === presentedFiles.id)) edit().push(presentedFiles)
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
    const isDuplicateError =
      timelineItem.role === 'error' &&
      hasEquivalentErrorMessage(next, timelineItem.content, { runId: timelineItem.runId })
    if (!isDuplicateError && !next.some((item) => item.id === timelineItem.id)) {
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

  if (event.type === 'auto_compaction_end') {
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
      contextCompaction: { action: typeof event.action === 'string' ? event.action : 'unknown' },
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
    const existingIndex = next.findIndex((item) => item.id === event.toolCallId)
    const existing = existingIndex >= 0 ? next[existingIndex] : null
    if (existing?.role === 'tool') {
      edit()[existingIndex] = {
        ...existing,
        output: event.output ?? existing.output,
        ...(event.outputPath ? { outputPath: event.outputPath } : {}),
        ...(event.outputBytes !== undefined ? { outputBytes: event.outputBytes } : {}),
        ...(event.outputTruncated !== undefined ? { outputTruncated: event.outputTruncated } : {}),
        ...(event.outputArtifact ? { outputArtifact: event.outputArtifact } : {}),
        status: event.isError ? 'error' : 'done',
        ...completedAtField(event.createdAt)
      }
    } else if (existingIndex < 0) {
      let argsJson = ''
      try {
        argsJson = JSON.stringify(event.args, null, 2) ?? ''
      } catch {
        argsJson = ''
      }
      edit().push({
        id: event.toolCallId,
        role: 'tool',
        ...runIdField(event.runId),
        toolName: typeof event.toolName === 'string' ? event.toolName : 'tool',
        argsPreview: toolArgsPreview(event.args),
        argsJson,
        output: event.output ?? '',
        ...(event.outputPath ? { outputPath: event.outputPath } : {}),
        ...(event.outputBytes !== undefined ? { outputBytes: event.outputBytes } : {}),
        ...(event.outputTruncated !== undefined ? { outputTruncated: event.outputTruncated } : {}),
        ...(event.outputArtifact ? { outputArtifact: event.outputArtifact } : {}),
        status: event.isError ? 'error' : 'done',
        ...createdAtField(event.createdAt),
        ...completedAtField(event.createdAt)
      })
    }
    return finish()
  }

  if (event.type === 'tool_execution_start' && typeof event.toolCallId === 'string') {
    const toolName = typeof event.toolName === 'string' ? event.toolName : 'tool'
    const existingIndex = next.findIndex((item) => item.id === event.toolCallId)
    if (existingIndex >= 0 && next[existingIndex].role === 'agent_execution') {
      return finish()
    }
    if (existingIndex >= 0 && next[existingIndex].role === 'tool') {
      edit()[existingIndex] = { ...next[existingIndex], status: 'running' }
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
    const index = next.findIndex((item) => item.id === event.toolCallId)
    const current = index >= 0 ? next[index] : null
    if (current && current.role === 'wrapper_plan') {
      if (event.type === 'tool_execution_end') {
        const planId = extractWrapperPlanId(event.result) ?? current.planId
        edit()[index] = {
          ...current,
          ...(planId !== undefined ? { planId } : {}),
          status: event.isError ? 'error' : 'done',
          ...completedAtField(event.createdAt),
          ...(durationBetween(current.createdAt, event) !== undefined
            ? { durationMs: durationBetween(current.createdAt, event) }
            : {})
        }
      }
      return finish()
    }
    if (current && current.role === 'tool') {
      if (event.type === 'tool_execution_update') {
        const partial = extractToolText(event.partialResult)
        const output = partial ? outputPreviewText({ output: partial }) : current.output
        if (output !== current.output) edit()[index] = { ...current, output }
      } else {
        edit()[index] = completeToolItem(current, event)
      }
    }
    if (event.type === 'tool_execution_end') {
      const uiBlocks =
        uiBlocksItemFromToolEvent(event) ?? unavailableUiBlocksItemFromToolEvent(event)
      if (uiBlocks && !next.some((item) => item.id === uiBlocks.id)) edit().push(uiBlocks)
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
    const ame = event.assistantMessageEvent
    if (ame?.type === 'toolcall_start' || ame?.type === 'toolcall_end') {
      const contentIndex = ame.contentIndex ?? 0
      const call = ame.partial?.content?.[contentIndex] ?? event.message.content?.[contentIndex]
      if (call?.type === 'toolCall' && typeof call.id === 'string') {
        const toolName = call.name ?? 'tool'
        if (
          isWrapperToolName(toolName) ||
          (isAgentToolName(toolName) &&
            (ame.type === 'toolcall_start' || agentTaskFromArgs(call.arguments) !== undefined))
        ) {
          return finish()
        }
        let argsJson = ''
        try {
          argsJson = JSON.stringify(call.arguments, null, 2) ?? ''
        } catch {
          argsJson = ''
        }
        const existingIndex = next.findIndex((item) => item.id === call.id)
        if (existingIndex >= 0 && next[existingIndex].role === 'tool') {
          edit()[existingIndex] = {
            ...next[existingIndex],
            toolName,
            argsPreview: toolArgsPreview(call.arguments),
            argsJson
          }
        } else if (existingIndex < 0) {
          edit().push({
            id: call.id,
            role: 'tool',
            ...runIdField(event.runId),
            toolName,
            argsPreview: toolArgsPreview(call.arguments),
            argsJson,
            output: '',
            status: 'running',
            ...createdAtField(event.createdAt)
          })
        }
      }
      return finish()
    }
    return finish()
  }

  if (event.type === 'message_end' && event.message?.role === 'assistant') {
    const isError = event.message.stopReason === 'error'
    const recovered = isError && assistantMessageWasRecovered(event.message)
    const textIds = [...textBlockIds.values()]

    if (isError) {
      if (recovered) {
        // Replaying a failed attempt that a retry recovered must not resurrect its error. Live,
        // the `auto_retry_end` may already have removed it; either way it stays gone. Pass the
        // message so removal is scoped to that attempt rather than every error in the run.
        removeRetryErrorItems(edit(), event.runId, event.message)
      } else {
        nextId = applyAssistantMessageError(edit(), event, textBlockIds, nextId)
      }
    } else if (textIds.length === 0) {
      const finalMessage = extractTextFromMessage(event.message)
      if (isDisplayableAssistantText(finalMessage)) {
        edit().push({
          id: createBlockId('assistant', 0, nextId),
          role: 'assistant',
          content: finalMessage,
          ...createdAtField(event.createdAt)
        })
        nextId += 1
      }
    }

    for (let i = next.length - 1; i >= 0; i -= 1) {
      const item = next[i]
      if (item.role === 'thinking') {
        const contentIndex = [...thinkingBlockIds.entries()].find(([, id]) => id === item.id)?.[0]
        const startedAt =
          contentIndex === undefined ? undefined : thinkingStartedAtMs.get(contentIndex)
        if (startedAt !== undefined) {
          edit()[i] = {
            ...item,
            ...completedAtField(event.createdAt),
            durationMs: Math.max(0, eventTimestampMs(event) - startedAt)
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
