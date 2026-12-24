import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { keyframes } from '@mui/system'
import {
  MOTION_EASE_EXIT,
  MOTION_EASE_OUT,
  MOTION_PANEL_CLOSE_MS,
  MOTION_PANEL_LAYOUT_MS,
  MOTION_PANEL_OPEN_MS,
  prefersReducedMotion
} from '../motionTokens'
import type { WorkspaceSidePanelMode } from '../workspaceSidePanelMode'

/**
 * Shared motion tokens, CSS keyframes, and FLIP layout animator for the
 * right-side workspace panel (open/close, slot glide, and expand/shrink).
 */

export const SIDE_PANEL_MOTION_EASING = MOTION_EASE_OUT
export const SIDE_PANEL_EXIT_EASING = MOTION_EASE_EXIT
export const SIDE_PANEL_OPEN_MS = MOTION_PANEL_OPEN_MS
export const SIDE_PANEL_CLOSE_MS = MOTION_PANEL_CLOSE_MS
export const SIDE_PANEL_LAYOUT_MS = MOTION_PANEL_LAYOUT_MS
export const SIDE_PANEL_SLOT_ENTER_MS = 240

export { prefersReducedMotion }

export interface WorkspaceSidePanelClosingSnapshot {
  width: number
  overlay: boolean
}

export const sidePanelDockEnterKeyframes = keyframes`
  from {
    width: 0px;
    opacity: 0;
  }
  to {
    width: var(--phi-side-panel-width);
    opacity: 1;
  }
`

export const sidePanelOverlayEnterKeyframes = keyframes`
  from {
    opacity: 0;
    transform: translate3d(24px, 0, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
`

export const sidePanelInnerEnterKeyframes = keyframes`
  from {
    transform: translate3d(16px, 0, 0);
  }
  to {
    transform: translate3d(0, 0, 0);
  }
`

export const sidePanelInnerExitKeyframes = keyframes`
  from {
    transform: translate3d(0, 0, 0);
  }
  to {
    transform: translate3d(14px, 0, 0);
  }
`

export const sidePanelDockExitKeyframes = keyframes`
  from {
    width: var(--phi-side-panel-width);
    opacity: 1;
  }
  to {
    width: 0px;
    opacity: 0;
  }
`

export const sidePanelOverlayExitKeyframes = keyframes`
  from {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
  to {
    opacity: 0;
    transform: translate3d(26px, 0, 0);
  }
`

export const sidePanelMaximizeExitKeyframes = keyframes`
  from {
    opacity: 1;
    transform: scale(1);
  }
  to {
    opacity: 0;
    transform: scale(0.98);
  }
`

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

interface SlotRectSnapshot {
  left: number
  top: number
}

function captureSlotRects(
  elements: Map<WorkspaceSidePanelMode, HTMLDivElement>
): Map<WorkspaceSidePanelMode, SlotRectSnapshot> {
  const rects = new Map<WorkspaceSidePanelMode, SlotRectSnapshot>()
  for (const [mode, element] of elements) {
    const rect = element.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      rects.set(mode, { left: rect.left, top: rect.top })
    }
  }
  return rects
}

function playSlotAnimation(
  animations: Map<WorkspaceSidePanelMode, Animation>,
  mode: WorkspaceSidePanelMode,
  element: HTMLDivElement,
  frames: Keyframe[],
  duration: number
): void {
  if (typeof element.animate !== 'function') return
  animations.get(mode)?.cancel()
  const animation = element.animate(frames, {
    duration,
    easing: SIDE_PANEL_MOTION_EASING
  })
  animations.set(mode, animation)
  animation.onfinish = () => {
    if (animations.get(mode) === animation) animations.delete(mode)
  }
  animation.oncancel = () => {
    if (animations.get(mode) === animation) animations.delete(mode)
  }
}

