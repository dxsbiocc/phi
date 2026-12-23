import { memo, useMemo } from 'react'
import { Box } from '@mui/material'
import { alpha, useTheme } from '@mui/material/styles'
import type { HomeWeatherCondition } from '../../../../../shared/homeWeatherTypes'
import { useUiLanguage } from '../../../lib/i18n'
import { useHomeCelestialState, useHomeWeather } from '../hooks/useHomeWeather'
import {
  buildMoonPhaseSvgPath,
  resolveCelestialPalette,
  type CelestialArcGeometry,
  type CelestialPalette,
  type HomeCelestialState
} from '../lib/homeCelestial'
import { homeCopy } from '../lib/homeCopy'

const ORB_RADIUS = 24
const MOON_RADIUS = 23

const STATIC_STARS: ReadonlyArray<{
  x: number
  y: number
  r: number
  o: number
  twinkle?: boolean
}> = [
  { x: 96, y: 58, r: 1.3, o: 0.72 },
  { x: 162, y: 122, r: 0.9, o: 0.48 },
  { x: 214, y: 44, r: 1.5, o: 0.85, twinkle: true },
  { x: 288, y: 96, r: 1.0, o: 0.56 },
  { x: 342, y: 36, r: 1.2, o: 0.74 },
  { x: 406, y: 138, r: 0.85, o: 0.42 },
  { x: 468, y: 64, r: 1.35, o: 0.78 },
  { x: 526, y: 28, r: 1.1, o: 0.68 },
  { x: 590, y: 112, r: 0.95, o: 0.52 },
  { x: 654, y: 48, r: 1.65, o: 0.9, twinkle: true },
  { x: 718, y: 84, r: 0.9, o: 0.48 },
  { x: 782, y: 32, r: 1.25, o: 0.76 },
  { x: 846, y: 118, r: 1.0, o: 0.54 },
  { x: 912, y: 54, r: 1.45, o: 0.82, twinkle: true },
  { x: 976, y: 92, r: 0.85, o: 0.46 },
  { x: 1038, y: 38, r: 1.2, o: 0.72 },
  { x: 1104, y: 126, r: 0.95, o: 0.5 },
  { x: 1168, y: 62, r: 1.4, o: 0.8 },
  { x: 1236, y: 42, r: 1.55, o: 0.88, twinkle: true },
  { x: 1304, y: 106, r: 1.0, o: 0.58 },
  { x: 1368, y: 56, r: 1.15, o: 0.66 },
  { x: 132, y: 214, r: 0.85, o: 0.36 },
  { x: 256, y: 184, r: 1.05, o: 0.44 },
  { x: 378, y: 226, r: 0.8, o: 0.34 },
  { x: 504, y: 174, r: 0.95, o: 0.42 },
  { x: 684, y: 158, r: 0.85, o: 0.38 },
  { x: 896, y: 166, r: 0.9, o: 0.4 },
  { x: 1068, y: 196, r: 1.05, o: 0.44 },
  { x: 1208, y: 178, r: 0.85, o: 0.38 },
  { x: 1338, y: 222, r: 0.8, o: 0.34 }
]

const CLOUD_CONDITIONS = new Set<HomeWeatherCondition>([
  'partly_cloudy',
  'cloudy',
  'drizzle',
  'rain',
  'thunderstorm',
  'snow',
  'fog'
])
const RAIN_CONDITIONS = new Set<HomeWeatherCondition>(['drizzle', 'rain', 'thunderstorm'])

interface CloudBankSpec {
  id: string
  top: string
  left: string
  width: string
  height: string
  durationSec: number
  heavyOnly?: boolean
}

/**
 * Soft multi-stop radial-gradient cloud banks (zero expensive `filter: blur()` passes,
 * cutting GPU offscreen blur texture memory & fill-rate ~10x while staying silky smooth).
 */
const VOLUMETRIC_CLOUDS: ReadonlyArray<CloudBankSpec> = [
  { id: 'bank-west-high', top: '4%', left: '-10%', width: '50%', height: '240px', durationSec: 46 },
  { id: 'bank-east-mid', top: '10%', left: '54%', width: '54%', height: '260px', durationSec: 54 },
  {
    id: 'bank-center-veil',
    top: '0%',
    left: '20%',
    width: '60%',
    height: '220px',
    durationSec: 62,
    heavyOnly: true
  },
  {
    id: 'bank-horizon-drift',
    top: '22%',
    left: '6%',
    width: '84%',
    height: '210px',
    durationSec: 68,
    heavyOnly: true
  }
]

