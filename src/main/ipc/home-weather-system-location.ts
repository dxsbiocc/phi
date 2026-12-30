import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import type {
  HomeWeatherCityCandidate,
  HomeWeatherSystemLocationResult
} from '../../shared/homeWeatherTypes'
import { getPhiAgentDir } from '../agent/runtime-paths'

export type CitySearchFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

const GEOCODING_TIMEOUT_MS = 4_500
const MAX_GEOCODING_BYTES = 262_144
const SYSTEM_LOCATION_TIMEOUT_MS = 35_000
const SWIFTC_COMPILE_TIMEOUT_MS = 18_000
const CODESIGN_TIMEOUT_MS = 8_000
const LOCATION_HELPER_BUNDLE_ID = 'cn.phiscience.phi.location-helper'
const LOCATION_HELPER_EXECUTABLE = 'PhiLocationHelper'
const LOCATION_USAGE_DESCRIPTION =
  'Phi uses your location to show local weather and sun/moon times on the Home screen.'

const DIRECT_MACOS_SWIFTC_CANDIDATES = [
  '/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc',
  '/Library/Developer/CommandLineTools/usr/bin/swiftc'
] as const

const DIRECT_MACOS_SDK_CANDIDATES = [
  '/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk',
  '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
] as const

const MACOS_HELPER_MIN_DEPLOYMENT = '13.0'

export function buildLocationHelperInfoPlist(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Phi</string>
  <key>CFBundleExecutable</key>
  <string>${LOCATION_HELPER_EXECUTABLE}</string>
  <key>CFBundleIdentifier</key>
  <string>${LOCATION_HELPER_BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Phi</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSLocationUsageDescription</key>
  <string>${LOCATION_USAGE_DESCRIPTION}</string>
  <key>NSLocationWhenInUseUsageDescription</key>
  <string>${LOCATION_USAGE_DESCRIPTION}</string>
</dict>
</plist>
`
}

const MACOS_CORE_LOCATION_SWIFT = `
import AppKit
import CoreLocation
import Foundation

final class PhiLocationDelegate: NSObject, CLLocationManagerDelegate {
  let manager = CLLocationManager()
  var finished = false
  var gotLocation = false
  var timeoutWorkItem: DispatchWorkItem?

  func finish(_ payload: [String: Any]) {
    guard !finished else { return }
    finished = true
    timeoutWorkItem?.cancel()
    timeoutWorkItem = nil
    manager.stopUpdatingLocation()
    if let data = try? JSONSerialization.data(withJSONObject: payload),
       let text = String(data: data, encoding: .utf8) {
      print(text)
      fflush(stdout)
    }
    exit(0)
  }

  func armTimeout(_ seconds: TimeInterval) {
    timeoutWorkItem?.cancel()
    let work = DispatchWorkItem { [weak self] in
      self?.finish(["ok": false, "reason": "timeout"])
    }
    timeoutWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
  }

  func start() -> Bool {
    guard CLLocationManager.locationServicesEnabled() else {
      finish(["ok": false, "reason": "denied", "message": "Location Services disabled"])
      return false
    }
    let status = manager.authorizationStatus
    if status == .denied || status == .restricted {
      finish(["ok": false, "reason": "denied"])
      return false
    }
    manager.delegate = self
    manager.desiredAccuracy = kCLLocationAccuracyKilometer
    if status == .authorizedAlways || status == .authorized {
      armTimeout(12.0)
      manager.startUpdatingLocation()
      return true
    }
    // On macOS, calling both requestWhenInUseAuthorization() and startUpdatingLocation()
    // from an NSApplication-backed .app bundle triggers the TCC Location Services prompt.
    armTimeout(25.0)
    manager.requestWhenInUseAuthorization()
    manager.startUpdatingLocation()
    return true
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    let status = manager.authorizationStatus
    if status == .denied || status == .restricted {
      finish(["ok": false, "reason": "denied"])
    } else if status == .authorizedAlways || status == .authorized {
      // Grant a full fix window once the user approves the TCC prompt.
      armTimeout(12.0)
      manager.startUpdatingLocation()
    }
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard !gotLocation, let loc = locations.last else { return }
    gotLocation = true
    timeoutWorkItem?.cancel()
    timeoutWorkItem = nil
    manager.stopUpdatingLocation()
    let lat = loc.coordinate.latitude
    let lon = loc.coordinate.longitude
    // Do not let reverse geocoding stall valid coordinates on restricted/slow networks.
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
      self.finish(["ok": true, "latitude": lat, "longitude": lon])
    }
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
    if nsErr.domain == kCLErrorDomain && nsErr.code == CLError.locationUnknown.rawValue {
      // Transient while CoreLocation is acquiring a Wi-Fi fix; keep waiting.
      return
    }
    finish(["ok": false, "reason": "unavailable", "message": error.localizedDescription])
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = PhiLocationDelegate()
if delegate.start() {
  app.run()
}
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

const NOMINATIM_USER_AGENT = 'PhiDesktop/0.5.2'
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
    void response.body.cancel().catch(() => undefined)
  }
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number
): Promise<string | null> {
  const reader = response.body?.getReader?.()
  if (!reader) {
    const text = await response.text()
    return text && Buffer.byteLength(text, 'utf8') <= maxBytes ? text : null
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(value)
    }
  } catch {
    void reader.cancel().catch(() => undefined)
    return null
  }
  if (total === 0) return null
  return Buffer.concat(chunks, total).toString('utf8')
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
    const text = await readBoundedResponseText(response, MAX_GEOCODING_BYTES)
    if (!text) return null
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

/**
 * Resolves a real installed Swift compiler binary without invoking `/usr/bin/swiftc`
 * when Command Line Tools are absent (which would trigger Apple's modal CLT installer popup).
 */
export async function resolveMacOsSwiftCompilerPath(): Promise<string | null> {
  for (const candidate of DIRECT_MACOS_SWIFTC_CANDIDATES) {
    if (existsSync(candidate)) return candidate
  }
  const activeDevDir = await runStdoutProcess('/usr/bin/xcode-select', ['-p'], 2_000)
  if (!activeDevDir) return null
  const customToolchainSwiftc = join(
    activeDevDir,
    'Toolchains',
    'XcodeDefault.xctoolchain',
    'usr',
    'bin',
    'swiftc'
  )
  if (existsSync(customToolchainSwiftc)) return customToolchainSwiftc
  const customCltSwiftc = join(activeDevDir, 'usr', 'bin', 'swiftc')
  return existsSync(customCltSwiftc) ? customCltSwiftc : null
}

function runStdoutProcess(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    const finish = (value: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] })
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 1024) stdout += chunk
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(null)
    }, timeoutMs)
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code === 0 ? stdout.trim() || null : null))
  })
}

