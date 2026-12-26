import { keyframes } from '@mui/system'

/**
 * Shared UI motion tokens, GPU-composited keyframes, cached reduced-motion
 * observer, and heavy-canvas suspension flag during active UI transitions.
 */

export const MOTION_EASE_OUT = 'cubic-bezier(0.16, 1, 0.3, 1)'
export const MOTION_EASE_EXIT = 'cubic-bezier(0.22, 0.85, 0.32, 1)'

export const MOTION_PANEL_OPEN_MS = 380
export const MOTION_PANEL_CLOSE_MS = 340
export const MOTION_PANEL_LAYOUT_MS = 320
export const MOTION_SURFACE_ENTER_MS = 220
export const MOTION_CONTENT_SETTLE_MS = 150
export const MOTION_POPOVER_ENTER_MS = 220
export const MOTION_POPOVER_EXIT_MS = 160
export const MOTION_DIALOG_BLOOM_ENTER_MS = 180
export const MOTION_DIALOG_BLOOM_EXIT_MS = 140
export const MOTION_SEARCH_SCROLL_ENTER_MS = 380
export const MOTION_SEARCH_SCROLL_EXIT_MS = 220

export const MOTION_TOOLTIP_ENTER_DELAY_MS = 300
export const MOTION_TOOLTIP_NEXT_DELAY_MS = 100
export const MOTION_TOOLTIP_LEAVE_DELAY_MS = 0
export const MOTION_TOOLTIP_TRANSITION_TIMEOUT = { enter: 110, exit: 80 } as const

export const surfaceFadeLiftKeyframes = keyframes`
  from {
    opacity: 0;
    transform: translate3d(0, 6px, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
`

export const surfaceSlideInRightKeyframes = keyframes`
  from {
    opacity: 0;
    transform: translate3d(14px, 0, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
`

export const contentFadeInKeyframes = keyframes`
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
`

let cachedReducedMotion: boolean | null = null
let reducedMotionMedia: MediaQueryList | null = null
const reducedMotionListeners = new Set<(reduced: boolean) => void>()

function ensureReducedMotionMedia(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null
  if (!reducedMotionMedia) {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    reducedMotionMedia = media
    cachedReducedMotion = media.matches
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', (event) => {
        cachedReducedMotion = event.matches
        for (const listener of reducedMotionListeners) {
          listener(event.matches)
        }
      })
    }
  }
  return reducedMotionMedia
}

export function prefersReducedMotion(): boolean {
  ensureReducedMotionMedia()
  return cachedReducedMotion ?? false
}

export function subscribePrefersReducedMotion(listener: (reduced: boolean) => void): () => void {
  ensureReducedMotionMedia()
  reducedMotionListeners.add(listener)
  return () => {
    reducedMotionListeners.delete(listener)
  }
}

let activeTransitionTokens = 0

/**
 * Marks an active high-priority UI transition (Settings bloom, Search scroll,
 * Side-panel Genie, Sidebar spiral) on `document.documentElement.dataset.phiGenieActive`
 * so background WebGL fluid (`GlowCursor`), starfield, and precipitation RAF loops
 * yield 100% of GPU frame budget until the transition settles.
 */
export function acquireUiTransitionBudget(durationMs?: number): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}
  activeTransitionTokens += 1
  if (activeTransitionTokens === 1) {
    document.documentElement.dataset.phiGenieActive = 'true'
  }
  let released = false
  let timerId: number | null = null
  const release = (): void => {
    if (released) return
    released = true
    if (timerId !== null) {
      window.clearTimeout(timerId)
      timerId = null
    }
    activeTransitionTokens = Math.max(0, activeTransitionTokens - 1)
    if (activeTransitionTokens === 0) {
      delete document.documentElement.dataset.phiGenieActive
    }
  }
  if (typeof durationMs === 'number' && durationMs > 0) {
    timerId = window.setTimeout(release, durationMs + 32)
  }
  return release
}
