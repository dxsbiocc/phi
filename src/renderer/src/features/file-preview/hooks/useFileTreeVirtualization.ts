import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  createFileTreeMeasuredVirtualWindowIndex,
  createFileTreeVirtualRowOrder,
  fileTreeVirtualEstimatedRowHeight,
  normalizedFileTreeVirtualRowHeight,
  type FileTreeVirtualItem,
  type FileTreeVirtualViewport
} from '../../../lib/fileTreeVirtualization'
import { queryVirtualWindowGeometry, virtualListScrollTop } from '../../../lib/virtualWindow'

export type FileTreeVirtualizationResult<T extends FileTreeVirtualItem> = {
  scrollContainer: HTMLDivElement | null
  scrollViewportRef: RefObject<HTMLDivElement | null>
  virtualListRef: RefObject<HTMLDivElement | null>
  virtualWindowIndex: ReturnType<typeof createFileTreeMeasuredVirtualWindowIndex<T>>
  virtualCells: ReturnType<typeof queryVirtualWindowGeometry<T>>
  measureVirtualRow: (rowId: string, element: HTMLDivElement | null) => void
  handleContainerRef: (node: HTMLDivElement | null) => void
  handleScroll: () => void
  updateVirtualViewport: (node?: HTMLDivElement | null) => void
}

