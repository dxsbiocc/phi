import { settingsUi } from '../lib/settingsUi'
import { isUiLanguage, useUiLanguage, type UiLanguage } from '../../../lib/i18n'
import { memo, useCallback, useId } from 'react'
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
  type SxProps,
  type Theme
} from '@mui/material'

import { workspacePanelCardBorderColor } from '../../../lib/workspaceAtmosphere'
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

const ROOT_STACK_SX = { width: '100%', maxWidth: 760 } as const
const FORM_CONTROL_FULL_SX = { width: '100%' } as const
const SECTION_LABEL_SX = { mb: 1.25, typography: 'body2' } as const
const PALETTE_GRID_SX = {
  display: 'grid',
  gridTemplateColumns: { xs: '1fr', md: 'repeat(2, minmax(0, 1fr))' },
  gap: 1
} as const
const BACKGROUND_STYLE_GRID_SX = {
  display: 'grid',
  gridTemplateColumns: { xs: '1fr', md: 'repeat(3, minmax(0, 1fr))' },
  gap: 1
} as const
const MODE_GRID_SX = {
  display: 'grid',
  gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
  gap: 1
} as const
const RADIO_SX = { p: 0.75 } as const
const PALETTE_ROW_LABEL_SX = {
  alignItems: 'center',
  justifyContent: 'space-between',
  width: '100%'
} as const
const OPTION_TITLE_SX = { fontWeight: 600 } as const
const OPTION_DESC_BLOCK_SX = { display: 'block' } as const
const SWATCH_STACK_SX = { flexShrink: 0 } as const

function buildRadioCardSx(
  selected: boolean,
  variant: 'palette' | 'background' | 'mode'
): SxProps<Theme> {
  return (theme) => ({
    m: 0,
    px: 1.25,
    py: variant === 'background' ? 0.9 : 0.75,
    minHeight: variant === 'background' ? 68 : variant === 'mode' ? 58 : 56,
    ...(variant === 'background' ? { alignItems: 'flex-start' } : null),
    border: '1px solid',
    borderRadius: 1.5,
    borderColor: selected ? 'primary.main' : workspacePanelCardBorderColor(theme),
    bgcolor: selected ? alpha(theme.palette.primary.main, 0.07) : 'transparent',
    '&:hover': { bgcolor: alpha(theme.palette.primary.main, 0.08) },
    '&:has(input:focus-visible)': {
      outline: '2px solid',
      outlineColor: 'primary.main',
      outlineOffset: 2
    },
    '& .MuiFormControlLabel-label':
      variant === 'palette'
        ? { flex: 1, minWidth: 0, ml: 0.75 }
        : variant === 'background'
          ? { ml: 0.75, minWidth: 0, pt: 0.25 }
          : { ml: 0.75, minWidth: 0 }
  })
}

const PALETTE_CARD_SELECTED_SX = buildRadioCardSx(true, 'palette')
const PALETTE_CARD_IDLE_SX = buildRadioCardSx(false, 'palette')
const BG_CARD_SELECTED_SX = buildRadioCardSx(true, 'background')
const BG_CARD_IDLE_SX = buildRadioCardSx(false, 'background')
const MODE_CARD_SELECTED_SX = buildRadioCardSx(true, 'mode')
const MODE_CARD_IDLE_SX = buildRadioCardSx(false, 'mode')

const SWATCH_DOT_SX_CACHE = new Map<string, SxProps<Theme>>()
function swatchDotSx(color: string): SxProps<Theme> {
  let cached = SWATCH_DOT_SX_CACHE.get(color)
  if (!cached) {
    cached = (theme) => ({
      width: 16,
      height: 16,
      borderRadius: '50%',
      bgcolor: color,
      border: '1px solid',
      borderColor: alpha(theme.palette.text.primary, 0.15)
    })
    SWATCH_DOT_SX_CACHE.set(color, cached)
  }
  return cached
}

const PALETTE_PREVIEW_COLORS = new Map(
  THEME_PALETTES.map((option) => [option.id, themePalettePreviewColors(option)] as const)
)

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

