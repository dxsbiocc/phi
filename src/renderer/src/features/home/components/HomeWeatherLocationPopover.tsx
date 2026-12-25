import { memo, useEffect, useRef, useState } from 'react'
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
import { useUiLanguage } from '../../../lib/i18n'
import {
  requestSystemWeatherLocation,
  searchWeatherCities,
  setHomeWeatherLocationPreference,
  useHomeWeatherLocationPreference
} from '../hooks/useHomeWeather'
import { homeCopy } from '../lib/homeCopy'

const SEARCH_DEBOUNCE_MS = 260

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

const POPOVER_PAPER_SX: SxProps<Theme> = {
  mt: 1,
  width: 312,
  maxWidth: 'calc(100vw - 32px)',
  p: 1.5,
  borderRadius: 3,
  border: 1,
  borderColor: (theme) =>
    theme.palette.mode === 'dark'
      ? alpha(theme.palette.common.white, 0.12)
      : alpha(theme.palette.common.black, 0.08),
  bgcolor: (theme) =>
    alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.88 : 0.94),
  backdropFilter: 'blur(18px) saturate(140%)',
  boxShadow: (theme) =>
    theme.palette.mode === 'dark'
      ? '0 16px 40px rgba(0, 0, 0, 0.45)'
      : '0 14px 36px rgba(15, 23, 42, 0.14)'
}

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

function CitySearchResults({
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
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', py: 1.25, px: 0.5 }}>
        <CircularProgress size={13} />
        <Typography variant="caption" color="text.secondary">
          {homeCopy.locationSearching}
        </Typography>
      </Stack>
    )
  }
  if (results.length > 0) {
    return (
      <List dense disablePadding sx={{ maxHeight: 196, overflowY: 'auto', mx: -0.5 }}>
        {results.map((candidate) => (
          <ListItemButton
            key={candidate.id}
            onClick={() => onSelect(candidate)}
            sx={{ borderRadius: 1.5, py: 0.55, px: 1 }}
          >
            <ListItemText
              primary={candidate.name}
              secondary={formatCandidateSubtitle(candidate)}
              slotProps={{
                primary: { variant: 'body2', noWrap: true, sx: { fontWeight: 500 } },
                secondary: { variant: 'caption', noWrap: true }
              }}
            />
          </ListItemButton>
        ))}
      </List>
    )
  }
  if (hasSearched) {
    return (
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ display: 'block', py: 1, px: 0.5 }}
      >
        {homeCopy.locationNoResults}
      </Typography>
    )
  }
  return null
}

function LocationPopoverActions({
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
          startIcon={locatingSystem ? <CircularProgress size={13} /> : <LocationPinGlyph />}
          sx={{ borderRadius: 2, textTransform: 'none', justifyContent: 'center' }}
        >
          {locatingSystem ? homeCopy.locationDetectingSystem : homeCopy.locationUseSystem}
        </Button>
        {mode !== 'auto' ? (
          <Button
            size="small"
            color="inherit"
            fullWidth
            onClick={onResetAuto}
            sx={{
              borderRadius: 2,
              textTransform: 'none',
              color: 'text.secondary',
              fontSize: '0.76rem'
            }}
          >
            {homeCopy.locationUseAuto}
          </Button>
        ) : null}
      </Stack>
      {systemError ? (
        <Typography variant="caption" color="warning.main" sx={{ lineHeight: 1.4 }}>
          {systemError}
        </Typography>
      ) : null}
    </>
  )
}

function LocationSearchInput({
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
  return (
    <>
      <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 600, fontSize: '0.82rem' }}>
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
        onChange={(event) => onChange(event.target.value)}
        placeholder={homeCopy.locationSearchPlaceholder}
        slotProps={{
          input: {
            startAdornment: (
              <InputAdornment position="start" sx={{ color: 'text.secondary' }}>
                <SearchGlyph />
              </InputAdornment>
            )
          }
        }}
        sx={{ '& .MuiOutlinedInput-root': { borderRadius: 2, fontSize: '0.82rem' } }}
      />
    </>
  )
}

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

  useEffect(() => {
    if (!open) reqIdRef.current += 1
    return () => {
      reqIdRef.current += 1
    }
  }, [open])

  const reset = (): void => {
    reqIdRef.current += 1
    setLocating(false)
    setError(null)
  }

  const trigger = (): void => {
    if (locating) return
    const reqId = ++reqIdRef.current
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
        if (reqIdRef.current === reqId) setLocating(false)
      })
  }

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

  const handleClose = (): void => {
    systemLoc.reset()
    onClose()
  }

  const handleExited = (): void => {
    setQuery('')
    onExited()
  }

  const handlePickCandidate = (candidate: HomeWeatherCityCandidate): void => {
    void setHomeWeatherLocationPreference({
      mode: 'manual',
      latitude: candidate.latitude,
      longitude: candidate.longitude,
      city: candidate.name,
      ...(candidate.admin1 ? { admin1: candidate.admin1 } : {}),
      ...(candidate.countryCode ? { countryCode: candidate.countryCode } : {})
    })
    handleClose()
  }

  return (
    <Popover
      open={open && Boolean(anchorEl)}
      anchorEl={anchorEl}
      onClose={handleClose}
      disableAutoFocus
      slots={{ transition: ScrollUnrollDownTransition }}
      transitionDuration={SCROLL_UNROLL_TIMEOUT}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      transformOrigin={{ vertical: 'top', horizontal: 'center' }}
      slotProps={{
        transition: {
          onEntered: () => {
            searchInputRef.current?.focus({ preventScroll: true })
          },
          onExited: handleExited
        },
        paper: { sx: POPOVER_PAPER_SX }
      }}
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
          onResetAuto={() => {
            void setHomeWeatherLocationPreference({ mode: 'auto' })
            handleClose()
          }}
        />
      </Stack>
    </Popover>
  )
})
