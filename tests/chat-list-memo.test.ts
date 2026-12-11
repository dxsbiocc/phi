import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  failedUserMessageStates,
  filterTranscriptMessages,
  mergeVirtualRowHeights,
  messageMarkerFollowInput,
  messageScrollMarker,
  pruneVirtualRowHeights,
  resolveChatVirtualWindow,
  reuseEqualIdSet,
  reuseEqualMap,
  reuseEqualScrollMarker,
  reuseEqualVisibleIdSet,
  sameReferenceItems,
  sameRenderGroup,
  shallowEqualStringArray
} from '../src/renderer/src/lib/chatListMemo'
import type { RenderGroup } from '../src/renderer/src/lib/chatRenderGroups'
import type { ChatItem, ChatMessage, PlanReviewItem, ToolCallItem } from '../src/renderer/src/types'

function userMsg(id: string, content = 'hello'): ChatMessage {
  return { id, role: 'user', content }
}

function assistantMsg(id: string, content = 'world'): ChatMessage {
  return { id, role: 'assistant', content }
}

function toolMsg(id: string, toolName = 'read'): ToolCallItem {
  return {
    id,
    role: 'tool',
    toolName,
    argsPreview: 'a.ts',
    argsJson: '{}',
    output: 'ok',
    status: 'done'
  }
}

function planReviewMsg(id: string, reviewId: string): PlanReviewItem {
  return {
    id,
    role: 'plan_review',
    reviewId,
    title: 'Plan',
    content: 'Steps',
    planFilePath: '/tmp/plan.md',
    status: 'pending'
  }
}

test('reuseEqualMap returns previous reference when maps have identical entries', () => {
  const prev = new Map<string, string>([
    ['u1', 'normal'],
    ['u2', 'failed']
  ])
  const same = new Map<string, string>([
    ['u1', 'normal'],
    ['u2', 'failed']
  ])

  assert.equal(reuseEqualMap(null, prev), prev)
  assert.equal(reuseEqualMap(prev, prev), prev)
  assert.equal(reuseEqualMap(prev, same), prev)

  const emptyPrev = new Map<string, number>()
  const emptyNext = new Map<string, number>()
  assert.equal(reuseEqualMap(emptyPrev, emptyNext), emptyPrev)
})

test('reuseEqualMap returns next map on key, value, size, or Object.is differences', () => {
  const prev = new Map<string, unknown>([
    ['a', 1],
    ['b', undefined]
  ])
  const changedValue = new Map<string, unknown>([
    ['a', 2],
    ['b', undefined]
  ])
  const changedKeyWithUndefined = new Map<string, unknown>([
    ['a', 1],
    ['c', undefined]
  ])
  const grown = new Map<string, unknown>([
    ['a', 1],
    ['b', undefined],
    ['c', 3]
  ])
  const shrunk = new Map<string, unknown>([['a', 1]])

  assert.equal(reuseEqualMap(prev, changedValue), changedValue)
  assert.equal(reuseEqualMap(prev, changedKeyWithUndefined), changedKeyWithUndefined)
  assert.equal(reuseEqualMap(prev, grown), grown)
  assert.equal(reuseEqualMap(prev, shrunk), shrunk)

  const nanPrev = new Map<string, number>([['x', Number.NaN]])
  const nanNext = new Map<string, number>([['x', Number.NaN]])
  assert.equal(reuseEqualMap(nanPrev, nanNext), nanPrev)

  const posZero = new Map<string, number>([['z', 0]])
  const negZero = new Map<string, number>([['z', -0]])
  assert.equal(reuseEqualMap(posZero, negZero), negZero)
})

