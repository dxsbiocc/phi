import assert from 'node:assert/strict'
import test from 'node:test'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { startHorizontalResizeDrag } from '../src/renderer/src/lib/horizontalResizeDrag'

type ListenerMap = Map<string, Set<EventListener>>

function installResizeDomHarness(): {
  emitDocument: (type: string, event?: Record<string, unknown>) => void
  emitWindow: (type: string) => void
  flushRaf: () => void
  pendingRafCount: () => number
  docListeners: ListenerMap
  winListeners: ListenerMap
  bodyStyle: { cursor: string; userSelect: string }
  restore: () => void
} {
  const prevDocument = globalThis.document
  const prevWindow = globalThis.window
  const docListeners: ListenerMap = new Map()
  const winListeners: ListenerMap = new Map()
  const bodyStyle = { cursor: 'default', userSelect: 'auto' }
  let nextRafId = 1
  const rafQueue = new Map<number, FrameRequestCallback>()

  const add = (map: ListenerMap, type: string, listener: EventListener): void => {
    let set = map.get(type)
    if (!set) {
      set = new Set()
      map.set(type, set)
    }
    set.add(listener)
  }
  const remove = (map: ListenerMap, type: string, listener: EventListener): void => {
    map.get(type)?.delete(listener)
  }

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      body: { style: bodyStyle },
      addEventListener: (type: string, listener: EventListener) =>
        add(docListeners, type, listener),
      removeEventListener: (type: string, listener: EventListener) =>
        remove(docListeners, type, listener)
    }
  })

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener: (type: string, listener: EventListener) =>
        add(winListeners, type, listener),
      removeEventListener: (type: string, listener: EventListener) =>
        remove(winListeners, type, listener),
      requestAnimationFrame: (cb: FrameRequestCallback): number => {
        const id = nextRafId++
        rafQueue.set(id, cb)
        return id
      },
      cancelAnimationFrame: (id: number): void => {
        rafQueue.delete(id)
      }
    }
  })

  return {
    emitDocument: (type, event = {}) => {
      for (const listener of [...(docListeners.get(type) ?? [])]) {
        listener(event as unknown as Event)
      }
    },
    emitWindow: (type) => {
      for (const listener of [...(winListeners.get(type) ?? [])]) {
        listener({} as Event)
      }
    },
    flushRaf: () => {
      const entries = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, cb] of entries) cb(16)
    },
    pendingRafCount: () => rafQueue.size,
    docListeners,
    winListeners,
    bodyStyle,
    restore: () => {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDocument })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow })
    }
  }
}

test('startHorizontalResizeDrag coalesces mousemove per frame, deduplicates pixels, and flushes on mouseup', () => {
  const dom = installResizeDomHarness()
  try {
    const updates: number[] = []
    let prevented = false
    startHorizontalResizeDrag({
      event: {
        clientX: 300,
        preventDefault: () => {
          prevented = true
        }
      } as unknown as ReactMouseEvent<HTMLElement>,
      initialWidth: 260,
      computeWidth: (clientX, startX) => 260 + (clientX - startX),
      onWidthChange: (width) => updates.push(width)
    })

    assert.equal(prevented, true)
    assert.equal(dom.bodyStyle.cursor, 'col-resize')
    assert.equal(dom.bodyStyle.userSelect, 'none')

    // Multiple mousemove events in one frame coalesce to a single rAF commit.
    dom.emitDocument('mousemove', { clientX: 310 })
    dom.emitDocument('mousemove', { clientX: 325 })
    dom.emitDocument('mousemove', { clientX: 340 })
    assert.equal(updates.length, 0)
    assert.equal(dom.pendingRafCount(), 1)

    dom.flushRaf()
    assert.deepEqual(updates, [300])

    // Same rounded width does not trigger a redundant commit.
    dom.emitDocument('mousemove', { clientX: 340.2 })
    dom.flushRaf()
    assert.deepEqual(updates, [300])

    // mouseup flushes the pending final move and restores body styles & listeners.
    dom.emitDocument('mousemove', { clientX: 355 })
    dom.emitDocument('mouseup')
    assert.deepEqual(updates, [300, 315])
    assert.equal(dom.pendingRafCount(), 0)
    assert.equal(dom.bodyStyle.cursor, 'default')
    assert.equal(dom.bodyStyle.userSelect, 'auto')
    assert.equal(dom.docListeners.get('mousemove')?.size ?? 0, 0)
    assert.equal(dom.winListeners.get('blur')?.size ?? 0, 0)
  } finally {
    dom.restore()
  }
})

test('startHorizontalResizeDrag cleans up without leaking on window blur or cancel', () => {
  const dom = installResizeDomHarness()
  try {
    const updates: number[] = []
    startHorizontalResizeDrag({
      event: {
        clientX: 200,
        preventDefault: () => {}
      } as unknown as ReactMouseEvent<HTMLElement>,
      initialWidth: 260,
      computeWidth: (clientX, startX) => 260 + (clientX - startX),
      onWidthChange: (width) => updates.push(width)
    })

    dom.emitDocument('mousemove', { clientX: 240 })
    dom.emitWindow('blur')
    assert.deepEqual(updates, [])
    assert.equal(dom.pendingRafCount(), 0)
    assert.equal(dom.bodyStyle.cursor, 'default')
    assert.equal(dom.docListeners.get('mousemove')?.size ?? 0, 0)

    const cancel = startHorizontalResizeDrag({
      event: {
        clientX: 200,
        preventDefault: () => {}
      } as unknown as ReactMouseEvent<HTMLElement>,
      initialWidth: 260,
      computeWidth: (clientX, startX) => 260 + (clientX - startX),
      onWidthChange: (width) => updates.push(width)
    })
    dom.emitDocument('mousemove', { clientX: 250 })
    cancel()
    assert.deepEqual(updates, [])
    assert.equal(dom.pendingRafCount(), 0)
    assert.equal(dom.bodyStyle.cursor, 'default')
  } finally {
    dom.restore()
  }
})
