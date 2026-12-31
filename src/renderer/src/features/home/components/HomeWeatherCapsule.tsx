import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent
} from 'react'
import { Box, Tooltip, Typography } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import type {
  HomeWeatherCondition,
  HomeWeatherSnapshot
} from '../../../../../shared/homeWeatherTypes'
import { useUiLanguage } from '../../../lib/i18n'
import { GLASS_BACKDROP } from '../../../minimalTheme/tokens'
import { useHomeCelestialState, useHomeWeather } from '../hooks/useHomeWeather'
import {
  formatLunarPhaseLabel,
  formatWeatherConditionLabel,
  type HomeCelestialState
} from '../lib/homeCelestial'
import { homeCopy } from '../lib/homeCopy'
import {
  buildWeatherForecastPrompt,
  formatRegionalTemperature,
  formatRegionalWindSpeed,
  resolveTemperatureUnit,
  type TemperatureUnit
} from '../lib/homeWeatherUnits'
import { HomeWeatherLocationPopover, LocationPinGlyph } from './HomeWeatherLocationPopover'

const CLOUD_PATH =
  'M4.2 10.2h7.4a2.6 2.6 0 0 0 .3-5.18A3.8 3.8 0 0 0 4.6 4.1 2.9 2.9 0 0 0 4.2 10.2Z'

function ClearCelestialGlyph({ isSun }: { isSun: boolean }): React.JSX.Element {
  return isSun ? (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="3.3" stroke="#f59e0b" strokeWidth="1.4" />
      <path
        d="M8 1.7v1.5M8 12.8v1.5M1.7 8h1.5M12.8 8h1.5M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1"
        stroke="#f59e0b"
        strokeWidth="1.25"
        strokeLinecap="round"
      />
    </svg>
  ) : (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M10.9 2.6a5.4 5.4 0 1 0 2.5 9.65A4.6 4.6 0 0 1 10.9 2.6Z"
        stroke="#a5b4fc"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  )
}

const WeatherGlyph = memo(function WeatherGlyph({
  isSun,
  condition
}: {
  isSun: boolean
  condition?: HomeWeatherCondition
}): React.JSX.Element {
  if (condition === 'thunderstorm') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d={CLOUD_PATH} stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
        <path d="M8.6 10.6L6.9 13h1.6l-.8 2.1 2.4-2.6H8.5l.1-1.9Z" fill="#facc15" />
      </svg>
    )
  }
  if (condition === 'rain' || condition === 'drizzle') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d={CLOUD_PATH} stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
        <line
          x1="5.6"
          y1="12"
          x2="4.9"
          y2="14.2"
          stroke="#38bdf8"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
        <line
          x1="9.8"
          y1="12"
          x2="9.1"
          y2="14.2"
          stroke="#38bdf8"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
      </svg>
    )
  }
  if (condition === 'snow') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d={CLOUD_PATH} stroke="currentColor" strokeWidth="1.35" />
        <circle cx="6" cy="13" r="1" fill="#93c5fd" />
        <circle cx="10" cy="13" r="1" fill="#93c5fd" />
      </svg>
    )
  }
  if (condition === 'cloudy' || condition === 'partly_cloudy' || condition === 'fog') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle
          cx="5.2"
          cy="5.2"
          r="2.3"
          stroke={isSun ? '#f59e0b' : '#818cf8'}
          strokeWidth="1.25"
        />
        <path
          d="M5.2 12.2h6.6a2.3 2.3 0 0 0 .2-4.58 3.3 3.3 0 0 0-6.35-.75A2.5 2.5 0 0 0 5.2 12.2Z"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  return <ClearCelestialGlyph isSun={isSun} />
})

function ForecastLaunchArrow(): React.JSX.Element {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
      className="phi-weather-forecast-arrow"
      style={{ flexShrink: 0 }}
    >
      <path
        d="M3.5 8.5L8.5 3.5M4.5 3.5H8.5V7.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function formatOnlineWeatherPrimary(weather: HomeWeatherSnapshot, unit: TemperatureUnit): string {
  const parts = [formatRegionalTemperature(weather.temperatureC!, unit)]
  if (weather.condition) parts.push(formatWeatherConditionLabel(weather.condition))
  const locationLabel = weather.city || weather.countryCode
  if (locationLabel) parts.push(locationLabel)
  return parts.join(' · ')
}

