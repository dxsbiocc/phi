import { alpha, getContrastRatio, lighten, type Theme, type ThemeOptions } from '@mui/material'

import {
  MOTION_TOOLTIP_ENTER_DELAY_MS,
  MOTION_TOOLTIP_LEAVE_DELAY_MS,
  MOTION_TOOLTIP_NEXT_DELAY_MS,
  MOTION_TOOLTIP_TRANSITION_TIMEOUT
} from '../lib/motionTokens'
import { pxToRem } from './typography'
import {
  elevatedOverlaySurface,
  GLASS_BACKDROP,
  MINIMAL_GREY,
  SEMANTIC_SCALES,
  type SemanticColor
} from './tokens'

const SEMANTIC_COLORS = Object.keys(SEMANTIC_SCALES) as SemanticColor[]

// Soft variants read their scale from the active palette so non-Minimal theme
// families can re-color every component by swapping palette values only.
function paletteScale(
  theme: Theme,
  color: SemanticColor
): { main: string; light: string; lighter: string; darker: string } {
  const scale = theme.palette[color]
  return {
    main: scale.main,
    light: scale.light,
    lighter: scale.lighter ?? scale.light,
    darker: scale.darker ?? scale.dark
  }
}

/**
 * Component overrides for the Minimal style. Coverage is driven by what the
 * app actually renders (see the component-usage survey in the style reference
 * doc), not by an exhaustive component list.
 */
