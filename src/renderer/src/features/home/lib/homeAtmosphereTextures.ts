import type { HomeWeatherCondition } from '../../../../../shared/homeWeatherTypes'
import type { CelestialPalette } from './homeCelestial'

export interface CloudClumpSpec {
  readonly id: string
  readonly shapeIndex: number
  readonly seed: number
  readonly top: string
  readonly width: string
  readonly height: string
  readonly driftDurationSec: number
  readonly driftDelaySec: number
  readonly morphDurationSec: number
  readonly morphDelaySec: number
  readonly minCover: number
}

export const CLOUD_CLUMP_SPECS: readonly CloudClumpSpec[] = [
  {
    id: 'clump-cumulus-west',
    shapeIndex: 0,
    seed: 13,
    top: '4%',
    width: '28vw',
    height: '132px',
    driftDurationSec: 28,
    driftDelaySec: -7,
    morphDurationSec: 17,
    morphDelaySec: -3,
    minCover: 0.25
  },
  {
    id: 'clump-ridge-east',
    shapeIndex: 1,
    seed: 29,
    top: '13%',
    width: '34vw',
    height: '148px',
    driftDurationSec: 36,
    driftDelaySec: -22,
    morphDurationSec: 21,
    morphDelaySec: -11,
    minCover: 0.25
  },
  {
    id: 'clump-tuft-high',
    shapeIndex: 2,
    seed: 47,
    top: '2%',
    width: '24vw',
    height: '116px',
    driftDurationSec: 23,
    driftDelaySec: -15,
    morphDurationSec: 14,
    morphDelaySec: -6,
    minCover: 0.35
  },
  {
    id: 'clump-strato-mid',
    shapeIndex: 3,
    seed: 61,
    top: '21%',
    width: '38vw',
    height: '154px',
    driftDurationSec: 42,
    driftDelaySec: -31,
    morphDurationSec: 24,
    morphDelaySec: -16,
    minCover: 0.5
  },
  {
    id: 'clump-billow-center',
    shapeIndex: 4,
    seed: 83,
    top: '9%',
    width: '31vw',
    height: '142px',
    driftDurationSec: 31,
    driftDelaySec: -4,
    morphDurationSec: 19,
    morphDelaySec: -8,
    minCover: 0.55
  },
  {
    id: 'clump-deck-lower',
    shapeIndex: 1,
    seed: 97,
    top: '26%',
    width: '36vw',
    height: '146px',
    driftDurationSec: 25,
    driftDelaySec: -18,
    morphDurationSec: 16,
    morphDelaySec: -12,
    minCover: 0.72
  },
  {
    id: 'clump-storm-anvil',
    shapeIndex: 3,
    seed: 113,
    top: '16%',
    width: '40vw',
    height: '164px',
    driftDurationSec: 20,
    driftDelaySec: -10,
    morphDurationSec: 13,
    morphDelaySec: -5,
    minCover: 0.8
  }
]

/** Five distinct asymmetric cloud lobe geometries [cx, cy, rx, ry] inside a 420x200 viewBox. */
const CLOUD_SHAPE_LOBES: ReadonlyArray<ReadonlyArray<readonly [number, number, number, number]>> = [
  [
    [135, 118, 68, 36],
    [195, 86, 72, 48],
    [268, 108, 66, 38],
    [212, 128, 114, 28]
  ],
  [
    [108, 122, 58, 30],
    [168, 96, 66, 40],
    [246, 88, 70, 44],
    [314, 118, 56, 32],
    [214, 130, 132, 26]
  ],
  [
    [148, 108, 56, 38],
    [216, 82, 62, 46],
    [274, 112, 52, 32],
    [208, 126, 94, 24]
  ],
  [
    [96, 124, 56, 26],
    [158, 106, 72, 34],
    [234, 102, 78, 36],
    [312, 116, 64, 30],
    [210, 132, 148, 24]
  ],
  [
    [126, 110, 60, 42],
    [194, 78, 74, 50],
    [262, 102, 60, 38],
    [308, 124, 44, 24],
    [202, 130, 118, 26]
  ]
]

export type CloudTintTone = 'night' | 'warm' | 'day' | 'overcast' | 'storm'

const CLOUD_TONE_STOPS: Record<CloudTintTone, readonly [string, string, string]> = {
  night: ['rgba(206,220,242,0.82)', 'rgba(154,174,206,0.62)', 'rgba(92,112,148,0.34)'],
  warm: ['rgba(255,236,214,0.92)', 'rgba(244,194,162,0.74)', 'rgba(168,124,132,0.42)'],
  day: ['rgba(255,255,255,0.96)', 'rgba(232,242,252,0.82)', 'rgba(184,202,226,0.52)'],
  overcast: ['rgba(214,224,236,0.92)', 'rgba(174,188,206,0.82)', 'rgba(128,144,166,0.62)'],
  storm: ['rgba(156,172,196,0.86)', 'rgba(104,120,148,0.76)', 'rgba(54,66,92,0.60)']
}

