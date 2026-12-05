import assert from 'node:assert/strict'
import test from 'node:test'
import {
  computeVirtualWindow,
  createVirtualWindowIndex,
  normalizedVirtualRowHeight,
  queryVirtualWindow,
  queryVirtualWindowGeometry,
  virtualListScrollTop,
  virtualRowIndexAtOffset,
  type CompactVirtualWindow,
  type VirtualListItem,
  type VirtualViewport,
  type VirtualWindow,
  type VirtualWindowOptions
} from '../src/renderer/src/lib/virtualWindow'
import {
  chatVirtualWindow,
  createChatVirtualWindowIndex,
  createChatVirtualRowOrder,
  createChatMeasuredVirtualWindowIndex,
  resolveMeasuredChatVirtualWindow
} from '../src/renderer/src/lib/chatVirtualization'
import {
  mergeVirtualRowHeights,
  resolveIndexedChatVirtualWindow
} from '../src/renderer/src/lib/chatListMemo'
import {
  createNotebookVirtualWindowIndex,
  createNotebookVirtualRowOrder,
  createNotebookMeasuredVirtualWindowIndex,
  notebookVirtualWindow
} from '../src/renderer/src/features/analysis/lib/notebookVirtualization'
import {
  createFileTreeVirtualWindowIndex,
  createFileTreeVirtualRowOrder,
  createFileTreeMeasuredVirtualWindowIndex,
  fileTreeVirtualWindow
} from '../src/renderer/src/lib/fileTreeVirtualization'

function rows(count: number): VirtualListItem[] {
  return Array.from({ length: count }, (_, index) => ({ id: String(index) }))
}

test('shared list origin preserves scroll-relative geometry and clamps before the viewport', () => {
  const element = (scrollTop: number, top: number): HTMLElement =>
    ({ scrollTop, getBoundingClientRect: () => ({ top }) }) as unknown as HTMLElement
  assert.equal(virtualListScrollTop(element(300, 25), element(0, -150)), 125)
  assert.equal(virtualListScrollTop(element(500, 25), element(0, -350)), 125)
  assert.equal(virtualListScrollTop(element(0, 25), element(0, 0)), 0)
  assert.equal(virtualListScrollTop(element(300, 25), null), 0)
})

// Independent linear reference retains the original pre-index window rules.
function linearWindow(
  items: VirtualListItem[],
  measuredHeights: Record<string, number>,
  viewport: VirtualViewport,
  { estimatedRowHeight, overscanPx, minimumRowCount }: VirtualWindowOptions
): VirtualWindow<VirtualListItem> {
  const heights = items.map((item) =>
    normalizedVirtualRowHeight(measuredHeights[item.id] ?? estimatedRowHeight, estimatedRowHeight)
  )
  const offsets = [0]
  for (const height of heights) offsets.push(offsets[offsets.length - 1] + height)
  const totalHeight = offsets[offsets.length - 1]
  const enabled = items.length >= minimumRowCount
  let startIndex = 0
  let endIndex = items.length
  if (enabled) {
    const viewportHeight = Math.max(0, viewport.viewportHeight)
    const scrollTop = Math.min(
      Math.max(0, viewport.scrollTop),
      Math.max(0, totalHeight - viewportHeight)
    )
    const visibleStart = Math.max(0, scrollTop - overscanPx)
    const visibleEnd = scrollTop + viewportHeight + overscanPx
    while (startIndex < items.length && offsets[startIndex + 1] < visibleStart) startIndex++
    endIndex = startIndex
    while (endIndex < items.length && offsets[endIndex] <= visibleEnd) endIndex++
    endIndex = Math.min(items.length, Math.max(startIndex + 1, endIndex))
  }
  return {
    enabled,
    startIndex,
    endIndex,
    beforeHeight: offsets[startIndex],
    afterHeight: enabled ? Math.max(0, totalHeight - offsets[endIndex]) : 0,
    totalHeight,
    offsets,
    heights,
    items: items
      .slice(startIndex, endIndex)
      .map((item, index) => ({ item, index: startIndex + index }))
  }
}

