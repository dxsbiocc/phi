import assert from 'node:assert/strict'
import test from 'node:test'

import {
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

test('file tree virtual window windows rows once many directories are expanded', () => {
  const items = rows(1000)
  // File tree rows are ~32px single lines; they should keep their 32px estimate
  // instead of being clamped up to the 48px chat/notebook minimum.
  const virtualWindow = fileTreeVirtualWindow(
    items,
    {},
    { scrollTop: 3200, viewportHeight: 400 },
    { estimatedRowHeight: 32, overscanPx: 0, minimumRowCount: 150 }
  )

  assert.equal(virtualWindow.enabled, true)
  assert.equal(virtualWindow.totalHeight, 32_000)
  assert.equal(virtualWindow.startIndex, 99)
  assert.equal(virtualWindow.endIndex, 113)
})

test('file tree virtual row height normalization keeps rows measurable without 48px inflation', () => {
  assert.equal(normalizedFileTreeVirtualRowHeight(0), 32)
  assert.equal(normalizedFileTreeVirtualRowHeight(Number.NaN), 32)
  assert.equal(normalizedFileTreeVirtualRowHeight(12), 24)
  assert.equal(normalizedFileTreeVirtualRowHeight(32), 32)
  assert.equal(normalizedFileTreeVirtualRowHeight(60.2), 61)
})
