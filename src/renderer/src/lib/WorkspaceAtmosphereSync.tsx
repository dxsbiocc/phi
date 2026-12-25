import { memo, useLayoutEffect, useMemo } from 'react'
import { useTheme } from '@mui/material/styles'
import {
  useHomeCelestialState,
  useHomeWeatherCondition
} from '../features/home/hooks/useHomeWeather'
import { resolveHomeSkyRgbStops } from '../features/home/lib/homeSkyPalette'
import type { WorkspaceBackgroundStyle } from '../useThemeMode'
import { resolveWorkspaceAtmosphere } from './workspaceAtmosphere'

/**
 * Leaf subscriber that synchronizes the active workspace & dialog atmosphere
 * tokens onto `:root` CSS custom properties (`--phi-workspace-*`).
 *
 * Isolating the minute-aligned celestial subscription here prevents `App.tsx`
 * from re-rendering on sky ticks while letting all panels and MUI dialog
 * portals inherit the unified background automatically.
 */
export const WorkspaceAtmosphereSync = memo(function WorkspaceAtmosphereSync({
  backgroundStyle
}: {
  backgroundStyle: WorkspaceBackgroundStyle
}): null {
  const theme = useTheme()
  const skyActive = backgroundStyle === 'sky'
  const celestial = useHomeCelestialState(skyActive)
  const condition = useHomeWeatherCondition(skyActive)
  const dark = theme.palette.mode === 'dark'

  const tokens = useMemo(() => {
    const skyStops = skyActive ? resolveHomeSkyRgbStops(celestial, dark, condition) : null
    return resolveWorkspaceAtmosphere(theme, backgroundStyle, skyStops)
  }, [backgroundStyle, celestial, condition, dark, skyActive, theme])

  useLayoutEffect(() => {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    root.dataset.theme = dark ? 'dark' : 'light'
    const rootStyle = root.style
    rootStyle.setProperty('--phi-workspace-bg-color', tokens.backgroundColor)
    rootStyle.setProperty('--phi-workspace-bg-image', tokens.backgroundImage)
    rootStyle.setProperty('--phi-workspace-border-color', tokens.borderColor)
    rootStyle.setProperty('--phi-workspace-divider-color', tokens.dividerColor)
  }, [dark, tokens])

  return null
})
