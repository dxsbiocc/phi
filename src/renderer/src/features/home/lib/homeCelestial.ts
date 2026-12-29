import type { HomeWeatherCondition } from '../../../../../shared/homeWeatherTypes'
import {
  computeCelestialTransitWindow,
  computeCombinedSolarLunarEphemeris,
  type HorizontalCelestialPosition,
  type TransitWindowResult
} from './homeAstronomy'
import { homeCopy } from './homeCopy'
import { buildContinuousCelestialPalette } from './homeSkyPalette'

export type CelestialBodyKind = 'sun' | 'moon'
export type SkyPhase = 'dawn' | 'day' | 'dusk' | 'night'
export type LunarPhaseKey =
  | 'new_moon'
  | 'waxing_crescent'
  | 'first_quarter'
  | 'waxing_gibbous'
  | 'full_moon'
  | 'waning_gibbous'
  | 'last_quarter'
  | 'waning_crescent'

export interface CelestialArcGeometry {
  viewBoxWidth: number
  viewBoxHeight: number
  eastX: number
  westX: number
  horizonY: number
  zenithY: number
  controlX: number
  controlY: number
  fullArcPath: string
  traversedArcPath: string
  orbX: number
  orbY: number
}

export interface CelestialOrbTrack {
  /** Whether the body's apparent upper limb is currently above the local horizon. */
  readonly visible: boolean
  /** True topocentric/geometric altitude in degrees [-90, 90]. */
  readonly altitudeDeg: number
  /** True compass azimuth in degrees [0, 360), 90 = East, 180 = South, 270 = West. */
  readonly azimuthDeg: number
  /** Normalized East -> West transit progress in [0, 1] while above horizon. */
  readonly progress: number
  /** Normalized altitude above horizon in [0, 1]. */
  readonly altitude: number
  /** Maximum altitude reached during this transit in degrees. */
  readonly peakAltitudeDeg: number
  /** Active transit rise local clock string (HH:mm), if above horizon. */
  readonly riseTimeText: string | null
  /** Active transit set local clock string (HH:mm), if above horizon. */
  readonly setTimeText: string | null
  /** Upcoming rise local clock string (HH:mm), when currently below horizon. */
  readonly nextRiseTimeText: string | null
  /** SVG Bezier arc geometry for this body's East -> West trajectory. */
  readonly arc: CelestialArcGeometry
}

export interface LunarOrbTrack extends CelestialOrbTrack {
  /** True when above the horizon and illuminated enough (>= 2%) to be optically visible. */
  readonly renderVisible: boolean
  /** Screen-space direction (degrees, 0 = right/West, 90 = down, 180 = left/East) of the lit limb pointing toward the Sun. */
  readonly screenBrightLimbDeg: number
}

export interface HomeCelestialState {
  /** Primary diurnal sky regime ('sun' during day, 'moon' at night). */
  body: CelestialBodyKind
  skyPhase: SkyPhase
  /** True when both Sun and Moon are simultaneously visible above the horizon ("日月同辉"). */
  coVisible: boolean
  /** Real-time astronomical solar track. */
  sun: CelestialOrbTrack
  /** Real-time astronomical lunar track. */
  moon: LunarOrbTrack
  /** Local minutes elapsed since midnight in [0, 1440). */
  minuteOfDay: number
  /** Local wall clock string (HH:mm). */
  clockText: string
  /** Normalized East -> West progress of the primary visible body in [0, 1]. */
  progress: number
  /** Normalized altitude above horizon of the primary visible body in [0, 1]. */
  altitude: number
  sunriseMinutes: number
  sunsetMinutes: number
  sunriseTimeText: string
  sunsetTimeText: string
  /** Synodic lunar cycle fraction in [0, 1), where 0 = New Moon and 0.5 = Full Moon. */
  lunarCycle: number
  /** Illuminated lunar fraction in [0, 1]. */
  lunarIllumination: number
  lunarPhase: LunarPhaseKey
  arc: CelestialArcGeometry
}

export interface CelestialLocationInput {
  latitude?: number
  longitude?: number
  sunriseLocal?: string
  sunsetLocal?: string
  utcOffsetSeconds?: number
}

const DEG_TO_RAD = Math.PI / 180
const RAD_TO_DEG = 180 / Math.PI
const MIN_VISIBLE_LUNAR_ILLUMINATION = 0.02

