import type { SxProps, Theme } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { GLASS_BACKDROP } from '../../minimalTheme/tokens'

export const COMPACT_COMPOSER_CONTROL_SIZE = 32
export const REGULAR_COMPOSER_ACTION_SIZE = 40
export const COMPOSER_ICON_SIZE = 18
export const COMPOSER_STOP_MARK_SIZE = 14
export const COMPOSER_POPUP_MAX_HEIGHT_PX = 332

export function resolveComposerPopupMaxHeight(maxHeightPx?: number | null): string {
  return typeof maxHeightPx === 'number' && maxHeightPx > 0
    ? `${Math.min(COMPOSER_POPUP_MAX_HEIGHT_PX, maxHeightPx)}px`
    : `min(${COMPOSER_POPUP_MAX_HEIGHT_PX}px, calc(100vh - 220px))`
}

const DEFAULT_COMPOSER_POPUP_ROW_SX = (theme: Theme): Record<string, unknown> => {
  const dark = theme.palette.mode === 'dark'
  return {
    borderRadius: '10px',
    px: 1,
    py: 0.375,
    '&:hover': {
      bgcolor: dark
        ? alpha(theme.palette.common.white, 0.08)
        : alpha(theme.palette.common.black, 0.05)
    },
    '&.Mui-selected': {
      bgcolor: alpha(theme.palette.primary.main, dark ? 0.16 : 0.1),
      '&:hover': {
        bgcolor: alpha(theme.palette.primary.main, dark ? 0.24 : 0.16)
      }
    }
  }
}

export function composerPopupRowSx(
  extra?: Record<string, unknown>
): (theme: Theme) => Record<string, unknown> {
  if (!extra) return DEFAULT_COMPOSER_POPUP_ROW_SX
  return (theme: Theme) => ({
    ...DEFAULT_COMPOSER_POPUP_ROW_SX(theme),
    ...extra
  })
}

const composerPopupGlassCache = new WeakMap<Theme, Record<string, unknown>>()

export function composerPopupGlassStyles(theme: Theme): Record<string, unknown> {
  const cached = composerPopupGlassCache.get(theme)
  if (cached) return cached
  const dark = theme.palette.mode === 'dark'
  const styles: Record<string, unknown> = {
    backgroundImage: 'none',
    backgroundColor: alpha(theme.palette.background.paper, dark ? 0.38 : 0.58),
    backdropFilter: GLASS_BACKDROP.heavy,
    WebkitBackdropFilter: GLASS_BACKDROP.heavy,
    border: '1px solid',
    borderColor: dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 42, 48, 0.12)',
    boxShadow: dark
      ? '0 20px 52px rgba(0, 0, 0, 0.46), 0 4px 14px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.14)'
      : '0 16px 40px -6px rgba(15, 23, 42, 0.15), 0 4px 12px -2px rgba(15, 23, 42, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.85)'
  }
  composerPopupGlassCache.set(theme, styles)
  return styles
}

const composerPillGlassCache = new WeakMap<Theme, Record<string, unknown>>()

export function composerPillGlassStyles(theme: Theme): Record<string, unknown> {
  const cached = composerPillGlassCache.get(theme)
  if (cached) return cached
  const dark = theme.palette.mode === 'dark'
  const styles: Record<string, unknown> = {
    backgroundImage: 'none',
    backgroundColor: alpha(theme.palette.background.paper, dark ? 0.42 : 0.62),
    backdropFilter: GLASS_BACKDROP.medium,
    WebkitBackdropFilter: GLASS_BACKDROP.medium,
    boxShadow: dark
      ? '0 4px 14px rgba(0, 0, 0, 0.32), inset 0 1px 0 rgba(255, 255, 255, 0.12)'
      : '0 4px 14px rgba(15, 23, 42, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.78)'
  }
  composerPillGlassCache.set(theme, styles)
  return styles
}

const DEFAULT_COMPOSER_POPUP_PAPER_SX = (theme: Theme): Record<string, unknown> => ({
  '&&': {
    borderRadius: '16px',
    ...composerPopupGlassStyles(theme)
  }
})

export function composerPopupPaperSx(
  extra?: Record<string, unknown> | ((theme: Theme) => Record<string, unknown>)
): (theme: Theme) => Record<string, unknown> {
  if (!extra) return DEFAULT_COMPOSER_POPUP_PAPER_SX
  return (theme: Theme) => {
    const resolvedExtra = typeof extra === 'function' ? extra(theme) : extra
    return {
      '&&': {
        borderRadius: '16px',
        ...composerPopupGlassStyles(theme),
        ...resolvedExtra
      }
    }
  }
}

