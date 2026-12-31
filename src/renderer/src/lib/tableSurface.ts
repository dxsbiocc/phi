import { alpha, type Theme } from '@mui/material/styles'

export function tableCardSurfaceColor(theme: Theme): string {
  return theme.palette.mode === 'dark'
    ? alpha(theme.palette.common.white, 0.04)
    : alpha(theme.palette.background.paper, 0.46)
}

export function tableHeadSurfaceColor(theme: Theme): string {
  return theme.palette.mode === 'dark'
    ? alpha(theme.palette.common.white, 0.055)
    : alpha(theme.palette.primary.main, 0.065)
}

/**
 * Sticky table headers sit over scrolling body rows, so they need an opaque
 * workspace-tinted base layer beneath the header tint to prevent scrolled text
 * from bleeding through while visually matching translucent Markdown tables.
 */
export function tableStickyHeadBackdropColor(theme: Theme): string {
  const base =
    theme.palette.mode === 'dark' ? theme.palette.background.default : theme.palette.background.paper
  return theme.palette.mode === 'dark'
    ? `color-mix(in srgb, var(--phi-workspace-bg-color, ${base}) 82%, #182030)`
    : `color-mix(in srgb, var(--phi-workspace-bg-color, ${base}) 54%, ${theme.palette.background.paper})`
}

export function tableHoverRowColor(theme: Theme): string {
  return alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.04 : 0.025)
}

export function tableCopyButtonSurfaceColor(theme: Theme): string {
  return alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.72 : 0.78)
}