export function useFileTreeVirtualization<T extends FileTreeVirtualItem>({
  virtualItems,
  initialScrollTop,
  onScrollPositionChange
}: {
  virtualItems: T[]
  initialScrollTop: number
  onScrollPositionChange?: (scrollTop: number) => void
}): FileTreeVirtualizationResult<T> {
  const [scrollContainer, setScrollContainer] = useState<HTMLDivElement | null>(null)
  const scrollViewportRef = useRef<HTMLDivElement | null>(null)
  const virtualListRef = useRef<HTMLDivElement | null>(null)
  const sharedRowObserverRef = useRef<ResizeObserver | null>(null)
  const observedRowElementsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const elementToRowIdRef = useRef<WeakMap<Element, string>>(new WeakMap())
  const pendingRowHeightsRef = useRef<Record<string, number>>({})
  const rowHeightFrameRef = useRef<number | null>(null)
  const scrollFrameRef = useRef<number | null>(null)
  const [virtualViewport, setVirtualViewport] = useState<FileTreeVirtualViewport>({
    scrollTop: initialScrollTop,
    viewportHeight: 0
  })
  const [virtualRowHeights, setVirtualRowHeights] = useState<Record<string, number>>({})

  const virtualRowOrder = useMemo(() => createFileTreeVirtualRowOrder(virtualItems), [virtualItems])
  const virtualWindowIndex = useMemo(
    () => createFileTreeMeasuredVirtualWindowIndex(virtualRowOrder, virtualRowHeights),
    [virtualRowOrder, virtualRowHeights]
  )
  const virtualCells = useMemo(
    () =>
      queryVirtualWindowGeometry(virtualWindowIndex, virtualViewport, virtualWindowIndex.offsetAt),
    [virtualWindowIndex, virtualViewport]
  )

  const flushRowHeights = useCallback((): void => {
    rowHeightFrameRef.current = null
    const pending = pendingRowHeightsRef.current
    const pendingKeys = Object.keys(pending)
    if (pendingKeys.length === 0) return
    pendingRowHeightsRef.current = {}
    const estimate = normalizedFileTreeVirtualRowHeight(fileTreeVirtualEstimatedRowHeight)
    setVirtualRowHeights((current) => {
      let next: Record<string, number> | null = null
      for (const rowId of pendingKeys) {
        const height = pending[rowId]
        if (height === estimate) {
          if (Object.hasOwn(next ?? current, rowId)) {
            next ??= { ...current }
            delete next[rowId]
          }
        } else if ((next ?? current)[rowId] !== height) {
          next ??= { ...current }
          next[rowId] = height
        }
      }
      return next ?? current
    })
  }, [])

  const queueRowHeight = useCallback(
    (rowId: string, element: Element, measuredHeight?: number): void => {
      if (!element.isConnected) return
      const estimate = normalizedFileTreeVirtualRowHeight(fileTreeVirtualEstimatedRowHeight)
      const layoutHeight = element instanceof HTMLElement ? element.offsetHeight : 0
      const rawHeight =
        measuredHeight !== undefined && measuredHeight > 0
          ? measuredHeight
          : layoutHeight > 0
            ? layoutHeight
            : element.getBoundingClientRect().height
      const height = Math.max(estimate, normalizedFileTreeVirtualRowHeight(rawHeight))
      if (pendingRowHeightsRef.current[rowId] === height) return
      pendingRowHeightsRef.current[rowId] = height
      if (rowHeightFrameRef.current !== null) return
      rowHeightFrameRef.current = window.requestAnimationFrame(flushRowHeights)
    },
    [flushRowHeights]
  )

  const measureVirtualRow = useCallback(
    (rowId: string, element: HTMLDivElement | null): void => {
      const previousElement = observedRowElementsRef.current.get(rowId)
      if (previousElement === element) return
      if (previousElement) {
        sharedRowObserverRef.current?.unobserve(previousElement)
        elementToRowIdRef.current.delete(previousElement)
        observedRowElementsRef.current.delete(rowId)
      }
      if (!element) {
        delete pendingRowHeightsRef.current[rowId]
        return
      }

      elementToRowIdRef.current.set(element, rowId)
      observedRowElementsRef.current.set(rowId, element)
      if (typeof ResizeObserver !== 'undefined') {
        if (!sharedRowObserverRef.current) {
          sharedRowObserverRef.current = new ResizeObserver((entries) => {
            for (const entry of entries) {
              const entryRowId = elementToRowIdRef.current.get(entry.target)
              if (entryRowId !== undefined) {
                const observedHeight =
                  entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
                queueRowHeight(entryRowId, entry.target, observedHeight)
              }
            }
          })
        }
        sharedRowObserverRef.current.observe(element)
      } else {
        queueRowHeight(rowId, element)
      }
    },
    [queueRowHeight]
  )

  useEffect(() => {
    const observedElements = observedRowElementsRef.current
    return () => {
      sharedRowObserverRef.current?.disconnect()
      sharedRowObserverRef.current = null
      observedElements.clear()
      elementToRowIdRef.current = new WeakMap()
      if (rowHeightFrameRef.current !== null) {
        window.cancelAnimationFrame(rowHeightFrameRef.current)
        rowHeightFrameRef.current = null
      }
      if (scrollFrameRef.current !== null) {
        window.cancelAnimationFrame(scrollFrameRef.current)
        scrollFrameRef.current = null
      }
    }
  }, [])

  // Collapsed/deleted/filtered rows can be remeasured on remount. Retain only
  // actual corrections to the shared estimate for the current flattened tree.
  useEffect(() => {
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setVirtualRowHeights((current) => {
        if (cancelled) return current
        const keys = Object.keys(current)
        if (keys.every((id) => virtualRowOrder.rowIndexById.has(id))) return current
        return Object.fromEntries(
          keys.filter((id) => virtualRowOrder.rowIndexById.has(id)).map((id) => [id, current[id]])
        )
      })
    })
    return () => {
      cancelled = true
    }
  }, [virtualRowOrder])

  const handleContainerRef = useCallback((node: HTMLDivElement | null): void => {
    scrollViewportRef.current = node
    setScrollContainer(node)
  }, [])

  const updateVirtualViewport = useCallback(
    (node = scrollContainer): void => {
      if (!node) return
      const listTop = virtualListScrollTop(node, virtualListRef.current)
      const nextViewport = {
        scrollTop: Math.max(0, node.scrollTop - listTop),
        viewportHeight: node.clientHeight
      }
      setVirtualViewport((current) =>
        current.scrollTop === nextViewport.scrollTop &&
        current.viewportHeight === nextViewport.viewportHeight
          ? current
          : nextViewport
      )
    },
    [scrollContainer]
  )

  const handleScroll = useCallback((): void => {
    if (scrollContainer && onScrollPositionChange) {
      onScrollPositionChange(scrollContainer.scrollTop)
    }
    if (scrollFrameRef.current !== null) return
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = null
      updateVirtualViewport()
    })
  }, [onScrollPositionChange, scrollContainer, updateVirtualViewport])

  useEffect(() => {
    if (!scrollContainer || typeof ResizeObserver === 'undefined') return undefined
    updateVirtualViewport(scrollContainer)
    const observer = new ResizeObserver(() => updateVirtualViewport(scrollContainer))
    observer.observe(scrollContainer)
    return () => observer.disconnect()
  }, [scrollContainer, updateVirtualViewport])

  return {
    scrollContainer,
    scrollViewportRef,
    virtualListRef,
    virtualWindowIndex,
    virtualCells,
    measureVirtualRow,
    handleContainerRef,
    handleScroll,
    updateVirtualViewport
  }
}
