import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import {
  agentEventTranscript,
  createAgentEventReducerState,
  reduceAgentEventState,
  type AgentEventReducerState
} from '../src/renderer/src/lib/agentEventReducer'
import {
  estimateSessionAgentEventStateBytes,
  sessionAgentEventStateHasLiveWork,
  setCachedSessionAgentEventState
} from '../src/renderer/src/lib/sessionAgentEventCache'
import {
  addPendingApproval,
  cacheSessionAgentEventState,
  clearPendingApprovals,
  isSessionAgentEventHistoryComplete,
  MAX_IDLE_CACHED_SESSION_AGENT_BYTES,
  pendingUserInteractionsBySession,
  removePendingApproval,
  sessionAgentEventStates,
  sessionRuntimeStates,
  subscribeSessionEvents,
  useSessionStore
} from '../src/renderer/src/stores/sessionStore'
import { idleSessionRuntimeState } from '../src/renderer/src/lib/sessionRuntimeState'
import type { AgentEventSummary, ChatItem, CurrentSession } from '../src/renderer/src/types'
import { SegmentedChatTranscript } from '../src/renderer/src/features/chat/lib/chatTranscriptSource'

function resetCache(): void {
  sessionAgentEventStates.clear()
  sessionRuntimeStates.clear()
  clearPendingApprovals()
  pendingUserInteractionsBySession.clear()
  useSessionStore.setState({
    activeSessionGeneration: 0,
    activeSessionPath: null,
    activePhiSessionId: null,
    activeAgentEventStateKey: null,
    activeCwd: '',
    agentEventState: createAgentEventReducerState(),
    activeSessionRuntimeState: idleSessionRuntimeState()
  })
}

beforeEach(resetCache)
afterEach(resetCache)

const MiB = 1024 * 1024
function history(id: string, stringLength: number): AgentEventReducerState {
  return createAgentEventReducerState([
    { role: 'user', id, content: id + 'x'.repeat(stringLength) }
  ])
}

function currentSession(id: string, generation: number): CurrentSession {
  return {
    path: '/session-' + id,
    phiSessionId: id,
    cwd: '/project',
    sessionGeneration: generation,
    permissionMode: 'auto',
    status: 'idle',
    unreadKind: null,
    messages: []
  }
}

test('idle timelines are LRU-bounded by estimated bytes before the entry-count limit', () => {
  let estimatedBefore = 0
  for (let index = 0; index < 12; index += 1) {
    const state = history('session-' + index, 4 * MiB)
    estimatedBefore += estimateSessionAgentEventStateBytes(state)
    cacheSessionAgentEventState('session-' + index, state, { historyComplete: true })
  }
  const retainedBytes = [...sessionAgentEventStates.values()].reduce(
    (sum, state) => sum + estimateSessionAgentEventStateBytes(state),
    0
  )
  assert.ok(retainedBytes <= MAX_IDLE_CACHED_SESSION_AGENT_BYTES)
  assert.ok(estimatedBefore > retainedBytes * 3)
  assert.deepEqual([...sessionAgentEventStates.keys()], ['session-9', 'session-10', 'session-11'])
  assert.equal(isSessionAgentEventHistoryComplete('session-11'), true)
  assert.equal(isSessionAgentEventHistoryComplete('session-0'), false)
})

test('an individually oversized idle timeline does not flush smaller entries', () => {
  const small = history('small', 100)
  cacheSessionAgentEventState('small', small)
  cacheSessionAgentEventState('oversized', history('oversized', 17 * MiB))
  assert.strictEqual(sessionAgentEventStates.get('small'), small)
  assert.equal(sessionAgentEventStates.has('oversized'), false)
})

test('idle estimates account for large nested payloads and do not serialize or repeatedly walk them', () => {
  const state = createAgentEventReducerState([
    {
      role: 'user',
      id: 'prompt',
      content: 'image',
      images: [{ mimeType: 'image/png', data: 'x'.repeat(17 * MiB) }]
    }
  ])
  const expected = estimateSessionAgentEventStateBytes(state)
  assert.ok(expected > MAX_IDLE_CACHED_SESSION_AGENT_BYTES)
  // Identical immutable reducer states retain their estimate by weak identity.
  Object.defineProperty(state, 'messages', {
    get: () => {
      throw new Error('recounted cached state')
    }
  })
  assert.equal(estimateSessionAgentEventStateBytes(state), expected)
})

function textDelta(text: string): AgentEventSummary {
  return {
    type: 'message_update',
    message: { role: 'assistant' },
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text }
  }
}

