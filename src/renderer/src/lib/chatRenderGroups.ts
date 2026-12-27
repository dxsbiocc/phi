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
function turnItemsIndicateRunFailure(items: readonly ChatItem[]): boolean {
  const lastTerminalIndex = items.findLastIndex(isTerminalRunLifecycleItem)
  if (lastTerminalIndex >= 0 && isTerminalRunFailureItem(items[lastTerminalIndex])) {
    return true
  }
  const start = lastTerminalIndex >= 0 ? lastTerminalIndex + 1 : 0
  for (let i = start; i < items.length; i += 1) {
    const item = items[i]
    if ((item.role === 'error' && !isApprovalNotice(item)) || isInterruptedNotice(item)) {
      return true
    }
  }
  return false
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

function isFailedWrapperNoticeWithId(item: ChatItem): item is ChatMessage & {
  role: 'warning'
  backgroundJobNotice: NonNullable<ChatMessage['backgroundJobNotice']> & { wrapperId: string }
} {
  return (
    isBackgroundNotice(item) &&
    item.backgroundJobNotice?.state === 'failed' &&
    Boolean(item.backgroundJobNotice.wrapperId)
  )
}

function hasConsecutiveMergeableWrapperNotices(items: readonly ChatItem[]): boolean {
  for (let i = 1; i < items.length; i += 1) {
    const prev = items[i - 1]
    const curr = items[i]
    if (
      isFailedWrapperNoticeWithId(prev) &&
      isFailedWrapperNoticeWithId(curr) &&
      prev.backgroundJobNotice.wrapperId === curr.backgroundJobNotice.wrapperId
    ) {
      return true
    }
  }
  return false
}

function mergeWrapperNoticeItems<T extends ChatItem>(prev: T, item: T): T {
  const prevNotice = (prev as ChatMessage).backgroundJobNotice!
  const nextNotice = (item as ChatMessage).backgroundJobNotice!
  const prevAttempts = prevNotice.attemptCount ?? 1
  const nextAttempts = nextNotice.attemptCount ?? 1
  const mergedNotice = Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(nextNotice),
      attemptCount: {
        value: prevAttempts + nextAttempts,
        enumerable: true,
        configurable: true,
        writable: true
      }
    }
  )
  return Object.defineProperties(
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
}

/**
 * Collapses consecutive failed wrapper notices for the same `wrapperId` into a single
 * notice carrying the latest attempt metadata and the cumulative `attemptCount`.
 */
export function collapseRepeatedWrapperNotices<T extends ChatItem>(items: readonly T[]): T[] {
  if (items.length < 2 || !hasConsecutiveMergeableWrapperNotices(items)) {
    return [...items]
  }
  const result: T[] = []
  for (const item of items) {
    const prev = result[result.length - 1]
    if (
      prev &&
      isFailedWrapperNoticeWithId(prev) &&
      isFailedWrapperNoticeWithId(item) &&
      prev.backgroundJobNotice.wrapperId === item.backgroundJobNotice.wrapperId
    ) {
      result[result.length - 1] = mergeWrapperNoticeItems(prev, item)
      continue
    }
    result.push(item)
  }
  return result
}

