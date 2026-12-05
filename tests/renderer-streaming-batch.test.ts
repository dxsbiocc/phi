import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'

import {
  createAgentEventReducerState,
  reduceAgentEventState
} from '../src/renderer/src/lib/agentEventReducer'
import {
  createAgentEventBatcher,
  isCoalescableAgentEvent
} from '../src/renderer/src/features/chat/lib/agentEventBatcher'
import {
  handleAgentEvent,
  handleAgentEventBatch,
  type SessionEventBridgeDeps,
  type SessionEventStore,
  type SessionEventStoreState
} from '../src/renderer/src/features/chat/lib/sessionEventBridge'
import {
  addPendingApproval,
  cacheSessionAgentEventState,
  clearPendingApprovals,
  MAX_CACHED_SESSION_AGENT_STATES,
  pendingUserInteractionsBySession,
  sessionAgentEventStates,
  sessionRuntimeStates,
  sessionStateKey,
  subscribeSessionEvents,
  useSessionStore
} from '../src/renderer/src/stores/sessionStore'
import type { AgentEventSummary, SessionRuntimeState } from '../src/renderer/src/types'

const activeKey = sessionStateKey({
  phiSessionId: 'phi-a',
  path: '/a.jsonl',
  cwd: '/project',
  sessionGeneration: 1
})

const backgroundKey = sessionStateKey({
  phiSessionId: 'phi-b',
  path: '/b.jsonl',
  cwd: '/project',
  sessionGeneration: 1
})

function fakeScheduler(): {
  scheduleFlush: (callback: () => void) => () => void
  runScheduled: () => number
  pendingTimers: () => number
  cancelCount: () => number
} {
  let activeCallback: (() => void) | null = null
  let cancels = 0
  return {
    scheduleFlush: (callback) => {
      activeCallback = callback
      return () => {
        if (activeCallback === callback) {
          activeCallback = null
          cancels += 1
        }
      }
    },
    runScheduled: () => {
      if (!activeCallback) return 0
      const cb = activeCallback
      activeCallback = null
      cb()
      return 1
    },
    pendingTimers: () => (activeCallback ? 1 : 0),
    cancelCount: () => cancels
  }
}

function bridgeHarness(): {
  deps: SessionEventBridgeDeps
  state: SessionEventStoreState
  writes: string[]
  setStateCalls: number
} {
  const writes: string[] = []
  let setStateCalls = 0
  const state: SessionEventStoreState = {
    activePhiSessionId: 'phi-a',
    activeSessionPath: '/a.jsonl',
    activeCwd: '/project',
    activeSessionGeneration: 1,
    activeAgentEventStateKey: activeKey,
    agentEventState: createAgentEventReducerState(),
    pendingApproval: null,
    setAgentEventState: (next) => {
      state.agentEventState = next
      writes.push('agentEventState')
    },
    setActiveSessionRuntimeState: () => writes.push('activeRuntime'),
    setVisibleAgentEventState: (updater) => {
      state.agentEventState = updater(state.agentEventState)
      writes.push('visibleState')
    },
    setPendingApproval: (approval) => {
      state.pendingApproval = approval
      writes.push('pendingApproval')
    },
    setPendingUserInteraction: () => writes.push('pendingInteraction'),
    storeSessionRuntimeState: (key, next) => {
      const prev = sessionRuntimeStates.get(key)
      const changed =
        !prev ||
        prev.status !== next.status ||
        prev.unreadKind !== next.unreadKind ||
        prev.currentRunId !== next.currentRunId
      sessionRuntimeStates.set(key, next)
      if (changed) writes.push('runtime')
      return changed
    },
    setProjectSessionRefreshKey: () => writes.push('projectKey'),
    applyCurrentSession: () => writes.push('applySession'),
    scheduleSessionRefresh: () => writes.push('scheduleRefresh'),
    cancelScheduledSessionRefresh: () => writes.push('cancelRefresh')
  }

  const store: SessionEventStore = {
    getState: () => state,
    setState: (partial) => {
      setStateCalls += 1
      Object.assign(state, partial)
    }
  }

  const deps: SessionEventBridgeDeps = {
    store,
    rendererApi: {
      submitAuthInteraction: async () => undefined,
      respondToolApproval: async () => undefined,
      respondAgentUserInteraction: async () => undefined,
      showPendingRequests: async () => undefined,
      onAgentEvent: () => () => undefined,
      onAuthInteraction: () => () => undefined,
      onToolApprovalRequest: () => () => undefined,
      onToolApprovalCancelled: () => () => undefined,
      onAgentUserInteractionRequest: () => () => undefined,
      onAgentUserInteractionCancelled: () => () => undefined,
      onAnalysisNotebookDraftChanged: () => () => undefined,
      onAnalysisNotebookFileChanged: () => () => undefined,
      onSessionChanged: () => () => undefined
    },
    isSendingRef: { current: false },
    projectsRef: { current: [] },
    refreshProjects: () => undefined,
    enqueueTrustedOverlay: () => undefined,
    cancelTrustedOverlay: () => undefined,
    handleAuthInteractionEvent: () => false,
    showSettings: () => undefined,
    handleNotebookDraftChanged: () => undefined,
    handleNotebookFileChangedEvent: () => undefined,
    resetJupyterRuntimeForCwdChange: () => undefined,
    workspaceSidebarMode: 'conversations'
  }

  return {
    deps,
    state,
    writes,
    get setStateCalls() {
      return setStateCalls
    }
  }
}