function resolveCelestialStatusSegments(
  celestial: HomeCelestialState,
  lunarText: string
): { arcText: string; secondary: string; extraTooltip: string | null } {
  if (celestial.sun.visible) {
    const sunArcText = homeCopy.sunProgressLabel(Math.round(celestial.sun.progress * 100))
    if (celestial.coVisible) {
      const moonArcText = homeCopy.moonProgressLabel(Math.round(celestial.moon.progress * 100))
      return {
        arcText: `${sunArcText} · ${moonArcText}`,
        secondary: `${homeCopy.sunAndMoonCoVisible} · ${lunarText}`,
        extraTooltip: null
      }
    }
    return { arcText: sunArcText, secondary: '', extraTooltip: null }
  }

  if (celestial.moon.renderVisible) {
    return {
      arcText: homeCopy.moonProgressLabel(Math.round(celestial.moon.progress * 100)),
      secondary: lunarText,
      extraTooltip: null
    }
  }

  const nextRiseText = celestial.moon.nextRiseTimeText
    ? homeCopy.moonriseAt(celestial.moon.nextRiseTimeText)
    : homeCopy.moonBelowHorizon
  return {
    arcText: nextRiseText,
    secondary: lunarText,
    extraTooltip: celestial.moon.nextRiseTimeText ? homeCopy.moonBelowHorizon : null
  }
}

function buildCapsuleCopy(
  celestial: HomeCelestialState,
  weather: HomeWeatherSnapshot | null,
  unit: TemperatureUnit,
  interactive: boolean
): { primary: string; secondary: string; tooltip: string } {
  const isOnline =
    weather?.status === 'ok' &&
    typeof weather.temperatureC === 'number' &&
    Number.isFinite(weather.temperatureC)
  const lunarText = formatLunarPhaseLabel(celestial.lunarPhase)
  const { arcText, secondary, extraTooltip } = resolveCelestialStatusSegments(celestial, lunarText)

  const primary = isOnline
    ? formatOnlineWeatherPrimary(weather, unit)
    : `${homeCopy.celestialTrackOffline} · ${arcText}`

  const tooltipParts = [primary]
  if (isOnline) tooltipParts.push(arcText)
  if (extraTooltip) tooltipParts.push(extraTooltip)
  tooltipParts.push(`${lunarText} (${Math.round(celestial.lunarIllumination * 100)}%)`)
  if (isOnline && typeof weather.windSpeedKmh === 'number') {
    tooltipParts.push(formatRegionalWindSpeed(weather.windSpeedKmh, unit))
  }
  if (interactive) {
    tooltipParts.push(homeCopy.clickToAskForecast)
  }
  return { primary, secondary, tooltip: tooltipParts.join(' · ') }
}

const CAPSULE_BASE_SX: SxProps<Theme> = {
  appearance: 'none',
  font: 'inherit',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.85,
  maxWidth: '100%',
  px: 1.45,
  py: 0.45,
  borderRadius: 999,
  backgroundClip: 'padding-box',
  border: 1,
  borderColor: (theme) =>
    theme.palette.mode === 'dark'
      ? alpha(theme.palette.common.white, 0.12)
      : alpha(theme.palette.common.black, 0.08),
  bgcolor: (theme) =>
    alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.24 : 0.4),
  backdropFilter: GLASS_BACKDROP.medium,
  WebkitBackdropFilter: GLASS_BACKDROP.medium,
  color: 'text.secondary',
  cursor: 'default',
  transition: 'border-color 160ms ease, background-color 160ms ease, transform 140ms ease',
  '& .phi-weather-forecast-arrow': {
    opacity: 0.56,
    transition: 'opacity 160ms ease, transform 160ms ease'
  },
  '@media (prefers-reduced-motion: reduce)': {
    transition: 'none',
    '& .phi-weather-forecast-arrow': { transition: 'none' }
  }
}

