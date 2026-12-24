import type {
  HomeWeatherCondition,
  HomeWeatherLocationPreference,
  HomeWeatherLocationSource,
  HomeWeatherQueryOptions,
  HomeWeatherSnapshot
} from '../../shared/homeWeatherTypes'

export type WeatherFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

const SUCCESS_CACHE_TTL_MS = 30 * 60_000
const OFFLINE_CACHE_TTL_MS = 5 * 60_000
const GEO_CACHE_TTL_MS = 2 * 60 * 60_000
const GEO_TIMEOUT_MS = 3_800
const WEATHER_TIMEOUT_MS = 4_500
const MAX_JSON_BYTES = 32_768
const TIMEZONE_MISMATCH_THRESHOLD_MIN = 150

interface ResolvedGeoLocation {
  latitude: number
  longitude: number
  city?: string
  countryCode?: string
  source: HomeWeatherLocationSource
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
    source: 'ip',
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
  if (primary && primary.city) return primary

  const ipWho = await fetchBoundedJson(fetchImpl, 'https://ipwho.is/', GEO_TIMEOUT_MS)
  const fallback = ipWho && ipWho.success !== false ? parseGeoCoordinates(ipWho) : null
  return fallback ?? primary
}

function geoFromPreference(
  pref: HomeWeatherLocationPreference | undefined
): ResolvedGeoLocation | null {
  if (!pref || pref.mode === 'auto') return null
  if (!Number.isFinite(pref.latitude) || !Number.isFinite(pref.longitude)) return null
  return {
    latitude: pref.latitude,
    longitude: pref.longitude,
    source: pref.mode,
    ...(pref.city ? { city: pref.city } : {}),
    ...(pref.countryCode ? { countryCode: pref.countryCode } : {})
  }
}

