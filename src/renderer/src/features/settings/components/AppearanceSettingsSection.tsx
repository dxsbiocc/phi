import { settingsUi } from '../lib/settingsUi'
import { isUiLanguage, useUiLanguage, type UiLanguage } from '../../../lib/i18n'
import { useId } from 'react'
import {
  alpha,
  Box,
  FormControl,
  FormControlLabel,
  FormLabel,
  Radio,
  RadioGroup,
  Stack,
  Typography,
  useTheme
} from '@mui/material'

import type { ThemeMode } from '../../../theme'
import { isWorkspaceBackgroundStyle, type WorkspaceBackgroundStyle } from '../../../useThemeMode'
import {
  isThemePaletteId,
  THEME_PALETTES,
  themePalettePreviewColors,
  type ThemePaletteId
} from '../../../themePalettes'

interface AppearanceSettingsSectionProps {
  mode: ThemeMode
  onSelectMode: (mode: ThemeMode) => void
  palette: ThemePaletteId
  onSelectPalette: (palette: ThemePaletteId) => void
  backgroundStyle?: WorkspaceBackgroundStyle
  onSelectBackgroundStyle?: (style: WorkspaceBackgroundStyle) => void
  onSelectLanguage?: (language: UiLanguage) => void
  savingLanguage?: boolean
}

const BACKGROUND_STYLE_OPTIONS: readonly {
  value: WorkspaceBackgroundStyle
  label: string
  description: string
}[] = [
  {
    value: 'sky',
    get label() {
      return settingsUi.backgroundStyleSky
    },
    get description() {
      return settingsUi.backgroundStyleSkyDesc
    }
  },
  {
    value: 'theme-workspace',
    get label() {
      return settingsUi.backgroundStyleThemeWorkspace
    },
    get description() {
      return settingsUi.backgroundStyleThemeWorkspaceDesc
    }
  },
  {
    value: 'theme-all',
    get label() {
      return settingsUi.backgroundStyleThemeAll
    },
    get description() {
      return settingsUi.backgroundStyleThemeAllDesc
    }
  }
]

const MODE_OPTIONS: readonly { value: ThemeMode; label: string; description: string }[] = [
  {
    value: 'light',
    get label() {
      return settingsUi.light
    },
    get description() {
      return settingsUi.alwaysUseALightInterface
    }
  },
  {
    value: 'dark',
    get label() {
      return settingsUi.dark
    },
    get description() {
      return settingsUi.alwaysUseADarkInterface
    }
  },
  {
    value: 'system',
    get label() {
      return settingsUi.system
    },
    get description() {
      return settingsUi.matchYourSystemAppearance
    }
  }
]