function textDelta(
  delta: string,
  overrides: Partial<AgentEventSummary> = {},
  contentIndex = 0
): AgentEventSummary {
  return {
    type: 'message_update',
    phiSessionId: 'phi-a',
    sessionPath: '/a.jsonl',
    cwd: '/project',
    sessionGeneration: 1,
    message: { role: 'assistant' },
    assistantMessageEvent: { type: 'text_delta', contentIndex, delta },
    ...overrides
  }
}

function thinkingDelta(
  delta: string,
  createdAt?: string,
  overrides: Partial<AgentEventSummary> = {},
  contentIndex = 0
): AgentEventSummary {
  return {
    type: 'message_update',
    phiSessionId: 'phi-a',
    sessionPath: '/a.jsonl',
    cwd: '/project',
    sessionGeneration: 1,
    ...(createdAt ? { createdAt } : {}),
    message: { role: 'assistant' },
    assistantMessageEvent: { type: 'thinking_delta', contentIndex, delta },
    ...overrides
  }
}

beforeEach(() => {
  sessionRuntimeStates.clear()
  clearPendingApprovals()
  pendingUserInteractionsBySession.clear()
  sessionAgentEventStates.clear()
  useSessionStore.setState({
    activeAgentEventStateKey: null,
    agentEventState: createAgentEventReducerState(),
    activeSessionRuntimeState: { status: 'idle', unreadKind: null }
  })
})

test('coalesces consecutive text deltas into a single event per frame and commits once', () => {
  const clock = fakeScheduler()
  const h = bridgeHarness()
  const flushedBatches: Array<readonly AgentEventSummary[]> = []
  const batcher = createAgentEventBatcher({
    scheduleFlush: clock.scheduleFlush,
    onFlushBatch: (events) => {
      flushedBatches.push(events)
      handleAgentEventBatch(h.deps, events)
    },
    onImmediateEvent: (event) => handleAgentEvent(h.deps, event)
  })

  for (let i = 0; i < 50; i += 1) {
    batcher.push(
      textDelta(`t${i} `, { createdAt: `2026-12-01T00:00:00.${String(i).padStart(3, '0')}Z` })
    )
  }

  assert.equal(batcher.pendingCount(), 1)
  assert.equal(clock.pendingTimers(), 1)
  assert.equal(h.writes.length, 0, 'deltas wait for the scheduled frame flush')

  assert.equal(clock.runScheduled(), 1)
  assert.equal(batcher.pendingCount(), 0)
  assert.equal(flushedBatches.length, 1)
  assert.equal(flushedBatches[0].length, 1)
  assert.equal(
    h.writes.filter((entry) => entry === 'agentEventState').length,
    1,
    '50 streamed deltas trigger only one Zustand agentEventState commit'
  )
  assert.equal(h.setStateCalls, 0, 'unchanged active session keys do not emit redundant setState')
  assert.equal(
    h.writes.filter((entry) => entry === 'scheduleRefresh').length,
    0,
    'pure streamed deltas do not refresh persistent session summaries'
  )

  const message = h.state.agentEventState.messages[0]
  assert.equal(message?.role, 'assistant')
  if (message?.role !== 'assistant') assert.fail('expected assistant message')
  assert.equal(message.content, Array.from({ length: 50 }, (_, i) => `t${i} `).join(''))
  assert.equal(message.createdAt, '2026-12-01T00:00:00.000Z')
})

