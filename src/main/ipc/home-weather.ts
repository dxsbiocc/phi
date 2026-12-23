import type { HomeWeatherCondition, HomeWeatherSnapshot } from '../../shared/homeWeatherTypes'

export type WeatherFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

const SUCCESS_CACHE_TTL_MS = 30 * 60_000
const OFFLINE_CACHE_TTL_MS = 5 * 60_000
const GEO_CACHE_TTL_MS = 2 * 60 * 60_000
const GEO_TIMEOUT_MS = 3_800
const WEATHER_TIMEOUT_MS = 4_500
const MAX_JSON_BYTES = 32_768

interface ResolvedGeoLocation {
  latitude: number
  longitude: number
  city?: string
  countryCode?: string
}

const WMO_EXACT_CONDITION = new Map<number, HomeWeatherCondition>([
  [0, 'clear'],
  [1, 'clear'],
  [2, 'partly_cloudy'],
  [3, 'cloudy'],
  [45, 'fog'],
  [48, 'fog'],
  [80, 'rain'],
  [81, 'rain'],
  [82, 'rain'],
  [85, 'snow'],
  [86, 'snow']
])

export function mapWmoWeatherCode(code: number): HomeWeatherCondition {
  const exact = WMO_EXACT_CONDITION.get(code)
  if (exact) return exact
  if (code >= 51 && code <= 57) return 'drizzle'
  if (code >= 61 && code <= 67) return 'rain'
  if (code >= 71 && code <= 77) return 'snow'
  if (code >= 95 && code <= 99) return 'thunderstorm'
  return 'partly_cloudy'
}

function parseCountryCode(record: Record<string, unknown>): string | undefined {
  const candidate =
    typeof record.country_code === 'string'
      ? record.country_code
      : typeof record.countryCode === 'string'
        ? record.countryCode
        : ''
  const normalized = candidate.trim().toUpperCase()
  return /^[A-Z]{2}$/.test(normalized) ? normalized : undefined
}

function parseGeoCoordinates(record: Record<string, unknown>): ResolvedGeoLocation | null {
  const rawLat = typeof record.latitude === 'string' ? Number(record.latitude) : record.latitude
  const rawLon = typeof record.longitude === 'string' ? Number(record.longitude) : record.longitude
  const valid =
    typeof rawLat === 'number' &&
    typeof rawLon === 'number' &&
    Number.isFinite(rawLat) &&
    Number.isFinite(rawLon) &&
    Math.abs(rawLat) <= 90 &&
    Math.abs(rawLon) <= 180
  if (!valid) return null
  const rawCity = typeof record.city === 'string' ? record.city.trim() : ''
  const countryCode = parseCountryCode(record)
  return {
    latitude: rawLat,
    longitude: rawLon,
    ...(rawCity ? { city: rawCity } : {}),
    ...(countryCode ? { countryCode } : {})
  }
}

function cancelResponseBody(response: Response): void {
  const body = response.body
  if (body && typeof body.cancel === 'function') void body.cancel()
}

function isOversizedResponse(response: Response): boolean {
  const declaredLength = Number(response.headers.get('content-length') ?? '0')
  return Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BYTES
}

