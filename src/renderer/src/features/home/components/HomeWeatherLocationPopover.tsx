import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Box,
  Button,
  CircularProgress,
  InputAdornment,
  List,
  ListItemButton,
  ListItemText,
  Popover,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import type {
  HomeWeatherCityCandidate,
  HomeWeatherLocationPreference,
  HomeWeatherSystemLocationResult
} from '../../../../../shared/homeWeatherTypes'
import {
  SCROLL_UNROLL_TIMEOUT,
  ScrollUnrollDownTransition
} from '../../../components/ScrollUnrollTransition'
import { composerPopupGlassStyles } from '../../../components/chat/composerControlStyles'
import { useUiLanguage } from '../../../lib/i18n'
import {
  requestSystemWeatherLocation,
  searchWeatherCities,
  setHomeWeatherLocationPreference,
  useHomeWeatherLocationPreference
} from '../hooks/useHomeWeather'
import { homeCopy } from '../lib/homeCopy'

const SEARCH_DEBOUNCE_MS = 260

const POPOVER_SLOTS = { transition: ScrollUnrollDownTransition } as const
const POPOVER_ANCHOR_ORIGIN = { vertical: 'bottom', horizontal: 'center' } as const
const POPOVER_TRANSFORM_ORIGIN = { vertical: 'top', horizontal: 'center' } as const

function formatSourceLabel(mode: HomeWeatherLocationPreference['mode']): string {
  if (mode === 'system') return homeCopy.locationSourceSystem
  if (mode === 'manual') return homeCopy.locationSourceManual
  return homeCopy.locationSourceAuto
}

function formatSystemLocationError(result: HomeWeatherSystemLocationResult): string {
  if (result.ok) return ''
  switch (result.reason) {
    case 'denied':
      return homeCopy.locationErrorDenied
    case 'timeout':
      return homeCopy.locationErrorTimeout
    case 'unsupported':
      return homeCopy.locationErrorUnsupported
    default:
      return homeCopy.locationErrorUnknown
  }
}

function formatCandidateSubtitle(candidate: HomeWeatherCityCandidate): string {
  return [candidate.admin1, candidate.country || candidate.countryCode].filter(Boolean).join(', ')
}

export function LocationPinGlyph({ size = 14 }: { size?: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 1.8a4.2 4.2 0 0 0-4.2 4.2c0 3.05 4.2 7.9 4.2 7.9s4.2-4.85 4.2-7.9A4.2 4.2 0 0 0 8 1.8Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="6" r="1.45" fill="currentColor" />
    </svg>
  )
}

function SearchGlyph(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="7.2" cy="7.2" r="4.5" stroke="currentColor" strokeWidth="1.35" />
      <path d="M10.7 10.7 14 14" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  )
}

const POPOVER_PAPER_SX: SxProps<Theme> = (theme) => ({
  '&&': {
    mt: 1,
    width: 312,
    maxWidth: 'calc(100vw - 32px)',
    p: 1.5,
    borderRadius: '16px',
    ...composerPopupGlassStyles(theme)
  }
})

const MODE_BADGE_SX: SxProps<Theme> = {
  px: 0.9,
  py: 0.2,
  borderRadius: 999,
  fontSize: '0.68rem',
  lineHeight: 1.35,
  color: 'text.secondary',
  bgcolor: (theme) =>
    theme.palette.mode === 'dark'
      ? alpha(theme.palette.common.white, 0.08)
      : alpha(theme.palette.common.black, 0.05)
}

const SEARCH_HEADER_SX = { alignItems: 'center', justifyContent: 'space-between' } as const
const SEARCH_TITLE_SX = { fontWeight: 600, fontSize: '0.82rem' } as const
const SEARCH_TEXT_FIELD_SX = {
  '& .MuiOutlinedInput-root': { borderRadius: 2, fontSize: '0.82rem' }
} as const
const SEARCH_ADORNMENT_SX = { color: 'text.secondary' } as const
const SEARCH_INPUT_SLOT_PROPS = {
  input: {
    startAdornment: (
      <InputAdornment position="start" sx={SEARCH_ADORNMENT_SX}>
        <SearchGlyph />
      </InputAdornment>
    )
  }
} as const

const SEARCHING_ROW_SX = { alignItems: 'center', py: 1.25, px: 0.5 } as const
const CANDIDATE_LIST_SX = { maxHeight: 196, overflowY: 'auto', mx: -0.5 } as const
const CANDIDATE_BUTTON_SX = { borderRadius: 1.5, py: 0.55, px: 1 } as const
const CANDIDATE_TEXT_SLOT_PROPS = {
  primary: { variant: 'body2', noWrap: true, sx: { fontWeight: 500 } },
  secondary: { variant: 'caption', noWrap: true }
} as const
const NO_RESULTS_SX = { display: 'block', py: 1, px: 0.5 } as const

