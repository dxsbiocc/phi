import { chatCopy } from '../features/chat/lib/chatCopy'
import type {
  AgentExecutionItem,
  ChatItem,
  ChatMessage,
  RunLifecycleItem,
  ToolCallItem,
  PresentedFilesItem,
  PlanReviewItem,
  PlanRunRecordItem,
  UiBlocksItem,
  WorkspaceChangeSummaryItem,
  WrapperPlanItem
} from '../types'
import { mergeTurnFileItems } from '../features/chat/lib/presentedFiles'

export type VisibleChatItem =
  | ChatMessage
  | ToolCallItem
  | WrapperPlanItem
  | AgentExecutionItem
  | WorkspaceChangeSummaryItem
  | PresentedFilesItem
  | UiBlocksItem
  | PlanReviewItem
  | PlanRunRecordItem

export type ProcessingItem =
  | ToolCallItem
  | AgentExecutionItem
  | (ChatMessage & { role: 'assistant' | 'error' | 'warning' | 'thinking' })

export type RenderGroup =
  | { kind: 'tool-group'; key: string; items: ToolCallItem[] }
  | {
      kind: 'processing-group'
      key: string
      items: ProcessingItem[]
      /** The turn ended in a terminal run failure rather than a result. */
      failed?: boolean
      /** The turn's run lifecycle reached a terminal event. */
      settled?: boolean
      startedAtMs?: number
      completedAtMs?: number
      durationMs?: number
    }
  | { kind: 'single'; key: string; item: VisibleChatItem }

function isRunLifecycleItem(message: ChatItem): message is RunLifecycleItem {
  return message.role === 'run'
}

function isTerminalRunLifecycleItem(message: ChatItem): message is RunLifecycleItem {
  return isRunLifecycleItem(message) && message.event !== 'started'
}

function isApprovalNotice(message: ChatItem): boolean {
  return message.role !== 'run' && 'approval' in message && Boolean(message.approval)
}

function isTerminalRunFailureItem(message: ChatItem): boolean {
  return (
    isRunLifecycleItem(message) && (message.event === 'failed' || message.event === 'interrupted')
  )
}

function isInterruptedNotice(message: ChatItem): message is ChatMessage & { role: 'warning' } {
  return message.role === 'warning' && message.noticeKind === 'run_interrupted'
}

function isManualInterruptedNotice(
  message: ChatItem
): message is ChatMessage & { role: 'warning' } {
  return isInterruptedNotice(message) && message.interruptedReason !== 'app_restarted'
}

/**
 * A turn's outcome is determined by its latest terminal lifecycle event, plus any subsequent
 * unclosed error or interruption signal (e.g., a failed continuation after an earlier completion).
 * A denied approval is a per-tool-call error and does not fail a completed turn.
 */
function turnItemsIndicateRunFailure(items: ChatItem[]): boolean {
  const lastTerminalIndex = items.findLastIndex(isTerminalRunLifecycleItem)
  if (lastTerminalIndex >= 0 && isTerminalRunFailureItem(items[lastTerminalIndex])) {
    return true
  }
  const tail = lastTerminalIndex >= 0 ? items.slice(lastTerminalIndex + 1) : items
  return tail.some(
    (item) => (item.role === 'error' && !isApprovalNotice(item)) || isInterruptedNotice(item)
  )
}

function isVisibleChatItem(message: ChatItem): message is VisibleChatItem {
  return !isRunLifecycleItem(message)
}

function groupConsecutiveTools(messages: ChatItem[]): RenderGroup[] {
  const groups: RenderGroup[] = []
  let run: ToolCallItem[] = []

  const flushRun = (): void => {
    if (run.length === 0) return
    if (run.length === 1) {
      groups.push({ kind: 'single', key: run[0].id, item: run[0] })
    } else {
      groups.push({ kind: 'tool-group', key: run[0].id, items: run })
    }
    run = []
  }

  for (const message of messages) {
    if (message.role === 'tool') {
      run.push(message)
    } else if (isVisibleChatItem(message)) {
      flushRun()
      groups.push({ kind: 'single', key: message.id, item: message })
    }
  }
  flushRun()

  return groups
}

function isProcessingItem(message: ChatItem): message is ProcessingItem {
  // wrapper_plan is a persistent artifact like the final answer, not
  // transient tool noise to collapse — never sweep it into a processing
  // group. See docs/design/phi-wrapper-technical-design.md, "Chat And UI
  // Integration". Interrupted notices are turn-level status signals: manual
  // ones are suppressed when the fold summarizes the interruption, while
  // restart-recovery notices must stay visible outside the fold.
  return (
    message.role !== 'user' &&
    message.role !== 'run' &&
    message.role !== 'wrapper_plan' &&
    message.role !== 'workspace_changes' &&
    message.role !== 'presented_files' &&
    message.role !== 'ui_blocks' &&
    message.role !== 'plan_review' &&
    message.role !== 'plan_run' &&
    !isInterruptedNotice(message)
  )
}