async function fetchBoundedJson(
  fetchImpl: WeatherFetchLike,
  url: string,
  timeoutMs: number
): Promise<Record<string, unknown> | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof timer === 'object' && 'unref' in timer) timer.unref()

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    })
    if (!response.ok || isOversizedResponse(response)) {
      cancelResponseBody(response)
      return null
    }
    const text = await response.text()
    if (!text || text.length > MAX_JSON_BYTES) return null
    const parsed: unknown = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function resolveCoarseLocation(
  fetchImpl: WeatherFetchLike
): Promise<ResolvedGeoLocation | null> {
  const geoJs = await fetchBoundedJson(
    fetchImpl,
    'https://get.geojs.io/v1/ip/geo.json',
    GEO_TIMEOUT_MS
  )
  const primary = geoJs ? parseGeoCoordinates(geoJs) : null
  if (primary) return primary

  const ipWho = await fetchBoundedJson(fetchImpl, 'https://ipwho.is/', GEO_TIMEOUT_MS)
  if (!ipWho || ipWho.success === false) return null
  return parseGeoCoordinates(ipWho)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function firstStringElement(value: unknown): string | undefined {
  return Array.isArray(value) && typeof value[0] === 'string' ? value[0] : undefined
}

function finiteNumberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseIsDayField(value: unknown): boolean | undefined {
  if (typeof value === 'number') return value === 1
  return typeof value === 'boolean' ? value : undefined
}

function parseOpenMeteoSnapshot(
  payload: Record<string, unknown> | null,
  geo: ResolvedGeoLocation,
  fetchedAt: string
): HomeWeatherSnapshot | null {
  const current = asRecord(payload?.current)
  const temp = finiteNumberOrUndefined(current?.temperature_2m)
  if (temp === undefined) return null

  const weatherCode = finiteNumberOrUndefined(current?.weather_code) ?? 0
  const rawWind = finiteNumberOrUndefined(current?.wind_speed_10m)
  const daily = asRecord(payload?.daily)

  return {
    status: 'ok',
    fetchedAt,
    city: geo.city,
    countryCode: geo.countryCode,
    latitude: geo.latitude,
    longitude: geo.longitude,
    temperatureC: Math.round(temp * 10) / 10,
    windSpeedKmh: rawWind !== undefined ? Math.round(rawWind) : undefined,
    weatherCode,
    condition: mapWmoWeatherCode(weatherCode),
    isDay: parseIsDayField(current?.is_day),
    sunriseLocal: firstStringElement(daily?.sunrise),
    sunsetLocal: firstStringElement(daily?.sunset)
  }
}

function buildOpenMeteoUrl(geo: ResolvedGeoLocation): string {
  const lat = geo.latitude.toFixed(3)
  const lon = geo.longitude.toFixed(3)
  return (
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    '&current=temperature_2m,weather_code,is_day,wind_speed_10m' +
    '&daily=sunrise,sunset&timezone=auto&forecast_days=1'
  )
}

export interface HomeWeatherService {
  getSnapshot: () => Promise<HomeWeatherSnapshot>
  clearCache: () => void
}

export function createHomeWeatherService(options: {
  fetchImpl: WeatherFetchLike
  now?: () => number
}): HomeWeatherService {
  const getNow = options.now ?? Date.now
  let cached: { expiresAt: number; snapshot: HomeWeatherSnapshot } | null = null
  let cachedGeo: { expiresAt: number; location: ResolvedGeoLocation } | null = null
  let inFlight: Promise<HomeWeatherSnapshot> | null = null
  let cacheGeneration = 0

  const loadFresh = async (generation: number): Promise<HomeWeatherSnapshot> => {
    const nowMs = getNow()
    const fetchedAt = new Date(nowMs).toISOString()
    let geo = cachedGeo && cachedGeo.expiresAt > nowMs ? cachedGeo.location : null
    if (!geo) {
      geo = await resolveCoarseLocation(options.fetchImpl)
      if (geo && generation === cacheGeneration) {
        cachedGeo = { expiresAt: getNow() + GEO_CACHE_TTL_MS, location: geo }
      }
    }
    if (!geo) {
      const offline: HomeWeatherSnapshot = { status: 'offline', fetchedAt }
      if (generation === cacheGeneration) {
        cached = { expiresAt: getNow() + OFFLINE_CACHE_TTL_MS, snapshot: offline }
      }
      return offline
    }

    const payload = await fetchBoundedJson(
      options.fetchImpl,
      buildOpenMeteoUrl(geo),
      WEATHER_TIMEOUT_MS
    )
    const parsed = parseOpenMeteoSnapshot(payload, geo, fetchedAt)
    if (!parsed) {
      const offline: HomeWeatherSnapshot = {
        status: 'offline',
        fetchedAt,
        city: geo.city,
        countryCode: geo.countryCode,
        latitude: geo.latitude,
        longitude: geo.longitude
      }
      if (generation === cacheGeneration) {
        cached = { expiresAt: getNow() + OFFLINE_CACHE_TTL_MS, snapshot: offline }
      }
      return offline
    }

    if (generation === cacheGeneration) {
      cached = { expiresAt: getNow() + SUCCESS_CACHE_TTL_MS, snapshot: parsed }
    }
    return parsed
  }

  return {
    getSnapshot(): Promise<HomeWeatherSnapshot> {
      const nowMs = getNow()
      if (cached && cached.expiresAt > nowMs) return Promise.resolve(cached.snapshot)
      if (inFlight) return inFlight
      const generation = cacheGeneration
      const request = loadFresh(generation).finally(() => {
        if (inFlight === request) inFlight = null
      })
      inFlight = request
      return request
    },
    clearCache(): void {
      cacheGeneration += 1
      cached = null
      cachedGeo = null
      inFlight = null
    }
  }
}
