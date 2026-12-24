import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rename, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import type {
  HomeWeatherCityCandidate,
  HomeWeatherSystemLocationResult
} from '../../shared/homeWeatherTypes'

export type CitySearchFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

const GEOCODING_TIMEOUT_MS = 4_500
const MAX_GEOCODING_BYTES = 262_144
const SYSTEM_LOCATION_TIMEOUT_MS = 9_500
const SWIFTC_COMPILE_TIMEOUT_MS = 12_000

const MACOS_CORE_LOCATION_SWIFT = `
import CoreLocation
import Foundation

final class PhiLocationDelegate: NSObject, CLLocationManagerDelegate {
  let manager = CLLocationManager()
  var finished = false

  func finish(_ payload: [String: Any]) {
    guard !finished else { return }
    finished = true
    if let data = try? JSONSerialization.data(withJSONObject: payload),
       let text = String(data: data, encoding: .utf8) {
      print(text)
    }
    exit(0)
  }

  func start() {
    let status = manager.authorizationStatus
    if status == .denied || status == .restricted {
      finish(["ok": false, "reason": "denied"])
      return
    }
    manager.delegate = self
    manager.desiredAccuracy = kCLLocationAccuracyKilometer
    manager.requestWhenInUseAuthorization()
    manager.requestLocation()
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    let status = manager.authorizationStatus
    if status == .denied || status == .restricted {
      finish(["ok": false, "reason": "denied"])
    } else if status == .authorizedAlways || status == .authorized {
      manager.requestLocation()
    }
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard let loc = locations.last else {
      finish(["ok": false, "reason": "unavailable"])
      return
    }
    let lat = loc.coordinate.latitude
    let lon = loc.coordinate.longitude
    CLGeocoder().reverseGeocodeLocation(loc) { placemarks, _ in
      var out: [String: Any] = ["ok": true, "latitude": lat, "longitude": lon]
      if let place = placemarks?.first {
        if let city = place.locality ?? place.administrativeArea, !city.isEmpty {
          out["city"] = city
        }
        if let cc = place.isoCountryCode, !cc.isEmpty {
          out["countryCode"] = cc.uppercased()
        }
      }
      self.finish(out)
    }
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    let nsErr = error as NSError
    if nsErr.domain == kCLErrorDomain && nsErr.code == CLError.denied.rawValue {
      finish(["ok": false, "reason": "denied"])
      return
    }
    finish(["ok": false, "reason": "unavailable", "message": error.localizedDescription])
  }
}

let delegate = PhiLocationDelegate()
delegate.start()
DispatchQueue.main.asyncAfter(deadline: .now() + 8.0) {
  delegate.finish(["ok": false, "reason": "timeout"])
}
RunLoop.main.run()
`

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeCountryCode(value: unknown): string | undefined {
  const text = nonEmptyString(value)?.toUpperCase()
  return text && /^[A-Z]{2}$/.test(text) ? text : undefined
}

function parseCityCandidate(raw: unknown): HomeWeatherCityCandidate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const name = nonEmptyString(r.name)
  const latitude = finiteNumber(r.latitude)
  const longitude = finiteNumber(r.longitude)
  if (!name || latitude === undefined || longitude === undefined) return null
  const admin1 = nonEmptyString(r.admin1)
  const country = nonEmptyString(r.country)
  const countryCode = normalizeCountryCode(r.country_code)
  const timezone = nonEmptyString(r.timezone)
  return {
    id: String(r.id ?? `${name}:${latitude.toFixed(3)},${longitude.toFixed(3)}`),
    name,
    latitude,
    longitude,
    ...(admin1 && admin1 !== name ? { admin1 } : {}),
    ...(country ? { country } : {}),
    ...(countryCode ? { countryCode } : {}),
    ...(timezone ? { timezone } : {})
  }
}

const NOMINATIM_USER_AGENT = 'PhiDesktop/0.3.7'
const SHORT_CJK_CITY_RE = /^[\u4e00-\u9fff]{2,6}$/
const CJK_ADMIN_SUFFIX_RE = /[省市区县镇盟州旗]$/

