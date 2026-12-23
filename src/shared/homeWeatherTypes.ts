export type HomeWeatherCondition =
  'clear' | 'partly_cloudy' | 'cloudy' | 'fog' | 'drizzle' | 'rain' | 'snow' | 'thunderstorm'

export interface HomeWeatherSnapshot {
  status: 'ok' | 'offline'
  fetchedAt: string
  city?: string
  /** ISO 3166-1 alpha-2 region code (e.g. 'US', 'CN', 'GB') for regional unit selection. */
  countryCode?: string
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
}
