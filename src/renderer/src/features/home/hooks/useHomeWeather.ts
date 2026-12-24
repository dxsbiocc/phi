import { useMemo, useSyncExternalStore } from 'react'
import type {
  HomeWeatherCityCandidate,
  HomeWeatherCondition,
  HomeWeatherLocationPreference,
  HomeWeatherQueryOptions,
  HomeWeatherSnapshot,
  HomeWeatherSystemLocationResult
} from '../../../../../shared/homeWeatherTypes'
import {
  computeHomeCelestialState,
  type HomeCelestialState,
  type SkyPhase
} from '../lib/homeCelestial'
import {
  readDismissedMismatchKey,
  readStoredWeatherLocationPreference,
  writeDismissedMismatchKey,
  writeStoredWeatherLocationPreference
} from '../lib/homeWeatherLocationStorage'

const RENDERER_WEATHER_CACHE_TTL_MS = 15 * 60_000
const OFFLINE_RENDERER_CACHE_TTL_MS = 3 * 60_000
const WEATHER_FOREGROUND_REFRESH_MS = 30 * 60_000
const GREETING_ROTATION_WINDOW_MS = 2 * 60 * 60_000

interface HomeWeatherWindowApi {
  getHomeWeather?: (options?: HomeWeatherQueryOptions) => Promise<HomeWeatherSnapshot>
  searchHomeWeatherCities?: (
    query: string,
    language?: string
  ) => Promise<HomeWeatherCityCandidate[]>
  detectSystemLocation?: () => Promise<HomeWeatherSystemLocationResult>
}

let cachedWeatherEntry: { expiresAt: number; snapshot: HomeWeatherSnapshot } | null = null
let inFlightRendererWeather: Promise<HomeWeatherSnapshot | null> | null = null
let fetchGeneration = 0

const clockListeners = new Set<() => void>()
let currentMinuteEpochMs = Math.floor(Date.now() / 60_000) * 60_000
let clockTimerId: ReturnType<typeof setTimeout> | null = null

const weatherListeners = new Set<() => void>()
let currentWeatherSnapshot: HomeWeatherSnapshot | null = null
let weatherRefreshTimerId: ReturnType<typeof setTimeout> | null = null
let visibilityListenerAttached = false

const locationPrefListeners = new Set<() => void>()
let currentLocationPreference: HomeWeatherLocationPreference | null = null

const dismissedMismatchListeners = new Set<() => void>()
let currentDismissedMismatchKey: string | null | undefined = undefined

/** Single-entry shared cache so all Home leaf consumers reuse 1 celestial computation per minute. */
let cachedCelestialKey = ''
let cachedCelestialValue: HomeCelestialState | null = null

function getWindowWeatherApi(): HomeWeatherWindowApi | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { api?: HomeWeatherWindowApi }).api
}

function getActiveLocationPreference(): HomeWeatherLocationPreference {
  if (!currentLocationPreference) {
    currentLocationPreference = readStoredWeatherLocationPreference()
  }
  return currentLocationPreference
}

function emitLocationPreferenceChange(next: HomeWeatherLocationPreference): void {
  currentLocationPreference = next
  for (const listener of locationPrefListeners) listener()
}

function getDismissedMismatchSnapshot(): string | null {
  if (currentDismissedMismatchKey === undefined) {
    currentDismissedMismatchKey = readDismissedMismatchKey()
  }
  return currentDismissedMismatchKey
}

function emitDismissedMismatchChange(next: string | null): void {
  if (currentDismissedMismatchKey === next) return
  currentDismissedMismatchKey = next
  for (const listener of dismissedMismatchListeners) listener()
}

export function dismissHomeWeatherMismatchKey(key: string | null): void {
  writeDismissedMismatchKey(key)
  emitDismissedMismatchChange(key)
}

export function clearHomeWeatherRendererCacheForTests(): void {
  clearSharedClockTimer()
  clearSharedWeatherTimer()
  cachedWeatherEntry = null
  inFlightRendererWeather = null
  fetchGeneration += 1
  currentWeatherSnapshot = null
  currentLocationPreference = null
  currentDismissedMismatchKey = undefined
  cachedCelestialKey = ''
  cachedCelestialValue = null
  currentMinuteEpochMs = Math.floor(Date.now() / 60_000) * 60_000
}