function isProcessingArtifact(message: ChatItem): boolean {
  return (
    message.role === 'tool' || message.role === 'thinking' || message.role === 'agent_execution'
  )
}

function isBackgroundNotice(message: ChatItem): message is ChatMessage & { role: 'warning' } {
  return message.role === 'warning' && Boolean(message.backgroundJobNotice)
}

/**
 * Collapses consecutive failed wrapper notices for the same `wrapperId` into a single
 * notice carrying the latest attempt metadata and the cumulative `attemptCount`.
 */
export function collapseRepeatedWrapperNotices<T extends ChatItem>(items: readonly T[]): T[] {
  const result: T[] = []
  for (const item of items) {
    const prev = result[result.length - 1]
    if (
      prev &&
      isBackgroundNotice(prev) &&
      isBackgroundNotice(item) &&
      prev.backgroundJobNotice?.state === 'failed' &&
      item.backgroundJobNotice?.state === 'failed' &&
      prev.backgroundJobNotice.wrapperId &&
      prev.backgroundJobNotice.wrapperId === item.backgroundJobNotice.wrapperId
    ) {
      const prevAttempts = prev.backgroundJobNotice.attemptCount ?? 1
      const nextAttempts = item.backgroundJobNotice.attemptCount ?? 1
      const mergedNotice = Object.defineProperties(
        {},
        {
          ...Object.getOwnPropertyDescriptors(item.backgroundJobNotice),
          attemptCount: {
            value: prevAttempts + nextAttempts,
            enumerable: true,
            configurable: true,
            writable: true
          }
        }
      )
      result[result.length - 1] = Object.defineProperties(
        {},
        {
          ...Object.getOwnPropertyDescriptors(item),
          backgroundJobNotice: {
            value: mergedNotice,
            enumerable: true,
            configurable: true,
            writable: true
          }
        }
      ) as T
      continue
    }
    result.push(item)
  }
  return result
}

function isTurnTailFileItem(
  message: ChatItem
): message is PresentedFilesItem | WorkspaceChangeSummaryItem {
  return message.role === 'presented_files' || message.role === 'workspace_changes'
}

const MAX_TIMESTAMP_CACHE_ENTRIES = 2_048
const parsedTimestampCache = new Map<string, number | null>()

export function timestampMs(value?: string): number | null {
  if (!value) return null
  const cached = parsedTimestampCache.get(value)
  if (cached !== undefined) return cached
  const parsed = Date.parse(value)
  const result = Number.isFinite(parsed) ? parsed : null
  if (parsedTimestampCache.size >= MAX_TIMESTAMP_CACHE_ENTRIES) {
    const oldestKey = parsedTimestampCache.keys().next().value
    if (oldestKey !== undefined) parsedTimestampCache.delete(oldestKey)
  }
  parsedTimestampCache.set(value, result)
  return result
}

function itemStartedAtMs(item: ChatItem): number | null {
  if (isRunLifecycleItem(item)) return timestampMs(item.createdAt)

  const createdAt = timestampMs(item.createdAt)
  const completedAt = timestampMs('completedAt' in item ? item.completedAt : undefined)
  const durationStart =
    completedAt !== null && 'durationMs' in item && typeof item.durationMs === 'number'
      ? Math.max(0, completedAt - item.durationMs)
      : null

  if (createdAt !== null && durationStart !== null) return Math.min(createdAt, durationStart)
  if (createdAt !== null) return createdAt
  return durationStart
}

function firstRunStartedAtMs(items: ChatItem[]): number | undefined {
  const started = items.filter(
    (item): item is RunLifecycleItem => isRunLifecycleItem(item) && item.event === 'started'
  )
  // Prefer actual execution start (non-queued run_started / run_dequeued) over queue enqueue time
  // so queue wait time never inflates execution elapsed duration.
  const executingTimestamps = started
    .filter((item) => item.queued !== true)
    .map((item) => timestampMs(item.createdAt))
    .filter((value): value is number => value !== null)
  if (executingTimestamps.length > 0) return Math.min(...executingTimestamps)
  const queuedTimestamps = started
    .map((item) => timestampMs(item.createdAt))
    .filter((value): value is number => value !== null)
  return queuedTimestamps.length > 0 ? Math.min(...queuedTimestamps) : undefined
}

