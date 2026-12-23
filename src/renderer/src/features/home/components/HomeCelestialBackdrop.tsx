import { memo, useMemo } from 'react'
import { Box } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import type { HomeWeatherCondition } from '../../../../../shared/homeWeatherTypes'
import { useUiLanguage } from '../../../lib/i18n'
import { useHomeCelestialState, useHomeWeatherCondition } from '../hooks/useHomeWeather'
import {
  resolveCelestialPalette,
  type CelestialArcGeometry,
  type CelestialPalette,
  type HomeCelestialState
} from '../lib/homeCelestial'
import { homeCopy } from '../lib/homeCopy'
import {
  BACKDROP_GLOBAL_KEYFRAMES,
  buildDiffuseFogSheetBg,
  buildMoonSurfaceStyles,
  buildSculptedCloudSprite,
  buildSunSurfaceStyles,
  CLOUD_CLUMP_SPECS,
  FILM_GRAIN_BG,
  FOG_LAYER_MASK_GROUND,
  FOG_LAYER_MASK_MID,
  FOG_MIST_STRATA,
  resolveCloudTintTone
} from '../lib/homeAtmosphereTextures'
import { LUNAR_CRATER_SPECS, NIGHT_SKY_PLANETS, STATIC_NIGHT_STARS } from '../lib/homeSkyPalette'

const CLOUD_CONDITIONS = new Set<HomeWeatherCondition>([
  'partly_cloudy',
  'cloudy',
  'drizzle',
  'rain',
  'thunderstorm',
  'snow'
])

/**
 * Distinct, varied-shape billowing cloud clumps that drift at differential speeds
 * while independently gathering and dispersing ("云聚云散") on the GPU compositor.
 */
type CloudTintTone = ReturnType<typeof resolveCloudTintTone>

const VolumetricCloudBanks = memo(function VolumetricCloudBanks({
  cloudCover,
  cloudOpacity,
  tone,
  prefersReducedMotion
}: {
  cloudCover: number
  cloudOpacity: number
  tone: CloudTintTone
  prefersReducedMotion: boolean
}): React.JSX.Element {
  const banks = useMemo(
    () =>
      CLOUD_CLUMP_SPECS.filter((b) => cloudCover >= b.minCover).map((bank) => ({
        ...bank,
        spriteBg: buildSculptedCloudSprite(bank.shapeIndex, bank.seed, tone)
      })),
    [cloudCover, tone]
  )

  return (
    <Box
      aria-hidden="true"
      sx={{
        position: 'absolute',
        inset: 0,
        overflow: 'hidden',
        pointerEvents: 'none',
        opacity: cloudOpacity,
        transition: prefersReducedMotion ? 'none' : 'opacity 1.6s ease'
      }}
    >
      {banks.map((bank) => (
        <div
          key={bank.id}
          style={{
            position: 'absolute',
            top: bank.top,
            left: 0,
            width: bank.width,
            height: bank.height,
            willChange: prefersReducedMotion ? 'auto' : 'transform',
            animation: prefersReducedMotion
              ? 'none'
              : `phiHomeCloudDrift ${bank.driftDurationSec}s linear ${bank.driftDelaySec}s infinite`
          }}
        >
          <div
            style={{
              width: '100%',
              height: '100%',
              backgroundImage: bank.spriteBg,
              backgroundRepeat: 'no-repeat',
              backgroundSize: '100% 100%',
              willChange: prefersReducedMotion ? 'auto' : 'transform, opacity',
              animation: prefersReducedMotion
                ? 'none'
                : `phiHomeCloudGather ${bank.morphDurationSec}s ease-in-out ${bank.morphDelaySec}s infinite`
            }}
          />
        </div>
      ))}
    </Box>
  )
})

/**
 * Broad, diffuse atmospheric mist built from seamlessly stitched low-frequency SVG
 * fractalNoise sheets scrolling in parallax — enveloping and soft, distinct from clouds.
 */
