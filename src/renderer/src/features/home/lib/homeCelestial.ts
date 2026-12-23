import type { HomeWeatherCondition } from '../../../../../shared/homeWeatherTypes'
import { homeCopy } from './homeCopy'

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
  const start = new Date(date.getFullYear(), 0, 1)
  const current = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  return Math.floor((current.getTime() - start.getTime()) / 86_400_000) + 1
}

export function computeSolarEventsMinutes(
  date: Date,
  location?: CelestialLocationInput
): { sunriseMinutes: number; sunsetMinutes: number } {
  const todayPrefix = formatLocalDatePrefix(date)
  const apiSunrise = parseMatchingLocalIsoMinutes(location?.sunriseLocal, todayPrefix)
  const apiSunset = parseMatchingLocalIsoMinutes(location?.sunsetLocal, todayPrefix)
  if (apiSunrise !== null && apiSunset !== null && apiSunset > apiSunrise + 30) {
    return { sunriseMinutes: apiSunrise, sunsetMinutes: apiSunset }
  }

  const tzOffsetMinutesEast = -date.getTimezoneOffset()
  const fallbackLongitude = clamp(tzOffsetMinutesEast / 4, -180, 180)
  const latitude =
    typeof location?.latitude === 'number' && Number.isFinite(location.latitude)
      ? clamp(location.latitude, -65.5, 65.5)
      : 35
  const longitude =
    typeof location?.longitude === 'number' && Number.isFinite(location.longitude)
      ? clamp(location.longitude, -180, 180)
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

  const fullArcPath = `M ${EAST_X} ${HORIZON_Y} Q ${CONTROL_X} ${CONTROL_Y} ${WEST_X} ${HORIZON_Y}`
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
    fullArcPath,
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
  /** Localized atmospheric scattering glow centered on the sun/moon position. */
  skyWashGradient: string
  arcTrackStroke: string
  arcActiveStroke: string
  orbCore: string
  orbCoreInner: string
  orbHalo: string
  orbCorona: string
  orbRim: string
  horizonDot: string
  cloudTintPrimary: string
  cloudTintSecondary: string
  cloudOpacity: number
  starOpacity: number
}

function overcastFactor(condition?: HomeWeatherCondition): number {
  if (condition === 'rain' || condition === 'thunderstorm' || condition === 'cloudy') return 0.68
  if (condition === 'fog' || condition === 'snow' || condition === 'drizzle') return 0.82
  return 1
}

function isHeavyWeather(condition?: HomeWeatherCondition): boolean {
  return (
    condition === 'rain' ||
    condition === 'thunderstorm' ||
    condition === 'cloudy' ||
    condition === 'fog'
  )
}

function resolveOrbViewportCoords(state: HomeCelestialState): { xPct: number; yPct: number } {
  const xPct = Math.round((state.arc.orbX / state.arc.viewBoxWidth) * 100)
  const yPct = Math.round(clamp((state.arc.orbY / state.arc.viewBoxHeight) * 52, 6, 44))
  return { xPct, yPct }
}

interface TwilightPaletteInput {
  isDawn: boolean
  isSun: boolean
  xPct: number
  yPct: number
  damping: number
  heavy: boolean
}

function resolveDarkTwilightOrb(
  isDawn: boolean,
  isSun: boolean
): Pick<CelestialPalette, 'orbCore' | 'orbCoreInner' | 'orbHalo' | 'orbCorona' | 'orbRim'> {
  if (!isSun) {
    return {
      orbCore: '#e2e8f0',
      orbCoreInner: '#ffffff',
      orbHalo: 'rgba(165, 180, 252, 0.34)',
      orbCorona: 'rgba(148, 163, 184, 0.18)',
      orbRim: '#cbd5e1'
    }
  }
  return {
    orbCore: isDawn ? '#fde68a' : '#fed7aa',
    orbCoreInner: '#fffbeb',
    orbHalo: 'rgba(251, 146, 60, 0.48)',
    orbCorona: 'rgba(253, 186, 116, 0.24)',
    orbRim: '#fb923c'
  }
}

function resolveDarkTwilightPalette(input: TwilightPaletteInput): CelestialPalette {
  const { isDawn, isSun, xPct, yPct, damping, heavy } = input
  const zenith = isDawn ? '#0c1629' : '#121329'
  const mid = heavy ? '#1b2234' : isDawn ? '#1d2842' : '#251e3b'
  const horizon = heavy ? '#2b2630' : isDawn ? '#3d2b38' : '#402436'
  const glowRgb = isDawn ? '251, 146, 60' : '244, 114, 182'
  return {
    skyBackdropGradient: `linear-gradient(180deg, ${zenith} 0%, ${mid} 44%, ${horizon} 78%, #0d1118 100%)`,
    skyWashGradient: `radial-gradient(ellipse 68% 48% at ${xPct}% ${yPct}%, rgba(${glowRgb}, ${(0.26 * damping).toFixed(3)}) 0%, rgba(251, 191, 36, ${(0.09 * damping).toFixed(3)}) 38%, rgba(13, 17, 24, 0) 74%)`,
    arcTrackStroke: 'rgba(253, 186, 116, 0.14)',
    arcActiveStroke: isDawn ? 'rgba(251, 146, 60, 0.45)' : 'rgba(249, 115, 22, 0.45)',
    ...resolveDarkTwilightOrb(isDawn, isSun),
    horizonDot: 'rgba(251, 146, 60, 0.55)',
    cloudTintPrimary: isDawn ? 'rgba(253, 186, 116, 0.22)' : 'rgba(244, 114, 182, 0.18)',
    cloudTintSecondary: 'rgba(148, 163, 184, 0.14)',
    cloudOpacity: heavy ? 0.92 : 0.72,
    starOpacity: (isDawn ? 0.24 : 0.34) * damping
  }
}

