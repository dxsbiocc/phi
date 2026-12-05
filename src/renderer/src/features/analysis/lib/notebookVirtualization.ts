import {
  createVirtualWindowIndex,
  createMeasuredVirtualWindowIndex,
  createVirtualRowOrder,
  queryVirtualWindow,
  normalizedVirtualRowHeight,
  virtualMinimumMeasuredRowHeight,
  type VirtualListItem,
  type VirtualViewport,
  type VirtualWindow,
  type VirtualWindowIndex,
  type VirtualRowOrder,
  type MeasuredVirtualWindowIndex,
  type VirtualWindowOptions
} from '../../../lib/virtualWindow'

export type NotebookVirtualItem = VirtualListItem
export type NotebookVirtualViewport = VirtualViewport
export type NotebookVirtualWindow<T extends NotebookVirtualItem> = VirtualWindow<T>

export const notebookVirtualEstimatedRowHeight = 220
export const notebookVirtualOverscanPx = 1200
export const notebookVirtualMinimumRowCount = 24

export function normalizedNotebookVirtualRowHeight(height: number): number {
  return normalizedVirtualRowHeight(height, notebookVirtualEstimatedRowHeight)
}

function notebookVirtualOptions(options: Partial<VirtualWindowOptions>): VirtualWindowOptions {
  return {
    estimatedRowHeight: Math.max(
      virtualMinimumMeasuredRowHeight,
      options.estimatedRowHeight ?? notebookVirtualEstimatedRowHeight
    ),
    overscanPx: Math.max(0, options.overscanPx ?? notebookVirtualOverscanPx),
    minimumRowCount: Math.max(0, options.minimumRowCount ?? notebookVirtualMinimumRowCount)
  }
}

export const createNotebookVirtualRowOrder = createVirtualRowOrder

export function createNotebookMeasuredVirtualWindowIndex<T extends NotebookVirtualItem>(
  order: VirtualRowOrder<T>,
  measuredHeights: Readonly<Record<string, number>>,
  options: Partial<VirtualWindowOptions> = {},
  knownMeasurementCount?: number
): MeasuredVirtualWindowIndex<T> {
  return createMeasuredVirtualWindowIndex(
    order,
    measuredHeights,
    notebookVirtualOptions(options),
    knownMeasurementCount
  )
}

export function createNotebookVirtualWindowIndex<T extends NotebookVirtualItem>(
  items: readonly T[],
  measuredHeights: Readonly<Record<string, number>>,
  options: Partial<VirtualWindowOptions> = {}
): VirtualWindowIndex<T> {
  return createVirtualWindowIndex(items, measuredHeights, notebookVirtualOptions(options))
}

export function notebookVirtualWindow<T extends NotebookVirtualItem>(
  items: T[],
  measuredHeights: Readonly<Record<string, number>>,
  viewport: NotebookVirtualViewport,
  options: Partial<VirtualWindowOptions> = {}
): NotebookVirtualWindow<T> {
  return queryVirtualWindow(
    createNotebookVirtualWindowIndex(items, measuredHeights, options),
    viewport
  )
}