const FogMistOverlay = memo(function FogMistOverlay({
  darkTheme,
  prefersReducedMotion
}: {
  darkTheme: boolean
  prefersReducedMotion: boolean
}): React.JSX.Element {
  const strata = useMemo(
    () =>
      FOG_MIST_STRATA.map((layer) => ({
        ...layer,
        bg: buildDiffuseFogSheetBg(layer.seed, layer.freqX, layer.freqY, darkTheme)
      })),
    [darkTheme]
  )

  return (
    <Box
      aria-hidden="true"
      sx={{ position: 'absolute', inset: 0, overflow: 'hidden', pointerEvents: 'none' }}
    >
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background: darkTheme
            ? 'linear-gradient(180deg, rgba(164, 184, 210, 0.05) 0%, rgba(186, 204, 226, 0.14) 55%, rgba(164, 184, 210, 0.26) 100%)'
            : 'linear-gradient(180deg, rgba(255, 255, 255, 0.18) 0%, rgba(248, 250, 252, 0.42) 58%, rgba(241, 245, 249, 0.68) 100%)'
        }}
      />
      {strata.map((layer) => {
        const mask = layer.groundHugging ? FOG_LAYER_MASK_GROUND : FOG_LAYER_MASK_MID
        return (
          <div
            key={layer.id}
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              top: layer.top,
              bottom: layer.bottom,
              height: layer.height,
              overflow: 'hidden',
              WebkitMaskImage: mask,
              maskImage: mask
            }}
          >
            <div
              style={{
                position: 'absolute',
                inset: 0,
                width: '200%',
                opacity: darkTheme ? layer.darkOpacity : layer.lightOpacity,
                backgroundImage: layer.bg,
                backgroundRepeat: 'repeat-x',
                backgroundSize: '50% 100%',
                willChange: prefersReducedMotion ? 'auto' : 'transform',
                animation: prefersReducedMotion
                  ? 'none'
                  : `phiHomeFogScroll ${layer.durationSec}s linear ${layer.delaySec}s infinite`
              }}
            />
          </div>
        )
      })}
    </Box>
  )
})

/**
 * Memoized 154-node star & planet mesh isolated from `starOpacity` changes so
 * dawn/dusk fade ticks never re-reconcile the starfield children.
 */
const NightStarfieldNodes = memo(function NightStarfieldNodes({
  darkTheme,
  prefersReducedMotion
}: {
  darkTheme: boolean
  prefersReducedMotion: boolean
}): React.JSX.Element {
  const starColor = darkTheme ? '#ffffff' : '#6366f1'
  return (
    <>
      {STATIC_NIGHT_STARS.map((s, idx) => (
        <span
          key={idx}
          style={{
            position: 'absolute',
            left: `${s.leftPct}%`,
            top: `${s.topPct}%`,
            width: `${s.sizePx}px`,
            height: `${s.sizePx}px`,
            borderRadius: '50%',
            background: starColor,
            animation: prefersReducedMotion
              ? undefined
              : `phiHomeTwinkle ${s.durationSec}s ease-in-out ${s.delaySec}s infinite`
          }}
        />
      ))}
      {darkTheme
        ? NIGHT_SKY_PLANETS.map((pl, idx) => (
            <span
              key={`pl-${idx}`}
              style={{
                position: 'absolute',
                left: `${pl.leftPct}%`,
                top: `${pl.topPct}%`,
                width: `${pl.sizePx}px`,
                height: `${pl.sizePx}px`,
                borderRadius: '50%',
                background: `radial-gradient(circle at 35% 32%, #ffffff, ${pl.color} 55%, rgba(0, 0, 0, 0.25))`,
                boxShadow: `0 0 ${Math.round(pl.sizePx * 2.2)}px ${pl.color}`,
                animation: prefersReducedMotion
                  ? undefined
                  : `phiHomeTwinkle ${pl.durationSec}s ease-in-out ${pl.delaySec}s infinite`
              }}
            >
              {pl.ringed ? (
                <span
                  style={{
                    position: 'absolute',
                    left: '50%',
                    top: '50%',
                    width: `${pl.sizePx * 2.75}px`,
                    height: `${pl.sizePx * 0.72}px`,
                    transform: 'translate(-50%, -50%) rotate(-18deg)',
                    border: '1.3px solid rgba(255, 225, 180, 0.78)',
                    borderRadius: '50%'
                  }}
                />
              ) : null}
            </span>
          ))
        : null}
    </>
  )
})