test('coalescing thinking deltas preserves exact createdAt, completedAt, and durationMs', () => {
  const events: AgentEventSummary[] = [
    thinkingDelta('First ', '2026-12-01T00:00:01.000Z'),
    thinkingDelta('second ', '2026-12-01T00:00:01.250Z'),
    thinkingDelta('third ', '2026-12-01T00:00:01.600Z'),
    thinkingDelta('fourth', '2026-12-01T00:00:02.500Z')
  ]

  let unbatched = createAgentEventReducerState()
  for (const event of events) {
    unbatched = reduceAgentEventState(unbatched, event)
  }

  const clock = fakeScheduler()
  let batched = createAgentEventReducerState()
  const batchSizes: number[] = []
  const batcher = createAgentEventBatcher({
    scheduleFlush: clock.scheduleFlush,
    onFlushBatch: (drained) => {
      batchSizes.push(drained.length)
      for (const event of drained) batched = reduceAgentEventState(batched, event)
    },
    onImmediateEvent: (event) => {
      batched = reduceAgentEventState(batched, event)
    }
  })

  for (const event of events) batcher.push(event)
  clock.runScheduled()

  assert.deepEqual(
    batchSizes,
    [2],
    '4 timestamped thinking deltas collapse to seed + coalesced tail'
  )
  assert.deepEqual(batched.messages, unbatched.messages)
  const item = batched.messages[0]
  assert.equal(item?.role, 'thinking')
  if (item?.role !== 'thinking') assert.fail('expected thinking block')
  assert.equal(item.content, 'First second third fourth')
  assert.equal(item.createdAt, '2026-12-01T00:00:01.000Z')
  assert.equal(item.completedAt, '2026-12-01T00:00:02.500Z')
  assert.equal(item.durationMs, 1500)
})

test('flushes buffered deltas synchronously before boundary events in strict order', () => {
  const clock = fakeScheduler()
  const order: string[] = []
  const h = bridgeHarness()

  const batcher = createAgentEventBatcher({
    scheduleFlush: clock.scheduleFlush,
    onFlushBatch: (events) => {
      order.push(`batch:${events.map((e) => e.assistantMessageEvent?.delta ?? e.type).join('|')}`)
      handleAgentEventBatch(h.deps, events)
    },
    onImmediateEvent: (event) => {
      order.push(`immediate:${event.type}:${event.assistantMessageEvent?.type ?? ''}`)
      handleAgentEvent(h.deps, event)
    }
  })

  batcher.push({
    type: 'message_start',
    phiSessionId: 'phi-a',
    sessionPath: '/a.jsonl',
    cwd: '/project',
    sessionGeneration: 1,
    message: { role: 'assistant' }
  })
  batcher.push(textDelta('Hello '))
  batcher.push(textDelta('world'))
  assert.equal(clock.pendingTimers(), 1)

  batcher.push({
    type: 'tool_execution_start',
    phiSessionId: 'phi-a',
    sessionPath: '/a.jsonl',
    cwd: '/project',
    sessionGeneration: 1,
    toolCallId: 'tool-1',
    toolName: 'bash',
    args: { command: 'ls' }
  })
  assert.equal(clock.pendingTimers(), 0, 'boundary event cancels pending timer after flushing')

  batcher.push(textDelta(' after tool', {}, 1))
  batcher.push({
    type: 'message_end',
    phiSessionId: 'phi-a',
    sessionPath: '/a.jsonl',
    cwd: '/project',
    sessionGeneration: 1,
    message: { role: 'assistant' }
  })

  assert.deepEqual(order, [
    'immediate:message_start:',
    'batch:Hello world',
    'immediate:tool_execution_start:',
    'batch: after tool',
    'immediate:message_end:'
  ])
  assert.deepEqual(
    h.state.agentEventState.messages.map((item) => item.role),
    ['assistant', 'tool', 'assistant']
  )
  assert.equal(
    h.state.agentEventState.messages[0]?.role === 'assistant' &&
      h.state.agentEventState.messages[0].content,
    'Hello world'
  )
  assert.equal(
    h.state.agentEventState.messages[2]?.role === 'assistant' &&
      h.state.agentEventState.messages[2].content,
    ' after tool'
  )
})