function readCachedWeather(nowMs = Date.now()): HomeWeatherSnapshot | null {
  if (cachedWeatherEntry && cachedWeatherEntry.expiresAt > nowMs) {
    return cachedWeatherEntry.snapshot
  }
  return null
}

function emitClockChange(): void {
  const nextMinuteMs = Math.floor(Date.now() / 60_000) * 60_000
  if (nextMinuteMs === currentMinuteEpochMs) return
  currentMinuteEpochMs = nextMinuteMs
  for (const listener of clockListeners) listener()
}

function emitWeatherChange(snapshot: HomeWeatherSnapshot | null): void {
  if (currentWeatherSnapshot === snapshot) return
  currentWeatherSnapshot = snapshot
  for (const listener of weatherListeners) listener()
}

function buildWeatherQueryOptions(forceRefresh = false): HomeWeatherQueryOptions {
  return {
    localUtcOffsetMinutes: -new Date().getTimezoneOffset(),
    locationPreference: getActiveLocationPreference(),
    ...(forceRefresh ? { forceRefresh: true } : {})
  }
}

function fetchHomeWeatherOnce(forceRefresh = false): Promise<HomeWeatherSnapshot | null> {
  const api = getWindowWeatherApi()
  if (typeof api?.getHomeWeather !== 'function') return Promise.resolve(null)
  if (!forceRefresh && inFlightRendererWeather) return inFlightRendererWeather

  const myGeneration = ++fetchGeneration
  const promise = api
    .getHomeWeather(buildWeatherQueryOptions(forceRefresh))
    .then((snapshot) => {
      if (myGeneration !== fetchGeneration) return null
      if (
        snapshot &&
        (snapshot.status === 'ok' ||
          snapshot.status === 'offline' ||
          snapshot.status === 'location_mismatch')
      ) {
        const ttl =
          snapshot.status === 'ok' ? RENDERER_WEATHER_CACHE_TTL_MS : OFFLINE_RENDERER_CACHE_TTL_MS
        cachedWeatherEntry = { expiresAt: Date.now() + ttl, snapshot }
        emitWeatherChange(snapshot)
        return snapshot
      }
      return null
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightRendererWeather === promise) {
        inFlightRendererWeather = null
      }
    })

  inFlightRendererWeather = promise
  return promise
}

export function setHomeWeatherLocationPreference(
  preference: HomeWeatherLocationPreference
): Promise<HomeWeatherSnapshot | null> {
  writeStoredWeatherLocationPreference(preference)
  dismissHomeWeatherMismatchKey(null)
  emitLocationPreferenceChange(preference)
  cachedWeatherEntry = null
  return fetchHomeWeatherOnce(true)
}

export async function requestSystemWeatherLocation(): Promise<HomeWeatherSystemLocationResult> {
  const api = getWindowWeatherApi()
  if (typeof api?.detectSystemLocation !== 'function') {
    return { ok: false, reason: 'unsupported' }
  }
  const result = await api.detectSystemLocation()
  if (result.ok) {
    await setHomeWeatherLocationPreference({
      mode: 'system',
      latitude: result.latitude,
      longitude: result.longitude,
      updatedAt: new Date().toISOString(),
      ...(result.city ? { city: result.city } : {}),
      ...(result.countryCode ? { countryCode: result.countryCode } : {})
    })
  }
  return result
}

export async function searchWeatherCities(
  query: string,
  language?: string
): Promise<HomeWeatherCityCandidate[]> {
  const api = getWindowWeatherApi()
  if (typeof api?.searchHomeWeatherCities !== 'function') return []
  return api.searchHomeWeatherCities(query, language)
}

function clearSharedClockTimer(): void {
  if (clockTimerId !== null) {
    clearTimeout(clockTimerId)
    clockTimerId = null
  }
}

function clearSharedWeatherTimer(): void {
  if (weatherRefreshTimerId !== null) {
    clearTimeout(weatherRefreshTimerId)
    weatherRefreshTimerId = null
  }
}

