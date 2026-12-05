/** Local synthetic benchmark of the two renderer paths that remain dynamic
 * while a long transcript's row identities are unchanged. No DOM or network.
 * Run: node --import ./scripts/test-loader.mjs scripts/bench-chat-dynamic.ts
 */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import {
  createChatMeasuredVirtualWindowIndex,
  createChatVirtualRowOrder,
  createChatVirtualWindowIndex,
  resolveMeasuredChatVirtualWindow
} from '../src/renderer/src/lib/chatVirtualization'
import {
  mergeVirtualRowHeights,
  pruneVirtualRowHeights,
  resolveIndexedChatVirtualWindow
} from '../src/renderer/src/lib/chatListMemo'
import {
  agentEventTranscript,
  createAgentEventReducerState,
  reduceAgentEventState,
  type AgentEventReducerState
} from '../src/renderer/src/lib/agentEventReducer'
import {
  memoizedPromptHistory,
  projectChatTranscript
} from '../src/renderer/src/features/chat/lib/chatTranscriptProjection'
import type { ChatItem } from '../src/renderer/src/types'

type Timing = { firstMs: number; medianMs: number; p95Ms: number }

function measure(run: (index: number) => void, count = 120, warmup = 20): Timing {
  let firstMs = 0
  const samples: number[] = []
  for (let i = 0; i < count; i++) {
    const started = performance.now()
    run(i)
    const elapsed = performance.now() - started
    if (i === 0) firstMs = elapsed
    if (i >= warmup) samples.push(elapsed)
  }
  samples.sort((a, b) => a - b)
  return {
    firstMs,
    medianMs: samples[Math.floor(samples.length / 2)],
    p95Ms: samples[Math.floor(samples.length * 0.95)]
  }
}

const items = Array.from({ length: 100_000 }, (_, index) => ({ id: `row-${index}` }))
const order = createChatVirtualRowOrder(items)
for (const measuredCount of [1, 32, 2000]) {
  const seedHeights = (): Record<string, number> =>
    Object.fromEntries(items.slice(-measuredCount).map((item, i) => [item.id, 80 + (i % 300)]))
  let flatHeights = seedHeights()
  let sparseHeights = seedHeights()
  let flatChecksum = 0
  let sparseChecksum = 0
  const flat = measure((i) => {
    flatHeights = mergeVirtualRowHeights(flatHeights, { 'row-99999': 300 + i }, order.rowIndexById)
    const retained = pruneVirtualRowHeights(flatHeights, order.rowIndexById)
    const index = createChatVirtualWindowIndex(items, retained)
    const window = resolveIndexedChatVirtualWindow(
      index,
      { scrollTop: index.totalHeight, viewportHeight: 680 },
      true
    )
    flatChecksum += window.totalHeight + window.startIndex + window.endIndex
  })
  const sparse = measure((i) => {
    sparseHeights = mergeVirtualRowHeights(
      sparseHeights,
      { 'row-99999': 300 + i },
      order.rowIndexById
    )
    const retained = pruneVirtualRowHeights(sparseHeights, order.rowIndexById)
    const index = createChatMeasuredVirtualWindowIndex(order, retained)
    const window = resolveMeasuredChatVirtualWindow(
      index,
      { scrollTop: index.totalHeight, viewportHeight: 680 },
      true
    )
    sparseChecksum += window.totalHeight + window.startIndex + window.endIndex
  })
  assert.equal(flatChecksum, sparseChecksum)
  console.log(
    JSON.stringify({
      path: 'measured-row-update',
      rows: items.length,
      measuredCount,
      flat,
      sparse,
      medianSpeedup: flat.medianMs / sparse.medianMs
    })
  )
}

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
    {
      id: `r-${i}`,
      role: 'run',
      event: 'completed',
      runId: `run-${i}`,
      createdAt: '2026-12-01T10:00:00.000Z'
    }
  )
}
messages.push(
  { id: 'active', role: 'user', content: 'run' },
  {
    id: 'active-tool',
    role: 'tool',
    toolName: 'bash',
    argsPreview: '',
    argsJson: '{}',
    status: 'running',
    output: 'begin'
  }
)

// Reference for the former plain output path on this fixed short-output
// fixture; first-match search and a full array copy, no content-only proof.
// It omits the general reducer's dispatch cost, hence is conservative.
function flatToolOutput(state: AgentEventReducerState, output: string): AgentEventReducerState {
  const offset = state.messages.findIndex((item) => item.id === 'active-tool')
  const items = [...state.messages]
  const current = items[offset]
  assert.equal(current?.role, 'tool')
  items[offset] = { ...current, output }
  return { ...state, messages: items }
}

const options = { activeRun: true, openPlanReviewId: null, lostAgentRuns: new Set<string>() }
let flatState = createAgentEventReducerState(messages)
let segmentedState = flatState
let flatProjection = projectChatTranscript(null, agentEventTranscript(flatState), options)
let segmentedProjection = flatProjection
memoizedPromptHistory(agentEventTranscript(flatState))
const flatTool = measure(
  (i) => {
    flatState = flatToolOutput(flatState, `progress ${i}`)
    flatProjection = projectChatTranscript(flatProjection, agentEventTranscript(flatState), options)
    memoizedPromptHistory(agentEventTranscript(flatState))
  },
  75,
  15
)
const segmentedTool = measure(
  (i) => {
    segmentedState = reduceAgentEventState(segmentedState, {
      type: 'tool_execution_update',
      toolCallId: 'active-tool',
      partialResult: { output: `progress ${i}` }
    })
    segmentedProjection = projectChatTranscript(
      segmentedProjection,
      agentEventTranscript(segmentedState),
      options
    )
    memoizedPromptHistory(agentEventTranscript(segmentedState))
  },
  75,
  15
)
assert.deepEqual(flatState.messages, segmentedState.messages)
assert.deepEqual(flatProjection.virtualItems, segmentedProjection.virtualItems)
console.log(
  JSON.stringify({
    path: 'plain-tool-output',
    messages: messages.length,
    flat: flatTool,
    segmented: segmentedTool,
    medianSpeedup: flatTool.medianMs / segmentedTool.medianMs
  })
)
