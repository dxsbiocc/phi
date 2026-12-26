import { memo, useEffect, useRef } from 'react'
import { Box } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import type { HomeWeatherCondition } from '../../../../../shared/homeWeatherTypes'
import { useHomeWeatherCondition } from '../hooks/useHomeWeather'
import {
  clearLightningTimers,
  collectSnowCaps,
  createPrecipEngineState,
  drawSnowCapsAndWipe,
  stepAndDrawRain,
  stepAndDrawSnow,
  triggerLightningBolt,
  type LightningDomRefs,
  type PrecipEngineState
} from '../lib/homePrecipEngine'

const PRECIP_CONDITIONS = new Set<HomeWeatherCondition>(['drizzle', 'rain', 'thunderstorm', 'snow'])

const LIGHTNING_SVG_STYLE: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  opacity: 0,
  pointerEvents: 'none'
}

const LIGHTNING_FLASH_SX = {
  position: 'absolute',
  inset: 0,
  bgcolor: '#eaf2ff',
  opacity: 0
} as const

const PRECIP_LAYER_SX = {
  position: 'absolute',
  inset: 0,
  zIndex: 2,
  pointerEvents: 'none',
  overflow: 'hidden'
} as const

const PRECIP_CANVAS_STYLE: React.CSSProperties = {
  display: 'block',
  width: '100%',
  height: '100%'
}

interface PrecipSessionOptions {
  host: HTMLElement
  canvas: HTMLCanvasElement
  condition: HomeWeatherCondition
  darkThemeRef: React.RefObject<boolean>
  getLightningRefs: () => LightningDomRefs
}

function bindSnowInteractiveObservers(host: HTMLElement, state: PrecipEngineState): () => void {
  const onPointerMove = (event: PointerEvent): void => {
    const nx = event.clientX - state.hostLeft
    state.mouse.vx = state.mouse.active ? nx - state.mouse.x : 0
    state.mouse.x = nx
    state.mouse.y = event.clientY - state.hostTop
    state.mouse.active = true
  }
  const onPointerLeave = (): void => {
    state.mouse.active = false
  }
  const markCapsDirty = (): void => {
    state.capsDirty = true
  }
  const onDomMutation = (records: MutationRecord[]): void => {
    for (let i = 0; i < records.length; i += 1) {
      if (records[i].addedNodes.length > 0 || records[i].removedNodes.length > 0) {
        state.capsDirty = true
        return
      }
    }
  }
  host.addEventListener('pointermove', onPointerMove, { passive: true })
  host.addEventListener('pointerleave', onPointerLeave, { passive: true })
  host.addEventListener('scroll', markCapsDirty, { capture: true, passive: true })
  const mutationObserver =
    typeof MutationObserver !== 'undefined' ? new MutationObserver(onDomMutation) : null
  mutationObserver?.observe(host, { childList: true, subtree: true })
  return () => {
    host.removeEventListener('pointermove', onPointerMove)
    host.removeEventListener('pointerleave', onPointerLeave)
    host.removeEventListener('scroll', markCapsDirty, true)
    mutationObserver?.disconnect()
  }
}

function syncPrecipCanvasGeometry(
  host: HTMLElement,
  canvas: HTMLCanvasElement,
  state: PrecipEngineState,
  isSnow: boolean,
  lastDprRef: { current: number }
): void {
  const rect = host.getBoundingClientRect()
  const nextWidth = host.clientWidth || window.innerWidth
  const nextHeight = host.clientHeight || window.innerHeight
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const nextPixelWidth = Math.max(1, Math.floor(nextWidth * dpr))
  const nextPixelHeight = Math.max(1, Math.floor(nextHeight * dpr))
  if (
    canvas.width === nextPixelWidth &&
    canvas.height === nextPixelHeight &&
    state.width === nextWidth &&
    state.height === nextHeight &&
    state.hostLeft === rect.left &&
    state.hostTop === rect.top &&
    lastDprRef.current === dpr
  ) {
    return
  }
  state.hostLeft = rect.left
  state.hostTop = rect.top
  state.width = nextWidth
  state.height = nextHeight
  lastDprRef.current = dpr
  if (canvas.width !== nextPixelWidth || canvas.height !== nextPixelHeight) {
    canvas.width = nextPixelWidth
    canvas.height = nextPixelHeight
  }
  canvas.style.width = `${nextWidth}px`
  canvas.style.height = `${nextHeight}px`
  state.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  if (isSnow) {
    state.caps = collectSnowCaps(host, state.caps, state.hostLeft, state.hostTop)
    state.capsDirty = false
  }
}