const ACTION_SYSTEM_BTN_SX = {
  borderRadius: 2,
  textTransform: 'none',
  justifyContent: 'center'
} as const
const ACTION_AUTO_BTN_SX = {
  borderRadius: 2,
  textTransform: 'none',
  color: 'text.secondary',
  fontSize: '0.76rem'
} as const
const ERROR_TEXT_SX = { lineHeight: 1.4 } as const

const LOCATION_PIN_ICON = <LocationPinGlyph />
const LOCATING_SPINNER = <CircularProgress size={13} />

function useCitySearch(
  open: boolean,
  query: string,
  language: string
): { results: HomeWeatherCityCandidate[]; searching: boolean; hasSearched: boolean } {
  const activeQuery = open && query.trim().length >= 2 ? query.trim() : ''
  const cacheKey = activeQuery ? `${language}:${activeQuery}` : ''
  const [completed, setCompleted] = useState<{
    key: string
    results: HomeWeatherCityCandidate[]
  } | null>(null)
  const reqIdRef = useRef(0)

  useEffect(() => {
    if (!activeQuery) return
    const myReqId = ++reqIdRef.current
    const myKey = `${language}:${activeQuery}`
    const timer = setTimeout(() => {
      void searchWeatherCities(activeQuery, language)
        .then((candidates) => {
          if (reqIdRef.current === myReqId) {
            setCompleted({ key: myKey, results: candidates })
          }
        })
        .catch(() => {
          if (reqIdRef.current === myReqId) {
            setCompleted({ key: myKey, results: [] })
          }
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [activeQuery, language])

  if (!cacheKey) return { results: [], searching: false, hasSearched: false }
  const isCurrent = completed?.key === cacheKey
  return {
    results: isCurrent ? completed.results : [],
    searching: !isCurrent,
    hasSearched: isCurrent
  }
}

const CitySearchResults = memo(function CitySearchResults({
  results,
  searching,
  hasSearched,
  onSelect
}: {
  results: HomeWeatherCityCandidate[]
  searching: boolean
  hasSearched: boolean
  onSelect: (candidate: HomeWeatherCityCandidate) => void
}): React.JSX.Element | null {
  if (searching) {
    return (
      <Stack direction="row" spacing={1} sx={SEARCHING_ROW_SX}>
        {LOCATING_SPINNER}
        <Typography variant="caption" color="text.secondary">
          {homeCopy.locationSearching}
        </Typography>
      </Stack>
    )
  }
  if (results.length > 0) {
    return (
      <List dense disablePadding sx={CANDIDATE_LIST_SX}>
        {results.map((candidate) => (
          <ListItemButton
            key={candidate.id}
            onClick={() => onSelect(candidate)}
            sx={CANDIDATE_BUTTON_SX}
          >
            <ListItemText
              primary={candidate.name}
              secondary={formatCandidateSubtitle(candidate)}
              slotProps={CANDIDATE_TEXT_SLOT_PROPS}
            />
          </ListItemButton>
        ))}
      </List>
    )
  }
  if (hasSearched) {
    return (
      <Typography variant="caption" color="text.secondary" sx={NO_RESULTS_SX}>
        {homeCopy.locationNoResults}
      </Typography>
    )
  }
  return null
})

const LocationPopoverActions = memo(function LocationPopoverActions({
  mode,
  locatingSystem,
  systemError,
  onUseSystem,
  onResetAuto
}: {
  mode: HomeWeatherLocationPreference['mode']
  locatingSystem: boolean
  systemError: string | null
  onUseSystem: () => void
  onResetAuto: () => void
}): React.JSX.Element {
  return (
    <>
      <Stack spacing={0.75}>
        <Button
          size="small"
          variant="outlined"
          fullWidth
          disabled={locatingSystem}
          onClick={onUseSystem}
          startIcon={locatingSystem ? LOCATING_SPINNER : LOCATION_PIN_ICON}
          sx={ACTION_SYSTEM_BTN_SX}
        >
          {locatingSystem ? homeCopy.locationDetectingSystem : homeCopy.locationUseSystem}
        </Button>
        {mode !== 'auto' ? (
          <Button
            size="small"
            color="inherit"
            fullWidth
            onClick={onResetAuto}
            sx={ACTION_AUTO_BTN_SX}
          >
            {homeCopy.locationUseAuto}
          </Button>
        ) : null}
      </Stack>
      {systemError ? (
        <Typography variant="caption" color="warning.main" sx={ERROR_TEXT_SX}>
          {systemError}
        </Typography>
      ) : null}
    </>
  )
})

const LocationSearchInput = memo(function LocationSearchInput({
  inputRef,
  mode,
  query,
  onChange
}: {
  inputRef: React.RefObject<HTMLInputElement | null>
  mode: HomeWeatherLocationPreference['mode']
  query: string
  onChange: (value: string) => void
}): React.JSX.Element {
  const handleChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      onChange(event.target.value)
    },
    [onChange]
  )

  return (
    <>
      <Stack direction="row" sx={SEARCH_HEADER_SX}>
        <Typography variant="subtitle2" sx={SEARCH_TITLE_SX}>
          {homeCopy.locationPopoverTitle}
        </Typography>
        <Box component="span" sx={MODE_BADGE_SX}>
          {formatSourceLabel(mode)}
        </Box>
      </Stack>
      <TextField
        inputRef={inputRef}
        size="small"
        fullWidth
        value={query}
        onChange={handleChange}
        placeholder={homeCopy.locationSearchPlaceholder}
        slotProps={SEARCH_INPUT_SLOT_PROPS}
        sx={SEARCH_TEXT_FIELD_SX}
      />
    </>
  )
})

function useSystemLocationRequest(
  open: boolean,
  onSuccess: () => void
): {
  locating: boolean
  error: string | null
  trigger: () => void
  reset: () => void
} {
  const [locating, setLocating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reqIdRef = useRef(0)
  const locatingRef = useRef(false)

  useEffect(() => {
    if (!open) {
      reqIdRef.current += 1
      locatingRef.current = false
    }
    return () => {
      reqIdRef.current += 1
      locatingRef.current = false
    }
  }, [open])

  const reset = useCallback((): void => {
    reqIdRef.current += 1
    locatingRef.current = false
    setLocating(false)
    setError(null)
  }, [])

  const trigger = useCallback((): void => {
    if (locatingRef.current) return
    const reqId = ++reqIdRef.current
    locatingRef.current = true
    setError(null)
    setLocating(true)
    void requestSystemWeatherLocation()
      .then((result) => {
        if (reqIdRef.current !== reqId) return
        if (result.ok) onSuccess()
        else setError(formatSystemLocationError(result))
      })
      .catch(() => {
        if (reqIdRef.current === reqId) setError(homeCopy.locationErrorUnknown)
      })
      .finally(() => {
        if (reqIdRef.current === reqId) {
          locatingRef.current = false
          setLocating(false)
        }
      })
  }, [onSuccess])

  return { locating, error, trigger, reset }
}

export const HomeWeatherLocationPopover = memo(function HomeWeatherLocationPopover({
  open,
  anchorEl,
  onClose,
  onExited
}: {
  open: boolean
  anchorEl: HTMLElement | null
  onClose: () => void
  onExited: () => void
}): React.JSX.Element {
  const language = useUiLanguage()
  const preference = useHomeWeatherLocationPreference()
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const [query, setQuery] = useState('')
  const { results, searching, hasSearched } = useCitySearch(open, query, language)

  const systemLoc = useSystemLocationRequest(open, onClose)
  const { reset: resetSystemLoc } = systemLoc

  const handleClose = useCallback((): void => {
    resetSystemLoc()
    onClose()
  }, [resetSystemLoc, onClose])

  const handleEntered = useCallback((): void => {
    searchInputRef.current?.focus({ preventScroll: true })
  }, [])

  const handleExited = useCallback((): void => {
    setQuery('')
    onExited()
  }, [onExited])

  const handlePickCandidate = useCallback(
    (candidate: HomeWeatherCityCandidate): void => {
      void setHomeWeatherLocationPreference({
        mode: 'manual',
        latitude: candidate.latitude,
        longitude: candidate.longitude,
        city: candidate.name,
        ...(candidate.admin1 ? { admin1: candidate.admin1 } : {}),
        ...(candidate.countryCode ? { countryCode: candidate.countryCode } : {})
      })
      handleClose()
    },
    [handleClose]
  )

  const handleResetAuto = useCallback((): void => {
    void setHomeWeatherLocationPreference({ mode: 'auto' })
    handleClose()
  }, [handleClose])

  const popoverSlotProps = useMemo(
    () => ({
      transition: {
        onEntered: handleEntered,
        onExited: handleExited
      },
      paper: { sx: POPOVER_PAPER_SX }
    }),
    [handleEntered, handleExited]
  )

  return (
    <Popover
      open={open && Boolean(anchorEl)}
      anchorEl={anchorEl}
      onClose={handleClose}
      disableAutoFocus
      slots={POPOVER_SLOTS}
      transitionDuration={SCROLL_UNROLL_TIMEOUT}
      anchorOrigin={POPOVER_ANCHOR_ORIGIN}
      transformOrigin={POPOVER_TRANSFORM_ORIGIN}
      slotProps={popoverSlotProps}
    >
      <Stack spacing={1.25} data-phi-home-location-popover="true">
        <LocationSearchInput
          inputRef={searchInputRef}
          mode={preference.mode}
          query={query}
          onChange={setQuery}
        />
        <CitySearchResults
          results={results}
          searching={searching}
          hasSearched={hasSearched}
          onSelect={handlePickCandidate}
        />
        <LocationPopoverActions
          mode={preference.mode}
          locatingSystem={systemLoc.locating}
          systemError={systemLoc.error}
          onUseSystem={systemLoc.trigger}
          onResetAuto={handleResetAuto}
        />
      </Stack>
    </Popover>
  )
})