test('indexed windows match the old linear rules at exact boundaries and across mixed heights', () => {
  for (const n of [0, 1, 5, 24, 40, 151]) {
    const items = rows(n)
    const measuredHeights = Object.fromEntries(
      items
        .filter((_, index) => index % 3 !== 2)
        .map(({ id }, index) => [id, [0, Number.NaN, -5, 12, 48, 100.2, 900][index % 7]])
    )
    for (const overscanPx of [0, 120]) {
      for (const minimumRowCount of [0, 40]) {
        const options = { estimatedRowHeight: 160, overscanPx, minimumRowCount }
        const index = createVirtualWindowIndex(items, measuredHeights, options)
        const scrollTops = [
          -100,
          0,
          10000,
          index.totalHeight,
          index.totalHeight + 1000,
          ...index.offsets.flatMap((offset) => [offset - 1, offset, offset + 1])
        ]
        for (const viewportHeight of [-1, 0, 280, index.totalHeight + 50]) {
          for (const scrollTop of scrollTops) {
            const viewport = { scrollTop, viewportHeight }
            assert.deepEqual(
              queryVirtualWindow(index, viewport),
              linearWindow(items, measuredHeights, viewport, options)
            )
          }
        }
      }
    }
  }
})

test('a repeated viewport query only reads logarithmically many offsets and reuses arrays', () => {
  const n = 100_000
  const index = createVirtualWindowIndex(
    rows(n),
    {},
    {
      estimatedRowHeight: 100,
      minimumRowCount: 1,
      overscanPx: 100
    }
  )
  let reads = 0
  const countedOffsets = new Proxy(index.offsets, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) reads++
      return Reflect.get(target, property, receiver)
    }
  })
  const queryIndex = { ...index, offsets: countedOffsets }
  for (const scrollTop of [0, 100, 5001, 5_000_000, 9_999_999]) {
    reads = 0
    const window = queryVirtualWindow(queryIndex, { scrollTop, viewportHeight: 400 })
    assert.ok(reads <= 2 * Math.ceil(Math.log2(n + 1)) + 4, `read ${reads} offsets`)
    assert.equal(window.offsets, countedOffsets)
    assert.equal(window.heights, index.heights)
    assert.ok(window.items.length <= 8)
  }
})

test('rebuilt indexes reflect measured heights, row replacements, reorder and stale scroll reset', () => {
  const items = rows(50)
  const options = { estimatedRowHeight: 100, minimumRowCount: 1, overscanPx: 0 }
  const original = createVirtualWindowIndex(items, {}, options)
  const reordered = [{ id: 'new' }, ...items.slice(25).reverse()]
  const heights = { new: 1200, '49': 50, '48': 200 }
  const rebuilt = createVirtualWindowIndex(reordered, heights, options)

  for (const scrollTop of [0, 500, 4990, original.totalHeight]) {
    const viewport = { scrollTop, viewportHeight: 250 }
    assert.deepEqual(
      queryVirtualWindow(rebuilt, viewport),
      linearWindow(reordered, heights, viewport, options)
    )
    assert.deepEqual(
      queryVirtualWindow(original, viewport),
      computeVirtualWindow(items, {}, viewport, options)
    )
  }
  assert.notEqual(rebuilt.heights, original.heights)
  assert.notEqual(rebuilt.offsets, original.offsets)
  assert.equal(original.totalHeight, 5000)
  assert.equal(rebuilt.heights[0], 1200)
})

test('all three view indexes retain the existing view-specific defaults and overrides', () => {
  const items = rows(200)
  const measured = { '0': 80, '99': 400 }
  const viewport = { scrollTop: 4000, viewportHeight: 500 }
  const options = { estimatedRowHeight: 100, minimumRowCount: 0, overscanPx: 0 }
  for (const [build, oneShot] of [
    [createChatVirtualWindowIndex, chatVirtualWindow],
    [createNotebookVirtualWindowIndex, notebookVirtualWindow],
    [createFileTreeVirtualWindowIndex, fileTreeVirtualWindow]
  ] as const) {
    assert.deepEqual(
      queryVirtualWindow(build(items, measured), viewport),
      oneShot(items, measured, viewport)
    )
    assert.deepEqual(
      queryVirtualWindow(build(items, measured, options), viewport),
      oneShot(items, measured, viewport, options)
    )
  }
})

