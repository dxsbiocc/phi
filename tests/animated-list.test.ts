import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  ANIMATED_LIST_FADE_MASK,
  ANIMATED_LIST_VIEWPORT_SX,
  computeRowRevealState,
  computeScrollGuardInterval,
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
