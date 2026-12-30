import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import type { SystemStyleObject } from '@mui/system'
import { MOTION_EASE_OUT } from '../../lib/motionTokens'
import { workspacePanelCardBorderColor } from '../../lib/workspaceAtmosphere'

/** Silky spring-deceleration curve used for catalog card entrance and hover physics. */
export const CATALOG_SPRING_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)'

/** Curated luminous RGB accents cycled per card slot for cursor-following hover glow. */
const CATALOG_CARD_ACCENT_RGBS = [
  '59, 130, 246', // sapphire blue
  '16, 185, 129', // emerald
  '168, 85, 247', // violet
  '245, 158, 11', // amber gold
  '244, 63, 94', // rose coral
  '6, 182, 212' // cyan
] as const

const catalogSlotAccentRules = Object.fromEntries(
  CATALOG_CARD_ACCENT_RGBS.map((rgb, idx) => [
    `& > [data-phi-catalog-reveal-slot="true"]:nth-of-type(${CATALOG_CARD_ACCENT_RGBS.length}n + ${idx + 1})`,
    { '--phi-card-accent-rgb': rgb }
  ])
)

/**
 * Shared 2-column card grid layout tokens reused by both `CatalogCardGrid` and
 * `CatalogCardGridSkeleton` so skeleton -> content transitions have 0px layout shift.
 */
export const catalogCardGridLayoutSx = {
  display: 'grid',
  gridTemplateColumns: { xs: '1fr', md: 'repeat(2, minmax(0, 1fr))' },
  gap: 2.25,
  pt: 1.5,
  pb: 3
} as const

/**
 * Shared 2-column card grid for Plugins and MCP Connectors with generous vertical
 * headroom for hover lift/shadow, per-card accent hues, and spotlight focus on
 * non-hovered siblings.
 */
export const catalogCardGridSx: SxProps<Theme> = {
  ...catalogCardGridLayoutSx,
  ...catalogSlotAccentRules,
  '&:hover [data-phi-catalog-card="true"]:not(:hover)': {
    opacity: 0.56,
    transform: 'scale(0.985)'
  },
  '@media (prefers-reduced-motion: reduce)': {
    '&:hover [data-phi-catalog-card="true"]:not(:hover)': {
      opacity: 1,
      transform: 'none'
    }
  }
}

/**
 * Outer grid slot controlled by `CatalogCardGrid`'s IntersectionObserver.
 * Keeps layout height stable while transitioning opacity + GPU translate3d
 * independently of the inner card's hover and spotlight transforms.
 */
export const catalogRevealSlotSx: SxProps<Theme> = {
  minWidth: 0,
  '&[data-phi-reveal="pending"]': {
    opacity: 0,
    transform: 'translate3d(0, 24px, 0)'
  },
  '&[data-phi-reveal="shown"]': {
    opacity: 1,
    transform: 'translate3d(0, 0, 0)',
    transition: `opacity 0.52s ${CATALOG_SPRING_EASE} var(--phi-reveal-delay, 0ms), transform 0.52s ${CATALOG_SPRING_EASE} var(--phi-reveal-delay, 0ms)`
  },
  '@media (prefers-reduced-motion: reduce)': {
    '&[data-phi-reveal="pending"], &[data-phi-reveal="shown"]': {
      opacity: 1,
      transform: 'none',
      transition: 'none'
    }
  }
}

