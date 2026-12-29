import { memo, useEffect, useMemo, useRef } from 'react'
import { Box } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import type { HomeWeatherCondition } from '../../../../../shared/homeWeatherTypes'
import { useUiLanguage } from '../../../lib/i18n'
import { useHomeCelestialState, useHomeWeatherCondition } from '../hooks/useHomeWeather'
import {
  resolveCelestialPalette,
  type CelestialPalette,
  type HomeCelestialState
} from '../lib/homeCelestial'
import {
  BACKDROP_GLOBAL_KEYFRAMES,
  FILM_GRAIN_BG,
  resolveCloudTintTone
} from '../lib/homeAtmosphereTextures'
import { NIGHT_SKY_PLANETS, STATIC_NIGHT_STARS } from '../lib/homeSkyPalette'
import { CelestialArcSvg, MoonBodyOverlay, SunBodyOverlay } from './HomeCelestialOrbsAndArcs'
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

const STAR_ALPHA_BUCKETS = 8

interface CachedStarGeometry {
  readonly x: number
  readonly y: number
  readonly r: number
  readonly delaySec: number
  readonly invDurationTau: number
}

interface CachedPlanetGeometry {
  readonly cx: number
  readonly cy: number
  readonly r: number
  readonly haloRadius: number
  readonly haloGrad: CanvasGradient
  readonly bodyGrad: CanvasGradient
  readonly delaySec: number
  readonly invDurationTau: number
  readonly ringed: boolean
  readonly ringRx: number
  readonly ringRy: number
}

function buildStarfieldLayoutCache(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number
): {
  readonly stars: readonly CachedStarGeometry[]
  readonly planets: readonly CachedPlanetGeometry[]
  readonly buckets: number[][]
} {
  const stars: CachedStarGeometry[] = STATIC_NIGHT_STARS.map((s) => ({
    x: (s.leftPct / 100) * width,
    y: (s.topPct / 100) * height,
    r: s.sizePx * 0.5,
    delaySec: s.delaySec,
    invDurationTau: (Math.PI * 2) / s.durationSec
  }))
  const planets: CachedPlanetGeometry[] = NIGHT_SKY_PLANETS.map((pl) => {
    const r = pl.sizePx * 0.5
    const cx = (pl.leftPct / 100) * width + r
    const cy = (pl.topPct / 100) * height + r
    const haloRadius = pl.sizePx * 2.2
    const haloGrad = ctx.createRadialGradient(cx, cy, r * 0.4, cx, cy, haloRadius)
    haloGrad.addColorStop(0, pl.color)
    haloGrad.addColorStop(1, 'rgba(0, 0, 0, 0)')
    const bodyGrad = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.36, r * 0.1, cx, cy, r)
    bodyGrad.addColorStop(0, '#ffffff')
    bodyGrad.addColorStop(0.55, pl.color)
    bodyGrad.addColorStop(1, 'rgba(0, 0, 0, 0.25)')
    return {
      cx,
      cy,
      r,
      haloRadius,
      haloGrad,
      bodyGrad,
      delaySec: pl.delaySec,
      invDurationTau: (Math.PI * 2) / pl.durationSec,
      ringed: Boolean(pl.ringed),
      ringRx: pl.sizePx * 1.375,
      ringRy: pl.sizePx * 0.36
    }
  })
  const buckets = Array.from({ length: STAR_ALPHA_BUCKETS }, () => [] as number[])
  return { stars, planets, buckets }
}

