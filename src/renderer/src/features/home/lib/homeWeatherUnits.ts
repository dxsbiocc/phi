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

let cachedSystemLocale: string | undefined | null = null
let cachedSystemTimeZone: string | undefined | null = null

export function detectSystemLocale(): string | undefined {
  if (cachedSystemLocale !== null) return cachedSystemLocale
  if (typeof navigator !== 'undefined') {
    const primary = navigator.languages?.[0] || navigator.language
    if (primary) {
      cachedSystemLocale = primary
      return primary
    }
  }
  try {
    cachedSystemLocale = Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    cachedSystemLocale = undefined
  }
  return cachedSystemLocale
}

const FAHRENHEIT_TIMEZONE_PREFIXES = [
  'US/',
  'America/Indiana/',
  'America/Kentucky/',
  'America/North_Dakota/'
]

const FAHRENHEIT_TIMEZONES = new Set<string>([
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Phoenix',
  'America/Anchorage',
  'America/Juneau',
  'America/Sitka',
  'America/Metlakatla',
  'America/Yakutat',
  'America/Nome',
  'America/Adak',
  'America/Boise',
  'America/Detroit',
  'America/Menominee',
  'Pacific/Honolulu',
  'America/Puerto_Rico',
  'Pacific/Guam',
  'Pacific/Saipan',
  'America/St_Thomas',
  'Pacific/Pago_Pago',
  'America/Nassau',
  'America/Cayman',
  'Africa/Monrovia',
  'Pacific/Palau',
  'Pacific/Chuuk',
  'Pacific/Pohnpei',
  'Pacific/Kosrae',
  'Pacific/Majuro',
  'Pacific/Kwajalein'
])

export function isFahrenheitTimeZone(timeZone: string | undefined): boolean {
  if (!timeZone || !timeZone.trim()) return false
  const tz = timeZone.trim()
  if (FAHRENHEIT_TIMEZONES.has(tz)) return true
  return FAHRENHEIT_TIMEZONE_PREFIXES.some((prefix) => tz.startsWith(prefix))
}

export function detectSystemTimeZone(): string | undefined {
  if (cachedSystemTimeZone !== null) return cachedSystemTimeZone
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    cachedSystemTimeZone = typeof tz === 'string' && tz.trim() ? tz.trim() : undefined
  } catch {
    cachedSystemTimeZone = undefined
  }
  return cachedSystemTimeZone
}

function normalizeCountryCode(code: string | undefined): string | undefined {
  const normalized = code?.trim().toUpperCase()
  return normalized && /^[A-Z]{2}$/.test(normalized) ? normalized : undefined
}

export function resolveTemperatureUnit(options?: {
  countryCode?: string
  locale?: string
  timeZone?: string
}): TemperatureUnit {
  const tz = options?.timeZone !== undefined ? options.timeZone : detectSystemTimeZone()
  // Local OS timezone is immune to VPN/proxy exit IP nodes: if the user's machine
  // is in a Celsius timezone (e.g. Asia/Shanghai, Europe/London), never flip to °F.
  if (tz && !isFahrenheitTimeZone(tz)) return 'C'

  const validGeo = normalizeCountryCode(options?.countryCode)
  if (validGeo) return FAHRENHEIT_REGIONS.has(validGeo) ? 'F' : 'C'

  const localeRegion = extractRegionFromLocale(options?.locale ?? detectSystemLocale())
  if (localeRegion) return FAHRENHEIT_REGIONS.has(localeRegion) ? 'F' : 'C'

  return tz && isFahrenheitTimeZone(tz) ? 'F' : 'C'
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
