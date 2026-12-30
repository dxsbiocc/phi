import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  HomeWeatherCityCandidate,
  HomeWeatherSystemLocationResult
} from '../../../../../shared/homeWeatherTypes'
import { homeCopy } from '../lib/homeCopy'
import { requestSystemWeatherLocation, searchWeatherCities } from './useHomeWeather'

const SEARCH_DEBOUNCE_MS = 260
const MAX_CITY_SEARCH_CACHE_ENTRIES = 40

const citySearchCache = new Map<string, HomeWeatherCityCandidate[]>()

function readCachedCitySearch(key: string): HomeWeatherCityCandidate[] | undefined {
  const hit = citySearchCache.get(key)
  if (!hit) return undefined
  citySearchCache.delete(key)
  citySearchCache.set(key, hit)
  return hit
}

function writeCachedCitySearch(key: string, results: HomeWeatherCityCandidate[]): void {
  if (citySearchCache.has(key)) citySearchCache.delete(key)
  citySearchCache.set(key, results)
  if (citySearchCache.size > MAX_CITY_SEARCH_CACHE_ENTRIES) {
    const oldestKey = citySearchCache.keys().next().value
    if (oldestKey !== undefined) citySearchCache.delete(oldestKey)
  }
}

export function clearCitySearchCache(): void {
  citySearchCache.clear()
}

export function formatSystemLocationError(result: HomeWeatherSystemLocationResult): string {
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

export function useCitySearch(
  open: boolean,
  query: string,
  language: string
): { results: HomeWeatherCityCandidate[]; searching: boolean; hasSearched: boolean } {
  const activeQuery = open && query.trim().length >= 2 ? query.trim() : ''
  const cacheKey = activeQuery ? `${language}:${activeQuery}` : ''
  const cached = cacheKey ? readCachedCitySearch(cacheKey) : undefined
  const [completed, setCompleted] = useState<{
    key: string
    results: HomeWeatherCityCandidate[]
  } | null>(null)
  const reqIdRef = useRef(0)

  useEffect(() => {
    if (!activeQuery || cached !== undefined) return
    const myReqId = ++reqIdRef.current
    const myKey = `${language}:${activeQuery}`
    const timer = setTimeout(() => {
      void searchWeatherCities(activeQuery, language)
        .then((candidates) => {
          writeCachedCitySearch(myKey, candidates)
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
  }, [activeQuery, cached, language])

  if (!cacheKey) return { results: [], searching: false, hasSearched: false }
  if (cached !== undefined) return { results: cached, searching: false, hasSearched: true }
  const isCurrent = completed?.key === cacheKey
  return {
    results: isCurrent ? completed.results : [],
    searching: !isCurrent,
    hasSearched: isCurrent
  }
}

type SystemLocationUiState =
  | { status: 'idle'; error: null }
  | { status: 'locating'; error: null }
  | { status: 'error'; error: string }

const IDLE_SYSTEM_LOCATION_STATE: SystemLocationUiState = { status: 'idle', error: null }

export function useSystemLocationRequest(
  open: boolean,
  onSuccess: () => void
): {
  locating: boolean
  error: string | null
  trigger: () => void
  reset: () => void
} {
  const [state, setState] = useState<SystemLocationUiState>(IDLE_SYSTEM_LOCATION_STATE)
  const [prevOpen, setPrevOpen] = useState(open)
  if (prevOpen !== open) {
    setPrevOpen(open)
    if (!open && state !== IDLE_SYSTEM_LOCATION_STATE) {
      setState(IDLE_SYSTEM_LOCATION_STATE)
    }
  }
  const reqIdRef = useRef(0)
  const locatingRef = useRef(false)
  const onSuccessRef = useRef(onSuccess)
  useEffect(() => {
    onSuccessRef.current = onSuccess
  }, [onSuccess])

  const reset = useCallback((): void => {
    reqIdRef.current += 1
    locatingRef.current = false
    setState(IDLE_SYSTEM_LOCATION_STATE)
  }, [])

  // Cancel any in-flight request when closed/unmounted so stale results never leak across opens.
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

  const trigger = useCallback((): void => {
    if (locatingRef.current) return
    const reqId = ++reqIdRef.current
    locatingRef.current = true
    setState({ status: 'locating', error: null })
    void requestSystemWeatherLocation()
      .then((result) => {
        if (reqIdRef.current !== reqId) return
        locatingRef.current = false
        if (result.ok) {
          setState(IDLE_SYSTEM_LOCATION_STATE)
          onSuccessRef.current()
        } else {
          setState({ status: 'error', error: formatSystemLocationError(result) })
        }
      })
      .catch(() => {
        if (reqIdRef.current !== reqId) return
        locatingRef.current = false
        setState({ status: 'error', error: homeCopy.locationErrorUnknown })
      })
  }, [])

  // When closed, expose idle state even if closed externally without calling `reset()`.
  if (!open) {
    return { locating: false, error: null, trigger, reset }
  }
  return {
    locating: state.status === 'locating',
    error: state.error,
    trigger,
    reset
  }
}