const VIEWBOX_WIDTH = 1440
const VIEWBOX_HEIGHT = 460
const EAST_X = 88
const WEST_X = 1352
const HORIZON_Y = 336
const ZENITH_Y = 78
const CONTROL_X = (EAST_X + WEST_X) / 2

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

const MINUTES_CLOCK_TABLE: readonly string[] = Array.from(
  { length: 1440 },
  (_, m) => `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`
)

export function formatMinutesAsClock(totalMinutes: number): string {
  const normalized = ((Math.round(totalMinutes) % 1440) + 1440) % 1440
  return MINUTES_CLOCK_TABLE[normalized]!
}

let cachedTzQuarterBucket = Number.NaN
let cachedTzOffsetMinutesEast = 0

function resolveTzOffsetMinutesEast(date: Date, utcMs: number): number {
  if (Object.hasOwn(date, 'getTimezoneOffset')) {
    return -date.getTimezoneOffset()
  }
  const quarterBucket = Math.trunc(utcMs / 900_000)
  if (quarterBucket === cachedTzQuarterBucket) {
    return cachedTzOffsetMinutesEast
  }
  const offset = -date.getTimezoneOffset()
  cachedTzQuarterBucket = quarterBucket
  cachedTzOffsetMinutesEast = offset
  return offset
}

function formatEpochAsLocalClock(epochMs: number | null): string | null {
  if (epochMs === null || !Number.isFinite(epochMs)) return null
  const d = new Date(epochMs)
  return MINUTES_CLOCK_TABLE[d.getHours() * 60 + d.getMinutes()]!
}

function epochToLocalMinuteOfDay(epochMs: number | null): number | null {
  if (epochMs === null || !Number.isFinite(epochMs)) return null
  const d = new Date(epochMs)
  return d.getHours() * 60 + d.getMinutes()
}

function formatLocalDatePrefix(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function parseMatchingLocalIsoMinutes(
  isoLocal: string | undefined,
  todayPrefix: string
): number | null {
  if (!isoLocal || !isoLocal.startsWith(todayPrefix)) return null
  const slice = isoLocal.slice(todayPrefix.length + 1)
  if (slice.length < 5 || slice.charCodeAt(2) !== 58) return null
  const hours = Number(slice.slice(0, 2))
  const minutes = Number(slice.slice(3, 5))
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59
  ) {
    return null
  }
  return hours * 60 + minutes
}

function dayOfYearLocal(date: Date): number {
  const startUtc = Date.UTC(date.getFullYear(), 0, 1)
  const currentUtc = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  return Math.floor((currentUtc - startUtc) / 86_400_000) + 1
}

function circularLongitudeDiffDeg(a: number, b: number): number {
  return Math.abs(((((a - b) % 360) + 540) % 360) - 180)
}

function hasUtcOffsetMismatch(
  location: CelestialLocationInput | undefined,
  tzOffsetMinutesEast: number
): boolean {
  if (
    typeof location?.utcOffsetSeconds !== 'number' ||
    !Number.isFinite(location.utcOffsetSeconds)
  ) {
    return false
  }
  return Math.abs(location.utcOffsetSeconds / 60 - tzOffsetMinutesEast) > 150
}

/**
 * Returns false when IP geolocation points to a different timezone (e.g. VPN/proxy
 * exit node in another region), preventing foreign sunrise/longitude from fighting
 * the user's local system clock.
 */
export function isLocationAlignedWithLocalTimezone(
  location: CelestialLocationInput | undefined,
  tzOffsetMinutesEast: number
): boolean {
  if (!location) return true
  if (hasUtcOffsetMismatch(location, tzOffsetMinutesEast)) return false
  if (typeof location.longitude === 'number' && Number.isFinite(location.longitude)) {
    const expectedLongitude = clamp(tzOffsetMinutesEast / 4, -180, 180)
    if (circularLongitudeDiffDeg(location.longitude, expectedLongitude) > 45) return false
  }
  return true
}

function resolveObserverCoordsWithOffset(
  tzOffsetMinutesEast: number,
  location?: CelestialLocationInput
): { latitude: number; longitude: number; tzOffsetMinutesEast: number } {
  const aligned = isLocationAlignedWithLocalTimezone(location, tzOffsetMinutesEast)
    ? location
    : undefined
  const fallbackLongitude = clamp(tzOffsetMinutesEast / 4, -180, 180)
  const latitude =
    typeof aligned?.latitude === 'number' && Number.isFinite(aligned.latitude)
      ? clamp(aligned.latitude, -85, 85)
      : 35
  const longitude =
    typeof aligned?.longitude === 'number' && Number.isFinite(aligned.longitude)
      ? clamp(aligned.longitude, -180, 180)
      : fallbackLongitude
  return { latitude, longitude, tzOffsetMinutesEast }
}

