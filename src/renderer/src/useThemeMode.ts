import { useEffect, useState } from 'react'
import type { EffectiveMode, ThemeMode } from './theme'
import { isThemePaletteId, type ThemePaletteId } from './themePalettes'

export type WorkspaceBackgroundStyle = 'sky' | 'theme-workspace' | 'theme-all'

const STORAGE_KEY = 'phi-theme-mode'
const PALETTE_STORAGE_KEY = 'phi-theme-palette'
const LEGACY_FAMILY_STORAGE_KEY = 'phi-theme-family'
const BACKGROUND_STYLE_STORAGE_KEY = 'phi-background-style'

export function isWorkspaceBackgroundStyle(value: unknown): value is WorkspaceBackgroundStyle {
  return value === 'sky' || value === 'theme-workspace' || value === 'theme-all'
}

function readStoredMode(): ThemeMode {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === 'light' || stored === 'dark' || stored === 'system') {
      return stored
    }
  } catch {
    // localStorage unavailable (e.g. private mode) — fall through to default
  }
  return 'system'
}

export function normalizeStoredThemePalette(value: unknown): ThemePaletteId {
  return isThemePaletteId(value) ? value : 'minimal'
}

function readStoredPalette(): ThemePaletteId {
  try {
    const stored = localStorage.getItem(PALETTE_STORAGE_KEY)
    if (isThemePaletteId(stored)) return stored
    // Both legacy families now use Minimal as their common design-system base.
    const legacy = localStorage.getItem(LEGACY_FAMILY_STORAGE_KEY)
    if (legacy === 'default' || legacy === 'minimal') return 'minimal'
  } catch {
    // ignore — fall through to default
  }
  return 'minimal'
}

function readStoredBackgroundStyle(): WorkspaceBackgroundStyle {
  try {
    const stored = localStorage.getItem(BACKGROUND_STYLE_STORAGE_KEY)
    if (isWorkspaceBackgroundStyle(stored)) return stored
  } catch {
    // ignore — fall through to default
  }
  return 'sky'
}

function readSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

export function readStoredThemeSelection(): {
  mode: ThemeMode
  palette: ThemePaletteId
  effectiveMode: EffectiveMode
  backgroundStyle: WorkspaceBackgroundStyle
} {
  const mode = readStoredMode()
  const palette = readStoredPalette()
  const backgroundStyle = readStoredBackgroundStyle()
  const effectiveMode: EffectiveMode =
    mode === 'system' ? (readSystemPrefersDark() ? 'dark' : 'light') : mode
  return { mode, palette, effectiveMode, backgroundStyle }
}

export function useThemeMode(): {
  mode: ThemeMode
  effectiveMode: EffectiveMode
  setMode: (mode: ThemeMode) => void
  palette: ThemePaletteId
  setPalette: (palette: ThemePaletteId) => void
  backgroundStyle: WorkspaceBackgroundStyle
  setBackgroundStyle: (style: WorkspaceBackgroundStyle) => void
} {
  const [mode, setModeState] = useState<ThemeMode>(readStoredMode)
  const [palette, setPaletteState] = useState<ThemePaletteId>(readStoredPalette)
  const [backgroundStyle, setBackgroundStyleState] =
    useState<WorkspaceBackgroundStyle>(readStoredBackgroundStyle)
  const [systemPrefersDark, setSystemPrefersDark] = useState(readSystemPrefersDark)

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const handleChange = (event: MediaQueryListEvent): void => setSystemPrefersDark(event.matches)
    media.addEventListener('change', handleChange)
    return () => media.removeEventListener('change', handleChange)
  }, [])

  useEffect(() => {
    const api =
      typeof window !== 'undefined'
        ? (window as { api?: { updateAppSettings?: (patch: unknown) => Promise<unknown> } }).api
        : undefined
    void api?.updateAppSettings?.({ themePalette: palette, themeMode: mode })?.catch(() => {
      // Keep local theme active even if main-process settings sync is unavailable.
    })
  }, [palette, mode])

  const setMode = (next: ThemeMode): void => {
    setModeState(next)
    try {
      localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // ignore persistence failures — the choice still applies for this session
    }
  }

  const setPalette = (next: ThemePaletteId): void => {
    setPaletteState(next)
    try {
      localStorage.setItem(PALETTE_STORAGE_KEY, next)
    } catch {
      // ignore persistence failures — the choice still applies for this session
    }
  }

  const setBackgroundStyle = (next: WorkspaceBackgroundStyle): void => {
    setBackgroundStyleState(next)
    try {
      localStorage.setItem(BACKGROUND_STYLE_STORAGE_KEY, next)
    } catch {
      // ignore persistence failures — the choice still applies for this session
    }
  }

  const effectiveMode: EffectiveMode =
    mode === 'system' ? (systemPrefersDark ? 'dark' : 'light') : mode

  return { mode, effectiveMode, setMode, palette, setPalette, backgroundStyle, setBackgroundStyle }
}
