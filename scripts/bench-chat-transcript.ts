/**
 * Compare the original ChatMessageList/ChatView full derivation with the
 * actual reducer-certified content-only path (stable heights).
 * Run: node --import ./scripts/test-loader.mjs scripts/bench-chat-transcript.ts
 */
import { performance } from 'node:perf_hooks'
import {
  agentEventTranscript,
  createAgentEventReducerState,
  reduceAgentEventBatch,
  type AgentEventReducerState
} from '../src/renderer/src/lib/agentEventReducer'
import {
  memoizedPromptHistory,
  projectChatTranscript
} from '../src/renderer/src/features/chat/lib/chatTranscriptProjection'
import { recordTranscriptContentRevision } from '../src/renderer/src/features/chat/lib/agentEventContentRevision'
import { SegmentedChatTranscript } from '../src/renderer/src/features/chat/lib/chatTranscriptSource'
import { groupMessages, activeProcessingGroupIndex } from '../src/renderer/src/lib/chatRenderGroups'
import {
  filterTranscriptMessages,
  messageScrollMarker,
  failedUserMessageStates
} from '../src/renderer/src/lib/chatListMemo'
import { runningAgentRuns } from '../src/renderer/src/lib/agentRunsOverview'
import { latestTodoSnapshot } from '../src/renderer/src/lib/todoPanel'
import { forkUserMessageIdByAssistant } from '../src/renderer/src/lib/chatFork'
import { promptHistoryFromMessages } from '../src/renderer/src/lib/promptHistory'
import { createChatVirtualWindowIndex } from '../src/renderer/src/lib/chatVirtualization'
import type { AgentEventSummary, ChatItem } from '../src/renderer/src/types'
import { selectSessionShellState, useSessionStore } from '../src/renderer/src/stores/sessionStore'

const createdAt = '2026-12-01T10:00:00.000Z'
const options = { activeRun: true, lostAgentRuns: new Set<string>(), openPlanReviewId: null }
const event: AgentEventSummary = {
  type: 'message_update',
  message: { role: 'assistant' },
  assistantMessageEvent: { type: 'text_delta', delta: 'token', contentIndex: 0 },
  createdAt
}

function stateWithHistory(count: number): AgentEventReducerState {
  const messages: ChatItem[] = []
  for (let i = 0; i < Math.floor(count / 6); i += 1) {
    messages.push(
      { id: `u-${i}`, role: 'user', content: 'request' },
      { id: `start-${i}`, role: 'run', event: 'started', runId: `run-${i}`, createdAt },
      { id: `think-${i}`, role: 'thinking', content: 'thinking', durationMs: 1000, createdAt },
      {
        id: `tool-${i}`,
        role: 'tool',
        toolName: 'read',
        argsPreview: '',
        argsJson: '{}',
        output: 'data',
        status: 'done'
      },
      { id: `answer-${i}`, role: 'assistant', content: 'answer' },
      { id: `end-${i}`, role: 'run', event: 'completed', runId: `run-${i}`, createdAt }
    )
  }
  messages.push({ id: 'u-active', role: 'user', content: 'continue' })
  return reduceAgentEventBatch(createAgentEventReducerState(messages), [
    { type: 'run_started', runId: 'active', createdAt },
    {
      ...event,
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'thinking' }
    },
    event
  ])
}

// Original invalidation triggered each memo and rebuilt the full row geometry,
// even though only assistant text changed. Omits map-equality/row-key
// deduplication costs to give the old path a conservative baseline.
function deriveFull(messages: ChatItem[]): void {
  const transcript = filterTranscriptMessages(messages, () => true)
  const groups = groupMessages(transcript, options)
  messageScrollMarker(transcript)
  activeProcessingGroupIndex(groups, true)
  failedUserMessageStates(messages)
  forkUserMessageIdByAssistant(transcript)
  runningAgentRuns(messages, options.lostAgentRuns)
  latestTodoSnapshot(messages)
  promptHistoryFromMessages(messages)
  createChatVirtualWindowIndex(
    groups.map((group) => ({ id: group.key, group })),
    {}
  )
}

