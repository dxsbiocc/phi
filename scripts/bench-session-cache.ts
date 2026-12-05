/** Compare previous flat cache accounting with a warm immutable prefix.
 * Run: node --import ./scripts/test-loader.mjs scripts/bench-session-cache.ts
 */
import { performance } from 'node:perf_hooks'
import {
  agentEventTranscript,
  createAgentEventReducerState,
  reduceAgentEventState
} from '../src/renderer/src/lib/agentEventReducer'
import {
  estimateSessionAgentEventStateBytes,
  sessionAgentEventStateHasLiveWork
} from '../src/renderer/src/lib/sessionAgentEventCache'
import type { AgentEventSummary, ChatItem } from '../src/renderer/src/types'

function delta(text: string): AgentEventSummary {
  return {
    type: 'message_update',
    message: { role: 'assistant' },
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text }
  }
}

function median(values: number[]): number {
  return values.sort((left, right) => left - right)[Math.floor(values.length / 2)]
}

for (const count of [20_000, 100_000]) {
  const rows = Array.from({ length: count }, (_, index): ChatItem => ({
    role: 'assistant',
    id: `history-${index}`,
    content: 'historical response'
  }))
  rows.push({ role: 'user', id: 'active', content: 'prompt' })
  const initial = reduceAgentEventState(createAgentEventReducerState(rows), delta('start'))
  const warm = reduceAgentEventState(initial, delta(' tail'))
  if (Array.isArray(agentEventTranscript(warm))) throw new Error('expected segmented history')
  estimateSessionAgentEventStateBytes(warm)
  sessionAgentEventStateHasLiveWork(warm, false)

  const flatTimes: number[] = []
  const segmentedTimes: number[] = []
  for (let index = 0; index < 21; index += 1) {
    const next = reduceAgentEventState(warm, delta(` ${index}`))
    let start = performance.now()
    // Force the previous compatibility-array materialization and the unchanged
    // flat-state graph/liveness accounting for each new tail snapshot.
    const flat = { ...next }
    estimateSessionAgentEventStateBytes(flat)
    sessionAgentEventStateHasLiveWork(flat, false)
    flatTimes.push(performance.now() - start)

    const segmented = reduceAgentEventState(warm, delta(` ${index}`))
    start = performance.now()
    estimateSessionAgentEventStateBytes(segmented)
    sessionAgentEventStateHasLiveWork(segmented, false)
    segmentedTimes.push(performance.now() - start)
  }
  const before = median(flatTimes)
  const after = median(segmentedTimes)
  console.log(
    JSON.stringify({
      history: count,
      samples: 21,
      beforeMs: before,
      afterMs: after,
      speedup: before / after
    })
  )
}