const OVERCAST_CLOUD_CONDITIONS = new Set<HomeWeatherCondition>([
  'cloudy',
  'fog',
  'drizzle',
  'rain'
])

export function resolveCloudTintTone(
  palette: CelestialPalette,
  darkTheme: boolean,
  condition?: HomeWeatherCondition
): CloudTintTone {
  if (condition === 'thunderstorm') return 'storm'
  if (darkTheme && (condition === 'rain' || condition === 'drizzle')) return 'storm'
  if (condition && OVERCAST_CLOUD_CONDITIONS.has(condition)) return 'overcast'
  if (palette.orbWarmth > 0.45 && palette.cloudDim > 0.5) return 'warm'
  return darkTheme && palette.starOpacity > 0.15 ? 'night' : 'day'
}

const CLOUD_SPRITE_CACHE = new Map<string, string>()
const FOG_SHEET_CACHE = new Map<string, string>()

/**
 * Generates and caches an organic, tattered-edge cloud clump sprite using fractal
 * displacement over asymmetric lobes (bounded cache: at most 28 entries per session).
 */
export function buildSculptedCloudSprite(
  shapeIndex: number,
  seed: number,
  tone: CloudTintTone
): string {
  const key = `${shapeIndex}|${seed}|${tone}`
  const cached = CLOUD_SPRITE_CACHE.get(key)
  if (cached) return cached
  const lobes = CLOUD_SHAPE_LOBES[shapeIndex % CLOUD_SHAPE_LOBES.length]
  const [topStop, midStop, baseStop] = CLOUD_TONE_STOPS[tone]
  const ellipses = lobes
    .map(([cx, cy, rx, ry]) => `<ellipse cx='${cx}' cy='${cy}' rx='${rx}' ry='${ry}'/>`)
    .join('')
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 420 200'>` +
    `<defs><linearGradient id='g' x1='0' y1='0' x2='0' y2='1'>` +
    `<stop offset='0%' stop-color='${topStop}'/><stop offset='56%' stop-color='${midStop}'/>` +
    `<stop offset='100%' stop-color='${baseStop}'/></linearGradient>` +
    `<filter id='c' x='-20%' y='-20%' width='140%' height='140%'>` +
    `<feTurbulence type='fractalNoise' baseFrequency='0.022' numOctaves='4' seed='${seed}' result='n'/>` +
    `<feDisplacementMap in='SourceGraphic' in2='n' scale='34' xChannelSelector='R' yChannelSelector='G' result='d'/>` +
    `<feGaussianBlur in='d' stdDeviation='4.2'/></filter></defs>` +
    `<g fill='url(%23g)' filter='url(%23c)'>${ellipses}</g></svg>`
  const uri = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
  CLOUD_SPRITE_CACHE.set(key, uri)
  return uri
}

export interface FogStratumSpec {
  readonly id: string
  readonly top?: string
  readonly bottom?: string
  readonly height: string
  readonly durationSec: number
  readonly delaySec: number
  readonly seed: number
  readonly freqX: number
  readonly freqY: number
  readonly darkOpacity: number
  readonly lightOpacity: number
  readonly groundHugging?: boolean
}

/** Broad, diffuse, low-frequency atmospheric mist sheets scrolling seamlessly in parallax. */
export const FOG_MIST_STRATA: readonly FogStratumSpec[] = [
  {
    id: 'fog-upper-veil',
    top: '8%',
    height: '56%',
    durationSec: 44,
    delaySec: -10,
    seed: 19,
    freqX: 0.0032,
    freqY: 0.012,
    darkOpacity: 0.42,
    lightOpacity: 0.56
  },
  {
    id: 'fog-mid-sheet',
    top: '26%',
    height: '62%',
    durationSec: 29,
    delaySec: -15,
    seed: 7,
    freqX: 0.004,
    freqY: 0.015,
    darkOpacity: 0.58,
    lightOpacity: 0.7
  },
  {
    id: 'fog-ground-blanket',
    bottom: '0%',
    height: '58%',
    durationSec: 20,
    delaySec: -6,
    seed: 31,
    freqX: 0.0036,
    freqY: 0.011,
    darkOpacity: 0.76,
    lightOpacity: 0.86,
    groundHugging: true
  }
]

