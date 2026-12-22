import { chatItemFromPhiTimelineEvent } from '../features/chat/lib/chatTimelineNotices'
import { mergeEquivalentErrorDetail } from './chatErrorDeduplication'
export {
  findEquivalentErrorMessageIndex,
  hasEquivalentErrorMessage,
  mergeEquivalentErrorDetail
} from './chatErrorDeduplication'
import { applyChatShellJobEvent } from '../features/chat/lib/chatShellTimeline'
export { chatItemFromPhiTimelineEvent } from '../features/chat/lib/chatTimelineNotices'
import type { ChatItem, RunLifecycleItem, ToolCallItem } from '../types'
import { extractNotebookToolSummary } from '../features/chat/lib/notebookToolSummary'
export { extractNotebookToolSummary } from '../features/chat/lib/notebookToolSummary'
import { workspaceChangesItemFromPhiTimelineEvent } from '../features/chat/lib/workspaceChanges'
import { presentedFilesItemFromPhiTimelineEvent } from '../features/chat/lib/presentedFiles'
import {
  uiBlocksItemFromToolEvent,
  unavailableUiBlocksItemFromToolEvent
} from '../features/chat/lib/uiBlocks'
import { applyPlanReviewDecision, planReviewItemFromEvent } from '../features/plan/lib/planReview'
import {
  extractTodoSnapshotFromArgs,
  isTodoToolName,
  latestTodoSnapshot,
  resolveTodoSnapshot
} from './todoPanel'
export { extractTodoSnapshot, extractTodoSnapshotFromArgs, isTodoToolName } from './todoPanel'
import type { TodoSnapshot } from './todoTypes'
import {
  ensureAgentExecution,
  applyAgentBackgroundTimelineEvent,
  applyAgentCompletedTimelineEvent,
  applyAgentNamedTimelineEvent,
  applyAgentSteeredTimelineEvent,
  applyAgentStepTimelineEvent,
  finalizeRunningChatItem,
  terminalToolStatusForRunEvent
} from './agentExecutionRestore'
import { messagesForUserRetryTarget } from './chatRetry'
import {
  appendRecoveredRuntimeToolsAfterThinking,
  appendRecoveredRuntimeToolsBeforeAnswer,
  appendRecoveredRuntimeToolsBeforeThinking,
  recoverMissingRuntimeTools,
  type RuntimeToolRecovery
} from '../features/chat/lib/runtimeToolRecovery'
import { storedPromptImages } from '../features/chat/lib/storedPromptImages'
import { visibleRuntimeUserText } from '../features/chat/lib/runtimePromptText'
import { a2uiReceiptFromToolResult } from '../features/chat/lib/a2uiModel'
import { applyApprovalTimelineEvent } from '../features/chat/lib/approvalTimeline'
import { applyRemoteKernelDeploymentProgress } from '../features/chat/lib/remoteKernelDeploymentProgress'
import {
  deploymentProgressId,
  RestoredRunIndex,
  shouldFinalizeRestoredToolForRun
} from '../features/chat/lib/restoredRunIndex'

const WRAPPER_TOOL_PREFIX = 'wrapper_'
const NOTEBOOK_TOOL_PREFIX = 'notebook_'
const LEGACY_NOTEBOOK_TOOL_PREFIX = 'notebook.'

/**
 * `wrapper_search`/`wrapper_inspect` (see src/main/agent/wrappers/tools.ts)
 * are read-only lookups, `wrapper_run` (composition/tools.ts) executes
 * directly — neither returns `details.kind === 'wrapper_plan'`,
 * so a `WrapperPlanItem` built for one would never get a `planId` and
 * WrapperPlanCard's `!item.planId || !plan` branch would show "正在加载计划…"
 * forever instead of the actual search/inspect result. Both share the
 * `wrapper_` prefix with real execute tools (`wrapperToolName()` sanitizes
 * a canonical id into `wrapper_<id-with-slashes-as-underscores>`, which
 * can't collide with these fixed names), so they need an explicit
 * exclusion rather than a prefix check alone.
 */
const WRAPPER_NON_PLAN_TOOL_NAMES = new Set(['wrapper_search', 'wrapper_inspect', 'wrapper_run'])

/**
 * `wrapper_<id>` execute tool calls render as a `WrapperPlanItem` (a plan
 * card), not a generic `ToolCallItem` — see docs/design/phi-wrapper-
 * technical-design.md, "Chat And UI Integration". `wrapper_search`/
 * `wrapper_inspect` are excluded — see `WRAPPER_NON_PLAN_TOOL_NAMES`.
 */
