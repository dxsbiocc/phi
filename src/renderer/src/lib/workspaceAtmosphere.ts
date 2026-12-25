import { alpha, type Theme } from '@mui/material/styles'
import type { HomeSkyRgbStops, SkyRgb } from '../features/home/lib/homeSkyPalette'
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

function buildSkyCanvasImage(dark: boolean, skyStops: HomeSkyRgbStops): string {
  const { top, mid, hor } = skyStops
  if (dark) {
    return [
      `radial-gradient(68% 46% at 72% -6%, ${rgbaRgb(hor, 0.16)} 0%, transparent 72%)`,
      `radial-gradient(52% 38% at 16% 0%, ${rgbaRgb(mid, 0.18)} 0%, transparent 72%)`,
      `linear-gradient(180deg, ${rgbaRgb(top, 0.42)} 0%, ${rgbaRgb(mid, 0.28)} 48%, ${rgbaRgb(hor, 0.16)} 100%)`
    ].join(', ')
  }
  return [
    `radial-gradient(70% 45% at 72% -6%, ${rgbaRgb(top, 0.2)} 0%, transparent 72%)`,
    `radial-gradient(54% 38% at 16% 0%, ${rgbaRgb(mid, 0.16)} 0%, transparent 72%)`,
    `linear-gradient(180deg, ${rgbaRgb(top, 0.28)} 0%, ${rgbaRgb(mid, 0.22)} 48%, ${rgbaRgb(hor, 0.18)} 100%)`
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
    return {
      backgroundColor: base,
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

/**
 * Unified workspace & dialog canvas surface. Reads live CSS custom properties
 * synced by `WorkspaceAtmosphereSync` on `:root` so every panel and dialog
 * (including MUI portals) updates seamlessly without rebuilding `muiTheme`.
 */
export function workspaceCanvasSurface(theme: Theme): WorkspaceSurfaceStyle {
  const dark = theme.palette.mode === 'dark'
  const base = dark ? theme.palette.background.default : theme.palette.background.paper
  return {
    backgroundColor: `var(--phi-workspace-bg-color, ${base})`,
    backgroundImage: `var(--phi-workspace-bg-image, ${buildThemeCanvasImage(theme)})`
  }
}

export function workspacePanelCardSurface(): WorkspaceSurfaceStyle {
  return {
    backgroundColor: 'transparent',
    backgroundImage: 'none'
  }
}

export function workspacePanelCardBorderColor(theme: Theme): string {
  const dark = theme.palette.mode === 'dark'
  return `var(--phi-workspace-border-color, ${alpha(theme.palette.text.primary, dark ? 0.13 : 0.09)})`
}

export function workspaceChromeDividerColor(theme: Theme): string {
  const dark = theme.palette.mode === 'dark'
  return `var(--phi-workspace-divider-color, ${alpha(theme.palette.text.primary, dark ? 0.14 : 0.1)})`
}