function parseFiniteCoord(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function cancelGeocodingBody(response: Response): void {
  if (response.body && typeof response.body.cancel === 'function') {
    void response.body.cancel()
  }
}

async function fetchJsonText(
  fetchImpl: CitySearchFetchLike,
  url: string,
  headers: Record<string, string>
): Promise<unknown | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), GEOCODING_TIMEOUT_MS)
  if (typeof timer === 'object' && 'unref' in timer) timer.unref()
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: controller.signal
    })
    const declaredLength = Number(response.headers?.get?.('content-length') ?? '0')
    if (!response.ok || (Number.isFinite(declaredLength) && declaredLength > MAX_GEOCODING_BYTES)) {
      cancelGeocodingBody(response)
      return null
    }
    const text = await response.text()
    if (!text || text.length > MAX_GEOCODING_BYTES) return null
    return JSON.parse(text) as unknown
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function queryOpenMeteoOnce(
  fetchImpl: CitySearchFetchLike,
  name: string,
  lang: 'zh' | 'en'
): Promise<HomeWeatherCityCandidate[]> {
  const url =
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}` +
    `&count=8&language=${lang}&format=json`
  const parsed = (await fetchJsonText(fetchImpl, url, { Accept: 'application/json' })) as {
    results?: unknown
  } | null
  if (!parsed || !Array.isArray(parsed.results)) return []
  return parsed.results
    .map(parseCityCandidate)
    .filter((item): item is HomeWeatherCityCandidate => item !== null)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function firstNonEmpty(values: unknown[]): string | undefined {
  for (const value of values) {
    const text = nonEmptyString(value)
    if (text) return text
  }
  return undefined
}

function parseNominatimCandidate(raw: unknown): HomeWeatherCityCandidate | null {
  const r = asRecord(raw)
  if (!r) return null
  const latitude = parseFiniteCoord(r.lat)
  const longitude = parseFiniteCoord(r.lon)
  if (latitude === undefined || longitude === undefined) return null
  const addr = asRecord(r.address) ?? {}
  const name = firstNonEmpty([
    r.name,
    addr.city,
    addr.town,
    addr.county,
    addr.municipality,
    addr.state
  ])
  if (!name) return null
  const admin1 = firstNonEmpty([addr.state, addr.province])
  const country = nonEmptyString(addr.country)
  const countryCode = normalizeCountryCode(addr.country_code)
  const id = `osm:${String(r.place_id ?? `${name}:${latitude.toFixed(3)},${longitude.toFixed(3)}`)}`
  return {
    id,
    name,
    latitude,
    longitude,
    ...(admin1 && admin1 !== name ? { admin1 } : {}),
    ...(country ? { country } : {}),
    ...(countryCode ? { countryCode } : {})
  }
}

async function queryNominatimCities(
  fetchImpl: CitySearchFetchLike,
  query: string,
  lang: 'zh' | 'en'
): Promise<HomeWeatherCityCandidate[]> {
  const acceptLang = lang === 'zh' ? 'zh-CN,zh,en' : 'en'
  const url =
    `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}` +
    `&format=jsonv2&addressdetails=1&limit=8&accept-language=${encodeURIComponent(acceptLang)}`
  const parsed = await fetchJsonText(fetchImpl, url, {
    Accept: 'application/json',
    'User-Agent': NOMINATIM_USER_AGENT
  })
  if (!Array.isArray(parsed)) return []
  const seen = new Set<string>()
  const out: HomeWeatherCityCandidate[] = []
  for (const raw of parsed) {
    const item = parseNominatimCandidate(raw)
    if (!item) continue
    const dedupeKey = `${item.name}|${item.latitude.toFixed(2)},${item.longitude.toFixed(2)}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    out.push(item)
  }
  return out
}

export async function searchOpenMeteoCities(
  fetchImpl: CitySearchFetchLike,
  query: string,
  language = 'en'
): Promise<HomeWeatherCityCandidate[]> {
  const trimmed = query.trim()
  if (!trimmed || trimmed.length > 80) return []
  const lang: 'zh' | 'en' = language.toLowerCase().startsWith('zh') ? 'zh' : 'en'

  const primary = await queryOpenMeteoOnce(fetchImpl, trimmed, lang)
  if (primary.length > 0) return primary

  if (SHORT_CJK_CITY_RE.test(trimmed) && !CJK_ADMIN_SUFFIX_RE.test(trimmed)) {
    const withCitySuffix = await queryOpenMeteoOnce(fetchImpl, `${trimmed}市`, lang)
    if (withCitySuffix.length > 0) return withCitySuffix
  }

  return queryNominatimCities(fetchImpl, trimmed, lang)
}

function parseSystemLocationFailure(
  parsed: Record<string, unknown>
): Extract<HomeWeatherSystemLocationResult, { ok: false }> {
  const rawReason = parsed.reason
  const reason =
    rawReason === 'denied' || rawReason === 'timeout' || rawReason === 'unsupported'
      ? rawReason
      : 'unavailable'
  const message = nonEmptyString(parsed.message)
  return { ok: false, reason, ...(message ? { message } : {}) }
}

