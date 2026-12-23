import type { HomeWeatherCondition } from '../../../../../shared/homeWeatherTypes'
import type { CelestialPalette, HomeCelestialState } from './homeCelestial'

type Rgb = readonly [number, number, number]

interface SkyKeyframe {
  readonly hour: number
  readonly top: Rgb
  readonly mid: Rgb
  readonly hor: Rgb
  readonly stars: number
  readonly glowRgb: Rgb
  readonly glowAlpha: number
}

/**
 * 12-stop smoothstep sky timeline inspired by atmospheric scattering from deep night
 * through purple/gold dawn, clear zenith blue, warm amber dusk, and blue hour.
 */
const DARK_SKY_KEYS: readonly SkyKeyframe[] = [
  {
    hour: 0.0,
    top: [5, 9, 20],
    mid: [10, 18, 38],
    hor: [22, 33, 63],
    stars: 1.0,
    glowRgb: [90, 120, 200],
    glowAlpha: 0.24
  },
  {
    hour: 4.5,
    top: [6, 10, 24],
    mid: [12, 20, 44],
    hor: [26, 39, 72],
    stars: 1.0,
    glowRgb: [90, 120, 200],
    glowAlpha: 0.24
  },
  {
    hour: 5.8,
    top: [22, 32, 62],
    mid: [48, 54, 92],
    hor: [118, 78, 96],
    stars: 0.55,
    glowRgb: [255, 150, 110],
    glowAlpha: 0.48
  },
  {
    hour: 6.8,
    top: [36, 56, 98],
    mid: [82, 86, 122],
    hor: [188, 126, 86],
    stars: 0.14,
    glowRgb: [255, 170, 90],
    glowAlpha: 0.72
  },
  {
    hour: 8.2,
    top: [26, 56, 98],
    mid: [44, 78, 116],
    hor: [98, 110, 118],
    stars: 0,
    glowRgb: [255, 210, 140],
    glowAlpha: 0.42
  },
  {
    hour: 11.5,
    top: [16, 46, 86],
    mid: [28, 64, 104],
    hor: [46, 82, 112],
    stars: 0,
    glowRgb: [186, 224, 255],
    glowAlpha: 0.26
  },
  {
    hour: 15.0,
    top: [16, 44, 82],
    mid: [28, 60, 98],
    hor: [48, 78, 108],
    stars: 0,
    glowRgb: [210, 232, 250],
    glowAlpha: 0.26
  },
  {
    hour: 17.2,
    top: [36, 54, 88],
    mid: [78, 82, 112],
    hor: [168, 126, 92],
    stars: 0,
    glowRgb: [255, 190, 110],
    glowAlpha: 0.56
  },
  {
    hour: 18.4,
    top: [30, 38, 70],
    mid: [76, 62, 92],
    hor: [182, 102, 74],
    stars: 0.25,
    glowRgb: [255, 130, 80],
    glowAlpha: 0.74
  },
  {
    hour: 19.4,
    top: [16, 24, 52],
    mid: [38, 42, 76],
    hor: [98, 60, 82],
    stars: 0.72,
    glowRgb: [220, 110, 110],
    glowAlpha: 0.46
  },
  {
    hour: 20.6,
    top: [8, 15, 34],
    mid: [17, 26, 54],
    hor: [34, 48, 79],
    stars: 1.0,
    glowRgb: [90, 120, 200],
    glowAlpha: 0.28
  },
  {
    hour: 24.0,
    top: [5, 9, 20],
    mid: [10, 18, 38],
    hor: [22, 33, 63],
    stars: 1.0,
    glowRgb: [90, 120, 200],
    glowAlpha: 0.24
  }
]

