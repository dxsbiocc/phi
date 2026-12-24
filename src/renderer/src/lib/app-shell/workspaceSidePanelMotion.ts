import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { MOTION_EASE_OUT, MOTION_PANEL_LAYOUT_MS, prefersReducedMotion } from '../motionTokens'
import type { WorkspaceSidePanelMode } from '../workspaceSidePanelMode'
import { captureAndPlaySidePanelCloseGenie, playSidePanelGenieAnimation } from './sidePanelGenie'

/**
 * Shared motion tokens, macOS Genie Effect entry/exit helpers,
 * and FLIP layout animator for the right-side workspace panel.
 */

export const SIDE_PANEL_MOTION_EASING = MOTION_EASE_OUT
export const SIDE_PANEL_LAYOUT_MS = MOTION_PANEL_LAYOUT_MS
const SIDE_PANEL_ICON_BUMP_MS = 280

export { captureAndPlaySidePanelCloseGenie }

export function triggerSidePanelIconBump(mode: WorkspaceSidePanelMode): void {
  if (prefersReducedMotion()) return
  const iconEl = document.querySelector<HTMLButtonElement>(
    `[data-phi-workspace-panel-toggle="${mode}"]`
  )
  if (!iconEl || typeof iconEl.animate !== 'function') return
  iconEl.animate(
    [
      { transform: 'scale(1)' },
      { transform: 'scale(1.25)', offset: 0.36 },
      { transform: 'scale(0.94)', offset: 0.72 },
      { transform: 'scale(1)' }
    ],
    {
      duration: SIDE_PANEL_ICON_BUMP_MS,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
    }
  )
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

interface SlotRectSnapshot {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

function captureSlotRects(
  elements: Map<WorkspaceSidePanelMode, HTMLDivElement>
): Map<WorkspaceSidePanelMode, SlotRectSnapshot> {
  const rects = new Map<WorkspaceSidePanelMode, SlotRectSnapshot>()
  for (const [mode, element] of elements) {
    const rect = element.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      rects.set(mode, {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height
      })
    }
  }
  return rects
}

function playSlotAnimation(
  animations: Map<WorkspaceSidePanelMode, Animation>,
  mode: WorkspaceSidePanelMode,
  element: HTMLDivElement,
  frames: Keyframe[],
  duration: number,
  easing: string = SIDE_PANEL_MOTION_EASING
): void {
  if (typeof element.animate !== 'function') return
  animations.get(mode)?.cancel()
  const animation = element.animate(frames, {
    duration,
    easing
  })
  animations.set(mode, animation)
  animation.onfinish = () => {
    if (animations.get(mode) === animation) animations.delete(mode)
  }
  animation.oncancel = () => {
    if (animations.get(mode) === animation) animations.delete(mode)
  }
}

function animateSlotEnterWithGenie(
  mode: WorkspaceSidePanelMode,
  element: HTMLDivElement,
  precomputedRect: SlotRectSnapshot,
  genieCancels: Map<WorkspaceSidePanelMode, () => void>
): void {
  genieCancels.get(mode)?.()
  const cancel = playSidePanelGenieAnimation({
    mode,
    panelEl: element,
    title: element.getAttribute('aria-label') || mode,
    direction: 'open',
    precomputedRect,
    useSettledIconPosition: true,
    onComplete: () => {
      if (genieCancels.get(mode) === cancel) genieCancels.delete(mode)
    }
  })
  genieCancels.set(mode, cancel)
}

function animateSlotTransition(params: {
  mode: WorkspaceSidePanelMode
  element: HTMLDivElement
  prevRect: SlotRectSnapshot | undefined
  nextRect: SlotRectSnapshot
  animations: Map<WorkspaceSidePanelMode, Animation>
  genieCancels: Map<WorkspaceSidePanelMode, () => void>
}): void {
  const { mode, element, prevRect, nextRect, animations, genieCancels } = params
  if (!prevRect) {
    animateSlotEnterWithGenie(mode, element, nextRect, genieCancels)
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
    [{ transform: `translate3d(${dx}px, ${dy}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }],
    SIDE_PANEL_LAYOUT_MS
  )
}

/**
 * Animates side-panel slot cards with macOS Genie Effect entry from their
 * top-right toolbar icon and GPU-composited FLIP transitions whenever the slot
 * arrangement changes (add/remove, stack/split, maximize/restore), while
 * keeping manual drag-resize 1:1 with zero lag.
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
  const genieCancelsRef = useRef(new Map<WorkspaceSidePanelMode, () => void>())

  const signature = `${visibleSlots.join(',')}|${columnCount}|${maximized ?? ''}`

  useIsomorphicLayoutEffect(() => {
    const elements = elementsRef.current
    const animations = animationsRef.current
    const genieCancels = genieCancelsRef.current

    const cancelAllActive = (): void => {
      if (animations.size > 0) {
        for (const animation of animations.values()) animation.cancel()
        animations.clear()
      }
      if (genieCancels.size > 0) {
        for (const cancel of genieCancels.values()) cancel()
        genieCancels.clear()
      }
    }

    if (isResizing || prefersReducedMotion()) {
      cancelAllActive()
      prevSignatureRef.current = signature
      return
    }

    const prevSignature = prevSignatureRef.current
    const isInitialMount = prevSignature === null
    const signatureChanged = !isInitialMount && prevSignature !== signature

    if (signatureChanged) {
      cancelAllActive()
    }

    if (!isInitialMount && !signatureChanged && (animations.size > 0 || genieCancels.size > 0)) {
      return
    }

    const nextRects = captureSlotRects(elements)

    if (isInitialMount) {
      for (const [mode, element] of elements) {
        const nextRect = nextRects.get(mode)
        if (!nextRect) continue
        animateSlotEnterWithGenie(mode, element, nextRect, genieCancels)
      }
    } else if (signatureChanged) {
      for (const [mode, element] of elements) {
        const nextRect = nextRects.get(mode)
        if (!nextRect) continue
        animateSlotTransition({
          mode,
          element,
          prevRect: prevRectsRef.current.get(mode),
          nextRect,
          animations,
          genieCancels
        })
      }
    }

    prevRectsRef.current = nextRects
    prevSignatureRef.current = signature
  }, [signature, width, isResizing])

  useEffect(() => {
    const animations = animationsRef.current
    const genieCancels = genieCancelsRef.current
    return () => {
      for (const animation of animations.values()) animation.cancel()
      animations.clear()
      for (const cancel of genieCancels.values()) cancel()
      genieCancels.clear()
    }
  }, [])

  return useCallback((mode: WorkspaceSidePanelMode, node: HTMLDivElement | null): void => {
    if (node) elementsRef.current.set(mode, node)
    else elementsRef.current.delete(mode)
  }, [])
}