export function parseSystemLocationJson(stdout: string): HomeWeatherSystemLocationResult {
  const line = stdout.trim().split('\n').pop()?.trim() ?? ''
  if (!line) return { ok: false, reason: 'unavailable' }
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>
    if (parsed.ok !== true) return parseSystemLocationFailure(parsed)
    const latitude = finiteNumber(parsed.latitude)
    const longitude = finiteNumber(parsed.longitude)
    if (latitude === undefined || longitude === undefined) {
      return { ok: false, reason: 'unavailable' }
    }
    const city = nonEmptyString(parsed.city)
    const countryCode = normalizeCountryCode(parsed.countryCode)
    return {
      ok: true,
      latitude,
      longitude,
      ...(city ? { city } : {}),
      ...(countryCode ? { countryCode } : {})
    }
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
}

let cachedHelperBinaryPromise: Promise<string | null> | null = null
let inFlightSystemLocation: Promise<HomeWeatherSystemLocationResult> | null = null

function compileSwiftHelper(srcPath: string, tmpBinPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    const child = spawn('/usr/bin/swiftc', ['-O', srcPath, '-o', tmpBinPath], {
      stdio: ['ignore', 'ignore', 'ignore']
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(false)
    }, SWIFTC_COMPILE_TIMEOUT_MS)
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    child.on('error', () => finish(false))
    child.on('close', (code) => finish(code === 0 && existsSync(tmpBinPath)))
  })
}

async function buildHelperAtomically(binPath: string): Promise<string | null> {
  const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`
  const srcPath = `${binPath}.${suffix}.swift`
  const tmpBinPath = `${binPath}.${suffix}.tmp`
  try {
    await writeFile(srcPath, MACOS_CORE_LOCATION_SWIFT, 'utf8')
    const ok = await compileSwiftHelper(srcPath, tmpBinPath)
    if (!ok) return null
    await rename(tmpBinPath, binPath)
    return binPath
  } catch {
    return null
  } finally {
    void unlink(srcPath).catch(() => undefined)
    void unlink(tmpBinPath).catch(() => undefined)
  }
}

function ensureCompiledLocationHelper(): Promise<string | null> {
  if (cachedHelperBinaryPromise) return cachedHelperBinaryPromise
  const hash = createHash('sha256').update(MACOS_CORE_LOCATION_SWIFT).digest('hex').slice(0, 12)
  const binPath = join(tmpdir(), `phi-corelocation-helper-${hash}`)
  if (existsSync(binPath)) {
    cachedHelperBinaryPromise = Promise.resolve(binPath)
    return cachedHelperBinaryPromise
  }
  cachedHelperBinaryPromise = buildHelperAtomically(binPath).then((compiled) => {
    if (!compiled) cachedHelperBinaryPromise = null
    return compiled
  })
  return cachedHelperBinaryPromise
}

function runLocationCommand(
  command: string,
  args: string[],
  stdinText?: string
): Promise<HomeWeatherSystemLocationResult> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: HomeWeatherSystemLocationResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const child = spawn(command, args, {
      stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })

    let stdout = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 4096) stdout += chunk
    })

    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ ok: false, reason: 'timeout' })
    }, SYSTEM_LOCATION_TIMEOUT_MS)
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()

    child.on('error', () => finish({ ok: false, reason: 'unavailable' }))
    child.on('close', () => finish(parseSystemLocationJson(stdout)))

    if (stdinText !== undefined && child.stdin) {
      child.stdin.end(stdinText)
    }
  })
}

export function detectMacOsSystemLocation(): Promise<HomeWeatherSystemLocationResult> {
  if (process.platform !== 'darwin') {
    return Promise.resolve({ ok: false, reason: 'unsupported' })
  }
  if (inFlightSystemLocation) return inFlightSystemLocation
  const request = (async (): Promise<HomeWeatherSystemLocationResult> => {
    const compiledBin = await ensureCompiledLocationHelper()
    if (compiledBin) return runLocationCommand(compiledBin, [])
    return runLocationCommand('/usr/bin/swift', ['-'], MACOS_CORE_LOCATION_SWIFT)
  })().finally(() => {
    if (inFlightSystemLocation === request) inFlightSystemLocation = null
  })
  inFlightSystemLocation = request
  return request
}