function animateSlotTransition(params: {
  mode: WorkspaceSidePanelMode
  element: HTMLDivElement
  prevRect: SlotRectSnapshot | undefined
  nextRect: SlotRectSnapshot
  animations: Map<WorkspaceSidePanelMode, Animation>
}): void {
  const { mode, element, prevRect, nextRect, animations } = params
  if (!prevRect) {
    playSlotAnimation(
      animations,
      mode,
      element,
      [
        { opacity: 0, transform: 'translate3d(14px, 6px, 0) scale(0.97)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
      ],
      SIDE_PANEL_SLOT_ENTER_MS
    )
    return
  }

  // Position-only FLIP: avoid non-uniform scale(sx, sy) which stretches/squashes
  // live slot typography and fights inner Motion layout projections when another
  // sub-panel opens or closes.
  const dx = prevRect.left - nextRect.left
  const dy = prevRect.top - nextRect.top
  if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) return

  playSlotAnimation(
    animations,
    mode,
    element,
    [
      { transform: `translate3d(${dx}px, ${dy}px, 0)` },
      { transform: 'translate3d(0, 0, 0)' }
    ],
    SIDE_PANEL_LAYOUT_MS
  )
}

/**
 * Animates side-panel slot cards with GPU-composited FLIP transitions whenever
 * the slot arrangement changes (add/remove, stack/split, maximize/restore),
 * while keeping manual drag-resize 1:1 with zero lag.
 */
export function useWorkspaceSidePanelFlip(options: {
  visibleSlots: readonly WorkspaceSidePanelMode[]
  columnCount: number
  maximized: WorkspaceSidePanelMode | null
  width: number | string
  isResizing: boolean
}): (mode: WorkspaceSidePanelMode, node: HTMLDivElement | null) => void {
  const { visibleSlots, columnCount, maximized, width, isResizing } = options
  const elementsRef = useRef(new Map<WorkspaceSidePanelMode, HTMLDivElement>())
  const prevRectsRef = useRef(new Map<WorkspaceSidePanelMode, SlotRectSnapshot>())
  const prevSignatureRef = useRef<string | null>(null)
  const animationsRef = useRef(new Map<WorkspaceSidePanelMode, Animation>())

  const signature = `${visibleSlots.join(',')}|${columnCount}|${maximized ?? ''}`

  useIsomorphicLayoutEffect(() => {
    const elements = elementsRef.current
    const animations = animationsRef.current

    // During active drag-resize, cancel any running WAAPI transition and skip
    // forced layout reads entirely; fresh rects are captured once drag ends.
    if (isResizing) {
      if (animations.size > 0) {
        for (const animation of animations.values()) animation.cancel()
        animations.clear()
      }
      prevSignatureRef.current = signature
      return
    }

    const prevSignature = prevSignatureRef.current
    const signatureChanged = prevSignature !== null && prevSignature !== signature

    // Cancel any in-flight WAAPI transform before measuring when layout changed
    // so nextRects captures the true layout coordinates rather than a mid-flight offset.
    if (signatureChanged && animations.size > 0) {
      for (const animation of animations.values()) animation.cancel()
      animations.clear()
    }

    if (prefersReducedMotion()) {
      if (animations.size > 0) {
        for (const animation of animations.values()) animation.cancel()
        animations.clear()
      }
      prevSignatureRef.current = signature
      return
    }

    // If an animation is still in flight on a width-only tick (no signature change),
    // leave it running untouched instead of cancelling or measuring a mid-flight rect.
    if (!signatureChanged && animations.size > 0) return

    const nextRects = captureSlotRects(elements)

    if (signatureChanged) {
      for (const [mode, element] of elements) {
        const nextRect = nextRects.get(mode)
        if (!nextRect) continue
        animateSlotTransition({
          mode,
          element,
          prevRect: prevRectsRef.current.get(mode),
          nextRect,
          animations
        })
      }
    }

    prevRectsRef.current = nextRects
    prevSignatureRef.current = signature
  }, [signature, width, isResizing])

  useEffect(() => {
    const animations = animationsRef.current
    return () => {
      for (const animation of animations.values()) animation.cancel()
      animations.clear()
    }
  }, [])

  return useCallback((mode: WorkspaceSidePanelMode, node: HTMLDivElement | null): void => {
    if (node) elementsRef.current.set(mode, node)
    else elementsRef.current.delete(mode)
  }, [])
}