function refreshDirtySnowCaps(host: HTMLElement, state: PrecipEngineState): void {
  const rect = host.getBoundingClientRect()
  state.hostLeft = rect.left
  state.hostTop = rect.top
  state.caps = collectSnowCaps(host, state.caps, state.hostLeft, state.hostTop)
  state.capsDirty = false
}

function startPrecipSession(options: PrecipSessionOptions): () => void {
  const { host, canvas, condition, darkThemeRef, getLightningRefs } = options
  const ctx = canvas.getContext('2d')
  if (!ctx) return () => undefined

  const isSnow = condition === 'snow'
  const isStorm = condition === 'thunderstorm'
  const state = createPrecipEngineState(ctx, host, condition, darkThemeRef)
  const boltTimers = new Set<ReturnType<typeof setTimeout>>()
  const lastDprRef = { current: 0 }
  let geometryDirty = false
  let hostVisible = true

  const syncGeometry = (): void => {
    syncPrecipCanvasGeometry(host, canvas, state, isSnow, lastDprRef)
    geometryDirty = false
  }
  syncGeometry()

  const resizeObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          geometryDirty = true
        })
      : null
  resizeObserver?.observe(host)
  const unbindSnow = isSnow ? bindSnowInteractiveObservers(host, state) : null

  let rafId = 0
  let lastTs = performance.now()
  let lastCapSyncAt = lastTs
  let nextBoltAt = lastTs + 700 + Math.random() * 700

  const shouldRun = (): boolean => document.visibilityState !== 'hidden' && hostVisible

  const pauseLoop = (): void => {
    if (rafId) {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
    if (isStorm) clearLightningTimers(boltTimers, getLightningRefs())
  }

  const frame = (now: number): void => {
    if (!shouldRun()) {
      rafId = 0
      return
    }
    if (document.documentElement.dataset.phiGenieActive === 'true') {
      lastTs = now
      rafId = window.requestAnimationFrame(frame)
      return
    }
    if (geometryDirty) {
      syncGeometry()
    }
    if (isSnow && state.capsDirty && now - lastCapSyncAt >= 180) {
      refreshDirtySnowCaps(host, state)
      lastCapSyncAt = now
    }
    const dtScale = Math.min(48, Math.max(4, now - lastTs)) / 16.667
    lastTs = now
    ctx.clearRect(0, 0, state.width, state.height)
    if (isSnow) {
      stepAndDrawSnow(state, dtScale)
      drawSnowCapsAndWipe(state, dtScale)
    } else {
      stepAndDrawRain(state, dtScale)
      if (isStorm && now >= nextBoltAt) {
        triggerLightningBolt(getLightningRefs(), boltTimers)
        nextBoltAt = now + 2100 + Math.random() * 3200
      }
    }
    rafId = window.requestAnimationFrame(frame)
  }

  const resumeLoop = (): void => {
    if (rafId || !shouldRun()) return
    lastTs = performance.now()
    if (isStorm) nextBoltAt = Math.max(nextBoltAt, lastTs + 900 + Math.random() * 1400)
    rafId = window.requestAnimationFrame(frame)
  }

  const onVisibilityChange = (): void => {
    if (shouldRun()) resumeLoop()
    else pauseLoop()
  }

  const intersectionObserver =
    typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => {
          const entry = entries[entries.length - 1]
          if (!entry) return
          hostVisible = entry.isIntersecting
          if (shouldRun()) {
            geometryDirty = true
            resumeLoop()
          } else {
            pauseLoop()
          }
        })
      : null
  intersectionObserver?.observe(host)

  document.addEventListener('visibilitychange', onVisibilityChange)
  if (shouldRun()) rafId = window.requestAnimationFrame(frame)

  return () => {
    pauseLoop()
    document.removeEventListener('visibilitychange', onVisibilityChange)
    intersectionObserver?.disconnect()
    resizeObserver?.disconnect()
    unbindSnow?.()
    canvas.width = 0
    canvas.height = 0
  }
}