export const AppearanceSettingsSection = memo(function AppearanceSettingsSection({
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
  const paletteLabelId = useId()
  const backgroundStyleLabelId = useId()
  const modeLabelId = useId()
  const languageLabelId = useId()

  const handleLanguageChange = useCallback(
    (_: unknown, next: string) => {
      if (isUiLanguage(next)) onSelectLanguage?.(next)
    },
    [onSelectLanguage]
  )
  const handlePaletteChange = useCallback(
    (_: unknown, next: string) => {
      if (isThemePaletteId(next)) onSelectPalette(next)
    },
    [onSelectPalette]
  )
  const handleBackgroundStyleChange = useCallback(
    (_: unknown, next: string) => {
      if (isWorkspaceBackgroundStyle(next)) onSelectBackgroundStyle?.(next)
    },
    [onSelectBackgroundStyle]
  )
  const handleModeChange = useCallback(
    (_: unknown, next: string) => {
      if (next === 'light' || next === 'dark' || next === 'system') onSelectMode(next)
    },
    [onSelectMode]
  )

  return (
    <Stack spacing={3} sx={ROOT_STACK_SX}>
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
          onChange={handleLanguageChange}
        >
          <FormControlLabel value="en" control={<Radio />} label="English" />
          <FormControlLabel value="zh-CN" control={<Radio />} label="简体中文" />
        </RadioGroup>
        <Typography variant="caption" color="text.secondary">
          {settingsUi.languageAppliesImmediately}
        </Typography>
      </FormControl>

      <FormControl sx={FORM_CONTROL_FULL_SX}>
        <FormLabel id={paletteLabelId} sx={SECTION_LABEL_SX}>
          {settingsUi.colorPalette}
        </FormLabel>
        <RadioGroup
          aria-labelledby={paletteLabelId}
          name="theme-palette"
          value={palette}
          onChange={handlePaletteChange}
          sx={PALETTE_GRID_SX}
        >
          {THEME_PALETTES.map((option) => (
            <FormControlLabel
              key={option.id}
              value={option.id}
              control={<Radio size="small" sx={RADIO_SX} />}
              label={
                <Stack direction="row" spacing={1.25} sx={PALETTE_ROW_LABEL_SX}>
                  <Typography variant="body2" sx={OPTION_TITLE_SX}>
                    {option.label}
                  </Typography>
                  <Stack direction="row" spacing={0.5} aria-hidden="true" sx={SWATCH_STACK_SX}>
                    {(PALETTE_PREVIEW_COLORS.get(option.id) ?? []).map((color) => (
                      <Box key={color} sx={swatchDotSx(color)} />
                    ))}
                  </Stack>
                </Stack>
              }
              sx={palette === option.id ? PALETTE_CARD_SELECTED_SX : PALETTE_CARD_IDLE_SX}
            />
          ))}
        </RadioGroup>
      </FormControl>

      <FormControl sx={FORM_CONTROL_FULL_SX}>
        <FormLabel id={backgroundStyleLabelId} sx={SECTION_LABEL_SX}>
          {settingsUi.backgroundStyle}
        </FormLabel>
        <RadioGroup
          row
          aria-labelledby={backgroundStyleLabelId}
          name="background-style"
          value={backgroundStyle}
          onChange={handleBackgroundStyleChange}
          sx={BACKGROUND_STYLE_GRID_SX}
        >
          {BACKGROUND_STYLE_OPTIONS.map((option) => (
            <FormControlLabel
              key={option.value}
              value={option.value}
              control={<Radio size="small" sx={RADIO_SX} />}
              label={
                <Box>
                  <Typography variant="body2" sx={OPTION_TITLE_SX}>
                    {option.label}
                  </Typography>
                  <Typography variant="caption" color="text.secondary" sx={OPTION_DESC_BLOCK_SX}>
                    {option.description}
                  </Typography>
                </Box>
              }
              sx={backgroundStyle === option.value ? BG_CARD_SELECTED_SX : BG_CARD_IDLE_SX}
            />
          ))}
        </RadioGroup>
      </FormControl>

      <FormControl sx={FORM_CONTROL_FULL_SX}>
        <FormLabel id={modeLabelId} sx={SECTION_LABEL_SX}>
          {settingsUi.appearanceMode}
        </FormLabel>
        <RadioGroup
          row
          aria-labelledby={modeLabelId}
          name="theme-mode"
          value={mode}
          onChange={handleModeChange}
          sx={MODE_GRID_SX}
        >
          {MODE_OPTIONS.map((option) => (
            <FormControlLabel
              key={option.value}
              value={option.value}
              control={<Radio size="small" sx={RADIO_SX} />}
              label={
                <Box>
                  <Typography variant="body2" sx={OPTION_TITLE_SX}>
                    {option.label}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    {option.description}
                  </Typography>
                </Box>
              }
              sx={mode === option.value ? MODE_CARD_SELECTED_SX : MODE_CARD_IDLE_SX}
            />
          ))}
        </RadioGroup>
      </FormControl>
    </Stack>
  )
})
