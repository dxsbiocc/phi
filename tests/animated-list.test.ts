import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  ANIMATED_LIST_FADE_MASK,
  ANIMATED_LIST_VIEWPORT_SX,
  computeRowRevealState,
  computeScrollGuardInterval,
  createAnimatedListEngine,
  findVisibleRowRange,
  hasAnimatedRowMutation,
  offsetTopRelativeTo
} from '../src/renderer/src/lib/useAnimatedList'

test('computeRowRevealState classifies visible, above, and below rows accurately', () => {
  const pop = { mode: 'pop' as const, animateOnce: false, seen: false }

  assert.equal(computeRowRevealState([0, 40], 0, 300, pop), 'in')
  assert.equal(computeRowRevealState([280, 40], 0, 300, pop), 'in')
  assert.equal(computeRowRevealState([295, 40], 0, 300, pop), 'below')
  assert.equal(computeRowRevealState([0, 40], 35, 300, pop), 'above')

  // animateOnce keeps previously seen rows visible even after scrolling away.
  assert.equal(
    computeRowRevealState([0, 40], 200, 300, { mode: 'pop', animateOnce: true, seen: true }),
    'in'
  )
  // mode === 'none' always resolves to 'in'.
  assert.equal(
    computeRowRevealState([900, 40], 0, 300, { mode: 'none', animateOnce: false, seen: false }),
    'in'
  )
})

test('findVisibleRowRange locates intersecting slice in O(log N) across large sorted lists', () => {
  const boxes: Array<[number, number]> = Array.from({ length: 1000 }, (_, i) => [i * 50, 40])

  assert.deepEqual(findVisibleRowRange(boxes, 0, 200), [0, 3])
  assert.deepEqual(findVisibleRowRange(boxes, 25000, 200), [500, 503])
  assert.deepEqual(findVisibleRowRange(boxes, 49900, 200), [998, 999])
  assert.deepEqual(findVisibleRowRange(boxes, 60000, 200), [0, -1])
  assert.deepEqual(findVisibleRowRange([], 0, 200), [0, -1])
  assert.deepEqual(findVisibleRowRange(boxes, 0, 0), [0, -1])
})

test('computeScrollGuardInterval covers 100% of scroll positions including <25% partial-overlap rows and invalidates on crossing', () => {
  const n = 100
  const tops = new Float64Array(n)
  const heights = new Float64Array(n)
  const boxes: Array<[number, number]> = []
  for (let i = 0; i < n; i += 1) {
    tops[i] = i * 48
    heights[i] = 40
    boxes.push([tops[i], heights[i]])
  }
  const viewHeight = 240

  const snapshotAt = (s: number): string =>
    boxes
      .map((box) =>
        computeRowRevealState(box, s, viewHeight, {
          mode: 'pop',
          animateOnce: false,
          seen: false
        })
      )
      .join(',')

  // Sweep every 2px across 400px (covering full, partial <25%, and gap alignments).
  for (let scrollTop = 0; scrollTop <= 400; scrollTop += 2) {
    const visibleRange = findVisibleRowRange(boxes, scrollTop, viewHeight)
    const [minScroll, maxScroll] = computeScrollGuardInterval(
      tops,
      heights,
      n,
      visibleRange,
      scrollTop,
      viewHeight
    )
    assert.ok(
      minScroll <= scrollTop && scrollTop <= maxScroll,
      `Expected valid guard at scrollTop=${scrollTop}, got [${minScroll}, ${maxScroll}]`
    )
    const baseline = snapshotAt(scrollTop)
    assert.equal(snapshotAt(minScroll), baseline)
    assert.equal(snapshotAt(maxScroll), baseline)
    assert.notEqual(snapshotAt(maxScroll + 0.01), baseline)
  }
})

test('offsetTopRelativeTo resolves positioned viewport and shared offsetParent in O(1) without getBoundingClientRect', () => {
  let rectCalls = 0
  const getRectTop = (): number => {
    rectCalls += 1
    return 0
  }

  const sharedParent = {} as HTMLElement
  const viewport = { offsetParent: sharedParent, offsetTop: 64, scrollTop: 120 } as HTMLElement
  const directChild = { offsetParent: viewport, offsetTop: 180 } as HTMLElement
  const siblingOffsetChild = { offsetParent: sharedParent, offsetTop: 264 } as HTMLElement

  assert.equal(offsetTopRelativeTo(directChild, viewport, sharedParent, 64, getRectTop), 180)
  assert.equal(offsetTopRelativeTo(siblingOffsetChild, viewport, sharedParent, 64, getRectTop), 200)

  const nestedScroller = { offsetParent: viewport, offsetTop: 220, scrollTop: 450 } as HTMLElement
  const nestedScrolledRow = { offsetParent: nestedScroller, offsetTop: 548 } as HTMLElement
  assert.equal(
    offsetTopRelativeTo(nestedScrolledRow, viewport, sharedParent, 64, getRectTop),
    220 + 548 - 450
  )
  assert.equal(rectCalls, 0)
})

