import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { BrowserRendererBridge, BrowserViewport } from '../../../../../shared/browserTypes'

interface BrowserViewportRect {
  x: number
  y: number
  width: number
  height: number
}

export function browserViewportRectsOverlap(
  viewport: BrowserViewportRect,
  overlay: BrowserViewportRect
): boolean {
  if (viewport.width <= 0 || viewport.height <= 0 || overlay.width <= 0 || overlay.height <= 0) {
    return false
  }
  return (
    Math.min(viewport.x + viewport.width, overlay.x + overlay.width) >
      Math.max(viewport.x, overlay.x) &&
    Math.min(viewport.y + viewport.height, overlay.y + overlay.height) >
      Math.max(viewport.y, overlay.y)
  )
}

export interface BrowserViewportScheduler {
  schedule(): void
  cancelPending(): void
  hide(): void
  dispose(): void
}

export function createBrowserViewportScheduler(options: {
  bridge: BrowserRendererBridge
  sessionId: string
  sessionGeneration: number
  tabId: string
  getRect: () => BrowserViewportRect | null
  requestFrame: (callback: (time: number) => void) => number
  cancelFrame: (id: number) => void
  onViewportApplied?: (viewport: BrowserViewport | null) => void
}): BrowserViewportScheduler {
  let disposed = false
  let frameId: number | null = null
  let latestSeq = 0

  const cancelPending = (): void => {
    if (frameId !== null) options.cancelFrame(frameId)
    frameId = null
  }
  const send = (viewport: BrowserViewport | null): void => {
    const seq = ++latestSeq
    void options.bridge
      .setViewport({
        sessionId: options.sessionId,
        sessionGeneration: options.sessionGeneration,
        tabId: options.tabId,
        viewport
      })
      .then(() => {
        if (!disposed && seq === latestSeq) options.onViewportApplied?.(viewport)
      })
      .catch(() => undefined)
  }
  const measure = (): void => {
    frameId = null
    if (disposed) return
    try {
      const rect = options.getRect()
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        send(null)
        return
      }
      send({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })
    } catch {
      send(null)
    }
  }
  const hide = (): void => {
    if (disposed) return
    cancelPending()
    send(null)
  }

  return {
    schedule: () => {
      if (disposed || frameId !== null) return
      frameId = options.requestFrame(measure)
    },
    cancelPending,
    hide,
    dispose: () => {
      if (disposed) return
      hide()
      disposed = true
    }
  }
}

function isHiddenOverlaySubtree(element: Element): boolean {
  return (
    element.classList.contains('MuiModal-hidden') ||
    element.hasAttribute('hidden') ||
    element.getAttribute('aria-hidden') === 'true' ||
    Boolean(element.closest('.MuiModal-hidden, [hidden], [aria-hidden="true"]'))
  )
}

export function isVisibleBlockingDialogElement(element: Element): boolean {
  if (isHiddenOverlaySubtree(element)) return false
  const style = window.getComputedStyle(element)
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse'
  ) {
    return false
  }
  const rect = element.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

function isVisibleOverlayElement(element: Element): boolean {
  if (isHiddenOverlaySubtree(element)) return false
  const style = window.getComputedStyle(element)
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse' ||
    style.opacity === '0'
  ) {
    return false
  }
  const rect = element.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

export function hasVisibleBlockingDialog(root: Pick<Document, 'querySelectorAll'>): boolean {
  for (const dialog of root.querySelectorAll(BLOCKING_DIALOG_SELECTOR)) {
    if (isVisibleBlockingDialogElement(dialog)) return true
  }
  return false
}

const BLOCKING_DIALOG_SELECTOR =
  '.MuiDialog-root, .MuiModal-root:not(.MuiPopover-root), [role="dialog"], [role="alertdialog"]'

export function browserViewportBlockedByOverlayRects(
  viewport: BrowserViewportRect,
  hasBlockingDialog: boolean,
  overlayRects: readonly BrowserViewportRect[]
): boolean {
  if (hasBlockingDialog) return true
  return overlayRects.some((overlay) => browserViewportRectsOverlap(viewport, overlay))
}

const FREEZE_FRAME_FALLBACK_TIMEOUT_MS = 120