function VolumetricCloudBanks({
  condition,
  palette,
  prefersReducedMotion
}: {
  condition: HomeWeatherCondition
  palette: CelestialPalette
  prefersReducedMotion: boolean
}): React.JSX.Element {
  const isPartly = condition === 'partly_cloudy'
  const banks = isPartly ? VOLUMETRIC_CLOUDS.filter((b) => !b.heavyOnly) : VOLUMETRIC_CLOUDS
  const cloudGradient = [
    `radial-gradient(ellipse 46% 52% at 32% 54%, ${palette.cloudTintPrimary} 0%, transparent 74%)`,
    `radial-gradient(ellipse 50% 54% at 64% 48%, ${palette.cloudTintSecondary} 0%, transparent 76%)`,
    `radial-gradient(ellipse 68% 42% at 50% 64%, ${palette.cloudTintPrimary} 0%, transparent 80%)`
  ].join(', ')

  return (
    <Box
      aria-hidden="true"
      sx={{
        position: 'absolute',
        inset: 0,
        overflow: 'hidden',
        pointerEvents: 'none',
        opacity: isPartly ? palette.cloudOpacity * 0.72 : palette.cloudOpacity
      }}
    >
      {banks.map((bank, idx) => (
        <Box
          key={bank.id}
          sx={{
            position: 'absolute',
            top: bank.top,
            left: bank.left,
            width: bank.width,
            height: bank.height,
            background: cloudGradient,
            willChange: prefersReducedMotion ? 'auto' : 'transform',
            animation: prefersReducedMotion
              ? 'none'
              : `${idx % 2 === 0 ? 'phiHomeCloudDriftA' : 'phiHomeCloudDriftB'} ${bank.durationSec}s ease-in-out infinite alternate`
          }}
        />
      ))}
    </Box>
  )
}

function AmbientPrecipitationOverlay({
  condition,
  darkTheme,
  prefersReducedMotion
}: {
  condition?: HomeWeatherCondition
  darkTheme: boolean
  prefersReducedMotion: boolean
}): React.JSX.Element | null {
  if (
    !condition ||
    condition === 'clear' ||
    condition === 'partly_cloudy' ||
    condition === 'cloudy'
  ) {
    return null
  }

  if (RAIN_CONDITIONS.has(condition)) {
    const dropColor = darkTheme ? 'rgba(147, 197, 253, 0.22)' : 'rgba(2, 132, 199, 0.18)'
    return (
      <Box
        aria-hidden="true"
        sx={{
          position: 'absolute',
          inset: '-48px -24px',
          pointerEvents: 'none',
          opacity: condition === 'drizzle' ? 0.5 : 0.75,
          backgroundImage: `repeating-linear-gradient(104deg, transparent 0px, transparent 34px, ${dropColor} 34px, ${dropColor} 35px, transparent 35px, transparent 86px)`,
          backgroundSize: '120px 120px',
          maskImage:
            'linear-gradient(180deg, rgba(0,0,0,0.8) 0%, rgba(0,0,0,0.35) 58%, transparent 92%)',
          willChange: prefersReducedMotion ? 'auto' : 'transform',
          animation: prefersReducedMotion ? 'none' : 'phiHomePrecipDrift 1.8s linear infinite'
        }}
      />
    )
  }

  if (condition === 'snow') {
    const flakeColor = darkTheme ? 'rgba(241, 245, 249, 0.44)' : 'rgba(100, 116, 139, 0.28)'
    return (
      <Box
        aria-hidden="true"
        sx={{
          position: 'absolute',
          inset: '-56px -24px',
          pointerEvents: 'none',
          opacity: 0.72,
          backgroundImage: `radial-gradient(circle at 18% 22%, ${flakeColor} 1.4px, transparent 2px), radial-gradient(circle at 72% 64%, ${flakeColor} 1.1px, transparent 1.8px), radial-gradient(circle at 46% 86%, ${flakeColor} 1.3px, transparent 2px)`,
          backgroundSize: '110px 110px',
          maskImage:
            'linear-gradient(180deg, rgba(0,0,0,0.85) 0%, rgba(0,0,0,0.4) 64%, transparent 95%)',
          willChange: prefersReducedMotion ? 'auto' : 'transform',
          animation: prefersReducedMotion ? 'none' : 'phiHomeSnowDrift 9s linear infinite'
        }}
      />
    )
  }

  const mistColor = darkTheme ? 'rgba(203, 213, 225, 0.1)' : 'rgba(255, 255, 255, 0.52)'
  return (
    <Box
      aria-hidden="true"
      sx={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        background: `linear-gradient(180deg, transparent 18%, ${mistColor} 56%, transparent 92%)`
      }}
    />
  )
}