function scheduleSharedMinuteTick(): void {
  clearSharedClockTimer()
  if (
    clockListeners.size === 0 ||
    typeof document === 'undefined' ||
    document.visibilityState === 'hidden'
  ) {
    return
  }
  const msUntilNextMinute = 60_000 - (Date.now() % 60_000) + 40
  clockTimerId = setTimeout(() => {
    clockTimerId = null
    emitClockChange()
    scheduleSharedMinuteTick()
  }, msUntilNextMinute)
}

function scheduleSharedWeatherRefresh(): void {
  clearSharedWeatherTimer()
  if (
    weatherListeners.size === 0 ||
    typeof document === 'undefined' ||
    document.visibilityState === 'hidden'
  ) {
    return
  }
  weatherRefreshTimerId = setTimeout(() => {
    weatherRefreshTimerId = null
    void fetchHomeWeatherOnce()
    scheduleSharedWeatherRefresh()
  }, WEATHER_FOREGROUND_REFRESH_MS)
}

function handleSharedVisibilityChange(): void {
  if (typeof document === 'undefined') return
  if (document.visibilityState === 'hidden') {
    clearSharedClockTimer()
    clearSharedWeatherTimer()
    return
  }
  if (clockListeners.size > 0) {
    emitClockChange()
    scheduleSharedMinuteTick()
  }
  if (weatherListeners.size > 0) {
    if (!readCachedWeather()) void fetchHomeWeatherOnce()
    scheduleSharedWeatherRefresh()
  }
}

function syncVisibilitySubscription(): void {
  if (typeof document === 'undefined') return
  const hasAnySubscribers = clockListeners.size > 0 || weatherListeners.size > 0
  if (hasAnySubscribers && !visibilityListenerAttached) {
    document.addEventListener('visibilitychange', handleSharedVisibilityChange)
    visibilityListenerAttached = true
  } else if (!hasAnySubscribers && visibilityListenerAttached) {
    document.removeEventListener('visibilitychange', handleSharedVisibilityChange)
    visibilityListenerAttached = false
  }
}

function subscribeClock(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => undefined
  }
  const wasEmpty = clockListeners.size === 0
  clockListeners.add(listener)
  syncVisibilitySubscription()
  if (wasEmpty) {
    const nowMinuteMs = Math.floor(Date.now() / 60_000) * 60_000
    if (nowMinuteMs !== currentMinuteEpochMs) {
      currentMinuteEpochMs = nowMinuteMs
      queueMicrotask(() => {
        if (clockListeners.has(listener)) listener()
      })
    }
  }
  if (clockTimerId === null) scheduleSharedMinuteTick()
  return () => {
    clockListeners.delete(listener)
    if (clockListeners.size === 0) clearSharedClockTimer()
    syncVisibilitySubscription()
  }
}

function getClockSnapshot(): number {
  return currentMinuteEpochMs
}

function subscribeWeather(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => undefined
  }
  weatherListeners.add(listener)
  syncVisibilitySubscription()
  const cached = readCachedWeather()
  if (cached) {
    currentWeatherSnapshot = cached
  } else if (document.visibilityState !== 'hidden') {
    void fetchHomeWeatherOnce()
  }
  if (weatherRefreshTimerId === null) scheduleSharedWeatherRefresh()
  return () => {
    weatherListeners.delete(listener)
    if (weatherListeners.size === 0) clearSharedWeatherTimer()
    syncVisibilitySubscription()
  }
}

function subscribeLocationPreference(listener: () => void): () => void {
  locationPrefListeners.add(listener)
  return () => {
    locationPrefListeners.delete(listener)
  }
}

function subscribeDismissedMismatch(listener: () => void): () => void {
  dismissedMismatchListeners.add(listener)
  return () => {
    dismissedMismatchListeners.delete(listener)
  }
}

function getWeatherSnapshot(): HomeWeatherSnapshot | null {
  return readCachedWeather() ?? currentWeatherSnapshot
}

function getWeatherServerSnapshot(): HomeWeatherSnapshot | null {
  return null
}

function getWeatherConditionSnapshot(): HomeWeatherCondition | undefined {
  return getWeatherSnapshot()?.condition
}

function getWeatherConditionServerSnapshot(): HomeWeatherCondition | undefined {
  return undefined
}

function subscribeClockAndWeather(listener: () => void): () => void {
  const unsubClock = subscribeClock(listener)
  const unsubWeather = subscribeWeather(listener)
  return () => {
    unsubClock()
    unsubWeather()
  }
}

