import assert from 'node:assert/strict'
import { test } from 'node:test'
import type {
  SessionHistoryPage,
  SessionHistoryPageRequest
} from '../src/shared/sessionHistoryTypes'
import {
  createAgentEventReducerState,
  updateAgentEventMessages
} from '../src/renderer/src/lib/agentEventReducer'
import { chatItemsFromSessionMessages } from '../src/renderer/src/lib/chatItems'
import {
  createSessionHistoryPager,
  type HistoryPagingSnapshot,
  type HistoryPagingStatus
} from '../src/renderer/src/lib/app-shell/sessionHistoryPaging'
import { historyAnchorScrollTop } from '../src/renderer/src/features/chat/lib/historyPagingUi'
import type { CurrentSession } from '../src/renderer/src/types'

const selection = {
  phiSessionId: 'phi-1',
  path: 'phi-session:phi-1',
  cwd: '/project',
  sessionGeneration: 2
}
const runtime = { status: 'idle' as const, unreadKind: null }
const event = (id: string): unknown => ({
  source: 'phi',
  type: 'user_message',
  eventId: id,
  content: id
})
const stored = [event('early'), event('middle'), event('latest')]
const current: CurrentSession = {
  ...selection,
  ...runtime,
  permissionMode: 'ask',
  messages: stored
}
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function fixture(
  input: {
    readPage?: (request: SessionHistoryPageRequest) => Promise<SessionHistoryPage | null>
    readFull?: () => Promise<CurrentSession>
  } = {}
): {
  pager: ReturnType<typeof createSessionHistoryPager>
  snapshot: () => HistoryPagingSnapshot
  change: (patch: Partial<HistoryPagingSnapshot>) => void
  publications: Array<{ status: HistoryPagingStatus | null; prepended: boolean }>
  counters: { page: number; full: number }
} {
  let active: HistoryPagingSnapshot = {
    ...selection,
    runtime,
    state: createAgentEventReducerState(),
    complete: false,
    blocked: false
  }
  const publications: Array<{ status: HistoryPagingStatus | null; prepended: boolean }> = []
  const counters = { page: 0, full: 0 }
  const pager = createSessionHistoryPager({
    capture: () => active,
    readPage: async (request) => {
      counters.page++
      return input.readPage
        ? input.readPage(request)
        : { messages: [event('early')], historyPage: { version: 'version', before: null } }
    },
    readFull: async () => {
      counters.full++
      return input.readFull ? input.readFull() : current
    },
    replace: (expected, messages, complete) => {
      if (expected !== active.state) return null
      const state = createAgentEventReducerState(messages)
      active = { ...active, state, complete }
      return state
    },
    prepend: (expected, older, complete) => {
      if (expected !== active.state) return null
      const state = updateAgentEventMessages(expected, (messages) => [...older, ...messages])
      active = { ...active, state, complete }
      return state
    },
    publish: (status, prepended) => publications.push({ status, prepended })
  })
  return {
    pager,
    snapshot: () => active,
    change: (patch) => {
      active = { ...active, ...patch }
      pager.observe()
    },
    publications,
    counters
  }
}
const cursor = { version: 'version', before: 'older' }

test('complete independently projected pages reconstruct exact transcript; no read before requested', async () => {
  const f = fixture({
    readPage: async (request) => {
      assert.deepEqual(request, {
        path: selection.path,
        sessionGeneration: selection.sessionGeneration,
        version: cursor.version,
        before: cursor.before
      })
      return { messages: [stored[0]], historyPage: { version: cursor.version, before: null } }
    }
  })
  assert.equal(f.pager.adopt(selection, stored.slice(1), cursor), true)
  assert.equal(f.snapshot().complete, false)
  assert.equal(f.pager.needsFull(selection), true)
  assert.deepEqual(f.counters, { page: 0, full: 0 })
  assert.equal(await f.pager.loadOlder(), true)
  assert.equal(f.snapshot().complete, true)
  assert.deepEqual(f.snapshot().state.messages, chatItemsFromSessionMessages(stored))
  assert.equal(f.publications.at(-1)?.prepended, true)
  assert.equal(f.publications.at(-1)?.status, null)
})

test('a version change, repeated cursor or duplicate projected ID falls back to full authority', async () => {
  for (const page of [
    null,
    { messages: [stored[0]], historyPage: { version: 'different', before: null } },
    { messages: [stored[0]], historyPage: cursor },
    { messages: [stored[1]], historyPage: { version: cursor.version, before: null } }
  ]) {
    const f = fixture({ readPage: async () => page })
    f.pager.adopt(selection, stored.slice(1), cursor)
    assert.equal(await f.pager.loadOlder(), true)
    assert.deepEqual(f.counters, { page: 1, full: 1 })
    assert.deepEqual(f.snapshot().state.messages, chatItemsFromSessionMessages(stored))
  }
})

