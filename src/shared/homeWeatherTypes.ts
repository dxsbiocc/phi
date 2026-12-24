export type HomeWeatherCondition =
  'clear' | 'partly_cloudy' | 'cloudy' | 'fog' | 'drizzle' | 'rain' | 'snow' | 'thunderstorm'

export type HomeWeatherLocationSource = 'manual' | 'system' | 'ip'

export type HomeWeatherLocationPreference =
  | { mode: 'auto' }
  | {
      mode: 'manual'
      city: string
      admin1?: string
      countryCode?: string
      latitude: number
      longitude: number
    }
  | {
      mode: 'system'
      city?: string
      countryCode?: string
      latitude: number
      longitude: number
      updatedAt: string
    }

export interface HomeWeatherQueryOptions {
  /** Local system UTC offset in minutes east of UTC (i.e. `-new Date().getTimezoneOffset()`). */
  localUtcOffsetMinutes?: number
  locationPreference?: HomeWeatherLocationPreference
  forceRefresh?: boolean
}

export interface HomeWeatherCityCandidate {
  id: string
  name: string
  admin1?: string
  country?: string
  countryCode?: string
  latitude: number
  longitude: number
  timezone?: string
}

export type HomeWeatherSystemLocationResult =
  | {
      ok: true
      latitude: number
      longitude: number
      city?: string
      countryCode?: string
    }
  | {
      ok: false
      reason: 'unsupported' | 'denied' | 'timeout' | 'unavailable'
      message?: string
    }

export interface HomeWeatherSnapshot {
  status: 'ok' | 'offline' | 'location_mismatch'
  fetchedAt: string
  locationSource?: HomeWeatherLocationSource
  city?: string
  /** ISO 3166-1 alpha-2 region code (e.g. 'US', 'CN', 'GB') for regional unit selection. */
  countryCode?: string
  /** Egress IP city reported when `status === 'location_mismatch'`. */
  detectedCity?: string
  /** Egress IP country code reported when `status === 'location_mismatch'`. */
  detectedCountryCode?: string
  latitude?: number
  longitude?: number
  temperatureC?: number
  windSpeedKmh?: number
  weatherCode?: number
  condition?: HomeWeatherCondition
  isDay?: boolean
  /** Local ISO date-time string (`YYYY-MM-DDTHH:mm`) returned by Open-Meteo for today's sunrise. */
  sunriseLocal?: string
  /** Local ISO date-time string (`YYYY-MM-DDTHH:mm`) returned by Open-Meteo for today's sunset. */
  sunsetLocal?: string
  /** UTC offset in seconds of the weather location's timezone returned by Open-Meteo. */
  utcOffsetSeconds?: number
  /** IANA timezone identifier of the weather location returned by Open-Meteo. */
  timezone?: string
}