function resolveLightTwilightPalette(input: TwilightPaletteInput): CelestialPalette {
  const { isDawn, isSun, xPct, yPct, damping, heavy } = input
  const zenith = isDawn ? '#dbeafe' : '#e0e7ff'
  const mid = heavy ? '#e2e8f0' : isDawn ? '#ffedd5' : '#fce7f3'
  return {
    skyBackdropGradient: `linear-gradient(180deg, ${zenith} 0%, ${mid} 48%, #f8fafc 100%)`,
    skyWashGradient: `radial-gradient(ellipse 68% 48% at ${xPct}% ${yPct}%, rgba(251, 146, 60, ${(0.28 * damping).toFixed(3)}) 0%, rgba(253, 186, 116, ${(0.12 * damping).toFixed(3)}) 42%, rgba(255, 255, 255, 0) 76%)`,
    arcTrackStroke: 'rgba(234, 88, 12, 0.14)',
    arcActiveStroke: 'rgba(234, 88, 12, 0.38)',
    orbCore: isSun ? '#fb923c' : '#64748b',
    orbCoreInner: isSun ? '#fff7ed' : '#f1f5f9',
    orbHalo: isSun ? 'rgba(251, 146, 60, 0.38)' : 'rgba(100, 116, 139, 0.22)',
    orbCorona: isSun ? 'rgba(253, 186, 116, 0.22)' : 'rgba(148, 163, 184, 0.15)',
    orbRim: isSun ? '#ea580c' : '#475569',
    horizonDot: 'rgba(234, 88, 12, 0.45)',
    cloudTintPrimary: 'rgba(255, 255, 255, 0.76)',
    cloudTintSecondary: isDawn ? 'rgba(254, 215, 170, 0.48)' : 'rgba(251, 207, 232, 0.42)',
    cloudOpacity: heavy ? 0.92 : 0.78,
    starOpacity: 0
  }
}

function resolveTwilightPalette(
  state: HomeCelestialState,
  darkTheme: boolean,
  damping: number,
  heavy: boolean
): CelestialPalette {
  const { xPct, yPct } = resolveOrbViewportCoords(state)
  const input: TwilightPaletteInput = {
    isDawn: state.skyPhase === 'dawn',
    isSun: state.body === 'sun',
    xPct,
    yPct,
    damping,
    heavy
  }
  return darkTheme ? resolveDarkTwilightPalette(input) : resolveLightTwilightPalette(input)
}

function resolveDayPalette(
  state: HomeCelestialState,
  darkTheme: boolean,
  damping: number,
  heavy: boolean
): CelestialPalette {
  const { xPct, yPct } = resolveOrbViewportCoords(state)
  if (darkTheme) {
    const zenith = heavy ? '#111927' : '#0c1c34'
    const mid = heavy ? '#182230' : '#132842'
    const lower = '#0d121a'
    return {
      skyBackdropGradient: `linear-gradient(180deg, ${zenith} 0%, ${mid} 46%, ${lower} 100%)`,
      skyWashGradient: `radial-gradient(ellipse 68% 50% at ${xPct}% ${yPct}%, rgba(250, 204, 21, ${(0.2 * damping).toFixed(3)}) 0%, rgba(56, 189, 248, ${(0.12 * damping).toFixed(3)}) 42%, rgba(13, 18, 26, 0) 76%)`,
      arcTrackStroke: 'rgba(253, 224, 71, 0.12)',
      arcActiveStroke: 'rgba(250, 204, 21, 0.42)',
      orbCore: '#fde047',
      orbCoreInner: '#fffbeb',
      orbHalo: 'rgba(250, 204, 21, 0.46)',
      orbCorona: 'rgba(253, 224, 71, 0.22)',
      orbRim: '#f59e0b',
      horizonDot: 'rgba(250, 204, 21, 0.46)',
      cloudTintPrimary: 'rgba(226, 232, 240, 0.16)',
      cloudTintSecondary: 'rgba(148, 163, 184, 0.1)',
      cloudOpacity: heavy ? 0.92 : 0.68,
      starOpacity: 0
    }
  }
  const zenith = heavy ? '#cbd5e1' : '#bae6fd'
  const mid = heavy ? '#e2e8f0' : '#e0f2fe'
  const bottom = '#f8fafc'
  return {
    skyBackdropGradient: `linear-gradient(180deg, ${zenith} 0%, ${mid} 46%, ${bottom} 100%)`,
    skyWashGradient: `radial-gradient(ellipse 68% 50% at ${xPct}% ${yPct}%, rgba(253, 224, 71, ${(0.34 * damping).toFixed(3)}) 0%, rgba(56, 189, 248, ${(0.14 * damping).toFixed(3)}) 42%, rgba(248, 250, 252, 0) 76%)`,
    arcTrackStroke: 'rgba(202, 138, 4, 0.14)',
    arcActiveStroke: 'rgba(217, 119, 6, 0.36)',
    orbCore: '#fbbf24',
    orbCoreInner: '#fffbeb',
    orbHalo: 'rgba(251, 191, 36, 0.42)',
    orbCorona: 'rgba(253, 224, 71, 0.24)',
    orbRim: '#d97706',
    horizonDot: 'rgba(217, 119, 6, 0.42)',
    cloudTintPrimary: 'rgba(255, 255, 255, 0.86)',
    cloudTintSecondary: 'rgba(226, 232, 240, 0.62)',
    cloudOpacity: heavy ? 0.95 : 0.82,
    starOpacity: 0
  }
}