const CAPSULE_CLICKABLE_SX: SxProps<Theme> = {
  ...CAPSULE_BASE_SX,
  cursor: 'pointer',
  '&:hover': {
    borderColor: (theme: Theme) => alpha(theme.palette.primary.main, 0.48),
    bgcolor: (theme: Theme) =>
      alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.38 : 0.62),
    '& .phi-weather-forecast-arrow': {
      opacity: 1,
      transform: 'translate(1px, -1px)',
      color: 'primary.main'
    }
  },
  '&:active': { transform: 'scale(0.985)' },
  '&:focus-visible': {
    outline: '2px solid',
    outlineColor: 'primary.main',
    outlineOffset: 2
  }
}

const CAPSULE_DISABLED_SX: SxProps<Theme> = { ...CAPSULE_BASE_SX, opacity: 0.65 }

const LOCATION_BUTTON_SX: SxProps<Theme> = {
  appearance: 'none',
  font: 'inherit',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 26,
  height: 26,
  p: 0,
  flexShrink: 0,
  borderRadius: 999,
  backgroundClip: 'padding-box',
  border: 1,
  borderColor: (theme) =>
    theme.palette.mode === 'dark'
      ? alpha(theme.palette.common.white, 0.12)
      : alpha(theme.palette.common.black, 0.08),
  bgcolor: (theme) =>
    alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.24 : 0.4),
  backdropFilter: GLASS_BACKDROP.medium,
  WebkitBackdropFilter: GLASS_BACKDROP.medium,
  color: 'text.secondary',
  cursor: 'pointer',
  transition: 'border-color 160ms ease, background-color 160ms ease, color 160ms ease',
  '@media (prefers-reduced-motion: reduce)': {
    transition: 'none'
  },
  '&:hover': {
    borderColor: (theme) => alpha(theme.palette.primary.main, 0.48),
    bgcolor: (theme) =>
      alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.38 : 0.62),
    color: 'primary.main'
  },
  '&:focus-visible': {
    outline: '2px solid',
    outlineColor: 'primary.main',
    outlineOffset: 2
  }
}

const LOCATION_BUTTON_WARNING_SX: SxProps<Theme> = {
  ...LOCATION_BUTTON_SX,
  borderColor: (theme) =>
    alpha(theme.palette.warning.main, theme.palette.mode === 'dark' ? 0.56 : 0.5),
  bgcolor: (theme) =>
    alpha(theme.palette.warning.main, theme.palette.mode === 'dark' ? 0.16 : 0.12),
  color: (theme) => (theme.palette.mode === 'dark' ? '#fbbf24' : '#d97706'),
  '&:hover': {
    borderColor: (theme) =>
      alpha(theme.palette.warning.main, theme.palette.mode === 'dark' ? 0.85 : 0.78),
    bgcolor: (theme) =>
      alpha(theme.palette.warning.main, theme.palette.mode === 'dark' ? 0.26 : 0.2),
    color: (theme) => (theme.palette.mode === 'dark' ? '#fde68a' : '#b45309')
  },
  '&:focus-visible': {
    outline: '2px solid',
    outlineColor: 'warning.main',
    outlineOffset: 2
  }
}

function resolveCapsuleSurfaceSx(interactive: boolean, isDisabled: boolean): SxProps<Theme> {
  if (isDisabled) return CAPSULE_DISABLED_SX
  return interactive ? CAPSULE_CLICKABLE_SX : CAPSULE_BASE_SX
}

const WEATHER_BAR_SX = {
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  mb: 1.5
} as const
const CAPSULE_ROW_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 0.6,
  maxWidth: '100%'
} as const
const GLYPH_WRAP_SX = { display: 'inline-flex', alignItems: 'center', flexShrink: 0 } as const
const PRIMARY_TEXT_SX = {
  fontSize: '0.74rem',
  lineHeight: 1.3,
  fontWeight: 500,
  color: 'text.primary'
} as const
const SEPARATOR_DOT_SX = {
  width: 3,
  height: 3,
  borderRadius: '50%',
  bgcolor: 'text.disabled',
  flexShrink: 0
} as const
const SECONDARY_TEXT_SX = {
  fontSize: '0.73rem',
  lineHeight: 1.3,
  color: 'text.secondary',
  fontVariantNumeric: 'tabular-nums'
} as const

