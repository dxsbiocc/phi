import { memo, useEffect, useRef } from 'react'
import { Box } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import type { HomeWeatherCondition } from '../../../../../shared/homeWeatherTypes'
import { useHomeWeather } from '../hooks/useHomeWeather'
import { resolveWeatherAtmosphereProfile } from '../lib/homeSkyPalette'

const BUCKET_PX = 4
const MAX_BUCKETS = 300
const MAX_SNOW_CAP_H = 19
const MAX_WIPE_BURST = 84
const TWO_PI = Math.PI * 2
const PRECIP_CONDITIONS = new Set<HomeWeatherCondition>(['drizzle', 'rain', 'thunderstorm', 'snow'])

interface PrecipDrop {
  x: number
  y: number
  v: number
  drift: number
  len: number
  sway: number
}

interface SnowCapEntry {
  el: HTMLElement
  left: number
  top: number
  width: number
  buckets: number
  heights: Float32Array
  seed: number
}

interface WipeParticlePool {
  x: Float32Array
  y: Float32Array
  vx: Float32Array
  vy: Float32Array
  r: Float32Array
  life: Float32Array
  count: number
}

interface PointerState {
  x: number
  y: number
  vx: number
  active: boolean
}

interface PrecipEngineState {
  ctx: CanvasRenderingContext2D
  drops: PrecipDrop[]
  caps: SnowCapEntry[]
  wipePool: WipeParticlePool
  mouse: PointerState
  width: number
  height: number
  darkTheme: boolean
}

function createWipePool(): WipeParticlePool {
  return {
    x: new Float32Array(MAX_WIPE_BURST),
    y: new Float32Array(MAX_WIPE_BURST),
    vx: new Float32Array(MAX_WIPE_BURST),
    vy: new Float32Array(MAX_WIPE_BURST),
    r: new Float32Array(MAX_WIPE_BURST),
    life: new Float32Array(MAX_WIPE_BURST),
    count: 0
  }
}

function spawnWipeParticle(
  pool: WipeParticlePool,
  x: number,
  y: number,
  vx: number,
  vy: number
): void {
  if (pool.count >= MAX_WIPE_BURST) return
  const idx = pool.count
  pool.x[idx] = x
  pool.y[idx] = y
  pool.vx[idx] = vx
  pool.vy[idx] = vy
  pool.r[idx] = 0.9 + Math.random() * 1.7
  pool.life[idx] = 1
  pool.count = idx + 1
}

function resetDrop(drop: PrecipDrop, width: number, isSnow: boolean): void {
  drop.x = Math.random() * width
  drop.y = -12 - Math.random() * 24
  drop.v = isSnow ? 0.55 + Math.random() * 1.05 : 13 + Math.random() * 9
  drop.drift = isSnow ? (Math.random() - 0.5) * 0.65 : 2.1
  drop.len = isSnow ? 1.5 + Math.random() * 2.2 : 13 + Math.random() * 13
  drop.sway = Math.random() * TWO_PI
}

function createInitialDrop(width: number, height: number, isSnow: boolean): PrecipDrop {
  const drop: PrecipDrop = { x: 0, y: 0, v: 0, drift: 0, len: 0, sway: 0 }
  resetDrop(drop, width, isSnow)
  drop.y = Math.random() * height
  return drop
}

function collectSnowCaps(host: HTMLElement, existing: SnowCapEntry[]): SnowCapEntry[] {
  const hostRect = host.getBoundingClientRect()
  const prevByEl = new Map<HTMLElement, SnowCapEntry>()
  for (const entry of existing) prevByEl.set(entry.el, entry)

  const nodes = host.querySelectorAll<HTMLElement>('[data-phi-snow-cap="true"]')
  const next: SnowCapEntry[] = []
  for (const el of nodes) {
    const rect = el.getBoundingClientRect()
    if (rect.width < 12 || rect.height < 8) continue
    const prev = prevByEl.get(el)
    const buckets = Math.min(MAX_BUCKETS, Math.max(1, Math.ceil(rect.width / BUCKET_PX)))
    next.push({
      el,
      left: rect.left - hostRect.left,
      top: rect.top - hostRect.top,
      width: rect.width,
      buckets,
      heights: prev ? prev.heights : new Float32Array(MAX_BUCKETS),
      seed: prev ? prev.seed : Math.random() * 100
    })
  }
  return next
}