export function buildMinimalComponents(isDark: boolean): ThemeOptions['components'] {
  const inkPrimary = isDark ? '#FFFFFF' : MINIMAL_GREY[800]
  const inkOnDark = isDark ? MINIMAL_GREY[800] : '#FFFFFF'
  const overlaySurface = elevatedOverlaySurface(isDark)
  const popoverPaperStyle = ({ theme }: { theme: Theme }): Record<string, unknown> => {
    const base = isDark ? theme.palette.background.default : theme.palette.background.paper
    return {
      borderRadius: 12,
      backgroundClip: 'padding-box',
      border: isDark ? '1px solid rgba(255, 255, 255, 0.16)' : '1px solid rgba(15, 23, 42, 0.10)',
      boxShadow: isDark
        ? '0 0 0 0.5px rgba(0, 0, 0, 0.52), 0 18px 44px -8px rgba(0, 0, 0, 0.68), 0 4px 14px -2px rgba(0, 0, 0, 0.36), inset 0 1px 0 0 rgba(255, 255, 255, 0.14)'
        : '0 0 0 0.5px rgba(15, 23, 42, 0.06), 0 16px 40px -8px rgba(15, 23, 42, 0.16), 0 4px 12px -2px rgba(15, 23, 42, 0.06)',
      backgroundImage: 'none',
      backgroundColor: isDark
        ? `color-mix(in srgb, color-mix(in srgb, var(--phi-workspace-bg-color, ${base}) 62%, #101622) 68%, transparent)`
        : `color-mix(in srgb, color-mix(in srgb, var(--phi-workspace-bg-color, ${base}) 34%, #ffffff) 74%, transparent)`,
      backdropFilter: GLASS_BACKDROP.heavy,
      WebkitBackdropFilter: GLASS_BACKDROP.heavy,
      '& .MuiDivider-root': {
        borderColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.08)'
      }
    }
  }

  return {
    // Scrollbars are styled globally in base.css (auto-hiding capsule thumb that
    // thickens on hover, transparent track). Here, color-scheme follows the
    // active mode so remaining native UA chrome (form controls, etc.) renders
    // dark in dark mode.
    MuiCssBaseline: {
      styleOverrides: (theme) => ({
        ':root': { colorScheme: theme.palette.mode }
      })
    },

    // -- Surfaces -----------------------------------------------------------

    MuiPaper: {
      styleOverrides: {
        root: { backgroundImage: 'none', backgroundClip: 'padding-box' },
        outlined: ({ theme }) => ({
          backgroundColor: 'transparent',
          borderColor: `var(--phi-workspace-border-color, ${theme.palette.divider})`
        })
      }
    },
    MuiCard: {
      styleOverrides: {
        root: ({ theme }) => ({
          borderRadius: 12,
          backgroundClip: 'padding-box',
          backgroundColor: 'transparent',
          border: `1px solid var(--phi-workspace-border-color, ${theme.palette.divider})`,
          boxShadow: 'none'
        })
      }
    },
    MuiCardHeader: {
      styleOverrides: {
        root: { padding: '24px 24px 0' },
        title: { fontSize: pxToRem(18), fontWeight: 600 },
        subheader: { fontSize: pxToRem(14) }
      }
    },
    MuiCardContent: {
      styleOverrides: {
        root: { padding: 24, '&:last-child': { paddingBottom: 24 } }
      }
    },
    MuiAccordion: {
      defaultProps: {
        disableGutters: true
      },
      styleOverrides: {
        root: ({ theme }) => ({
          boxShadow: 'none',
          backgroundColor: 'transparent',
          border: `1px solid var(--phi-workspace-border-color, ${theme.palette.divider})`,
          borderRadius: 12,
          '&:first-of-type': {
            borderTopLeftRadius: 12,
            borderTopRightRadius: 12
          },
          '&:last-of-type': {
            borderBottomLeftRadius: 12,
            borderBottomRightRadius: 12
          },
          '&:before': { display: 'none' }
        })
      }
    },
    MuiAccordionSummary: {
      styleOverrides: {
        root: ({ theme }) => ({
          minHeight: 48,
          padding: '0 16px',
          borderRadius: 'inherit',
          transition: theme.transitions.create(['background-color']),
          '&:hover': { backgroundColor: theme.palette.action.hover },
          '&.Mui-expanded': {
            minHeight: 48,
            borderBottomLeftRadius: 0,
            borderBottomRightRadius: 0
          }
        }),
        content: {
          margin: '12px 0',
          '&.Mui-expanded': { margin: '12px 0' }
        },
        expandIconWrapper: ({ theme }) => ({
          color: theme.palette.action.active
        })
      }
    },
    MuiAccordionDetails: {
      styleOverrides: {
        root: { padding: '0 16px 16px' }
      }
    },

    // -- Buttons ------------------------------------------------------------

    MuiButton: {
      defaultProps: { disableElevation: true },
      styleOverrides: {
        root: {
          textTransform: 'none',
          fontWeight: 700,
          borderRadius: 8
        },
        sizeMedium: { padding: '6px 12px', fontSize: pxToRem(14) },
        sizeSmall: { padding: '4px 8px', fontSize: pxToRem(13) },
        sizeLarge: { padding: '10px 20px', fontSize: pxToRem(15) }
      },
      variants: [
        {
          props: { variant: 'contained', color: 'primary' },
          style: ({ theme }: { theme: Theme }) => {
            const background = lighten(theme.palette.primary.main, isDark ? 0.24 : 0.48)
            const hoverBackground = lighten(theme.palette.primary.main, isDark ? 0.16 : 0.38)
            const textColor = (surface: string): string =>
              getContrastRatio(surface, MINIMAL_GREY[800]) >= 4.5
                ? MINIMAL_GREY[800]
                : getContrastRatio(surface, '#FFFFFF') >= 4.5
                  ? '#FFFFFF'
                  : '#000000'
            return {
              backgroundColor: background,
              color: textColor(background),
              '&:hover': {
                backgroundColor: hoverBackground,
                color: textColor(hoverBackground)
              }
            }
          }
        },
        // The style's default "primary action" is a dark charcoal button,
        // not a colored one — colored contained buttons are used sparingly.
        {
          props: { variant: 'contained', color: 'inherit' },
          style: {
            backgroundColor: inkPrimary,
            color: inkOnDark,
            '&:hover': {
              backgroundColor: isDark ? MINIMAL_GREY[300] : MINIMAL_GREY[700]
            }
          }
        },
        {
          props: { variant: 'outlined', color: 'inherit' },
          style: {
            borderColor: alpha(MINIMAL_GREY[500], 0.32),
            color: inkPrimary,
            '&:hover': {
              borderColor: inkPrimary,
              backgroundColor: 'transparent'
            }
          }
        },
        // Soft button: tinted background + dark-shade text.
        ...SEMANTIC_COLORS.map((color) => ({
          props: { variant: 'soft' as const, color },
          style: ({ theme }: { theme: Theme }) => {
            const scale = paletteScale(theme, color)
            return {
              backgroundColor: isDark ? alpha(scale.main, 0.16) : scale.lighter,
              color: isDark ? scale.light : scale.darker,
              '&:hover': {
                backgroundColor: isDark ? alpha(scale.main, 0.32) : scale.light
              }
            }
          }
        }))
      ]
    },
    MuiIconButton: {
      styleOverrides: {
        root: ({ theme, ownerState }) => ({
          ...(!ownerState.color || ownerState.color === 'default'
            ? { color: isDark ? MINIMAL_GREY[500] : theme.palette.action.active }
            : {}),
          '&:hover': { backgroundColor: theme.palette.action.hover }
        })
      }
    },
    MuiToggleButton: {
      styleOverrides: {
        root: ({ theme }) => ({
          textTransform: 'none',
          fontWeight: 600,
          borderColor: theme.palette.divider,
          color: theme.palette.text.secondary,
          '&.Mui-selected': {
            backgroundColor: inkPrimary,
            color: inkOnDark,
            '&:hover': {
              backgroundColor: isDark ? MINIMAL_GREY[300] : MINIMAL_GREY[700]
            }
          }
        })
      }
    },

    // -- Chips & labels -----------------------------------------------------

    MuiChip: {
      styleOverrides: {
        root: { borderRadius: 10, fontWeight: 500 }
      },
      variants: [
        // Soft chip — the status-label look: light tint + dark-shade text.
        {
          props: { variant: 'soft', color: 'default' },
          style: {
            backgroundColor: alpha(MINIMAL_GREY[500], 0.16),
            color: isDark ? MINIMAL_GREY[300] : MINIMAL_GREY[700]
          }
        },
        ...SEMANTIC_COLORS.map((color) => ({
          props: { variant: 'soft' as const, color },
          style: ({ theme }: { theme: Theme }) => {
            const scale = paletteScale(theme, color)
            return {
              backgroundColor: isDark ? alpha(scale.main, 0.16) : scale.lighter,
              color: isDark ? scale.light : scale.darker
            }
          }
        }))
      ]
    },

    // -- Overlays: menus, popovers, dialogs, tooltips ------------------------

    MuiMenu: {
      styleOverrides: {
        paper: popoverPaperStyle,
        list: { padding: 6 }
      }
    },
    MuiPopover: {
      styleOverrides: {
        paper: popoverPaperStyle
      }
    },
    MuiMenuItem: {
      styleOverrides: {
        root: ({ theme }) => ({
          fontSize: pxToRem(14),
          minHeight: 'auto',
          padding: '8px 12px',
          borderRadius: 8,
          '&:hover': { backgroundColor: theme.palette.action.hover },
          '&.Mui-selected': {
            color: theme.palette.primary.main,
            backgroundColor: alpha(theme.palette.primary.main, 0.08),
            '&:hover': {
              backgroundColor: alpha(theme.palette.primary.main, 0.16)
            }
          }
        })
      }
    },
    MuiDialog: {
      styleOverrides: {
        // Unblurred, low-density scrim aligned with `workspaceGlassBackdropSx` so
        // the dialog's own `backdrop-filter` refracts the underlying workspace
        // color temperature without muddy grey double-darkening.
        root: {
          '& .MuiBackdrop-root': {
            backgroundColor: isDark ? 'rgba(4, 10, 20, 0.34)' : 'rgba(15, 23, 42, 0.16)'
          }
        },
        paper: ({ theme }) => {
          const base = isDark ? theme.palette.background.default : theme.palette.background.paper
          return {
            // Modal content must override window drag regions behind it.
            WebkitAppRegion: 'no-drag',
            borderRadius: 16,
            backgroundClip: 'padding-box',
            boxShadow: isDark
              ? '0 0 0 0.5px rgba(0, 0, 0, 0.55), 0 24px 60px -12px rgba(0, 0, 0, 0.72), 0 8px 22px -4px rgba(0, 0, 0, 0.38), inset 0 1px 0 0 rgba(255, 255, 255, 0.18)'
              : '0 0 0 0.5px rgba(15, 23, 42, 0.06), 0 22px 56px -12px rgba(15, 23, 42, 0.18), 0 6px 18px -4px rgba(15, 23, 42, 0.08)',
            backgroundImage: 'none',
            backgroundColor: isDark
              ? `color-mix(in srgb, color-mix(in srgb, var(--phi-workspace-bg-color, ${base}) 56%, #121622) 64%, transparent)`
              : `color-mix(in srgb, color-mix(in srgb, var(--phi-workspace-bg-color, ${base}) 38%, #ffffff) 66%, transparent)`,
            backdropFilter: GLASS_BACKDROP.heavy,
            WebkitBackdropFilter: GLASS_BACKDROP.heavy,
            border: isDark
              ? '1px solid rgba(255, 255, 255, 0.18)'
              : '1px solid rgba(15, 23, 42, 0.11)'
          }
        }
      }
    },
    MuiDialogTitle: {
      styleOverrides: {
        root: {
          fontSize: pxToRem(18),
          fontWeight: 600,
          padding: '24px 24px 16px'
        }
      }
    },
    MuiDialogContent: {
      styleOverrides: {
        root: {
          padding: 24,
          '.MuiDialogTitle-root + &': { paddingTop: 8 }
        }
      }
    },
    MuiDialogContentText: {
      styleOverrides: {
        root: ({ theme }) => ({
          fontSize: pxToRem(14),
          color: theme.palette.text.secondary
        })
      }
    },
    MuiDialogActions: {
      styleOverrides: {
        root: { padding: '16px 24px 24px' }
      }
    },
    MuiTooltip: {
      defaultProps: {
        enterDelay: MOTION_TOOLTIP_ENTER_DELAY_MS,
        enterNextDelay: MOTION_TOOLTIP_NEXT_DELAY_MS,
        leaveDelay: MOTION_TOOLTIP_LEAVE_DELAY_MS,
        slotProps: {
          transition: {
            timeout: MOTION_TOOLTIP_TRANSITION_TIMEOUT
          }
        }
      },
      styleOverrides: {
        tooltip: {
          backgroundColor: overlaySurface.bg,
          color: overlaySurface.text,
          border: overlaySurface.border,
          boxShadow: overlaySurface.shadow,
          fontSize: pxToRem(12),
          fontWeight: 500,
          borderRadius: 8,
          padding: '6px 10px'
        },
        arrow: { color: overlaySurface.bg }
      }
    },
    MuiSnackbarContent: {
      styleOverrides: {
        root: {
          backgroundColor: overlaySurface.solidBg,
          color: overlaySurface.text,
          border: overlaySurface.border,
          boxShadow: overlaySurface.shadow,
          fontWeight: 500,
          borderRadius: 8
        }
      }
    },

    // -- Feedback ------------------------------------------------------------

    MuiAlert: {
      styleOverrides: {
        root: ({ theme, ownerState }) => {
          const variant = ownerState.variant ?? 'standard'
          const semantic = (ownerState.color ?? ownerState.severity ?? 'info') as SemanticColor
          const scale = paletteScale(theme, semantic)
          // MUI Alert callers pass `severity="..."` while leaving `color` undefined;
          // resolving `color ?? severity` here ensures every standard and outlined
          // Alert uses translucent tinting + hairline borders instead of falling back
          // to MUI's built-in opaque `rgb(239, 253, 253)` pastel fills.
          const variantStyles =
            variant === 'standard'
              ? {
                  backgroundColor: alpha(scale.main, isDark ? 0.13 : 0.075),
                  border: `1px solid ${alpha(scale.main, isDark ? 0.26 : 0.18)}`,
                  color: isDark ? scale.light : scale.darker,
                  '& .MuiAlert-icon': {
                    color: isDark ? scale.light : scale.main
                  }
                }
              : variant === 'outlined'
                ? {
                    backgroundColor: alpha(scale.main, isDark ? 0.07 : 0.035),
                    border: `1px solid ${alpha(scale.main, isDark ? 0.34 : 0.24)}`,
                    color: isDark ? scale.light : scale.darker,
                    '& .MuiAlert-icon': {
                      color: isDark ? scale.light : scale.main
                    }
                  }
                : {}
          return {
            borderRadius: 10,
            padding: '8px 14px',
            alignItems: 'center',
            fontSize: pxToRem(13.5),
            lineHeight: 1.5,
            ...variantStyles
          }
        },
        icon: {
          padding: '4px 0',
          marginRight: 10,
          opacity: 0.92
        },
        message: {
          padding: '2px 0'
        },
        action: {
          paddingTop: 0,
          marginRight: -4
        }
      }
    },
    MuiLinearProgress: {
      styleOverrides: {
        root: { height: 6, borderRadius: 6 },
        colorPrimary: ({ theme }) => ({
          backgroundColor: alpha(theme.palette.primary.main, 0.16)
        }),
        bar: { borderRadius: 6 }
      }
    },

    // -- Inputs ----------------------------------------------------------------

    MuiInputBase: {
      styleOverrides: {
        root: { fontSize: pxToRem(14) }
      }
    },
    MuiOutlinedInput: {
      styleOverrides: {
        root: ({ theme }) => ({
          borderRadius: 8,
          '& .MuiOutlinedInput-notchedOutline': {
            borderColor: `var(--phi-workspace-border-color, ${theme.palette.divider})`
          },
          '&:hover .MuiOutlinedInput-notchedOutline': {
            borderColor: alpha(theme.palette.primary.main, isDark ? 0.44 : 0.38)
          }
        })
      }
    },
    MuiFilledInput: {
      styleOverrides: {
        root: {
          borderRadius: 8,
          backgroundColor: alpha(MINIMAL_GREY[500], 0.08),
          '&:before, &:after': { display: 'none' },
          '&:hover': { backgroundColor: alpha(MINIMAL_GREY[500], 0.16) }
        }
      }
    },
    MuiInputLabel: {
      styleOverrides: {
        root: ({ theme }) => ({ fontSize: pxToRem(15), color: theme.palette.text.secondary })
      }
    },
    MuiSelect: {
      styleOverrides: {
        icon: ({ theme }) => ({ color: theme.palette.action.active })
      }
    },

    // -- Navigation & lists -----------------------------------------------------

    MuiTabs: {
      styleOverrides: {
        indicator: {
          height: 2,
          borderRadius: 2,
          backgroundColor: inkPrimary
        }
      }
    },
    MuiTab: {
      styleOverrides: {
        root: {
          textTransform: 'none',
          fontSize: pxToRem(14),
          fontWeight: 600,
          minHeight: 40,
          minWidth: 'auto',
          padding: '10px 0',
          '&:not(:last-of-type)': { marginRight: 24 },
          '&.Mui-selected': { color: inkPrimary }
        }
      }
    },
    MuiListItemButton: {
      styleOverrides: {
        root: ({ theme }) => ({
          borderRadius: 8,
          padding: '8px 12px',
          '&.Mui-selected': {
            color: theme.palette.primary.main,
            backgroundColor: alpha(theme.palette.primary.main, 0.08),
            '&:hover': {
              backgroundColor: alpha(theme.palette.primary.main, 0.16)
            },
            '& .MuiListItemIcon-root': { color: 'inherit' }
          }
        })
      }
    },
    MuiListItemIcon: {
      styleOverrides: {
        root: { minWidth: 36 }
      }
    },
    MuiListItemText: {
      styleOverrides: {
        primary: { fontSize: pxToRem(14), fontWeight: 500 },
        secondary: { fontSize: pxToRem(12) }
      }
    },
    MuiListSubheader: {
      styleOverrides: {
        root: ({ theme }) => ({
          fontSize: pxToRem(12),
          fontWeight: 700,
          lineHeight: '30px',
          textTransform: 'uppercase',
          letterSpacing: '0.06em',
          color: theme.palette.text.secondary,
          backgroundColor: 'transparent'
        })
      }
    },
    MuiLink: {
      defaultProps: { underline: 'hover' }
    },

    // -- Data display -----------------------------------------------------------

    MuiTableCell: {
      styleOverrides: {
        root: ({ theme }) => ({
          fontSize: pxToRem(14),
          padding: 16,
          // Signature detail: dashed row dividers instead of solid lines.
          borderBottom: `1px dashed var(--phi-workspace-divider-color, ${theme.palette.divider})`
        }),
        head: ({ theme }) => {
          const base = isDark ? theme.palette.background.default : theme.palette.background.paper
          return {
            fontWeight: 600,
            lineHeight: '24px',
            color: theme.palette.text.secondary,
            backgroundColor: isDark ? alpha('#FFFFFF', 0.035) : alpha(MINIMAL_GREY[900], 0.03),
            borderBottom: `1px solid var(--phi-workspace-divider-color, ${theme.palette.divider})`,
            '&.MuiTableCell-stickyHeader': {
              backgroundColor: isDark
                ? `color-mix(in srgb, color-mix(in srgb, var(--phi-workspace-bg-color, ${base}) 58%, #101622) 88%, transparent)`
                : `color-mix(in srgb, color-mix(in srgb, var(--phi-workspace-bg-color, ${base}) 36%, #ffffff) 90%, transparent)`
            }
          }
        }
      }
    },
    MuiTableRow: {
      styleOverrides: {
        root: ({ theme }) => ({
          '&:hover': {
            backgroundColor: alpha(theme.palette.primary.main, isDark ? 0.075 : 0.045)
          },
          '&.Mui-selected': {
            backgroundColor: alpha(theme.palette.primary.main, isDark ? 0.08 : 0.055),
            '&:hover': {
              backgroundColor: alpha(theme.palette.primary.main, isDark ? 0.12 : 0.085)
            }
          }
        })
      }
    }
  }
}
