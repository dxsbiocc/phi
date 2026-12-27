import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  indexedNotebookViewAnchor,
  indexedNotebookViewScrollTop,
  notebookViewStateKey,
  rememberNotebookViewState,
  type NotebookViewState,
  type NotebookViewStateStore
} from '../lib/notebookViewState'
import {
  createNotebookMeasuredVirtualWindowIndex,
  createNotebookVirtualRowOrder,
  notebookVirtualEstimatedRowHeight
} from '../lib/notebookVirtualization'
import { virtualListScrollTop, type MeasuredVirtualWindowIndex } from '../../../lib/virtualWindow'

const emptyViewState: NotebookViewState = {
  scrollTop: 0,
  viewportHeight: 0,
  rowHeights: {},
  rowHeightCount: 0,
  anchor: null
}

type KeyedViewState = { key: string | null; value: NotebookViewState }

function sameNotebookViewport(current: NotebookViewState, next: NotebookViewState): boolean {
  return (
    current.scrollTop === next.scrollTop &&
    current.viewportHeight === next.viewportHeight &&
    current.anchor?.cellId === next.anchor?.cellId &&
    current.anchor?.offset === next.anchor?.offset
  )
}

export function useNotebookViewState<T extends { id: string }>({
  store: externalStore,
  scope,
  path,
  ready,
  cells,
  scrollViewportRef,
  virtualListRef
}: {
  store?: NotebookViewStateStore
  scope: string
  path: string | null
  ready: boolean
  cells: readonly T[]
  scrollViewportRef: RefObject<HTMLDivElement | null>
  virtualListRef: RefObject<HTMLDivElement | null>
}): {
  virtualViewport: { scrollTop: number; viewportHeight: number }
  virtualRowHeights: Record<string, number>
  virtualWindowIndex: MeasuredVirtualWindowIndex<T>
  recordRowHeight: (cellId: string, height: number) => void
  recordRowHeights: (updates: Readonly<Record<string, number>>) => void
  captureViewState: () => void
} {
  const [localStore] = useState<NotebookViewStateStore>(() => new Map())
  const store = externalStore ?? localStore
  const key = notebookViewStateKey(scope, path)
  const cached = (key && store.get(key)) || emptyViewState
  const [renderState, setRenderState] = useState<KeyedViewState>(() => ({ key, value: cached }))
  const latestStateRef = useRef(renderState)
  const restoredKeyRef = useRef<string | null>(null)
  const value = renderState.key === key ? renderState.value : cached
  const cellOrderSignature = useMemo(() => cells.map((cell) => cell.id).join('\0'), [cells])
  // Cache sparse geometry by cell-ID sequence + immutable measurement snapshot, not cell source edits.
  // Typing inside a cell keeps `cellOrderSignature` identical, preserving the `WeakMap`
  // of `MeasuredVirtualWindowIndex` instances in O(1) while projecting the fresh `cells` array.
  const geometry = useMemo(() => {
    const idItems =
      cellOrderSignature.length > 0 ? cellOrderSignature.split('\0').map((id) => ({ id })) : []
    const order = createNotebookVirtualRowOrder(idItems)
    const indexes = new WeakMap<
      NotebookViewState['rowHeights'],
      MeasuredVirtualWindowIndex<{ id: string }>
    >()
    const getIndex = (state: NotebookViewState): MeasuredVirtualWindowIndex<{ id: string }> => {
      const heights = state.rowHeights
      let index = indexes.get(heights)
      if (!index) {
        index = createNotebookMeasuredVirtualWindowIndex(order, heights, {}, state.rowHeightCount)
        indexes.set(heights, index)
      }
      return index
    }
    return { order, getIndex }
  }, [cellOrderSignature])
  const baseWindowIndex = geometry.getIndex(value)
  const virtualWindowIndex = useMemo<MeasuredVirtualWindowIndex<T>>(
    () => ({ ...baseWindowIndex, items: cells }),
    [baseWindowIndex, cells]
  )
  const viewLease = useMemo(() => ({ key, ready, store }), [key, ready, store])
  const activeViewRef = useRef<{ lease: object; geometry: typeof geometry } | null>(null)
  useLayoutEffect(() => {
    activeViewRef.current = { lease: viewLease, geometry }
    return () => {
      activeViewRef.current = null
    }
  }, [viewLease, geometry])

  const captureViewState = useCallback((): void => {
    const viewport = scrollViewportRef.current
    // During an open, the DOM may still contain the previous file or a loading message.
    const active = activeViewRef.current
    if (
      !key ||
      !ready ||
      !viewport ||
      restoredKeyRef.current !== key ||
      active?.lease !== viewLease
    )
      return
    const current =
      latestStateRef.current.key === key
        ? latestStateRef.current.value
        : (store.get(key) ?? emptyViewState)
    const listTop = virtualListScrollTop(viewport, virtualListRef.current)
    const scrollTop = viewport.scrollTop - listTop
    const next: NotebookViewState = {
      ...current,
      scrollTop: Math.max(0, scrollTop),
      viewportHeight: viewport.clientHeight,
      // A measurement callback may have updated the latest state before render.
      anchor: indexedNotebookViewAnchor(active.geometry.getIndex(current), scrollTop)
    }
    if (sameNotebookViewport(current, next)) return
    latestStateRef.current = { key, value: next }
    rememberNotebookViewState(store, key, next)
    setRenderState(latestStateRef.current)
  }, [key, ready, scrollViewportRef, store, viewLease, virtualListRef])

  const recordRowHeights = useCallback(
    (updates: Readonly<Record<string, number>>): void => {
      const active = activeViewRef.current
      if (!key || !ready || active?.lease !== viewLease) return
      const current =
        latestStateRef.current.key === key
          ? latestStateRef.current.value
          : (store.get(key) ?? emptyViewState)
      let nextRowHeights: Record<string, number> | null = null
      let countDelta = 0
      for (const [cellId, height] of Object.entries(updates)) {
        if (!active.geometry.order.rowIndexById.has(cellId)) continue
        const sourceHeights = nextRowHeights ?? current.rowHeights
        const hadMeasurement = Object.hasOwn(sourceHeights, cellId)
        const estimated = height === notebookVirtualEstimatedRowHeight
        if (estimated ? !hadMeasurement : sourceHeights[cellId] === height) continue
        if (!nextRowHeights) nextRowHeights = { ...current.rowHeights }
        if (estimated) {
          delete nextRowHeights[cellId]
          countDelta -= 1
        } else {
          nextRowHeights[cellId] = height
          if (!hadMeasurement) countDelta += 1
        }
      }
      if (!nextRowHeights) return
      const previousCount = current.rowHeightCount ?? Object.keys(current.rowHeights).length
      const next = {
        ...current,
        rowHeights: nextRowHeights,
        rowHeightCount: previousCount + countDelta
      }
      latestStateRef.current = { key, value: next }
      rememberNotebookViewState(store, key, next)
      setRenderState(latestStateRef.current)
    },
    [key, ready, store, viewLease]
  )

  const recordRowHeight = useCallback(
    (cellId: string, height: number): void => {
      recordRowHeights({ [cellId]: height })
    },
    [recordRowHeights]
  )

  useLayoutEffect(() => {
    if (!ready) {
      restoredKeyRef.current = null
      return
    }
    const viewport = scrollViewportRef.current
    if (!key || !ready || !viewport || restoredKeyRef.current === key) return
    const current = latestStateRef.current.key === key ? latestStateRef.current.value : cached
    const listTop = virtualListScrollTop(viewport, virtualListRef.current)
    const top = current.anchor
      ? listTop + indexedNotebookViewScrollTop(current, geometry.getIndex(current))
      : current.scrollTop
    viewport.scrollTop = Math.max(0, Math.min(top, viewport.scrollHeight - viewport.clientHeight))
    restoredKeyRef.current = key
    captureViewState()
  }, [cached, captureViewState, geometry, key, ready, scrollViewportRef, virtualListRef])

  useLayoutEffect(() => {
    if (!key || !ready) return
    const current =
      latestStateRef.current.key === key
        ? latestStateRef.current.value
        : (store.get(key) ?? emptyViewState)
    const keys = Object.keys(current.rowHeights)
    if (keys.every((id) => geometry.order.rowIndexById.has(id))) return
    const retainedKeys = keys.filter((id) => geometry.order.rowIndexById.has(id))
    const retained = Object.fromEntries(retainedKeys.map((id) => [id, current.rowHeights[id]]))
    const next = { ...current, rowHeights: retained, rowHeightCount: retainedKeys.length }
    latestStateRef.current = { key, value: next }
    rememberNotebookViewState(store, key, next)
    setRenderState(latestStateRef.current)
  }, [geometry, key, ready, store])

  useLayoutEffect(() => {
    return () => {
      // Capture scroll events immediately, then flush that snapshot on unmount.
      // Reading the DOM here could instead save a new file's clamped position.
      if (key && latestStateRef.current.key === key && restoredKeyRef.current === key) {
        rememberNotebookViewState(store, key, latestStateRef.current.value)
      }
    }
  }, [key, store])

  return {
    virtualViewport: value,
    virtualRowHeights: value.rowHeights,
    virtualWindowIndex,
    recordRowHeight,
    recordRowHeights,
    captureViewState
  }
}
