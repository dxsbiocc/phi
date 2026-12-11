import {
  HOST_AGENT_EXECUTION_PREFIX,
  isHostAgentExecutionId
} from '../../../../../shared/hostAgentExecution'
import {
  createAgentEventReducerState,
  reduceAgentEventBatch,
  replaceAgentEventMessages,
  updateAgentEventMessages,
  type AgentEventReducerState
} from '../../../lib/agentEventReducer'
import { chatItemsFromSessionMessages } from '../../../lib/chatItems'
import type { WorkspaceSubagentTab } from '../../../lib/workspaceResourceTabs'
import type { AgentEventSummary, AgentExecutionItem, ChatItem } from '../../../types'

export type SubagentTranscriptSnapshot = {
  hasTranscript: boolean
  events: Record<string, unknown>[]
  inFlightEvents: Record<string, unknown>[]
  activeRun: boolean
}

export type SubagentTranscriptState = {
  hasTranscript: boolean
  reducerState: AgentEventReducerState
  activeRun: boolean
  maxPersistedSeq: number
  seenEventIds: Set<string>
}

const PHI_STATE_KEY_PREFIX = 'phi:'

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function validEventSeq(event: Record<string, unknown>): number | null {
  return typeof event.seq === 'number' && Number.isSafeInteger(event.seq) && event.seq > 0
    ? event.seq
    : null
}

function validEventId(event: Record<string, unknown>): string | null {
  return typeof event.eventId === 'string' && event.eventId.length > 0 ? event.eventId : null
}

/** Resolve the parent Phi session ID from the subagent tab metadata or state key. */
export function resolveSubagentParentSessionId(
  tab: Pick<WorkspaceSubagentTab, 'parentSessionId' | 'parentStateKey'>
): string | null {
  const explicit = nonEmptyString(tab.parentSessionId)
  if (explicit) return explicit
  if (tab.parentStateKey.startsWith(PHI_STATE_KEY_PREFIX)) {
    return nonEmptyString(tab.parentStateKey.slice(PHI_STATE_KEY_PREFIX.length))
  }
  return null
}

function nonEmptyRawKey(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

/** Match backend `childRunKeyFor(run)` (`run.toolCallId ?? run.id`) across tool and host runs. */
export function resolveSubagentChildRunKey(
  item: Pick<AgentExecutionItem, 'id' | 'agentRunId'>
): string | null {
  if (isHostAgentExecutionId(item.id)) {
    return (
      nonEmptyRawKey(item.agentRunId) ??
      nonEmptyRawKey(item.id.slice(HOST_AGENT_EXECUTION_PREFIX.length))
    )
  }
  return nonEmptyRawKey(item.id) ?? nonEmptyRawKey(item.agentRunId)
}

export function createEmptySubagentTranscriptState(): SubagentTranscriptState {
  return {
    hasTranscript: false,
    reducerState: createAgentEventReducerState(),
    activeRun: false,
    maxPersistedSeq: 0,
    seenEventIds: new Set()
  }
}

export function initializeSubagentTranscriptState(
  snapshot: SubagentTranscriptSnapshot
): SubagentTranscriptState {
  if (!snapshot.hasTranscript) return createEmptySubagentTranscriptState()

  let maxPersistedSeq = 0
  const seenEventIds = new Set<string>()
  const phiEvents: Record<string, unknown>[] = []

  for (const event of snapshot.events) {
    if (!event || typeof event !== 'object') continue
    const seq = validEventSeq(event)
    if (seq !== null && seq > maxPersistedSeq) maxPersistedSeq = seq
    const eventId = validEventId(event)
    if (eventId !== null) seenEventIds.add(eventId)
    phiEvents.push('source' in event ? event : { source: 'phi', ...event })
  }

  const restoredItems = chatItemsFromSessionMessages(phiEvents)
  let reducerState = replaceAgentEventMessages(createAgentEventReducerState(), restoredItems)

  if (snapshot.inFlightEvents.length > 0) {
    reducerState = reduceAgentEventBatch(
      reducerState,
      snapshot.inFlightEvents as unknown as AgentEventSummary[]
    )
  }

  return {
    hasTranscript: true,
    reducerState,
    activeRun: snapshot.activeRun,
    maxPersistedSeq,
    seenEventIds
  }
}

function appendLiveUserMessage(
  reducerState: AgentEventReducerState,
  event: Record<string, unknown>
): AgentEventReducerState {
  const content = typeof event.content === 'string' ? event.content : ''
  if (!content) return reducerState

  const eventId = validEventId(event)
  const id = eventId ?? `user-${reducerState.nextId}`
  if (reducerState.messages.some((item) => item.id === id)) {
    return reducerState
  }

  const userItem: ChatItem = {
    id,
    role: 'user',
    content,
    ...(typeof event.runId === 'string' && event.runId ? { runId: event.runId } : {}),
    ...(typeof event.createdAt === 'string' ? { createdAt: event.createdAt } : {})
  }

  const nextState = updateAgentEventMessages(reducerState, (messages) => [...messages, userItem])
  return eventId ? nextState : { ...nextState, nextId: nextState.nextId + 1 }
}

const TERMINAL_RUN_EVENT_TYPES = new Set(['run_completed', 'run_failed', 'run_interrupted'])

function nextActiveRunState(current: boolean, eventType: unknown): boolean {
  if (eventType === 'run_started') return true
  if (typeof eventType === 'string' && TERMINAL_RUN_EVENT_TYPES.has(eventType)) return false
  return current
}

export function applySubagentTranscriptEvents(
  state: SubagentTranscriptState,
  events: readonly Record<string, unknown>[]
): SubagentTranscriptState {
  if (events.length === 0) return state

  let reducerState = state.reducerState
  let activeRun = state.activeRun
  let maxPersistedSeq = state.maxPersistedSeq
  let seenEventIds = state.seenEventIds
  let seenCloned = false
  let hasTranscript = state.hasTranscript
  let appliedAny = false
  let pendingBatch: AgentEventSummary[] = []

  const flushBatch = (): void => {
    if (pendingBatch.length === 0) return
    reducerState = reduceAgentEventBatch(reducerState, pendingBatch)
    pendingBatch = []
  }

  for (const event of events) {
    if (!event || typeof event !== 'object') continue

    const seq = validEventSeq(event)
    if (seq !== null && seq <= maxPersistedSeq) continue

    const eventId = validEventId(event)
    if (eventId !== null && seenEventIds.has(eventId)) continue

    if (seq !== null && seq > maxPersistedSeq) {
      maxPersistedSeq = seq
    }
    if (eventId !== null) {
      if (!seenCloned) {
        seenEventIds = new Set(seenEventIds)
        seenCloned = true
      }
      seenEventIds.add(eventId)
    }

    appliedAny = true
    hasTranscript = true

    activeRun = nextActiveRunState(activeRun, event.type)

    if (event.type === 'user_message') {
      flushBatch()
      reducerState = appendLiveUserMessage(reducerState, event)
      continue
    }

    pendingBatch.push(event as unknown as AgentEventSummary)
  }

  flushBatch()

  if (!appliedAny) return state

  return {
    hasTranscript,
    reducerState,
    activeRun,
    maxPersistedSeq,
    seenEventIds
  }
}
