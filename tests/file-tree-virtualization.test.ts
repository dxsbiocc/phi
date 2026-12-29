import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createFileTreeMeasuredVirtualWindowIndex,
  createFileTreeVirtualRowOrder,
  fileTreeVirtualWindow,
  normalizedFileTreeVirtualRowHeight,
  type FileTreeVirtualItem
} from '../src/renderer/src/lib/fileTreeVirtualization'

function rows(count: number): FileTreeVirtualItem[] {
  return Array.from({ length: count }, (_, index) => ({ id: `row-${index}` }))
}

test('file tree virtual window renders every row for a typical project', () => {
  const items = rows(50)
  const virtualWindow = fileTreeVirtualWindow(items, {}, { scrollTop: 0, viewportHeight: 400 })

  assert.equal(virtualWindow.enabled, false)
  assert.deepEqual(
    virtualWindow.items.map(({ index }) => index),
    items.map((_, index) => index)
  )
})

test('file tree virtual window windows rows at true 32px row height without 48px phantom inflation', () => {
  const items = rows(1000)
  const virtualWindow = fileTreeVirtualWindow(
    items,
    {},
    { scrollTop: 3200, viewportHeight: 400 },
    { estimatedRowHeight: 32, overscanPx: 0, minimumRowCount: 150 }
  )

  // Inclusive boundary rule: row 99 ends at 3200 (visibleStart) and row 112 starts at 3584 <= 3600.
  assert.equal(virtualWindow.enabled, true)
  assert.equal(virtualWindow.totalHeight, 32_000)
  assert.equal(virtualWindow.startIndex, 99)
  assert.equal(virtualWindow.endIndex, 113)

  // Sparse measured index stays active (no full offsets/heights arrays) at 32px default estimate.
  const order = createFileTreeVirtualRowOrder(items)
  const sparse = createFileTreeMeasuredVirtualWindowIndex(order, { 'row-5': 64 })
  assert.equal('offsets' in sparse, false)
  assert.equal(sparse.totalHeight, 32_032)
  assert.equal(sparse.heightAt(5), 64)
  assert.equal(sparse.heightAt(6), 32)
})

test('file tree virtual row height normalization honors 32px compact row floor', () => {
  assert.equal(normalizedFileTreeVirtualRowHeight(0), 32)
  assert.equal(normalizedFileTreeVirtualRowHeight(Number.NaN), 32)
  assert.equal(normalizedFileTreeVirtualRowHeight(12), 32)
  assert.equal(normalizedFileTreeVirtualRowHeight(32), 32)
  assert.equal(normalizedFileTreeVirtualRowHeight(60.2), 61)
})