test('pruneVirtualRowHeights preserves reference when nothing is stale and prunes removed keys', () => {
  const empty: Record<string, number> = {}
  assert.equal(pruneVirtualRowHeights(empty, new Set(['a'])), empty)

  const heights: Record<string, number> = { a: 120, b: 180, c: 96 }
  const allValid = new Set(['a', 'b', 'c', 'd'])
  assert.equal(pruneVirtualRowHeights(heights, allValid), heights)

  const pruned = pruneVirtualRowHeights(heights, new Set(['a', 'c']))
  assert.notEqual(pruned, heights)
  assert.deepEqual(pruned, { a: 120, c: 96 })

  const cleared = pruneVirtualRowHeights(heights, new Set())
  assert.deepEqual(cleared, {})
})

test('pruneVirtualRowHeights caps retained entries to the most recent keys when maxEntries is exceeded', () => {
  const heights: Record<string, number> = { r1: 100, r2: 110, r3: 120, r4: 130 }
  const validKeys = new Set(['r1', 'r2', 'r3', 'r4'])

  assert.equal(pruneVirtualRowHeights(heights, validKeys, 4), heights)

  const capped = pruneVirtualRowHeights(heights, validKeys, 2)
  assert.deepEqual(capped, { r3: 120, r4: 130 })
})

test('mergeVirtualRowHeights avoids allocations on no-op flushes and prunes stale keys atomically', () => {
  const base: Record<string, number> = { g1: 100, g2: 140 }
  const valid = new Set(['g1', 'g2'])

  assert.equal(mergeVirtualRowHeights(base, { g2: 140, dropped: 99 }, valid), base)

  const updated = mergeVirtualRowHeights(
    { g1: 100, stale: 80 },
    { g2: 150, ghost: 70 },
    new Set(['g1', 'g2'])
  )
  assert.deepEqual(updated, { g1: 100, g2: 150 })
})

test('shallowEqualStringArray and sameReferenceItems compare arrays by element identity', () => {
  const arr = ['a', 'b']
  assert.equal(shallowEqualStringArray(arr, arr), true)
  assert.equal(shallowEqualStringArray(arr, ['a', 'b']), true)
  assert.equal(shallowEqualStringArray(arr, ['a', 'c']), false)
  assert.equal(shallowEqualStringArray(arr, ['a']), false)

  const itemA = userMsg('u1')
  const itemB = assistantMsg('a1')
  assert.equal(sameReferenceItems([itemA, itemB], [itemA, itemB]), true)
  assert.equal(sameReferenceItems([itemA], [userMsg('u1')]), false)
})

test('sameRenderGroup matches rebuilt group wrappers when underlying items are unchanged', () => {
  const msg = assistantMsg('a1', 'hello')
  const singleA: RenderGroup = { kind: 'single', key: 'a1', item: msg }
  const singleB: RenderGroup = { kind: 'single', key: 'a1', item: msg }
  const singleChanged: RenderGroup = {
    kind: 'single',
    key: 'a1',
    item: assistantMsg('a1', 'hello world')
  }
  assert.equal(sameRenderGroup(singleA, singleB), true)
  assert.equal(sameRenderGroup(singleA, singleChanged), false)

  const t1 = toolMsg('t1')
  const t2 = toolMsg('t2')
  const toolGroupA: RenderGroup = { kind: 'tool-group', key: 't1', items: [t1, t2] }
  const toolGroupB: RenderGroup = { kind: 'tool-group', key: 't1', items: [t1, t2] }
  const toolGroupChanged: RenderGroup = {
    kind: 'tool-group',
    key: 't1',
    items: [t1, toolMsg('t2')]
  }
  assert.equal(sameRenderGroup(toolGroupA, toolGroupB), true)
  assert.equal(sameRenderGroup(toolGroupA, toolGroupChanged), false)

  const procA: RenderGroup = {
    kind: 'processing-group',
    key: 'processing-1',
    items: [t1],
    startedAtMs: 100,
    completedAtMs: 200,
    durationMs: 100
  }
  const procB: RenderGroup = {
    kind: 'processing-group',
    key: 'processing-1',
    items: [t1],
    startedAtMs: 100,
    completedAtMs: 200,
    durationMs: 100
  }
  const procFailed: RenderGroup = { ...procB, failed: true }
  assert.equal(sameRenderGroup(procA, procB), true)
  assert.equal(sameRenderGroup(procA, procFailed), false)
})

