import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  computeOverlayThumbGeometry,
  shouldSkipOverlayScrollbar
} from '../src/renderer/src/lib/overlayScrollbar'

test('base.css hides native scrollbar layout slots globally', () => {
  const css = readFileSync('src/renderer/src/assets/base.css', 'utf8')
  assert.match(css, /scrollbar-width:\s*none/)
  assert.match(css, /::-webkit-scrollbar\s*\{[^}]*width:\s*0/)
  assert.match(css, /::-webkit-scrollbar\s*\{[^}]*display:\s*none/)
  assert.doesNotMatch(css, /width:\s*12px/)
})

test('computeOverlayThumbGeometry returns null when content does not overflow', () => {
  assert.equal(
    computeOverlayThumbGeometry({
      scrollPos: 0,
      scrollSize: 400,
      clientSize: 400,
      trackStart: 10,
      trackLength: 394
    }),
    null
  )
})

test('computeOverlayThumbGeometry computes proportional thumb size and end offset', () => {
  const top = computeOverlayThumbGeometry({
    scrollPos: 0,
    scrollSize: 1000,
    clientSize: 250,
    trackStart: 20,
    trackLength: 200
  })
  assert.deepEqual(top, {
    offset: 20,
    size: 50,
    maxScroll: 750,
    scrollableTrack: 150
  })

  const bottom = computeOverlayThumbGeometry({
    scrollPos: 750,
    scrollSize: 1000,
    clientSize: 250,
    trackStart: 20,
    trackLength: 200
  })
  assert.deepEqual(bottom, {
    offset: 170,
    size: 50,
    maxScroll: 750,
    scrollableTrack: 150
  })
})

test('computeOverlayThumbGeometry enforces minimum thumb size for very tall content', () => {
  const geometry = computeOverlayThumbGeometry({
    scrollPos: 5000,
    scrollSize: 100000,
    clientSize: 200,
    trackStart: 0,
    trackLength: 200
  })
  assert.ok(geometry)
  assert.equal(geometry.size, 28)
  assert.equal(geometry.scrollableTrack, 172)
  assert.ok(geometry.offset >= 0 && geometry.offset + geometry.size <= 200)
})

test('shouldSkipOverlayScrollbar skips OverlayScroll, xterm, tablists, and opt-out containers', () => {
  const mockEl = (
    dataset: Record<string, string>,
    role: string | null = null,
    inXterm = false
  ): HTMLElement =>
    ({
      dataset,
      getAttribute: (name: string) => (name === 'role' ? role : null),
      closest: (selector: string) => (selector === '.xterm' && inXterm ? ({} as Element) : null)
    }) as unknown as HTMLElement

  assert.equal(shouldSkipOverlayScrollbar(mockEl({ phiOverlayScroll: 'true' })), true)
  assert.equal(shouldSkipOverlayScrollbar(mockEl({ phiNoOverlayScrollbar: 'true' })), true)
  assert.equal(shouldSkipOverlayScrollbar(mockEl({}, 'tablist')), true)
  assert.equal(shouldSkipOverlayScrollbar(mockEl({}, null, true)), true)
  assert.equal(shouldSkipOverlayScrollbar(mockEl({})), false)
})
