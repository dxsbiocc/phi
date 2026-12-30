import { alpha, type Theme } from '@mui/material/styles'
import type { HomeSkyRgbStops, SkyRgb } from '../features/home/lib/homeSkyPalette'
import { GLASS_BACKDROP } from '../minimalTheme/tokens'
import type { WorkspaceBackgroundStyle } from '../useThemeMode'

export interface WorkspaceSurfaceStyle {
  backgroundColor: string
  backgroundImage: string
}

export interface WorkspaceAtmosphereTokens extends WorkspaceSurfaceStyle {
  borderColor: string
  dividerColor: string
}

function rgbaRgb(rgb: SkyRgb, opacity: number): string {
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${opacity.toFixed(3)})`
}

function buildThemeCanvasImage(theme: Theme): string {
  const dark = theme.palette.mode === 'dark'
  const primary = theme.palette.primary.main
  const secondary = theme.palette.primary.light
  return [
    `radial-gradient(64% 44% at 72% -6%, ${alpha(primary, dark ? 0.1 : 0.065)} 0%, transparent 72%)`,
    `radial-gradient(50% 36% at 18% 0%, ${alpha(secondary, dark ? 0.065 : 0.045)} 0%, transparent 70%)`,
    `linear-gradient(180deg, ${alpha(primary, dark ? 0.045 : 0.022)} 0%, ${alpha(primary, dark ? 0.015 : 0.008)} 100%)`
  ].join(', ')
}

function clampDarkSkyStop(rgb: SkyRgb, maxLuma: number): SkyRgb {
  const luma = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]
  if (luma <= maxLuma || luma <= 0) return rgb
  const scale = maxLuma / luma
  return [Math.round(rgb[0] * scale), Math.round(rgb[1] * scale), Math.round(rgb[2] * scale)]
}

function rgbCss(rgb: SkyRgb): string {
  return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`
}

function resolveDarkSkyStops(skyStops: HomeSkyRgbStops): HomeSkyRgbStops {
  return {
    top: clampDarkSkyStop(skyStops.top, 42),
    mid: clampDarkSkyStop(skyStops.mid, 48),
    hor: clampDarkSkyStop(skyStops.hor, 56)
  }
}

function buildSkyCanvasImage(dark: boolean, skyStops: HomeSkyRgbStops): string {
  if (dark) {
    const { top, mid, hor } = resolveDarkSkyStops(skyStops)
    return [
      `radial-gradient(68% 46% at 72% -6%, ${rgbaRgb(hor, 0.22)} 0%, transparent 72%)`,
      `radial-gradient(52% 38% at 16% 0%, ${rgbaRgb(mid, 0.24)} 0%, transparent 72%)`,
      `linear-gradient(180deg, ${rgbaRgb(top, 0.94)} 0%, ${rgbaRgb(mid, 0.9)} 46%, ${rgbaRgb(hor, 0.86)} 86%, ${rgbaRgb(top, 0.92)} 100%)`
    ].join(', ')
  }
  const { top, mid, hor } = skyStops
  return [
    `radial-gradient(70% 45% at 72% -6%, ${rgbaRgb(top, 0.28)} 0%, transparent 72%)`,
    `radial-gradient(54% 38% at 16% 0%, ${rgbaRgb(mid, 0.22)} 0%, transparent 72%)`,
    `linear-gradient(180deg, ${rgbaRgb(top, 0.56)} 0%, ${rgbaRgb(mid, 0.46)} 48%, ${rgbaRgb(hor, 0.34)} 100%)`
  ].join(', ')
}

/**
 * Resolves the concrete background and chrome-border tokens for the active
 * background style:
 *
 * - `'sky'` (default): derives a calm, low-saturation atmospheric wash from the
 *   live Home weather/time sky RGB stops so Home, Chat, side panels, and all
 *   dialogs share one continuous color temperature while keeping theme palettes
 *   strictly on interactive components.
 * - `'theme-workspace'` / `'theme-all'`: derives the background from the active
 *   MUI theme palette (`primary.main` / `primary.light`).
 */