test('stuck-to-bottom chat reuses the same index while preserving a scrolled-up window', () => {
  const items = rows(100)
  const index = createChatVirtualWindowIndex(items, { '99': 500 })
  const viewport = { scrollTop: 0, viewportHeight: 400 }
  const stuck = resolveIndexedChatVirtualWindow(index, viewport, true)
  assert.equal(stuck.endIndex, items.length)
  assert.equal(stuck.items.at(-1)?.item.id, '99')
  assert.equal(stuck.offsets, index.offsets)
  assert.equal(stuck.heights, index.heights)
  const scrolledUp = resolveIndexedChatVirtualWindow(index, viewport, false)
  assert.equal(scrolledUp.startIndex, 0)
  assert.ok(scrolledUp.endIndex < items.length)
  assert.equal(scrolledUp.offsets, index.offsets)
})

function withoutArrays<T extends VirtualListItem>(
  window: VirtualWindow<T>
): CompactVirtualWindow<T> {
  return {
    enabled: window.enabled,
    startIndex: window.startIndex,
    endIndex: window.endIndex,
    beforeHeight: window.beforeHeight,
    afterHeight: window.afterHeight,
    totalHeight: window.totalHeight,
    items: window.items
  }
}

test('sparse chat height geometry preserves every inclusive boundary, estimates and bottom follow', () => {
  for (const size of [0, 1, 39, 40, 151]) {
    const items = rows(size)
    const heights = Object.fromEntries(
      items
        .filter((_, i) => i % 3 !== 2)
        .map(({ id }, i) => [id, [0, NaN, -5, 12, 48, 100.2, 900][i % 7]])
    )
    heights.stale = 900
    const order = createChatVirtualRowOrder(items)
    const sparse = createChatMeasuredVirtualWindowIndex(order, heights)
    const flat = createChatVirtualWindowIndex(items, heights)
    assert.equal(sparse.totalHeight, flat.totalHeight)
    assert.equal(sparse.items, items)
    assert.equal(sparse.rowIndexById, order.rowIndexById)
    for (let row = 0; row <= size; row++) assert.equal(sparse.offsetAt(row), flat.offsets[row])
    for (const stuck of [false, true]) {
      for (const scrollTop of [
        -10,
        flat.totalHeight + 50,
        ...flat.offsets.flatMap((v) => [v - 1, v, v + 1])
      ]) {
        for (const viewportHeight of [0, 280, 20000]) {
          const viewport = { scrollTop, viewportHeight }
          assert.deepEqual(
            resolveMeasuredChatVirtualWindow(sparse, viewport, stuck),
            withoutArrays(resolveIndexedChatVirtualWindow(flat, viewport, stuck))
          )
        }
      }
    }
  }
})

test('sparse measurements update only retained keys, reflect eviction/reorder, and preserve old snapshots', () => {
  const items = rows(200)
  const order = createChatVirtualRowOrder(items)
  let heights: Record<string, number> = {}
  let previous = createChatMeasuredVirtualWindowIndex(order, heights)
  let seed = 314159
  const random = (): number => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
  for (let update = 0; update < 300; update++) {
    const index = Math.floor(random() * items.length)
    heights = mergeVirtualRowHeights(
      heights,
      { [items[index].id]: 48 + random() * 1000 },
      order.rowIndexById,
      37
    )
    const oldTotal = previous.totalHeight
    const oldOffset = previous.offsetAt(index)
    const next = createChatMeasuredVirtualWindowIndex(order, heights)
    const flat = createChatVirtualWindowIndex(items, heights)
    assert.equal(next.totalHeight, flat.totalHeight)
    for (const row of [0, index, index + 1, 200])
      assert.equal(next.offsetAt(row), flat.offsets[row])
    const viewport = { scrollTop: random() * flat.totalHeight, viewportHeight: random() * 2000 }
    assert.deepEqual(
      resolveMeasuredChatVirtualWindow(next, viewport, update % 11 === 0),
      withoutArrays(resolveIndexedChatVirtualWindow(flat, viewport, update % 11 === 0))
    )
    assert.equal(previous.totalHeight, oldTotal)
    assert.equal(previous.offsetAt(index), oldOffset)
    previous = next
  }
  const reordered = [{ id: 'new' }, ...items.slice(100).reverse()]
  const next = createChatMeasuredVirtualWindowIndex(createChatVirtualRowOrder(reordered), heights)
  const reference = createChatVirtualWindowIndex(reordered, heights)
  for (let row = 0; row <= reordered.length; row++)
    assert.equal(next.offsetAt(row), reference.offsets[row])
  assert.equal(next.rowIndexById.get('new'), 0)
  assert.equal(next.rowIndexById.get('199'), 1)
  assert.equal(next.rowIndexById.has('0'), false)
})

