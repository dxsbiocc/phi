/** Local production-math benchmark; no DOM, user data, or network.
 * node --import ./scripts/test-loader.mjs scripts/bench-measured-virtual-window.ts
 * Times include immutable measured record copy, actual geometry/win query, and
 * the original versus new reveal lookup for file trees. Cold order build is separate.
 */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import {
  createNotebookMeasuredVirtualWindowIndex,
  createNotebookVirtualRowOrder,
  createNotebookVirtualWindowIndex
} from '../src/renderer/src/features/analysis/lib/notebookVirtualization'
import {
  createFileTreeMeasuredVirtualWindowIndex,
  createFileTreeVirtualRowOrder,
  createFileTreeVirtualWindowIndex
} from '../src/renderer/src/lib/fileTreeVirtualization'
import {
  queryVirtualWindow,
  queryVirtualWindowGeometry
} from '../src/renderer/src/lib/virtualWindow'
import { fileTreeRevealGeometry } from '../src/renderer/src/features/file-preview/lib/fileTreeReveal'
import type { FileTreeRowDescriptor } from '../src/renderer/src/features/file-preview/lib/fileTreeRows'

function median(run: () => number): { ms: number; checksum: number } {
  const checksum = run()
  const samples = Array.from({ length: 5 }, () => {
    const start = performance.now()
    assert.equal(run(), checksum)
    return performance.now() - start
  }).sort((a, b) => a - b)
  return { ms: samples[2], checksum }
}

for (const [size, measured] of [
  [100_000, 128],
  [100_000, 1000],
  [100_000, 10_000],
  [100_000, 50_000]
] as const) {
  const items = Array.from({ length: size }, (_, i) => ({ id: 'cell-' + i }))
  const initial = Object.fromEntries(
    Array.from({ length: measured }, (_, i) => [
      items[Math.floor((i * size) / measured)].id,
      48 + ((i * 271) % 1000)
    ])
  )
  const updates = Array.from({ length: 100 }, (_, i) => ({
    id: items[Math.floor((((i * 71) % measured) * size) / measured)].id,
    height: 100 + i,
    viewport: { scrollTop: Math.floor((i * size * 220) / 100), viewportHeight: 700 }
  }))
  const coldStart = performance.now()
  const order = createNotebookVirtualRowOrder(items)
  const coldMs = performance.now() - coldStart
  const old = median(() => {
    let heights = initial
    let sum = 0
    for (const update of updates) {
      heights = { ...heights, [update.id]: update.height }
      const window = queryVirtualWindow(
        createNotebookVirtualWindowIndex(items, heights),
        update.viewport
      )
      sum += window.totalHeight + window.startIndex + window.endIndex
    }
    return sum
  })
  const next = median(() => {
    let heights = initial
    let sum = 0
    for (const update of updates) {
      heights = { ...heights, [update.id]: update.height }
      const index = createNotebookMeasuredVirtualWindowIndex(order, heights, {}, measured)
      const window = queryVirtualWindowGeometry(index, update.viewport, index.offsetAt)
      sum += window.totalHeight + window.startIndex + window.endIndex
    }
    return sum
  })
  assert.equal(old.checksum, next.checksum)
  console.log(
    JSON.stringify({
      feature: 'notebook',
      rows: size,
      measured,
      updates: updates.length,
      coldOrderMs: coldMs,
      denseMs: old.ms,
      compactMs: next.ms,
      speedup: old.ms / next.ms
    })
  )
}

for (const size of [2000, 10_000]) {
  const items = Array.from({ length: size }, (_, i) => {
    const path = '/workspace/dir' + Math.floor(i / 200) + '/file' + i
    const row: FileTreeRowDescriptor = {
      id: path,
      kind: 'entry',
      entry: { path, name: 'file' + i, displayPath: path, kind: 'file' },
      depth: 2
    }
    return { id: path, row }
  })
  const initial = Object.fromEntries(items.slice(0, 128).map(({ id }, i) => [id, 48 + (i % 60)]))
  const targetPath = items[Math.floor(size * 0.8)].id
  const updates = Array.from({ length: 200 }, (_, i) => ({
    id: items[i % 128].id,
    height: 50 + (i % 10)
  }))
  const coldStart = performance.now()
  const order = createFileTreeVirtualRowOrder(items)
  const coldMs = performance.now() - coldStart
  const viewport = { scrollTop: Math.floor(size * 0.8 * 48), viewportHeight: 700 }
  const old = median(() => {
    let heights = initial
    let sum = 0
    for (const update of updates) {
      heights = { ...heights, [update.id]: update.height }
      const dense = createFileTreeVirtualWindowIndex(items, heights)
      const window = queryVirtualWindow(dense, viewport)
      // Old component built a full layout string and found the reveal row.
      const layoutKey = items.map(({ id }) => id + ':' + (heights[id] ?? 32)).join('\0')
      const rowIndex = items.findIndex(({ id }) => id === targetPath)
      const precedingHeight = items
        .slice(0, rowIndex)
        .reduce((height, row) => height + (heights[row.id] ?? 32), 34)
      sum += layoutKey.length + window.startIndex + window.endIndex + precedingHeight
    }
    return sum
  })
  const next = median(() => {
    let heights = initial
    let sum = 0
    for (const update of updates) {
      heights = { ...heights, [update.id]: update.height }
      const index = createFileTreeMeasuredVirtualWindowIndex(order, heights)
      const window = queryVirtualWindowGeometry(index, viewport, index.offsetAt)
      const reveal = fileTreeRevealGeometry(index, targetPath)!
      const layoutKey =
        reveal.offset + ':' + reveal.height + ':' + window.enabled + ':' + index.totalHeight
      sum += layoutKey.length + window.startIndex + window.endIndex + reveal.offset
    }
    return sum
  })
  // Exact geometry parity independently verified; string keys intentionally differ.
  const dense = createFileTreeVirtualWindowIndex(items, initial)
  const compact = createFileTreeMeasuredVirtualWindowIndex(order, initial)
  assert.equal(
    fileTreeRevealGeometry(compact, targetPath)?.offset,
    dense.offsets[Math.floor(size * 0.8)]
  )
  console.log(
    JSON.stringify({
      feature: 'file-tree',
      rows: size,
      measured: 128,
      updates: updates.length,
      coldOrderMs: coldMs,
      denseAndLayoutKeyMs: old.ms,
      compactAndRevealKeyMs: next.ms,
      speedup: old.ms / next.ms
    })
  )
}