export function resolveWorkspaceAtmosphere(
  theme: Theme,
  backgroundStyle: WorkspaceBackgroundStyle,
  skyStops?: HomeSkyRgbStops | null
): WorkspaceAtmosphereTokens {
  const dark = theme.palette.mode === 'dark'
  const base = dark ? theme.palette.background.default : theme.palette.background.paper

  if (backgroundStyle === 'sky' && skyStops) {
    const skyBase = dark ? rgbCss(resolveDarkSkyStops(skyStops).mid) : base
    return {
      backgroundColor: skyBase,
      backgroundImage: buildSkyCanvasImage(dark, skyStops),
      borderColor: alpha(theme.palette.text.primary, dark ? 0.13 : 0.09),
      dividerColor: alpha(theme.palette.text.primary, dark ? 0.14 : 0.1)
    }
  }

  return {
    backgroundColor: base,
    backgroundImage: buildThemeCanvasImage(theme),
    borderColor: alpha(theme.palette.primary.main, dark ? 0.18 : 0.13),
    dividerColor: alpha(theme.palette.primary.main, dark ? 0.2 : 0.14)
  }
}

const canvasSurfaceCache = new WeakMap<Theme, WorkspaceSurfaceStyle>()

/**
 * Unified workspace & dialog canvas surface. Reads live CSS custom properties
 * synced by `WorkspaceAtmosphereSync` on `:root` so every panel and dialog
 * (including MUI portals) updates seamlessly without rebuilding `muiTheme`.
 */
export function workspaceCanvasSurface(theme: Theme): WorkspaceSurfaceStyle {
  const cached = canvasSurfaceCache.get(theme)
  if (cached) return cached
  const dark = theme.palette.mode === 'dark'
  const base = dark ? theme.palette.background.default : theme.palette.background.paper
  const style: WorkspaceSurfaceStyle = {
    backgroundColor: `var(--phi-workspace-bg-color, ${base})`,
    backgroundImage: `var(--phi-workspace-bg-image, ${buildThemeCanvasImage(theme)})`
  }
  canvasSurfaceCache.set(theme, style)
  return style
}

export interface WorkspaceGlassDialogSurfaceStyle extends WorkspaceSurfaceStyle {
  backgroundClip: string
  border: string
  boxShadow: string
  backdropFilter: string
  WebkitBackdropFilter: string
}

const glassDialogSurfaceCache = new WeakMap<Theme, WorkspaceGlassDialogSurfaceStyle>()

/**
 * Atmospheric frosted-glass surface for large modal shells (Settings and the
 * 4 Catalog dialogs). Aligns with `MinimalGlassDialog`'s liquid-glass rim,
 * blur, and saturation at ~62% dark / ~64% light fill so the live sky and
 * underlying workspace clearly refract through the glass while keeping dense
 * tables and settings forms crisp.
 */
export interface GlassDialogSurfaceOptions {
  readonly alphaDark?: number
  readonly alphaLight?: number
  readonly darkBaseMix?: number
  readonly lightBaseMix?: number
  readonly darkBaseFallback?: string
  readonly darkTintColor?: string
  readonly lightBaseFallback?: string
  readonly darkBorderAlpha?: number
  readonly backdropFilter?: string
  readonly compactShadow?: boolean
}

const GLASS_DIALOG_SHADOW = {
  compactDark:
    '0 0 0 0.5px rgba(0, 0, 0, 0.55), 0 24px 60px -12px rgba(0, 0, 0, 0.72), 0 8px 22px -4px rgba(0, 0, 0, 0.38), inset 0 1px 0 0 rgba(255, 255, 255, 0.18)',
  compactLight:
    '0 0 0 0.5px rgba(15, 23, 42, 0.06), 0 22px 56px -12px rgba(15, 23, 42, 0.18), 0 6px 18px -4px rgba(15, 23, 42, 0.08)',
  standardDark:
    '0 0 0 0.5px rgba(0, 0, 0, 0.55), 0 28px 70px -12px rgba(0, 0, 0, 0.72), 0 8px 24px -4px rgba(0, 0, 0, 0.38), inset 0 1px 0 0 rgba(255, 255, 255, 0.18)',
  standardLight:
    '0 0 0 0.5px rgba(15, 23, 42, 0.06), 0 24px 64px -12px rgba(15, 23, 42, 0.18), 0 6px 20px -4px rgba(15, 23, 42, 0.08)'
} as const

