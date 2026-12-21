import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { DragStartEvent } from '@dnd-kit/core'
import { isPointOutsideDragDeleteBounds } from './sessionSidebarShared'

export function useSidebarDragOutDelete(boundsRef: RefObject<HTMLElement | null>): {
  activeDragId: string | null
  dragDeleteId: string | null
  handleDragStart: (event: DragStartEvent) => void
  consumeDragEndOutside: () => boolean
  handleDragCancel: () => void
} {
  const [activeDragId, setActiveDragId] = useState<string | null>(null)
  const [dragDeleteId, setDragDeleteId] = useState<string | null>(null)
  const activeIdRef = useRef<string | null>(null)
  const outsideRef = useRef(false)
  const cleanupRef = useRef<(() => void) | null>(null)

  const stopTracking = useCallback((): void => {
    cleanupRef.current?.()
    cleanupRef.current = null
    activeIdRef.current = null
    outsideRef.current = false
    setActiveDragId(null)
    setDragDeleteId(null)
  }, [])

  useEffect(
    () => () => {
      cleanupRef.current?.()
      cleanupRef.current = null
    },
    []
  )

  const handleDragStart = useCallback(
    (event: DragStartEvent): void => {
      stopTracking()
      const activeId = String(event.active.id)
      activeIdRef.current = activeId
      outsideRef.current = false
      setActiveDragId(activeId)

      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return

      // Measure once at drag start instead of calling getBoundingClientRect()
      // on every pointermove (which forces synchronous layout after transform
      // writes and causes 60-120Hz layout thrashing).
      const cachedBounds = boundsRef.current?.getBoundingClientRect() ?? null
      const onPointerMove = cachedBounds
        ? (moveEvent: PointerEvent): void => {
            const nextOutside = isPointOutsideDragDeleteBounds(
              { x: moveEvent.clientX, y: moveEvent.clientY },
              cachedBounds
            )
            if (nextOutside === outsideRef.current) return
            outsideRef.current = nextOutside
            setDragDeleteId(nextOutside ? activeIdRef.current : null)
          }
        : null

      // Ensure drag UI state (pointer-events suppression, floating overlay)
      // never stays stuck if the window loses focus mid-drag.
      const onWindowBlur = (): void => {
        stopTracking()
      }

      if (onPointerMove) {
        window.addEventListener('pointermove', onPointerMove, { passive: true })
      }
      window.addEventListener('blur', onWindowBlur)
      cleanupRef.current = () => {
        if (onPointerMove) {
          window.removeEventListener('pointermove', onPointerMove)
        }
        window.removeEventListener('blur', onWindowBlur)
      }
    },
    [boundsRef, stopTracking]
  )

  const consumeDragEndOutside = useCallback((): boolean => {
    const wasOutside = outsideRef.current
    stopTracking()
    return wasOutside
  }, [stopTracking])

  const handleDragCancel = useCallback((): void => {
    stopTracking()
  }, [stopTracking])

  return {
    activeDragId,
    dragDeleteId,
    handleDragStart,
    consumeDragEndOutside,
    handleDragCancel
  }
}
