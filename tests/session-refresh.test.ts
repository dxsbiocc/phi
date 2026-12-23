import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { shallow } from 'zustand/shallow'
import {
  selectSessionShellState,
  sessionRuntimeStates,
  sessionStateKey,
  useSessionStore
} from '../src/renderer/src/stores/sessionStore'
import { idleSessionRuntimeState } from '../src/renderer/src/lib/sessionRuntimeState'
import { promptHistoryFromMessages } from '../src/renderer/src/lib/promptHistory'
import {
  createAgentEventReducerState,
  reduceAgentEventState
} from '../src/renderer/src/lib/agentEventReducer'
import type { ChatItem, SessionSummary } from '../src/renderer/src/types'

const summary: SessionSummary = {
  path: '/session-a',
  id: 'session-a',
  phiSessionId: 'a',
  created: '2026-09-14T00:00:00.000Z',
  modified: '2026-09-14T00:00:00.000Z',
  messageCount: 1,
  firstMessage: 'Hello',
  status: 'idle',
  unreadKind: null
}
const key = sessionStateKey({
  phiSessionId: 'a',
  path: summary.path,
  cwd: '/project',
  sessionGeneration: 1
})
function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
function install(
  listSessions: () => Promise<SessionSummary[]>,
  acknowledgeSession?: () => Promise<SessionSummary | null>
): void {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { api: { listSessions, acknowledgeSession } }
  })
}
beforeEach(() => {
  sessionRuntimeStates.clear()
  useSessionStore.setState({
    sessions: [],
    activeSessionPath: summary.path,
    activePhiSessionId: 'a',
    activeSessionName: null,
    activeCwd: '/project',
    activeSessionGeneration: 1,
    activeAgentEventStateKey: key,
    activeSessionRuntimeState: idleSessionRuntimeState()
  })
})
afterEach(() => {
  sessionRuntimeStates.clear()
  Reflect.deleteProperty(globalThis, 'window')
})

test('app shell selection stays equal throughout streaming while its own title and empty state remain correct', () => {
  const initial = useSessionStore.getState()
  const empty = selectSessionShellState({
    ...initial,
    agentEventState: createAgentEventReducerState()
  })
  const history = createAgentEventReducerState([
    { id: 'user-1', role: 'user', content: 'First question' }
  ])
  const before = selectSessionShellState({ ...initial, agentEventState: history })
  assert.equal(empty.hasMessages, false)
  assert.equal(before.hasMessages, true)
  assert.equal(before.messageTitle, 'First question')
  assert.equal(shallow(empty, before), false)
  const delta = {
    type: 'message_update' as const,
    message: { role: 'assistant' as const },
    assistantMessageEvent: { type: 'text_delta' as const, contentIndex: 0, delta: 'Response' }
  }
  let state = history
  for (let i = 0; i < 100; i++) state = reduceAgentEventState(state, delta)
  assert.equal(
    shallow(before, selectSessionShellState({ ...initial, agentEventState: state })),
    true
  )
})

test('1,000 concurrent refresh invalidations share one trailing snapshot read', async () => {
  const first = deferred<SessionSummary[]>()
  const second = deferred<SessionSummary[]>()
  let reads = 0
  install(() => (++reads === 1 ? first.promise : second.promise))
  const initial = useSessionStore.getState().refreshSessions()
  await Promise.resolve()
  const requests = Array.from({ length: 1000 }, () => useSessionStore.getState().refreshSessions())
  assert.equal(reads, 1)
  assert.ok(requests.every((request) => request === requests[0]))
  first.resolve([summary])
  await initial
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(reads, 2)
  second.resolve([{ ...summary, name: 'New name' }])
  await Promise.all(requests)
  assert.equal(useSessionStore.getState().sessions[0]?.name, 'New name')
  assert.equal(reads, 2)
})

test('session selection preserves sidebar rows on unchanged title and only copies changed matches', () => {
  const original = [
    { ...summary, name: 'Existing title' },
    { ...summary, id: 'b', phiSessionId: 'b', path: '/b', name: 'Other title' },
    { ...summary, id: 'alias', phiSessionId: 'a', path: '/alias', name: 'Existing title' }
  ]
  const current = {
    phiSessionId: 'a',
    path: summary.path,
    cwd: '/project',
    sessionGeneration: 1,
    permissionMode: 'auto' as const,
    status: 'idle' as const,
    unreadKind: null,
    name: 'Existing title'
  }
  useSessionStore.setState({ sessions: original })
  useSessionStore.getState().applyCurrentSession(current)
  assert.equal(useSessionStore.getState().sessions, original)
  useSessionStore.getState().applyCurrentSession({ ...current, name: 'Changed title' })
  const next = useSessionStore.getState().sessions
  assert.notEqual(next, original)
  assert.equal(next[1], original[1])
  assert.equal(next[0].name, 'Changed title')
  assert.equal(next[2].name, 'Changed title')
  assert.equal(original[0].name, 'Existing title')
})