test('reuseEqualIdSet and reuseEqualVisibleIdSet preserve references across unchanged row keys', () => {
  const prev = new Set(['g1', 'g2'])
  assert.equal(reuseEqualIdSet(prev, [{ id: 'g1' }, { id: 'g2' }]), prev)
  assert.equal(reuseEqualIdSet(prev, [{ id: 'g2' }, { id: 'g1' }]), prev)

  const next = reuseEqualIdSet(prev, [{ id: 'g1' }, { id: 'g2' }, { id: 'g3' }])
  assert.notEqual(next, prev)
  assert.deepEqual([...next], ['g1', 'g2', 'g3'])

  // Strictly idempotent even if transient duplicate IDs are present (prevents render loops).
  const dupItems = [{ id: 'dup' }, { id: 'dup' }]
  const afterFirstDup = reuseEqualIdSet(prev, dupItems)
  assert.deepEqual([...afterFirstDup], ['dup'])
  assert.equal(reuseEqualIdSet(afterFirstDup, dupItems), afterFirstDup)

  // Same-length duplicate input must still shrink a larger distinct set instead of falsely reusing it.
  const sameLenDup = reuseEqualIdSet(new Set(['g1', 'g2']), [{ id: 'g1' }, { id: 'g1' }])
  assert.deepEqual([...sameLenDup], ['g1'])

  const visPrev = new Set(['g1', 'g2'])
  assert.equal(
    reuseEqualVisibleIdSet(visPrev, [{ item: { id: 'g1' } }, { item: { id: 'g2' } }]),
    visPrev
  )
  const visNext = reuseEqualVisibleIdSet(visPrev, [{ item: { id: 'g2' } }, { item: { id: 'g3' } }])
  assert.notEqual(visNext, visPrev)
  assert.deepEqual([...visNext], ['g2', 'g3'])

  const dupVisible = [{ item: { id: 'dup' } }, { item: { id: 'dup' } }]
  const afterFirstDupVis = reuseEqualVisibleIdSet(visPrev, dupVisible)
  assert.deepEqual([...afterFirstDupVis], ['dup'])
  assert.equal(reuseEqualVisibleIdSet(afterFirstDupVis, dupVisible), afterFirstDupVis)
})

test('filterTranscriptMessages returns original messages array when no plan_review is hidden', () => {
  const plain: ChatItem[] = [userMsg('u1'), assistantMsg('a1')]
  assert.equal(
    filterTranscriptMessages(plain, () => false),
    plain
  )

  const withVisibleReview: ChatItem[] = [userMsg('u1'), planReviewMsg('p1', 'rev-1')]
  assert.equal(
    filterTranscriptMessages(withVisibleReview, () => true),
    withVisibleReview
  )

  const filtered = filterTranscriptMessages(withVisibleReview, (item) => item.reviewId !== 'rev-1')
  assert.notEqual(filtered, withVisibleReview)
  assert.deepEqual(
    filtered.map((item) => item.id),
    ['u1']
  )
})

test('transcript filtering checks each review once and keeps the visible row references', () => {
  const first = planReviewMsg('p1', 'visible-1')
  const last = planReviewMsg('p3', 'visible-2')
  const messages = [first, planReviewMsg('p2', 'hidden-1'), last, planReviewMsg('p4', 'hidden-2')]
  const checked: string[] = []
  const filtered = filterTranscriptMessages(messages, (review) => {
    checked.push(review.reviewId)
    return review.reviewId.startsWith('visible-')
  })

  assert.deepEqual(checked, ['visible-1', 'hidden-1', 'visible-2', 'hidden-2'])
  assert.equal(filtered.length, 2)
  assert.equal(filtered[0], first)
  assert.equal(filtered[1], last)
})