function buildCatalogCardSurfaceSx(interactive: boolean): SxProps<Theme> {
  return (theme) => {
    const dark = theme.palette.mode === 'dark'
    const accentRgb = 'var(--phi-card-accent-rgb, 46, 159, 179)'
    return {
      position: 'relative',
      overflow: 'hidden',
      minWidth: 0,
      minHeight: 108,
      p: 1.75,
      backgroundClip: 'padding-box',
      border: '1px solid',
      borderColor: workspacePanelCardBorderColor(theme),
      borderRadius: 2,
      bgcolor: dark
        ? alpha(theme.palette.common.white, 0.028)
        : alpha(theme.palette.common.white, 0.62),
      display: 'flex',
      alignItems: 'flex-start',
      gap: 1.5,
      cursor: interactive ? 'pointer' : 'default',
      transition: `transform 0.35s ${CATALOG_SPRING_EASE}, box-shadow 0.35s ${CATALOG_SPRING_EASE}, opacity 0.3s ease, background-color 0.24s ease, border-color 0.24s ease`,
      '& > *': {
        position: 'relative',
        zIndex: 1
      },
      '&::before': {
        content: '""',
        position: 'absolute',
        inset: 0,
        borderRadius: 'inherit',
        pointerEvents: 'none',
        zIndex: 0,
        opacity: 0,
        background: dark
          ? `radial-gradient(320px circle at var(--phi-glow-x, 50%) var(--phi-glow-y, 50%), rgba(${accentRgb}, 0.28) 0%, rgba(${accentRgb}, 0.1) 36%, transparent 72%)`
          : `radial-gradient(320px circle at var(--phi-glow-x, 50%) var(--phi-glow-y, 50%), rgba(${accentRgb}, 0.16) 0%, rgba(${accentRgb}, 0.05) 38%, transparent 72%)`,
        transition: 'opacity 0.28s ease'
      },
      '& [data-phi-catalog-card-icon="true"]': {
        flexShrink: 0,
        transition: `transform 0.5s ${CATALOG_SPRING_EASE}`
      },
      ...(interactive
        ? {
            '&:hover': {
              transform: 'translate3d(0, -6px, 0)',
              zIndex: 2,
              bgcolor: dark
                ? alpha(theme.palette.common.white, 0.052)
                : alpha(theme.palette.common.white, 0.92),
              borderColor: `rgba(${accentRgb}, ${dark ? 0.56 : 0.44})`,
              boxShadow: dark
                ? `0 18px 34px -6px rgba(0, 0, 0, 0.52), 0 0 24px -8px rgba(${accentRgb}, 0.32)`
                : `0 18px 34px rgba(15, 23, 42, 0.12), 0 0 20px -8px rgba(${accentRgb}, 0.22)`,
              '&::before': {
                opacity: 1
              },
              '& [data-phi-catalog-card-icon="true"]': {
                transform: 'scale(1.07)'
              }
            },
            '&:active': {
              transform: 'translate3d(0, -2px, 0) scale(0.99)'
            },
            '&:focus-visible': {
              outline: '2px solid',
              outlineColor: 'primary.main',
              outlineOffset: 2
            }
          }
        : {}),
      '@media (prefers-reduced-motion: reduce)': {
        transition: 'none',
        '&::before': { transition: 'none' },
        '& [data-phi-catalog-card-icon="true"]': { transition: 'none' },
        '&:hover, &:active': {
          transform: 'none',
          '& [data-phi-catalog-card-icon="true"]': { transform: 'none' }
        }
      }
    }
  }
}

const INTERACTIVE_CARD_SURFACE_SX: SxProps<Theme> = buildCatalogCardSurfaceSx(true)
const STATIC_CARD_SURFACE_SX: SxProps<Theme> = buildCatalogCardSurfaceSx(false)

/**
 * Atmospheric glass card surface with cursor-following radial glow, matching
 * accent border, smooth hover lift, shadow bloom, and icon parallax zoom shared
 * by Plugin and MCP Connector cards. Returns a cached SxProps reference to avoid
 * per-render closure allocations.
 */
export function catalogCardSurfaceSx(interactive: boolean): SxProps<Theme> {
  return interactive ? INTERACTIVE_CARD_SURFACE_SX : STATIC_CARD_SURFACE_SX
}

/** Shared trailing 34x34 action icon button styling for Plugin and MCP cards. */
export const catalogCardActionButtonSx = (theme: Theme): SystemStyleObject<Theme> => ({
  width: 34,
  height: 34,
  p: 0,
  display: 'grid',
  placeItems: 'center',
  flexShrink: 0,
  border: '1px solid',
  borderColor: workspacePanelCardBorderColor(theme),
  borderRadius: 1.5,
  transition: `transform 160ms ${MOTION_EASE_OUT}, background-color 150ms ease, border-color 150ms ease, color 150ms ease`,
  '&:hover:not(.Mui-disabled)': {
    transform: 'scale(1.06)',
    borderColor: theme.palette.primary.main,
    color: theme.palette.primary.main,
    bgcolor: alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.16 : 0.1)
  },
  '&:active:not(.Mui-disabled)': {
    transform: 'scale(0.94)'
  },
  '@media (prefers-reduced-motion: reduce)': {
    transition: 'none',
    '&:hover:not(.Mui-disabled), &:active:not(.Mui-disabled)': { transform: 'none' }
  }
})