test('an actual 100k-row height update reads no historical item slots and allocates no full geometry arrays', () => {
  const items = rows(100_000)
  let reads = 0
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    Object.defineProperty(items, index, {
      enumerable: true,
      get() {
        reads++
        return item
      }
    })
  }
  const order = createChatVirtualRowOrder(items)
  const before = createChatMeasuredVirtualWindowIndex(order, {})
  reads = 0
  const next = createChatMeasuredVirtualWindowIndex(order, { '99999': 1296, '99998': 768 })
  assert.equal(reads, 0)
  assert.equal(next.rowIndexById, before.rowIndexById)
  assert.equal('offsets' in next, false)
  assert.equal('heights' in next, false)
  assert.equal(next.offsetAt(0), 0)
  assert.equal(next.offsetAt(99999), 99998 * 160 + 768)
  const result = resolveMeasuredChatVirtualWindow(
    next,
    { scrollTop: next.totalHeight, viewportHeight: 680 },
    true
  )
  assert.ok(reads <= result.items.length)
  assert.equal(result.endIndex, 100_000)
  assert.equal(before.offsetAt(100_000), 16_000_000)
})

test('duplicate keys, inherited measurements and unsafe numeric totals retain exact flat fallback', () => {
  const items = [{ id: 'same' }, { id: 'same' }, { id: 'other' }]
  const inheritedHeights = Object.assign(Object.create({ other: 500 }), { same: 200 })
  for (const [order, measured] of [
    [createChatVirtualRowOrder(items), { same: 200 }],
    [createChatVirtualRowOrder([{ id: 'same' }, { id: 'other' }]), inheritedHeights],
    [
      createChatVirtualRowOrder([{ id: 'same' }, { id: 'other' }]),
      { same: Number.MAX_SAFE_INTEGER, other: 312 }
    ]
  ] as const) {
    const sparse = createChatMeasuredVirtualWindowIndex(order, measured)
    const flat = createChatVirtualWindowIndex(order.items, measured)
    for (let row = 0; row <= order.items.length; row++)
      assert.equal(sparse.offsetAt(row), flat.offsets[row])
    assert.deepEqual(
      resolveMeasuredChatVirtualWindow(sparse, { scrollTop: 120, viewportHeight: 400 }, true),
      withoutArrays(
        resolveIndexedChatVirtualWindow(flat, { scrollTop: 120, viewportHeight: 400 }, true)
      )
    )
    assert.equal(sparse.rowIndexById.get('same'), 0)
  }
})

test('compact Notebook and FileTree geometry matches dense boundaries and row lookup for all view options', () => {
  for (const size of [0, 1, 23, 24, 149, 150, 201]) {
    const items = rows(size)
    const heights = Object.fromEntries(
      items
        .filter((_, row) => row % 3 !== 2)
        .map(({ id }, row) => [id, [0, NaN, -6, 12, 48, 100.2, 900][row % 7]])
    )
    heights.deleted = 12_000
    for (const [createOrder, sparse, dense] of [
      [
        createNotebookVirtualRowOrder,
        createNotebookMeasuredVirtualWindowIndex,
        createNotebookVirtualWindowIndex
      ],
      [
        createFileTreeVirtualRowOrder,
        createFileTreeMeasuredVirtualWindowIndex,
        createFileTreeVirtualWindowIndex
      ]
    ] as const) {
      const order = createOrder(items)
      for (const options of [
        {},
        { estimatedRowHeight: 20, minimumRowCount: 0, overscanPx: 0 },
        { estimatedRowHeight: 90.5, minimumRowCount: 20, overscanPx: 123 }
      ]) {
        const compact = sparse(order, heights, options)
        const full = dense(items, heights, options)
        assert.equal(compact.totalHeight, full.totalHeight)
        assert.equal(compact.rowIndexById, order.rowIndexById)
        full.offsets.forEach((offset, row) => assert.equal(compact.offsetAt(row), offset))
        full.heights.forEach((height, row) => assert.equal(compact.heightAt(row), height))
        for (const scrollTop of [
          -20,
          full.totalHeight + 200,
          ...full.offsets.flatMap((top) => [top - 1, top, top + 1])
        ]) {
          assert.equal(
            virtualRowIndexAtOffset(compact, scrollTop),
            virtualRowIndexAtOffset(full, scrollTop)
          )
          for (const viewportHeight of [-1, 0, 480]) {
            const viewport = { scrollTop, viewportHeight }
            assert.deepEqual(
              queryVirtualWindowGeometry(compact, viewport, compact.offsetAt),
              withoutArrays(queryVirtualWindow(full, viewport))
            )
          }
        }
      }
    }
  }
})

