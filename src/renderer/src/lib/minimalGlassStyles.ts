import { alpha, type Theme } from '@mui/material/styles'
import type { SystemStyleObject } from '@mui/system'

export type GlassStyleFn = (theme: Theme) => SystemStyleObject<Theme>

/** High-contrast primary button styled for liquid-glass modals. */
export const glassPrimaryButtonSx: GlassStyleFn = (theme) => {
  const isDark = theme.palette.mode === 'dark'
  return {
    borderRadius: '12px',
    px: 2,
    py: 0.85,
    fontSize: '0.8rem',
    fontWeight: 600,
    textTransform: 'none',
    minHeight: 34,
    bgcolor: isDark ? '#ffffff' : '#171717',
    color: isDark ? '#171717' : '#ffffff',
    boxShadow: isDark ? '0 1px 3px rgba(0, 0, 0, 0.32)' : '0 1px 3px rgba(0, 0, 0, 0.14)',
    transition: 'opacity 140ms ease, transform 120ms ease, background-color 140ms ease',
    '&:hover': {
      bgcolor: isDark ? 'rgba(255, 255, 255, 0.9)' : '#262626'
    },
    '&:active': {
      transform: 'scale(0.98)'
    },
    '&.Mui-disabled': {
      bgcolor: isDark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(23, 23, 23, 0.18)',
      color: isDark ? 'rgba(255, 255, 255, 0.45)' : 'rgba(255, 255, 255, 0.72)'
    }
  }
}

/** Subtle ghost button styled for liquid-glass modals. */
export const glassGhostButtonSx: GlassStyleFn = (theme) => {
  const isDark = theme.palette.mode === 'dark'
  return {
    borderRadius: '12px',
    px: 1.75,
    py: 0.85,
    fontSize: '0.8rem',
    fontWeight: 500,
    textTransform: 'none',
    minHeight: 34,
    color: isDark ? 'rgba(255, 255, 255, 0.72)' : 'rgba(23, 23, 23, 0.68)',
    bgcolor: 'transparent',
    transition: 'background-color 140ms ease, color 140ms ease',
    '&:hover': {
      bgcolor: isDark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.06)',
      color: isDark ? '#ffffff' : '#171717'
    }
  }
}

/** Soft destructive ghost button styled for liquid-glass modals. */
export const glassDangerButtonSx: GlassStyleFn = (theme) => {
  const isDark = theme.palette.mode === 'dark'
  return {
    borderRadius: '12px',
    px: 1.5,
    py: 0.85,
    fontSize: '0.8rem',
    fontWeight: 500,
    textTransform: 'none',
    minHeight: 34,
    color: theme.palette.error.main,
    bgcolor: 'transparent',
    transition: 'background-color 140ms ease, color 140ms ease',
    '&:hover': {
      bgcolor: alpha(theme.palette.error.main, isDark ? 0.16 : 0.1)
    }
  }
}

/** Translucent inset surface for content blocks inside liquid-glass modals. */
export const glassInsetSurfaceSx: GlassStyleFn = (theme) => {
  const isDark = theme.palette.mode === 'dark'
  return {
    borderRadius: '16px',
    border: '1px solid',
    borderColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.08)',
    bgcolor: isDark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(255, 255, 255, 0.52)',
    boxShadow: isDark
      ? 'inset 0 1px 0 0 rgba(255, 255, 255, 0.04)'
      : 'inset 0 1px 0 0 rgba(255, 255, 255, 0.7)',
    overflow: 'hidden'
  }
}