function CelestialOrb({
  celestial,
  palette,
  darkTheme,
  moonLitPath
}: {
  celestial: HomeCelestialState
  palette: CelestialPalette
  darkTheme: boolean
  moonLitPath: string
}): React.JSX.Element {
  const { arc } = celestial
  return (
    <g data-phi-celestial-orb={celestial.body} transform={`translate(${arc.orbX}, ${arc.orbY})`}>
      {celestial.body === 'sun' ? (
        <g>
          <circle cx="0" cy="0" r="148" fill="url(#phi-celestial-orb-scatter)" />
          <circle cx="0" cy="0" r="68" fill="url(#phi-celestial-orb-halo)" />
          <circle cx="0" cy="0" r={ORB_RADIUS} fill="url(#phi-celestial-sun-disc)" />
        </g>
      ) : (
        <g>
          <circle cx="0" cy="0" r="124" fill="url(#phi-celestial-orb-scatter)" />
          <circle cx="0" cy="0" r="52" fill="url(#phi-celestial-orb-halo)" />
          <g transform="rotate(-14)">
            <circle
              cx="0"
              cy="0"
              r={MOON_RADIUS}
              fill={darkTheme ? 'rgba(15, 23, 42, 0.72)' : 'rgba(203, 213, 225, 0.56)'}
              stroke={alpha(palette.orbRim, 0.28)}
              strokeWidth="0.9"
            />
            {moonLitPath ? (
              <>
                <path d={moonLitPath} fill="url(#phi-celestial-moon-disc)" />
                <g clipPath="url(#phi-celestial-moon-lit-clip)" opacity={darkTheme ? 0.14 : 0.18}>
                  <ellipse cx="-5.5" cy="-5" rx="6.2" ry="4.8" fill="#64748b" />
                  <ellipse cx="6.2" cy="3.5" rx="5.4" ry="6.2" fill="#475569" />
                  <circle cx="-2.4" cy="8.5" r="3.4" fill="#64748b" />
                  <circle cx="5.2" cy="-8.2" r="2.8" fill="#64748b" />
                </g>
              </>
            ) : null}
          </g>
        </g>
      )}
    </g>
  )
}

function HorizonGuides({
  arc,
  palette,
  darkTheme
}: {
  arc: CelestialArcGeometry
  palette: CelestialPalette
  darkTheme: boolean
}): React.JSX.Element {
  const labelColor = darkTheme ? 'rgba(148, 163, 184, 0.44)' : 'rgba(71, 85, 105, 0.46)'
  const horizonStroke = darkTheme ? 'rgba(148, 163, 184, 0.07)' : 'rgba(71, 85, 105, 0.08)'
  const textStyle = { letterSpacing: '0.08em', userSelect: 'none' } as const

  return (
    <g>
      <line
        x1={arc.eastX - 24}
        y1={arc.horizonY}
        x2={arc.westX + 24}
        y2={arc.horizonY}
        stroke={horizonStroke}
        strokeWidth="1"
        strokeDasharray="3 8"
      />
      <path
        d={arc.fullArcPath}
        fill="none"
        stroke={palette.arcTrackStroke}
        strokeWidth="1.15"
        strokeDasharray="4 8"
        strokeLinecap="round"
      />
      <path
        d={arc.traversedArcPath}
        fill="none"
        stroke="url(#phi-celestial-active-arc)"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <circle cx={arc.eastX} cy={arc.horizonY} r="2.6" fill={palette.horizonDot} />
      <text
        x={arc.eastX - 22}
        y={arc.horizonY + 4}
        textAnchor="middle"
        fill={labelColor}
        fontSize="11.5"
        fontWeight="500"
        style={textStyle}
      >
        {homeCopy.eastShort}
      </text>
      <circle
        cx={arc.westX}
        cy={arc.horizonY}
        r="2.6"
        fill={palette.arcTrackStroke}
        stroke={palette.horizonDot}
        strokeWidth="1"
      />
      <text
        x={arc.westX + 22}
        y={arc.horizonY + 4}
        textAnchor="middle"
        fill={labelColor}
        fontSize="11.5"
        fontWeight="500"
        style={textStyle}
      >
        {homeCopy.westShort}
      </text>
    </g>
  )
}