/**
 * Full-sky twinkling starfield + 9 colorful planets (including ringed Saturn).
 * Only mounted when `starOpacity > 0.01`, so daytime uses 0 DOM nodes and 0 animations.
 */
const NightStarfieldOverlay = memo(function NightStarfieldOverlay({
  starOpacity,
  darkTheme,
  prefersReducedMotion
}: {
  starOpacity: number
  darkTheme: boolean
  prefersReducedMotion: boolean
}): React.JSX.Element {
  return (
    <Box
      aria-hidden="true"
      data-phi-home-starfield="true"
      style={{ opacity: starOpacity }}
      sx={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        transition: prefersReducedMotion ? 'none' : 'opacity 900ms ease'
      }}
    >
      <NightStarfieldNodes darkTheme={darkTheme} prefersReducedMotion={prefersReducedMotion} />
    </Box>
  )
})

function LunarCratersLayer(): React.JSX.Element {
  return (
    <div style={{ position: 'absolute', inset: 0, borderRadius: '50%', overflow: 'hidden' }}>
      {LUNAR_CRATER_SPECS.map(([cx, cy, size], idx) => (
        <span
          key={idx}
          style={{
            position: 'absolute',
            left: `${cx - size / 2}%`,
            top: `${cy - size / 2}%`,
            width: `${size}%`,
            height: `${size}%`,
            borderRadius: '50%',
            background: 'rgba(130, 146, 174, 0.34)',
            boxShadow:
              'inset 1.2px 1.2px 2.2px rgba(24, 36, 64, 0.36), inset -0.8px -0.8px 1.4px rgba(255, 255, 255, 0.24)'
          }}
        />
      ))}
    </div>
  )
}

/**
 * Realistic planetary/stellar Sun & Moon disc aligned to the exact Bezier arc coordinates.
 * Uses GPU-cached procedural SVG noise tiles + limb darkening + lunar craters + 3D terminator.
 */
function CelestialBodyOverlay({
  celestial,
  palette,
  darkTheme
}: {
  celestial: HomeCelestialState
  palette: CelestialPalette
  darkTheme: boolean
}): React.JSX.Element {
  const { arc } = celestial
  const leftPct = `${((arc.orbX / arc.viewBoxWidth) * 100).toFixed(3)}%`
  const topPct = `${((arc.orbY / arc.viewBoxHeight) * 100).toFixed(3)}%`
  const isSun = celestial.body === 'sun'
  const visual = isSun
    ? buildSunSurfaceStyles(palette.orbWarmth, palette.cloudDim)
    : buildMoonSurfaceStyles(palette.cloudDim, darkTheme)

  return (
    <>
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          left: leftPct,
          top: topPct,
          width: `${visual.coronaSize}px`,
          height: `${visual.coronaSize}px`,
          borderRadius: '50%',
          transform: 'translate(-50%, -50%)',
          background: visual.coronaBg,
          pointerEvents: 'none'
        }}
      />
      <div
        aria-hidden="true"
        data-phi-celestial-orb={celestial.body}
        style={{
          position: 'absolute',
          left: leftPct,
          top: topPct,
          width: isSun ? '64px' : '62px',
          height: isSun ? '64px' : '62px',
          borderRadius: '50%',
          transform: 'translate(-50%, -50%)',
          boxShadow: visual.boxShadow,
          opacity: visual.opacity,
          pointerEvents: 'none'
        }}
      >
        <div
          style={{
            position: 'absolute',
            inset: 0,
            borderRadius: '50%',
            overflow: 'hidden',
            background: visual.surfaceBg
          }}
        />
        {!isSun ? <LunarCratersLayer /> : null}
        <div
          style={{
            position: 'absolute',
            inset: 0,
            borderRadius: '50%',
            background: visual.shadeBg,
            pointerEvents: 'none'
          }}
        />
      </div>
    </>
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
  const labelColor = darkTheme ? 'rgba(203, 213, 225, 0.44)' : 'rgba(71, 85, 105, 0.46)'
  const horizonStroke = darkTheme ? 'rgba(203, 213, 225, 0.08)' : 'rgba(71, 85, 105, 0.08)'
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
        strokeWidth="1.2"
        strokeDasharray="5 7"
        strokeLinecap="round"
      />
      <path
        d={arc.traversedArcPath}
        fill="none"
        stroke="url(#phi-celestial-active-arc)"
        strokeWidth="1.5"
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