test('hasAnimatedRowMutation ignores non-row leaf ticks without querySelector and catches row additions/removals', () => {
  let leafQueryCalls = 0
  const textNode = { nodeType: 3 } as unknown as Node
  const leafBadgeNode = {
    nodeType: 1,
    childElementCount: 0,
    dataset: {},
    querySelector: () => {
      leafQueryCalls += 1
      return null
    }
  } as unknown as Node
  const nonRowContainerNode = {
    nodeType: 1,
    childElementCount: 2,
    dataset: {},
    querySelector: () => null
  } as unknown as Node
  const rowNode = {
    nodeType: 1,
    childElementCount: 1,
    dataset: { phiAnimatedRow: 'true' },
    querySelector: () => null
  } as unknown as Node
  const collapseWrapper = {
    nodeType: 1,
    childElementCount: 1,
    dataset: {},
    querySelector: () => rowNode
  } as unknown as Node

  const makeRecord = (added: Node[], removed: Node[] = []): MutationRecord =>
    ({ addedNodes: added, removedNodes: removed }) as unknown as MutationRecord

  assert.equal(
    hasAnimatedRowMutation([makeRecord([textNode, leafBadgeNode, nonRowContainerNode])]),
    false
  )
  assert.equal(leafQueryCalls, 0)
  assert.equal(hasAnimatedRowMutation([makeRecord([rowNode])]), true)
  assert.equal(hasAnimatedRowMutation([makeRecord([], [collapseWrapper])]), true)
})