export function resolveAlignedObserverCoords(
  date: Date,
  location?: CelestialLocationInput
): { latitude: number; longitude: number; tzOffsetMinutesEast: number } {
  return resolveObserverCoordsWithOffset(resolveTzOffsetMinutesEast(date, date.getTime()), location)
}

function parseExplicitDayBounds(
  date: Date,
  location: CelestialLocationInput | undefined,
  tzOffsetMinutesEast: number
): { sunriseMinutes: number; sunsetMinutes: number } | null {
  if (!location?.sunriseLocal || !location?.sunsetLocal) return null
  if (hasUtcOffsetMismatch(location, tzOffsetMinutesEast)) return null
  const todayPrefix = formatLocalDatePrefix(date)
  const apiSunrise = parseMatchingLocalIsoMinutes(location.sunriseLocal, todayPrefix)
  const apiSunset = parseMatchingLocalIsoMinutes(location.sunsetLocal, todayPrefix)
  if (apiSunrise !== null && apiSunset !== null && apiSunset > apiSunrise + 30) {
    return { sunriseMinutes: apiSunrise, sunsetMinutes: apiSunset }
  }
  return null
}

function computePolarFallbackSolarMinutes(
  date: Date,
  coords: { latitude: number; longitude: number; tzOffsetMinutesEast: number }
): { sunriseMinutes: number; sunsetMinutes: number } {
  const clampedLat = clamp(coords.latitude, -65.5, 65.5)
  const gamma = ((2 * Math.PI) / 365) * (dayOfYearLocal(date) - 1)
  const eqTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma))
  const decl =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma)

  const latRad = clampedLat * DEG_TO_RAD
  const zenithCos = Math.cos(90.833 * DEG_TO_RAD)
  const rawCosH =
    (zenithCos - Math.sin(latRad) * Math.sin(decl)) /
    Math.max(1e-6, Math.cos(latRad) * Math.cos(decl))
  const hourAngleDeg = Math.acos(clamp(rawCosH, -0.995, 0.995)) * RAD_TO_DEG
  const solarNoonLocalMinutes = 720 - 4 * coords.longitude - eqTime + coords.tzOffsetMinutesEast
  const halfDayMinutes = 4 * hourAngleDeg

  return {
    sunriseMinutes: clamp(Math.round(solarNoonLocalMinutes - halfDayMinutes), 90, 630),
    sunsetMinutes: clamp(Math.round(solarNoonLocalMinutes + halfDayMinutes), 810, 1350)
  }
}

function resolveSolarMinutesFromMeeusWindow(
  date: Date,
  coords: { latitude: number; longitude: number; tzOffsetMinutesEast: number },
  sunWindow: TransitWindowResult
): { sunriseMinutes: number; sunsetMinutes: number } {
  const riseEpoch = sunWindow.riseMs ?? sunWindow.nextRiseMs
  const setEpoch = sunWindow.setMs ?? sunWindow.lastSetMs
  const riseMin = epochToLocalMinuteOfDay(riseEpoch)
  const setMin = epochToLocalMinuteOfDay(setEpoch)
  if (riseMin !== null && setMin !== null && setMin > riseMin + 30) {
    return { sunriseMinutes: riseMin, sunsetMinutes: setMin }
  }
  return computePolarFallbackSolarMinutes(date, coords)
}

export function computeSolarEventsMinutes(
  date: Date,
  location?: CelestialLocationInput
): { sunriseMinutes: number; sunsetMinutes: number } {
  const coords = resolveAlignedObserverCoords(date, location)
  const explicit = parseExplicitDayBounds(date, location, coords.tzOffsetMinutesEast)
  if (explicit) return explicit
  const sunWindow = computeCelestialTransitWindow(
    date.getTime(),
    coords.latitude,
    coords.longitude,
    false
  )
  return resolveSolarMinutesFromMeeusWindow(date, coords, sunWindow)
}