const LIGHT_SKY_KEYS: readonly SkyKeyframe[] = [
  {
    hour: 0.0,
    top: [199, 210, 238],
    mid: [224, 231, 246],
    hor: [244, 247, 252],
    stars: 0.22,
    glowRgb: [129, 140, 248],
    glowAlpha: 0.2
  },
  {
    hour: 5.5,
    top: [204, 216, 242],
    mid: [232, 224, 238],
    hor: [252, 236, 226],
    stars: 0.08,
    glowRgb: [251, 146, 60],
    glowAlpha: 0.26
  },
  {
    hour: 6.8,
    top: [196, 220, 248],
    mid: [252, 230, 210],
    hor: [255, 244, 232],
    stars: 0,
    glowRgb: [251, 146, 60],
    glowAlpha: 0.36
  },
  {
    hour: 9.0,
    top: [182, 222, 252],
    mid: [218, 238, 252],
    hor: [248, 250, 252],
    stars: 0,
    glowRgb: [253, 224, 71],
    glowAlpha: 0.24
  },
  {
    hour: 14.5,
    top: [176, 218, 250],
    mid: [216, 236, 252],
    hor: [248, 250, 252],
    stars: 0,
    glowRgb: [253, 224, 71],
    glowAlpha: 0.22
  },
  {
    hour: 17.8,
    top: [198, 212, 244],
    mid: [248, 224, 222],
    hor: [255, 242, 234],
    stars: 0,
    glowRgb: [251, 146, 60],
    glowAlpha: 0.36
  },
  {
    hour: 19.6,
    top: [198, 208, 238],
    mid: [226, 228, 246],
    hor: [246, 248, 252],
    stars: 0.14,
    glowRgb: [129, 140, 248],
    glowAlpha: 0.22
  },
  {
    hour: 24.0,
    top: [199, 210, 238],
    mid: [224, 231, 246],
    hor: [244, 247, 252],
    stars: 0.22,
    glowRgb: [129, 140, 248],
    glowAlpha: 0.2
  }
]

export interface WeatherAtmosphereProfile {
  readonly cloudCover: number
  readonly dark: number
  readonly precipIntensity: number
}

const WEATHER_PROFILES: Record<HomeWeatherCondition, WeatherAtmosphereProfile> = {
  clear: { cloudCover: 0.08, dark: 0, precipIntensity: 0 },
  partly_cloudy: { cloudCover: 0.36, dark: 0.06, precipIntensity: 0 },
  cloudy: { cloudCover: 0.58, dark: 0.16, precipIntensity: 0 },
  fog: { cloudCover: 0.66, dark: 0.14, precipIntensity: 0 },
  drizzle: { cloudCover: 0.78, dark: 0.22, precipIntensity: 0.42 },
  rain: { cloudCover: 0.86, dark: 0.3, precipIntensity: 0.72 },
  thunderstorm: { cloudCover: 0.96, dark: 0.42, precipIntensity: 1.0 },
  snow: { cloudCover: 0.72, dark: 0.12, precipIntensity: 0.58 }
}

const DEFAULT_WEATHER_PROFILE: WeatherAtmosphereProfile = {
  cloudCover: 0.22,
  dark: 0,
  precipIntensity: 0
}

export function resolveWeatherAtmosphereProfile(
  condition?: HomeWeatherCondition
): WeatherAtmosphereProfile {
  return condition ? WEATHER_PROFILES[condition] : DEFAULT_WEATHER_PROFILE
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t)
  ]
}

function dimRgb(c: Rgb, factor: number): Rgb {
  return [Math.round(c[0] * factor), Math.round(c[1] * factor), Math.round(c[2] * factor)]
}

