import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { startHorizontalResizeDrag } from '../horizontalResizeDrag'
import {
  prefersReducedMotion,
  SIDE_PANEL_CLOSE_MS,
  type WorkspaceSidePanelClosingSnapshot
} from './workspaceSidePanelMotion'

import {
  closeWorkspaceSidePanelMode,
  emptyWorkspaceSidePanelState,
  openWorkspaceSidePanelMode,
  toggleWorkspaceSidePanelMaximized,
  toggleWorkspaceSidePanelModeForLayout,
  workspaceSidePanelWidthForViewport,
  type WorkspaceSidePanelMode,
  type WorkspaceSidePanelState
} from '../workspaceSidePanelMode'

/**
 * Owns the docked workspace side panel: which modes are open, how wide it is,
 * whether it docks or floats, and the drag-to-resize gesture.
 *
 * It does not decide *what* each slot renders, and it does not know about the
 * browser link coordinator — callers that must react to a toggle wrap the
 * returned actions instead of the hook learning about them.
 */

/** Width of a single docked column before the user drags it. */
const defaultWorkspaceSidePanelWidth = 340
export const minWorkspaceSidePanelWidth = 240
export const maxWorkspaceSidePanelWidth = 520
/** Gap between side-by-side columns when 3 or 4 panels are docked (matches workspacePanelGap = 8px). */
const workspaceSidePanelColumnGap = 8
/** Below this viewport width the panel floats over the workspace instead of docking. */
const overlayViewportWidth = 1100
/** Two slots may share the dock only when the window is this large. */
const splitViewportWidth = 1200
const splitViewportHeight = 640
/** Gap kept between a floating panel and the window edge. */
const overlayViewportGutter = 16

type ViewportSize = { width: number; height: number }

function readViewportSize(): ViewportSize {
  return { width: window.innerWidth, height: window.innerHeight }
}

/**
 * Drags the docked panel wider or narrower. The width is applied live and
 * clamped to the same bounds the layout uses, so a drag can never produce a
 * panel the responsive rules would immediately override.
 */
function beginSidePanelResize(
  event: MouseEvent<HTMLDivElement>,
  startWidth: number,
  applyWidth: (width: number) => void
): () => void {
  return startHorizontalResizeDrag({
    event,
    initialWidth: startWidth,
    computeWidth: (clientX, startX) =>
      Math.min(
        maxWorkspaceSidePanelWidth,
        Math.max(minWorkspaceSidePanelWidth, startWidth - (clientX - startX))
      ),
    onWidthChange: applyWidth
  })
}

export type WorkspaceSidePanelController = {
  state: WorkspaceSidePanelState
  slots: WorkspaceSidePanelMode[]
  /** True when no slot is open, i.e. the main column owns the full width. */
  collapsed: boolean
  /** Whether two slots may be shown side by side at the current window size. */
  canSplit: boolean
  /** The panel currently floats above the workspace instead of docking beside it. */
  overlay: boolean
  /** Presentation mode latched when the panel opens so overlay flips never replay enter keyframes. */
  enterOverlay: boolean
  /** Rendered width, already clamped to the viewport. */
  activeWidth: number
  /** In a narrow window with several slots, the one that may stay visible. */
  singleVisibleMode: WorkspaceSidePanelMode | null
  /** True while the user is actively dragging the resize handle. */
  isResizing: boolean
  /** Non-null briefly after the last slot closes so the shell can animate out cleanly. */
  closingSnapshot: WorkspaceSidePanelClosingSnapshot | null
  /** Last open panel state retained briefly during exit so real content glides out smoothly. */
  closingState: WorkspaceSidePanelState | null
  treeRevision: number
  open: (mode: WorkspaceSidePanelMode) => void
  close: (mode: WorkspaceSidePanelMode) => void
  toggleForLayout: (mode: WorkspaceSidePanelMode) => void
  toggleMaximized: (mode: WorkspaceSidePanelMode) => void
  /** Bumps the revision so file trees reload what they show. */
  refreshTree: () => void
  startResize: (event: MouseEvent<HTMLDivElement>) => void
}