test('ANIMATED_LIST_FADE_MASK and ANIMATED_LIST_VIEWPORT_SX expose shared mask and pre-paint rule', () => {
  assert.match(ANIMATED_LIST_FADE_MASK, /^linear-gradient\(to bottom,/)
  assert.match(ANIMATED_LIST_FADE_MASK, /--al-fade-top/)
  assert.match(ANIMATED_LIST_FADE_MASK, /--al-fade-bottom/)
  assert.deepEqual(
    ANIMATED_LIST_VIEWPORT_SX['& [data-phi-animated-row="true"]:not([data-al-state])'],
    {
      opacity: 0
    }
  )
})

test('animated list panels gate observer allocation with enabled and avoid nested animation conflicts', () => {
  const accordionSource = readFileSync(
    'src/renderer/src/components/SidebarAccordionGroup.tsx',
    'utf8'
  )
  const jobGroupSource = readFileSync('src/renderer/src/components/BackgroundJobGroup.tsx', 'utf8')
  const jobsSource = readFileSync('src/renderer/src/features/jobs/BackgroundJobsPanel.tsx', 'utf8')
  const messagesSource = readFileSync(
    'src/renderer/src/features/messages/MessagesPanel.tsx',
    'utf8'
  )
  const scrollUnrollSource = readFileSync(
    'src/renderer/src/components/ScrollUnrollTransition.tsx',
    'utf8'
  )

  assert.match(
    accordionSource,
    /enabled:\s*selfScrollAnimated\s*&&\s*expanded\s*&&\s*!animatedListDisabled/
  )
  assert.match(
    jobGroupSource,
    /enabled:\s*selfScrollAnimated\s*&&\s*expanded\s*&&\s*!animatedListDisabled/
  )
  assert.match(jobsSource, /const listViewActive = visible && !selected/)
  assert.match(jobsSource, /animatedListDisabled=\{!listViewActive\}/)
  assert.doesNotMatch(jobsSource, /AnimatedListItem/)
  assert.match(messagesSource, /enabled:\s*visible\s*&&\s*visibleMessages\.length\s*>\s*0/)

  // ScrollUnrollTransition uses compositor-only clip-path/transform/opacity without layout height keyframes.
  assert.doesNotMatch(scrollUnrollSource, /paddingTop:\s*'0px'|willChange:\s*'height/)
  assert.match(scrollUnrollSource, /clipPath:/)

  // ProjectFileTree disables animated list row hiding during virtualization and uses animateOnce.
  const fileTreeSource = readFileSync(
    'src/renderer/src/features/file-preview/components/ProjectFileTree.tsx',
    'utf8'
  )
  assert.match(fileTreeSource, /const fileTreeAnimationEnabled = !virtualWindowIndex\.enabled/)
  assert.match(fileTreeSource, /animateOnce:\s*true/)
  assert.match(fileTreeSource, /enabled:\s*fileTreeAnimationEnabled/)

  // useAnimatedList never cancels revealRafOuter inside schedulePostPaintEntrance (preventing scroll starvation).
  const animatedListSource = readFileSync('src/renderer/src/lib/useAnimatedList.ts', 'utf8')
  const scheduleStart = animatedListSource.indexOf('function schedulePostPaintEntrance')
  const scheduleEnd = animatedListSource.indexOf('function stageRowsForEntrance', scheduleStart)
  const scheduleBlock = animatedListSource.slice(scheduleStart, scheduleEnd)
  assert.doesNotMatch(scheduleBlock, /cancelScheduledReveal/)
  assert.match(scheduleBlock, /if \(state\.revealRafOuter !== 0\) return/)
})

test('createAnimatedListEngine with animateOnce keeps scroll guard anchored to viewport rather than seen rows', () => {
  const rafQueue = new Map<number, FrameRequestCallback>()
  let nextRafId = 1
  const prevWindow = globalThis.window
  const listeners = new Map<string, Set<() => void>>()

  type FakeRow = {
    isConnected: boolean
    offsetParent: unknown
    offsetTop: number
    offsetHeight: number
    dataset: Record<string, string | undefined>
    style: {
      opacity: string
      transform: string
      transition: string
      transitionDelay: string
    }
  }

  const rows: FakeRow[] = []
  const viewport = {
    scrollTop: 0,
    clientHeight: 160,
    get scrollHeight() {
      return rows.length * 32
    },
    offsetParent: null,
    offsetTop: 0,
    style: {
      maskImage: '',
      webkitMaskImage: '',
      setProperty: () => undefined
    },
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => rows,
    addEventListener: (event: string, fn: () => void) => {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(fn)
    },
    removeEventListener: (event: string, fn: () => void) => {
      listeners.get(event)?.delete(fn)
    }
  }

  const makeRow = (index: number): FakeRow => ({
    isConnected: true,
    offsetParent: viewport,
    offsetTop: index * 32,
    offsetHeight: 32,
    dataset: {},
    style: { opacity: '', transform: '', transition: '', transitionDelay: '' }
  })

  for (let i = 0; i < 30; i += 1) rows.push(makeRow(i))

  const flushRaf = (): void => {
    const batch = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, cb] of batch) cb(16)
  }

  const dispatchScroll = (nextScrollTop: number): void => {
    viewport.scrollTop = nextScrollTop
    for (const fn of listeners.get('scroll') ?? []) fn()
    flushRaf()
  }

  ;(globalThis as unknown as { window: unknown }).window = {
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id)
    },
    matchMedia: () => ({ matches: false })
  }

  try {
    const engine = createAnimatedListEngine(viewport as unknown as HTMLElement, null, {
      current: {
        animation: 'pop',
        stagger: 0.016,
        maxStaggerIndex: 8,
        animateOnce: true,
        fadeSize: 36,
        disabled: false
      }
    })

    // 1. Initial entrance at scrollTop=0 reveals rows 0..4 and marks them as seen.
    flushRaf()
    assert.equal(rows[0].dataset.alState, 'in')
    assert.equal(rows[0].style.opacity, '')
    assert.equal(rows[17].dataset.alState, 'below')
    assert.equal(rows[17].style.opacity, '0')

    // 2. Jump down to rows 20..24 (auto-reveal deep folder) and run full reconcile.
    viewport.scrollTop = 640
    engine.sync(false)
    flushRaf()
    assert.equal(rows[20].dataset.alState, 'in')
    assert.equal(rows[21].dataset.alState, 'in')
    // Rows 15..19 above the deep target are still unseen ('above').
    assert.equal(rows[17].dataset.alState, 'above')
    assert.equal(rows[17].style.opacity, '0')

    // 3. Scroll up into rows 15..19 (strictly between seen row 0 and seen row 20).
    // Previously, visibleRange=[0,24] widened the scroll guard across [58,650], skipping revealRows.
    dispatchScroll(480)
    for (let i = 15; i <= 19; i += 1) {
      assert.equal(rows[i].dataset.alState, 'in', `row ${i} should be revealed after scrolling up`)
      assert.equal(rows[i].style.opacity, '', `row ${i} opacity should be cleared`)
    }

    // 4. Insert a new unseen child row between previously seen rows 20 and 21 while scrolled away,
    //    then scroll back to row 20 and verify the inserted child row is revealed.
    viewport.scrollTop = 0
    const insertedChild = makeRow(21)
    rows.splice(21, 0, insertedChild)
    for (let i = 0; i < rows.length; i += 1) rows[i].offsetTop = i * 32
    engine.sync(false)
    flushRaf()
    assert.equal(insertedChild.dataset.alState, 'below')
    assert.equal(insertedChild.style.opacity, '0')

    dispatchScroll(640)
    assert.equal(insertedChild.dataset.alState, 'in')
    assert.equal(insertedChild.style.opacity, '')

    // 5. A hidden/collapsed row (offsetHeight=0, offsetTop=0) in the middle of the list
    //    must not break sorted binary-search bounds or prevent scrolling reveal of subsequent rows.
    const hiddenRow = makeRow(0)
    hiddenRow.offsetHeight = 0
    hiddenRow.offsetTop = 0
    rows.splice(10, 0, hiddenRow)
    viewport.scrollTop = 0
    engine.sync(false)
    flushRaf()
    dispatchScroll(700)
    assert.equal(rows[23].dataset.alState, 'in')
    assert.equal(rows[23].style.opacity, '')

    engine.dispose()
  } finally {
    ;(globalThis as unknown as { window: unknown }).window = prevWindow
  }
})
