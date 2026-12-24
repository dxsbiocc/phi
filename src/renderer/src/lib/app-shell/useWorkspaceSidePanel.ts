import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { startHorizontalResizeDrag } from '../horizontalResizeDrag'
import {
  captureAndPlaySidePanelCloseGenie,
  triggerSidePanelIconBump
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
 */

const defaultWorkspaceSidePanelWidth = 340
export const minWorkspaceSidePanelWidth = 240
export const maxWorkspaceSidePanelWidth = 520
const workspaceSidePanelColumnGap = 8
const overlayViewportWidth = 1100
const splitViewportWidth = 1200
const splitViewportHeight = 640
const overlayViewportGutter = 16

type ViewportSize = { width: number; height: number }

function readViewportSize(): ViewportSize {
  return { width: window.innerWidth, height: window.innerHeight }
}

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
  collapsed: boolean
  canSplit: boolean
  overlay: boolean
  activeWidth: number
  singleVisibleMode: WorkspaceSidePanelMode | null
  isResizing: boolean
  treeRevision: number
  open: (mode: WorkspaceSidePanelMode) => void
  close: (mode: WorkspaceSidePanelMode) => void
  toggleForLayout: (mode: WorkspaceSidePanelMode) => void
  toggleMaximized: (mode: WorkspaceSidePanelMode) => void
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
  const { isResizing, startResize } = useSidePanelResize(width, setWidth)

  const closeSlotWithGenie = useCallback((mode: WorkspaceSidePanelMode): void => {
    const current = stateRef.current
    if (!current.slots.includes(mode)) return
    captureAndPlaySidePanelCloseGenie(mode, () => triggerSidePanelIconBump(mode))
    const next = closeWorkspaceSidePanelMode(current, mode)
    stateRef.current = next
    setState(next)
  }, [])

  const open = useCallback((mode: WorkspaceSidePanelMode): void => {
    const next = openWorkspaceSidePanelMode(stateRef.current, mode)
    stateRef.current = next
    setState(next)
  }, [])

  const close = useCallback(
    (mode: WorkspaceSidePanelMode): void => {
      closeSlotWithGenie(mode)
    },
    [closeSlotWithGenie]
  )

  const toggleForLayout = useCallback(
    (mode: WorkspaceSidePanelMode): void => {
      const current = stateRef.current
      const next = toggleWorkspaceSidePanelModeForLayout(current, mode, canSplit)
      if (next.slots.length < current.slots.length && !next.slots.includes(mode)) {
        closeSlotWithGenie(mode)
        return
      }
      stateRef.current = next
      setState(next)
    },
    [canSplit, closeSlotWithGenie]
  )

  const toggleMaximized = useCallback((mode: WorkspaceSidePanelMode): void => {
    const next = toggleWorkspaceSidePanelMaximized(stateRef.current, mode)
    stateRef.current = next
    setState(next)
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
    activeWidth,
    singleVisibleMode,
    isResizing,
    treeRevision,
    open,
    close,
    toggleForLayout,
    toggleMaximized,
    refreshTree,
    startResize
  }
}