test('coalesces cumulative tool_execution_update while treating structural agent updates as boundaries', () => {
  const clock = fakeScheduler()
  const flushed: AgentEventSummary[] = []
  const immediate: AgentEventSummary[] = []
  const batcher = createAgentEventBatcher({
    scheduleFlush: clock.scheduleFlush,
    onFlushBatch: (events) => flushed.push(...events),
    onImmediateEvent: (event) => immediate.push(event)
  })

  const plainUpdate = (text: string): AgentEventSummary => ({
    type: 'tool_execution_update',
    phiSessionId: 'phi-a',
    sessionPath: '/a.jsonl',
    cwd: '/project',
    sessionGeneration: 1,
    toolCallId: 'bash-1',
    partialResult: { content: [{ type: 'text', text }] }
  })

  const structuralUpdate: AgentEventSummary = {
    type: 'tool_execution_update',
    phiSessionId: 'phi-a',
    sessionPath: '/a.jsonl',
    cwd: '/project',
    sessionGeneration: 1,
    toolCallId: 'agent-1',
    partialResult: {
      details: {
        kind: 'agent_step',
        step: { id: 's1', toolName: 'read', status: 'running' }
      }
    }
  }

  assert.equal(isCoalescableAgentEvent(plainUpdate('line 1')), true)
  assert.equal(isCoalescableAgentEvent(structuralUpdate), false)
  assert.equal(isCoalescableAgentEvent({ type: 'turn_end', phiSessionId: 'phi-a' }), false)
  assert.equal(isCoalescableAgentEvent({ type: 'agent_end', phiSessionId: 'phi-a' }), false)

  batcher.push(plainUpdate('line 1'))
  batcher.push(plainUpdate('line 1\nline 2'))
  // An empty partial update must not wipe out a prior non-empty buffered output.
  batcher.push(plainUpdate(''))
  assert.equal(batcher.pendingCount(), 1)

  batcher.push(structuralUpdate)
  assert.equal(flushed.length, 1)
  assert.deepEqual(flushed[0].partialResult, {
    content: [{ type: 'text', text: 'line 1\nline 2' }]
  })
  assert.equal(immediate.length, 1)
  assert.equal(immediate[0], structuralUpdate)
})

test('isolates interleaved multi-session deltas and updates active and background sessions separately', () => {
  const clock = fakeScheduler()
  const h = bridgeHarness()
  let backgroundNotifications = 0
  const unsubscribe = subscribeSessionEvents(backgroundKey, () => {
    backgroundNotifications += 1
  })

  try {
    const batcher = createAgentEventBatcher({
      scheduleFlush: clock.scheduleFlush,
      onFlushBatch: (events) => handleAgentEventBatch(h.deps, events),
      onImmediateEvent: (event) => handleAgentEvent(h.deps, event)
    })

    batcher.push(textDelta('A1 '))
    batcher.push(textDelta('B1 ', { phiSessionId: 'phi-b', sessionPath: '/b.jsonl' }))
    batcher.push(textDelta('A2'))
    batcher.push(textDelta('B2', { phiSessionId: 'phi-b', sessionPath: '/b.jsonl' }))
    assert.equal(batcher.pendingCount(), 2)

    clock.runScheduled()

    assert.equal(h.writes.filter((entry) => entry === 'agentEventState').length, 1)
    assert.equal(backgroundNotifications, 1, 'background session listeners notify once per frame')

    const activeMessage = h.state.agentEventState.messages[0]
    const backgroundMessage = sessionAgentEventStates.get(backgroundKey)?.messages[0]
    assert.equal(activeMessage?.role === 'assistant' && activeMessage.content, 'A1 A2')
    assert.equal(backgroundMessage?.role === 'assistant' && backgroundMessage.content, 'B1 B2')
  } finally {
    unsubscribe()
  }
})