function CapsuleSegments({
  isSun,
  condition,
  primary,
  secondary,
  interactive
}: {
  isSun: boolean
  condition?: HomeWeatherCondition
  primary: string
  secondary: string
  interactive: boolean
}): React.JSX.Element {
  return (
    <>
      <Box sx={GLYPH_WRAP_SX}>
        <WeatherGlyph isSun={isSun} condition={condition} />
      </Box>
      <Typography component="span" variant="caption" noWrap sx={PRIMARY_TEXT_SX}>
        {primary}
      </Typography>
      {secondary ? (
        <>
          <Box component="span" aria-hidden="true" sx={SEPARATOR_DOT_SX} />
          <Typography component="span" variant="caption" noWrap sx={SECONDARY_TEXT_SX}>
            {secondary}
          </Typography>
        </>
      ) : null}
      {interactive ? <ForecastLaunchArrow /> : null}
    </>
  )
}

function CapsuleActionPill({
  celestial,
  weather,
  primary,
  secondary,
  tooltip,
  interactive,
  isDisabled,
  onClick
}: {
  celestial: HomeCelestialState
  weather: HomeWeatherSnapshot | null
  primary: string
  secondary: string
  tooltip: string
  interactive: boolean
  isDisabled: boolean
  onClick: () => void
}): React.JSX.Element {
  const condition = weather?.status === 'ok' ? weather.condition : undefined
  const content = (
    <CapsuleSegments
      isSun={celestial.body === 'sun'}
      condition={condition}
      primary={primary}
      secondary={secondary}
      interactive={interactive}
    />
  )
  if (!interactive) {
    return (
      <Box data-phi-snow-cap="true" title={tooltip} sx={CAPSULE_BASE_SX}>
        {content}
      </Box>
    )
  }
  return (
    <Box
      component="button"
      type="button"
      disabled={isDisabled}
      onClick={onClick}
      aria-label={tooltip}
      data-phi-home-weather-action="forecast"
      data-phi-snow-cap="true"
      title={tooltip}
      sx={resolveCapsuleSurfaceSx(true, isDisabled)}
    >
      {content}
    </Box>
  )
}

function useForecastSubmit(onAskForecast?: (promptText: string) => void | Promise<void>): {
  submitting: boolean
  submit: (promptText: string, disabled: boolean) => void
} {
  const [submitting, setSubmitting] = useState(false)
  const inFlightRef = useRef(false)
  const mountedRef = useRef(true)
  const onAskForecastRef = useRef(onAskForecast)
  useLayoutEffect(() => {
    onAskForecastRef.current = onAskForecast
  }, [onAskForecast])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const submit = useCallback((promptText: string, disabled: boolean): void => {
    const handler = onAskForecastRef.current
    if (!handler || disabled || inFlightRef.current) return
    inFlightRef.current = true
    setSubmitting(true)
    void Promise.resolve(handler(promptText))
      .catch(() => undefined)
      .finally(() => {
        inFlightRef.current = false
        if (mountedRef.current) setSubmitting(false)
      })
  }, [])
  return { submitting, submit }
}

function useLocationPopoverState(): {
  anchor: HTMLElement | null
  open: boolean
  toggle: (event: MouseEvent<HTMLElement>) => void
  close: () => void
  handleExited: () => void
} {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const toggle = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      const target = event.currentTarget
      if (open) {
        setOpen(false)
        return
      }
      setAnchor(target)
      setOpen(true)
    },
    [open]
  )
  const close = useCallback(() => setOpen(false), [])
  const handleExited = useCallback(() => setAnchor(null), [])
  return { anchor, open, toggle, close, handleExited }
}