const LUNAR_PHASE_THRESHOLDS: ReadonlyArray<{ max: number; phase: LunarPhaseKey }> = [
  { max: 0.045, phase: 'new_moon' },
  { max: 0.205, phase: 'waxing_crescent' },
  { max: 0.295, phase: 'first_quarter' },
  { max: 0.455, phase: 'waxing_gibbous' },
  { max: 0.545, phase: 'full_moon' },
  { max: 0.705, phase: 'waning_gibbous' },
  { max: 0.795, phase: 'last_quarter' },
  { max: 0.955, phase: 'waning_crescent' }
]

export function classifyLunarPhase(cycle: number): LunarPhaseKey {
  const c = ((cycle % 1) + 1) % 1
  for (let i = 0; i < LUNAR_PHASE_THRESHOLDS.length; i += 1) {
    if (c < LUNAR_PHASE_THRESHOLDS[i]!.max) return LUNAR_PHASE_THRESHOLDS[i]!.phase
  }
  return 'new_moon'
}

function formatLunarTerminatorSvgPath(
  r: number,
  illumination: number,
  limbSweep: 0 | 1,
  terminatorSweep: 0 | 1,
  fixedFullRadius: boolean
): string {
  const k = clamp(illumination, 0, 1)
  if (k <= 0.015) return ''
  const rFull = fixedFullRadius ? r.toFixed(2) : String(r)
  if (k >= 0.985) {
    return `M 0 -${rFull} A ${rFull} ${rFull} 0 1 1 0 ${rFull} A ${rFull} ${rFull} 0 1 1 0 -${rFull} Z`
  }
  const rx = Math.max(0.01, Math.abs(2 * k - 1) * r)
  const rStr = r.toFixed(2)
  const rxStr = rx.toFixed(2)
  return `M 0 -${rStr} A ${rStr} ${rStr} 0 0 ${limbSweep} 0 ${rStr} A ${rxStr} ${rStr} 0 0 ${terminatorSweep} 0 -${rStr} Z`
}

export function buildMoonPhaseSvgPath(r: number, cycle: number): string {
  const c = ((cycle % 1) + 1) % 1
  const illumination = 0.5 * (1 - Math.cos(2 * Math.PI * c))
  const waxing = c < 0.5
  const limbSweep: 0 | 1 = waxing ? 1 : 0
  const terminatorSweep: 0 | 1 = waxing ? (c < 0.25 ? 0 : 1) : c < 0.75 ? 0 : 1
  return formatLunarTerminatorSvgPath(r, illumination, limbSweep, terminatorSweep, false)
}

/**
 * Canonical +X-facing illuminated lunar disc path centered at `(0, 0)` of radius `r`,
 * designed to be rotated by `screenBrightLimbDeg` so the lit side faces directly toward the Sun.
 */
export function buildOrientedMoonLitSvgPath(r: number, illumination: number): string {
  const terminatorSweep: 0 | 1 = illumination < 0.5 ? 0 : 1
  return formatLunarTerminatorSvgPath(r, illumination, 1, terminatorSweep, true)
}

const DEFAULT_FULL_ARC_PATH = `M ${EAST_X} ${HORIZON_Y} Q ${CONTROL_X} ${2 * ZENITH_Y - HORIZON_Y} ${WEST_X} ${HORIZON_Y}`
const TRAVERSED_START_PATH = `M ${EAST_X} ${HORIZON_Y}`
const INACTIVE_DEFAULT_ARC: CelestialArcGeometry = Object.freeze({
  viewBoxWidth: VIEWBOX_WIDTH,
  viewBoxHeight: VIEWBOX_HEIGHT,
  eastX: EAST_X,
  westX: WEST_X,
  horizonY: HORIZON_Y,
  zenithY: ZENITH_Y,
  controlX: CONTROL_X,
  controlY: 2 * ZENITH_Y - HORIZON_Y,
  fullArcPath: DEFAULT_FULL_ARC_PATH,
  traversedArcPath: TRAVERSED_START_PATH,
  orbX: EAST_X,
  orbY: HORIZON_Y
})