function drawNightStarfieldFrame(params: {
  ctx: CanvasRenderingContext2D
  dims: { width: number; height: number; dpr: number }
  cache: ReturnType<typeof buildStarfieldLayoutCache>
  nowMs: number
  darkTheme: boolean
  prefersReducedMotion: boolean
}): void {
  const { ctx, dims, cache, nowMs, darkTheme, prefersReducedMotion } = params
  const { width, height, dpr } = dims
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.fillStyle = darkTheme ? '#ffffff' : '#6366f1'
  const tSec = nowMs * 0.001
  const { stars, buckets } = cache

  if (prefersReducedMotion) {
    ctx.globalAlpha = 0.78
    ctx.beginPath()
    for (let i = 0; i < stars.length; i += 1) {
      const s = stars[i]!
      ctx.moveTo(s.x + s.r, s.y)
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2)
    }
    ctx.fill()
  } else {
    for (let b = 0; b < STAR_ALPHA_BUCKETS; b += 1) buckets[b]!.length = 0
    for (let i = 0; i < stars.length; i += 1) {
      const s = stars[i]!
      const wave = 0.5 + 0.5 * Math.sin((tSec + s.delaySec) * s.invDurationTau)
      const bucketIdx = Math.min(
        STAR_ALPHA_BUCKETS - 1,
        Math.max(0, Math.floor(wave * STAR_ALPHA_BUCKETS))
      )
      buckets[bucketIdx]!.push(i)
    }
    for (let b = 0; b < STAR_ALPHA_BUCKETS; b += 1) {
      const idxs = buckets[b]!
      if (idxs.length === 0) continue
      ctx.globalAlpha = 0.35 + 0.65 * ((b + 0.5) / STAR_ALPHA_BUCKETS)
      ctx.beginPath()
      for (let k = 0; k < idxs.length; k += 1) {
        const s = stars[idxs[k]!]!
        ctx.moveTo(s.x + s.r, s.y)
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2)
      }
      ctx.fill()
    }
  }

  if (darkTheme) {
    drawNightPlanets(ctx, cache.planets, tSec, prefersReducedMotion)
  }
  ctx.globalAlpha = 1
}

function drawNightPlanets(
  ctx: CanvasRenderingContext2D,
  planets: readonly CachedPlanetGeometry[],
  tSec: number,
  prefersReducedMotion: boolean
): void {
  for (let i = 0; i < planets.length; i += 1) {
    const pl = planets[i]!
    ctx.globalAlpha = prefersReducedMotion
      ? 0.9
      : 0.45 + 0.55 * (0.5 + 0.5 * Math.sin((tSec + pl.delaySec) * pl.invDurationTau))

    ctx.fillStyle = pl.haloGrad
    ctx.beginPath()
    ctx.arc(pl.cx, pl.cy, pl.haloRadius, 0, Math.PI * 2)
    ctx.fill()

    ctx.fillStyle = pl.bodyGrad
    ctx.beginPath()
    ctx.arc(pl.cx, pl.cy, pl.r, 0, Math.PI * 2)
    ctx.fill()

    if (pl.ringed) {
      ctx.save()
      ctx.translate(pl.cx, pl.cy)
      ctx.rotate((-18 * Math.PI) / 180)
      ctx.strokeStyle = 'rgba(255, 225, 180, 0.78)'
      ctx.lineWidth = 1.3
      ctx.beginPath()
      ctx.ellipse(0, 0, pl.ringRx, pl.ringRy, 0, 0, Math.PI * 2)
      ctx.stroke()
      ctx.restore()
    }
  }
}