test('cancel drops pending deltas and clears the scheduled timer cleanly', () => {
  const clock = fakeScheduler()
  let flushedCount = 0
  const batcher = createAgentEventBatcher({
    scheduleFlush: clock.scheduleFlush,
    onFlushBatch: () => {
      flushedCount += 1
    },
    onImmediateEvent: () => undefined
  })

  batcher.push(textDelta('buffered'))
  assert.equal(batcher.pendingCount(), 1)
  assert.equal(clock.pendingTimers(), 1)

  batcher.cancel()
  assert.equal(batcher.pendingCount(), 0)
  assert.equal(clock.pendingTimers(), 0)
  assert.equal(clock.cancelCount(), 1)

  assert.equal(clock.runScheduled(), 0)
  batcher.flush()
  assert.equal(flushedCount, 0)
})

test('sessionStore setters skip subscriber notification on no-op state updates', () => {
  let notifications = 0
  const unsubscribe = useSessionStore.subscribe(() => {
    notifications += 1
  })
  try {
    const running: SessionRuntimeState = {
      status: 'running',
      unreadKind: null,
      currentRunId: 'run-1'
    }
    useSessionStore.getState().setActiveSessionRuntimeState(running)
    assert.equal(notifications, 1)

    // Deeply equal runtime state object must not notify React subscribers.
    useSessionStore.getState().setActiveSessionRuntimeState({ ...running })
    assert.equal(notifications, 1)

    const currentAgentState = useSessionStore.getState().agentEventState
    useSessionStore.getState().setAgentEventState(currentAgentState)
    assert.equal(notifications, 1)
  } finally {
    unsubscribe()
  }
})

test('sessionAgentEventStates evicts oldest idle sessions while protecting active, busy, and observed sessions', () => {
  const activeSession = 'session-active'
  const busySession = 'session-busy'
  const approvalSession = 'session-approval'
  const observedSession = 'session-observed'

  useSessionStore.setState({ activeAgentEventStateKey: activeSession })
  sessionRuntimeStates.set(busySession, { status: 'running', unreadKind: null, currentRunId: 'r1' })
  addPendingApproval(approvalSession, {
    requestId: 'req-1',
    sessionId: 's-approval',
    sessionPath: '/approval.jsonl',
    cwd: '/project',
    sessionGeneration: 1,
    runId: 'r2',
    toolName: 'bash',
    summary: 'ls'
  })
  const stopObserving = subscribeSessionEvents(observedSession, () => undefined)

  try {
    cacheSessionAgentEventState(activeSession, createAgentEventReducerState())
    cacheSessionAgentEventState(busySession, createAgentEventReducerState())
    cacheSessionAgentEventState(approvalSession, createAgentEventReducerState())
    cacheSessionAgentEventState(observedSession, createAgentEventReducerState())

    const totalIdle = MAX_CACHED_SESSION_AGENT_STATES + 10
    for (let i = 0; i < totalIdle; i += 1) {
      cacheSessionAgentEventState(`idle-${i}`, createAgentEventReducerState())
    }

    assert.equal(sessionAgentEventStates.size, MAX_CACHED_SESSION_AGENT_STATES)
    assert.ok(sessionAgentEventStates.has(activeSession), 'active session is never evicted')
    assert.ok(sessionAgentEventStates.has(busySession), 'running session is never evicted')
    assert.ok(
      sessionAgentEventStates.has(approvalSession),
      'approval-pending session is never evicted'
    )
    assert.ok(
      sessionAgentEventStates.has(observedSession),
      'listener-subscribed session is never evicted'
    )
    assert.ok(!sessionAgentEventStates.has('idle-0'), 'oldest idle session is evicted')
    assert.ok(
      sessionAgentEventStates.has(`idle-${totalIdle - 1}`),
      'most recently used idle session stays cached'
    )
  } finally {
    stopObserving()
  }
})