export function evaluateCelestialArc(progress: number, zenithY = ZENITH_Y): CelestialArcGeometry {
  const t = clamp(progress, 0, 1)
  if (t === 0 && zenithY === ZENITH_Y) {
    return INACTIVE_DEFAULT_ARC
  }
  const inv = 1 - t
  const controlY = 2 * zenithY - HORIZON_Y
  const fullArcPath =
    zenithY === ZENITH_Y
      ? DEFAULT_FULL_ARC_PATH
      : `M ${EAST_X} ${HORIZON_Y} Q ${CONTROL_X} ${controlY} ${WEST_X} ${HORIZON_Y}`
  const q0x = Math.round((inv * EAST_X + t * CONTROL_X) * 100) / 100
  const q0y = Math.round((inv * HORIZON_Y + t * controlY) * 100) / 100
  const orbX =
    Math.round((inv * inv * EAST_X + 2 * inv * t * CONTROL_X + t * t * WEST_X) * 100) / 100
  const orbY =
    Math.round((inv * inv * HORIZON_Y + 2 * inv * t * controlY + t * t * HORIZON_Y) * 100) / 100

  const traversedArcPath =
    t <= 0.002 ? TRAVERSED_START_PATH : `M ${EAST_X} ${HORIZON_Y} Q ${q0x} ${q0y} ${orbX} ${orbY}`

  return {
    viewBoxWidth: VIEWBOX_WIDTH,
    viewBoxHeight: VIEWBOX_HEIGHT,
    eastX: EAST_X,
    westX: WEST_X,
    horizonY: HORIZON_Y,
    zenithY,
    controlX: CONTROL_X,
    controlY,
    fullArcPath,
    traversedArcPath,
    orbX,
    orbY
  }
}

function computeScreenBrightLimbDeg(
  moonArc: CelestialArcGeometry,
  sunVisible: boolean,
  sunArc: CelestialArcGeometry,
  nightElapsedRatio: number,
  lunarCycle: number
): number {
  const targetX = sunVisible
    ? sunArc.orbX
    : WEST_X * (1 - nightElapsedRatio) + EAST_X * nightElapsedRatio
  const targetY = sunVisible
    ? sunArc.orbY
    : HORIZON_Y + 24 + 190 * Math.sin(Math.PI * clamp(nightElapsedRatio, 0, 1))

  const dx = targetX - moonArc.orbX
  const dy = targetY - moonArc.orbY
  if (dx * dx + dy * dy < 36) {
    return lunarCycle < 0.5 ? 0 : 180
  }
  return Math.round(Math.atan2(dy, dx) * RAD_TO_DEG * 100) / 100
}

function resolveCoVisibleZenithPair(
  sunPeakAlt: number,
  moonPeakAlt: number,
  coVisible: boolean
): { sunZenithY: number; moonZenithY: number } {
  if (!coVisible) {
    return { sunZenithY: ZENITH_Y, moonZenithY: ZENITH_Y }
  }
  const offset = Math.round(clamp(Math.abs(sunPeakAlt - moonPeakAlt) * 1.15, 24, 62))
  return sunPeakAlt >= moonPeakAlt
    ? { sunZenithY: ZENITH_Y, moonZenithY: ZENITH_Y + offset }
    : { sunZenithY: ZENITH_Y + offset, moonZenithY: ZENITH_Y }
}

function resolveSkyPhase(
  minuteOfDay: number,
  sunriseMinutes: number,
  sunsetMinutes: number,
  isDaytime: boolean
): SkyPhase {
  if (Math.abs(minuteOfDay - sunriseMinutes) <= 42) return 'dawn'
  if (Math.abs(minuteOfDay - sunsetMinutes) <= 42) return 'dusk'
  return isDaytime ? 'day' : 'night'
}

function roundTo(value: number, scale: number): number {
  return Math.round(value * scale) / scale
}

function buildOrbTrackBase(opts: {
  visible: boolean
  progress: number
  pos: HorizontalCelestialPosition
  window: TransitWindowResult
  rise: string | null
  set: string | null
  nextRise: string | null
  arc: CelestialArcGeometry
}): CelestialOrbTrack {
  return {
    visible: opts.visible,
    altitudeDeg: roundTo(opts.pos.altitudeDeg, 100),
    azimuthDeg: roundTo(opts.pos.azimuthDeg, 10),
    progress: roundTo(opts.progress, 10_000),
    altitude: opts.visible ? roundTo(Math.sin(opts.progress * Math.PI), 10_000) : 0,
    peakAltitudeDeg: roundTo(opts.window.peakAltitudeDeg, 10),
    riseTimeText: opts.rise,
    setTimeText: opts.set,
    nextRiseTimeText: opts.nextRise,
    arc: opts.arc
  }
}

const STATE_RING_SLOTS = 256
const STATE_RING_MASK = STATE_RING_SLOTS - 1

interface CelestialStateSlot {
  secondBucket: number
  tzOffset: number
  lat: number | undefined
  lon: number | undefined
  rise: string | undefined
  set: string | undefined
  off: number | undefined
  state: HomeCelestialState
}

