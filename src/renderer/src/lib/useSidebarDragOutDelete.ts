import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { DragStartEvent } from '@dnd-kit/core'
import { isPointOutsideDragDeleteBounds } from './sessionSidebarShared'

function extractActivatorPoint(event: DragStartEvent): { x: number; y: number } | null {
  const activator = event.activatorEvent as MouseEvent | PointerEvent | undefined
  if (activator && typeof activator.clientX === 'number' && typeof activator.clientY === 'number') {
    return { x: activator.clientX, y: activator.clientY }
  }
  return null
}

function attachDragWindowListeners(
  boundsElement: HTMLElement | null,
  onPointMove: (point: { x: number; y: number }, outside: boolean) => void,
  onBlur: () => void
): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => undefined
  }
  // Measure once at drag start instead of calling getBoundingClientRect() on
  // every pointermove (avoiding 60-120Hz synchronous layout thrashing).
  const cachedBounds = boundsElement?.getBoundingClientRect() ?? null
  const onPointerMove = cachedBounds
    ? (moveEvent: PointerEvent): void => {
        const point = { x: moveEvent.clientX, y: moveEvent.clientY }
        onPointMove(point, isPointOutsideDragDeleteBounds(point, cachedBounds))
      }
    : null

  if (onPointerMove) window.addEventListener('pointermove', onPointerMove, { passive: true })
  window.addEventListener('blur', onBlur)
  return () => {
    if (onPointerMove) window.removeEventListener('pointermove', onPointerMove)
    window.removeEventListener('blur', onBlur)
  }
}

export function useSidebarDragOutDelete(boundsRef: RefObject<HTMLElement | null>): {
  activeDragId: string | null
  dragDeleteId: string | null
  handleDragStart: (event: DragStartEvent) => void
  consumeDragEndOutside: () => boolean
  consumeDragEndOutsidePoint: () => {
    outside: boolean
    point: { x: number; y: number } | null
  }
  handleDragCancel: () => void
} {
  const [activeDragId, setActiveDragId] = useState<string | null>(null)
  const [dragDeleteId, setDragDeleteId] = useState<string | null>(null)
  const activeIdRef = useRef<string | null>(null)
  const outsideRef = useRef(false)
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)
  const cleanupRef = useRef<(() => void) | null>(null)

  const stopTracking = useCallback((): void => {
    cleanupRef.current?.()
    cleanupRef.current = null
    activeIdRef.current = null
    outsideRef.current = false
    lastPointerRef.current = null
    setActiveDragId(null)
    setDragDeleteId(null)
  }, [])

  useEffect(() => () => cleanupRef.current?.(), [])

  const handleDragStart = useCallback(
    (event: DragStartEvent): void => {
      stopTracking()
      const activeId = String(event.active.id)
      activeIdRef.current = activeId
      outsideRef.current = false
      lastPointerRef.current = extractActivatorPoint(event)
      setActiveDragId(activeId)

      cleanupRef.current = attachDragWindowListeners(
        boundsRef.current,
        (point, nextOutside) => {
          lastPointerRef.current = point
          if (nextOutside === outsideRef.current) return
          outsideRef.current = nextOutside
          setDragDeleteId(nextOutside ? activeIdRef.current : null)
        },
        stopTracking
      )
    },
    [boundsRef, stopTracking]
  )

  const consumeDragEndOutsidePoint = useCallback((): {
    outside: boolean
    point: { x: number; y: number } | null
  } => {
    const result = { outside: outsideRef.current, point: lastPointerRef.current }
    stopTracking()
    return result
  }, [stopTracking])

  const consumeDragEndOutside = useCallback(
    (): boolean => consumeDragEndOutsidePoint().outside,
    [consumeDragEndOutsidePoint]
  )

  return {
    activeDragId,
    dragDeleteId,
    handleDragStart,
    consumeDragEndOutside,
    consumeDragEndOutsidePoint,
    handleDragCancel: stopTracking
  }
}