test('Notebook/FileTree 100k-row measurement snapshots reuse identity and never read historical items', () => {
  const items = rows(100_000)
  let reads = 0
  items.forEach((item, index) => {
    Object.defineProperty(items, index, {
      get() {
        reads++
        return item
      }
    })
  })
  for (const [createOrder, sparse] of [
    [createNotebookVirtualRowOrder, createNotebookMeasuredVirtualWindowIndex],
    [createFileTreeVirtualRowOrder, createFileTreeMeasuredVirtualWindowIndex]
  ] as const) {
    const order = createOrder(items)
    const before = sparse(order, { '3': 900, '891': 200 })
    const oldTop = before.offsetAt(100_000)
    reads = 0
    const after = sparse(order, { '3': 300, '891': 700, '99999': 890 })
    assert.equal(reads, 0)
    assert.equal(after.rowIndexById, before.rowIndexById)
    assert.equal(after.heightAt(3), 300)
    assert.equal(after.heightAt(99999), 890)
    assert.equal(before.offsetAt(100_000), oldTop)
    assert.equal('offsets' in after, false)
    const result = queryVirtualWindowGeometry(
      after,
      { scrollTop: after.totalHeight, viewportHeight: 480 },
      after.offsetAt
    )
    assert.equal(reads, result.items.length)
    assert.equal(result.endIndex, 100_000)
  }
})

test('compact shared geometry falls back exactly for duplicates, inherited heights and unsafe prefixes', () => {
  const items = [{ id: 'same' }, { id: 'same' }, { id: 'other' }]
  for (const [orderItems, measured] of [
    [items, { same: 100.4 }],
    [items.slice(1), Object.assign(Object.create({ other: 405 }), { same: 230 })],
    [items.slice(1), { same: Number.MAX_SAFE_INTEGER, other: 920 }]
  ] as const) {
    for (const [createOrder, sparse, dense] of [
      [
        createNotebookVirtualRowOrder,
        createNotebookMeasuredVirtualWindowIndex,
        createNotebookVirtualWindowIndex
      ],
      [
        createFileTreeVirtualRowOrder,
        createFileTreeMeasuredVirtualWindowIndex,
        createFileTreeVirtualWindowIndex
      ]
    ] as const) {
      const compact = sparse(createOrder(orderItems), measured)
      const full = dense(orderItems, measured)
      full.offsets.forEach((offset, row) => assert.equal(compact.offsetAt(row), offset))
      full.heights.forEach((height, row) => assert.equal(compact.heightAt(row), height))
    }
  }
})

test('known measurement counts choose the exact dense path; stale hints cannot change geometry', () => {
  const items = rows(1000)
  const heights = Object.fromEntries(items.slice(0, 600).map((item, i) => [item.id, i + 49]))
  const order = createNotebookVirtualRowOrder(items)
  const full = createNotebookVirtualWindowIndex(items, heights)
  for (const hint of [-1, 0, 600, 1000, undefined]) {
    const compact = createNotebookMeasuredVirtualWindowIndex(order, heights, {}, hint)
    for (let row = 0; row < items.length; row++) {
      assert.equal(compact.offsetAt(row), full.offsets[row])
      assert.equal(compact.heightAt(row), full.heights[row])
    }
    assert.equal(compact.totalHeight, full.totalHeight)
  }
})
