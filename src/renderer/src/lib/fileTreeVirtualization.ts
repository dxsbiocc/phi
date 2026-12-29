import {
  createVirtualWindowIndex,
  createMeasuredVirtualWindowIndex,
  createVirtualRowOrder,
  queryVirtualWindow,
  normalizedVirtualRowHeight,
  type VirtualListItem,
  type VirtualViewport,
  type VirtualWindow,
  type VirtualWindowIndex,
  type VirtualRowOrder,
  type MeasuredVirtualWindowIndex,
  type VirtualWindowOptions
} from './virtualWindow'

export type FileTreeVirtualItem = VirtualListItem
export type FileTreeVirtualViewport = VirtualViewport
export type FileTreeVirtualWindow<T extends FileTreeVirtualItem> = VirtualWindow<T>

// File tree rows are compact single-line buttons (`minHeight: 32` in FileTreeRow),
// so both the unmeasured row estimate and the measurement floor match 32px instead
// of inheriting the 48px chat/notebook message floor (which previously inflated
// large file-tree scroll height by +50% and bypassed sparse geometry).
export const fileTreeVirtualEstimatedRowHeight = 32
export const fileTreeVirtualMinimumRowHeight = 32
export const fileTreeVirtualOverscanPx = 800
export const fileTreeVirtualMinimumRowCount = 150

export function normalizedFileTreeVirtualRowHeight(height: number): number {
  return normalizedVirtualRowHeight(
    height,
    fileTreeVirtualEstimatedRowHeight,
    fileTreeVirtualMinimumRowHeight
  )
}

function fileTreeVirtualOptions(options: Partial<VirtualWindowOptions>): VirtualWindowOptions {
  const rawEstimate = options.estimatedRowHeight ?? fileTreeVirtualEstimatedRowHeight
  const minimumRowHeight = Math.max(
    1,
    options.minimumRowHeight ?? Math.min(fileTreeVirtualMinimumRowHeight, rawEstimate)
  )
  return {
    estimatedRowHeight: Math.max(minimumRowHeight, rawEstimate),
    overscanPx: Math.max(0, options.overscanPx ?? fileTreeVirtualOverscanPx),
    minimumRowCount: Math.max(0, options.minimumRowCount ?? fileTreeVirtualMinimumRowCount),
    minimumRowHeight
  }
}

export const createFileTreeVirtualRowOrder = createVirtualRowOrder

export function createFileTreeMeasuredVirtualWindowIndex<T extends FileTreeVirtualItem>(
  order: VirtualRowOrder<T>,
  measuredHeights: Readonly<Record<string, number>>,
  options: Partial<VirtualWindowOptions> = {}
): MeasuredVirtualWindowIndex<T> {
  return createMeasuredVirtualWindowIndex(order, measuredHeights, fileTreeVirtualOptions(options))
}

export function createFileTreeVirtualWindowIndex<T extends FileTreeVirtualItem>(
  items: readonly T[],
  measuredHeights: Readonly<Record<string, number>>,
  options: Partial<VirtualWindowOptions> = {}
): VirtualWindowIndex<T> {
  return createVirtualWindowIndex(items, measuredHeights, fileTreeVirtualOptions(options))
}

export function fileTreeVirtualWindow<T extends FileTreeVirtualItem>(
  items: T[],
  measuredHeights: Readonly<Record<string, number>>,
  viewport: FileTreeVirtualViewport,
  options: Partial<VirtualWindowOptions> = {}
): FileTreeVirtualWindow<T> {
  return queryVirtualWindow(
    createFileTreeVirtualWindowIndex(items, measuredHeights, options),
    viewport
  )
}