/** Reference for the previous incremental storage path, for this fixture's
 * existing single text block and fixed text-only batch: clone the history once
 * before appending, preserving exactly the same item/structure identities. */
function reduceFlatTextBatch(state: AgentEventReducerState, count: number): AgentEventReducerState {
  const messages = [...state.messages]
  const targetId = state.textBlockIds.get(0)
  let firstChanged = messages.length
  for (let i = 0; i < count; i += 1) {
    let index = messages.length - 1
    while (index >= 0 && messages[index].id !== targetId) index -= 1
    const current = messages[index]
    if (current?.role !== 'assistant') throw new Error('Fixture lost its active text block')
    messages[index] = { ...current, content: `${current.content}token` }
    firstChanged = Math.min(firstChanged, index)
  }
  recordTranscriptContentRevision(state.messages, messages, firstChanged)
  return { ...state, messages }
}

function median(values: number[]): number {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
}

function measure(fn: () => void, rounds = 40): number {
  for (let i = 0; i < 5; i += 1) fn()
  const samples: number[] = []
  for (let i = 0; i < rounds; i += 1) {
    const start = performance.now()
    fn()
    samples.push(performance.now() - start)
  }
  return median(samples)
}

for (const count of [10_000, 100_000]) {
  const batch = Array.from({ length: 15 }, () => event)
  const initial = stateWithHistory(count)
  let baseline = initial
  let flat = initial
  let incremental = initial
  let projection = projectChatTranscript(null, initial.messages, options)
  let flatProjection = projection
  memoizedPromptHistory(initial.messages)
  const shell = { ...useSessionStore.getState(), activeSessionName: null }
  selectSessionShellState({ ...shell, agentEventState: initial })
  let geometry = createChatVirtualWindowIndex(projection.virtualItems, {})
  // Separate actual reducer cost from renderer derivation (measured on a
  // certified transition with identical message count and active row keys).
  const next = reduceAgentEventBatch(initial, batch)
  const baseProjection = projection
  const baselineProjectionMs = measure(() => {
    deriveFull(next.messages)
  })
  const incrementalProjectionMs = measure(() => {
    const source = agentEventTranscript(next)
    const candidate = projectChatTranscript(baseProjection, source, options)
    memoizedPromptHistory(source)
    if (candidate.virtualItems !== baseProjection.virtualItems) throw new Error('row keys changed')
  })
  const baselineCombinedMs = measure(() => {
    baseline = reduceFlatTextBatch(baseline, batch.length)
    deriveFull(baseline.messages)
    selectSessionShellState({ ...shell, agentEventState: baseline })
  })
  const flatCombinedMs = measure(() => {
    flat = reduceFlatTextBatch(flat, batch.length)
    flatProjection = projectChatTranscript(flatProjection, flat.messages, options)
    memoizedPromptHistory(flat.messages)
    selectSessionShellState({ ...shell, agentEventState: flat })
  })
  const incrementalCombinedMs = measure(() => {
    incremental = reduceAgentEventBatch(incremental, batch)
    const source = agentEventTranscript(incremental)
    const oldItems = projection.virtualItems
    projection = projectChatTranscript(projection, source, options)
    memoizedPromptHistory(source)
    selectSessionShellState({ ...shell, agentEventState: incremental })
    if (projection.virtualItems !== oldItems)
      geometry = createChatVirtualWindowIndex(projection.virtualItems, {})
  })
  console.log(
    JSON.stringify({
      messages: initial.messages.length,
      groups: geometry.items.length,
      projectionMs: [baselineProjectionMs, incrementalProjectionMs],
      projectionSpeedup: baselineProjectionMs / incrementalProjectionMs,
      reducerAndProjectionMs: [baselineCombinedMs, incrementalCombinedMs],
      combinedSpeedup: baselineCombinedMs / incrementalCombinedMs,
      previousFlatIncrementalMs: flatCombinedMs,
      currentIncrementalMs: incrementalCombinedMs,
      incrementalSpeedup: flatCombinedMs / incrementalCombinedMs,
      storage:
        agentEventTranscript(incremental) instanceof SegmentedChatTranscript ? 'segmented' : 'flat'
    })
  )
}