function tryAccumulateSnowflake(drop: PrecipDrop, caps: SnowCapEntry[]): boolean {
  for (let c = 0; c < caps.length; c += 1) {
    const cap = caps[c]
    const hitX = drop.x > cap.left && drop.x < cap.left + cap.width
    const hitY = drop.y >= cap.top - 2 && drop.y < cap.top + 8
    if (!hitX || !hitY) continue
    const bucket = Math.min(
      cap.buckets - 1,
      Math.max(0, Math.floor((drop.x - cap.left) / BUCKET_PX))
    )
    const wave =
      0.54 +
      0.34 * Math.abs(Math.sin(bucket * 0.13 + cap.seed)) +
      0.18 * Math.sin(bucket * 0.04 + cap.seed * 2)
    const limit = MAX_SNOW_CAP_H * wave
    if (cap.heights[bucket] < limit) {
      cap.heights[bucket] = Math.min(limit, cap.heights[bucket] + 0.65 + Math.random() * 0.45)
    }
    return true
  }
  return false
}

function stepAndDrawRain(state: PrecipEngineState, dtScale: number): void {
  const { ctx, drops, width, height, darkTheme } = state
  ctx.strokeStyle = darkTheme ? 'rgba(186, 214, 255, 0.42)' : 'rgba(56, 118, 184, 0.32)'
  ctx.lineWidth = 1.05
  ctx.lineCap = 'round'
  ctx.beginPath()
  for (let i = 0; i < drops.length; i += 1) {
    const d = drops[i]
    d.y += d.v * dtScale
    d.x += d.drift * dtScale
    if (d.y > height + 20 || d.x > width + 24) resetDrop(d, width, false)
    ctx.moveTo(d.x, d.y)
    ctx.lineTo(d.x - d.drift * 1.5, d.y - d.len)
  }
  ctx.stroke()
}

function stepAndDrawSnow(state: PrecipEngineState, dtScale: number): void {
  const { ctx, drops, caps, width, height, darkTheme } = state
  ctx.fillStyle = darkTheme ? 'rgba(248, 250, 255, 0.88)' : 'rgba(148, 163, 184, 0.62)'
  ctx.beginPath()
  for (let i = 0; i < drops.length; i += 1) {
    const d = drops[i]
    d.sway += 0.02 * dtScale
    d.y += d.v * dtScale
    d.x += (d.drift + Math.sin(d.sway) * 0.55) * dtScale
    const out = d.y > height + 16 || d.x < -20 || d.x > width + 20
    if (out || tryAccumulateSnowflake(d, caps)) resetDrop(d, width, true)
    ctx.moveTo(d.x + d.len, d.y)
    ctx.arc(d.x, d.y, d.len, 0, TWO_PI)
  }
  ctx.fill()
}

function applyPointerWipeToCap(
  cap: SnowCapEntry,
  mouse: PointerState,
  wipePool: WipeParticlePool
): number {
  let maxInCap = 0
  const nearY = mouse.active && mouse.y > cap.top - 24 && mouse.y < cap.top + 20
  for (let i = 0; i < cap.buckets; i += 1) {
    if (nearY && Math.abs(mouse.x - (cap.left + i * BUCKET_PX)) < 46) {
      if (cap.heights[i] > 2.2 && Math.random() < 0.45) {
        spawnWipeParticle(
          wipePool,
          cap.left + i * BUCKET_PX,
          cap.top - cap.heights[i],
          mouse.vx * 0.14 + (Math.random() - 0.5) * 2.2,
          -1.1 - Math.random() * 2.3
        )
      }
      cap.heights[i] *= 0.28
    }
    if (cap.heights[i] > maxInCap) maxInCap = cap.heights[i]
  }
  return maxInCap
}

