import { memo, useEffect, useMemo, useRef } from 'react'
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
  buildMoonSurfaceStyles,
  buildSunSurfaceStyles,
  FILM_GRAIN_BG,
  resolveCloudTintTone
} from '../lib/homeAtmosphereTextures'
import { LUNAR_CRATER_SPECS, NIGHT_SKY_PLANETS, STATIC_NIGHT_STARS } from '../lib/homeSkyPalette'
import { FogMistOverlay, VolumetricCloudBanks } from './HomeSkyAtmosphereLayers'

const CLOUD_CONDITIONS = new Set<HomeWeatherCondition>([
  'partly_cloudy',
  'cloudy',
  'drizzle',
  'rain',
  'thunderstorm',
  'snow'
])

const STARFIELD_FRAME_INTERVAL_MS = 150 // ~6.7fps gentle twinkle to minimize compositor & backdrop-filter churn

const NightStarfieldCanvas = memo(function NightStarfieldCanvas({
  darkTheme,
  prefersReducedMotion,
  animateTwinkle = true
}: {
  darkTheme: boolean
  prefersReducedMotion: boolean
  animateTwinkle?: boolean
}): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let rafId = 0
    let lastDraw = 0
    let width = 1
    let height = 1
    let dpr = 1
    const fillStyle = darkTheme ? '#ffffff' : '#6366f1'

    const draw = (nowMs: number): void => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, width, height)
      ctx.fillStyle = fillStyle
      const tSec = nowMs * 0.001
      for (let i = 0; i < STATIC_NIGHT_STARS.length; i += 1) {
        const s = STATIC_NIGHT_STARS[i]
        const alpha = prefersReducedMotion
          ? 0.78
          : 0.35 +
            0.65 * (0.5 + 0.5 * Math.sin(((tSec + s.delaySec) / s.durationSec) * Math.PI * 2))
        ctx.globalAlpha = alpha
        const cx = (s.leftPct / 100) * width
        const cy = (s.topPct / 100) * height
        const r = s.sizePx * 0.5
        ctx.beginPath()
        ctx.arc(cx, cy, r, 0, Math.PI * 2)
        ctx.fill()
      }
      if (darkTheme) {
        for (let i = 0; i < NIGHT_SKY_PLANETS.length; i += 1) {
          const pl = NIGHT_SKY_PLANETS[i]
          const alpha = prefersReducedMotion
            ? 0.9
            : 0.45 +
              0.55 * (0.5 + 0.5 * Math.sin(((tSec + pl.delaySec) / pl.durationSec) * Math.PI * 2))
          const r = pl.sizePx * 0.5
          const cx = (pl.leftPct / 100) * width + r
          const cy = (pl.topPct / 100) * height + r

          ctx.globalAlpha = alpha
          const haloRadius = pl.sizePx * 2.2
          const haloGrad = ctx.createRadialGradient(cx, cy, r * 0.4, cx, cy, haloRadius)
          haloGrad.addColorStop(0, pl.color)
          haloGrad.addColorStop(1, 'rgba(0, 0, 0, 0)')
          ctx.fillStyle = haloGrad
          ctx.beginPath()
          ctx.arc(cx, cy, haloRadius, 0, Math.PI * 2)
          ctx.fill()

          const bodyGrad = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.36, r * 0.1, cx, cy, r)
          bodyGrad.addColorStop(0, '#ffffff')
          bodyGrad.addColorStop(0.55, pl.color)
          bodyGrad.addColorStop(1, 'rgba(0, 0, 0, 0.25)')
          ctx.fillStyle = bodyGrad
          ctx.beginPath()
          ctx.arc(cx, cy, r, 0, Math.PI * 2)
          ctx.fill()

          if (pl.ringed) {
            ctx.save()
            ctx.translate(cx, cy)
            ctx.rotate((-18 * Math.PI) / 180)
            ctx.strokeStyle = 'rgba(255, 225, 180, 0.78)'
            ctx.lineWidth = 1.3
            ctx.beginPath()
            ctx.ellipse(0, 0, pl.sizePx * 1.375, pl.sizePx * 0.36, 0, 0, Math.PI * 2)
            ctx.stroke()
            ctx.restore()
          }
        }
      }
      ctx.globalAlpha = 1
    }

    const syncSize = (): void => {
      width = Math.max(1, canvas.clientWidth || window.innerWidth)
      height = Math.max(1, canvas.clientHeight || window.innerHeight)
      dpr = Math.min(window.devicePixelRatio || 1, 2)
      const targetW = Math.round(width * dpr)
      const targetH = Math.round(height * dpr)
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW
        canvas.height = targetH
      }
      draw(performance.now())
    }

    syncSize()
    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncSize)
    resizeObserver?.observe(canvas)

    if (prefersReducedMotion || !animateTwinkle) {
      return () => {
        resizeObserver?.disconnect()
      }
    }

    const stopLoop = (): void => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId)
        rafId = 0
      }
    }

    const tick = (now: number): void => {
      if (document.hidden) {
        rafId = 0
        return
      }
      rafId = window.requestAnimationFrame(tick)
      if (document.documentElement.dataset.phiGenieActive === 'true') return
      if (now - lastDraw < STARFIELD_FRAME_INTERVAL_MS) return
      lastDraw = now
      draw(now)
    }

    const startLoop = (): void => {
      if (rafId !== 0 || document.hidden) return
      rafId = window.requestAnimationFrame(tick)
    }

    const handleVisibilityChange = (): void => {
      if (document.hidden) {
        stopLoop()
      } else {
        lastDraw = 0
        startLoop()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    startLoop()

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      stopLoop()
      resizeObserver?.disconnect()
    }
  }, [animateTwinkle, darkTheme, prefersReducedMotion])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        pointerEvents: 'none'
      }}
    />
  )
})