test('prompt history reads only the most recent 100 nonempty user prompts', () => {
  const messages: ChatItem[] = Array.from({ length: 110 }, (_, i) => ({
    id: `user-${i}`,
    role: 'user',
    content: `Prompt ${i}`
  }))
  // The older prefix is irrelevant; accessing it would violate the early-stop budget.
  Object.defineProperty(messages, '0', {
    get: () => {
      throw new Error('unnecessary old prompt read')
    }
  })
  messages.push(
    { id: 'blank', role: 'user', content: '  ' },
    { id: 'assistant', role: 'assistant', content: 'Result' }
  )
  assert.deepEqual(
    promptHistoryFromMessages(messages),
    Array.from({ length: 100 }, (_, i) => `Prompt ${i + 10}`)
  )
})

test('a runtime event while the read is pending cannot be replaced by its old snapshot', async () => {
  const reply = deferred<SessionSummary[]>()
  install(() => reply.promise)
  const reading = useSessionStore.getState().refreshSessions()
  await Promise.resolve()
  const completed = {
    status: 'completed_unread' as const,
    unreadKind: 'completed' as const,
    lastRunOutcome: 'completed' as const
  }
  useSessionStore.getState().storeSessionRuntimeState(key, completed)
  useSessionStore.getState().setActiveSessionRuntimeState(completed)
  reply.resolve([{ ...summary, status: 'running', currentRunId: 'older-run' }])
  await reading
  assert.equal(useSessionStore.getState().sessions[0]?.status, 'completed_unread')
  assert.equal(useSessionStore.getState().sessions[0]?.currentRunId, undefined)
  assert.equal(useSessionStore.getState().activeSessionRuntimeState.status, 'completed_unread')
  assert.strictEqual(sessionRuntimeStates.get(key), completed)
})

test('an acknowledgement of the previous run cannot clear the new running state', async () => {
  const reply = deferred<SessionSummary>()
  install(
    async () => [],
    () => reply.promise
  )
  const completed = { status: 'completed_unread' as const, unreadKind: 'completed' as const }
  useSessionStore.getState().storeSessionRuntimeState(key, completed)
  useSessionStore.setState({
    sessions: [{ ...summary, ...completed }],
    activeSessionRuntimeState: completed
  })
  const pending = useSessionStore.getState().acknowledgeActiveSession()
  const running = { status: 'running' as const, unreadKind: null, currentRunId: 'new' }
  useSessionStore.getState().storeSessionRuntimeState(key, running)
  useSessionStore.getState().setActiveSessionRuntimeState(running)
  reply.resolve(summary)
  assert.equal(await pending, true)
  assert.strictEqual(useSessionStore.getState().activeSessionRuntimeState, running)
  assert.equal(useSessionStore.getState().sessions[0]?.currentRunId, 'new')
})

test('acknowledgement remains scoped to the original Phi ID when a path is reused', async () => {
  const reply = deferred<SessionSummary>()
  install(
    async () => [],
    () => reply.promise
  )
  const completed = { status: 'completed_unread' as const, unreadKind: 'completed' as const }
  useSessionStore.getState().storeSessionRuntimeState(key, completed)
  useSessionStore.setState({
    sessions: [
      { ...summary, ...completed },
      { ...summary, phiSessionId: 'b', ...completed }
    ],
    activeSessionRuntimeState: completed
  })
  const pending = useSessionStore.getState().acknowledgeActiveSession()
  useSessionStore.setState({
    activePhiSessionId: 'b',
    activeAgentEventStateKey: 'phi:b',
    activeSessionRuntimeState: completed
  })
  reply.resolve({ ...summary, phiSessionId: undefined }) // legacy response still belongs to A
  assert.equal(await pending, true)
  assert.strictEqual(useSessionStore.getState().activeSessionRuntimeState, completed)
  assert.equal(useSessionStore.getState().sessions[0]?.status, 'idle')
  assert.equal(useSessionStore.getState().sessions[1]?.status, 'completed_unread')
})

test('an unchanged refresh preserves the array, rows and store notification count', async () => {
  install(async () => [{ ...summary }])
  await useSessionStore.getState().refreshSessions()
  const previous = useSessionStore.getState().sessions
  let notifications = 0
  const unsubscribe = useSessionStore.subscribe(() => notifications++)
  try {
    await useSessionStore.getState().refreshSessions()
    assert.strictEqual(useSessionStore.getState().sessions, previous)
    assert.equal(notifications, 0)
  } finally {
    unsubscribe()
  }
})

test('a failed in-flight refresh does not prevent its trailing refresh', async () => {
  const reply = deferred<SessionSummary[]>()
  let reads = 0
  install(() => (++reads === 1 ? reply.promise : Promise.resolve([summary])))
  const first = useSessionStore.getState().refreshSessions()
  const second = useSessionStore.getState().refreshSessions()
  reply.reject(new Error('temporary IPC failure'))
  await assert.rejects(first, /temporary IPC failure/)
  await second
  assert.equal(reads, 2)
  assert.equal(useSessionStore.getState().sessions[0]?.id, summary.id)
})

test('selectSessionShellState stays shallow-equal across composer draftInputs keystrokes', () => {
  const before = selectSessionShellState(useSessionStore.getState())
  assert.equal('draftInputs' in before, false)
  assert.equal(typeof before.setDraftInputs, 'function')

  for (let i = 0; i < 120; i += 1) {
    useSessionStore.getState().setDraftInputs((prev) => ({
      ...prev,
      [key]: `typing character ${i}`
    }))
    const after = selectSessionShellState(useSessionStore.getState())
    assert.equal(shallow(before, after), true)
  }
  assert.equal(useSessionStore.getState().draftInputs[key], 'typing character 119')
})