function renderSingleSnowCap(
  ctx: CanvasRenderingContext2D,
  cap: SnowCapEntry,
  baseFill: string,
  sparkleFill: string
): void {
  const n = cap.buckets
  const baseY = cap.top + 1.5
  ctx.fillStyle = baseFill
  ctx.beginPath()
  ctx.moveTo(cap.left + 4, baseY)
  for (let i = 0; i < n; i += 1) {
    const edge = Math.min(1, Math.min(i, n - 1 - i) / 5)
    const hPrev = cap.heights[Math.max(0, i - 1)]
    const hNext = cap.heights[Math.min(n - 1, i + 1)]
    const smoothH = (hPrev + cap.heights[i] * 2 + hNext) * 0.25 * edge
    ctx.lineTo(cap.left + i * BUCKET_PX, baseY - smoothH)
  }
  ctx.lineTo(cap.left + cap.width - 4, baseY)
  ctx.closePath()
  ctx.fill()

  ctx.fillStyle = sparkleFill
  ctx.beginPath()
  for (let i = 1; i < n - 1; i += 2) {
    const edge = Math.min(1, Math.min(i, n - 1 - i) / 5)
    const hh = cap.heights[i] * edge
    if (hh < 2.6) continue
    ctx.rect(cap.left + i * BUCKET_PX - 1, baseY - hh - 1.6, 2, 2)
  }
  ctx.fill()
}

function stepAndDrawWipePool(
  ctx: CanvasRenderingContext2D,
  wipePool: WipeParticlePool,
  baseFill: string,
  dtScale: number
): void {
  if (wipePool.count === 0) return
  ctx.fillStyle = baseFill
  ctx.beginPath()
  for (let i = wipePool.count - 1; i >= 0; i -= 1) {
    wipePool.x[i] += wipePool.vx[i] * dtScale
    wipePool.y[i] += wipePool.vy[i] * dtScale
    wipePool.vy[i] += 0.14 * dtScale
    wipePool.vx[i] *= 0.985
    wipePool.life[i] -= 0.024 * dtScale
    if (wipePool.life[i] <= 0) {
      const last = wipePool.count - 1
      if (i !== last) {
        wipePool.x[i] = wipePool.x[last]
        wipePool.y[i] = wipePool.y[last]
        wipePool.vx[i] = wipePool.vx[last]
        wipePool.vy[i] = wipePool.vy[last]
        wipePool.r[i] = wipePool.r[last]
        wipePool.life[i] = wipePool.life[last]
      }
      wipePool.count = last
      continue
    }
    const r = wipePool.r[i] * wipePool.life[i]
    ctx.moveTo(wipePool.x[i] + r, wipePool.y[i])
    ctx.arc(wipePool.x[i], wipePool.y[i], r, 0, TWO_PI)
  }
  ctx.fill()
}

function drawSnowCapsAndWipe(state: PrecipEngineState, dtScale: number): void {
  const { ctx, caps, wipePool, mouse, darkTheme } = state
  const baseFill = darkTheme ? 'rgba(241, 246, 255, 0.92)' : 'rgba(255, 255, 255, 0.96)'
  const sparkleFill = darkTheme ? 'rgba(255, 255, 255, 0.98)' : 'rgba(226, 232, 240, 0.95)'
  for (let c = 0; c < caps.length; c += 1) {
    const maxInCap = applyPointerWipeToCap(caps[c], mouse, wipePool)
    if (maxInCap >= 1.2) renderSingleSnowCap(ctx, caps[c], baseFill, sparkleFill)
  }
  stepAndDrawWipePool(ctx, wipePool, baseFill, dtScale)
}

