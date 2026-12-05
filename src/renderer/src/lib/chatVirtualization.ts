import {
  createVirtualWindowIndex,
  createVirtualRowOrder,
  createMeasuredVirtualWindowIndex,
  queryVirtualWindow,
  queryVirtualWindowGeometry,
  normalizedVirtualRowHeight,
  virtualMinimumMeasuredRowHeight,
  type VirtualListItem,
  type VirtualViewport,
  type VirtualWindow,
  type CompactVirtualWindow,
  type VirtualWindowIndex,
  type VirtualRowOrder,
  type MeasuredVirtualWindowIndex,
  type VirtualWindowOptions
} from './virtualWindow'

export type ChatVirtualItem = VirtualListItem
export type ChatVirtualViewport = VirtualViewport
export type ChatVirtualWindow<T extends ChatVirtualItem> = VirtualWindow<T>

// Chat groups (tool groups, processing folds, bubbles) run taller than the
// average notebook cell and conversations can run to hundreds of turns before
// a user would ever notice, so the estimate/overscan/threshold below are more
// generous than the notebook's — the goal is to never virtualize a
// conversation short enough that a user would perceive any change, and to
// keep enough overscan that fast scrolling/streaming rarely reveals blank
// rows before they're measured.
export const chatVirtualEstimatedRowHeight = 160
export const chatVirtualOverscanPx = 1600
export const chatVirtualMinimumRowCount = 40

export function normalizedChatVirtualRowHeight(height: number): number {
  return normalizedVirtualRowHeight(height, chatVirtualEstimatedRowHeight)
}

export function createChatVirtualWindowIndex<T extends ChatVirtualItem>(
  items: readonly T[],
  measuredHeights: Readonly<Record<string, number>>,
  options: Partial<VirtualWindowOptions> = {}
): VirtualWindowIndex<T> {
  return createVirtualWindowIndex(items, measuredHeights, {
    estimatedRowHeight: Math.max(
      virtualMinimumMeasuredRowHeight,
      options.estimatedRowHeight ?? chatVirtualEstimatedRowHeight
    ),
    overscanPx: Math.max(0, options.overscanPx ?? chatVirtualOverscanPx),
    minimumRowCount: Math.max(0, options.minimumRowCount ?? chatVirtualMinimumRowCount)
  })
}

export function chatVirtualWindow<T extends ChatVirtualItem>(
  items: T[],
  measuredHeights: Readonly<Record<string, number>>,
  viewport: ChatVirtualViewport,
  options: Partial<VirtualWindowOptions> = {}
): ChatVirtualWindow<T> {
  return queryVirtualWindow(createChatVirtualWindowIndex(items, measuredHeights, options), viewport)
}

export type ChatVirtualRowOrder<T extends ChatVirtualItem> = VirtualRowOrder<T>
export const createChatVirtualRowOrder = createVirtualRowOrder
export type ChatMeasuredVirtualWindowIndex<T extends ChatVirtualItem> =
  MeasuredVirtualWindowIndex<T>

export function createChatMeasuredVirtualWindowIndex<T extends ChatVirtualItem>(
  order: ChatVirtualRowOrder<T>,
  measuredHeights: Readonly<Record<string, number>>
): ChatMeasuredVirtualWindowIndex<T> {
  return createMeasuredVirtualWindowIndex(order, measuredHeights, {
    estimatedRowHeight: chatVirtualEstimatedRowHeight,
    overscanPx: chatVirtualOverscanPx,
    minimumRowCount: chatVirtualMinimumRowCount
  })
}

/** Chat's production window never needs the full offsets/heights arrays. */
export function resolveMeasuredChatVirtualWindow<T extends ChatVirtualItem>(
  index: ChatMeasuredVirtualWindowIndex<T>,
  viewport: ChatVirtualViewport,
  isStuckToBottom: boolean
): CompactVirtualWindow<T> {
  const raw = queryVirtualWindowGeometry(index, viewport, index.offsetAt)
  if (!isStuckToBottom || raw.endIndex >= index.items.length) return raw
  return queryVirtualWindowGeometry(
    index,
    { scrollTop: raw.totalHeight, viewportHeight: viewport.viewportHeight },
    index.offsetAt
  )
}
