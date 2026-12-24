import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ANIMATED_LIST_FADE_MASK,
  computeRowRevealState,
  hasAnimatedRowMutation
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

test('hasAnimatedRowMutation ignores non-row DOM ticks and catches row additions/removals', () => {
  const textNode = { nodeType: 3 } as unknown as Node
  const badgeNode = {
    nodeType: 1,
    dataset: {},
    querySelector: () => null
  } as unknown as Node
  const rowNode = {
    nodeType: 1,
    dataset: { phiAnimatedRow: 'true' },
    querySelector: () => null
  } as unknown as Node
  const collapseWrapper = {
    nodeType: 1,
    dataset: {},
    querySelector: () => rowNode
  } as unknown as Node

  const makeRecord = (added: Node[], removed: Node[] = []): MutationRecord =>
    ({ addedNodes: added, removedNodes: removed }) as unknown as MutationRecord

  assert.equal(hasAnimatedRowMutation([makeRecord([textNode, badgeNode])]), false)
  assert.equal(hasAnimatedRowMutation([makeRecord([rowNode])]), true)
  assert.equal(hasAnimatedRowMutation([makeRecord([], [collapseWrapper])]), true)
})

test('ANIMATED_LIST_FADE_MASK builds a smootherstep linear-gradient driven by fade custom properties', () => {
  assert.match(ANIMATED_LIST_FADE_MASK, /^linear-gradient\(to bottom,/)
  assert.match(ANIMATED_LIST_FADE_MASK, /--al-fade-top/)
  assert.match(ANIMATED_LIST_FADE_MASK, /--al-fade-bottom/)
})
