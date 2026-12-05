/** Local deterministic 100k-message renderer fixture; no DOM or network.
 * Run: node --import ./scripts/test-loader.mjs scripts/bench-chat-structural.ts
 */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import {
  agentEventTranscript,
  createAgentEventReducerState,
  reduceAgentEventState,
  type AgentEventReducerState
} from '../src/renderer/src/lib/agentEventReducer'
import {
  memoizedPromptHistory,
  projectChatTranscript,
  type ChatTranscriptProjection
} from '../src/renderer/src/features/chat/lib/chatTranscriptProjection'
import { SegmentedChatTranscript } from '../src/renderer/src/features/chat/lib/chatTranscriptSource'
import { toolArgsPreview } from '../src/renderer/src/lib/chatItems'
import type { AgentEventSummary, ChatItem } from '../src/renderer/src/types'

const createdAt = '2026-12-01T10:00:00.000Z'
const options = { activeRun: true, openPlanReviewId: null, lostAgentRuns: new Set<string>() }
const messages: ChatItem[] = []
for (let i = 0; i < 25_000; i++) {
  messages.push(
    { id: `u-${i}`, role: 'user', content: 'request' },
    {
      id: `t-${i}`,
      role: 'tool',
      toolName: 'read',
      argsPreview: '',
      argsJson: '{}',
      status: 'done',
      output: 'read'
    },
    { id: `a-${i}`, role: 'assistant', content: 'done' },
    { id: `r-${i}`, role: 'run', event: 'completed', runId: `run-${i}`, createdAt }
  )
}
messages.push(
  { id: 'active-user', role: 'user', content: 'run' },
  { id: 'active-run', role: 'run', event: 'started', runId: 'active', createdAt }
)

const pairs = Array.from({ length: 40 }, (_, index): AgentEventSummary[] => [
  {
    type: 'tool_execution_start',
    toolCallId: `tool-${index}`,
    toolName: 'bash',
    args: { command: 'fixed' },
    createdAt,
    runId: 'active'
  },
  {
    type: 'tool_execution_end',
    toolCallId: `tool-${index}`,
    result: { output: 'done' },
    createdAt,
    runId: 'active'
  }
])

// Exact former ordinary start/end operations for this fixed fixture: one
// first-match scan, full array copy and fresh full projection per event. Generic
// dispatch/decoder overhead is excluded, hence this reference is conservative.
function formerOrdinaryToolEdit(
  state: AgentEventReducerState,
  event: AgentEventSummary
): AgentEventReducerState {
  assert.ok(event.toolCallId)
  const index = state.messages.findIndex((item) => item.id === event.toolCallId)
  const next = [...state.messages]
  if (event.type === 'tool_execution_start') {
    assert.equal(index, -1)
    next.push({
      id: event.toolCallId,
      role: 'tool',
      toolName: 'bash',
      runId: 'active',
      argsPreview: toolArgsPreview(event.args),
      argsJson: JSON.stringify(event.args, null, 2),
      output: '',
      status: 'running',
      createdAt
    })
  } else {
    const tool = next[index]
    assert.equal(tool?.role, 'tool')
    next[index] = {
      ...tool,
      output: 'done',
      outputPath: undefined,
      outputBytes: undefined,
      outputTruncated: undefined,
      outputArtifact: undefined,
      status: 'done',
      completedAt: createdAt,
      durationMs: 0
    }
  }
  return { ...state, messages: next }
}

function measure(edit: typeof reduceAgentEventState): {
  state: AgentEventReducerState
  projection: ChatTranscriptProjection
  timing: {
    firstMs: number
    medianMs: number
    p95Ms: number
    retainedHistoricalGroups: boolean
    retainedPrompts: boolean
  }
} {
  let state = createAgentEventReducerState(messages)
  let projection = projectChatTranscript(null, agentEventTranscript(state), options)
  const initialGroups = projection.historicalGroups
  const initialPrompts = memoizedPromptHistory(agentEventTranscript(state))
  let retainedHistoricalGroups = true
  let retainedPrompts = true
  const samples: number[] = []
  for (const pair of pairs) {
    const start = performance.now()
    for (const event of pair) {
      state = edit(state, event)
      const source = agentEventTranscript(state)
      projection = projectChatTranscript(projection, source, options)
      const prompts = memoizedPromptHistory(source)
      retainedHistoricalGroups &&= projection.historicalGroups === initialGroups
      retainedPrompts &&= prompts === initialPrompts
    }
    samples.push(performance.now() - start)
  }
  const sorted = samples.slice(10).sort((a, b) => a - b)
  return {
    state,
    projection,
    timing: {
      firstMs: samples[0],
      medianMs: sorted[Math.floor(sorted.length / 2)],
      p95Ms: sorted[Math.floor(sorted.length * 0.95)],
      retainedHistoricalGroups,
      retainedPrompts
    }
  }
}

const former = measure(formerOrdinaryToolEdit)
const current = measure(reduceAgentEventState)
assert.ok(agentEventTranscript(current.state) instanceof SegmentedChatTranscript)
assert.deepEqual(current.state.messages, former.state.messages)
assert.deepEqual(current.projection.virtualItems, former.projection.virtualItems)
assert.deepEqual(current.projection.tailGroups, former.projection.tailGroups)
assert.deepEqual(current.projection.marker, former.projection.marker)
assert.ok(current.timing.retainedHistoricalGroups && current.timing.retainedPrompts)
console.log(
  JSON.stringify({
    path: 'ordinary-tool-start-end',
    messages: messages.length,
    uniqueTools: pairs.length,
    formerReference: former.timing,
    current: current.timing,
    medianSpeedup: former.timing.medianMs / current.timing.medianMs
  })
)