function startStarfieldTwinkleLoop(
  renderAt: (nowMs: number) => void,
  onCleanup: () => void
): () => void {
  let rafId = 0
  let lastDraw = 0
  const stopLoop = (): void => {
    if (rafId !== 0) window.cancelAnimationFrame(rafId)
    rafId = 0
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
    renderAt(now)
  }
  const handleVisibility = (): void => {
    if (document.hidden) stopLoop()
    else if (rafId === 0) {
      lastDraw = 0
      rafId = window.requestAnimationFrame(tick)
    }
  }
  document.addEventListener('visibilitychange', handleVisibility)
  if (!document.hidden) rafId = window.requestAnimationFrame(tick)
  return () => {
    document.removeEventListener('visibilitychange', handleVisibility)
    stopLoop()
    onCleanup()
  }
}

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
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const dims = { width: 1, height: 1, dpr: 1 }
    let cache = buildStarfieldLayoutCache(ctx, 1, 1)
    const renderAt = (nowMs: number): void =>
      drawNightStarfieldFrame({ ctx, dims, cache, nowMs, darkTheme, prefersReducedMotion })
    const syncSize = (): void => {
      const nextW = Math.max(1, canvas.clientWidth || window.innerWidth)
      const nextH = Math.max(1, canvas.clientHeight || window.innerHeight)
      dims.dpr = Math.min(window.devicePixelRatio || 1, 2)
      const sizeChanged = nextW !== dims.width || nextH !== dims.height
      dims.width = nextW
      dims.height = nextH
      const targetW = Math.round(nextW * dims.dpr)
      const targetH = Math.round(nextH * dims.dpr)
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW
        canvas.height = targetH
      }
      if (sizeChanged || cache.stars.length === 0)
        cache = buildStarfieldLayoutCache(ctx, nextW, nextH)
      renderAt(performance.now())
    }
    syncSize()
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncSize)
    ro?.observe(canvas)
    if (prefersReducedMotion || !animateTwinkle) return () => ro?.disconnect()
    return startStarfieldTwinkleLoop(renderAt, () => ro?.disconnect())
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
      <NightStarfieldCanvas
        darkTheme={darkTheme}
        prefersReducedMotion={prefersReducedMotion}
        animateTwinkle={animateTwinkle}
      />
    </Box>
  )
})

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
      <Box sx={{ ...HORIZON_GLOW_SX, background: horizonGlowGradient, transition: bgTransition }} />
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

function CelestialHeroLayers({
  celestial,
  palette,
  cloudTone,
  condition,
  darkTheme,
  prefersReducedMotion
}: {
  celestial: HomeCelestialState
  palette: CelestialPalette
  cloudTone: ReturnType<typeof resolveCloudTintTone>
  condition?: HomeWeatherCondition
  darkTheme: boolean
  prefersReducedMotion: boolean
}): React.JSX.Element {
  return (
    <>
      <Box sx={ARC_STAGE_SX}>
        <CelestialArcSvg celestial={celestial} palette={palette} darkTheme={darkTheme} />
        {celestial.moon.renderVisible ? (
          <MoonBodyOverlay celestial={celestial} palette={palette} darkTheme={darkTheme} />
        ) : null}
        {celestial.sun.visible ? (
          <SunBodyOverlay arc={celestial.sun.arc} palette={palette} />
        ) : null}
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
    </>
  )
}

export const HomeCelestialBackdrop = memo(function HomeCelestialBackdrop({
  celestial,
  condition,
  prefersReducedMotion,
  fixedViewport = false,
  showCelestialHero = true,
  animateTwinkle = true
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
  const ambientWeather = condition && condition !== 'clear' ? condition : undefined

  return (
    <Box
      aria-hidden="true"
      data-phi-home-celestial="true"
      data-phi-celestial-body={celestial.body}
      data-phi-celestial-covisible={celestial.coVisible ? 'true' : undefined}
      data-phi-sky-phase={celestial.skyPhase}
      data-phi-home-weather-ambient={ambientWeather}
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
        <CelestialHeroLayers
          celestial={celestial}
          palette={palette}
          cloudTone={cloudTone}
          condition={condition}
          darkTheme={darkTheme}
          prefersReducedMotion={prefersReducedMotion}
        />
      ) : null}
    </Box>
  )
})

/** Full-viewport atmospheric sky stage sharing the single memoized celestial snapshot. */
export const HomeAtmosphericSkyStage = memo(function HomeAtmosphericSkyStage({
  prefersReducedMotion,
  showCelestialHero = true,
  animateTwinkle = true
}: {
  prefersReducedMotion: boolean
  showCelestialHero?: boolean
  animateTwinkle?: boolean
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
    />
  )
})