function lastRunTerminalAtMs(items: ChatItem[]): number | undefined {
  const timestamps = items
    .filter(
      (item): item is RunLifecycleItem => isRunLifecycleItem(item) && item.event !== 'started'
    )
    .map((item) => timestampMs(item.createdAt))
    .filter((value): value is number => value !== null)
  return timestamps.length > 0 ? Math.max(...timestamps) : undefined
}

function earliestRunStartMs(items: ChatItem[]): number | undefined {
  const timestamps: number[] = []
  for (const item of items) {
    if (!isRunLifecycleItem(item)) continue
    const createdAt = timestampMs(item.createdAt)
    if (createdAt === null) continue
    if (item.event === 'started') {
      if (item.queued === true) continue
      timestamps.push(createdAt)
    } else if (typeof item.durationMs === 'number' && Number.isFinite(item.durationMs)) {
      timestamps.push(Math.max(0, createdAt - Math.max(0, item.durationMs)))
    }
  }
  return timestamps.length > 0 ? Math.min(...timestamps) : undefined
}

function turnRunTiming(items: ChatItem[]): {
  startedAtMs?: number
  completedAtMs?: number
  durationMs?: number
  settled: boolean
} {
  const lifecycleItems = items.filter(isRunLifecycleItem)
  const startedAtMs = firstRunStartedAtMs(lifecycleItems)
  const earliestStart = earliestRunStartMs(lifecycleItems)
  const terminalAtMs = lastRunTerminalAtMs(lifecycleItems)
  const lastLifecycle = lifecycleItems.at(-1)
  const hasUnclosedRun = lastLifecycle?.event === 'started'
  const completedAtMs = hasUnclosedRun ? undefined : terminalAtMs

  if (hasUnclosedRun) {
    return {
      startedAtMs: earliestStart ?? startedAtMs,
      completedAtMs: undefined,
      durationMs: undefined,
      settled: false
    }
  }

  const startedCount = lifecycleItems.filter(
    (item) => item.event === 'started' && item.queued !== true
  ).length
  const terminalItems = lifecycleItems.filter((item) => item.event !== 'started')
  const settled = !hasUnclosedRun && terminalItems.length > 0
  if (terminalItems.length === 0) {
    return { startedAtMs, completedAtMs, durationMs: undefined, settled }
  }

  // A single-run turn can trust its stored terminal durationMs directly (including when
  // history pagination omitted the matching run_started event). Multi-run turns (for example
  // plan execution or background-agent automatic continuations) span multiple runs and must
  // report the full wall-clock span rather than only the final continuation's duration.
  if (startedCount <= 1 && terminalItems.length === 1) {
    const singleDuration = terminalItems[0].durationMs
    const durationMs =
      typeof singleDuration === 'number' && Number.isFinite(singleDuration)
        ? Math.max(0, singleDuration)
        : undefined
    return { startedAtMs, completedAtMs, durationMs, settled }
  }

  const durationMs =
    earliestStart !== undefined && completedAtMs !== undefined
      ? Math.max(0, completedAtMs - earliestStart)
      : undefined
  return { startedAtMs: earliestStart ?? startedAtMs, completedAtMs, durationMs, settled }
}

function itemCompletedAtMs(item: ChatItem): number | null {
  if (isRunLifecycleItem(item)) return timestampMs(item.createdAt)

  return (
    timestampMs('completedAt' in item ? item.completedAt : undefined) ?? timestampMs(item.createdAt)
  )
}

function minTimestamp(items: ChatItem[]): number | undefined {
  const timestamps = items
    .map(itemStartedAtMs)
    .filter((value): value is number => typeof value === 'number')
  return timestamps.length > 0 ? Math.min(...timestamps) : undefined
}

function maxTimestamp(items: ChatItem[]): number | undefined {
  const timestamps = items
    .map(itemCompletedAtMs)
    .filter((value): value is number => typeof value === 'number')
  return timestamps.length > 0 ? Math.max(...timestamps) : undefined
}

function processingGroupKey(turnItems: ChatItem[], processingItems: ProcessingItem[]): string {
  const lifecycle = turnItems.find(isRunLifecycleItem)
  return `processing-${lifecycle?.runId ?? lifecycle?.id ?? processingItems[0]?.id ?? turnItems[0].id}`
}