/**
 * Memoized single-canvas 154-star + 9-planet field isolated from `starOpacity`
 * changes so dawn/dusk fade ticks never re-reconcile children and night mode
 * avoids 60fps CSS animations behind blurred glass panels.
 */
const NightStarfieldNodes = memo(function NightStarfieldNodes({
  darkTheme,
  prefersReducedMotion,
  animateTwinkle = true
}: {
  darkTheme: boolean
  prefersReducedMotion: boolean
  animateTwinkle?: boolean
}): React.JSX.Element {
  return (
    <NightStarfieldCanvas
      darkTheme={darkTheme}
      prefersReducedMotion={prefersReducedMotion}
      animateTwinkle={animateTwinkle}
    />
  )
})

/**
 * Full-sky twinkling starfield + 9 colorful planets (including ringed Saturn).
 * Only mounted when `starOpacity > 0.01`, so daytime uses 0 DOM nodes and 0 animations.
 */
const NightStarfieldOverlay = memo(function NightStarfieldOverlay({
  starOpacity,
  darkTheme,
  prefersReducedMotion,
  animateTwinkle = true
}: {
  starOpacity: number
  darkTheme: boolean
  prefersReducedMotion: boolean
  animateTwinkle?: boolean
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
      <NightStarfieldNodes
        darkTheme={darkTheme}
        prefersReducedMotion={prefersReducedMotion}
        animateTwinkle={animateTwinkle}
      />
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
  prefersReducedMotion,
  fixedViewport = false,
  showCelestialHero = true,
  animateTwinkle = true,
  heroLeftInsetPx = 0,
  heroRightInsetPx = 0,
  heroInsetTransition
}: {
  celestial: HomeCelestialState
  condition?: HomeWeatherCondition
  prefersReducedMotion: boolean
  /** Pin sky stage to the full viewport so sidebar/panel layout transitions cause 0px shift. */
  fixedViewport?: boolean
  /** Show the prominent Sun/Moon disc and East-West horizon arc (scoped to Home hero stage). */
  showCelestialHero?: boolean
  /** Keep starfield twinkling active (paused in Chat/Notebook views for 0fps idle GPU cost). */
  animateTwinkle?: boolean
  /** Left inset for the hero celestial arc so the Moon/Sun never bleeds behind the left sidebar. */
  heroLeftInsetPx?: number
  /** Right inset for the hero celestial arc when right workbench panels are docked. */
  heroRightInsetPx?: number
  heroInsetTransition?: string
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
        position: fixedViewport ? 'fixed' : 'absolute',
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
          animateTwinkle={animateTwinkle}
        />
      ) : null}
      <SkyGlowAndGrainLayers
        horizonGlowGradient={palette.horizonGlowGradient}
        skyWashGradient={palette.skyWashGradient}
        bgTransition={bgTransition}
        darkTheme={darkTheme}
      />
      {showCelestialHero ? (
        <Box
          sx={ARC_STAGE_SX}
          style={{
            left: heroLeftInsetPx,
            right: heroRightInsetPx,
            transition: heroInsetTransition
          }}
        >
          <CelestialArcSvg arc={celestial.arc} palette={palette} darkTheme={darkTheme} />
          <CelestialBodyOverlay celestial={celestial} palette={palette} darkTheme={darkTheme} />
        </Box>
      ) : null}
      {showCelestialHero && condition && CLOUD_CONDITIONS.has(condition) ? (
        <VolumetricCloudBanks
          cloudCover={palette.cloudCover}
          cloudOpacity={palette.cloudOpacity}
          tone={cloudTone}
          prefersReducedMotion={prefersReducedMotion}
        />
      ) : null}
      {showCelestialHero && condition === 'fog' ? (
        <FogMistOverlay darkTheme={darkTheme} prefersReducedMotion={prefersReducedMotion} />
      ) : null}
    </Box>
  )
})

/** Full-viewport atmospheric sky stage sharing the single memoized celestial snapshot. */
export const HomeAtmosphericSkyStage = memo(function HomeAtmosphericSkyStage({
  prefersReducedMotion,
  showCelestialHero = true,
  animateTwinkle = true,
  heroLeftInsetPx = 0,
  heroRightInsetPx = 0,
  heroInsetTransition
}: {
  prefersReducedMotion: boolean
  showCelestialHero?: boolean
  animateTwinkle?: boolean
  heroLeftInsetPx?: number
  heroRightInsetPx?: number
  heroInsetTransition?: string
}): React.JSX.Element {
  const celestial = useHomeCelestialState()
  const condition = useHomeWeatherCondition()
  return (
    <HomeCelestialBackdrop
      celestial={celestial}
      condition={condition}
      prefersReducedMotion={prefersReducedMotion}
      fixedViewport
      showCelestialHero={showCelestialHero}
      animateTwinkle={animateTwinkle}
      heroLeftInsetPx={heroLeftInsetPx}
      heroRightInsetPx={heroRightInsetPx}
      heroInsetTransition={heroInsetTransition}
    />
  )
})
