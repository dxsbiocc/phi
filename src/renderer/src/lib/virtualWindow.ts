// Generic windowing math shared by list views that render a huge, variable-height
// item list (notebook cells, chat messages) and want to keep the DOM node count
// bounded without a full virtualization library. See
// features/analysis/lib/notebookVirtualization.ts and lib/chatVirtualization.ts
// for the per-feature defaults built on top of this.

export type VirtualListItem = {
  id: string
}

export type VirtualViewport = {
  scrollTop: number
  viewportHeight: number
}

/** List origin in its scroll container, including content above the list. */
export function virtualListScrollTop(viewport: HTMLElement, list: HTMLElement | null): number {
  if (!list) return 0
  return Math.max(
    0,
    viewport.scrollTop + list.getBoundingClientRect().top - viewport.getBoundingClientRect().top
  )
}

export type VirtualWindow<T extends VirtualListItem> = {
  enabled: boolean
  startIndex: number
  endIndex: number
  beforeHeight: number
  afterHeight: number
  totalHeight: number
  offsets: readonly number[]
  heights: readonly number[]
  items: Array<{ item: T; index: number }>
}

export type VirtualWindowOptions = {
  estimatedRowHeight: number
  overscanPx: number
  minimumRowCount: number
  minimumRowHeight?: number
}

export type VirtualWindowIndex<T extends VirtualListItem> = {
  readonly items: readonly T[]
  readonly offsets: readonly number[]
  readonly heights: readonly number[]
  readonly totalHeight: number
  readonly enabled: boolean
  readonly overscanPx: number
}

export const virtualMinimumMeasuredRowHeight = 48

export function normalizedVirtualRowHeight(
  height: number,
  estimatedRowHeight: number,
  minimumRowHeight = virtualMinimumMeasuredRowHeight
): number {
  return Number.isFinite(height) && height > 0
    ? Math.max(minimumRowHeight, Math.ceil(height))
    : estimatedRowHeight
}

// Build only when ordered items, their measured heights, or options change.
// Consumers own this index for their view; there is no global cache or stale
// viewport-dependent state. Like the input arrays, the index is immutable.
export function createVirtualWindowIndex<T extends VirtualListItem>(
  items: readonly T[],
  measuredHeights: Readonly<Record<string, number>>,
  options: VirtualWindowOptions
): VirtualWindowIndex<T> {
  const { estimatedRowHeight, overscanPx, minimumRowCount } = options
  const minRowHeight = options.minimumRowHeight ?? virtualMinimumMeasuredRowHeight
  const heights = new Array<number>(items.length)
  const offsets = new Array<number>(items.length + 1)
  offsets[0] = 0
  for (let index = 0; index < items.length; index += 1) {
    const height = normalizedVirtualRowHeight(
      measuredHeights[items[index].id] ?? estimatedRowHeight,
      estimatedRowHeight,
      minRowHeight
    )
    heights[index] = height
    offsets[index + 1] = offsets[index] + height
  }
  return {
    items,
    offsets,
    heights,
    totalHeight: offsets[items.length],
    enabled: items.length >= minimumRowCount,
    overscanPx
  }
}

export type VirtualRowOrder<T extends VirtualListItem> = {
  readonly items: readonly T[]
  readonly rowIndexById: ReadonlyMap<string, number>
  readonly duplicateKeys: boolean
}

/** Build identity once per structural edit. Measurement and scroll updates reuse it. */
export function createVirtualRowOrder<T extends VirtualListItem>(
  items: readonly T[]
): VirtualRowOrder<T> {
  const rowIndexById = new Map<string, number>()
  for (let index = 0; index < items.length; index++) {
    const key = items[index].id
    if (!rowIndexById.has(key)) rowIndexById.set(key, index)
  }
  return { items, rowIndexById, duplicateKeys: rowIndexById.size !== items.length }
}

export type MeasuredVirtualWindowIndex<T extends VirtualListItem> = Pick<
  VirtualWindowIndex<T>,
  'items' | 'totalHeight' | 'enabled' | 'overscanPx'