export function composerFocusRingShadow(theme: Theme): string {
  const isDark = theme.palette.mode === 'dark'
  return [
    `0 0 0 3px ${alpha(theme.palette.primary.main, isDark ? 0.18 : 0.12)}`,
    `0 2px 10px ${alpha(theme.palette.common.black, isDark ? 0.26 : 0.06)}`
  ].join(', ')
}

const COMPOSER_SURFACE_SX_CACHE: Array<SxProps<Theme> | undefined> = new Array(16)

export function composerSurfaceSx({
  compact,
  dragActive,
  highestEffort = false,
  disabled = false
}: {
  compact: boolean
  dragActive: boolean
  highestEffort?: boolean
  disabled?: boolean
}): SxProps<Theme> {
  const cacheKey =
    (compact ? 1 : 0) | (dragActive ? 2 : 0) | (highestEffort ? 4 : 0) | (disabled ? 8 : 0)
  const cached = COMPOSER_SURFACE_SX_CACHE[cacheKey]
  if (cached) return cached

  const sx: SxProps<Theme> = {
    position: 'relative',
    isolation: 'isolate',
    overflow: 'hidden',
    borderRadius: 2,
    px: compact ? 1.25 : 2,
    pt: 1.5,
    pb: 1,
    cursor: disabled ? 'default' : 'text',
    borderColor: (theme) =>
      dragActive
        ? theme.palette.primary.main
        : theme.palette.mode === 'dark'
          ? 'rgba(241, 246, 246, 0.18)'
          : 'rgba(15, 42, 48, 0.14)',
    bgcolor: (theme) =>
      dragActive
        ? alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.1 : 0.06)
        : alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.42 : 0.62),
    backdropFilter: GLASS_BACKDROP.medium,
    WebkitBackdropFilter: GLASS_BACKDROP.medium,
    backgroundImage: highestEffort
      ? 'radial-gradient(140% 120% at 0% 100%, rgba(179, 157, 255, 0.17), transparent 62%)'
      : 'none',
    boxShadow: (theme) =>
      dragActive
        ? `0 0 0 3px ${alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.18 : 0.12)}`
        : theme.palette.mode === 'dark'
          ? '0 8px 24px rgba(0, 0, 0, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.08)'
          : '0 8px 24px rgba(15, 23, 42, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.7)',
    transition: 'border-color 200ms, background-color 200ms, box-shadow 200ms',
    '& > :not(canvas)': { position: 'relative', zIndex: 1 },
    ...(disabled
      ? {}
      : {
          '&:has([data-phi-composer-editor="codemirror"]:focus, [data-phi-composer-editor="codemirror"] :focus, textarea:focus, [contenteditable="true"]:focus)':
            {
              borderColor: 'primary.main',
              boxShadow: composerFocusRingShadow
            }
        }),
    '& .MuiButton-root:hover, & .MuiIconButton-root:hover': { transform: 'none' }
  }
  COMPOSER_SURFACE_SX_CACHE[cacheKey] = sx
  return sx
}

export const compactComposerIconButtonSx = {
  boxSizing: 'border-box',
  width: COMPACT_COMPOSER_CONTROL_SIZE,
  height: COMPACT_COMPOSER_CONTROL_SIZE,
  minWidth: COMPACT_COMPOSER_CONTROL_SIZE,
  minHeight: COMPACT_COMPOSER_CONTROL_SIZE,
  p: 0,
  flexShrink: 0
} as const

export const COMPOSER_COMPACT_ENTER_WIDTH = 492
export const COMPOSER_COMPACT_EXIT_WIDTH = 508
export const COMPOSER_ACCESSORY_WIDTH_ALLOWANCE = 24

export function resolveAutoCompactComposerWidth(
  borderBoxWidth: number,
  previousCompact: boolean,
  hasAccessory = false
): boolean {
  if (!(borderBoxWidth > 0)) return previousCompact
  const allowance = hasAccessory ? COMPOSER_ACCESSORY_WIDTH_ALLOWANCE : 0
  const threshold =
    (previousCompact ? COMPOSER_COMPACT_EXIT_WIDTH : COMPOSER_COMPACT_ENTER_WIDTH) + allowance
  return borderBoxWidth < threshold
}
