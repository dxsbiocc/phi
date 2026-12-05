/** Run: node --import ./scripts/test-loader.mjs scripts/bench-session-navigation.ts
 * Compare the old cached-selection reconciliation and the current production path.
 * Includes renderer projection/materialization only, not IPC or first disk read.
 */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import {
  agentEventTranscript,
  createAgentEventReducerState,
  reduceAgentEventState
} from '../src/renderer/src/lib/agentEventReducer'
import { chatItemsFromSessionMessages } from '../src/renderer/src/lib/chatItems'
import {
  restoreCachedRemoteRunStopNotices,
  restoreRemoteRunStopNotices
} from '../src/renderer/src/features/chat/lib/restoreRemoteRunStopNotices'
import { SegmentedChatTranscript } from '../src/renderer/src/features/chat/lib/chatTranscriptSource'
import type { AgentEventSummary } from '../src/renderer/src/types'

function delta(text: string): AgentEventSummary {
  return {
    type: 'message_update',
    message: { role: 'assistant' },
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text }
  }
}
function median(samples: number[]): number {
  return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]
}
const raw = Array.from({ length: 100_000 }, (_, index) => ({
  source: 'phi',
  type: 'assistant_message_finalized',
  eventId: `history-${index}`,
  content: 'historical reply'
}))
const history = chatItemsFromSessionMessages(raw)
history.push({ role: 'user', id: 'active', content: 'current prompt' })
const warm = reduceAgentEventState(
  reduceAgentEventState(createAgentEventReducerState(history), delta('start')),
  delta(' tail')
)
assert.ok(agentEventTranscript(warm) instanceof SegmentedChatTranscript)
for (const reply of [raw.slice(-200), raw]) {
  const before: number[] = [],
    after: number[] = []
  for (let index = 0; index < 21; index++) {
    const old = reduceAgentEventState(warm, delta(` ${index}`))
    let start = performance.now()
    const oldResult = {
      ...old,
      messages: restoreRemoteRunStopNotices(old.messages, chatItemsFromSessionMessages(reply))
    }
    before.push(performance.now() - start)
    const next = reduceAgentEventState(warm, delta(` ${index}`))
    start = performance.now()
    const nextResult = restoreCachedRemoteRunStopNotices(next, reply)
    after.push(performance.now() - start)
    assert.equal(nextResult, next)
    assert.equal(oldResult.messages.length, agentEventTranscript(nextResult).length)
  }
  const oldMs = median(before),
    newMs = median(after)
  console.log(
    JSON.stringify({
      cachedRows: history.length,
      persistedRows: reply.length,
      samples: 21,
      beforeMs: oldMs,
      afterMs: newMs,
      speedup: oldMs / newMs
    })
  )
}
