/** Design tokens for the Minimal-style theme. */

export const MINIMAL_GREY = {
  50: '#FCFDFD',
  100: '#F9FAFB',
  200: '#F4F6F8',
  300: '#DFE3E8',
  400: '#C4CDD5',
  500: '#919EAB',
  600: '#637381',
  700: '#454F5B',
  800: '#1C252E',
  900: '#141A21'
} as const

export interface SemanticScale {
  lighter: string
  light: string
  main: string
  dark: string
  darker: string
}

export const MINIMAL_PRIMARY: SemanticScale = {
  lighter: '#C8FAD6',
  light: '#5BE49B',
  main: '#00A76F',
  dark: '#007867',
  darker: '#004B50'
}

export const MINIMAL_SECONDARY: SemanticScale = {
  lighter: '#EFD6FF',
  light: '#C684FF',
  main: '#8E33FF',
  dark: '#5119B7',
  darker: '#27097A'
}

export const MINIMAL_INFO: SemanticScale = {
  lighter: '#CAFDF5',
  light: '#61F3F3',
  main: '#00B8D9',
  dark: '#006C9C',
  darker: '#003768'
}

export const MINIMAL_SUCCESS: SemanticScale = {
  lighter: '#D3FCD2',
  light: '#77ED8B',
  main: '#22C55E',
  dark: '#118D57',
  darker: '#065E49'
}

export const MINIMAL_WARNING: SemanticScale = {
  lighter: '#FFF5CC',
  light: '#FFD666',
  main: '#FFAB00',
  dark: '#B76E00',
  darker: '#7A4100'
}

export const MINIMAL_ERROR: SemanticScale = {
  lighter: '#FFE9D5',
  light: '#FFAC82',
  main: '#FF5630',
  dark: '#B71D18',
  darker: '#7A0916'
}

export const SEMANTIC_SCALES = {
  primary: MINIMAL_PRIMARY,
  secondary: MINIMAL_SECONDARY,
  info: MINIMAL_INFO,
  success: MINIMAL_SUCCESS,
  warning: MINIMAL_WARNING,
  error: MINIMAL_ERROR
} as const

export type SemanticColor = keyof typeof SEMANTIC_SCALES

export const MINIMAL_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", "WenQuanYi Micro Hei", system-ui, Arial, sans-serif'

export const BRAND_FONT_STACK = '"DM Sans Variable", "DM Sans", ' + MINIMAL_FONT_STACK

export interface ElevatedOverlaySurface {
  /** Primary surface background (may include slight translucency in light mode). */
  bg: string
  /** Opaque surface background for elements with arrows or layered shadows. */
  solidBg: string
  /** High-contrast foreground text color (WCAG AAA >= 7:1). */
  text: string
  /** Hairline border separating the overlay from underlying panels. */
  border: string
  /** Layered elevation shadow tuned for the active polarity. */
  shadow: string
}

/**
 * Single source of truth for ephemeral floating overlays (MUI Tooltip,
 * WarmTooltip, SnackbarContent, elevated dark toast/command cards).
 * Dark mode uses an elevated charcoal surface (#262F3A) instead of inverted
 * white to prevent glare while maintaining clear elevation over #141A21 paper.
 */
export const ELEVATED_OVERLAY_SURFACE: Record<'light' | 'dark', ElevatedOverlaySurface> = {
  light: {
    bg: 'rgba(28, 37, 46, 0.94)',
    solidBg: MINIMAL_GREY[800],
    text: '#FFFFFF',
    border: '1px solid rgba(255, 255, 255, 0.08)',
    shadow: '0 6px 18px -2px rgba(15, 23, 42, 0.22), 0 2px 6px rgba(15, 23, 42, 0.10)'
  },
  dark: {
    bg: '#262F3A',
    solidBg: '#262F3A',
    text: '#F4F6F8',
    border: '1px solid rgba(255, 255, 255, 0.14)',
    shadow: '0 8px 24px -4px rgba(0, 0, 0, 0.56), 0 2px 8px rgba(0, 0, 0, 0.36)'
  }
}

export function elevatedOverlaySurface(isDark: boolean): ElevatedOverlaySurface {
  return isDark ? ELEVATED_OVERLAY_SURFACE.dark : ELEVATED_OVERLAY_SURFACE.light
}

/**
 * Centralized backdrop-filter tiers for translucent glass surfaces.
 * Keeping blur radii bounded (<= 24px) reduces compositor pass cost while
 * preserving visual hierarchy across lightweight badges, panels, and modals.
 */
export const GLASS_BACKDROP = {
  /** Balanced frosted glass for docked navigation sidebars: softens bright celestial orbs behind text while preserving sky depth and tint. */
  sidebar: 'blur(16px) saturate(140%)',
  /** Subtle badge/pill frost (e.g., flow diagram labels). */
  subtle: 'blur(6px)',
  /** Light chrome overlay (e.g., home hero pill). */
  light: 'blur(14px) saturate(135%)',
  /** Standard floating glass (cards, menus, capsules, snackbars). */
  medium: 'blur(18px) saturate(155%)',
  /** Elevated modal & side-panel glass (capped at 24px to avoid GPU overdraw). */
  heavy: 'blur(24px) saturate(165%)'
} as const
