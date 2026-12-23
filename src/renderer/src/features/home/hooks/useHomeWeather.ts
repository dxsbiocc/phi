import { useMemo, useSyncExternalStore } from 'react'
import type {
  HomeWeatherCondition,
  HomeWeatherSnapshot
} from '../../../../../shared/homeWeatherTypes'
import {
  computeHomeCelestialState,
  type HomeCelestialState,
  type SkyPhase
} from '../lib/homeCelestial'

const RENDERER_WEATHER_CACHE_TTL_MS = 15 * 60_000
const OFFLINE_RENDERER_CACHE_TTL_MS = 3 * 60_000
const WEATHER_FOREGROUND_REFRESH_MS = 30 * 60_000
const GREETING_ROTATION_WINDOW_MS = 2 * 60 * 60_000

let cachedWeatherEntry: { expiresAt: number; snapshot: HomeWeatherSnapshot } | null = null
let inFlightRendererWeather: Promise<HomeWeatherSnapshot | null> | null = null

const clockListeners = new Set<() => void>()
let currentMinuteEpochMs = Math.floor(Date.now() / 60_000) * 60_000
let clockTimerId: ReturnType<typeof setTimeout> | null = null

const weatherListeners = new Set<() => void>()
let currentWeatherSnapshot: HomeWeatherSnapshot | null = null
let weatherRefreshTimerId: ReturnType<typeof setTimeout> | null = null
let visibilityListenerAttached = false

/** Single-entry shared cache so all Home leaf consumers reuse 1 celestial computation per minute. */
let cachedCelestialKey = ''
let cachedCelestialValue: HomeCelestialState | null = null

export function clearHomeWeatherRendererCacheForTests(): void {
  cachedWeatherEntry = null
  inFlightRendererWeather = null
  currentWeatherSnapshot = null
  cachedCelestialKey = ''
  cachedCelestialValue = null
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

function fetchHomeWeatherOnce(): Promise<HomeWeatherSnapshot | null> {
  if (typeof window === 'undefined') return Promise.resolve(null)
  const api = (
    window as unknown as {
      api?: { getHomeWeather?: () => Promise<HomeWeatherSnapshot> }
    }
  ).api
  if (typeof api?.getHomeWeather !== 'function') return Promise.resolve(null)
  if (inFlightRendererWeather) return inFlightRendererWeather

  inFlightRendererWeather = api
    .getHomeWeather()
    .then((snapshot) => {
      if (snapshot && (snapshot.status === 'ok' || snapshot.status === 'offline')) {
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
      inFlightRendererWeather = null
    })

  return inFlightRendererWeather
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
  clockListeners.add(listener)
  currentMinuteEpochMs = Math.floor(Date.now() / 60_000) * 60_000
  syncVisibilitySubscription()
  if (clockTimerId === null) scheduleSharedMinuteTick()
  return () => {
    clockListeners.delete(listener)
    if (clockListeners.size === 0) clearSharedClockTimer()
    syncVisibilitySubscription()
  }
}

function getClockSnapshot(): number {
  if (clockListeners.size === 0) {
    currentMinuteEpochMs = Math.floor(Date.now() / 60_000) * 60_000
  }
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

function getSharedCelestialSnapshot(): HomeCelestialState {
  const minuteMs = getClockSnapshot()
  const weather = getWeatherSnapshot()
  const key = `${minuteMs}|${weather?.latitude ?? ''}|${weather?.longitude ?? ''}|${weather?.sunriseLocal ?? ''}|${weather?.sunsetLocal ?? ''}`
  if (cachedCelestialValue && cachedCelestialKey === key) {
    return cachedCelestialValue
  }
  const computed = computeHomeCelestialState(new Date(minuteMs), {
    latitude: weather?.latitude,
    longitude: weather?.longitude,
    sunriseLocal: weather?.sunriseLocal,
    sunsetLocal: weather?.sunsetLocal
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