test('late page or full reads cannot overwrite a newer selection or streamed transcript', async () => {
  const page = deferred<SessionHistoryPage | null>()
  const f = fixture({ readPage: () => page.promise })
  f.pager.adopt(selection, stored.slice(1), cursor)
  const loading = f.pager.loadOlder()
  const newer = createAgentEventReducerState(chatItemsFromSessionMessages([event('new')]))
  f.change({ state: newer, runtime: { status: 'running', unreadKind: null } })
  page.resolve({ messages: [stored[0]], historyPage: { version: cursor.version, before: null } })
  assert.equal(await loading, false)
  assert.equal(f.snapshot().state, newer)
  assert.equal(f.publications.at(-1)?.status?.mode, 'paged')
  assert.equal(f.snapshot().complete, false)
  assert.equal(await f.pager.ensureComplete(selection), false)
  // The first stale response didn't invalidate every cursor. An explicit retry
  // detects that this particular live state replaced the historical prefix.
  assert.equal(await f.pager.loadOlder(), false)
  assert.equal(f.publications.at(-1)?.status?.mode, 'invalidated')
  assert.equal(f.counters.full, 0)

  const full = deferred<CurrentSession>()
  const g = fixture({ readFull: () => full.promise })
  g.pager.adopt(selection, stored.slice(1), cursor)
  const restoring = g.pager.ensureComplete(selection)
  g.change({ path: 'phi-session:other', phiSessionId: 'other', sessionGeneration: 3, state: newer })
  full.resolve(current)
  assert.equal(await restoring, false)
  assert.equal(g.snapshot().state, newer)
  assert.equal(g.publications.at(-1)?.status, null)
})

test('send-time full recovery is single-flight, supersedes pending page and preserves partial on failure', async () => {
  const older = deferred<SessionHistoryPage | null>()
  const full = deferred<CurrentSession>()
  const f = fixture({ readPage: () => older.promise, readFull: () => full.promise })
  f.pager.adopt(selection, stored.slice(1), cursor)
  const loading = f.pager.loadOlder()
  const first = f.pager.ensureComplete(selection)
  assert.equal(first, f.pager.ensureComplete(selection))
  full.resolve(current)
  assert.equal(await first, true)
  older.resolve({ messages: [stored[0]], historyPage: { version: cursor.version, before: null } })
  assert.equal(await loading, false)
  assert.equal(f.snapshot().complete, true)
  assert.deepEqual(f.counters, { page: 1, full: 1 })
  const failure = fixture({
    readFull: async () => {
      throw new Error('unavailable')
    }
  })
  failure.pager.adopt(selection, stored.slice(1), cursor)
  const state = failure.snapshot().state
  assert.equal(await failure.pager.ensureComplete(selection), false)
  assert.equal(failure.snapshot().state, state)
  assert.equal(failure.snapshot().complete, false)
  assert.equal(failure.publications.at(-1)?.status?.error, true)
})

test('scroll anchor uses mounted pixel coordinates or virtual offset and clamps at zero', () => {
  assert.equal(
    historyAnchorScrollTop({
      scrollTop: 120,
      desiredRowOffset: -20,
      mountedRowOffset: 380,
      virtualListTop: 30,
      virtualRowOffset: 700
    }),
    520
  )
  assert.equal(
    historyAnchorScrollTop({
      scrollTop: 120,
      desiredRowOffset: -20,
      virtualListTop: 30,
      virtualRowOffset: 700
    }),
    750
  )
  assert.equal(
    historyAnchorScrollTop({
      scrollTop: 0,
      desiredRowOffset: 40,
      mountedRowOffset: 20,
      virtualListTop: 0,
      virtualRowOffset: 0
    }),
    0
  )
})