const LightningOverlay = memo(function LightningOverlay({
  boltSvgRef,
  boltGlowRef,
  boltLineRef,
  boltBranchRef,
  flashRef
}: {
  boltSvgRef: React.RefObject<SVGSVGElement | null>
  boltGlowRef: React.RefObject<SVGPolylineElement | null>
  boltLineRef: React.RefObject<SVGPolylineElement | null>
  boltBranchRef: React.RefObject<SVGPolylineElement | null>
  flashRef: React.RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  return (
    <>
      <svg
        ref={boltSvgRef}
        preserveAspectRatio="none"
        viewBox="0 0 1000 600"
        style={LIGHTNING_SVG_STYLE}
      >
        <polyline
          ref={boltGlowRef}
          fill="none"
          stroke="rgba(147, 197, 253, 0.44)"
          strokeWidth="7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <polyline
          ref={boltLineRef}
          fill="none"
          stroke="#f0f7ff"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <polyline
          ref={boltBranchRef}
          fill="none"
          stroke="#dbeafe"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <Box ref={flashRef} sx={LIGHTNING_FLASH_SX} />
    </>
  )
})

function ActivePrecipCanvas({
  condition,
  darkTheme
}: {
  condition: HomeWeatherCondition
  darkTheme: boolean
}): React.JSX.Element {
  const layerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const darkThemeRef = useRef(darkTheme)
  const boltSvgRef = useRef<SVGSVGElement | null>(null)
  const boltGlowRef = useRef<SVGPolylineElement | null>(null)
  const boltLineRef = useRef<SVGPolylineElement | null>(null)
  const boltBranchRef = useRef<SVGPolylineElement | null>(null)
  const flashRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    darkThemeRef.current = darkTheme
  }, [darkTheme])

  useEffect(() => {
    const host = layerRef.current?.parentElement ?? null
    const canvas = canvasRef.current
    if (!host || !canvas) return undefined
    return startPrecipSession({
      host,
      canvas,
      condition,
      darkThemeRef,
      getLightningRefs: () => ({
        boltSvg: boltSvgRef.current,
        boltGlow: boltGlowRef.current,
        boltLine: boltLineRef.current,
        boltBranch: boltBranchRef.current,
        flash: flashRef.current
      })
    })
  }, [condition])

  return (
    <Box
      ref={layerRef}
      aria-hidden="true"
      data-phi-home-precip-canvas={condition}
      sx={PRECIP_LAYER_SX}
    >
      <canvas ref={canvasRef} style={PRECIP_CANVAS_STYLE} />
      {condition === 'thunderstorm' ? (
        <LightningOverlay
          boltSvgRef={boltSvgRef}
          boltGlowRef={boltGlowRef}
          boltLineRef={boltLineRef}
          boltBranchRef={boltBranchRef}
          flashRef={flashRef}
        />
      ) : null}
    </Box>
  )
}

function LivePrecipAtmosphere(): React.JSX.Element | null {
  const darkTheme = useTheme().palette.mode === 'dark'
  const condition = useHomeWeatherCondition()
  if (!condition || !PRECIP_CONDITIONS.has(condition)) return null
  return <ActivePrecipCanvas condition={condition} darkTheme={darkTheme} />
}

/**
 * On-demand precipitation + interactive snow-cap overlay.
 * Renders `null` (0 canvases, 0 RAF loops, 0% CPU) on clear/cloudy/foggy weather
 * or when `prefers-reduced-motion` is enabled.
 */
export const HomeWeatherAtmosphereCanvas = memo(function HomeWeatherAtmosphereCanvas({
  prefersReducedMotion,
  conditionOverride
}: {
  prefersReducedMotion: boolean
  conditionOverride?: HomeWeatherCondition
}): React.JSX.Element | null {
  const darkTheme = useTheme().palette.mode === 'dark'
  if (prefersReducedMotion) return null
  if (conditionOverride !== undefined) {
    return PRECIP_CONDITIONS.has(conditionOverride) ? (
      <ActivePrecipCanvas condition={conditionOverride} darkTheme={darkTheme} />
    ) : null
  }
  return <LivePrecipAtmosphere />
})