interface LightningDomRefs {
  boltSvg: SVGSVGElement | null
  boltGlow: SVGPolylineElement | null
  boltLine: SVGPolylineElement | null
  boltBranch: SVGPolylineElement | null
  flash: HTMLDivElement | null
}

function buildBoltBranch(startX: number, startY: number): string {
  const dir = Math.random() < 0.5 ? -1 : 1
  const bx1 = startX + dir * (28 + Math.random() * 42)
  const by1 = startY + 28 + Math.random() * 34
  const bx2 = bx1 + dir * (18 + Math.random() * 38)
  const by2 = by1 + 26 + Math.random() * 36
  return `${Math.round(startX)},${Math.round(startY)} ${Math.round(bx1)},${Math.round(by1)} ${Math.round(bx2)},${Math.round(by2)}`
}

function triggerLightningBolt(
  refs: LightningDomRefs,
  timers: Set<ReturnType<typeof setTimeout>>
): void {
  const { boltSvg, boltGlow, boltLine, boltBranch, flash } = refs
  if (!boltSvg || !boltLine || !flash) return
  let x = 130 + Math.random() * 740
  let y = 0
  const points: string[] = [`${Math.round(x)},0`]
  let branchStart: [number, number] | null = null
  const endY = 300 + Math.random() * 170
  while (y < endY) {
    y += 32 + Math.random() * 44
    x += (Math.random() - 0.5) * 92
    points.push(`${Math.round(x)},${Math.round(y)}`)
    if (!branchStart && y > 110 && y < 260) branchStart = [x, y]
  }
  const mainPts = points.join(' ')
  boltLine.setAttribute('points', mainPts)
  boltGlow?.setAttribute('points', mainPts)
  if (boltBranch && branchStart) {
    boltBranch.setAttribute('points', buildBoltBranch(branchStart[0], branchStart[1]))
  }
  const sequence: ReadonlyArray<[number, number]> = [
    [0, 0.98],
    [75, 0.14],
    [140, 0.86],
    [250, 0]
  ]
  for (const [delayMs, opacity] of sequence) {
    const id = setTimeout(() => {
      timers.delete(id)
      boltSvg.style.opacity = String(opacity)
      flash.style.opacity = String(opacity * 0.32)
    }, delayMs)
    timers.add(id)
  }
}

interface PrecipSessionOptions {
  host: HTMLElement
  canvas: HTMLCanvasElement
  condition: HomeWeatherCondition
  darkTheme: boolean
  getLightningRefs: () => LightningDomRefs
}

function bindSnowPointerListeners(host: HTMLElement, mouse: PointerState): () => void {
  const onPointerMove = (event: PointerEvent): void => {
    const rect = host.getBoundingClientRect()
    const nx = event.clientX - rect.left
    mouse.vx = mouse.active ? nx - mouse.x : 0
    mouse.x = nx
    mouse.y = event.clientY - rect.top
    mouse.active = true
  }
  const onPointerLeave = (): void => {
    mouse.active = false
  }
  host.addEventListener('pointermove', onPointerMove, { passive: true })
  host.addEventListener('pointerleave', onPointerLeave, { passive: true })
  return () => {
    host.removeEventListener('pointermove', onPointerMove)
    host.removeEventListener('pointerleave', onPointerLeave)
  }
}

function syncPrecipCanvasGeometry(
  host: HTMLElement,
  canvas: HTMLCanvasElement,
  state: PrecipEngineState,
  isSnow: boolean
): void {
  state.width = host.clientWidth || window.innerWidth
  state.height = host.clientHeight || window.innerHeight
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  canvas.width = Math.max(1, Math.floor(state.width * dpr))
  canvas.height = Math.max(1, Math.floor(state.height * dpr))
  canvas.style.width = `${state.width}px`
  canvas.style.height = `${state.height}px`
  state.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  if (isSnow) state.caps = collectSnowCaps(host, state.caps)
}