test('certified active prefix prepends without clearing current streaming block IDs and remains incomplete until authority settles', async () => {
  const fullMessages = [...stored, event('live-final')]
  const f = fixture({ readFull: async () => ({ ...current, messages: fullMessages }) })
  assert.equal(
    f.pager.adopt({ ...selection, messages: stored } as typeof selection, stored.slice(1), cursor),
    true
  )
  // A narrowed TypeScript identity must not retain the raw IPC payload.
  assert.equal('messages' in (f.publications.at(-1)?.status?.selection ?? {}), false)
  const base = f.snapshot().state
  const live = updateAgentEventMessages(base, (items) => [
    ...items,
    { id: 'streaming', role: 'assistant', content: 'unfinished' }
  ])
  live.textBlockIds.set(0, 'streaming')
  live.thinkingBlockIds.set(0, 'thought')
  live.thinkingStartedAtMs.set(0, 123)
  live.nextId = 19
  f.change({ state: live, runtime: { status: 'running', unreadKind: null }, blocked: true })
  assert.equal(f.publications.at(-1)?.status?.dirty, true)
  assert.equal(f.publications.at(-1)?.status?.mode, 'paged')
  const count = f.publications.length
  for (let i = 0; i < 100; i++) {
    f.change({
      state: updateAgentEventMessages(f.snapshot().state, (items) => [
        ...items.slice(0, -1),
        { ...items.at(-1)!, content: `token${i}` } as (typeof items)[number]
      ])
    })
  }
  assert.equal(f.publications.length, count, 'dirty transition is not a token-level update')
  const before = f.snapshot().state
  assert.equal(await f.pager.loadOlder(), true, 'older page is available during a live run')
  assert.equal(f.snapshot().complete, false)
  assert.equal(f.publications.at(-1)?.status?.mode, 'invalidated')
  assert.deepEqual(f.snapshot().state.messages.slice(0, -1), chatItemsFromSessionMessages(stored))
  assert.equal(f.snapshot().state.messages.at(-1), before.messages.at(-1))
  assert.equal(f.snapshot().state.textBlockIds, before.textBlockIds)
  assert.equal(f.snapshot().state.thinkingBlockIds, before.thinkingBlockIds)
  assert.equal(f.snapshot().state.nextId, 19)
  assert.equal(await f.pager.ensureComplete(selection), false)
  assert.equal(f.counters.full, 0)
  f.change({ runtime, blocked: false })
  assert.equal(await f.pager.ensureComplete(selection), true)
  assert.equal(f.snapshot().complete, true)
  assert.deepEqual(f.snapshot().state.messages, chatItemsFromSessionMessages(fullMessages))
})

test('new tokens during an older read drop its result but keep the same verified cursor for a later retry', async () => {
  const deferredPage = deferred<SessionHistoryPage | null>()
  const goodPage = { messages: [stored[0]], historyPage: { version: cursor.version, before: null } }
  const requests: SessionHistoryPageRequest[] = []
  const f = fixture({
    readPage: (request) => {
      requests.push(request)
      return requests.length === 1 ? deferredPage.promise : Promise.resolve(goodPage)
    }
  })
  f.pager.adopt(selection, stored.slice(1), cursor)
  const running = { status: 'running' as const, unreadKind: null }
  f.change({
    state: updateAgentEventMessages(f.snapshot().state, (items) => [
      ...items,
      { id: 'live', role: 'assistant', content: 'a' }
    ]),
    runtime: running,
    blocked: true
  })
  const first = f.pager.loadOlder()
  f.change({
    state: updateAgentEventMessages(f.snapshot().state, (items) => [
      ...items.slice(0, -1),
      { id: 'live', role: 'assistant', content: 'ab' }
    ])
  })
  deferredPage.resolve(goodPage)
  assert.equal(await first, false)
  assert.equal(f.publications.at(-1)?.status?.mode, 'paged')
  assert.equal(f.publications.at(-1)?.status?.loading, false)
  assert.equal(f.counters.full, 0)
  assert.equal(await f.pager.loadOlder(), true)
  assert.deepEqual(requests[0], requests[1])
  assert.equal(f.snapshot().state.messages.at(-1)?.id, 'live')
})

test('unknown partial history cannot be considered complete and a generation rebind only retains incomplete status', async () => {
  const f = fixture()
  assert.equal(f.pager.needsFull(selection), true)
  assert.equal(await f.pager.ensureComplete(selection), true)
  assert.equal(f.counters.full, 1)
  assert.equal(f.pager.needsFull(selection), false)

  const g = fixture()
  g.pager.adopt(selection, stored.slice(1), cursor)
  g.change({ sessionGeneration: 3 })
  assert.equal(g.publications.at(-1)?.status?.mode, 'invalidated')
  assert.equal(g.publications.at(-1)?.status?.selection.sessionGeneration, 3)
  assert.equal(await g.pager.ensureComplete(selection), false)
  assert.equal(g.counters.full, 0)
})

test('full authority stale same-selection read is single-flight until settled, then can retry', async () => {
  const full = deferred<CurrentSession>()
  const f = fixture({ readFull: () => full.promise })
  f.pager.adopt(selection, stored.slice(1), cursor)
  const first = f.pager.ensureComplete(selection)
  f.change({
    state: updateAgentEventMessages(f.snapshot().state, (items) => [
      ...items,
      { id: 'event', role: 'warning', content: 'changed' }
    ])
  })
  assert.equal(first, f.pager.ensureComplete(selection))
  full.resolve(current)
  assert.equal(await first, false)
  assert.equal(f.counters.full, 1)
  assert.equal(f.snapshot().state.messages.at(-1)?.id, 'event')
  assert.equal(await f.pager.ensureComplete(selection), true)
  assert.equal(f.counters.full, 2)
})
