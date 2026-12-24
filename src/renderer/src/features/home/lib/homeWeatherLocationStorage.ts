import type { HomeWeatherLocationPreference } from '../../../../../shared/homeWeatherTypes'

const LOCATION_PREF_STORAGE_KEY = 'phi:home-weather-location:v1'
const MISMATCH_DISMISSED_STORAGE_KEY = 'phi:home-weather-mismatch-dismissed:v1'

function isFiniteCoordinate(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function parseSavedLocation(raw: unknown): HomeWeatherLocationPreference {
  if (!raw || typeof raw !== 'object') return { mode: 'auto' }
  const obj = raw as Record<string, unknown>
  const { mode, latitude, longitude } = obj
  if (
    (mode !== 'manual' && mode !== 'system') ||
    !isFiniteCoordinate(latitude, -90, 90) ||
    !isFiniteCoordinate(longitude, -180, 180)
  ) {
    return { mode: 'auto' }
  }
  const city = optionalText(obj.city)
  const admin1 = optionalText(obj.admin1)
  const countryCode = optionalText(obj.countryCode)?.toUpperCase()
  if (mode === 'manual') {
    if (!city) return { mode: 'auto' }
    return {
      mode: 'manual',
      city,
      latitude,
      longitude,
      ...(admin1 ? { admin1 } : {}),
      ...(countryCode ? { countryCode } : {})
    }
  }
  return {
    mode: 'system',
    latitude,
    longitude,
    updatedAt: optionalText(obj.updatedAt) ?? new Date().toISOString(),
    ...(city ? { city } : {}),
    ...(countryCode ? { countryCode } : {})
  }
}

export function readStoredWeatherLocationPreference(): HomeWeatherLocationPreference {
  if (typeof window === 'undefined' || !window.localStorage) return { mode: 'auto' }
  try {
    const raw = window.localStorage.getItem(LOCATION_PREF_STORAGE_KEY)
    if (!raw) return { mode: 'auto' }
    return parseSavedLocation(JSON.parse(raw))
  } catch {
    return { mode: 'auto' }
  }
}

export function writeStoredWeatherLocationPreference(pref: HomeWeatherLocationPreference): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    if (pref.mode === 'auto') {
      window.localStorage.removeItem(LOCATION_PREF_STORAGE_KEY)
    } else {
      window.localStorage.setItem(LOCATION_PREF_STORAGE_KEY, JSON.stringify(pref))
    }
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

export function readDismissedMismatchKey(): string | null {
  if (typeof window === 'undefined' || !window.localStorage) return null
  try {
    return window.localStorage.getItem(MISMATCH_DISMISSED_STORAGE_KEY)
  } catch {
    return null
  }
}

export function writeDismissedMismatchKey(key: string | null): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    if (!key) {
      window.localStorage.removeItem(MISMATCH_DISMISSED_STORAGE_KEY)
    } else {
      window.localStorage.setItem(MISMATCH_DISMISSED_STORAGE_KEY, key)
    }
  } catch {
    // Ignore storage failures.
  }
}