function resolveNightPalette(
  state: HomeCelestialState,
  darkTheme: boolean,
  damping: number,
  heavy: boolean
): CelestialPalette {
  const { xPct, yPct } = resolveOrbViewportCoords(state)
  if (darkTheme) {
    const zenith = heavy ? '#0a101b' : '#060c1a'
    const mid = heavy ? '#121b2b' : '#0d192e'
    const lower = '#0b0f16'
    return {
      skyBackdropGradient: `linear-gradient(180deg, ${zenith} 0%, ${mid} 48%, ${lower} 100%)`,
      skyWashGradient: `radial-gradient(ellipse 66% 48% at ${xPct}% ${yPct}%, rgba(165, 180, 252, ${(0.2 * damping).toFixed(3)}) 0%, rgba(56, 189, 248, ${(0.075 * damping).toFixed(3)}) 42%, rgba(11, 15, 22, 0) 76%)`,
      arcTrackStroke: 'rgba(148, 163, 184, 0.12)',
      arcActiveStroke: 'rgba(165, 180, 252, 0.36)',
      orbCore: '#e2e8f0',
      orbCoreInner: '#f8fafc',
      orbHalo: 'rgba(165, 180, 252, 0.38)',
      orbCorona: 'rgba(199, 210, 254, 0.18)',
      orbRim: '#cbd5e1',
      horizonDot: 'rgba(165, 180, 252, 0.42)',
      cloudTintPrimary: 'rgba(148, 163, 184, 0.14)',
      cloudTintSecondary: 'rgba(99, 102, 241, 0.1)',
      cloudOpacity: heavy ? 0.9 : 0.65,
      starOpacity: 0.84 * damping
    }
  }
  const zenith = heavy ? '#cbd5e1' : '#c7d2fe'
  const mid = heavy ? '#e2e8f0' : '#e0e7ff'
  const bottom = '#f8fafc'
  return {
    skyBackdropGradient: `linear-gradient(180deg, ${zenith} 0%, ${mid} 46%, ${bottom} 100%)`,
    skyWashGradient: `radial-gradient(ellipse 66% 48% at ${xPct}% ${yPct}%, rgba(99, 102, 241, ${(0.18 * damping).toFixed(3)}) 0%, rgba(56, 189, 248, ${(0.08 * damping).toFixed(3)}) 44%, rgba(248, 250, 252, 0) 76%)`,
    arcTrackStroke: 'rgba(71, 85, 105, 0.14)',
    arcActiveStroke: 'rgba(79, 70, 229, 0.34)',
    orbCore: '#475569',
    orbCoreInner: '#94a3b8',
    orbHalo: 'rgba(99, 102, 241, 0.24)',
    orbCorona: 'rgba(129, 140, 248, 0.14)',
    orbRim: '#334155',
    horizonDot: 'rgba(79, 70, 229, 0.4)',
    cloudTintPrimary: 'rgba(255, 255, 255, 0.72)',
    cloudTintSecondary: 'rgba(199, 210, 254, 0.42)',
    cloudOpacity: heavy ? 0.88 : 0.72,
    starOpacity: 0.22 * damping
  }
}

export function resolveCelestialPalette(
  state: HomeCelestialState,
  darkTheme: boolean,
  condition?: HomeWeatherCondition
): CelestialPalette {
  const damping = overcastFactor(condition)
  const heavy = isHeavyWeather(condition)
  if (state.skyPhase === 'dawn' || state.skyPhase === 'dusk') {
    return resolveTwilightPalette(state, darkTheme, damping, heavy)
  }
  if (state.skyPhase === 'day') {
    return resolveDayPalette(state, darkTheme, damping, heavy)
  }
  return resolveNightPalette(state, darkTheme, damping, heavy)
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