function segmentedHistory(extra?: ChatItem): AgentEventReducerState {
  const rows = Array.from({ length: 20_000 }, (_, index): ChatItem => ({
    id: `historical-${index}`,
    role: 'assistant',
    content: 'historical response'
  }))
  if (extra) rows.push(extra)
  rows.push({ role: 'user', id: 'active', content: 'active prompt' })
  const initial = reduceAgentEventState(createAgentEventReducerState(rows), textDelta('first'))
  return reduceAgentEventState(initial, textDelta(' second'))
}

test('segmented idle cache accounting and liveness never materialize history and reuse immutable prefix facts', () => {
  const state = segmentedHistory()
  const source = agentEventTranscript(state)
  assert.ok(source instanceof SegmentedChatTranscript)
  const materialize = source.materialize.bind(source)
  source.materialize = () => assert.fail('idle cache must not materialize segmented history')
  assert.equal(sessionAgentEventStateHasLiveWork(state, false), false)
  const before = estimateSessionAgentEventStateBytes(state)
  assert.ok(before > 0 && before < MAX_IDLE_CACHED_SESSION_AGENT_BYTES)

  // Instrument a shared immutable slot after warming; it must not be read again
  // while independently estimating or checking a new active tail snapshot.
  const first = source.history[0]
  let historicalReads = 0
  Object.defineProperty(source.history, 0, {
    configurable: true,
    get: () => {
      historicalReads += 1
      return first
    }
  })
  const next = reduceAgentEventState(state, textDelta(' more'))
  const nextSource = agentEventTranscript(next)
  assert.ok(nextSource instanceof SegmentedChatTranscript)
  assert.equal(nextSource.history, source.history)
  nextSource.materialize = () => assert.fail('new tail cache must not materialize history')
  assert.equal(sessionAgentEventStateHasLiveWork(next, false), false)
  assert.ok(estimateSessionAgentEventStateBytes(next) >= before)
  assert.equal(historicalReads, 0)

  source.materialize = materialize
  assert.ok(Array.isArray(state.messages))
  // Future explicit materialization was already reserved by the warm estimate.
  assert.equal(estimateSessionAgentEventStateBytes(state), before)
})

test('segmented background liveness and oversized prefix eviction retain their conservative semantics', async () => {
  const live = segmentedHistory({
    role: 'warning',
    id: 'shell',
    content: 'background shell',
    shellJob: { jobId: 'shell', command: 'synthetic', state: 'running' }
  })
  const liveSource = agentEventTranscript(live)
  assert.ok(liveSource instanceof SegmentedChatTranscript)
  liveSource.materialize = () => assert.fail('live prefix must not materialize')
  assert.equal(sessionAgentEventStateHasLiveWork(live, false), true)

  const oversized = segmentedHistory({ role: 'user', id: 'large', content: 'x'.repeat(17 * MiB) })
  const oversizedSource = agentEventTranscript(oversized)
  assert.ok(oversizedSource instanceof SegmentedChatTranscript)
  oversizedSource.materialize = () => assert.fail('oversized history must not materialize')
  assert.ok(estimateSessionAgentEventStateBytes(oversized) > MAX_IDLE_CACHED_SESSION_AGENT_BYTES)
  cacheSessionAgentEventState('oversized-segmented', oversized)
  // Open stream IDs normally protect active work. The terminal runtime fact
  // releases the stale IDs without allocating an array.
  useSessionStore.getState().storeSessionRuntimeState('oversized-segmented', {
    ...idleSessionRuntimeState(),
    lastRunOutcome: 'completed'
  })
  await Promise.resolve()
  assert.equal(sessionAgentEventStates.has('oversized-segmented'), false)
})

test('streamed active and busy cache updates never measure or traverse historical payloads', () => {
  const makeUnreadableState = (): AgentEventReducerState => {
    const state = createAgentEventReducerState()
    Object.defineProperty(state, 'messages', {
      get: () => {
        throw new Error('protected hot-path history traversal')
      }
    })
    return state
  }
  useSessionStore.setState({ activeAgentEventStateKey: 'active' })
  sessionRuntimeStates.set('busy', { status: 'running', unreadKind: null })
  for (let index = 0; index < 100; index += 1) {
    const active = makeUnreadableState()
    const busy = makeUnreadableState()
    cacheSessionAgentEventState('active', active)
    cacheSessionAgentEventState('busy', busy)
    assert.strictEqual(sessionAgentEventStates.get('active'), active)
    assert.strictEqual(sessionAgentEventStates.get('busy'), busy)
  }
})

