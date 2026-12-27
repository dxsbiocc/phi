import type { ChatItem } from '../../../types'
import { runningAgentRuns } from '../../../lib/agentRunsOverview'
import { forkUserMessageIdByAssistant } from '../../../lib/chatFork'
import {
  failedUserMessageStates,
  filterTranscriptMessages,
  messageScrollMarker,
  reuseEqualMap,
  reuseEqualScrollMarker
} from '../../../lib/chatListMemo'
import {
  activeProcessingGroupIndex,
  groupMessages,
  type RenderGroup
} from '../../../lib/chatRenderGroups'
import { latestTodoSnapshot, resolveTodoRunState } from '../../../lib/todoPanel'
import type { ChatVirtualItem } from '../../../lib/chatVirtualization'
import { promptHistoryFromMessages } from '../../../lib/promptHistory'
import { planReviewShownInTranscript } from '../../plan/lib/planReview'
import {
  firstTranscriptContentChange,
  sharesTranscriptTailRevision,
  transcriptPromptHistoryKey
} from './agentEventContentRevision'
import {
  chatTranscriptFrom,
  chatTranscriptItems,
  materializeChatTranscript,
  type ChatTranscriptSource
} from './chatTranscriptSource'

type ProjectionOptions = {
  activeRun: boolean
  awaitingUser?: boolean
  openPlanReviewId: string | null
  lostAgentRuns: ReadonlySet<string>
}

const EMPTY_RUNNING_AGENTS: ReturnType<typeof runningAgentRuns> = []
const promptHistoryByStructure = new WeakMap<object, string[]>()

export function memoizedPromptHistory(messages: ChatTranscriptSource): string[] {
  const structure = transcriptPromptHistoryKey(messages)
  const cached = promptHistoryByStructure.get(structure)
  if (cached) return cached
  const history = promptHistoryFromMessages(messages)
  promptHistoryByStructure.set(structure, history)
  return history
}

function transcriptMessages(messages: ChatItem[], openPlanReviewId: string | null): ChatItem[] {
  return filterTranscriptMessages(messages, (item) =>
    planReviewShownInTranscript(item, openPlanReviewId)
  )
}

function visibleRunningAgents(
  messages: ChatTranscriptSource,
  lost: ReadonlySet<string>
): ReturnType<typeof runningAgentRuns> {
  const entries = runningAgentRuns(chatTranscriptItems(messages), lost)
  return entries.length === 0 ? EMPTY_RUNNING_AGENTS : entries
}

export interface ChatTranscriptProjection {
  messages: ChatTranscriptSource
  options: ProjectionOptions
  tailStart: number
  historicalVisibleCount: number
  historicalGroups: RenderGroup[]
  tailGroups: RenderGroup[]
  virtualItems: ChatVirtualItem[]
  activeProcessingIndex: number
  marker: ReturnType<typeof messageScrollMarker>
  userMessageStates: ReturnType<typeof failedUserMessageStates>
  assistantForkAnchors: ReturnType<typeof forkUserMessageIdByAssistant>
  runningAgents: ReturnType<typeof runningAgentRuns>
  todoSnapshot: ReturnType<typeof latestTodoSnapshot>
  todoRunState: ReturnType<typeof resolveTodoRunState>
}

function sameGroupKeys(previous: readonly RenderGroup[], next: readonly RenderGroup[]): boolean {
  return (
    previous.length === next.length &&
    previous.every((group, index) => group.key === next[index].key)
  )
}

function activeGroupIndex(
  historicalLength: number,
  tailGroups: RenderGroup[],
  activeRun: boolean
): number {
  const index = activeProcessingGroupIndex(tailGroups, activeRun)
  return index < 0 ? index : historicalLength + index
}

function updateVirtualItemsForTail(
  previous: ChatTranscriptProjection,
  tailGroups: readonly RenderGroup[]
): ChatVirtualItem[] {
  if (sameGroupKeys(previous.tailGroups, tailGroups)) {
    return previous.virtualItems
  }
  return [
    ...previous.virtualItems.slice(0, previous.historicalGroups.length),
    ...tailGroups.map((group) => ({ id: group.key }))
  ]
}

/**
 * O(|tail|) projection fast path when `messages` and `openPlanReviewId` are identical
 * to `previous` and only transient run-lifecycle flags (`activeRun`, `awaitingUser`,
 * or `lostAgentRuns`) changed. Preserves all historical group references, fork anchors,
 * user message states, and todo snapshots without re-materializing or scanning history.
 */
function projectSameTranscriptOptionChange(
  previous: ChatTranscriptProjection,
  messages: ChatTranscriptSource,
  options: ProjectionOptions
): ChatTranscriptProjection {
  const activeRunChanged = previous.options.activeRun !== options.activeRun
  const awaitingUserChanged =
    Boolean(previous.options.awaitingUser) !== Boolean(options.awaitingUser)
  const lostAgentsChanged = previous.options.lostAgentRuns !== options.lostAgentRuns

  if (!activeRunChanged && !awaitingUserChanged && !lostAgentsChanged) {
    return previous
  }

  let tailGroups = previous.tailGroups
  let virtualItems = previous.virtualItems
  if (activeRunChanged) {
    const tail = transcriptMessages(
      chatTranscriptFrom(messages, previous.tailStart),
      options.openPlanReviewId
    )
    tailGroups = groupMessages(tail, options)
    virtualItems = updateVirtualItemsForTail(previous, tailGroups)
  }

  const todoRunState =
    activeRunChanged || awaitingUserChanged
      ? resolveTodoRunState(
          previous.todoSnapshot !== undefined
            ? materializeChatTranscript(messages)
            : chatTranscriptFrom(messages, previous.tailStart),
          options.activeRun,
          { awaitingUser: options.awaitingUser }
        )
      : previous.todoRunState

  return {
    ...previous,
    options,
    tailGroups,
    virtualItems,
    activeProcessingIndex: activeRunChanged
      ? activeGroupIndex(previous.historicalGroups.length, tailGroups, options.activeRun)
      : previous.activeProcessingIndex,
    todoRunState,
    runningAgents: lostAgentsChanged
      ? visibleRunningAgents(messages, options.lostAgentRuns)
      : previous.runningAgents
  }
}