export function isWrapperToolName(toolName: string): boolean {
  return toolName.startsWith(WRAPPER_TOOL_PREFIX) && !WRAPPER_NON_PLAN_TOOL_NAMES.has(toolName)
}

export function isNotebookToolName(toolName: string): boolean {
  return (
    toolName.startsWith(NOTEBOOK_TOOL_PREFIX) || toolName.startsWith(LEGACY_NOTEBOOK_TOOL_PREFIX)
  )
}

/**
 * Convention for `wrapper_<id>` tool results (Milestone P1.8): the tool
 * returns `{ content: [...], details: { kind: 'wrapper_plan', planId } }`.
 * Large plan metadata never travels through the chat event stream — only
 * the id, which the card uses to load full detail from the wrapper store.
 */
export function extractWrapperPlanId(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined
  const details = (result as { details?: unknown }).details
  if (!details || typeof details !== 'object') return undefined
  const record = details as { kind?: unknown; planId?: unknown }
  if (record.kind !== 'wrapper_plan' || typeof record.planId !== 'string') return undefined
  return record.planId
}

function optionalField<Key extends string, Value>(
  key: Key,
  value: Value | undefined
): Partial<Record<Key, Value>> {
  return value === undefined ? {} : ({ [key]: value } as Record<Key, Value>)
}

function toolOutputArtifactFrom(value: unknown):
  | {
      kind: 'tool_output'
      path: string
      bytes: number
    }
  | undefined {
  if (!value || typeof value !== 'object') return undefined
  const artifact = value as { kind?: unknown; path?: unknown; bytes?: unknown }
  if (
    artifact.kind !== 'tool_output' ||
    typeof artifact.path !== 'string' ||
    typeof artifact.bytes !== 'number'
  ) {
    return undefined
  }
  return { kind: 'tool_output', path: artifact.path, bytes: artifact.bytes }
}

export function toolArgsPreview(args: unknown): string {
  if (!args || typeof args !== 'object') {
    return ''
  }
  const record = args as Record<string, unknown>
  const preferred = ['command', 'path', 'file_path', 'pattern', 'code', 'query', 'title']
  for (const key of preferred) {
    if (typeof record[key] === 'string' && record[key]) {
      return record[key] as string
    }
  }
  const firstString = Object.values(record).find(
    (item): item is string => typeof item === 'string' && item.length > 0
  )
  return firstString ?? ''
}

function textFromToolContentParts(content: unknown[]): string {
  return content
    .map((part) => {
      if (!part || typeof part !== 'object') {
        return ''
      }
      const text = (part as { text?: unknown }).text
      return typeof text === 'string' ? text : ''
    })
    .join('')
}

export function extractToolText(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  if (Array.isArray(value)) {
    return textFromToolContentParts(value)
  }
  if (value && typeof value === 'object') {
    const record = value as { content?: unknown; output?: unknown; text?: unknown }
    if (Array.isArray(record.content)) {
      const text = textFromToolContentParts(record.content)
      if (text) {
        return text
      }
      if (typeof record.output !== 'string' && typeof record.text !== 'string') {
        return ''
      }
    }
    if (typeof record.output === 'string') {
      return record.output
    }
    if (typeof record.text === 'string') {
      return record.text
    }
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return String(value)
    }
  }
  return value == null ? '' : String(value)
}

function textFromContentParts(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (part && typeof part === 'object' && (part as { type?: string }).type === 'text') {
        return (part as { text?: string }).text ?? ''
      }
      return ''
    })
    .join('')
}