> & {
  readonly rowIndexById: ReadonlyMap<string, number>
  readonly offsetAt: (index: number) => number
  readonly heightAt: (index: number) => number
}

/** Sparse corrections are equivalent to the dense sum only for unique rows,
 * ordinary height records and exactly representable integer estimates. */
function canUseSparseGeometry(
  order: VirtualRowOrder<VirtualListItem>,
  heights: Readonly<Record<string, number>>,
  estimate: number,
  minRowHeight: number
): boolean {
  const prototype = Object.getPrototypeOf(heights)
  return (
    !order.duplicateKeys &&
    (prototype === Object.prototype || prototype === null) &&
    Number.isSafeInteger(estimate) &&
    estimate >= minRowHeight &&
    Number.isSafeInteger(order.items.length * estimate)
  )
}

/** Estimated prefix plus sorted cumulative corrections for known measured rows.
 * No historical item slots or full geometry arrays are read on measurement updates.
 * Fall back to dense arithmetic for duplicate ids or unsafe numeric totals. */
export function createMeasuredVirtualWindowIndex<T extends VirtualListItem>(
  order: VirtualRowOrder<T>,
  measuredHeights: Readonly<Record<string, number>>,
  options: VirtualWindowOptions,
  knownMeasurementCount?: number
): MeasuredVirtualWindowIndex<T> {
  const flatIndex = (): MeasuredVirtualWindowIndex<T> => {
    const flat = createVirtualWindowIndex(order.items, measuredHeights, options)
    return {
      items: flat.items,
      totalHeight: flat.totalHeight,
      enabled: flat.enabled,
      overscanPx: flat.overscanPx,
      rowIndexById: order.rowIndexById,
      offsetAt: (row) => flat.offsets[row],
      heightAt: (row) => flat.heights[row]
    }
  }
  const { estimatedRowHeight, overscanPx, minimumRowCount } = options
  const minRowHeight = options.minimumRowHeight ?? virtualMinimumMeasuredRowHeight
  const estimatedTotal = order.items.length * estimatedRowHeight
  if (!canUseSparseGeometry(order, measuredHeights, estimatedRowHeight, minRowHeight)) {
    return flatIndex()
  }

  // Dense histories benefit from contiguous arrays rather than sorting and
  // storing nearly one correction object per row. A snapshot's known count
  // can choose that exact path without first enumerating the measured keys.
  const denseThreshold = Math.max(64, order.items.length / 4)
  if (knownMeasurementCount !== undefined && knownMeasurementCount > denseThreshold)
    return flatIndex()
  const measurementKeys = Object.getOwnPropertyNames(measuredHeights)
  if (measurementKeys.length > denseThreshold) return flatIndex()
  const corrections: Array<{ index: number; delta: number }> = []
  for (const key of measurementKeys) {
    const index = order.rowIndexById.get(key)
    if (index === undefined) continue
    const height = normalizedVirtualRowHeight(
      measuredHeights[key],
      estimatedRowHeight,
      minRowHeight
    )
    if (!Number.isSafeInteger(height)) return flatIndex()
    const delta = height - estimatedRowHeight
    if (delta !== 0) corrections.push({ index, delta })
  }
  corrections.sort((a, b) => a.index - b.index)
  let correctionTotal = 0
  for (const correction of corrections) {
    correctionTotal += correction.delta
    if (!Number.isSafeInteger(correctionTotal)) return flatIndex()
    correction.delta = correctionTotal
  }
  const totalHeight = estimatedTotal + correctionTotal
  if (!Number.isSafeInteger(totalHeight)) return flatIndex()

  function offsetAt(row: number): number {
    let low = 0
    let high = corrections.length
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2)
      if (corrections[mid].index < row) low = mid + 1
      else high = mid
    }
    return row * estimatedRowHeight + (low > 0 ? corrections[low - 1].delta : 0)
  }

  return {
    items: order.items,
    rowIndexById: order.rowIndexById,
    totalHeight,
    enabled: order.items.length >= minimumRowCount,
    overscanPx,
    offsetAt,
    heightAt: (row) => offsetAt(row + 1) - offsetAt(row)
  }
}