test('scroll marker helpers preserve identity while streaming the same message and detect turns', () => {
  const turn1: ChatItem[] = [userMsg('u1'), assistantMsg('a1', 'hel')]
  const turn1Delta: ChatItem[] = [turn1[0], assistantMsg('a1', 'hello')]
  const marker1 = messageScrollMarker(turn1)
  const markerDelta = messageScrollMarker(turn1Delta)
  assert.equal(reuseEqualScrollMarker(marker1, markerDelta), marker1)

  const turn2: ChatItem[] = [...turn1Delta, userMsg('u2', 'next')]
  const marker2 = messageScrollMarker(turn2)
  assert.equal(reuseEqualScrollMarker(marker1, marker2), marker2)

  assert.deepEqual(messageMarkerFollowInput(marker1, marker2, false), {
    stuckToBottom: false,
    replacedMessages: false,
    userSubmittedMessage: true
  })
})

test('failedUserMessageStates tracks run failures per user turn', () => {
  const messages: ChatItem[] = [
    userMsg('u1'),
    { id: 'r1', role: 'run', event: 'failed', runId: 'run-1', createdAt: '2026-01-01T00:00:00Z' },
    userMsg('u2'),
    assistantMsg('a2', 'ok')
  ]
  const states = failedUserMessageStates(messages)
  assert.equal(states.get('u1'), 'failed')
  assert.equal(states.get('u2'), 'normal')
})

test('resolveChatVirtualWindow keeps the last row mounted when stuck to the bottom', () => {
  const items = Array.from({ length: 60 }, (_, index) => ({ id: `row-${index}` }))
  const stuck = resolveChatVirtualWindow(items, {}, { scrollTop: 0, viewportHeight: 400 }, true)
  assert.equal(stuck.endIndex, items.length)
  assert.equal(stuck.items.at(-1)?.item.id, 'row-59')

  const scrolledUp = resolveChatVirtualWindow(
    items,
    {},
    { scrollTop: 0, viewportHeight: 400 },
    false
  )
  assert.equal(scrolledUp.startIndex, 0)
  assert.ok(scrolledUp.endIndex < items.length)
})

test('ChatMessageList uses a single shared ResizeObserver and memoized ChatVirtualRowShell', () => {
  const sourcePath = path.resolve(
    process.cwd(),
    'src/renderer/src/components/chat/ChatMessageList.tsx'
  )
  const source = readFileSync(sourcePath, 'utf8')

  assert.equal(
    source.includes('virtualRowObserversRef'),
    false,
    'per-row ResizeObserver map must not be reintroduced'
  )
  assert.match(source, /sharedRowObserverRef\s*=\s*useRef<ResizeObserver \| null>\(null\)/)
  assert.match(source, /observedRowElementsRef\s*=\s*useRef<Map<string, HTMLDivElement>>/)
  assert.match(source, /elementToGroupKeyRef\s*=\s*useRef<WeakMap<Element, string>>/)
  assert.match(source, /sharedRowObserverRef\.current\?\.unobserve\(/)
  assert.match(source, /sharedRowObserverRef\.current\?\.disconnect\(\)/)
  const shellSource = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/chat/ChatVirtualRowShell.tsx'),
    'utf8'
  )
  assert.match(shellSource, /export const ChatVirtualRowShell\s*=\s*memo\(/)
  const projection = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/features/chat/lib/chatTranscriptProjection.ts'),
    'utf8'
  )
  assert.match(projection, /reuseEqualMap/)
  assert.match(source, /pruneVirtualRowHeights/)

  const shellMatch = shellSource.match(
    /export const ChatVirtualRowShell\s*=\s*memo\([\s\S]*?chatVirtualRowShellPropsEqual\)/
  )
  assert.ok(shellMatch, 'ChatVirtualRowShell memo definition must exist')
  assert.equal(
    shellMatch[0].includes('useUiLanguage'),
    false,
    'ChatVirtualRowShell must not subscribe redundantly to useUiLanguage'
  )
})
