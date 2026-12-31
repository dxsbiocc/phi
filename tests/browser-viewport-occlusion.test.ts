import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowserRendererBridge, BrowserViewport } from '../src/shared/browserTypes'
import {
  browserViewportBlockedByOverlayRects,
  browserViewportRectsOverlap,
  createBrowserViewportScheduler,
  hasVisibleBlockingDialog
} from '../src/renderer/src/features/browser/hooks/useBrowserViewport'

const viewport: BrowserViewport = { x: 900, y: 80, width: 340, height: 500 }

test('a popover in another workbench slot does not hide the browser viewport unless overlapping', () => {
  const terminalMenuPaper = { x: 920, y: 620, width: 210, height: 84 }
  const browserMenuPaper = { x: 910, y: 40, width: 210, height: 92 }

  assert.equal(browserViewportBlockedByOverlayRects(viewport, false, [terminalMenuPaper]), false)
  assert.equal(browserViewportBlockedByOverlayRects(viewport, false, [browserMenuPaper]), true)
  assert.equal(browserViewportBlockedByOverlayRects(viewport, true, []), true)
})

test('a left sidebar preview does not block a separate browser viewport', () => {
  assert.equal(
    browserViewportRectsOverlap(viewport, { x: 48, y: 90, width: 280, height: 180 }),
    false
  )
})

test('a preview blocks only positive-area intersections with browser content', () => {
  assert.equal(
    browserViewportRectsOverlap(viewport, { x: 880, y: 90, width: 280, height: 180 }),
    true
  )
  assert.equal(
    browserViewportRectsOverlap(viewport, { x: 900, y: 0, width: 280, height: 80 }),
    false
  )
  assert.equal(
    browserViewportRectsOverlap(viewport, { x: 620, y: 90, width: 280, height: 180 }),
    false
  )
  assert.equal(
    browserViewportRectsOverlap(viewport, { x: 900, y: 700, width: 280, height: 180 }),
    false
  )
  assert.equal(
    browserViewportRectsOverlap(viewport, { x: 900, y: 90, width: 0, height: 180 }),
    false
  )
})

test('a queued browser frame rechecks a preview that moved before delivery', () => {
  let preview = { x: 48, y: 90, width: 280, height: 180 }
  const updates: Array<BrowserViewport | null> = []
  const frames = new Map<number, (time: number) => void>()
  let nextId = 0
  const bridge: BrowserRendererBridge = {
    snapshot: async () => {
      throw new Error('not used')
    },
    execute: async () => {
      throw new Error('not used')
    },
    onEvent: () => () => undefined,
    setViewport: async (request) => {
      updates.push(request.viewport)
    }
  }
  const applied: Array<BrowserViewport | null> = []
  const scheduler = createBrowserViewportScheduler({
    bridge,
    sessionId: 'session',
    sessionGeneration: 1,
    tabId: 'tab',
    getRect: () => (browserViewportRectsOverlap(viewport, preview) ? null : viewport),
    requestFrame: (callback) => {
      frames.set(++nextId, callback)
      return nextId
    },
    cancelFrame: (id) => frames.delete(id),
    onViewportApplied: (nextViewport) => {
      applied.push(nextViewport)
    }
  })
  const runFrame = (): void => {
    const entry = frames.entries().next().value
    assert.ok(entry)
    frames.delete(entry[0])
    entry[1](0)
  }

  scheduler.schedule()
  preview = { ...preview, x: 880 }
  runFrame()
  assert.deepEqual(updates, [null])

  scheduler.schedule()
  preview = { ...preview, x: 48 }
  runFrame()
  assert.deepEqual(updates, [null, viewport])

  scheduler.schedule()
  scheduler.dispose()
  assert.equal(frames.size, 0)
  assert.deepEqual(updates, [null, viewport, null])
})