// First offset index whose prefix height is not less than the start boundary.
function lowerBound(
  offsetAt: (index: number) => number,
  target: number,
  from: number,
  to: number
): number {
  while (from < to) {
    const mid = from + Math.floor((to - from) / 2)
    if (offsetAt(mid) < target) from = mid + 1
    else to = mid
  }
  return from
}

// First offset index strictly greater than the inclusive end boundary.
function upperBound(
  offsetAt: (index: number) => number,
  target: number,
  from: number,
  to: number
): number {
  while (from < to) {
    const mid = from + Math.floor((to - from) / 2)
    if (offsetAt(mid) <= target) from = mid + 1
    else to = mid
  }
  return from
}

// Ordinary scroll/resize queries cost O(log N + K), where K is the number of
// visible and overscan rows. Reuse heights/offsets rather than allocating all N.
export function queryVirtualWindow<T extends VirtualListItem>(
  index: VirtualWindowIndex<T>,
  viewport: VirtualViewport
): VirtualWindow<T> {
  return {
    ...queryVirtualWindowGeometry(index, viewport, (row) => index.offsets[row]),
    offsets: index.offsets,
    heights: index.heights
  }
}

export type CompactVirtualWindow<T extends VirtualListItem> = Omit<
  VirtualWindow<T>,
  'heights' | 'offsets'
>

/** Shared exact edge rules for full arrays and alternative prefix-height geometry. */
export function queryVirtualWindowGeometry<T extends VirtualListItem>(
  index: Pick<VirtualWindowIndex<T>, 'items' | 'totalHeight' | 'enabled' | 'overscanPx'>,
  viewport: VirtualViewport,
  offsetAt: (index: number) => number
): CompactVirtualWindow<T> {
  const { items, totalHeight, enabled, overscanPx } = index
  let startIndex = 0
  let endIndex = items.length

  if (enabled) {
    const viewportHeight = Math.max(0, viewport.viewportHeight)
    // Measurements and AI previews can shrink the list before the browser's next
    // scroll event. Keep that stale viewport inside the current content range.
    const scrollTop = Math.min(
      Math.max(0, viewport.scrollTop),
      Math.max(0, totalHeight - viewportHeight)
    )
    const visibleStart = Math.max(0, scrollTop - overscanPx)
    const visibleEnd = scrollTop + viewportHeight + overscanPx

    // Preserve the original inclusive edges: the row ending exactly at the
    // start, and the row starting exactly at the end, are both visible.
    startIndex = lowerBound(offsetAt, visibleStart, 1, items.length + 1) - 1
    endIndex = upperBound(offsetAt, visibleEnd, startIndex, items.length)
    endIndex = Math.min(items.length, Math.max(startIndex + 1, endIndex))
  }

  return {
    enabled,
    startIndex,
    endIndex,
    beforeHeight: offsetAt(startIndex),
    afterHeight: enabled ? Math.max(0, totalHeight - offsetAt(endIndex)) : 0,
    totalHeight,
    items: items.slice(startIndex, endIndex).map((item, index) => ({
      item,
      index: startIndex + index
    }))
  }
}

// Locate the row containing an offset (half-open row intervals, unlike the
// intentionally inclusive window edges); clamp stale positions to either end.
export function virtualRowIndexAtOffset<T extends VirtualListItem>(
  index: VirtualWindowIndex<T> | MeasuredVirtualWindowIndex<T>,
  offset: number
): number {
  const offsetAt = 'offsetAt' in index ? index.offsetAt : (row: number) => index.offsets[row]
  return Math.min(
    index.items.length - 1,
    upperBound(offsetAt, offset, 1, index.items.length + 1) - 1
  )
}

// One-shot compatibility API for callers that do not need repeated queries.
export function computeVirtualWindow<T extends VirtualListItem>(
  items: T[],
  measuredHeights: Readonly<Record<string, number>>,
  viewport: VirtualViewport,
  options: VirtualWindowOptions
): VirtualWindow<T> {
  return queryVirtualWindow(createVirtualWindowIndex(items, measuredHeights, options), viewport)
}