function CelestialArcDefs({
  palette,
  moonLitPath
}: {
  palette: CelestialPalette
  moonLitPath: string
}): React.JSX.Element {
  return (
    <defs>
      <radialGradient id="phi-celestial-orb-scatter" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor={palette.orbCorona} stopOpacity="0.9" />
        <stop offset="46%" stopColor={palette.orbCorona} stopOpacity="0.28" />
        <stop offset="100%" stopColor={palette.orbCorona} stopOpacity="0" />
      </radialGradient>
      <radialGradient id="phi-celestial-orb-halo" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor={palette.orbHalo} stopOpacity="0.92" />
        <stop offset="52%" stopColor={palette.orbHalo} stopOpacity="0.24" />
        <stop offset="100%" stopColor={palette.orbHalo} stopOpacity="0" />
      </radialGradient>
      <radialGradient id="phi-celestial-sun-disc" cx="42%" cy="38%" r="62%">
        <stop offset="0%" stopColor={palette.orbCoreInner} />
        <stop offset="68%" stopColor={palette.orbCore} />
        <stop offset="100%" stopColor={palette.orbRim} />
      </radialGradient>
      <radialGradient id="phi-celestial-moon-disc" cx="38%" cy="35%" r="68%">
        <stop offset="0%" stopColor={palette.orbCoreInner} />
        <stop offset="76%" stopColor={palette.orbCore} />
        <stop offset="100%" stopColor={palette.orbRim} />
      </radialGradient>
      {moonLitPath ? (
        <clipPath id="phi-celestial-moon-lit-clip">
          <path d={moonLitPath} />
        </clipPath>
      ) : null}
      <linearGradient id="phi-celestial-active-arc" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stopColor={palette.arcActiveStroke} stopOpacity="0.12" />
        <stop offset="100%" stopColor={palette.arcActiveStroke} stopOpacity="0.82" />
      </linearGradient>
    </defs>
  )
}

function CelestialArcSvg({
  celestial,
  palette,
  darkTheme,
  prefersReducedMotion,
  moonLitPath
}: {
  celestial: HomeCelestialState
  palette: CelestialPalette
  darkTheme: boolean
  prefersReducedMotion: boolean
  moonLitPath: string
}): React.JSX.Element {
  const { arc } = celestial
  return (
    <svg
      viewBox={`0 0 ${arc.viewBoxWidth} ${arc.viewBoxHeight}`}
      preserveAspectRatio="xMidYMin slice"
      width="100%"
      height="100%"
      style={{ display: 'block', overflow: 'visible' }}
    >
      <CelestialArcDefs palette={palette} moonLitPath={moonLitPath} />
      {palette.starOpacity > 0.01 ? (
        <g opacity={palette.starOpacity} data-phi-home-starfield="true">
          {STATIC_STARS.map((s, idx) => (
            <circle
              key={idx}
              cx={s.x}
              cy={s.y}
              r={s.r}
              fill={darkTheme ? '#e2e8f0' : '#6366f1'}
              opacity={s.o}
              style={
                s.twinkle && !prefersReducedMotion
                  ? {
                      animation: `phiHomeStarTwinkle ${5.2 + (idx % 3) * 1.4}s ease-in-out infinite`
                    }
                  : undefined
              }
            />
          ))}
        </g>
      ) : null}
      <HorizonGuides arc={arc} palette={palette} darkTheme={darkTheme} />
      <CelestialOrb
        celestial={celestial}
        palette={palette}
        darkTheme={darkTheme}
        moonLitPath={moonLitPath}
      />
    </svg>
  )
}

