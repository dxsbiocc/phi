import assert from 'node:assert/strict'
import test from 'node:test'
import { chatItemsFromSessionMessages } from '../src/renderer/src/lib/chatItems'
import {
  restoreCachedRemoteRunStopNotices,
  restoreRemoteRunStopNotices
} from '../src/renderer/src/features/chat/lib/restoreRemoteRunStopNotices'
import {
  agentEventTranscript,
  createAgentEventReducerState,
  reduceAgentEventState
} from '../src/renderer/src/lib/agentEventReducer'
import { SegmentedChatTranscript } from '../src/renderer/src/features/chat/lib/chatTranscriptSource'
import type { ChatItem } from '../src/renderer/src/types'

test('a persisted takeover notice joins a cached conversation without dropping live text', () => {
  const cached = [
    {
      id: 'old',
      role: 'assistant' as const,
      content: 'old reply',
      createdAt: '2026-10-23T08:00:00Z'
    },
    {
      id: 'live',
      role: 'assistant' as const,
      content: 'live reply',
      createdAt: '2026-10-23T08:14:00Z'
    }
  ]
  const persisted = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'assistant_message_finalized',
      eventId: 'old',
      content: 'old reply',
      createdAt: '2026-10-23T08:00:00Z'
    },
    {
      source: 'phi',
      type: 'remote_run_stopped',
      eventId: 'takeover',
      createdAt: '2026-10-23T08:13:52Z'
    }
  ])

  const restored = restoreRemoteRunStopNotices(cached, persisted)
  assert.deepEqual(
    restored.map((item) => item.id),
    ['old', 'takeover', 'live']
  )
  assert.equal(restored[1].role, 'warning')
  assert.equal(restoreRemoteRunStopNotices(restored, persisted), restored)
})

test('cached navigation without a persisted takeover never materializes a long segmented transcript', () => {
  const history = Array.from({ length: 20_000 }, (_, index): ChatItem => ({
    id: `old-${index}`,
    role: 'assistant',
    content: 'historical reply'
  }))
  history.push({ role: 'user', id: 'active', content: 'question' })
  const delta = {
    type: 'message_update' as const,
    message: { role: 'assistant' as const },
    assistantMessageEvent: { type: 'text_delta' as const, contentIndex: 0, delta: 'live' }
  }
  const state = reduceAgentEventState(
    reduceAgentEventState(createAgentEventReducerState(history), delta),
    delta
  )
  const source = agentEventTranscript(state)
  assert.ok(source instanceof SegmentedChatTranscript)
  source.materialize = () => assert.fail('navigation must retain the cached segmented transcript')
  const reply = [{ source: 'phi', type: 'assistant_message_finalized', content: 'old' }]
  assert.equal(restoreCachedRemoteRunStopNotices(state, reply), state)
  assert.equal(agentEventTranscript(state), source)
})

test('takeover reconciliation preserves state identity when already present and live reducer metadata on insertion', () => {
  const state = createAgentEventReducerState(
    [{ role: 'assistant', id: 'live', content: 'live', createdAt: '2026-10-23T08:14:00Z' }],
    17
  )
  state.textBlockIds.set(0, 'live')
  const reply = [
    {
      source: 'phi',
      type: 'remote_run_stopped',
      eventId: 'takeover',
      createdAt: '2026-10-23T08:13:52Z'
    }
  ]
  const restored = restoreCachedRemoteRunStopNotices(state, reply)
  assert.deepEqual(
    restored.messages.map((row) => row.id),
    ['takeover', 'live']
  )
  assert.equal(restored.textBlockIds, state.textBlockIds)
  assert.equal(restored.nextId, 17)
  assert.equal(restoreCachedRemoteRunStopNotices(restored, reply), restored)
})