const celestialStateRing = new Array<CelestialStateSlot | undefined>(STATE_RING_SLOTS)

function computeStateRingSlot(secondBucket: number): number {
  const minuteIdx = Math.floor(secondBucket / 60)
  return ((minuteIdx * 37 + (secondBucket - minuteIdx * 60) * 131) >>> 0) & STATE_RING_MASK
}

function lookupCelestialStateRing(
  secondBucket: number,
  tzOffset: number,
  location: CelestialLocationInput | undefined
): HomeCelestialState | undefined {
  const entry = celestialStateRing[computeStateRingSlot(secondBucket)]
  if (!entry || entry.secondBucket !== secondBucket || entry.tzOffset !== tzOffset) {
    return undefined
  }
  if (!location) {
    return entry.lat === undefined &&
      entry.lon === undefined &&
      entry.rise === undefined &&
      entry.set === undefined &&
      entry.off === undefined
      ? entry.state
      : undefined
  }
  return entry.lat === location.latitude &&
    entry.lon === location.longitude &&
    entry.rise === location.sunriseLocal &&
    entry.set === location.sunsetLocal &&
    entry.off === location.utcOffsetSeconds
    ? entry.state
    : undefined
}

function storeCelestialStateRing(
  secondBucket: number,
  tzOffset: number,
  location: CelestialLocationInput | undefined,
  state: HomeCelestialState
): void {
  celestialStateRing[computeStateRingSlot(secondBucket)] = {
    secondBucket,
    tzOffset,
    lat: location?.latitude,
    lon: location?.longitude,
    rise: location?.sunriseLocal,
    set: location?.sunsetLocal,
    off: location?.utcOffsetSeconds,
    state
  }
}

function formatEpochWithAlignedOffset(
  epochMs: number | null,
  refUtcMs: number,
  tzOffsetMinutesEast: number
): string | null {
  if (epochMs === null || !Number.isFinite(epochMs)) return null
  if (Math.abs(epochMs - refUtcMs) <= 14 * 3_600_000) {
    const localMinutes = Math.floor(epochMs / 60_000) + tzOffsetMinutesEast
    const mod = ((localMinutes % 1440) + 1440) % 1440
    return MINUTES_CLOCK_TABLE[mod]!
  }
  return formatEpochAsLocalClock(epochMs)
}

function epochToLocalMinuteWithAlignedOffset(
  epochMs: number | null,
  refUtcMs: number,
  tzOffsetMinutesEast: number
): number | null {
  if (epochMs === null || !Number.isFinite(epochMs)) return null
  if (Math.abs(epochMs - refUtcMs) <= 14 * 3_600_000) {
    const localMinutes = Math.floor(epochMs / 60_000) + tzOffsetMinutesEast
    return ((localMinutes % 1440) + 1440) % 1440
  }
  return epochToLocalMinuteOfDay(epochMs)
}

function resolveStateDayBoundsMinutes(
  now: Date,
  utcMs: number,
  coords: { latitude: number; longitude: number; tzOffsetMinutesEast: number },
  explicitDayBounds: { sunriseMinutes: number; sunsetMinutes: number } | null,
  sunWindow: TransitWindowResult
): { sunriseMinutes: number; sunsetMinutes: number } {
  if (explicitDayBounds) return explicitDayBounds
  const riseMin = epochToLocalMinuteWithAlignedOffset(
    sunWindow.riseMs ?? sunWindow.nextRiseMs,
    utcMs,
    coords.tzOffsetMinutesEast
  )
  const setMin = epochToLocalMinuteWithAlignedOffset(
    sunWindow.setMs ?? sunWindow.lastSetMs,
    utcMs,
    coords.tzOffsetMinutesEast
  )
  if (riseMin !== null && setMin !== null && setMin > riseMin + 30) {
    return { sunriseMinutes: riseMin, sunsetMinutes: setMin }
  }
  return computePolarFallbackSolarMinutes(now, coords)
}

