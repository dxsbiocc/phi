import type { MouseEvent as ReactMouseEvent } from 'react'

export interface HorizontalResizeDragOptions {
  event: ReactMouseEvent<HTMLElement>
  initialWidth: number
  computeWidth: (clientX: number, startX: number) => number
  onWidthChange: (width: number) => void
}

/**
 * Runs a horizontal col-resize drag session with requestAnimationFrame
 * coalescing, integer-pixel deduplication, and safe cleanup on mouseup,
 * window blur, or caller-initiated cancellation (e.g. unmount).
 */
export function startHorizontalResizeDrag({
  event,
  initialWidth,
  computeWidth,
  onWidthChange
}: HorizontalResizeDragOptions): () => void {
  event.preventDefault()
  const startX = event.clientX
  const prevCursor = document.body.style.cursor
  const prevUserSelect = document.body.style.userSelect

  let active = true
  let rafId = 0
  let pendingWidth: number | null = null
  let lastCommittedWidth = Math.round(initialWidth)

  const flushWidth = (): void => {
    rafId = 0
    if (!active || pendingWidth === null || pendingWidth === lastCommittedWidth) return
    lastCommittedWidth = pendingWidth
    onWidthChange(pendingWidth)
  }

  const cleanup = (flushPending: boolean): void => {
    if (!active) return
    if (rafId !== 0) {
      window.cancelAnimationFrame(rafId)
      rafId = 0
      if (flushPending) flushWidth()
    }
    active = false
    document.removeEventListener('mousemove', onMouseMove)
    document.removeEventListener('mouseup', onMouseUp)
    window.removeEventListener('blur', onWindowBlur)
    document.body.style.cursor = prevCursor
    document.body.style.userSelect = prevUserSelect
  }

  const onMouseMove = (moveEvent: globalThis.MouseEvent): void => {
    pendingWidth = Math.round(computeWidth(moveEvent.clientX, startX))
    if (rafId === 0) {
      rafId = window.requestAnimationFrame(flushWidth)
    }
  }

  const onMouseUp = (): void => {
    cleanup(true)
  }

  const onWindowBlur = (): void => {
    cleanup(false)
  }

  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  document.addEventListener('mousemove', onMouseMove)
  document.addEventListener('mouseup', onMouseUp)
  window.addEventListener('blur', onWindowBlur)

  return () => cleanup(false)
}