export function useBrowserViewport(options: {
  bridge: BrowserRendererBridge
  sessionId: string | null
  sessionGeneration: number
  tabId: string | null
  enabled: boolean
  canCaptureFreezeFrame?: boolean
  onFrozenFrameChange?: (src: string | null) => void
}): RefObject<HTMLDivElement | null> {
  const contentRef = useRef<HTMLDivElement | null>(null)
  const onFrozenFrameChangeRef = useRef(options.onFrozenFrameChange)
  onFrozenFrameChangeRef.current = options.onFrozenFrameChange

  useLayoutEffect(() => {
    if (!options.sessionId || !options.tabId) {
      onFrozenFrameChangeRef.current?.(null)
      return
    }
    if (!options.enabled) {
      onFrozenFrameChangeRef.current?.(null)
      void options.bridge
        .setViewport({
          sessionId: options.sessionId,
          sessionGeneration: options.sessionGeneration,
          tabId: options.tabId,
          viewport: null
        })
        .catch(() => undefined)
      return
    }

    const activeTabId = options.tabId
    let disposed = false
    let wasVisible = false
    let occluded = false
    let captureGeneration = 0
    let hideFallbackTimer: ReturnType<typeof setTimeout> | null = null
    let hideFrameId: number | null = null

    const clearPendingCaptureTimers = (): void => {
      if (hideFallbackTimer !== null) {
        clearTimeout(hideFallbackTimer)
        hideFallbackTimer = null
      }
      if (hideFrameId !== null) {
        window.cancelAnimationFrame(hideFrameId)
        hideFrameId = null
      }
    }

    // Full-window dialogs hide the native WebContentsView unconditionally; non-dialog popovers
    // (e.g. Terminal menus in another workbench slot) only hide it when their paper overlaps.
    const positionedOverlaySelector = '.MuiPopover-root .MuiPaper-root'
    const getUnobstructedRect = (): BrowserViewportRect | null => {
      const rect = contentRef.current?.getBoundingClientRect() ?? null
      if (!rect) return null
      const overlayRects: BrowserViewportRect[] = []
      for (const overlay of document.querySelectorAll(positionedOverlaySelector)) {
        if (!isVisibleOverlayElement(overlay)) continue
        overlayRects.push(overlay.getBoundingClientRect())
      }
      if (
        browserViewportBlockedByOverlayRects(
          rect,
          hasVisibleBlockingDialog(document),
          overlayRects
        )
      ) {
        return null
      }
      return rect
    }
    const scheduler = createBrowserViewportScheduler({
      bridge: options.bridge,
      sessionId: options.sessionId,
      sessionGeneration: options.sessionGeneration,
      tabId: activeTabId,
      // Recheck at frame delivery so a newly placed popover cannot be
      // covered by a viewport update queued before it appeared.
      getRect: getUnobstructedRect,
      requestFrame: (callback) => window.requestAnimationFrame(callback),
      cancelFrame: (id) => window.cancelAnimationFrame(id),
      onViewportApplied: (viewport) => {
        if (disposed) return
        if (viewport !== null) {
          wasVisible = true
          if (!occluded) onFrozenFrameChangeRef.current?.(null)
        } else {
          wasVisible = false
        }
      }
    })
    const hideNativeView = (): void => {
      wasVisible = false
      scheduler.hide()
    }
    const hideWithFreezeFrame = (): void => {
      if (occluded) return
      occluded = true
      scheduler.cancelPending()
      clearPendingCaptureTimers()
      const gen = ++captureGeneration
      const captureFreezeFrame = options.bridge.captureFreezeFrame
      if (
        !wasVisible ||
        !options.canCaptureFreezeFrame ||
        !onFrozenFrameChangeRef.current ||
        !captureFreezeFrame
      ) {
        hideNativeView()
        return
      }
      let hidden = false
      const commitHide = (): void => {
        if (hidden || disposed || !occluded || captureGeneration !== gen) return
        hidden = true
        clearPendingCaptureTimers()
        hideNativeView()
      }
      hideFallbackTimer = setTimeout(commitHide, FREEZE_FRAME_FALLBACK_TIMEOUT_MS)
      void captureFreezeFrame({
        sessionId: options.sessionId!,
        sessionGeneration: options.sessionGeneration,
        tabId: activeTabId
      })
        .then((dataUrl) => {
          if (disposed || !occluded || captureGeneration !== gen) return
          if (dataUrl) {
            onFrozenFrameChangeRef.current?.(dataUrl)
            if (!hidden) {
              hideFrameId = window.requestAnimationFrame(() => {
                hideFrameId = null
                commitHide()
              })
            }
          } else {
            commitHide()
          }
        })
        .catch(() => {
          commitHide()
        })
    }
    const observedOverlays = new Set<Element>()
    let observer: ResizeObserver | null = null
    const updateForTrustedOverlay = (): void => {
      const overlays = new Set(document.querySelectorAll(positionedOverlaySelector))
      for (const overlay of observedOverlays) {
        if (overlays.has(overlay)) continue
        observer?.unobserve(overlay)
        observedOverlays.delete(overlay)
      }
      for (const overlay of overlays) {
        if (observedOverlays.has(overlay)) continue
        observer?.observe(overlay)
        observedOverlays.add(overlay)
      }
      if (getUnobstructedRect() === null) {
        hideWithFreezeFrame()
      } else {
        if (occluded) {
          occluded = false
          captureGeneration += 1
          clearPendingCaptureTimers()
        }
        scheduler.schedule()
      }
    }
    observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateForTrustedOverlay)
    if (contentRef.current) {
      observer?.observe(contentRef.current)
      const workbenchRoot = contentRef.current.closest('[data-phi-workspace-tools-side-panel]')
      if (workbenchRoot) observer?.observe(workbenchRoot)
    }
    const overlayObserver =
      typeof MutationObserver === 'undefined' ? null : new MutationObserver(updateForTrustedOverlay)
    overlayObserver?.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden']
    })
    const onWindowResize = (): void => updateForTrustedOverlay()
    window.addEventListener('resize', onWindowResize)
    updateForTrustedOverlay()

    return () => {
      disposed = true
      captureGeneration += 1
      clearPendingCaptureTimers()
      onFrozenFrameChangeRef.current?.(null)
      observer?.disconnect()
      observedOverlays.clear()
      overlayObserver?.disconnect()
      window.removeEventListener('resize', onWindowResize)
      scheduler.dispose()
    }
  }, [
    options.bridge,
    options.canCaptureFreezeFrame,
    options.enabled,
    options.sessionGeneration,
    options.sessionId,
    options.tabId
  ])

  return contentRef
}