function projectFullTranscript(
  previous: ChatTranscriptProjection | null,
  source: ChatTranscriptSource,
  options: ProjectionOptions
): ChatTranscriptProjection {
  const messages = materializeChatTranscript(source)
  const transcript = transcriptMessages(messages, options.openPlanReviewId)
  const groups = groupMessages(transcript, options)
  // groupMessages isolates turns at each user message. Keep the last user in
  // the active tail, including when it has only a run-start marker so far.
  const tailStart = Math.max(
    0,
    messages.findLastIndex((item) => item.role === 'user')
  )
  const tailGroupStart = Math.max(
    0,
    groups.findLastIndex((group) => group.kind === 'single' && group.item.role === 'user')
  )
  const historicalGroups = groups.slice(0, tailGroupStart)
  const tailGroups = groups.slice(tailGroupStart)
  const keysUnchanged =
    previous?.virtualItems.length === groups.length &&
    groups.every((group, index) => group.key === previous.virtualItems[index].id)
  const marker = messageScrollMarker(transcript)
  return {
    messages: source,
    options,
    tailStart,
    historicalVisibleCount: Math.max(
      0,
      transcript.findLastIndex((item) => item.role === 'user')
    ),
    historicalGroups,
    tailGroups,
    virtualItems: keysUnchanged
      ? previous.virtualItems
      : groups.map((group) => ({ id: group.key })),
    activeProcessingIndex: activeGroupIndex(historicalGroups.length, tailGroups, options.activeRun),
    marker: previous ? reuseEqualScrollMarker(previous.marker, marker) : marker,
    userMessageStates: reuseEqualMap(
      previous?.userMessageStates ?? null,
      failedUserMessageStates(messages)
    ),
    assistantForkAnchors: reuseEqualMap(
      previous?.assistantForkAnchors ?? null,
      forkUserMessageIdByAssistant(transcript)
    ),
    runningAgents: visibleRunningAgents(messages, options.lostAgentRuns),
    todoSnapshot: latestTodoSnapshot(messages),
    todoRunState: resolveTodoRunState(messages, options.activeRun, {
      awaitingUser: options.awaitingUser
    })
  }
}

function tailScrollMarker(
  previous: ChatTranscriptProjection,
  tail: ChatItem[]
): ChatTranscriptProjection['marker'] {
  const last = tail.at(-1)
  return reuseEqualScrollMarker(previous.marker, {
    firstId: previous.historicalVisibleCount > 0 ? previous.marker.firstId : (tail[0]?.id ?? null),
    lastId: last?.id ?? null,
    lastRole: last?.role ?? null,
    length: previous.historicalVisibleCount + tail.length
  })
}

/**
 * Certified content deltas and ordinary tool/ thinking appends can only alter
 * the active turn. Derive only that turn when its prefix is known unchanged:
 * history, fork anchors, failures, todo, and agent membership are unchanged.
 * Everything else (including history replacements and old-card updates) goes
 * through the original full grouping semantics, never a guessed tail cutoff.
 */
export function projectChatTranscript(
  previous: ChatTranscriptProjection | null,
  messages: ChatTranscriptSource,
  options: ProjectionOptions
): ChatTranscriptProjection {
  if (!previous || previous.options.openPlanReviewId !== options.openPlanReviewId) {
    return projectFullTranscript(previous, messages, options)
  }

  if (previous.messages === messages) {
    return projectSameTranscriptOptionChange(previous, messages, options)
  }

  if (
    previous.options.activeRun !== options.activeRun ||
    Boolean(previous.options.awaitingUser) !== Boolean(options.awaitingUser)
  ) {
    return projectFullTranscript(previous, messages, options)
  }

  const firstChanged = firstTranscriptContentChange(previous.messages, messages)
  const contentOnly = firstChanged !== undefined && firstChanged >= previous.tailStart
  if (
    !contentOnly &&
    !sharesTranscriptTailRevision(previous.messages, messages, previous.tailStart)
  ) {
    return projectFullTranscript(previous, messages, options)
  }

  const tail = transcriptMessages(
    chatTranscriptFrom(messages, previous.tailStart),
    options.openPlanReviewId
  )
  const tailGroups = groupMessages(tail, options)
  const marker = contentOnly ? previous.marker : tailScrollMarker(previous, tail)
  const virtualItems = updateVirtualItemsForTail(previous, tailGroups)
  return {
    ...previous,
    messages,
    options,
    tailGroups,
    virtualItems,
    marker,
    activeProcessingIndex: activeGroupIndex(
      previous.historicalGroups.length,
      tailGroups,
      options.activeRun
    ),
    runningAgents:
      options.lostAgentRuns === previous.options.lostAgentRuns
        ? previous.runningAgents
        : visibleRunningAgents(messages, options.lostAgentRuns)
  }
}

export function projectedRenderGroupAt(
  projection: ChatTranscriptProjection,
  index: number
): RenderGroup {
  return index < projection.historicalGroups.length
    ? projection.historicalGroups[index]
    : projection.tailGroups[index - projection.historicalGroups.length]
}