export function groupMessages(
  messages: ChatItem[],
  options: { activeRun?: boolean } = {}
): RenderGroup[] {
  const groups: RenderGroup[] = []
  let turnItems: ChatItem[] = []

  const flushTurn = (activeTurn = false): void => {
    if (turnItems.length === 0) return

    const turnTailFiles = mergeTurnFileItems(turnItems.filter(isTurnTailFileItem))
    const {
      startedAtMs: runStartedAtMs,
      completedAtMs: runCompletedAtMs,
      durationMs: runDurationMs,
      settled: runSettled
    } = turnRunTiming(turnItems)
    // A run that failed or was interrupted never produced a result, so the fold must not claim
    // completion. The terminal lifecycle item and the error card both render outside the fold.
    // A denied approval is only a per-tool-call error and must not fail a run that later completes.
    const runFailed = turnItemsIndicateRunFailure(turnItems)
    const lastProcessingIndex = turnItems.findLastIndex(isProcessingArtifact)
    if (lastProcessingIndex < 0) {
      let suppressManualInterrupted = false
      if (runStartedAtMs !== undefined) {
        const visibleItems = turnItems.filter(isVisibleChatItem)
        if (visibleItems.length > 0 || groups.length > 0) {
          suppressManualInterrupted = runFailed
          groups.push({
            kind: 'processing-group',
            key: processingGroupKey(turnItems, []),
            items: [],
            ...(runFailed ? { failed: true } : {}),
            ...(runSettled ? { settled: true } : {}),
            startedAtMs: runStartedAtMs,
            completedAtMs: runCompletedAtMs ?? maxTimestamp(turnItems),
            durationMs: runDurationMs
          })
        }
      }
      const collapsedTurnItems = collapseRepeatedWrapperNotices(
        turnItems.filter(
          (item): item is VisibleChatItem =>
            isVisibleChatItem(item) &&
            !isTurnTailFileItem(item) &&
            !(suppressManualInterrupted && isManualInterruptedNotice(item))
        )
      )
      groups.push(
        ...collapsedTurnItems.map((item) => ({ kind: 'single' as const, key: item.id, item }))
      )
      groups.push(...turnTailFiles.map((item) => ({ kind: 'single' as const, key: item.id, item })))
      turnItems = []
      return
    }

    const keepStreamingTextInProcessing = activeTurn && runCompletedAtMs === undefined
    const earlyPersistentItems = keepStreamingTextInProcessing
      ? []
      : turnItems
          .slice(0, lastProcessingIndex + 1)
          .filter(
            (item): item is VisibleChatItem =>
              isVisibleChatItem(item) && !isProcessingItem(item) && !isTurnTailFileItem(item)
          )
    const processingItems = keepStreamingTextInProcessing
      ? turnItems.filter(isProcessingItem)
      : turnItems.slice(0, lastProcessingIndex + 1).filter(isProcessingItem)
    const trailingItems = keepStreamingTextInProcessing
      ? turnItems.filter(
          (item): item is VisibleChatItem =>
            isVisibleChatItem(item) && !isProcessingItem(item) && !isTurnTailFileItem(item)
        )
      : turnItems
          .slice(lastProcessingIndex + 1)
          .filter(
            (item): item is VisibleChatItem => isVisibleChatItem(item) && !isTurnTailFileItem(item)
          )
    // Fold background run finish notices into the turn's processing group, and suppress
    // redundant manual run_interrupted notices because the fold header already shows the
    // interrupted icon and summary. Restart-recovery notices stay visible outside the fold
    // so the user still sees why the run stopped.
    const foldedNotices = keepStreamingTextInProcessing
      ? []
      : trailingItems.filter(isBackgroundNotice)
    const suppressManualInterrupted =
      !keepStreamingTextInProcessing &&
      runFailed &&
      (processingItems.length > 0 || foldedNotices.length > 0 || runStartedAtMs !== undefined)
    const visibleEarlyItems = earlyPersistentItems.filter(
      (item) => !(suppressManualInterrupted && isManualInterruptedNotice(item))
    )
    const answerItems = trailingItems.filter(
      (item) =>
        !foldedNotices.some((notice) => notice === item) &&
        !(suppressManualInterrupted && isManualInterruptedNotice(item))
    )
    const foldedItems = collapseRepeatedWrapperNotices([...processingItems, ...foldedNotices])
    if (foldedItems.length > 0 || runStartedAtMs !== undefined) {
      groups.push({
        kind: 'processing-group',
        key: processingGroupKey(turnItems, processingItems),
        items: foldedItems,
        ...(runFailed ? { failed: true } : {}),
        ...(runSettled ? { settled: true } : {}),
        startedAtMs: runStartedAtMs ?? minTimestamp(processingItems),
        completedAtMs: runCompletedAtMs ?? maxTimestamp(turnItems),
        durationMs: runDurationMs
      })
    }

    const collapsedSingles = collapseRepeatedWrapperNotices([
      ...visibleEarlyItems,
      ...answerItems,
      ...turnTailFiles
    ])
    groups.push(
      ...collapsedSingles.map((item) => ({
        kind: 'single' as const,
        key: item.id,
        item
      }))
    )
    turnItems = []
  }

  for (const message of messages) {
    if (message.role === 'agent_execution' && message.hiddenFromTranscript) {
      continue
    }
    if (message.role === 'user') {
      flushTurn()
      groups.push({ kind: 'single', key: message.id, item: message })
      continue
    }

    turnItems.push(message)
  }

  flushTurn(Boolean(options.activeRun))
  return groups
}