test('updates to already protected entries skip pruning even with more protected entries than the count target', () => {
  const first = createAgentEventReducerState()
  const cache = new Map([
    ['a', first],
    ['b', createAgentEventReducerState()],
    ['c', createAgentEventReducerState()]
  ])
  let protectionChecks = 0
  setCachedSessionAgentEventState(
    cache,
    'a',
    first,
    () => {
      protectionChecks += 1
      return true
    },
    1
  )
  assert.equal(protectionChecks, 1)
  assert.equal(cache.size, 3)
})

test('active, running, approval/input-pending and subscribed oversized histories survive', async () => {
  const large = history('large', 17 * MiB)
  useSessionStore.setState({ activeAgentEventStateKey: 'active' })
  sessionRuntimeStates.set('busy', { status: 'running', unreadKind: null })
  addPendingApproval('approval', {
    requestId: 'req',
    toolName: 'bash',
    summary: 'test'
  })
  pendingUserInteractionsBySession.set('input', { requestId: 'input-req', questions: [] })
  const unsubscribe = subscribeSessionEvents('observed', () => undefined)
  try {
    for (const key of ['active', 'busy', 'approval', 'input', 'observed']) {
      cacheSessionAgentEventState(key, large)
      assert.strictEqual(sessionAgentEventStates.get(key), large)
    }
    cacheSessionAgentEventState('idle', large)
    assert.equal(sessionAgentEventStates.has('idle'), false)
  } finally {
    unsubscribe()
  }
  removePendingApproval('req')
  pendingUserInteractionsBySession.delete('input')
  useSessionStore.getState().setPendingUserInteraction(null)
  // Terminal pruning happens after the synchronous event reduction boundary.
  useSessionStore.getState().storeSessionRuntimeState('busy', {
    status: 'completed_unread',
    unreadKind: 'completed',
    lastRunOutcome: 'completed'
  })
  assert.equal(sessionAgentEventStates.has('busy'), true)
  await Promise.resolve()
  assert.deepEqual([...sessionAgentEventStates.keys()], ['active'])
})

test('an old unsubscribe cannot release a later subscription for the same cache key', async () => {
  const previousUnsubscribe = subscribeSessionEvents('observed', () => undefined)
  previousUnsubscribe()
  const unsubscribe = subscribeSessionEvents('observed', () => undefined)
  previousUnsubscribe()
  try {
    const large = history('observed', 17 * MiB)
    cacheSessionAgentEventState('observed', large)
    await Promise.resolve()
    assert.strictEqual(sessionAgentEventStates.get('observed'), large)
  } finally {
    unsubscribe()
  }
  await Promise.resolve()
  assert.equal(sessionAgentEventStates.has('observed'), false)
})

test('background child and shell work outlive a completed foreground runtime', () => {
  const background = createAgentEventReducerState([
    {
      role: 'agent_execution',
      id: 'agent',
      agentName: 'child',
      task: 'x'.repeat(17 * MiB),
      argsPreview: '',
      argsJson: '',
      steps: [],
      background: true,
      status: 'running'
    },
    {
      role: 'warning',
      id: 'shell',
      content: 'running',
      shellJob: { jobId: 'job', command: 'test', state: 'queued' }
    }
  ])
  sessionRuntimeStates.set('background', {
    status: 'completed_unread',
    unreadKind: 'completed',
    lastRunOutcome: 'completed'
  })
  assert.equal(sessionAgentEventStateHasLiveWork(background), true)
  cacheSessionAgentEventState('background', background)
  assert.strictEqual(sessionAgentEventStates.get('background'), background)

  const childFinished = createAgentEventReducerState(
    background.messages.map((item) =>
      item.role === 'agent_execution' ? { ...item, status: 'done' } : item
    )
  )
  cacheSessionAgentEventState('background', childFinished)
  assert.strictEqual(sessionAgentEventStates.get('background'), childFinished)

  const shellFinished = createAgentEventReducerState(
    childFinished.messages.map((item) =>
      item.role === 'warning' && item.shellJob
        ? { ...item, shellJob: { ...item.shellJob, state: 'completed' } }
        : item
    )
  )
  assert.equal(sessionAgentEventStateHasLiveWork(shellFinished), false)
  cacheSessionAgentEventState('background', shellFinished)
  assert.equal(sessionAgentEventStates.has('background'), false)
})

test('open stream IDs protect unfinished idle snapshots until terminal runtime fact releases them', async () => {
  const state = history('stream', 17 * MiB)
  state.textBlockIds.set(0, 'assistant-0')
  cacheSessionAgentEventState('stream', state)
  assert.strictEqual(sessionAgentEventStates.get('stream'), state)
  useSessionStore.getState().storeSessionRuntimeState('stream', {
    status: 'failed',
    unreadKind: 'failed',
    lastRunOutcome: 'failed'
  })
  await Promise.resolve()
  assert.equal(sessionAgentEventStates.has('stream'), false)
})

