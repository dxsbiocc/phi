import { alpha, createTheme, darken, getContrastRatio, lighten, type Theme } from '@mui/material'

import { createMinimalTheme, type SemanticScale } from './minimalTheme'
import { themePaletteDefinition, type ThemePaletteId } from './themePalettes'

export type ThemeMode = 'light' | 'dark' | 'system'
export type EffectiveMode = 'light' | 'dark'

// The 8-color accent set the app is themed around. Index 0 (navy) anchors dark-mode
// chrome; 1-7 are the vivid accents cycled across settings categories, chips, etc.
export const ACCENT_PALETTE = [
  '#0E3A45', // navy
  '#F2994A', // orange
  '#E8604C', // coral red
  '#2E9FB3', // teal blue (primary)
  '#E0356F', // magenta / pink
  '#3ABAA4', // turquoise
  '#7B9A1F', // olive green
  '#EFC94C' // mustard yellow
] as const

// Skips the navy anchor — used to color category icons, avatars, tags, etc. Cycles
// with `accentAt(index)` once there are more items than colors.
const CATEGORY_ACCENTS = ACCENT_PALETTE.slice(1)

export function accentAt(index: number): string {
  return CATEGORY_ACCENTS[index % CATEGORY_ACCENTS.length]
}

const PRIMARY = ACCENT_PALETTE[3]
const SUCCESS = ACCENT_PALETTE[5]
const ERROR = ACCENT_PALETTE[2]
const WARNING = ACCENT_PALETTE[7]

// Derives the five-shade scale the shared component styles expect (lighter tint
// backgrounds through darker text shades) from a single accent color.
function accentScale(main: string): SemanticScale {
  return {
    lighter: lighten(main, 0.85),
    light: lighten(main, 0.35),
    main,
    dark: darken(main, 0.2),
    darker: darken(main, 0.45)
  }
}

function accessibleMain(main: string, background: string, isDark: boolean): string {
  return isDark && getContrastRatio(main, background) < 3 ? lighten(main, 0.24) : main
}

function accessibleWarningMain(main: string, background: string, isDark: boolean): string {
  if (isDark) return accessibleMain(main, background, true)
  let candidate = main
  for (let step = 0; step < 6 && getContrastRatio(candidate, background) < 4.5; step += 1) {
    candidate = darken(candidate, 0.14)
  }
  return candidate
}

function paletteColor(main: string): SemanticScale & { contrastText: string } {
  const contrastText =
    getContrastRatio(main, '#FFFFFF') >= 4.5
      ? '#FFFFFF'
      : getContrastRatio(main, '#1C252E') >= 4.5
        ? '#1C252E'
        : '#000000'
  return {
    ...accentScale(main),
    contrastText
  }
}

// The default family is a color-only variant: Minimal provides the typography,
// shadows, shape, and component styles; this family swaps in the accent palette,
// teal-tinted neutrals, and its dark teal chrome.
export function createAppTheme(mode: EffectiveMode): Theme {
  const isDark = mode === 'dark'
  const base = createMinimalTheme(mode)
  const warningMain = accessibleWarningMain(WARNING, isDark ? '#0B262D' : '#FFFFFF', isDark)

  return createTheme(base, {
    palette: {
      primary: { ...accentScale(PRIMARY), contrastText: '#FFFFFF' },
      secondary: {
        ...accentScale(isDark ? '#33515A' : '#D7E4E6'),
        // Explicit because palette overrides merge post-augmentation: the pale
        // light-mode secondary needs dark text, not Minimal's white.
        contrastText: isDark ? '#FFFFFF' : '#0F2A30'
      },
      info: { ...accentScale(isDark ? '#29B6F6' : '#0288D1'), contrastText: '#FFFFFF' },
      success: { ...accentScale(SUCCESS), contrastText: '#FFFFFF' },
      error: { ...accentScale(ERROR), contrastText: '#FFFFFF' },
      warning: {
        ...accentScale(warningMain),
        contrastText: getContrastRatio(warningMain, '#FFFFFF') >= 4.5 ? '#FFFFFF' : '#1A1500'
      },
      background: {
        default: isDark ? '#0B262D' : '#FFFFFF',
        paper: isDark ? '#123640' : '#FFFFFF'
      },
      text: {
        primary: isDark ? '#F1F6F6' : '#0F2A30',
        secondary: isDark ? '#9FB8BC' : '#4B6469'
      },
      divider: isDark ? 'rgba(241, 246, 246, 0.12)' : 'rgba(15, 42, 48, 0.12)',
      action: {
        hover: isDark ? 'rgba(241, 246, 246, 0.06)' : 'rgba(46, 159, 179, 0.06)',
        selected: isDark ? 'rgba(46, 159, 179, 0.22)' : 'rgba(46, 159, 179, 0.10)'
      }
    }
  })
}

export function createPaletteTheme(mode: EffectiveMode, paletteId: ThemePaletteId): Theme {
  const base = createMinimalTheme(mode)
  if (paletteId === 'minimal') return base

  const definition = themePaletteDefinition(paletteId)
  const isDark = mode === 'dark'
  const backgroundDefault = isDark ? definition.darkBackground : '#FFFFFF'
  const backgroundPaper = isDark ? definition.darkPaper : '#FFFFFF'
  const primary = accessibleMain(definition.primary, backgroundDefault, isDark)
  const secondary = accessibleMain(definition.secondary, backgroundDefault, isDark)
  const info = accessibleMain(definition.info, backgroundDefault, isDark)
  const success = accessibleMain(definition.success, backgroundDefault, isDark)
  const warning = accessibleWarningMain(definition.warning, backgroundDefault, isDark)
  const error = accessibleMain(definition.error, backgroundDefault, isDark)
  const textPrimary = isDark ? '#FFFFFF' : '#1C252E'
  const textSecondary = isDark ? '#AEB9C2' : '#637381'

  return createTheme(base, {
    palette: {
      primary: paletteColor(primary),
      secondary: paletteColor(secondary),
      info: paletteColor(info),
      success: paletteColor(success),
      warning: paletteColor(warning),
      error: paletteColor(error),
      background: {
        default: backgroundDefault,
        paper: backgroundPaper
      },
      text: {
        primary: textPrimary,
        secondary: textSecondary
      },
      divider: alpha(textPrimary, 0.14),
      action: {
        hover: alpha(primary, 0.08),
        selected: alpha(primary, isDark ? 0.22 : 0.12),
        focus: alpha(primary, 0.24)
      }
    }
  })
}