function runSimpleProcess(command: string, args: string[], timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    const child = spawn(command, args, {
      stdio: ['ignore', 'ignore', 'ignore']
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(false)
    }, timeoutMs)
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    child.on('error', () => finish(false))
    child.on('close', (code) => finish(code === 0))
  })
}

async function resolveMacOsSdkPath(swiftcPath: string): Promise<string | null> {
  if (swiftcPath.startsWith('/Applications/Xcode.app/')) {
    const xcodeSdk = DIRECT_MACOS_SDK_CANDIDATES[0]
    if (existsSync(xcodeSdk)) return xcodeSdk
  }
  if (swiftcPath.startsWith('/Library/Developer/CommandLineTools/')) {
    const cltSdk = DIRECT_MACOS_SDK_CANDIDATES[1]
    if (existsSync(cltSdk)) return cltSdk
  }
  for (const candidate of DIRECT_MACOS_SDK_CANDIDATES) {
    if (existsSync(candidate)) return candidate
  }
  if (!existsSync('/usr/bin/xcrun')) return null
  const resolved = await runStdoutProcess(
    '/usr/bin/xcrun',
    ['--sdk', 'macosx', '--show-sdk-path'],
    2_000
  )
  return resolved && existsSync(resolved) ? resolved : null
}

function macOsSwiftTargetTriple(): string {
  const arch = process.arch === 'x64' ? 'x86_64' : 'arm64'
  return `${arch}-apple-macosx${MACOS_HELPER_MIN_DEPLOYMENT}`
}

async function compileSwiftHelper(
  swiftcPath: string,
  srcPath: string,
  outBinPath: string
): Promise<boolean> {
  const sdkPath = await resolveMacOsSdkPath(swiftcPath)
  const ok = await runSimpleProcess(
    swiftcPath,
    [
      '-O',
      ...(sdkPath ? ['-sdk', sdkPath] : []),
      '-target',
      macOsSwiftTargetTriple(),
      '-framework',
      'AppKit',
      '-framework',
      'CoreLocation',
      '-framework',
      'Foundation',
      srcPath,
      '-o',
      outBinPath
    ],
    SWIFTC_COMPILE_TIMEOUT_MS
  )
  return ok && existsSync(outBinPath)
}

async function codesignAndVerifyHelperBundle(bundleDir: string): Promise<boolean> {
  const signed = await runSimpleProcess(
    '/usr/bin/codesign',
    ['--force', '--sign', '-', '--identifier', LOCATION_HELPER_BUNDLE_ID, bundleDir],
    CODESIGN_TIMEOUT_MS
  )
  if (!signed) return false
  return runSimpleProcess(
    '/usr/bin/codesign',
    ['--verify', '--deep', '--strict', bundleDir],
    CODESIGN_TIMEOUT_MS
  )
}

function readStoredHash(hashPath: string): string | null {
  try {
    return readFileSync(hashPath, 'utf8').trim()
  } catch {
    return null
  }
}