function resolveLocationPickerView(
  enableLocationPicker: boolean,
  weather: HomeWeatherSnapshot | null,
  open: boolean,
  anchor: HTMLElement | null
): { hasMismatch: boolean; tooltip: string; popoverMounted: boolean } {
  const hasMismatch = enableLocationPicker && weather?.status === 'location_mismatch'
  return {
    hasMismatch,
    tooltip: hasMismatch
      ? homeCopy.locationMismatchBubble(weather?.detectedCity || weather?.detectedCountryCode)
      : homeCopy.locationSwitchTooltip,
    popoverMounted: enableLocationPicker && (open || anchor !== null)
  }
}

const LocationPickerButton = memo(function LocationPickerButton({
  hasMismatch,
  tooltip,
  onToggle
}: {
  hasMismatch: boolean
  tooltip: string
  onToggle: (event: MouseEvent<HTMLElement>) => void
}): React.JSX.Element {
  return (
    <Tooltip title={tooltip} arrow placement="top">
      <Box
        component="button"
        type="button"
        data-phi-home-weather-location-trigger="true"
        data-phi-home-location-mismatch={hasMismatch ? 'true' : undefined}
        aria-label={tooltip}
        onClick={onToggle}
        sx={hasMismatch ? LOCATION_BUTTON_WARNING_SX : LOCATION_BUTTON_SX}
      >
        <LocationPinGlyph size={12} />
      </Box>
    </Tooltip>
  )
})

export const HomeWeatherCapsule = memo(function HomeWeatherCapsule({
  celestial,
  weather,
  locale,
  timeZone,
  disabled = false,
  enableLocationPicker = false,
  onAskForecast
}: {
  celestial: HomeCelestialState
  weather: HomeWeatherSnapshot | null
  locale?: string
  timeZone?: string
  disabled?: boolean
  enableLocationPicker?: boolean
  onAskForecast?: (promptText: string) => void | Promise<void>
}): React.JSX.Element {
  useUiLanguage()
  const { submitting, submit } = useForecastSubmit(onAskForecast)
  const locationPopover = useLocationPopoverState()
  const unit = resolveTemperatureUnit({ countryCode: weather?.countryCode, locale, timeZone })
  const interactive = typeof onAskForecast === 'function'
  const copy = buildCapsuleCopy(celestial, weather, unit, interactive)
  const locationView = resolveLocationPickerView(
    enableLocationPicker,
    weather,
    locationPopover.open,
    locationPopover.anchor
  )
  const handleForecastClick = useCallback(() => {
    submit(buildWeatherForecastPrompt(celestial, weather, unit), disabled)
  }, [celestial, disabled, submit, unit, weather])

  return (
    <Box data-phi-home-weather-bar="true" data-phi-home-weather-unit={unit} sx={WEATHER_BAR_SX}>
      <Box sx={CAPSULE_ROW_SX}>
        <CapsuleActionPill
          celestial={celestial}
          weather={weather}
          primary={copy.primary}
          secondary={copy.secondary}
          tooltip={copy.tooltip}
          interactive={interactive}
          isDisabled={disabled || submitting}
          onClick={handleForecastClick}
        />
        {enableLocationPicker ? (
          <LocationPickerButton
            hasMismatch={locationView.hasMismatch}
            tooltip={locationView.tooltip}
            onToggle={locationPopover.toggle}
          />
        ) : null}
      </Box>
      {locationView.popoverMounted ? (
        <HomeWeatherLocationPopover
          open={locationPopover.open}
          anchorEl={locationPopover.anchor}
          onClose={locationPopover.close}
          onExited={locationPopover.handleExited}
        />
      ) : null}
    </Box>
  )
})

export const HomeWeatherHeader = memo(function HomeWeatherHeader({
  disabled = false,
  onAskForecast
}: {
  disabled?: boolean
  onAskForecast?: (promptText: string) => void | Promise<void>
}): React.JSX.Element {
  const weather = useHomeWeather()
  const celestial = useHomeCelestialState()
  return (
    <HomeWeatherCapsule
      celestial={celestial}
      weather={weather}
      disabled={disabled}
      enableLocationPicker
      onAskForecast={onAskForecast}
    />
  )
})