function useViewportSize(): ViewportSize {
  const [viewport, setViewport] = useState<ViewportSize>(readViewportSize)
  useEffect(() => {
    let rafId = 0
    const onResize = (): void => {
      if (rafId !== 0) return
      rafId = window.requestAnimationFrame(() => {
        rafId = 0
        const next = readViewportSize()
        setViewport((previous) =>
          previous.width === next.width && previous.height === next.height ? previous : next
        )
      })
    }
    window.addEventListener('resize', onResize, { passive: true })
    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId)
      window.removeEventListener('resize', onResize)
    }
  }, [])
  return viewport
}

function computeSidePanelLayout({
  viewport,
  state,
  width,
  navigationWidth
}: {
  viewport: ViewportSize
  state: WorkspaceSidePanelState
  width: number
  navigationWidth: number
}): {
  canSplit: boolean
  overlay: boolean
  activeWidth: number
  singleVisibleMode: WorkspaceSidePanelMode | null
} {
  const canSplit = viewport.width >= splitViewportWidth && viewport.height >= splitViewportHeight
  const slots = state.slots
  const singleColumnWidth = workspaceSidePanelWidthForViewport({
    preferredWidth: width,
    viewportWidth: viewport.width,
    navigationWidth,
    compactMinimum: minWorkspaceSidePanelWidth,
    maximum: maxWorkspaceSidePanelWidth
  })
  const twoColumnActive = canSplit && state.maximized === null && slots.length > 2
  const twoColumnWidth = workspaceSidePanelWidthForViewport({
    preferredWidth: width * 2 + workspaceSidePanelColumnGap,
    viewportWidth: viewport.width,
    navigationWidth,
    compactMinimum: minWorkspaceSidePanelWidth * 2 + workspaceSidePanelColumnGap,
    maximum: maxWorkspaceSidePanelWidth * 2 + workspaceSidePanelColumnGap
  })
  const effectiveWidth = twoColumnActive ? twoColumnWidth : singleColumnWidth
  const minDockedWidth = twoColumnActive
    ? minWorkspaceSidePanelWidth * 2 + workspaceSidePanelColumnGap
    : minWorkspaceSidePanelWidth
  const overlay = viewport.width < overlayViewportWidth || effectiveWidth < minDockedWidth
  const activeWidth = overlay
    ? Math.min(width, Math.max(0, viewport.width - overlayViewportGutter))
    : effectiveWidth
  const singleVisibleMode =
    !canSplit && slots.length > 1 ? (state.active ?? slots.at(-1) ?? null) : null
  return { canSplit, overlay, activeWidth, singleVisibleMode }
}

interface SidePanelClosingEntry {
  snapshot: WorkspaceSidePanelClosingSnapshot
  state: WorkspaceSidePanelState
}

function useSidePanelClosingSnapshot({
  activeWidth,
  overlay
}: {
  activeWidth: number
  overlay: boolean
}): {
  closingSnapshot: WorkspaceSidePanelClosingSnapshot | null
  closingState: WorkspaceSidePanelState | null
  clearClosingSnapshot: () => void
  scheduleClosingSnapshot: (nextClosingState: WorkspaceSidePanelState) => void
} {
  const [closing, setClosing] = useState<SidePanelClosingEntry | null>(null)
  const closingTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (closingTimerRef.current !== null) {
        window.clearTimeout(closingTimerRef.current)
        closingTimerRef.current = null
      }
    }
  }, [])

  const clearClosingSnapshot = useCallback((): void => {
    if (closingTimerRef.current !== null) {
      window.clearTimeout(closingTimerRef.current)
      closingTimerRef.current = null
    }
    setClosing((prev) => (prev === null ? prev : null))
  }, [])

  const scheduleClosingSnapshot = useCallback(
    (nextClosingState: WorkspaceSidePanelState): void => {
      if (prefersReducedMotion()) return
      if (closingTimerRef.current !== null) {
        window.clearTimeout(closingTimerRef.current)
      }
      setClosing({
        state: nextClosingState,
        snapshot: { width: activeWidth, overlay }
      })
      closingTimerRef.current = window.setTimeout(() => {
        closingTimerRef.current = null
        setClosing(null)
      }, SIDE_PANEL_CLOSE_MS)
    },
    [activeWidth, overlay]
  )

  return {
    closingSnapshot: closing?.snapshot ?? null,
    closingState: closing?.state ?? null,
    clearClosingSnapshot,
    scheduleClosingSnapshot
  }
}