test('keepMounted hidden dialogs do not occlude the native browser viewport', () => {
  type FakeEl = {
    classList: { contains: (cls: string) => boolean }
    hasAttribute: (name: string) => boolean
    getAttribute: (name: string) => string | null
    closest: (selector: string) => Element | null
    getBoundingClientRect: () => { width: number; height: number }
    __style: { display: string; visibility: string; opacity: string }
  }
  const makeEl = (opts: {
    classes?: string[]
    ariaHidden?: string | null
    hidden?: boolean
    closestHidden?: boolean
    display?: string
    visibility?: string
    width?: number
    height?: number
  }): FakeEl => ({
    classList: { contains: (cls) => (opts.classes ?? []).includes(cls) },
    hasAttribute: (name) => name === 'hidden' && Boolean(opts.hidden),
    getAttribute: (name) => (name === 'aria-hidden' ? (opts.ariaHidden ?? null) : null),
    closest: () => (opts.closestHidden ? ({} as Element) : null),
    getBoundingClientRect: () => ({ width: opts.width ?? 800, height: opts.height ?? 600 }),
    __style: {
      display: opts.display ?? 'block',
      visibility: opts.visibility ?? 'visible',
      opacity: '1'
    }
  })

  const prevWindow = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = {
    getComputedStyle: (el: FakeEl) => el.__style
  }
  try {
    const closedKeepMountedRoot = makeEl({
      classes: ['MuiDialog-root', 'MuiModal-root', 'MuiModal-hidden'],
      visibility: 'hidden'
    })
    const closedKeepMountedPaper = makeEl({
      closestHidden: true,
      visibility: 'hidden'
    })
    assert.equal(
      hasVisibleBlockingDialog({
        querySelectorAll: () =>
          [closedKeepMountedRoot, closedKeepMountedPaper] as unknown as NodeListOf<Element>
      }),
      false
    )

    const openDialogRoot = makeEl({
      classes: ['MuiDialog-root', 'MuiModal-root'],
      visibility: 'visible'
    })
    assert.equal(
      hasVisibleBlockingDialog({
        querySelectorAll: () =>
          [closedKeepMountedRoot, openDialogRoot] as unknown as NodeListOf<Element>
      }),
      true
    )
  } finally {
    ;(globalThis as { window?: unknown }).window = prevWindow
  }
})

test('viewport scheduler ignores stale out-of-order setViewport resolutions and supports cancelPending', async () => {
  const pending: Array<{ viewport: BrowserViewport | null; resolve: () => void }> = []
  const frames = new Map<number, (time: number) => void>()
  let nextId = 0
  const bridge: BrowserRendererBridge = {
    snapshot: async () => {
      throw new Error('not used')
    },
    execute: async () => {
      throw new Error('not used')
    },
    onEvent: () => () => undefined,
    setViewport: (request) =>
      new Promise<void>((resolve) => {
        pending.push({ viewport: request.viewport, resolve })
      })
  }
  const applied: Array<BrowserViewport | null> = []
  const scheduler = createBrowserViewportScheduler({
    bridge,
    sessionId: 'session',
    sessionGeneration: 1,
    tabId: 'tab',
    getRect: () => viewport,
    requestFrame: (callback) => {
      frames.set(++nextId, callback)
      return nextId
    },
    cancelFrame: (id) => frames.delete(id),
    onViewportApplied: (nextViewport) => {
      applied.push(nextViewport)
    }
  })

  scheduler.schedule()
  scheduler.cancelPending()
  assert.equal(frames.size, 0)
  assert.equal(pending.length, 0)

  // First send(null) via hide(), then schedule() + runFrame() to send(viewport).
  scheduler.hide()
  scheduler.schedule()
  const entry = frames.entries().next().value
  assert.ok(entry)
  frames.delete(entry[0])
  entry[1](0)
  assert.equal(pending.length, 2)

  // Resolve the newer viewport request first, then the stale hide request.
  pending[1]!.resolve()
  await Promise.resolve()
  pending[0]!.resolve()
  await Promise.resolve()

  assert.deepEqual(applied, [viewport])
  scheduler.dispose()
})