export function buildGlassDialogSurface(
  theme: Theme,
  options: GlassDialogSurfaceOptions = {}
): WorkspaceGlassDialogSurfaceStyle {
  const {
    alphaDark = 62,
    alphaLight = 64,
    darkBaseMix = 56,
    lightBaseMix = 38,
    darkBaseFallback = theme.palette.background.default,
    darkTintColor = '#121622',
    lightBaseFallback = theme.palette.background.paper,
    darkBorderAlpha = 0.18,
    backdropFilter = GLASS_BACKDROP.heavy,
    compactShadow = false
  } = options
  const dark = theme.palette.mode === 'dark'
  const shadowKey = compactShadow
    ? dark
      ? 'compactDark'
      : 'compactLight'
    : dark
      ? 'standardDark'
      : 'standardLight'
  return {
    backgroundImage: 'none',
    backgroundClip: 'padding-box',
    backgroundColor: dark
      ? `color-mix(in srgb, color-mix(in srgb, var(--phi-workspace-bg-color, ${darkBaseFallback}) ${darkBaseMix}%, ${darkTintColor}) ${alphaDark}%, transparent)`
      : `color-mix(in srgb, color-mix(in srgb, var(--phi-workspace-bg-color, ${lightBaseFallback}) ${lightBaseMix}%, #ffffff) ${alphaLight}%, transparent)`,
    border: dark
      ? `1px solid rgba(255, 255, 255, ${darkBorderAlpha})`
      : '1px solid rgba(15, 23, 42, 0.11)',
    boxShadow: GLASS_DIALOG_SHADOW[shadowKey],
    backdropFilter,
    WebkitBackdropFilter: backdropFilter
  }
}

export function workspaceGlassDialogSurface(theme: Theme): WorkspaceGlassDialogSurfaceStyle {
  const cached = glassDialogSurfaceCache.get(theme)
  if (cached) return cached
  const style = buildGlassDialogSurface(theme, {
    backdropFilter: GLASS_BACKDROP.heavy
  })
  glassDialogSurfaceCache.set(theme, style)
  return style
}

const DARK_GLASS_BACKDROP_SX: Readonly<Record<string, string>> = Object.freeze({
  backgroundColor: 'rgba(4, 10, 20, 0.34)',
  backdropFilter: 'none',
  WebkitBackdropFilter: 'none'
})

const LIGHT_GLASS_BACKDROP_SX: Readonly<Record<string, string>> = Object.freeze({
  backgroundColor: 'rgba(15, 23, 42, 0.16)',
  backdropFilter: 'none',
  WebkitBackdropFilter: 'none'
})

/**
 * Unblurred scrim behind frosted-glass modal shells (Settings & Catalogs) so
 * the dialog's own `backdrop-filter` refracts crisp background content without
 * double-blur compositing.
 */
export function workspaceGlassBackdropSx(theme: Theme): Readonly<Record<string, string>> {
  return theme.palette.mode === 'dark' ? DARK_GLASS_BACKDROP_SX : LIGHT_GLASS_BACKDROP_SX
}

/**
 * Shared surface tint for the open left workspace sidebar and its docked
 * activity rail so both match the right-side WorkspaceSidePanel glass surface
 * across Home (`translucentHome`) and non-Home workspace views.
 */
export function workspaceSidebarRailBgColor(theme: Theme, translucentHome = true): string {
  const dark = theme.palette.mode === 'dark'
  void translucentHome
  return alpha(theme.palette.background.paper, dark ? 0.32 : 0.36)
}

const TRANSPARENT_PANEL_CARD_SURFACE: WorkspaceSurfaceStyle = Object.freeze({
  backgroundColor: 'transparent',
  backgroundImage: 'none'
})

export function workspacePanelCardSurface(): WorkspaceSurfaceStyle {
  return TRANSPARENT_PANEL_CARD_SURFACE
}

const panelCardBorderColorCache = new WeakMap<Theme, string>()

export function workspacePanelCardBorderColor(theme: Theme): string {
  const cached = panelCardBorderColorCache.get(theme)
  if (cached) return cached
  const dark = theme.palette.mode === 'dark'
  const value = `var(--phi-workspace-border-color, ${alpha(theme.palette.text.primary, dark ? 0.13 : 0.09)})`
  panelCardBorderColorCache.set(theme, value)
  return value
}

const chromeDividerColorCache = new WeakMap<Theme, string>()

export function workspaceChromeDividerColor(theme: Theme): string {
  const cached = chromeDividerColorCache.get(theme)
  if (cached) return cached
  const dark = theme.palette.mode === 'dark'
  const value = `var(--phi-workspace-divider-color, ${alpha(theme.palette.text.primary, dark ? 0.14 : 0.1)})`
  chromeDividerColorCache.set(theme, value)
  return value
}