export function AppearanceSettingsSection({
  mode,
  onSelectMode,
  palette,
  onSelectPalette,
  backgroundStyle = 'sky',
  onSelectBackgroundStyle,
  onSelectLanguage,
  savingLanguage = false
}: AppearanceSettingsSectionProps): React.JSX.Element {
  const language = useUiLanguage()
  const theme = useTheme()
  const paletteLabelId = useId()
  const backgroundStyleLabelId = useId()
  const modeLabelId = useId()
  const languageLabelId = useId()

  return (
    <Stack spacing={3} sx={{ width: '100%', maxWidth: 760 }}>
      <Box>
        <Typography variant="h5">{settingsUi.appearance}</Typography>
        <Typography variant="body2" color="text.secondary">
          {settingsUi.chooseYourInterfaceColorsAndAppearance}
        </Typography>
      </Box>

      <FormControl disabled={savingLanguage}>
        <FormLabel id={languageLabelId}>{settingsUi.interfaceLanguage}</FormLabel>
        <RadioGroup
          row
          aria-labelledby={languageLabelId}
          name="interface-language"
          value={language}
          onChange={(_, next) => {
            if (isUiLanguage(next)) onSelectLanguage?.(next)
          }}
        >
          <FormControlLabel value="en" control={<Radio />} label="English" />
          <FormControlLabel value="zh-CN" control={<Radio />} label="简体中文" />
        </RadioGroup>
        <Typography variant="caption" color="text.secondary">
          {settingsUi.languageAppliesImmediately}
        </Typography>
      </FormControl>

      <FormControl sx={{ width: '100%' }}>
        <FormLabel id={paletteLabelId} sx={{ mb: 1.25, typography: 'body2' }}>
          {settingsUi.colorPalette}
        </FormLabel>
        <RadioGroup
          aria-labelledby={paletteLabelId}
          name="theme-palette"
          value={palette}
          onChange={(_, next) => {
            if (isThemePaletteId(next)) onSelectPalette(next)
          }}
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: '1fr', md: 'repeat(2, minmax(0, 1fr))' },
            gap: 1
          }}
        >
          {THEME_PALETTES.map((option) => (
            <FormControlLabel
              key={option.id}
              value={option.id}
              control={<Radio size="small" sx={{ p: 0.75 }} />}
              label={
                <Stack
                  direction="row"
                  spacing={1.25}
                  sx={{ alignItems: 'center', justifyContent: 'space-between', width: '100%' }}
                >
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {option.label}
                  </Typography>
                  <Stack direction="row" spacing={0.5} aria-hidden="true" sx={{ flexShrink: 0 }}>
                    {themePalettePreviewColors(option).map((color) => (
                      <Box
                        key={color}
                        sx={{
                          width: 16,
                          height: 16,
                          borderRadius: '50%',
                          bgcolor: color,
                          border: '1px solid',
                          borderColor: alpha(theme.palette.text.primary, 0.15)
                        }}
                      />
                    ))}
                  </Stack>
                </Stack>
              }
              sx={{
                m: 0,
                px: 1.25,
                py: 0.75,
                minHeight: 56,
                border: '1px solid',
                borderRadius: 1.5,
                borderColor: palette === option.id ? 'primary.main' : 'divider',
                bgcolor:
                  palette === option.id ? alpha(theme.palette.primary.main, 0.07) : 'transparent',
                '&:hover': { bgcolor: alpha(theme.palette.primary.main, 0.08) },
                '&:has(input:focus-visible)': {
                  outline: '2px solid',
                  outlineColor: 'primary.main',
                  outlineOffset: 2
                },
                '& .MuiFormControlLabel-label': { flex: 1, minWidth: 0, ml: 0.75 }
              }}
            />
          ))}
        </RadioGroup>
      </FormControl>

      <FormControl sx={{ width: '100%' }}>
        <FormLabel id={backgroundStyleLabelId} sx={{ mb: 1.25, typography: 'body2' }}>
          {settingsUi.backgroundStyle}
        </FormLabel>
        <RadioGroup
          row
          aria-labelledby={backgroundStyleLabelId}
          name="background-style"
          value={backgroundStyle}
          onChange={(_, next) => {
            if (isWorkspaceBackgroundStyle(next)) onSelectBackgroundStyle?.(next)
          }}
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: '1fr', md: 'repeat(3, minmax(0, 1fr))' },
            gap: 1
          }}
        >
          {BACKGROUND_STYLE_OPTIONS.map((option) => (
            <FormControlLabel
              key={option.value}
              value={option.value}
              control={<Radio size="small" sx={{ p: 0.75 }} />}
              label={
                <Box>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {option.label}
                  </Typography>
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                    {option.description}
                  </Typography>
                </Box>
              }
              sx={{
                m: 0,
                px: 1.25,
                py: 0.9,
                minHeight: 68,
                alignItems: 'flex-start',
                border: '1px solid',
                borderRadius: 1.5,
                borderColor: backgroundStyle === option.value ? 'primary.main' : 'divider',
                bgcolor:
                  backgroundStyle === option.value
                    ? alpha(theme.palette.primary.main, 0.07)
                    : 'transparent',
                '&:hover': { bgcolor: alpha(theme.palette.primary.main, 0.08) },
                '&:has(input:focus-visible)': {
                  outline: '2px solid',
                  outlineColor: 'primary.main',
                  outlineOffset: 2
                },
                '& .MuiFormControlLabel-label': { ml: 0.75, minWidth: 0, pt: 0.25 }
              }}
            />
          ))}
        </RadioGroup>
      </FormControl>

      <FormControl sx={{ width: '100%' }}>
        <FormLabel id={modeLabelId} sx={{ mb: 1.25, typography: 'body2' }}>
          {settingsUi.appearanceMode}
        </FormLabel>
        <RadioGroup
          row
          aria-labelledby={modeLabelId}
          name="theme-mode"
          value={mode}
          onChange={(_, next) => {
            if (next === 'light' || next === 'dark' || next === 'system') onSelectMode(next)
          }}
          sx={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 1 }}
        >
          {MODE_OPTIONS.map((option) => (
            <FormControlLabel
              key={option.value}
              value={option.value}
              control={<Radio size="small" sx={{ p: 0.75 }} />}
              label={
                <Box>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {option.label}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    {option.description}
                  </Typography>
                </Box>
              }
              sx={{
                m: 0,
                px: 1.25,
                py: 0.75,
                minHeight: 58,
                border: '1px solid',
                borderRadius: 1.5,
                borderColor: mode === option.value ? 'primary.main' : 'divider',
                bgcolor:
                  mode === option.value ? alpha(theme.palette.primary.main, 0.07) : 'transparent',
                '&:hover': { bgcolor: alpha(theme.palette.primary.main, 0.08) },
                '&:has(input:focus-visible)': {
                  outline: '2px solid',
                  outlineColor: 'primary.main',
                  outlineOffset: 2
                },
                '& .MuiFormControlLabel-label': { ml: 0.75, minWidth: 0 }
              }}
            />
          ))}
        </RadioGroup>
      </FormControl>
    </Stack>
  )
}