function buildMoonLunarOrbTrack(params: {
  moonVisible: boolean
  moonRenderVisible: boolean
  moonProgress: number
  moonPos: HorizontalCelestialPosition
  moonWindow: TransitWindowResult
  moonArc: CelestialArcGeometry
  screenBrightLimbDeg: number
  utcMs: number
  tzOffsetMinutesEast: number
}): LunarOrbTrack {
  const { moonWindow, utcMs, tzOffsetMinutesEast } = params
  const nextRise =
    moonWindow.riseMs !== null && moonWindow.nextRiseMs === moonWindow.riseMs
      ? null
      : formatEpochWithAlignedOffset(moonWindow.nextRiseMs, utcMs, tzOffsetMinutesEast)
  const base = buildOrbTrackBase({
    visible: params.moonVisible,
    progress: params.moonProgress,
    pos: params.moonPos,
    window: moonWindow,
    rise: formatEpochWithAlignedOffset(moonWindow.riseMs, utcMs, tzOffsetMinutesEast),
    set: formatEpochWithAlignedOffset(moonWindow.setMs, utcMs, tzOffsetMinutesEast),
    nextRise,
    arc: params.moonArc
  })
  return {
    ...base,
    renderVisible: params.moonRenderVisible,
    screenBrightLimbDeg: params.screenBrightLimbDeg
  }
}

function assembleCelestialTracks(
  ephemeris: ReturnType<typeof computeCombinedSolarLunarEphemeris>,
  minuteOfDay: number,
  sunriseMinutes: number,
  sunsetMinutes: number,
  hasExplicit: boolean,
  utcMs: number,
  tzOffsetMinutesEast: number
): { sunTrack: CelestialOrbTrack; moonTrack: LunarOrbTrack; coVisible: boolean } {
  const sunVisible = hasExplicit
    ? minuteOfDay >= sunriseMinutes && minuteOfDay < sunsetMinutes
    : ephemeris.sunPos.aboveHorizon
  const daySpan = Math.max(1, sunsetMinutes - sunriseMinutes)
  const sunProgress = sunVisible
    ? hasExplicit
      ? clamp((minuteOfDay - sunriseMinutes) / daySpan, 0, 1)
      : ephemeris.sunWindow.progress
    : 0
  const moonVisible = ephemeris.moonPos.aboveHorizon
  const moonRenderVisible =
    moonVisible && ephemeris.lunarIllumination >= MIN_VISIBLE_LUNAR_ILLUMINATION
  const coVisible = sunVisible && moonRenderVisible
  const { sunZenithY, moonZenithY } = resolveCoVisibleZenithPair(
    ephemeris.sunWindow.peakAltitudeDeg,
    ephemeris.moonWindow.peakAltitudeDeg,
    coVisible
  )
  const sunArc = evaluateCelestialArc(sunProgress, sunZenithY)
  const moonProgress = moonVisible ? ephemeris.moonWindow.progress : 0
  const moonArc = evaluateCelestialArc(moonProgress, moonZenithY)
  const elapsedNight =
    minuteOfDay >= sunsetMinutes ? minuteOfDay - sunsetMinutes : 1440 - sunsetMinutes + minuteOfDay
  const screenBrightLimbDeg = computeScreenBrightLimbDeg(
    moonArc,
    sunVisible,
    sunArc,
    clamp(elapsedNight / Math.max(1, 1440 - daySpan), 0, 1),
    ephemeris.lunarCycle
  )
  const sunriseText = MINUTES_CLOCK_TABLE[((sunriseMinutes % 1440) + 1440) % 1440]!
  const sunsetText = MINUTES_CLOCK_TABLE[((sunsetMinutes % 1440) + 1440) % 1440]!
  const sunTrack = buildOrbTrackBase({
    visible: sunVisible,
    progress: sunProgress,
    pos: ephemeris.sunPos,
    window: ephemeris.sunWindow,
    rise: sunriseText,
    set: sunsetText,
    nextRise: sunriseText,
    arc: sunArc
  })
  const moonTrack = buildMoonLunarOrbTrack({
    moonVisible,
    moonRenderVisible,
    moonProgress,
    moonPos: ephemeris.moonPos,
    moonWindow: ephemeris.moonWindow,
    moonArc,
    screenBrightLimbDeg,
    utcMs,
    tzOffsetMinutesEast
  })
  return { sunTrack, moonTrack, coVisible }
}

