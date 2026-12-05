import { normalizedNotebookVirtualRowHeight } from './notebookVirtualization'
import {
  virtualRowIndexAtOffset,
  type MeasuredVirtualWindowIndex,
  type VirtualWindowIndex
} from '../../../lib/virtualWindow'

export type NotebookViewState = {
  scrollTop: number
  viewportHeight: number
  rowHeights: Record<string, number>
  // Optional for legacy/external snapshots; only selects the exact geometry implementation.
  rowHeightCount?: number
  anchor: { cellId: string; offset: number } | null
}

export type NotebookViewStateStore = Map<string, NotebookViewState>

export function notebookViewStateKey(scope: string, path: string | null): string | null {
  return path ? JSON.stringify([scope, path]) : null
}

export function rememberNotebookViewState(
  store: NotebookViewStateStore,
  key: string,
  state: NotebookViewState
): void {
  store.delete(key)
  store.set(key, state)
  while (store.size > 50) store.delete(store.keys().next().value!)
}

export function notebookViewAnchor(
  cells: ReadonlyArray<{ id: string }>,
  heights: Readonly<Record<string, number>>,
  scrollTop: number
): NotebookViewState['anchor'] {
  let top = 0
  for (const [index, cell] of cells.entries()) {
    const height = normalizedNotebookVirtualRowHeight(heights[cell.id] ?? 0)
    if (top + height > scrollTop || index === cells.length - 1) {
      return { cellId: cell.id, offset: scrollTop - top }
    }
    top += height
  }
  return null
}

export function indexedNotebookViewAnchor(
  index: VirtualWindowIndex<{ id: string }> | MeasuredVirtualWindowIndex<{ id: string }>,
  scrollTop: number
): NotebookViewState['anchor'] {
  const row = virtualRowIndexAtOffset(index, scrollTop)
  if (row < 0) return null
  const rowTop = 'offsetAt' in index ? index.offsetAt(row) : index.offsets[row]
  return { cellId: index.items[row].id, offset: scrollTop - rowTop }
}

export type NotebookOutlineRow = { id: string; cellIndex: number }

// The outline follows notebook cell order, including multiple headings at the
// same cell offset. Choose the last heading at or before the viewport threshold.
export function notebookActiveVirtualOutlineId(
  rows: readonly NotebookOutlineRow[],
  offsets: readonly number[] | ((row: number) => number),
  thresholdTop: number,
  fallbackId: string
): string {
  let start = 0
  let end = rows.length
  while (start < end) {
    const mid = start + Math.floor((end - start) / 2)
    const row = rows[mid].cellIndex
    if ((typeof offsets === 'function' ? offsets(row) : offsets[row]) <= thresholdTop)
      start = mid + 1
    else end = mid
  }
  return rows[start - 1]?.id ?? fallbackId
}

export function notebookViewScrollTop(
  state: NotebookViewState,
  cells: ReadonlyArray<{ id: string }>,
  heights: Readonly<Record<string, number>>
): number {
  let top = 0
  for (const cell of cells) {
    if (cell.id === state.anchor?.cellId) return top + state.anchor.offset
    top += normalizedNotebookVirtualRowHeight(heights[cell.id] ?? 0)
  }
  return state.scrollTop
}

export function indexedNotebookViewScrollTop(
  state: NotebookViewState,
  index: MeasuredVirtualWindowIndex<{ id: string }>
): number {
  if (!state.anchor) return state.scrollTop
  const row = index.rowIndexById.get(state.anchor.cellId)
  return row === undefined ? state.scrollTop : index.offsetAt(row) + state.anchor.offset
}

export function notebookVirtualListScrollTop(
  scrollViewport: HTMLElement,
  virtualList: HTMLElement | null
): number {
  if (!virtualList) return 0
  return Math.max(
    0,
    scrollViewport.scrollTop +
      virtualList.getBoundingClientRect().top -
      scrollViewport.getBoundingClientRect().top
  )
}