/** Generates and caches a seamlessly stitched, broad diffuse mist sheet texture. */
export function buildDiffuseFogSheetBg(
  seed: number,
  freqX: number,
  freqY: number,
  darkTheme: boolean
): string {
  const key = `${seed}|${freqX}|${freqY}|${darkTheme ? 1 : 0}`
  const cached = FOG_SHEET_CACHE.get(key)
  if (cached) return cached
  const rgb = darkTheme ? '0.80  0 0 0 0 0.87  0 0 0 0 0.96' : '1  0 0 0 0 1  0 0 0 0 1'
  const alphaCurve = darkTheme ? '1.18 0 0 0 -0.34' : '1.26 0 0 0 -0.30'
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='640' height='260'>` +
    `<filter id='f'><feTurbulence type='fractalNoise' baseFrequency='${freqX} ${freqY}' numOctaves='3' seed='${seed}' stitchTiles='stitch'/>` +
    `<feColorMatrix values='0 0 0 0 ${rgb}  ${alphaCurve}'/></filter>` +
    `<rect width='640' height='260' filter='url(%23f)'/></svg>`
  const uri = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
  FOG_SHEET_CACHE.set(key, uri)
  return uri
}

export const FILM_GRAIN_BG =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120'%3E%3Cfilter id='n'%3E%3CfeTurbulence baseFrequency='0.85' numOctaves='2'/%3E%3C/filter%3E%3Crect width='120' height='120' filter='url(%23n)' opacity='0.55'/%3E%3C/svg%3E\")"

export const SUN_GRANULATION_BG =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='g'%3E%3CfeTurbulence baseFrequency='0.55' numOctaves='3' seed='7'/%3E%3CfeColorMatrix values='0 0 0 0 1  0 0 0 0 0.72  0 0 0 0 0.3  0 0 0 0.58 0'/%3E%3C/filter%3E%3Crect width='160' height='160' filter='url(%23g)'/%3E%3C/svg%3E\")"

export const MOON_REGOLITH_BG =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='m'%3E%3CfeTurbulence baseFrequency='0.045' numOctaves='4' seed='11'/%3E%3CfeColorMatrix values='0 0 0 0 0.52  0 0 0 0 0.58  0 0 0 0 0.72  0 0 0 0.56 0'/%3E%3C/filter%3E%3Crect width='160' height='160' filter='url(%23m)'/%3E%3C/svg%3E\")"

export const FOG_LAYER_MASK_MID =
  'linear-gradient(180deg, transparent 0%, rgba(0,0,0,0.85) 30%, rgba(0,0,0,0.92) 70%, transparent 100%)'

export const FOG_LAYER_MASK_GROUND =
  'linear-gradient(180deg, transparent 0%, rgba(0,0,0,0.68) 34%, rgba(0,0,0,1) 100%)'

/**
 * Unhashed global keyframes for GPU-composited organic cloud drift &
 * gather/disperse breathing, and seamless diffuse fog parallax.
 */
export const BACKDROP_GLOBAL_KEYFRAMES = `
@keyframes phiHomeCloudDrift {
  0% { transform: translate3d(-44vw, 0, 0); }
  100% { transform: translate3d(114vw, 0, 0); }
}
@keyframes phiHomeCloudGather {
  0%, 100% { opacity: 0.34; transform: scale(0.92, 0.94); }
  45% { opacity: 0.96; transform: scale(1.07, 1.05); }
  72% { opacity: 0.74; transform: scale(1.01, 0.99); }
}
@keyframes phiHomeFogScroll {
  0% { transform: translate3d(-50%, 0, 0); }
  100% { transform: translate3d(0%, 0, 0); }
}
`

export interface CelestialBodyVisualStyle {
  coronaSize: number
  coronaBg: string
  surfaceBg: string
  shadeBg: string
  boxShadow: string
  opacity: number
}

export function buildSunSurfaceStyles(warmth: number, cloudDim: number): CelestialBodyVisualStyle {
  const isWarm = warmth > 0.55
  const veiled = cloudDim < 0.45
  const glowStrength = cloudDim * (0.35 + 0.65 * cloudDim)
  const coronaSize = Math.round(190 + 110 * cloudDim + warmth * 130 * cloudDim)
  if (veiled) {
    return {
      coronaSize,
      coronaBg: `radial-gradient(circle, rgba(226, 232, 240, ${(0.34 * glowStrength).toFixed(3)}) 0%, rgba(203, 213, 225, ${(0.14 * glowStrength).toFixed(3)}) 42%, transparent 68%)`,
      surfaceBg: 'radial-gradient(circle at 44% 42%, #f8fafc 0%, #e2e8f0 56%, #cbd5e1 100%)',
      shadeBg:
        'radial-gradient(circle at 50% 50%, transparent 52%, rgba(100, 116, 139, 0.24) 100%)',
      boxShadow: `0 0 20px 4px rgba(226, 232, 240, ${(0.55 * glowStrength).toFixed(3)})`,
      opacity: Math.max(0.14, 0.14 + 0.86 * cloudDim)
    }
  }
  return {
    coronaSize,
    coronaBg: `radial-gradient(circle, rgba(255, ${isWarm ? 160 : 215}, 100, ${(0.5 * glowStrength).toFixed(3)}) 0%, rgba(255, ${isWarm ? 120 : 190}, 70, ${(0.22 * glowStrength).toFixed(3)}) 38%, transparent 68%)`,
    surfaceBg: [
      `radial-gradient(circle at 50% 50%, rgba(255, 255, 255, 0) 48%, rgba(255, ${isWarm ? 110 : 170}, 60, 0.58) 86%, rgba(255, ${isWarm ? 80 : 140}, 40, 0.92) 100%)`,
      SUN_GRANULATION_BG,
      `radial-gradient(circle at 42% 40%, #fffef4, ${isWarm ? '#ffc98a' : '#fff3c4'} 54%, ${isWarm ? '#ff9a52' : '#ffd76e'} 100%)`
    ].join(', '),
    shadeBg: 'radial-gradient(circle at 50% 50%, transparent 58%, rgba(180, 70, 10, 0.34) 100%)',
    boxShadow: `0 0 26px 6px rgba(255, ${isWarm ? 150 : 210}, 90, ${(0.8 * glowStrength).toFixed(3)})`,
    opacity: Math.max(0.14, 0.14 + 0.86 * cloudDim)
  }
}