function rgbCss(c: Rgb): string {
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`
}

function rgbaCss(c: Rgb, a: number): string {
  return `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a.toFixed(3)})`
}

/**
 * Maps real local solar time onto the canonical 6.8h sunrise / 18.4h sunset
 * keyframe timeline so dawn and dusk colors always align with actual sunrise/sunset.
 */
export function normalizeSolarHour(
  minuteOfDay: number,
  sunriseMinutes: number,
  sunsetMinutes: number
): number {
  const m = ((minuteOfDay % 1440) + 1440) % 1440
  const canonRise = 6.8
  const canonSet = 18.4
  if (m >= sunriseMinutes && m <= sunsetMinutes) {
    const daySpan = Math.max(1, sunsetMinutes - sunriseMinutes)
    return canonRise + ((m - sunriseMinutes) / daySpan) * (canonSet - canonRise)
  }
  const nightSpan = Math.max(1, 1440 - (sunsetMinutes - sunriseMinutes))
  const elapsedNight = m > sunsetMinutes ? m - sunsetMinutes : m + (1440 - sunsetMinutes)
  const canonNightSpan = 24 - (canonSet - canonRise)
  return (canonSet + (elapsedNight / nightSpan) * canonNightSpan) % 24
}

function sampleSkyKeyframes(keys: readonly SkyKeyframe[], hour: number): SkyKeyframe {
  let idx = 0
  while (idx < keys.length - 2 && hour >= keys[idx + 1].hour) idx += 1
  const a = keys[idx]
  const b = keys[idx + 1]
  const t = clamp((hour - a.hour) / Math.max(0.001, b.hour - a.hour), 0, 1)
  const s = t * t * (3 - 2 * t)
  return {
    hour,
    top: mixRgb(a.top, b.top, s),
    mid: mixRgb(a.mid, b.mid, s),
    hor: mixRgb(a.hor, b.hor, s),
    stars: a.stars + (b.stars - a.stars) * s,
    glowRgb: mixRgb(a.glowRgb, b.glowRgb, s),
    glowAlpha: a.glowAlpha + (b.glowAlpha - a.glowAlpha) * s
  }
}

type OrbArcColors = Pick<
  CelestialPalette,
  | 'arcTrackStroke'
  | 'arcActiveStroke'
  | 'orbCore'
  | 'orbCoreInner'
  | 'orbHalo'
  | 'orbCorona'
  | 'orbRim'
  | 'horizonDot'
>

function resolveSunOrbColors(warmth: number, cloudDim: number, darkTheme: boolean): OrbArcColors {
  const isWarm = warmth > 0.55
  const warmRgb: Rgb = isWarm ? [255, 156, 86] : [255, 214, 112]
  return {
    arcTrackStroke: darkTheme ? 'rgba(255, 255, 255, 0.16)' : 'rgba(51, 65, 85, 0.14)',
    arcActiveStroke: darkTheme ? rgbaCss(warmRgb, 0.58) : 'rgba(217, 119, 6, 0.42)',
    orbCore: isWarm ? '#ffc480' : '#fff1bc',
    orbCoreInner: '#fffef4',
    orbHalo: rgbaCss(warmRgb, 0.54 * cloudDim),
    orbCorona: rgbaCss(warmRgb, 0.28 * cloudDim),
    orbRim: isWarm ? '#ff8c42' : '#f5b942',
    horizonDot: rgbaCss(warmRgb, darkTheme ? 0.58 : 0.48)
  }
}

function resolveMoonOrbColors(cloudDim: number, darkTheme: boolean): OrbArcColors {
  return {
    arcTrackStroke: darkTheme ? 'rgba(255, 255, 255, 0.16)' : 'rgba(51, 65, 85, 0.14)',
    arcActiveStroke: darkTheme ? 'rgba(205, 222, 255, 0.5)' : 'rgba(79, 70, 229, 0.36)',
    orbCore: darkTheme ? '#e9eef7' : '#475569',
    orbCoreInner: darkTheme ? '#ffffff' : '#94a3b8',
    orbHalo: rgbaCss([205, 222, 255], (darkTheme ? 0.38 : 0.24) * cloudDim),
    orbCorona: rgbaCss([165, 195, 255], (darkTheme ? 0.18 : 0.14) * cloudDim),
    orbRim: darkTheme ? '#a9b8d0' : '#334155',
    horizonDot: darkTheme ? 'rgba(186, 206, 255, 0.46)' : 'rgba(79, 70, 229, 0.4)'
  }
}

function resolveWashGradient(
  state: HomeCelestialState,
  warmth: number,
  cloudDim: number,
  darkTheme: boolean
): string {
  const xPct = Math.round((state.arc.orbX / state.arc.viewBoxWidth) * 100)
  const yPct = Math.round(clamp((state.arc.orbY / state.arc.viewBoxHeight) * 52, 6, 44))
  const isSun = state.body === 'sun'
  const sunRgb: Rgb = warmth > 0.55 ? [255, 156, 86] : [255, 214, 112]
  const moonRgb: Rgb = darkTheme ? [175, 198, 255] : [115, 130, 245]
  const washRgb = isSun ? sunRgb : moonRgb
  const baseAlpha = isSun ? (darkTheme ? 0.24 : 0.32) : darkTheme ? 0.2 : 0.16
  const alpha = baseAlpha * cloudDim
  return `radial-gradient(ellipse 68% 48% at ${xPct}% ${yPct}%, ${rgbaCss(washRgb, alpha)} 0%, ${rgbaCss(washRgb, alpha * 0.36)} 40%, ${rgbaCss(washRgb, 0)} 74%)`
}

export function buildContinuousCelestialPalette(
  state: HomeCelestialState,
  darkTheme: boolean,
  condition?: HomeWeatherCondition
): CelestialPalette {
  const profile = resolveWeatherAtmosphereProfile(condition)
  const solarHour = normalizeSolarHour(state.minuteOfDay, state.sunriseMinutes, state.sunsetMinutes)
  const sample = sampleSkyKeyframes(darkTheme ? DARK_SKY_KEYS : LIGHT_SKY_KEYS, solarHour)
  const dimFactor = darkTheme ? 1 - profile.dark : 1 - profile.dark * 0.22
  const top = dimRgb(sample.top, dimFactor)
  const mid = dimRgb(sample.mid, dimFactor)
  const hor = dimRgb(sample.hor, dimFactor)

  const isSun = state.body === 'sun'
  const warmth = isSun ? clamp(1 - Math.sin(Math.PI * state.progress), 0, 1) : 0
  const cloudDim = clamp(1 - profile.cloudCover * 0.55, 0.35, 1)
  const orbColors = isSun
    ? resolveSunOrbColors(warmth, cloudDim, darkTheme)
    : resolveMoonOrbColors(cloudDim, darkTheme)

  const cloudBase = mixRgb(hor, [255, 255, 255], darkTheme ? 0.42 : 0.84)
  const cloudSub = mixRgb(mid, [255, 255, 255], darkTheme ? 0.28 : 0.64)
  const baseFloor = darkTheme ? rgbCss(top) : '#f8fafc'

  return {
    skyBackdropGradient: `linear-gradient(180deg, ${rgbCss(top)} 0%, ${rgbCss(mid)} 46%, ${rgbCss(hor)} 82%, ${baseFloor} 122%)`,
    horizonGlowGradient: `radial-gradient(ellipse at center, ${rgbaCss(sample.glowRgb, sample.glowAlpha * cloudDim)} 0%, ${rgbaCss(sample.glowRgb, 0)} 62%)`,
    skyWashGradient: resolveWashGradient(state, warmth, cloudDim, darkTheme),
    ...orbColors,
    cloudTintPrimary: rgbaCss(cloudBase, darkTheme ? 0.56 : 0.88),
    cloudTintSecondary: rgbaCss(cloudSub, darkTheme ? 0.38 : 0.68),
    cloudOpacity: clamp((darkTheme ? 0.52 : 0.68) + profile.cloudCover * 0.34, 0.45, 0.94),
    cloudCover: profile.cloudCover,
    starOpacity: clamp(sample.stars * (1 - profile.cloudCover * 0.92), 0, 1),
    orbWarmth: warmth,
    cloudDim
  }
}

export interface NightStarSpec {
  readonly leftPct: number
  readonly topPct: number
  readonly sizePx: number
  readonly delaySec: number
  readonly durationSec: number
}

export interface NightPlanetSpec {
  readonly leftPct: number
  readonly topPct: number
  readonly sizePx: number
  readonly color: string
  readonly delaySec: number
  readonly durationSec: number
  readonly ringed?: boolean
}

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

export const STATIC_NIGHT_STARS: readonly NightStarSpec[] = (() => {
  const rand = createSeededRng(20261223)
  const stars: NightStarSpec[] = []
  for (let i = 0; i < 145; i += 1) {
    const r = rand()
    const sizePx = r < 0.12 ? 2.6 : r < 0.42 ? 1.8 : 1.15
    stars.push({
      leftPct: Number((rand() * 98 + 1).toFixed(2)),
      topPct: Number((rand() * 70 + 1).toFixed(2)),
      sizePx,
      delaySec: Number((rand() * 3.4).toFixed(2)),
      durationSec: Number((2.1 + rand() * 2.7).toFixed(2))
    })
  }
  return stars
})()

export const NIGHT_SKY_PLANETS: readonly NightPlanetSpec[] = [
  { leftPct: 11, topPct: 14, sizePx: 5.2, color: '#ffd9a0', delaySec: 0.4, durationSec: 3.4 },
  { leftPct: 24, topPct: 22, sizePx: 4.4, color: '#ffb59e', delaySec: 1.7, durationSec: 4.2 },
  {
    leftPct: 39,
    topPct: 12,
    sizePx: 6.2,
    color: '#ffe0b5',
    delaySec: 0.9,
    durationSec: 4.8,
    ringed: true
  },
  { leftPct: 55, topPct: 16, sizePx: 4.8, color: '#bcd6ff', delaySec: 2.3, durationSec: 3.6 },
  { leftPct: 68, topPct: 24, sizePx: 4.6, color: '#d9c8ff', delaySec: 1.1, durationSec: 4.5 },
  { leftPct: 81, topPct: 15, sizePx: 5.4, color: '#a8e6cf', delaySec: 2.9, durationSec: 3.9 },
  { leftPct: 91, topPct: 28, sizePx: 4.3, color: '#f6c6d8', delaySec: 0.6, durationSec: 5.1 },
  { leftPct: 18, topPct: 44, sizePx: 4.1, color: '#bcd6ff', delaySec: 2.1, durationSec: 4.0 },
  { leftPct: 74, topPct: 41, sizePx: 4.5, color: '#ffd9a0', delaySec: 3.2, durationSec: 4.6 }
]

export const LUNAR_CRATER_SPECS: ReadonlyArray<readonly [number, number, number]> = [
  [30, 26, 16],
  [52, 48, 12],
  [40, 63, 9],
  [65, 31, 8],
  [24, 52, 7],
  [56, 70, 6]
]