export function computeHomeCelestialState(
  now: Date,
  location?: CelestialLocationInput
): HomeCelestialState {
  const utcMs = now.getTime()
  const tzOffsetMinutesEast = resolveTzOffsetMinutesEast(now, utcMs)
  const secondBucket = Math.floor(utcMs / 1_000)
  const cachedState = lookupCelestialStateRing(secondBucket, tzOffsetMinutesEast, location)
  if (cachedState) return cachedState

  const coords = resolveObserverCoordsWithOffset(tzOffsetMinutesEast, location)
  const explicitDayBounds = parseExplicitDayBounds(now, location, tzOffsetMinutesEast)
  const ephemeris = computeCombinedSolarLunarEphemeris(utcMs, coords.latitude, coords.longitude)
  const { sunriseMinutes, sunsetMinutes } = resolveStateDayBoundsMinutes(
    now,
    utcMs,
    coords,
    explicitDayBounds,
    ephemeris.sunWindow
  )
  const localSecondsOfDay = (((secondBucket + tzOffsetMinutesEast * 60) % 86_400) + 86_400) % 86_400
  const minuteOfDay = localSecondsOfDay / 60
  const { sunTrack, moonTrack, coVisible } = assembleCelestialTracks(
    ephemeris,
    minuteOfDay,
    sunriseMinutes,
    sunsetMinutes,
    explicitDayBounds !== null,
    utcMs,
    tzOffsetMinutesEast
  )

  const body: CelestialBodyKind = sunTrack.visible ? 'sun' : 'moon'
  const primaryTrack = sunTrack.visible ? sunTrack : moonTrack
  const computed: HomeCelestialState = {
    body,
    skyPhase: resolveSkyPhase(minuteOfDay, sunriseMinutes, sunsetMinutes, sunTrack.visible),
    coVisible,
    sun: sunTrack,
    moon: moonTrack,
    minuteOfDay: roundTo(minuteOfDay, 100),
    clockText: MINUTES_CLOCK_TABLE[Math.floor(minuteOfDay)]!,
    progress: primaryTrack.progress,
    altitude: primaryTrack.altitude,
    sunriseMinutes,
    sunsetMinutes,
    sunriseTimeText: sunTrack.riseTimeText!,
    sunsetTimeText: sunTrack.setTimeText!,
    lunarCycle: roundTo(ephemeris.lunarCycle, 10_000),
    lunarIllumination: roundTo(ephemeris.lunarIllumination, 1_000),
    lunarPhase: classifyLunarPhase(ephemeris.lunarCycle),
    arc: primaryTrack.arc
  }
  storeCelestialStateRing(secondBucket, tzOffsetMinutesEast, location, computed)
  return computed
}

export interface CelestialPalette {
  /** Full-viewport atmospheric sky gradient replacing flat background. */
  skyBackdropGradient: string
  /** Wide bottom-anchored horizon atmospheric glow. */
  horizonGlowGradient: string
  /** Localized atmospheric scattering glow centered on the sun/moon position. */
  skyWashGradient: string
  arcTrackStroke: string
  arcActiveStroke: string
  horizonDot: string
  cloudOpacity: number
  cloudCover: number
  starOpacity: number
  /** Sun horizon warmth [0..1] for limb darkening & corona expansion. */
  orbWarmth: number
  /** Cloud dimming multiplier [0.35..1] for sun/moon glow. */
  cloudDim: number
}

export function resolveCelestialPalette(
  state: HomeCelestialState,
  darkTheme: boolean,
  condition?: HomeWeatherCondition
): CelestialPalette {
  return buildContinuousCelestialPalette(state, darkTheme, condition)
}

export function formatWeatherConditionLabel(condition: HomeWeatherCondition): string {
  switch (condition) {
    case 'clear':
      return homeCopy.weatherClear
    case 'partly_cloudy':
      return homeCopy.weatherPartlyCloudy
    case 'cloudy':
      return homeCopy.weatherCloudy
    case 'fog':
      return homeCopy.weatherFog
    case 'drizzle':
      return homeCopy.weatherDrizzle
    case 'rain':
      return homeCopy.weatherRain
    case 'snow':
      return homeCopy.weatherSnow
    case 'thunderstorm':
      return homeCopy.weatherThunderstorm
  }
}

export function formatLunarPhaseLabel(phase: LunarPhaseKey): string {
  switch (phase) {
    case 'new_moon':
      return homeCopy.moonNew
    case 'waxing_crescent':
      return homeCopy.moonWaxingCrescent
    case 'first_quarter':
      return homeCopy.moonFirstQuarter
    case 'waxing_gibbous':
      return homeCopy.moonWaxingGibbous
    case 'full_moon':
      return homeCopy.moonFull
    case 'waning_gibbous':
      return homeCopy.moonWaningGibbous
    case 'last_quarter':
      return homeCopy.moonLastQuarter
    case 'waning_crescent':
      return homeCopy.moonWaningCrescent
  }
}