export function buildMoonSurfaceStyles(
  cloudDim: number,
  darkTheme: boolean,
  options?: { illumination?: number; daytimeSky?: boolean }
): CelestialBodyVisualStyle {
  const illumination = Math.min(1, Math.max(0.05, options?.illumination ?? 1))
  const daytimeSky = options?.daytimeSky === true
  const phaseGlow = 0.28 + 0.72 * illumination
  const glowStrength = cloudDim * (0.4 + 0.6 * cloudDim) * phaseGlow

  if (daytimeSky) {
    return {
      coronaSize: Math.round(108 + 34 * cloudDim * phaseGlow),
      coronaBg: darkTheme
        ? `radial-gradient(circle, rgba(226, 236, 255, ${(0.18 * glowStrength).toFixed(3)}) 0%, rgba(190, 210, 255, 0) 64%)`
        : `radial-gradient(circle, rgba(255, 255, 255, ${(0.24 * glowStrength).toFixed(3)}) 0%, rgba(255, 255, 255, 0) 62%)`,
      surfaceBg: [
        MOON_REGOLITH_BG,
        darkTheme
          ? 'radial-gradient(circle at 42% 38%, #f8fbff 0%, #dce6f7 58%, #b9cae4 100%)'
          : 'radial-gradient(circle at 42% 38%, #ffffff 0%, #f1f5fb 62%, #dbe4f0 100%)'
      ].join(', '),
      shadeBg:
        'radial-gradient(circle at 50% 50%, transparent 56%, rgba(148, 163, 184, 0.22) 100%)',
      boxShadow: 'none',
      opacity: Math.max(0.18, (darkTheme ? 0.64 : 0.76) * cloudDim)
    }
  }

  return {
    coronaSize: Math.round(150 + 80 * cloudDim * phaseGlow),
    coronaBg: darkTheme
      ? `radial-gradient(circle, rgba(205, 222, 255, ${(0.36 * glowStrength).toFixed(3)}) 0%, rgba(160, 190, 255, ${(0.14 * glowStrength).toFixed(3)}) 42%, transparent 68%)`
      : `radial-gradient(circle, rgba(148, 163, 210, ${(0.26 * glowStrength).toFixed(3)}) 0%, rgba(148, 163, 210, 0) 68%)`,
    surfaceBg: [
      MOON_REGOLITH_BG,
      'radial-gradient(circle at 38% 34%, #ffffff 0%, #e9eef7 52%, #c9d4e6 82%, #9eb0cb 100%)'
    ].join(', '),
    shadeBg: 'radial-gradient(circle at 50% 50%, transparent 58%, rgba(24, 38, 70, 0.38) 100%)',
    boxShadow: darkTheme
      ? `0 0 ${Math.round(14 + 10 * phaseGlow)}px ${Math.round(2 + 3 * phaseGlow)}px rgba(205, 222, 255, ${(0.48 * glowStrength).toFixed(3)})`
      : `0 0 14px 2px rgba(100, 116, 139, ${(0.28 * glowStrength).toFixed(3)})`,
    opacity: Math.max(0.24, 0.24 + 0.76 * cloudDim)
  }
}