export function activeProcessingGroupIndex(groups: RenderGroup[], activeRun: boolean): number {
  if (!activeRun) return -1
  const lastUserIndex = groups.findLastIndex(
    (group) => group.kind === 'single' && group.item.role === 'user'
  )
  return groups.findLastIndex(
    (group, index) => index > lastUserIndex && group.kind === 'processing-group'
  )
}

export function groupProcessingItems(items: ProcessingItem[]): RenderGroup[] {
  return groupConsecutiveTools(items)
}

export function isAgentExecutionTurnSettled(
  messages: readonly ChatItem[] | undefined,
  itemId: string
): boolean {
  if (!messages?.length) return false
  const index = messages.findLastIndex(
    (item) => item.role === 'agent_execution' && item.id === itemId
  )
  if (index < 0) return false
  let start = index
  while (start > 0 && messages[start - 1]?.role !== 'user') start -= 1
  let end = index + 1
  while (end < messages.length && messages[end]?.role !== 'user') end += 1
  return turnRunTiming(messages.slice(start, end)).settled
}

export function processingGroupStatus(
  items: ProcessingItem[],
  isActive: boolean,
  options?: { settled?: boolean }
): ToolCallItem['status'] | null {
  if (isActive) return 'running'
  const settled = options?.settled === true
  for (const item of items) {
    if (
      item.role === 'agent_execution' &&
      item.status === 'running' &&
      (!settled || item.background)
    ) {
      return 'running'
    }
    if (!settled && item.role === 'tool' && item.status === 'running') return 'running'
  }
  return null
}

function formatProcessingDuration(durationMs: number): string {
  const totalSeconds =
    durationMs > 0 && durationMs < 1000 ? 1 : Math.max(0, Math.floor(durationMs / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60

  if (hours > 0) return chatCopy.valueHValueMinValueS(hours, minutes, seconds)
  if (minutes > 0) return chatCopy.valueMinValueS(minutes, seconds)
  return chatCopy.valueS(seconds)
}

function fallbackDurationMs(items: ProcessingItem[]): number | null {
  const durations = items
    .map((item) => item.durationMs)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) : null
}

function processingElapsedMs({
  items,
  isActive,
  nowMs,
  fallbackStartedAtMs,
  startedAtMs,
  completedAtMs,
  durationMs
}: {
  items: ProcessingItem[]
  isActive: boolean
  nowMs: number
  fallbackStartedAtMs: number
  startedAtMs?: number
  completedAtMs?: number
  durationMs?: number
}): number {
  if (!isActive && typeof durationMs === 'number' && Number.isFinite(durationMs)) {
    return Math.max(0, durationMs)
  }

  const start = startedAtMs ?? minTimestamp(items) ?? (isActive ? fallbackStartedAtMs : undefined)
  const end = isActive ? nowMs : (completedAtMs ?? maxTimestamp(items))

  if (start !== undefined && end !== undefined) {
    return Math.max(0, end - start)
  }

  return fallbackDurationMs(items) ?? 0
}

export function processingStatusText({
  items,
  isActive,
  failed = false,
  nowMs,
  fallbackStartedAtMs,
  startedAtMs,
  completedAtMs,
  durationMs
}: {
  items: ProcessingItem[]
  isActive: boolean
  failed?: boolean
  nowMs: number
  fallbackStartedAtMs: number
  startedAtMs?: number
  completedAtMs?: number
  durationMs?: number
}): string {
  const elapsed = formatProcessingDuration(
    processingElapsedMs({
      items,
      isActive,
      nowMs,
      fallbackStartedAtMs,
      startedAtMs,
      completedAtMs,
      durationMs
    })
  )

  if (isActive) return chatCopy.processingElapsedValue(elapsed)
  // A failed run reaches this point with a terminal error item instead of a completed one, so
  // "Completed" would misreport a transport loss as success.
  return failed ? chatCopy.failedInValue(elapsed) : chatCopy.completedInValue(elapsed)
}
