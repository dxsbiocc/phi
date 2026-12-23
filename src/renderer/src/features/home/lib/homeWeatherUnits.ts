import type { HomeWeatherSnapshot } from '../../../../../shared/homeWeatherTypes'
import { formatWeatherConditionLabel, type HomeCelestialState } from './homeCelestial'
import { homeCopy } from './homeCopy'

export type TemperatureUnit = 'C' | 'F'

/**
 * Regions whose civil weather forecasts use Fahrenheit (°F):
 * US + US territories (PR, GU, VI, AS, MP), Bahamas, Cayman Islands,
 * Liberia, Palau, Federated States of Micronesia, and Marshall Islands.
 */
const FAHRENHEIT_REGIONS = new Set<string>([
  'US',
  'PR',
  'GU',
  'VI',
  'AS',
  'MP',
  'BS',
  'KY',
  'LR',
  'PW',
  'FM',
  'MH'
])

export function extractRegionFromLocale(locale: string | undefined): string | undefined {
  if (!locale || !locale.trim()) return undefined
  const trimmed = locale.trim()
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Locale === 'function') {
      const parsed = new Intl.Locale(trimmed)
      if (parsed.region && /^[A-Za-z]{2}$/.test(parsed.region)) {
        return parsed.region.toUpperCase()
      }
    }
  } catch {
    // Fall through to regex subtag extraction.
  }
  const match = /[-_]([A-Za-z]{2})(?:$|[-_])/.exec(trimmed)
  return match ? match[1].toUpperCase() : undefined
}

export function detectSystemLocale(): string | undefined {
  if (typeof navigator !== 'undefined') {
    const primary = navigator.languages?.[0] || navigator.language
    if (primary) return primary
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    return undefined
  }
}

export function resolveTemperatureUnit(options?: {
  countryCode?: string
  locale?: string
}): TemperatureUnit {
  const geoCountry = options?.countryCode?.trim().toUpperCase()
  if (geoCountry && /^[A-Z]{2}$/.test(geoCountry)) {
    return FAHRENHEIT_REGIONS.has(geoCountry) ? 'F' : 'C'
  }
  const localeRegion = extractRegionFromLocale(options?.locale ?? detectSystemLocale())
  if (localeRegion) {
    return FAHRENHEIT_REGIONS.has(localeRegion) ? 'F' : 'C'
  }
  return 'C'
}

export function celsiusToFahrenheit(tempC: number): number {
  return (tempC * 9) / 5 + 32
}

export function formatRegionalTemperature(tempC: number, unit: TemperatureUnit): string {
  const value = unit === 'F' ? celsiusToFahrenheit(tempC) : tempC
  const rounded = Math.round(value) || 0
  return `${rounded}°${unit}`
}

export function formatRegionalWindSpeed(windSpeedKmh: number, unit: TemperatureUnit): string {
  if (unit === 'F') {
    const mph = Math.round(windSpeedKmh * 0.621371)
    return homeCopy.windMph(mph)
  }
  return homeCopy.windKmh(Math.round(windSpeedKmh))
}

function formatCoordinatePair(lat: number, lon: number): string {
  const ns = lat >= 0 ? 'N' : 'S'
  const ew = lon >= 0 ? 'E' : 'W'
  return `${Math.abs(lat).toFixed(2)}°${ns}, ${Math.abs(lon).toFixed(2)}°${ew}`
}

export function buildWeatherForecastPrompt(
  celestial: HomeCelestialState,
  weather: HomeWeatherSnapshot | null,
  unit: TemperatureUnit
): string {
  const isOnline =
    weather?.status === 'ok' &&
    typeof weather.temperatureC === 'number' &&
    Number.isFinite(weather.temperatureC)

  const tempSummary = isOnline ? formatRegionalTemperature(weather.temperatureC!, unit) : null
  const conditionSummary = weather?.condition
    ? formatWeatherConditionLabel(weather.condition)
    : null
  const currentContext = [
    tempSummary,
    conditionSummary,
    `${homeCopy.sunriseAt(celestial.sunriseTimeText)} / ${homeCopy.sunsetAt(celestial.sunsetTimeText)}`
  ]
    .filter(Boolean)
    .join(', ')

  if (weather?.city) {
    return homeCopy.weatherForecastPromptWithCity(weather.city, currentContext, unit)
  }
  if (
    typeof weather?.latitude === 'number' &&
    typeof weather?.longitude === 'number' &&
    Number.isFinite(weather.latitude) &&
    Number.isFinite(weather.longitude)
  ) {
    const coords = formatCoordinatePair(weather.latitude, weather.longitude)
    return homeCopy.weatherForecastPromptWithCoords(coords, currentContext, unit)
  }
  return homeCopy.weatherForecastPromptGeneric(unit)
}