test('known sessions do not refresh summaries on repeated delta-only frames; boundaries still refresh', () => {
  const h = bridgeHarness()
  handleAgentEvent(h.deps, textDelta('initial'))
  handleAgentEvent(h.deps, {
    ...textDelta(''),
    type: 'tool_execution_start',
    toolCallId: 'tool-1',
    toolName: 'bash'
  })
  h.writes.length = 0
  for (let i = 0; i < 100; i += 1) {
    handleAgentEventBatch(h.deps, [
      textDelta('x'),
      thinkingDelta('y', '2026-12-01T00:00:01.000Z', {}, 1),
      {
        ...textDelta(''),
        type: 'tool_execution_update',
        toolCallId: 'tool-1',
        partialResult: { output: `${i}` }
      }
    ])
  }
  assert.equal(h.writes.filter((entry) => entry === 'scheduleRefresh').length, 0)
  handleAgentEvent(h.deps, { ...textDelta(''), type: 'message_end' })
  handleAgentEvent(h.deps, {
    ...textDelta(''),
    type: 'run_completed',
    createdAt: '2026-12-01T00:00:02.000Z'
  })
  assert.equal(h.writes.filter((entry) => entry === 'scheduleRefresh').length, 2)
})

test('the first unknown background delta schedules one summary refresh, later deltas do not', () => {
  const h = bridgeHarness()
  const background = { phiSessionId: 'phi-b', sessionPath: '/b.jsonl' }
  handleAgentEventBatch(h.deps, [textDelta('first', background)])
  for (let i = 0; i < 100; i += 1) handleAgentEventBatch(h.deps, [textDelta('x', background)])
  assert.equal(h.writes.filter((entry) => entry === 'scheduleRefresh').length, 1)
  assert.equal(h.state.agentEventState.messages.length, 0)
  assert.equal(sessionAgentEventStates.get(backgroundKey)?.messages.length, 1)
})

test('legacy unkeyed deltas are an ordering boundary for modern session coalescing', () => {
  const clock = fakeScheduler()
  const order: string[] = []
  const batcher = createAgentEventBatcher({
    scheduleFlush: clock.scheduleFlush,
    onFlushBatch: (events) =>
      order.push(...events.map((event) => event.assistantMessageEvent?.delta ?? '')),
    onImmediateEvent: (event) => order.push(event.assistantMessageEvent?.delta ?? '')
  })
  batcher.push(textDelta('A'))
  batcher.push(textDelta('X', { phiSessionId: undefined }))
  batcher.push(textDelta('B'))
  clock.runScheduled()
  assert.deepEqual(order, ['A', 'X', 'B'])
})

test('no-op timeline events do not notify a cached session subscriber or commit visible state', () => {
  const h = bridgeHarness()
  handleAgentEventBatch(h.deps, [textDelta('initial')])
  const before = h.state.agentEventState
  let notifications = 0
  const unsubscribe = subscribeSessionEvents(activeKey, () => {
    notifications += 1
  })
  try {
    h.writes.length = 0
    handleAgentEvent(h.deps, { ...textDelta(''), type: 'plan_run_updated' })
    assert.equal(h.state.agentEventState, before)
    assert.equal(notifications, 0)
    assert.ok(!h.writes.includes('agentEventState'))
  } finally {
    unsubscribe()
  }
})

test('a matching legacy path event updates the canonical active transcript without losing deltas', () => {
  const h = bridgeHarness()
  const clock = fakeScheduler()
  const batcher = createAgentEventBatcher({
    scheduleFlush: clock.scheduleFlush,
    onFlushBatch: (events) => handleAgentEventBatch(h.deps, events),
    onImmediateEvent: (event) => handleAgentEvent(h.deps, event)
  })
  batcher.push(textDelta('A'))
  batcher.push(textDelta('X', { phiSessionId: undefined }))
  batcher.push(textDelta('B'))
  clock.runScheduled()
  const item = h.state.agentEventState.messages[0]
  assert.equal(item?.role === 'assistant' && item.content, 'AXB')
  assert.equal(h.state.activeAgentEventStateKey, activeKey)
  assert.equal(sessionAgentEventStates.get(activeKey), h.state.agentEventState)
})
