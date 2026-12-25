import type { SxProps, Theme } from '@mui/material'
import { alpha } from '@mui/material/styles'

export const COMPACT_COMPOSER_CONTROL_SIZE = 32
export const REGULAR_COMPOSER_ACTION_SIZE = 40
export const COMPOSER_ICON_SIZE = 18
export const COMPOSER_STOP_MARK_SIZE = 14

export function composerFocusRingShadow(theme: Theme): string {
  const isDark = theme.palette.mode === 'dark'
  return [
    `0 0 0 3px ${alpha(theme.palette.primary.main, isDark ? 0.18 : 0.12)}`,
    `0 2px 10px ${alpha(theme.palette.common.black, isDark ? 0.26 : 0.06)}`
  ].join(', ')
}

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
  return {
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
        : 'background.paper',
    backgroundImage: highestEffort
      ? 'radial-gradient(140% 120% at 0% 100%, rgba(179, 157, 255, 0.17), transparent 62%)'
      : 'none',
    boxShadow: (theme) =>
      dragActive
        ? `0 0 0 3px ${alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.18 : 0.12)}`
        : 'none',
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