function buildCelestialCacheKey(minuteMs: number, weather: HomeWeatherSnapshot | null): string {
  if (!weather) return String(minuteMs)
  return [
    minuteMs,
    weather.latitude ?? '',
    weather.longitude ?? '',
    weather.sunriseLocal ?? '',
    weather.sunsetLocal ?? '',
    weather.utcOffsetSeconds ?? ''
  ].join('|')
}

function getSharedCelestialSnapshot(): HomeCelestialState {
  const minuteMs = getClockSnapshot()
  const weather = getWeatherSnapshot()
  const key = buildCelestialCacheKey(minuteMs, weather)
  if (cachedCelestialValue && cachedCelestialKey === key) {
    return cachedCelestialValue
  }
  const computed = computeHomeCelestialState(new Date(minuteMs), {
    latitude: weather?.latitude,
    longitude: weather?.longitude,
    sunriseLocal: weather?.sunriseLocal,
    sunsetLocal: weather?.sunsetLocal,
    utcOffsetSeconds: weather?.utcOffsetSeconds
  })
  cachedCelestialKey = key
  cachedCelestialValue = computed
  return computed
}

function getGreetingTimeSignalSnapshot(): string {
  const celestial = getSharedCelestialSnapshot()
  const slot = Math.floor(getClockSnapshot() / GREETING_ROTATION_WINDOW_MS)
  return `${celestial.skyPhase}|${slot}`
}

/**
 * Low-frequency minute-aligned celestial clock shared across leaf components via
 * `useSyncExternalStore` (0 RAF loops, 0 cascading effect setStates).
 */
export function useHomeCelestialClock(): Date {
  const minuteEpochMs = useSyncExternalStore(subscribeClock, getClockSnapshot, getClockSnapshot)
  return useMemo(() => new Date(minuteEpochMs), [minuteEpochMs])
}

/**
 * Shared cached weather hook with 15-min renderer cache, 30-min main-process TTL,
 * in-flight deduplication, and zero background wakeups when hidden/unmounted.
 */
export function useHomeWeather(): HomeWeatherSnapshot | null {
  return useSyncExternalStore(subscribeWeather, getWeatherSnapshot, getWeatherServerSnapshot)
}

export function useHomeWeatherLocationPreference(): HomeWeatherLocationPreference {
  return useSyncExternalStore(
    subscribeLocationPreference,
    getActiveLocationPreference,
    getActiveLocationPreference
  )
}

export function useHomeWeatherDismissedMismatchKey(): string | null {
  return useSyncExternalStore(subscribeDismissedMismatch, getDismissedMismatchSnapshot, () => null)
}

/**
 * Primitive selector returning only the weather condition string so sky/greeting/precip
 * leaves skip re-renders when temperature, wind, or fetchedAt refresh with the same condition.
 */
export function useHomeWeatherCondition(): HomeWeatherCondition | undefined {
  return useSyncExternalStore(
    subscribeWeather,
    getWeatherConditionSnapshot,
    getWeatherConditionServerSnapshot
  )
}

/**
 * Shared memoized celestial state computed at most once per minute across all
 * Home leaf components (sky backdrop + weather capsule).
 */
export function useHomeCelestialState(): HomeCelestialState {
  return useSyncExternalStore(
    subscribeClockAndWeather,
    getSharedCelestialSnapshot,
    getSharedCelestialSnapshot
  )
}

/**
 * Coarse-grained selector for the Home greeting header.
 * Returns a primitive token that only changes on sky-phase transition (~4x/day)
 * or 2-hour rotation slot (~12x/day) — 0 re-renders on ordinary minute ticks.
 */
export function useHomeGreetingTimeSignal(): { skyPhase: SkyPhase; rotationSlot: number } {
  const token = useSyncExternalStore(
    subscribeClockAndWeather,
    getGreetingTimeSignalSnapshot,
    getGreetingTimeSignalSnapshot
  )
  return useMemo(() => {
    const sep = token.indexOf('|')
    return {
      skyPhase: token.slice(0, sep) as SkyPhase,
      rotationSlot: Number(token.slice(sep + 1)) || 0
    }
  }, [token])
}