function startPrecipSession(options: PrecipSessionOptions): () => void {
  const { host, canvas, condition, darkTheme, getLightningRefs } = options
  const ctx = canvas.getContext('2d')
  if (!ctx) return () => undefined

  const isSnow = condition === 'snow'
  const isStorm = condition === 'thunderstorm'
  const profile = resolveWeatherAtmosphereProfile(condition)
  const targetDrops = Math.max(24, Math.floor(profile.precipIntensity * (isSnow ? 170 : 280)))
  const state: PrecipEngineState = {
    ctx,
    drops: [],
    caps: [],
    wipePool: createWipePool(),
    mouse: { x: -9999, y: -9999, vx: 0, active: false },
    width: host.clientWidth || window.innerWidth,
    height: host.clientHeight || window.innerHeight,
    darkTheme
  }
  const boltTimers = new Set<ReturnType<typeof setTimeout>>()
  const syncGeometry = (): void => syncPrecipCanvasGeometry(host, canvas, state, isSnow)
  syncGeometry()
  for (let i = 0; i < targetDrops; i += 1) {
    state.drops.push(createInitialDrop(state.width, state.height, isSnow))
  }

  const resizeObserver =
    typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncGeometry) : null
  resizeObserver?.observe(host)
  const unbindPointer = isSnow ? bindSnowPointerListeners(host, state.mouse) : null

  let rafId = 0
  let lastTs = performance.now()
  let nextBoltAt = lastTs + 700 + Math.random() * 700

  const frame = (now: number): void => {
    if (document.visibilityState === 'hidden') {
      rafId = 0
      return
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

  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      if (rafId) {
        window.cancelAnimationFrame(rafId)
        rafId = 0
      }
      return
    }
    if (!rafId) {
      lastTs = performance.now()
      rafId = window.requestAnimationFrame(frame)
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  if (document.visibilityState !== 'hidden') rafId = window.requestAnimationFrame(frame)

  return () => {
    if (rafId) window.cancelAnimationFrame(rafId)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    resizeObserver?.disconnect()
    unbindPointer?.()
    for (const id of boltTimers) clearTimeout(id)
    boltTimers.clear()
  }
}

function LightningOverlay({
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
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          opacity: 0,
          pointerEvents: 'none'
        }}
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
      <Box ref={flashRef} sx={{ position: 'absolute', inset: 0, bgcolor: '#eaf2ff', opacity: 0 }} />
    </>
  )
}

function ActivePrecipCanvas({
  condition,
  darkTheme
}: {
  condition: HomeWeatherCondition
  darkTheme: boolean
}): React.JSX.Element {
  const layerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const boltSvgRef = useRef<SVGSVGElement | null>(null)
  const boltGlowRef = useRef<SVGPolylineElement | null>(null)
  const boltLineRef = useRef<SVGPolylineElement | null>(null)
  const boltBranchRef = useRef<SVGPolylineElement | null>(null)
  const flashRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const host = layerRef.current?.parentElement ?? null
    const canvas = canvasRef.current
    if (!host || !canvas) return undefined
    return startPrecipSession({
      host,
      canvas,
      condition,
      darkTheme,
      getLightningRefs: () => ({
        boltSvg: boltSvgRef.current,
        boltGlow: boltGlowRef.current,
        boltLine: boltLineRef.current,
        boltBranch: boltBranchRef.current,
        flash: flashRef.current
      })
    })
  }, [condition, darkTheme])

  return (
    <Box
      ref={layerRef}
      aria-hidden="true"
      data-phi-home-precip-canvas={condition}
      sx={{ position: 'absolute', inset: 0, zIndex: 2, pointerEvents: 'none', overflow: 'hidden' }}
    >
      <canvas ref={canvasRef} style={{ display: 'block', width: '100%', height: '100%' }} />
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
  const weather = useHomeWeather()
  const condition = conditionOverride ?? weather?.condition
  if (prefersReducedMotion || !condition || !PRECIP_CONDITIONS.has(condition)) {
    return null
  }
  return <ActivePrecipCanvas condition={condition} darkTheme={darkTheme} />
})
