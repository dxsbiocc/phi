import { darken, getContrastRatio, lighten, type Theme } from '@mui/material'

/**
 * Resolves a theme-aware link color derived from `primary` that stays readable
 * across all palettes, both light/dark polarities, and tinted atmospheric
 * workspace surfaces (e.g. cool overcast sky backdrops in light mode).
 */
export function accessibleLinkColor(theme: Theme): string {
  const isDark = theme.palette.mode === 'dark'
  const background = theme.palette.background.default
  let candidate = isDark ? theme.palette.primary.light : theme.palette.primary.dark
  const minContrast = isDark ? 5.0 : 6.0

  for (let step = 0; step < 6 && getContrastRatio(candidate, background) < minContrast; step += 1) {
    candidate = isDark ? lighten(candidate, 0.14) : darken(candidate, 0.14)
  }

  return candidate
}

/** Hover state for theme-aware links, shifting slightly away from the surface. */
export function accessibleLinkHoverColor(theme: Theme): string {
  const base = accessibleLinkColor(theme)
  return theme.palette.mode === 'dark' ? lighten(base, 0.16) : darken(base, 0.18)
}