test('a release does not evict the history between adjacent synchronous terminal events', async () => {
  const state = history('terminal', 17 * MiB)
  sessionRuntimeStates.set('run', { status: 'running', unreadKind: null })
  cacheSessionAgentEventState('run', state, { historyComplete: true })
  useSessionStore.getState().storeSessionRuntimeState('run', {
    status: 'completed_unread',
    unreadKind: 'completed',
    lastRunOutcome: 'completed'
  })
  const terminal = createAgentEventReducerState([
    ...state.messages,
    { id: 'done', role: 'assistant', content: 'last message' }
  ])
  cacheSessionAgentEventState('run', terminal)
  assert.strictEqual(sessionAgentEventStates.get('run'), terminal)
  const following = createAgentEventReducerState([
    ...sessionAgentEventStates.get('run')!.messages,
    { id: 'postlude', role: 'warning', content: 'accounting finished' }
  ])
  cacheSessionAgentEventState('run', following)
  assert.equal(isSessionAgentEventHistoryComplete('run'), true)
  assert.equal(sessionAgentEventStates.get('run')!.messages.length, 3)
  await Promise.resolve()
  assert.equal(sessionAgentEventStates.has('run'), false)
  assert.equal(isSessionAgentEventHistoryComplete('run'), false)
})

test('selection transition keeps the new active huge history and prunes the old after committing', async () => {
  const a = currentSession('a', 1)
  useSessionStore.getState().applyCurrentSession(a)
  const old = history('old', 17 * MiB)
  useSessionStore.getState().replaceMessages(old.messages)

  // A partial cache for a not-yet-active target cannot be mistaken for restored history.
  assert.equal(isSessionAgentEventHistoryComplete('phi:a'), true)

  const b = currentSession('b', 2)
  useSessionStore.getState().applyCurrentSession(b)
  const replacement = history('replacement', 17 * MiB)
  useSessionStore.getState().replaceMessages(replacement.messages)
  await Promise.resolve()
  assert.equal(sessionAgentEventStates.has('phi:a'), false)
  assert.equal(isSessionAgentEventHistoryComplete('phi:a'), false)
  assert.strictEqual(useSessionStore.getState().agentEventState.messages, replacement.messages)
  assert.equal(isSessionAgentEventHistoryComplete('phi:b'), true)
})

test('post-eviction events remain partial; restored snapshot and subsequent deltas stay complete', () => {
  const old = history('old', 20)
  cacheSessionAgentEventState('phi:target', old, { historyComplete: true })
  assert.equal(isSessionAgentEventHistoryComplete('phi:target'), true)
  sessionAgentEventStates.delete('phi:target')
  const partial = history('partial', 20)
  cacheSessionAgentEventState('phi:target', partial)
  assert.equal(isSessionAgentEventHistoryComplete('phi:target'), false)

  useSessionStore.getState().applyCurrentSession(currentSession('target', 1))
  assert.equal(isSessionAgentEventHistoryComplete('phi:target'), false)
  useSessionStore.getState().replaceMessages(old.messages)
  assert.equal(isSessionAgentEventHistoryComplete('phi:target'), true)
  useSessionStore.getState().updateMessages((messages) => [...messages, ...partial.messages])
  assert.equal(isSessionAgentEventHistoryComplete('phi:target'), true)
  assert.deepEqual(
    sessionAgentEventStates.get('phi:target')?.messages.map((message) => message.id),
    ['old', 'partial']
  )

  sessionAgentEventStates.clear()
  cacheSessionAgentEventState('phi:target', partial)
  assert.equal(isSessionAgentEventHistoryComplete('phi:target'), false)
})

test('materialization carries a known-complete fresh transcript to the canonical key', () => {
  const fresh = { ...currentSession('a', 1), phiSessionId: undefined, path: null }
  useSessionStore.getState().applyCurrentSession(fresh)
  useSessionStore.getState().startFreshChat()
  useSessionStore.getState().updateMessages(() => history('first', 20).messages)
  const freshKey = useSessionStore.getState().activeAgentEventStateKey!
  assert.equal(isSessionAgentEventHistoryComplete(freshKey), true)
  useSessionStore.getState().applyCurrentSession(currentSession('a', 1))
  assert.equal(isSessionAgentEventHistoryComplete('phi:a'), true)
  assert.equal(useSessionStore.getState().agentEventState.messages[0]?.id, 'first')
})
