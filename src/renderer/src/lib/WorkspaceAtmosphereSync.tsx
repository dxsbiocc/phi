import { memo, useLayoutEffect, useMemo, useRef } from 'react'
import { useTheme } from '@mui/material/styles'
import {
  useHomeCelestialState,
  useHomeWeatherCondition
} from '../features/home/hooks/useHomeWeather'
import { resolveHomeSkyRgbStops } from '../features/home/lib/homeSkyPalette'
import type { WorkspaceBackgroundStyle } from '../useThemeMode'
import { resolveWorkspaceAtmosphere } from './workspaceAtmosphere'

interface WrittenAtmosphereState {
  theme: 'dark' | 'light'
  bgColor: string
  bgImage: string
  borderColor: string
  dividerColor: string
}

/**
 * Leaf subscriber that synchronizes the active workspace & dialog atmosphere
 * tokens onto `:root` CSS custom properties (`--phi-workspace-*`).
 *
 * Isolating the minute-aligned celestial subscription here prevents `App.tsx`
 * from re-rendering on sky ticks while letting all panels and MUI dialog
 * portals inherit the unified background automatically. Diffing against the
 * last written values avoids redundant `:root` style invalidations when tokens
 * (such as border/divider colors or nighttime sky stops) have not changed.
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
  const lastWrittenRef = useRef<WrittenAtmosphereState | null>(null)

  const tokens = useMemo(() => {
    const skyStops = skyActive ? resolveHomeSkyRgbStops(celestial, dark, condition) : null
    return resolveWorkspaceAtmosphere(theme, backgroundStyle, skyStops)
  }, [backgroundStyle, celestial, condition, dark, skyActive, theme])

  useLayoutEffect(() => {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    const rootStyle = root.style
    const nextTheme: 'dark' | 'light' = dark ? 'dark' : 'light'
    const prev = lastWrittenRef.current

    if (!prev || prev.theme !== nextTheme) {
      root.dataset.theme = nextTheme
    }
    if (!prev || prev.bgColor !== tokens.backgroundColor) {
      rootStyle.setProperty('--phi-workspace-bg-color', tokens.backgroundColor)
    }
    if (!prev || prev.bgImage !== tokens.backgroundImage) {
      rootStyle.setProperty('--phi-workspace-bg-image', tokens.backgroundImage)
    }
    if (!prev || prev.borderColor !== tokens.borderColor) {
      rootStyle.setProperty('--phi-workspace-border-color', tokens.borderColor)
    }
    if (!prev || prev.dividerColor !== tokens.dividerColor) {
      rootStyle.setProperty('--phi-workspace-divider-color', tokens.dividerColor)
    }

    lastWrittenRef.current = {
      theme: nextTheme,
      bgColor: tokens.backgroundColor,
      bgImage: tokens.backgroundImage,
      borderColor: tokens.borderColor,
      dividerColor: tokens.dividerColor
    }
  }, [dark, tokens])

  return null
})