function preferenceCacheKey(options?: HomeWeatherQueryOptions): string {
  const pref = options?.locationPreference
  const offsetKey =
    typeof options?.localUtcOffsetMinutes === 'number' &&
    Number.isFinite(options.localUtcOffsetMinutes)
      ? String(Math.round(options.localUtcOffsetMinutes))
      : ''
  if (!pref || pref.mode === 'auto') return `auto|${offsetKey}`
  return `${pref.mode}|${pref.latitude.toFixed(3)},${pref.longitude.toFixed(3)}|${pref.city ?? ''}`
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

function parseTimezoneFields(
  payload: Record<string, unknown>
): Pick<HomeWeatherSnapshot, 'utcOffsetSeconds' | 'timezone'> {
  const utcOffsetSeconds = finiteNumberOrUndefined(payload.utc_offset_seconds)
  const timezone = typeof payload.timezone === 'string' ? payload.timezone : undefined
  return {
    ...(utcOffsetSeconds !== undefined ? { utcOffsetSeconds } : {}),
    ...(timezone ? { timezone } : {})
  }
}

function parseOpenMeteoSnapshot(
  payload: Record<string, unknown> | null,
  geo: ResolvedGeoLocation,
  fetchedAt: string
): HomeWeatherSnapshot | null {
  if (!payload) return null
  const current = asRecord(payload.current)
  const temp = finiteNumberOrUndefined(current?.temperature_2m)
  if (temp === undefined) return null

  const weatherCode = finiteNumberOrUndefined(current?.weather_code) ?? 0
  const rawWind = finiteNumberOrUndefined(current?.wind_speed_10m)
  const daily = asRecord(payload.daily)

  return {
    status: 'ok',
    fetchedAt,
    locationSource: geo.source,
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
    sunsetLocal: firstStringElement(daily?.sunset),
    ...parseTimezoneFields(payload)
  }
}

function isIpTimezoneMismatch(
  snapshot: HomeWeatherSnapshot,
  localUtcOffsetMinutes: number | undefined
): boolean {
  if (snapshot.locationSource !== 'ip') return false
  if (typeof localUtcOffsetMinutes !== 'number' || !Number.isFinite(localUtcOffsetMinutes)) {
    return false
  }
  if (
    typeof snapshot.utcOffsetSeconds !== 'number' ||
    !Number.isFinite(snapshot.utcOffsetSeconds)
  ) {
    return false
  }
  return (
    Math.abs(snapshot.utcOffsetSeconds / 60 - localUtcOffsetMinutes) >
    TIMEZONE_MISMATCH_THRESHOLD_MIN
  )
}

function buildMismatchSnapshot(
  snapshot: HomeWeatherSnapshot,
  fetchedAt: string
): HomeWeatherSnapshot {
  return {
    status: 'location_mismatch',
    fetchedAt,
    locationSource: 'ip',
    ...(snapshot.city ? { detectedCity: snapshot.city } : {}),
    ...(snapshot.countryCode ? { detectedCountryCode: snapshot.countryCode } : {}),
    ...(snapshot.utcOffsetSeconds !== undefined
      ? { utcOffsetSeconds: snapshot.utcOffsetSeconds }
      : {}),
    ...(snapshot.timezone ? { timezone: snapshot.timezone } : {})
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

function buildOfflineSnapshot(fetchedAt: string, geo?: ResolvedGeoLocation): HomeWeatherSnapshot {
  if (!geo) return { status: 'offline', fetchedAt }
  return {
    status: 'offline',
    fetchedAt,
    locationSource: geo.source,
    city: geo.city,
    countryCode: geo.countryCode,
    latitude: geo.latitude,
    longitude: geo.longitude
  }
}

async function fetchWeatherForGeo(
  fetchImpl: WeatherFetchLike,
  geo: ResolvedGeoLocation,
  fetchedAt: string,
  localUtcOffsetMinutes: number | undefined
): Promise<{ snapshot: HomeWeatherSnapshot; ttlMs: number }> {
  const payload = await fetchBoundedJson(fetchImpl, buildOpenMeteoUrl(geo), WEATHER_TIMEOUT_MS)
  const parsed = parseOpenMeteoSnapshot(payload, geo, fetchedAt)
  if (!parsed) {
    return { snapshot: buildOfflineSnapshot(fetchedAt, geo), ttlMs: OFFLINE_CACHE_TTL_MS }
  }
  const snapshot = isIpTimezoneMismatch(parsed, localUtcOffsetMinutes)
    ? buildMismatchSnapshot(parsed, fetchedAt)
    : parsed
  return { snapshot, ttlMs: SUCCESS_CACHE_TTL_MS }
}

export interface HomeWeatherService {
  getSnapshot: (options?: HomeWeatherQueryOptions) => Promise<HomeWeatherSnapshot>
  clearCache: () => void
}

export function createHomeWeatherService(options: {
  fetchImpl: WeatherFetchLike
  now?: () => number
}): HomeWeatherService {
  const getNow = options.now ?? Date.now
  let cached: { key: string; expiresAt: number; snapshot: HomeWeatherSnapshot } | null = null
  let cachedIpGeo: { expiresAt: number; location: ResolvedGeoLocation } | null = null
  let inFlight: { key: string; promise: Promise<HomeWeatherSnapshot> } | null = null
  let cacheGeneration = 0

  const resolveGeo = async (
    query: HomeWeatherQueryOptions | undefined,
    generation: number
  ): Promise<ResolvedGeoLocation | null> => {
    const explicit = geoFromPreference(query?.locationPreference)
    if (explicit) return explicit
    if (!query?.forceRefresh && cachedIpGeo && cachedIpGeo.expiresAt > getNow()) {
      return cachedIpGeo.location
    }
    const geo = await resolveCoarseLocation(options.fetchImpl)
    if (geo && generation === cacheGeneration) {
      cachedIpGeo = { expiresAt: getNow() + GEO_CACHE_TTL_MS, location: geo }
    }
    return geo
  }

  const loadFresh = async (
    key: string,
    query: HomeWeatherQueryOptions | undefined,
    generation: number
  ): Promise<HomeWeatherSnapshot> => {
    const fetchedAt = new Date(getNow()).toISOString()
    const geo = await resolveGeo(query, generation)
    const result = geo
      ? await fetchWeatherForGeo(options.fetchImpl, geo, fetchedAt, query?.localUtcOffsetMinutes)
      : { snapshot: buildOfflineSnapshot(fetchedAt), ttlMs: OFFLINE_CACHE_TTL_MS }
    if (generation === cacheGeneration) {
      cached = { key, expiresAt: getNow() + result.ttlMs, snapshot: result.snapshot }
    }
    return result.snapshot
  }

  return {
    getSnapshot(query?: HomeWeatherQueryOptions): Promise<HomeWeatherSnapshot> {
      const key = preferenceCacheKey(query)
      if (!query?.forceRefresh && cached && cached.key === key && cached.expiresAt > getNow()) {
        return Promise.resolve(cached.snapshot)
      }
      if (!query?.forceRefresh && inFlight && inFlight.key === key) return inFlight.promise
      const request = loadFresh(key, query, cacheGeneration).finally(() => {
        if (inFlight?.promise === request) inFlight = null
      })
      inFlight = { key, promise: request }
      return request
    },
    clearCache(): void {
      cacheGeneration += 1
      cached = null
      cachedIpGeo = null
      inFlight = null
    }
  }
}
