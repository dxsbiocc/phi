import { keyframes } from '@mui/system'

/**
 * Shared UI motion tokens and subtle GPU-composited keyframes used across
 * sidebars, workspace panels, file previews, and popovers.
 */

export const MOTION_EASE_OUT = 'cubic-bezier(0.16, 1, 0.3, 1)'
export const MOTION_EASE_EXIT = 'cubic-bezier(0.22, 0.85, 0.32, 1)'

export const MOTION_PANEL_OPEN_MS = 380
export const MOTION_PANEL_CLOSE_MS = 340
export const MOTION_PANEL_LAYOUT_MS = 360
export const MOTION_SURFACE_ENTER_MS = 220
export const MOTION_CONTENT_SETTLE_MS = 180
export const MOTION_POPOVER_ENTER_MS = 220
export const MOTION_POPOVER_EXIT_MS = 160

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

export const dialogPopEnterKeyframes = keyframes`
  from {
    opacity: 0;
    transform: translate3d(0, -8px, 0) scale(0.985);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0) scale(1);
  }
`

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}
