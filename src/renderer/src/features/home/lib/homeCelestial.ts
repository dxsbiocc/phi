import type { HomeWeatherCondition } from '../../../../../shared/homeWeatherTypes'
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

export interface HomeCelestialState {
  body: CelestialBodyKind
  skyPhase: SkyPhase
  /** Local minutes elapsed since midnight in [0, 1440). */
  minuteOfDay: number
  /** Local wall clock string (HH:mm). */
  clockText: string
  /** Normalized East -> West progress in [0, 1]. 0 = East horizon, 0.5 = Zenith, 1 = West horizon. */
  progress: number
  /** Normalized altitude above horizon in [0, 1]. */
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
const NEW_MOON_EPOCH_MS = Date.UTC(2000, 0, 6, 18, 14, 0)
const SYNODIC_MONTH_MS = 29.530588853 * 86_400_000

const VIEWBOX_WIDTH = 1440
const VIEWBOX_HEIGHT = 460
const EAST_X = 88
const WEST_X = 1352
const HORIZON_Y = 336
const ZENITH_Y = 78
const CONTROL_X = (EAST_X + WEST_X) / 2
const CONTROL_Y = 2 * ZENITH_Y - HORIZON_Y
const FULL_ARC_PATH = `M ${EAST_X} ${HORIZON_Y} Q ${CONTROL_X} ${CONTROL_Y} ${WEST_X} ${HORIZON_Y}`

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

export function formatMinutesAsClock(totalMinutes: number): string {
  const normalized = ((Math.round(totalMinutes) % 1440) + 1440) % 1440
  const hours = Math.floor(normalized / 60)
  const minutes = normalized % 60
  return `${pad2(hours)}:${pad2(minutes)}`
}

function formatLocalDatePrefix(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function parseMatchingLocalIsoMinutes(
  isoLocal: string | undefined,
  todayPrefix: string
): number | null {
  if (!isoLocal || !isoLocal.startsWith(todayPrefix)) return null
  const match = /^(\d{2}):(\d{2})/.exec(isoLocal.slice(todayPrefix.length + 1))
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null
  return hours * 60 + minutes
}

function dayOfYearLocal(date: Date): number {
  const year = date.getFullYear()
  const startUtc = Date.UTC(year, 0, 1)
  const currentUtc = Date.UTC(year, date.getMonth(), date.getDate())
  return Math.floor((currentUtc - startUtc) / 86_400_000) + 1
}

function circularLongitudeDiffDeg(a: number, b: number): number {
  const diff = ((((a - b) % 360) + 540) % 360) - 180
  return Math.abs(diff)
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

export function computeSolarEventsMinutes(
  date: Date,
  location?: CelestialLocationInput
): { sunriseMinutes: number; sunsetMinutes: number } {
  const tzOffsetMinutesEast = -date.getTimezoneOffset()
  const todayPrefix = formatLocalDatePrefix(date)
  if (!hasUtcOffsetMismatch(location, tzOffsetMinutesEast)) {
    const apiSunrise = parseMatchingLocalIsoMinutes(location?.sunriseLocal, todayPrefix)
    const apiSunset = parseMatchingLocalIsoMinutes(location?.sunsetLocal, todayPrefix)
    if (apiSunrise !== null && apiSunset !== null && apiSunset > apiSunrise + 30) {
      return { sunriseMinutes: apiSunrise, sunsetMinutes: apiSunset }
    }
  }

  const alignedLocation = isLocationAlignedWithLocalTimezone(location, tzOffsetMinutesEast)
    ? location
    : undefined

  const fallbackLongitude = clamp(tzOffsetMinutesEast / 4, -180, 180)
  const latitude =
    typeof alignedLocation?.latitude === 'number' && Number.isFinite(alignedLocation.latitude)
      ? clamp(alignedLocation.latitude, -65.5, 65.5)
      : 35
  const longitude =
    typeof alignedLocation?.longitude === 'number' && Number.isFinite(alignedLocation.longitude)
      ? clamp(alignedLocation.longitude, -180, 180)
      : fallbackLongitude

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

  const latRad = latitude * DEG_TO_RAD
  const zenithCos = Math.cos(90.833 * DEG_TO_RAD)
  const rawCosH =
    (zenithCos - Math.sin(latRad) * Math.sin(decl)) /
    Math.max(1e-6, Math.cos(latRad) * Math.cos(decl))
  const hourAngleDeg = Math.acos(clamp(rawCosH, -0.995, 0.995)) * RAD_TO_DEG
  const solarNoonLocalMinutes = 720 - 4 * longitude - eqTime + tzOffsetMinutesEast
  const halfDayMinutes = 4 * hourAngleDeg

  return {
    sunriseMinutes: clamp(Math.round(solarNoonLocalMinutes - halfDayMinutes), 90, 630),
    sunsetMinutes: clamp(Math.round(solarNoonLocalMinutes + halfDayMinutes), 810, 1350)
  }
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
  for (const entry of LUNAR_PHASE_THRESHOLDS) {
    if (c < entry.max) return entry.phase
  }
  return 'new_moon'
}

export function buildMoonPhaseSvgPath(r: number, cycle: number): string {
  const c = ((cycle % 1) + 1) % 1
  const illumination = 0.5 * (1 - Math.cos(2 * Math.PI * c))
  if (illumination <= 0.015) return ''
  if (illumination >= 0.985) {
    return `M 0 ${-r} A ${r} ${r} 0 1 1 0 ${r} A ${r} ${r} 0 1 1 0 ${-r} Z`
  }

  const waxing = c < 0.5
  const rx = Math.max(0.01, Math.abs(Math.cos(2 * Math.PI * c)) * r)
  const rStr = r.toFixed(2)
  const rxStr = rx.toFixed(2)
  const limbSweep = waxing ? 1 : 0
  const terminatorSweep = waxing ? (c < 0.25 ? 0 : 1) : c < 0.75 ? 0 : 1
  return `M 0 -${rStr} A ${rStr} ${rStr} 0 0 ${limbSweep} 0 ${rStr} A ${rxStr} ${rStr} 0 0 ${terminatorSweep} 0 -${rStr} Z`
}

export function evaluateCelestialArc(progress: number): CelestialArcGeometry {
  const t = clamp(progress, 0, 1)
  const inv = 1 - t
  const q0x = inv * EAST_X + t * CONTROL_X
  const q0y = inv * HORIZON_Y + t * CONTROL_Y
  const orbX = inv * inv * EAST_X + 2 * inv * t * CONTROL_X + t * t * WEST_X
  const orbY = inv * inv * HORIZON_Y + 2 * inv * t * CONTROL_Y + t * t * HORIZON_Y

  const traversedArcPath =
    t <= 0.002
      ? `M ${EAST_X} ${HORIZON_Y}`
      : `M ${EAST_X} ${HORIZON_Y} Q ${q0x.toFixed(2)} ${q0y.toFixed(2)} ${orbX.toFixed(2)} ${orbY.toFixed(2)}`

  return {
    viewBoxWidth: VIEWBOX_WIDTH,
    viewBoxHeight: VIEWBOX_HEIGHT,
    eastX: EAST_X,
    westX: WEST_X,
    horizonY: HORIZON_Y,
    zenithY: ZENITH_Y,
    controlX: CONTROL_X,
    controlY: CONTROL_Y,
    fullArcPath: FULL_ARC_PATH,
    traversedArcPath,
    orbX: Number(orbX.toFixed(2)),
    orbY: Number(orbY.toFixed(2))
  }
}

export function computeHomeCelestialState(
  now: Date,
  location?: CelestialLocationInput
): HomeCelestialState {
  const { sunriseMinutes, sunsetMinutes } = computeSolarEventsMinutes(now, location)
  const minuteOfDay = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60
  const isDaytime = minuteOfDay >= sunriseMinutes && minuteOfDay < sunsetMinutes

  const body: CelestialBodyKind = isDaytime ? 'sun' : 'moon'
  const daySpan = Math.max(1, sunsetMinutes - sunriseMinutes)
  const nightSpan = Math.max(1, 1440 - daySpan)
  const elapsedNight =
    minuteOfDay >= sunsetMinutes ? minuteOfDay - sunsetMinutes : 1440 - sunsetMinutes + minuteOfDay
  const progress = isDaytime
    ? clamp((minuteOfDay - sunriseMinutes) / daySpan, 0, 1)
    : clamp(elapsedNight / nightSpan, 0, 1)

  const skyPhase: SkyPhase =
    Math.abs(minuteOfDay - sunriseMinutes) <= 42
      ? 'dawn'
      : Math.abs(minuteOfDay - sunsetMinutes) <= 42
        ? 'dusk'
        : isDaytime
          ? 'day'
          : 'night'

  const elapsedSinceEpoch = now.getTime() - NEW_MOON_EPOCH_MS
  const lunarCycle =
    (((elapsedSinceEpoch % SYNODIC_MONTH_MS) + SYNODIC_MONTH_MS) % SYNODIC_MONTH_MS) /
    SYNODIC_MONTH_MS

  return {
    body,
    skyPhase,
    minuteOfDay: Number(minuteOfDay.toFixed(2)),
    clockText: formatMinutesAsClock(Math.floor(minuteOfDay)),
    progress: Number(progress.toFixed(4)),
    altitude: Number(Math.sin(progress * Math.PI).toFixed(4)),
    sunriseMinutes,
    sunsetMinutes,
    sunriseTimeText: formatMinutesAsClock(sunriseMinutes),
    sunsetTimeText: formatMinutesAsClock(sunsetMinutes),
    lunarCycle: Number(lunarCycle.toFixed(4)),
    lunarIllumination: Number((0.5 * (1 - Math.cos(2 * Math.PI * lunarCycle))).toFixed(3)),
    lunarPhase: classifyLunarPhase(lunarCycle),
    arc: evaluateCelestialArc(progress)
  }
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