function computeExpectedLocationHelperHash(): string {
  return createHash('sha256')
    .update(process.arch)
    .update('\n---swift---\n')
    .update(MACOS_CORE_LOCATION_SWIFT)
    .update('\n---plist---\n')
    .update(buildLocationHelperInfoPlist())
    .digest('hex')
    .slice(0, 16)
}

/**
 * Compiles and ad-hoc signs `PhiLocationHelper.app` in an isolated staging directory
 * outside `Contents/MacOS/` so temporary `.swift` files never cause `codesign` to fail
 * with `code object is not signed at all` or invalidate sealed `CodeResources`.
 */
export async function ensureLocationHelperBundleInDir(helpersDir: string): Promise<string | null> {
  const expectedHash = computeExpectedLocationHelperHash()
  const bundleDir = join(helpersDir, `${LOCATION_HELPER_EXECUTABLE}.app`)
  const binPath = join(bundleDir, 'Contents', 'MacOS', LOCATION_HELPER_EXECUTABLE)
  const hashSidecarPath = join(helpersDir, `${LOCATION_HELPER_EXECUTABLE}.sha256`)
  if (existsSync(binPath) && readStoredHash(hashSidecarPath) === expectedHash) {
    return binPath
  }

  const swiftcPath = await resolveMacOsSwiftCompilerPath()
  if (!swiftcPath) return null

  const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`
  const stageRoot = join(helpersDir, `.location-stage-${suffix}`)
  const stageBundleDir = join(stageRoot, `${LOCATION_HELPER_EXECUTABLE}.app`)
  const stageContentsDir = join(stageBundleDir, 'Contents')
  const stageMacosDir = join(stageContentsDir, 'MacOS')
  const stageBinPath = join(stageMacosDir, LOCATION_HELPER_EXECUTABLE)
  const stagePlistPath = join(stageContentsDir, 'Info.plist')
  const stageSrcPath = join(stageRoot, `${LOCATION_HELPER_EXECUTABLE}.swift`)
  const backupBundleDir = join(helpersDir, `.location-prev-${suffix}.app`)

  let promoted = false
  try {
    await mkdir(stageMacosDir, { recursive: true, mode: 0o700 })
    await writeFile(stagePlistPath, buildLocationHelperInfoPlist(), 'utf8')
    await writeFile(stageSrcPath, MACOS_CORE_LOCATION_SWIFT, 'utf8')
    const compiled = await compileSwiftHelper(swiftcPath, stageSrcPath, stageBinPath)
    if (!compiled) return null
    await chmod(stageBinPath, 0o755)
    const signed = await codesignAndVerifyHelperBundle(stageBundleDir)
    if (!signed) return null

    if (existsSync(bundleDir)) {
      await rename(bundleDir, backupBundleDir).catch(() =>
        rm(bundleDir, { recursive: true, force: true })
      )
    }
    await rename(stageBundleDir, bundleDir)
    promoted = true
    await writeFile(hashSidecarPath, `${expectedHash}\n`, 'utf8')
    return binPath
  } catch {
    if (!promoted && existsSync(backupBundleDir) && !existsSync(bundleDir)) {
      await rename(backupBundleDir, bundleDir).catch(() => undefined)
    }
    return null
  } finally {
    void rm(stageRoot, { recursive: true, force: true }).catch(() => undefined)
    void rm(backupBundleDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function ensureCompiledLocationHelper(): Promise<string | null> {
  if (cachedHelperBinaryPromise) return cachedHelperBinaryPromise
  const helpersDir = join(getPhiAgentDir(), 'helpers')
  cachedHelperBinaryPromise = ensureLocationHelperBundleInDir(helpersDir).then((compiled) => {
    if (!compiled) cachedHelperBinaryPromise = null
    return compiled
  })
  return cachedHelperBinaryPromise
}

function runLocationCommand(
  command: string,
  args: string[]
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
      stdio: ['ignore', 'pipe', 'ignore']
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

    child.on('error', () => {
      // Invalidate cached binary path so a deleted/corrupted helper rebuilds on next attempt.
      cachedHelperBinaryPromise = null
      finish({ ok: false, reason: 'unavailable' })
    })
    child.on('close', () => finish(parseSystemLocationJson(stdout)))
  })
}

export function detectMacOsSystemLocation(): Promise<HomeWeatherSystemLocationResult> {
  if (process.platform !== 'darwin') {
    return Promise.resolve({ ok: false, reason: 'unsupported' })
  }
  if (inFlightSystemLocation) return inFlightSystemLocation
  const request = (async (): Promise<HomeWeatherSystemLocationResult> => {
    const compiledBin = await ensureCompiledLocationHelper()
    if (!compiledBin) return { ok: false, reason: 'unsupported' }
    return runLocationCommand(compiledBin, [])
  })().finally(() => {
    if (inFlightSystemLocation === request) inFlightSystemLocation = null
  })
  inFlightSystemLocation = request
  return request
}