function useSidePanelResize(
  width: number,
  setWidth: (width: number) => void
): { isResizing: boolean; startResize: (event: MouseEvent<HTMLDivElement>) => void } {
  const [isResizing, setIsResizing] = useState(false)
  const resizeCancelRef = useRef<(() => void) | null>(null)
  useEffect(() => () => resizeCancelRef.current?.(), [])

  const startResize = useCallback(
    (event: MouseEvent<HTMLDivElement>): void => {
      resizeCancelRef.current?.()
      setIsResizing(true)
      const stopDrag = beginSidePanelResize(event, width, setWidth)
      const finishResize = (): void => {
        setIsResizing(false)
        document.removeEventListener('mouseup', finishResize)
        window.removeEventListener('blur', finishResize)
      }
      document.addEventListener('mouseup', finishResize, { once: true })
      window.addEventListener('blur', finishResize, { once: true })
      resizeCancelRef.current = () => {
        stopDrag()
        finishResize()
      }
    },
    [setWidth, width]
  )

  return { isResizing, startResize }
}

export function useWorkspaceSidePanel(options: {
  /** Width already taken by the activity bar and the navigation sidebar. */
  navigationWidth: number
}): WorkspaceSidePanelController {
  const viewport = useViewportSize()
  const [state, setState] = useState<WorkspaceSidePanelState>(emptyWorkspaceSidePanelState)
  const stateRef = useRef(state)
  useLayoutEffect(() => {
    stateRef.current = state
  }, [state])
  const [width, setWidth] = useState(defaultWorkspaceSidePanelWidth)
  const [treeRevision, setTreeRevision] = useState(0)

  const { canSplit, overlay, activeWidth, singleVisibleMode } = computeSidePanelLayout({
    viewport,
    state,
    width,
    navigationWidth: options.navigationWidth
  })
  const overlayRef = useRef(overlay)
  useLayoutEffect(() => {
    overlayRef.current = overlay
  }, [overlay])
  const [enterOverlay, setEnterOverlay] = useState(overlay)
  const { closingSnapshot, closingState, clearClosingSnapshot, scheduleClosingSnapshot } =
    useSidePanelClosingSnapshot({ activeWidth, overlay })
  const { isResizing, startResize } = useSidePanelResize(width, setWidth)

  const open = useCallback(
    (mode: WorkspaceSidePanelMode): void => {
      clearClosingSnapshot()
      const current = stateRef.current
      const next = openWorkspaceSidePanelMode(current, mode)
      if (current.slots.length === 0 && next.slots.length > 0) {
        setEnterOverlay(overlayRef.current)
      }
      stateRef.current = next
      setState(next)
    },
    [clearClosingSnapshot]
  )
  const close = useCallback(
    (mode: WorkspaceSidePanelMode): void => {
      const current = stateRef.current
      const next = closeWorkspaceSidePanelMode(current, mode)
      stateRef.current = next
      setState(next)
      if (current.slots.length > 0 && next.slots.length === 0) {
        scheduleClosingSnapshot(current)
      }
    },
    [scheduleClosingSnapshot]
  )
  const toggleForLayout = useCallback(
    (mode: WorkspaceSidePanelMode): void => {
      const current = stateRef.current
      const next = toggleWorkspaceSidePanelModeForLayout(current, mode, canSplit)
      if (current.slots.length === 0 && next.slots.length > 0) {
        setEnterOverlay(overlayRef.current)
      }
      stateRef.current = next
      setState(next)
      if (next.slots.length > 0) clearClosingSnapshot()
      else if (current.slots.length > 0) scheduleClosingSnapshot(current)
    },
    [canSplit, clearClosingSnapshot, scheduleClosingSnapshot]
  )
  const toggleMaximized = useCallback((mode: WorkspaceSidePanelMode): void => {
    setState((current) => toggleWorkspaceSidePanelMaximized(current, mode))
  }, [])
  const refreshTree = useCallback((): void => {
    setTreeRevision((value) => value + 1)
  }, [])

  return {
    state,
    slots: state.slots,
    collapsed: state.slots.length === 0,
    canSplit,
    overlay,
    enterOverlay,
    activeWidth,
    singleVisibleMode,
    isResizing,
    closingSnapshot,
    closingState,
    treeRevision,
    open,
    close,
    toggleForLayout,
    toggleMaximized,
    refreshTree,
    startResize
  }
}