function durationBetween(startedAt?: string, completedAt?: string): number | undefined {
  if (!startedAt || !completedAt) return undefined
  const start = Date.parse(startedAt)
  const end = Date.parse(completedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined
  return Math.max(0, end - start)
}

function createdAtField(createdAt?: string): { createdAt: string } | Record<string, never> {
  return typeof createdAt === 'string' ? { createdAt } : {}
}

function completedAtField(completedAt?: string): { completedAt: string } | Record<string, never> {
  return typeof completedAt === 'string' ? { completedAt } : {}
}

function runIdField(runId?: unknown): { runId: string } | Record<string, never> {
  return typeof runId === 'string' && runId ? { runId } : {}
}

function finalizeRestoredRunningToolsForRun(
  state: RestoreState,
  event: { type?: string; runId?: string; createdAt?: string }
): void {
  const status = terminalToolStatusForRunEvent(event.type)
  if (!status) return

  for (const index of state.runIndex.takeRunningIndices(event.runId)) {
    const item = state.items[index]
    if (!item || !shouldFinalizeRestoredToolForRun(item, event.runId)) {
      state.runIndex.track(index)
      continue
    }
    state.items[index] = finalizeRunningChatItem(
      item,
      status,
      event.createdAt,
      durationBetween(item.createdAt, event.createdAt)
    )
  }
}

export function isDisplayableAssistantText(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.length > 0 && trimmed !== '.'
}

export function runLifecycleItemFromPhiTimelineEvent(event: {
  type?: string
  eventId?: string
  runId?: string
  queued?: unknown
  createdAt?: string
  durationMs?: unknown
}): RunLifecycleItem | null {
  if (typeof event.createdAt !== 'string') return null

  const lifecycleEvent =
    event.type === 'run_started' || event.type === 'run_dequeued'
      ? 'started'
      : event.type === 'run_completed'
        ? 'completed'
        : event.type === 'run_failed'
          ? 'failed'
          : event.type === 'run_interrupted'
            ? 'interrupted'
            : null
  if (!lifecycleEvent) return null

  return {
    id: `run-${event.eventId ?? `${event.type}-${event.runId ?? event.createdAt}`}`,
    role: 'run',
    event: lifecycleEvent,
    ...(typeof event.runId === 'string' ? { runId: event.runId } : {}),
    ...(event.type === 'run_started' && event.queued === true ? { queued: true } : {}),
    createdAt: event.createdAt,
    ...(typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
      ? { durationMs: Math.max(0, event.durationMs) }
      : {})
  }
}

type RestoredSessionMessage = {
  source?: string
  role?: string
  type?: string
  eventId?: string
  runId?: string
  queued?: unknown
  approvalId?: string
  phiSessionId?: string
  sessionId?: string
  summary?: string
  capabilityInstall?: unknown
  state?: unknown
  shellJob?: unknown
  userMessageId?: string
  preferPhiTimeline?: boolean
  content?: unknown
  files?: unknown
  totalChanged?: unknown
  truncated?: unknown
  images?: unknown
  toolCallId?: string
  toolName?: string
  args?: unknown
  output?: string
  outputPath?: string
  outputBytes?: number
  outputTruncated?: boolean
  outputArtifact?: unknown
  details?: unknown
  isError?: boolean
  cancelled?: boolean
  durationMs?: number
  createdAt?: string
  agentName?: string
  agentRunId?: string
  agentSessionId?: string
  background?: boolean
  hiddenFromTranscript?: boolean
  task?: string
  step?: unknown
  finalReport?: string
  finalReportPath?: string
  finalReportBytes?: number
  finalReportTruncated?: boolean
  finalReportArtifact?: unknown
  toolCalls?: number
  error?: string
  fromProviderId?: string
  fromModelId?: string
  toProviderId?: string
  toModelId?: string
  toModelName?: string
  phase?: string
  file?: string
  bytesTransferred?: number
  totalBytes?: number
}

type RestoreState = {
  items: ChatItem[]
  runIndex: RestoredRunIndex
  toolCallIndexById: Map<string, number>
  discardedToolCallRuns: Map<string, string | undefined>
  discardedRunIds: Set<string>
  duplicateTextCounts: Map<string, number>
  phiToolCallIds: Set<string>
  runtimeToolRecovery: RuntimeToolRecovery
}

function restoredSessionMessageFrom(value: unknown): RestoredSessionMessage | null {
  return value && typeof value === 'object' ? (value as RestoredSessionMessage) : null
}

function collectPhiTimelineCoverage(messages: unknown[]): {
  duplicateTextCounts: Map<string, number>
  phiToolCallIds: Set<string>
  hasPreferredPhiTimeline: boolean
} {
  const duplicateTextCounts = new Map<string, number>()
  const phiToolCallIds = new Set<string>()
  let hasPreferredPhiTimeline = false
  for (const raw of messages) {
    const message = restoredSessionMessageFrom(raw)
    if (!message || message.source !== 'phi') continue
    if (message.preferPhiTimeline === true) hasPreferredPhiTimeline = true
    if (
      (message.type === 'user_message' || message.type === 'assistant_message_finalized') &&
      typeof message.content === 'string'
    ) {
      duplicateTextCounts.set(message.content, (duplicateTextCounts.get(message.content) ?? 0) + 1)
    }
    if (
      (message.type === 'tool_call_started' ||
        message.type === 'tool_call_completed' ||
        message.type?.startsWith('agent_execution_')) &&
      typeof message.toolCallId === 'string'
    ) {
      phiToolCallIds.add(message.toolCallId)
    }
  }
  return { duplicateTextCounts, phiToolCallIds, hasPreferredPhiTimeline }
}

function isRuntimeMessageCoveredByPhi(
  raw: unknown,
  duplicateTextCounts: Map<string, number>
): boolean {
  const message = restoredSessionMessageFrom(raw)
  if (!message || message.source === 'phi') return false
  if (message.role === 'user') {
    const text = visibleRuntimeUserText(textFromContentParts(message.content))
    return text.length > 0 && duplicateTextCounts.has(text)
  }
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return false
  return message.content.some((part) => {
    if (!part || typeof part !== 'object' || (part as { type?: string }).type !== 'text') {
      return false
    }
    const text = (part as { text?: string }).text ?? ''
    return text.length > 0 && duplicateTextCounts.has(text)
  })
}

function consumeDuplicateText(duplicateTextCounts: Map<string, number>, text: string): boolean {
  const count = duplicateTextCounts.get(text) ?? 0
  if (count <= 0) return false
  if (count === 1) duplicateTextCounts.delete(text)
  else duplicateTextCounts.set(text, count - 1)
  return true
}

function serializedToolArgs(args: unknown): string {
  try {
    return JSON.stringify(args, null, 2) ?? ''
  } catch {
    return ''
  }
}

function restoredStructuredToolDetails(
  current: ToolCallItem,
  result: unknown,
  isError?: boolean,
  args?: unknown,
  previousTodo?: TodoSnapshot
): Partial<Pick<ToolCallItem, 'notebook' | 'todo' | 'a2uiReceipt'>> {
  const details: Partial<Pick<ToolCallItem, 'notebook' | 'todo' | 'a2uiReceipt'>> = {}
  if (isNotebookToolName(current.toolName)) {
    details.notebook = extractNotebookToolSummary(result) ?? current.notebook
  }
  if (current.toolName === 'ask_user_form') {
    details.a2uiReceipt = a2uiReceiptFromToolResult(result) ?? current.a2uiReceipt
  }
  if (isTodoToolName(current.toolName) && !isError) {
    details.todo =
      resolveTodoSnapshot(result, args ?? current.argsJson, previousTodo) ?? current.todo
  }
  return details
}

function applyPrimaryPhiTimelineEvent(items: ChatItem[], message: RestoredSessionMessage): boolean {
  if (applyApprovalTimelineEvent(items, message)) return true
  const planReview = planReviewItemFromEvent(message)
  if (planReview) {
    items.push(planReview)
    return true
  }
  if (applyPlanReviewDecision(items, message)) return true
  const presentedFiles = presentedFilesItemFromPhiTimelineEvent(message)
  if (presentedFiles) {
    items.push(presentedFiles)
    return true
  }
  const workspaceChanges = workspaceChangesItemFromPhiTimelineEvent(message)
  if (!workspaceChanges) return false
  items.push(workspaceChanges)
  return true
}

function removeRestoreRows(state: RestoreState, from: number, count: number): void {
  for (const [id, index] of state.toolCallIndexById) {
    if (index >= from + count) state.toolCallIndexById.set(id, index - count)
    else if (index >= from) state.toolCallIndexById.delete(id)
  }
  state.runIndex.rebuild()
}

function recordDiscardedRetryItems(
  state: RestoreState,
  from: number,
  retryRunId: string | undefined
): void {
  for (let index = from; index < state.items.length; index += 1) {
    const item = state.items[index]
    const runId = 'runId' in item && typeof item.runId === 'string' ? item.runId : undefined
    if (runId && runId !== retryRunId) state.discardedRunIds.add(runId)
  }
  for (const [id, index] of state.toolCallIndexById) {
    if (index < from) continue
    const item = state.items[index]
    const runId = item && 'runId' in item && typeof item.runId === 'string' ? item.runId : undefined
    state.discardedToolCallRuns.set(id, runId)
  }
}

function isDiscardedToolEvent(
  state: RestoreState,
  toolCallId: string,
  runId: string | undefined,
  kind: 'started' | 'completed'
): boolean {
  if (runId && state.discardedRunIds.has(runId)) return true
  if (!state.discardedToolCallRuns.has(toolCallId)) return false
  const discardedRunId = state.discardedToolCallRuns.get(toolCallId)
  const matchesDiscarded =
    kind === 'completed'
      ? !discardedRunId || !runId || discardedRunId === runId
      : Boolean(discardedRunId && runId && discardedRunId === runId)
  if (matchesDiscarded) return true
  state.discardedToolCallRuns.delete(toolCallId)
  return false
}

function appendPhiRunLifecycle(state: RestoreState, message: RestoredSessionMessage): void {
  const lifecycleItem = runLifecycleItemFromPhiTimelineEvent(message)
  const terminalStatus = terminalToolStatusForRunEvent(message.type)
  if (!lifecycleItem && !terminalStatus) return
  const runId = lifecycleItem?.runId ?? message.runId
  if (
    (lifecycleItem ? lifecycleItem.event !== 'started' : Boolean(terminalStatus)) &&
    state.runIndex.hasDeploymentProgress(runId)
  ) {
    const at = state.items.findIndex((item) => item.id === deploymentProgressId(runId))
    if (at >= 0) {
      state.items.splice(at, 1)
      removeRestoreRows(state, at, 1)
    }
  }
  if (terminalStatus) finalizeRestoredRunningToolsForRun(state, message)
  if (lifecycleItem) state.items.push(lifecycleItem)
}

function applyPhiAgentExecutionEvent(
  state: RestoreState,
  message: RestoredSessionMessage
): boolean {
  const { items } = state
  let index: number | undefined
  switch (message.type) {
    case 'agent_execution_started':
      if (message.agentName && message.toolCallId) {
        index = ensureAgentExecution(items, message)
        state.toolCallIndexById.set(message.toolCallId, index)
      }
      break
    case 'agent_execution_background':
      index = applyAgentBackgroundTimelineEvent(items, message)
      break
    case 'agent_execution_named':
      index = applyAgentNamedTimelineEvent(items, message)
      break
    case 'agent_execution_steered':
      index = applyAgentSteeredTimelineEvent(items, message)
      break
    case 'agent_execution_step':
      index = applyAgentStepTimelineEvent(items, message)
      break
    case 'agent_execution_completed':
      index = applyAgentCompletedTimelineEvent(items, message)
      break
    default:
      return false
  }
  if (index !== undefined) state.runIndex.track(index)
  return true
}

function mergeLatePhiToolCallStarted(
  state: RestoreState,
  existingIndex: number,
  existing: ToolCallItem,
  message: RestoredSessionMessage
): ToolCallItem {
  const toolName = typeof message.toolName === 'string' ? message.toolName : existing.toolName
  const hasArgs = message.args !== undefined
  const argsJson = hasArgs ? serializedToolArgs(message.args) : existing.argsJson
  const argsPreview = hasArgs ? toolArgsPreview(message.args) : existing.argsPreview
  const createdAt = typeof message.createdAt === 'string' ? message.createdAt : existing.createdAt
  const durationMs = existing.durationMs ?? durationBetween(createdAt, existing.completedAt)
  const fallbackTodo =
    existing.status === 'done' && isTodoToolName(toolName) && !existing.todo
      ? extractTodoSnapshotFromArgs(
          message.args ?? argsJson,
          latestTodoSnapshot(state.items, existingIndex)
        )
      : undefined
  return {
    ...existing,
    toolName,
    argsPreview,
    argsJson,
    ...createdAtField(createdAt),
    ...optionalField('durationMs', durationMs),
    ...(fallbackTodo ? { todo: fallbackTodo } : {})
  }
}

function appendPhiToolCallStarted(state: RestoreState, message: RestoredSessionMessage): boolean {
  if (typeof message.toolCallId !== 'string') return false
  const existingIndex = state.toolCallIndexById.get(message.toolCallId)
  const existing = existingIndex !== undefined ? state.items[existingIndex] : undefined
  if (
    existingIndex === undefined &&
    isDiscardedToolEvent(state, message.toolCallId, message.runId, 'started')
  ) {
    return true
  }
  if (
    existing?.role === 'agent_execution' &&
    (!existing.runId || !message.runId || existing.runId === message.runId)
  )
    return true
  if (existingIndex !== undefined && existing?.role === 'tool') {
    state.items[existingIndex] = mergeLatePhiToolCallStarted(
      state,
      existingIndex,
      existing,
      message
    )
    return true
  }
  state.toolCallIndexById.set(message.toolCallId, state.items.length)
  state.items.push({
    id: message.toolCallId,
    role: 'tool',
    ...runIdField(message.runId),
    toolName: typeof message.toolName === 'string' ? message.toolName : 'tool',
    argsPreview: toolArgsPreview(message.args),
    argsJson: serializedToolArgs(message.args),
    output: '',
    status: 'running',
    ...createdAtField(message.createdAt)
  })
  return true
}

function completedPhiToolItemFromMessage(
  state: RestoreState,
  message: RestoredSessionMessage & { toolCallId: string },
  outputArtifact: ReturnType<typeof toolOutputArtifactFrom>
): ToolCallItem {
  const base: ToolCallItem = {
    id: message.toolCallId,
    role: 'tool',
    ...runIdField(message.runId),
    toolName: typeof message.toolName === 'string' ? message.toolName : 'tool',
    argsPreview: toolArgsPreview(message.args),
    argsJson: serializedToolArgs(message.args),
    output: message.output ?? '',
    outputPath: message.outputPath ?? outputArtifact?.path,
    outputBytes: message.outputBytes ?? outputArtifact?.bytes,
    outputTruncated: message.outputTruncated,
    outputArtifact,
    status: message.isError ? 'error' : 'done',
    ...createdAtField(message.createdAt),
    ...completedAtField(message.createdAt)
  }
  const previousTodo =
    isTodoToolName(base.toolName) && !message.isError ? latestTodoSnapshot(state.items) : undefined
  return {
    ...base,
    ...restoredStructuredToolDetails(
      base,
      { details: message.details },
      message.isError,
      message.args,
      previousTodo
    )
  }
}

function completeExistingPhiToolItem(
  state: RestoreState,
  index: number,
  current: ToolCallItem,
  message: RestoredSessionMessage,
  outputArtifact: ReturnType<typeof toolOutputArtifactFrom>
): void {
  const durationMs = durationBetween(current.createdAt, message.createdAt)
  const previousTodo =
    isTodoToolName(current.toolName) && !message.isError
      ? latestTodoSnapshot(state.items, index)
      : undefined
  state.items[index] = {
    ...current,
    output: message.output ?? current.output,
    outputPath: message.outputPath ?? outputArtifact?.path,
    outputBytes: message.outputBytes ?? outputArtifact?.bytes,
    outputTruncated: message.outputTruncated,
    outputArtifact,
    ...restoredStructuredToolDetails(
      current,
      { details: message.details },
      message.isError,
      message.args,
      previousTodo
    ),
    status: message.isError ? 'error' : 'done',
    ...completedAtField(message.createdAt),
    ...optionalField('durationMs', durationMs)
  }
  state.runIndex.track(index)
}

function applyPhiToolCallCompleted(state: RestoreState, message: RestoredSessionMessage): boolean {
  if (typeof message.toolCallId !== 'string') return false
  const index = state.toolCallIndexById.get(message.toolCallId)
  if (
    index === undefined &&
    isDiscardedToolEvent(state, message.toolCallId, message.runId, 'completed')
  ) {
    return true
  }
  const outputArtifact = toolOutputArtifactFrom(message.outputArtifact)
  if (index !== undefined) {
    const current = state.items[index]
    if (current?.role === 'tool') {
      completeExistingPhiToolItem(state, index, current, message, outputArtifact)
    }
  } else {
    const newIndex = state.items.length
    state.toolCallIndexById.set(message.toolCallId, newIndex)
    state.items.push(
      completedPhiToolItemFromMessage(
        state,
        { ...message, toolCallId: message.toolCallId },
        outputArtifact
      )
    )
    state.runIndex.track(newIndex)
  }
  const uiBlocks =
    uiBlocksItemFromToolEvent(message) ?? unavailableUiBlocksItemFromToolEvent(message)
  if (uiBlocks && !state.items.some((item) => item.id === uiBlocks.id)) state.items.push(uiBlocks)
  return true
}

function appendPhiUserMessage(state: RestoreState, message: RestoredSessionMessage): boolean {
  if (typeof message.content !== 'string') return false
  const images = storedPromptImages(message.images)
  state.items.push({
    id: message.eventId ?? `user-${state.items.length}`,
    role: 'user',
    content: message.content,
    ...(images.length ? { images } : {}),
    ...createdAtField(message.createdAt)
  })
  return true
}

function applyPhiUserRetry(state: RestoreState, message: RestoredSessionMessage): void {
  const retryImages = storedPromptImages(message.images)
  const nextItems = messagesForUserRetryTarget(state.items, {
    ...(typeof message.userMessageId === 'string' ? { id: message.userMessageId } : {}),
    ...(typeof message.content === 'string' ? { content: message.content } : {}),
    ...(retryImages.length ? { imageIds: retryImages.map((image) => image.id) } : {})
  })
  if (nextItems !== state.items) {
    const removed = state.items.length - nextItems.length
    recordDiscardedRetryItems(state, nextItems.length, message.runId)
    state.items.length = nextItems.length
    // Retry preserves the prefix and can edit only its final user row.
    state.items[nextItems.length - 1] = nextItems[nextItems.length - 1]
    removeRestoreRows(state, nextItems.length, removed)
  }
}

function appendPhiAssistantMessage(state: RestoreState, message: RestoredSessionMessage): boolean {
  if (typeof message.content !== 'string') return false
  if (!isDisplayableAssistantText(message.content)) return true
  appendRecoveredRuntimeToolsBeforeAnswer(
    state.items,
    state.runtimeToolRecovery,
    message.content,
    message.runId,
    message.createdAt
  )
  state.items.push({
    id: message.eventId ?? `assistant-${state.items.length}`,
    role: 'assistant',
    content: message.content,
    ...createdAtField(message.createdAt)
  })
  return true
}

function appendPhiThinkingMessage(state: RestoreState, message: RestoredSessionMessage): boolean {
  if (typeof message.content !== 'string') return false
  appendRecoveredRuntimeToolsBeforeThinking(
    state.items,
    state.runtimeToolRecovery,
    message.runId,
    message.createdAt
  )
  state.items.push({
    id: message.eventId ?? `thinking-${state.items.length}`,
    role: 'thinking',
    content: message.content,
    ...completedAtField(message.createdAt),
    ...(typeof message.durationMs === 'number' ? { durationMs: message.durationMs } : {})
  })
  appendRecoveredRuntimeToolsAfterThinking(
    state.items,
    state.runtimeToolRecovery,
    message.runId,
    message.createdAt
  )
  return true
}

function applyTypedPhiTimelineEvent(state: RestoreState, message: RestoredSessionMessage): boolean {
  switch (message.type) {
    case 'tool_call_started':
      return appendPhiToolCallStarted(state, message)
    case 'tool_call_completed':
      return applyPhiToolCallCompleted(state, message)
    case 'user_message':
      return appendPhiUserMessage(state, message)
    case 'user_message_retry':
      applyPhiUserRetry(state, message)
      return true
    case 'assistant_message_finalized':
      return appendPhiAssistantMessage(state, message)
    case 'assistant_thinking_completed':
      return appendPhiThinkingMessage(state, message)
    default:
      return false
  }
}

function appendGenericPhiTimelineItem(items: ChatItem[], message: RestoredSessionMessage): void {
  const item = chatItemFromPhiTimelineEvent(message)
  if (!item) return
  if (
    item.role === 'error' &&
    !item.olderKernelBusy &&
    !item.noticeKind &&
    mergeEquivalentErrorDetail(items, item.content, item.providerError, { runId: item.runId })
  ) {
    return
  }
  items.push(item)
}

function appendPhiTimelineMessage(state: RestoreState, message: RestoredSessionMessage): void {
  if (applyChatShellJobEvent(state.items, message)) return
  if (message.type === 'remote_kernel_deployment_progress') {
    const at = state.runIndex.hasDeploymentProgress(message.runId)
      ? state.items.findIndex((item) => item.id === deploymentProgressId(message.runId))
      : -1
    const beforeLength = state.items.length
    if (applyRemoteKernelDeploymentProgress(state.items, message)) {
      if (at >= 0 && state.items.length < beforeLength) removeRestoreRows(state, at, 1)
      else if (at >= 0) state.runIndex.track(at)
      return
    }
  }
  if (applyPrimaryPhiTimelineEvent(state.items, message)) return
  appendPhiRunLifecycle(state, message)
  if (applyPhiAgentExecutionEvent(state, message)) return
  if (applyTypedPhiTimelineEvent(state, message)) return
  appendGenericPhiTimelineItem(state.items, message)
}

function appendRuntimeUserMessage(state: RestoreState, message: RestoredSessionMessage): void {
  const text = visibleRuntimeUserText(textFromContentParts(message.content))
  if (consumeDuplicateText(state.duplicateTextCounts, text)) return
  if (text) state.items.push({ id: `user-${state.items.length}`, role: 'user', content: text })
}

function appendRuntimeAssistantPart(state: RestoreState, part: unknown): void {
  if (!part || typeof part !== 'object') return
  const record = part as {
    type?: string
    text?: string
    thinking?: string
    id?: string
    name?: string
    arguments?: unknown
  }
  if (record.type === 'text') {
    const text = record.text ?? ''
    if (consumeDuplicateText(state.duplicateTextCounts, text)) return
    if (isDisplayableAssistantText(text)) {
      state.items.push({ id: `assistant-${state.items.length}`, role: 'assistant', content: text })
    }
    return
  }
  if (record.type === 'thinking') {
    const text = record.thinking ?? ''
    if (text)
      state.items.push({ id: `thinking-${state.items.length}`, role: 'thinking', content: text })
    return
  }
  if (record.type !== 'toolCall') return
  const id = record.id ?? `tool-${state.items.length}`
  if (state.phiToolCallIds.has(id)) return
  state.toolCallIndexById.set(id, state.items.length)
  state.items.push({
    id,
    role: 'tool',
    toolName: record.name ?? 'tool',
    argsPreview: toolArgsPreview(record.arguments),
    argsJson: serializedToolArgs(record.arguments),
    output: '',
    status: 'done'
  })
}

function appendRuntimeAssistantMessage(state: RestoreState, content: unknown[]): void {
  for (const part of content) appendRuntimeAssistantPart(state, part)
}

function applyRuntimeToolResult(state: RestoreState, message: RestoredSessionMessage): void {
  if (typeof message.toolCallId !== 'string' || state.phiToolCallIds.has(message.toolCallId)) return
  const index = state.toolCallIndexById.get(message.toolCallId)
  if (index === undefined) return
  const current = state.items[index]
  if (current?.role !== 'tool') return
  const resultSource = message.details !== undefined ? message : message.content
  const previousTodo =
    isTodoToolName(current.toolName) && !message.isError
      ? latestTodoSnapshot(state.items, index)
      : undefined
  state.items[index] = {
    ...current,
    output: extractToolText(message.content) || current.output,
    ...restoredStructuredToolDetails(
      current,
      resultSource,
      message.isError,
      undefined,
      previousTodo
    ),
    status: message.isError ? 'error' : 'done'
  }
  state.runIndex.track(index)
}

function appendRuntimeMessage(state: RestoreState, message: RestoredSessionMessage): void {
  if (message.role === 'user') {
    appendRuntimeUserMessage(state, message)
    return
  }
  if (message.role === 'assistant' && Array.isArray(message.content)) {
    appendRuntimeAssistantMessage(state, message.content)
    return
  }
  if (message.role === 'toolResult') applyRuntimeToolResult(state, message)
}

/**
 * Turns the raw AgentMessage[] a saved session resumes with into the same ChatItem[]
 * shape the live streaming reducer in App.tsx builds incrementally, so resuming an
 * old conversation renders identically to one that just finished streaming.
 */
export function chatItemsFromSessionMessages(messages: unknown[]): ChatItem[] {
  const coverage = collectPhiTimelineCoverage(messages)
  const runtimeCoveredFromIndex = coverage.hasPreferredPhiTimeline
    ? messages.findIndex((message) =>
        isRuntimeMessageCoveredByPhi(message, coverage.duplicateTextCounts)
      )
    : -1
  const items: ChatItem[] = []
  const state: RestoreState = {
    items,
    runIndex: new RestoredRunIndex(items),
    toolCallIndexById: new Map(),
    discardedToolCallRuns: new Map(),
    discardedRunIds: new Set(),
    duplicateTextCounts: coverage.duplicateTextCounts,
    phiToolCallIds: coverage.phiToolCallIds,
    runtimeToolRecovery: recoverMissingRuntimeTools(
      messages,
      runtimeCoveredFromIndex,
      coverage.phiToolCallIds,
      { textFromContentParts, toolArgsPreview, extractToolText }
    )
  }

  for (const [messageIndex, raw] of messages.entries()) {
    const message = restoredSessionMessageFrom(raw)
    if (!message) continue
    if (
      runtimeCoveredFromIndex >= 0 &&
      messageIndex >= runtimeCoveredFromIndex &&
      message.source !== 'phi'
    ) {
      continue
    }
    const fromIndex = state.items.length
    if (message.source === 'phi') appendPhiTimelineMessage(state, message)
    else appendRuntimeMessage(state, message)
    state.runIndex.appended(fromIndex)
  }
  return state.items
}