const BACKDROP_KEYFRAMES = {
  '@keyframes phiHomeCloudDriftA': {
    '0%': { transform: 'translate3d(-2.5%, 0, 0)' },
    '100%': { transform: 'translate3d(2.5%, 0, 0)' }
  },
  '@keyframes phiHomeCloudDriftB': {
    '0%': { transform: 'translate3d(2.2%, 0, 0)' },
    '100%': { transform: 'translate3d(-2.2%, 0, 0)' }
  },
  '@keyframes phiHomePrecipDrift': {
    '0%': { transform: 'translate3d(0, 0, 0)' },
    '100%': { transform: 'translate3d(-18px, 48px, 0)' }
  },
  '@keyframes phiHomeSnowDrift': {
    '0%': { transform: 'translate3d(-8px, 0, 0)' },
    '100%': { transform: 'translate3d(8px, 55px, 0)' }
  },
  '@keyframes phiHomeStarTwinkle': {
    '0%, 100%': { opacity: 0.45 },
    '50%': { opacity: 1 }
  }
} as const

const ARC_STAGE_SX = {
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  height: { xs: '48%', sm: '56%' },
  minHeight: 280,
  maxHeight: 480
} as const

function LowerAtmosphericVignette({ darkTheme }: { darkTheme: boolean }): React.JSX.Element {
  return (
    <Box
      sx={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        height: '38%',
        background: darkTheme
          ? 'linear-gradient(180deg, rgba(11, 15, 22, 0) 0%, rgba(11, 15, 22, 0.42) 100%)'
          : 'linear-gradient(180deg, rgba(248, 250, 252, 0) 0%, rgba(248, 250, 252, 0.5) 100%)'
      }}
    />
  )
}

export const HomeCelestialBackdrop = memo(function HomeCelestialBackdrop({
  celestial,
  condition,
  prefersReducedMotion
}: {
  celestial: HomeCelestialState
  condition?: HomeWeatherCondition
  prefersReducedMotion: boolean
}): React.JSX.Element {
  useUiLanguage()
  const darkTheme = useTheme().palette.mode === 'dark'
  const palette = useMemo(
    () => resolveCelestialPalette(celestial, darkTheme, condition),
    [celestial, condition, darkTheme]
  )
  const moonLitPath = useMemo(
    () =>
      celestial.body === 'moon' ? buildMoonPhaseSvgPath(MOON_RADIUS, celestial.lunarCycle) : '',
    [celestial.body, celestial.lunarCycle]
  )
  const bgTransition = prefersReducedMotion ? 'none' : 'background 900ms ease'

  return (
    <Box
      aria-hidden="true"
      data-phi-home-celestial="true"
      data-phi-celestial-body={celestial.body}
      data-phi-sky-phase={celestial.skyPhase}
      data-phi-home-weather-ambient={condition && condition !== 'clear' ? condition : undefined}
      sx={{
        position: 'absolute',
        inset: 0,
        zIndex: 0,
        overflow: 'hidden',
        pointerEvents: 'none',
        background: palette.skyBackdropGradient,
        transition: bgTransition,
        ...BACKDROP_KEYFRAMES
      }}
    >
      <Box
        sx={{
          position: 'absolute',
          inset: 0,
          background: palette.skyWashGradient,
          transition: bgTransition
        }}
      />
      <Box sx={ARC_STAGE_SX}>
        <CelestialArcSvg
          celestial={celestial}
          palette={palette}
          darkTheme={darkTheme}
          prefersReducedMotion={prefersReducedMotion}
          moonLitPath={moonLitPath}
        />
      </Box>
      {condition && CLOUD_CONDITIONS.has(condition) ? (
        <VolumetricCloudBanks
          condition={condition}
          palette={palette}
          prefersReducedMotion={prefersReducedMotion}
        />
      ) : null}
      <AmbientPrecipitationOverlay
        condition={condition}
        darkTheme={darkTheme}
        prefersReducedMotion={prefersReducedMotion}
      />
      <LowerAtmosphericVignette darkTheme={darkTheme} />
    </Box>
  )
})

/** Full-viewport atmospheric sky stage sharing the single memoized celestial snapshot. */
export const HomeAtmosphericSkyStage = memo(function HomeAtmosphericSkyStage({
  prefersReducedMotion
}: {
  prefersReducedMotion: boolean
}): React.JSX.Element {
  const celestial = useHomeCelestialState()
  const weather = useHomeWeather()
  return (
    <HomeCelestialBackdrop
      celestial={celestial}
      condition={weather?.condition}
      prefersReducedMotion={prefersReducedMotion}
    />
  )
})