function collapseOwnedNoticeArray<T extends ChatItem>(items: T[]): T[] {
  if (items.length < 2 || !hasConsecutiveMergeableWrapperNotices(items)) {
    return items
  }
  return collapseRepeatedWrapperNotices(items)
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

interface TurnRunTimingSummary {
  startedAtMs?: number
  completedAtMs?: number
  durationMs?: number
  settled: boolean
}

function computeLifecycleSpan(lifecycleItems: readonly RunLifecycleItem[]): {
  startedAtMs?: number
  earliestStart?: number
  terminalAtMs?: number
  startedCount: number
  terminalCount: number
  singleTerminalDuration?: number
} {
  let minExecutingStart: number | undefined
  let minQueuedStart: number | undefined
  let minEarliestStart: number | undefined
  let maxTerminalAt: number | undefined
  let startedCount = 0
  let terminalCount = 0
  let singleTerminalDuration: number | undefined

  for (const item of lifecycleItems) {
    const createdAt = timestampMs(item.createdAt)
    if (item.event === 'started') {
      if (item.queued !== true) {
        startedCount += 1
        if (createdAt !== null) {
          minExecutingStart =
            minExecutingStart === undefined ? createdAt : Math.min(minExecutingStart, createdAt)
          minEarliestStart =
            minEarliestStart === undefined ? createdAt : Math.min(minEarliestStart, createdAt)
        }
      } else if (createdAt !== null) {
        minQueuedStart =
          minQueuedStart === undefined ? createdAt : Math.min(minQueuedStart, createdAt)
      }
      continue
    }
    terminalCount += 1
    singleTerminalDuration = item.durationMs
    if (createdAt !== null) {
      maxTerminalAt = maxTerminalAt === undefined ? createdAt : Math.max(maxTerminalAt, createdAt)
      if (typeof item.durationMs === 'number' && Number.isFinite(item.durationMs)) {
        const derivedStart = Math.max(0, createdAt - Math.max(0, item.durationMs))
        minEarliestStart =
          minEarliestStart === undefined ? derivedStart : Math.min(minEarliestStart, derivedStart)
      }
    }
  }

  return {
    startedAtMs: minExecutingStart ?? minQueuedStart,
    earliestStart: minEarliestStart,
    terminalAtMs: maxTerminalAt,
    startedCount,
    terminalCount,
    singleTerminalDuration
  }
}

function turnRunTiming(items: readonly ChatItem[]): TurnRunTimingSummary {
  const lifecycleItems = items.filter(isRunLifecycleItem)
  if (lifecycleItems.length === 0) {
    return { settled: false }
  }
  const span = computeLifecycleSpan(lifecycleItems)
  const lastLifecycle = lifecycleItems[lifecycleItems.length - 1]
  const hasUnclosedRun = lastLifecycle?.event === 'started'
  if (hasUnclosedRun) {
    return {
      startedAtMs: span.earliestStart ?? span.startedAtMs,
      completedAtMs: undefined,
      durationMs: undefined,
      settled: false
    }
  }

  const settled = span.terminalCount > 0
  if (!settled) {
    return {
      startedAtMs: span.startedAtMs,
      completedAtMs: span.terminalAtMs,
      durationMs: undefined,
      settled: false
    }
  }

  // A single-run turn can trust its stored terminal durationMs directly (including when
  // history pagination omitted the matching run_started event). Multi-run turns span multiple
  // runs and must report the full wall-clock span rather than only the final continuation's duration.
  if (span.startedCount <= 1 && span.terminalCount === 1) {
    const durationMs =
      typeof span.singleTerminalDuration === 'number' &&
      Number.isFinite(span.singleTerminalDuration)
        ? Math.max(0, span.singleTerminalDuration)
        : undefined
    return {
      startedAtMs: span.startedAtMs,
      completedAtMs: span.terminalAtMs,
      durationMs,
      settled: true
    }
  }

  const durationMs =
    span.earliestStart !== undefined && span.terminalAtMs !== undefined
      ? Math.max(0, span.terminalAtMs - span.earliestStart)
      : undefined
  return {
    startedAtMs: span.earliestStart ?? span.startedAtMs,
    completedAtMs: span.terminalAtMs,
    durationMs,
    settled: true
  }
}

function itemCompletedAtMs(item: ChatItem): number | null {
  if (isRunLifecycleItem(item)) return timestampMs(item.createdAt)

  return (
    timestampMs('completedAt' in item ? item.completedAt : undefined) ?? timestampMs(item.createdAt)
  )
}

function minTimestamp(items: readonly ChatItem[]): number | undefined {
  let minVal: number | undefined
  for (const item of items) {
    const value = itemStartedAtMs(item)
    if (typeof value === 'number') {
      minVal = minVal === undefined ? value : Math.min(minVal, value)
    }
  }
  return minVal
}

function maxTimestamp(items: readonly ChatItem[]): number | undefined {
  let maxVal: number | undefined
  for (const item of items) {
    const value = itemCompletedAtMs(item)
    if (typeof value === 'number') {
      maxVal = maxVal === undefined ? value : Math.max(maxVal, value)
    }
  }
  return maxVal
}

function processingGroupKey(
  turnItems: readonly ChatItem[],
  processingItems: readonly ProcessingItem[]
): string {
  const lifecycle = turnItems.find(isRunLifecycleItem)
  return `processing-${lifecycle?.runId ?? lifecycle?.id ?? processingItems[0]?.id ?? turnItems[0].id}`
}

function buildNoArtifactTurnGroups(
  turnItems: readonly ChatItem[],
  timing: TurnRunTimingSummary,
  runFailed: boolean,
  turnTailFiles: readonly (PresentedFilesItem | WorkspaceChangeSummaryItem)[],
  hasPriorGroups: boolean
): RenderGroup[] {
  const out: RenderGroup[] = []
  let suppressManualInterrupted = false
  if (timing.startedAtMs !== undefined) {
    const hasVisible = hasPriorGroups || turnItems.some(isVisibleChatItem)
    if (hasVisible) {
      suppressManualInterrupted = runFailed
      out.push({
        kind: 'processing-group',
        key: processingGroupKey(turnItems, []),
        items: [],
        ...(runFailed ? { failed: true } : {}),
        ...(timing.settled ? { settled: true } : {}),
        startedAtMs: timing.startedAtMs,
        completedAtMs: timing.completedAtMs ?? maxTimestamp(turnItems),
        durationMs: timing.durationMs
      })
    }
  }
  const filteredVisible: VisibleChatItem[] = []
  for (const item of turnItems) {
    if (
      isVisibleChatItem(item) &&
      !isTurnTailFileItem(item) &&
      !(suppressManualInterrupted && isManualInterruptedNotice(item))
    ) {
      filteredVisible.push(item)
    }
  }
  for (const item of collapseOwnedNoticeArray(filteredVisible)) {
    out.push({ kind: 'single', key: item.id, item })
  }
  for (const item of turnTailFiles) {
    out.push({ kind: 'single', key: item.id, item })
  }
  return out
}

function partitionArtifactTurnItems(
  turnItems: readonly ChatItem[],
  lastProcessingIndex: number,
  keepStreamingTextInProcessing: boolean
): {
  earlyPersistentItems: VisibleChatItem[]
  processingItems: ProcessingItem[]
  trailingItems: VisibleChatItem[]
} {
  const earlyPersistentItems: VisibleChatItem[] = []
  const processingItems: ProcessingItem[] = []
  const trailingItems: VisibleChatItem[] = []

  if (keepStreamingTextInProcessing) {
    for (const item of turnItems) {
      if (isProcessingItem(item)) {
        processingItems.push(item)
      } else if (isVisibleChatItem(item) && !isTurnTailFileItem(item)) {
        trailingItems.push(item)
      }
    }
    return { earlyPersistentItems, processingItems, trailingItems }
  }

  for (let i = 0; i <= lastProcessingIndex; i += 1) {
    const item = turnItems[i]
    if (isProcessingItem(item)) {
      processingItems.push(item)
    } else if (isVisibleChatItem(item) && !isTurnTailFileItem(item)) {
      earlyPersistentItems.push(item)
    }
  }
  for (let i = lastProcessingIndex + 1; i < turnItems.length; i += 1) {
    const item = turnItems[i]
    if (isVisibleChatItem(item) && !isTurnTailFileItem(item)) {
      trailingItems.push(item)
    }
  }
  return { earlyPersistentItems, processingItems, trailingItems }
}

function buildTurnRenderGroups(
  turnItems: readonly ChatItem[],
  activeTurn: boolean,
  hasPriorGroups: boolean
): RenderGroup[] {
  const tailFileCandidates = turnItems.filter(isTurnTailFileItem)
  const turnTailFiles =
    tailFileCandidates.length > 0 ? mergeTurnFileItems(tailFileCandidates) : tailFileCandidates
  const timing = turnRunTiming(turnItems)
  const runFailed = turnItemsIndicateRunFailure(turnItems)
  const lastProcessingIndex = turnItems.findLastIndex(isProcessingArtifact)

  if (lastProcessingIndex < 0) {
    return buildNoArtifactTurnGroups(turnItems, timing, runFailed, turnTailFiles, hasPriorGroups)
  }

  const keepStreaming = activeTurn && timing.completedAtMs === undefined
  const { earlyPersistentItems, processingItems, trailingItems } = partitionArtifactTurnItems(
    turnItems,
    lastProcessingIndex,
    keepStreaming
  )
  const foldedNotices = keepStreaming ? [] : trailingItems.filter(isBackgroundNotice)
  const foldedNoticeSet = foldedNotices.length > 0 ? new Set<ChatItem>(foldedNotices) : undefined
  const suppressManualInterrupted =
    !keepStreaming &&
    runFailed &&
    (processingItems.length > 0 || foldedNotices.length > 0 || timing.startedAtMs !== undefined)

  const out: RenderGroup[] = []
  const foldedItems = collapseOwnedNoticeArray([...processingItems, ...foldedNotices])
  if (foldedItems.length > 0 || timing.startedAtMs !== undefined) {
    out.push({
      kind: 'processing-group',
      key: processingGroupKey(turnItems, processingItems),
      items: foldedItems,
      ...(runFailed ? { failed: true } : {}),
      ...(timing.settled ? { settled: true } : {}),
      startedAtMs: timing.startedAtMs ?? minTimestamp(processingItems),
      completedAtMs: timing.completedAtMs ?? maxTimestamp(turnItems),
      durationMs: timing.durationMs
    })
  }

  const singlesBuffer: VisibleChatItem[] = []
  for (const item of earlyPersistentItems) {
    if (!(suppressManualInterrupted && isManualInterruptedNotice(item))) singlesBuffer.push(item)
  }
  for (const item of trailingItems) {
    if (
      !foldedNoticeSet?.has(item) &&
      !(suppressManualInterrupted && isManualInterruptedNotice(item))
    ) {
      singlesBuffer.push(item)
    }
  }
  for (const item of turnTailFiles) {
    singlesBuffer.push(item)
  }
  for (const item of collapseOwnedNoticeArray(singlesBuffer)) {
    out.push({ kind: 'single', key: item.id, item })
  }
  return out
}

interface CachedTurnGroupsEntry {
  readonly items: readonly ChatItem[]
  readonly hasPriorGroups: boolean
  readonly groups: readonly RenderGroup[]
}

const completedTurnGroupsCache = new WeakMap<ChatItem, CachedTurnGroupsEntry>()
const userSingleGroupCache = new WeakMap<ChatItem, RenderGroup>()

function sameChatItemRefs(a: readonly ChatItem[], b: readonly ChatItem[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function getOrCreateUserSingleGroup(userMessage: ChatMessage): RenderGroup {
  let group = userSingleGroupCache.get(userMessage)
  if (!group) {
    group = { kind: 'single', key: userMessage.id, item: userMessage }
    userSingleGroupCache.set(userMessage, group)
  }
  return group
}

function flushTurnWithMemo(
  turnItems: ChatItem[],
  anchorUser: ChatItem | undefined,
  activeTurn: boolean,
  groups: RenderGroup[]
): void {
  if (turnItems.length === 0) return
  const hasPriorGroups = groups.length > 0
  if (activeTurn) {
    const built = buildTurnRenderGroups(turnItems, true, hasPriorGroups)
    for (const group of built) groups.push(group)
    turnItems.length = 0
    return
  }

  const cacheAnchor = anchorUser ?? turnItems[0]
  const cached = completedTurnGroupsCache.get(cacheAnchor)
  if (
    cached &&
    cached.hasPriorGroups === hasPriorGroups &&
    sameChatItemRefs(cached.items, turnItems)
  ) {
    for (const group of cached.groups) groups.push(group)
    turnItems.length = 0
    return
  }

  const snapshot = turnItems.slice()
  const built = buildTurnRenderGroups(snapshot, false, hasPriorGroups)
  completedTurnGroupsCache.set(cacheAnchor, {
    items: snapshot,
    hasPriorGroups,
    groups: built
  })
  for (const group of built) groups.push(group)
  turnItems.length = 0
}

export function groupMessages(
  messages: ChatItem[],
  options: { activeRun?: boolean } = {}
): RenderGroup[] {
  const groups: RenderGroup[] = []
  const turnItems: ChatItem[] = []
  let currentUserAnchor: ChatItem | undefined

  for (const message of messages) {
    if (message.role === 'agent_execution' && message.hiddenFromTranscript) {
      continue
    }
    if (message.role === 'user') {
      flushTurnWithMemo(turnItems, currentUserAnchor, false, groups)
      currentUserAnchor = message
      groups.push(getOrCreateUserSingleGroup(message))
      continue
    }
    turnItems.push(message)
  }

  flushTurnWithMemo(turnItems, currentUserAnchor, Boolean(options.activeRun), groups)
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

const agentTurnSettledIndexCache = new WeakMap<readonly ChatItem[], ReadonlyMap<string, boolean>>()

function buildAgentTurnSettledIndex(messages: readonly ChatItem[]): ReadonlyMap<string, boolean> {
  const settledById = new Map<string, boolean>()
  let turnAgentIds: string[] | undefined
  let lastRunEvent: RunLifecycleItem['event'] | undefined

  const commitTurn = (): void => {
    if (turnAgentIds && turnAgentIds.length > 0) {
      const settled = lastRunEvent !== undefined && lastRunEvent !== 'started'
      for (const id of turnAgentIds) {
        settledById.set(id, settled)
      }
    }
    turnAgentIds = undefined
    lastRunEvent = undefined
  }

  for (const item of messages) {
    if (item.role === 'user') {
      commitTurn()
      continue
    }
    if (item.role === 'run') {
      lastRunEvent = item.event
    } else if (item.role === 'agent_execution') {
      if (!turnAgentIds) turnAgentIds = []
      turnAgentIds.push(item.id)
    }
  }
  commitTurn()
  return settledById
}

export function isAgentExecutionTurnSettled(
  messages: readonly ChatItem[] | undefined,
  itemId: string
): boolean {
  if (!messages?.length) return false
  let index = agentTurnSettledIndexCache.get(messages)
  if (!index) {
    index = buildAgentTurnSettledIndex(messages)
    agentTurnSettledIndexCache.set(messages, index)
  }
  return index.get(itemId) ?? false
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
  let sum = 0
  let hasAny = false
  for (const item of items) {
    if (typeof item.durationMs === 'number' && Number.isFinite(item.durationMs)) {
      sum += item.durationMs
      hasAny = true
    }
  }
  return hasAny ? sum : null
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