function CelestialArcSvg({
  arc,
  palette,
  darkTheme
}: {
  arc: CelestialArcGeometry
  palette: CelestialPalette
  darkTheme: boolean
}): React.JSX.Element {
  return (
    <svg
      viewBox={`0 0 ${arc.viewBoxWidth} ${arc.viewBoxHeight}`}
      preserveAspectRatio="none"
      width="100%"
      height="100%"
      style={{ display: 'block', overflow: 'visible' }}
    >
      <defs>
        <linearGradient id="phi-celestial-active-arc" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor={palette.arcActiveStroke} stopOpacity="0.16" />
          <stop offset="100%" stopColor={palette.arcActiveStroke} stopOpacity="0.86" />
        </linearGradient>
      </defs>
      <HorizonGuides arc={arc} palette={palette} darkTheme={darkTheme} />
    </svg>
  )
}

const ARC_STAGE_SX = {
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  height: { xs: '50%', sm: '58%' },
  minHeight: 300,
  maxHeight: 500
} as const

const HORIZON_GLOW_SX = {
  position: 'absolute',
  left: '50%',
  bottom: '-34vh',
  width: '150vw',
  height: '72vh',
  transform: 'translateX(-50%)',
  borderRadius: '50%',
  pointerEvents: 'none'
} as const

const BackdropKeyframesStyle = memo(function BackdropKeyframesStyle(): React.JSX.Element {
  return <style>{BACKDROP_GLOBAL_KEYFRAMES}</style>
})

const SkyGlowAndGrainLayers = memo(function SkyGlowAndGrainLayers({
  horizonGlowGradient,
  skyWashGradient,
  bgTransition,
  darkTheme
}: {
  horizonGlowGradient: string
  skyWashGradient: string
  bgTransition: string
  darkTheme: boolean
}): React.JSX.Element {
  return (
    <>
      <Box
        sx={{
          ...HORIZON_GLOW_SX,
          background: horizonGlowGradient,
          transition: bgTransition
        }}
      />
      <Box
        sx={{
          position: 'absolute',
          inset: 0,
          background: skyWashGradient,
          transition: bgTransition
        }}
      />
      <Box
        sx={{
          position: 'absolute',
          inset: 0,
          opacity: darkTheme ? 0.042 : 0.02,
          backgroundImage: FILM_GRAIN_BG,
          pointerEvents: 'none'
        }}
      />
    </>
  )
})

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
  const cloudTone = useMemo(
    () => resolveCloudTintTone(palette, darkTheme, condition),
    [condition, darkTheme, palette]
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
        transition: bgTransition
      }}
    >
      <BackdropKeyframesStyle />
      {palette.starOpacity > 0.01 ? (
        <NightStarfieldOverlay
          starOpacity={palette.starOpacity}
          darkTheme={darkTheme}
          prefersReducedMotion={prefersReducedMotion}
        />
      ) : null}
      <SkyGlowAndGrainLayers
        horizonGlowGradient={palette.horizonGlowGradient}
        skyWashGradient={palette.skyWashGradient}
        bgTransition={bgTransition}
        darkTheme={darkTheme}
      />
      <Box sx={ARC_STAGE_SX}>
        <CelestialArcSvg arc={celestial.arc} palette={palette} darkTheme={darkTheme} />
        <CelestialBodyOverlay celestial={celestial} palette={palette} darkTheme={darkTheme} />
      </Box>
      {condition && CLOUD_CONDITIONS.has(condition) ? (
        <VolumetricCloudBanks
          cloudCover={palette.cloudCover}
          cloudOpacity={palette.cloudOpacity}
          tone={cloudTone}
          prefersReducedMotion={prefersReducedMotion}
        />
      ) : null}
      {condition === 'fog' ? (
        <FogMistOverlay darkTheme={darkTheme} prefersReducedMotion={prefersReducedMotion} />
      ) : null}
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
  const condition = useHomeWeatherCondition()
  return (
    <HomeCelestialBackdrop
      celestial={celestial}
      condition={condition}
      prefersReducedMotion={prefersReducedMotion}
    />
  )
})
