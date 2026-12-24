import type { HomeWeatherCondition } from '../../../../../shared/homeWeatherTypes'
import { resolveWeatherAtmosphereProfile } from './homeSkyPalette'

const BUCKET_PX = 4
const MAX_BUCKETS = 300
const MAX_SNOW_CAP_H = 19
const MAX_WIPE_BURST = 84
const TWO_PI = Math.PI * 2

/** Contiguous Structure-of-Arrays pool for zero-GC precipitation stepping. */
export interface PrecipDropPool {
  count: number
  x: Float32Array
  y: Float32Array
  v: Float32Array
  drift: Float32Array
  len: Float32Array
  sway: Float32Array
}

export interface SnowCapEntry {
  el: HTMLElement
  left: number
  top: number
  width: number
  buckets: number
  heights: Float32Array
  maxHeights: Float32Array
}

export interface WipeParticlePool {
  x: Float32Array
  y: Float32Array
  vx: Float32Array
  vy: Float32Array
  r: Float32Array
  life: Float32Array
  count: number
}

export interface PointerState {
  x: number
  y: number
  vx: number
  active: boolean
}

export interface PrecipEngineState {
  ctx: CanvasRenderingContext2D
  drops: PrecipDropPool
  caps: SnowCapEntry[]
  capsDirty: boolean
  wipePool: WipeParticlePool
  mouse: PointerState
  hostLeft: number
  hostTop: number
  width: number
  height: number
  darkThemeRef: { current: boolean }
}

export interface LightningDomRefs {
  boltSvg: SVGSVGElement | null
  boltGlow: SVGPolylineElement | null
  boltLine: SVGPolylineElement | null
  boltBranch: SVGPolylineElement | null
  flash: HTMLDivElement | null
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

function resetDropAt(pool: PrecipDropPool, idx: number, width: number, isSnow: boolean): void {
  pool.x[idx] = Math.random() * width
  pool.y[idx] = -12 - Math.random() * 24
  pool.v[idx] = isSnow ? 0.55 + Math.random() * 1.05 : 13 + Math.random() * 9
  pool.drift[idx] = isSnow ? (Math.random() - 0.5) * 0.65 : 2.1
  pool.len[idx] = isSnow ? 1.5 + Math.random() * 2.2 : 13 + Math.random() * 13
  pool.sway[idx] = Math.random() * TWO_PI
}

function createDropPool(
  count: number,
  width: number,
  height: number,
  isSnow: boolean
): PrecipDropPool {
  const pool: PrecipDropPool = {
    count,
    x: new Float32Array(count),
    y: new Float32Array(count),
    v: new Float32Array(count),
    drift: new Float32Array(count),
    len: new Float32Array(count),
    sway: new Float32Array(count)
  }
  for (let i = 0; i < count; i += 1) {
    resetDropAt(pool, i, width, isSnow)
    pool.y[i] = Math.random() * height
  }
  return pool
}

export function createPrecipEngineState(
  ctx: CanvasRenderingContext2D,
  host: HTMLElement,
  condition: HomeWeatherCondition,
  darkThemeRef: { current: boolean }
): PrecipEngineState {
  const isSnow = condition === 'snow'
  const profile = resolveWeatherAtmosphereProfile(condition)
  const targetDrops = Math.max(24, Math.floor(profile.precipIntensity * (isSnow ? 170 : 280)))
  const width = host.clientWidth || window.innerWidth
  const height = host.clientHeight || window.innerHeight
  return {
    ctx,
    drops: createDropPool(targetDrops, width, height, isSnow),
    caps: [],
    capsDirty: false,
    wipePool: createWipePool(),
    mouse: { x: -9999, y: -9999, vx: 0, active: false },
    hostLeft: 0,
    hostTop: 0,
    width,
    height,
    darkThemeRef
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

function buildMaxHeights(seed: number): Float32Array {
  const maxHeights = new Float32Array(MAX_BUCKETS)
  for (let b = 0; b < MAX_BUCKETS; b += 1) {
    const wave =
      0.54 + 0.34 * Math.abs(Math.sin(b * 0.13 + seed)) + 0.18 * Math.sin(b * 0.04 + seed * 2)
    maxHeights[b] = MAX_SNOW_CAP_H * wave
  }
  return maxHeights
}

export function collectSnowCaps(
  host: HTMLElement,
  existing: SnowCapEntry[],
  hostLeft?: number,
  hostTop?: number
): SnowCapEntry[] {
  let baseLeft = hostLeft
  let baseTop = hostTop
  if (baseLeft === undefined || baseTop === undefined) {
    const hostRect = host.getBoundingClientRect()
    baseLeft = hostRect.left
    baseTop = hostRect.top
  }
  const prevByEl = existing.length > 0 ? new Map<HTMLElement, SnowCapEntry>() : null
  if (prevByEl) {
    for (let i = 0; i < existing.length; i += 1) prevByEl.set(existing[i].el, existing[i])
  }

  const nodes = host.querySelectorAll<HTMLElement>('[data-phi-snow-cap="true"]')
  const next: SnowCapEntry[] = []
  for (const el of nodes) {
    const rect = el.getBoundingClientRect()
    if (rect.width < 12 || rect.height < 8) continue
    const prev = prevByEl?.get(el)
    const buckets = Math.min(MAX_BUCKETS, Math.max(1, Math.ceil(rect.width / BUCKET_PX)))
    next.push({
      el,
      left: rect.left - baseLeft,
      top: rect.top - baseTop,
      width: rect.width,
      buckets,
      heights: prev ? prev.heights : new Float32Array(MAX_BUCKETS),
      maxHeights: prev ? prev.maxHeights : buildMaxHeights(Math.random() * 100)
    })
  }
  return next
}

function tryAccumulateSnowflake(x: number, y: number, caps: SnowCapEntry[]): boolean {
  for (let c = 0; c < caps.length; c += 1) {
    const cap = caps[c]
    if (x <= cap.left || x >= cap.left + cap.width || y < cap.top - 2 || y >= cap.top + 8) {
      continue
    }
    const bucket = Math.min(cap.buckets - 1, Math.max(0, Math.floor((x - cap.left) / BUCKET_PX)))
    const limit = cap.maxHeights[bucket]
    if (cap.heights[bucket] < limit) {
      cap.heights[bucket] = Math.min(limit, cap.heights[bucket] + 0.65 + Math.random() * 0.45)
    }
    return true
  }
  return false
}

export function stepAndDrawRain(state: PrecipEngineState, dtScale: number): void {
  const { ctx, drops, width, height } = state
  ctx.strokeStyle = state.darkThemeRef.current
    ? 'rgba(186, 214, 255, 0.42)'
    : 'rgba(56, 118, 184, 0.32)'
  ctx.lineWidth = 1.05
  ctx.lineCap = 'round'
  ctx.beginPath()
  for (let i = 0; i < drops.count; i += 1) {
    const ny = drops.y[i] + drops.v[i] * dtScale
    const nx = drops.x[i] + drops.drift[i] * dtScale
    if (ny > height + 20 || nx > width + 24) {
      resetDropAt(drops, i, width, false)
    } else {
      drops.x[i] = nx
      drops.y[i] = ny
    }
    ctx.moveTo(drops.x[i], drops.y[i])
    ctx.lineTo(drops.x[i] - drops.drift[i] * 1.5, drops.y[i] - drops.len[i])
  }
  ctx.stroke()
}

export function stepAndDrawSnow(state: PrecipEngineState, dtScale: number): void {
  const { ctx, drops, caps, width, height } = state
  ctx.fillStyle = state.darkThemeRef.current
    ? 'rgba(248, 250, 255, 0.88)'
    : 'rgba(148, 163, 184, 0.62)'
  ctx.beginPath()
  for (let i = 0; i < drops.count; i += 1) {
    const sway = drops.sway[i] + 0.02 * dtScale
    const ny = drops.y[i] + drops.v[i] * dtScale
    const nx = drops.x[i] + (drops.drift[i] + Math.sin(sway) * 0.55) * dtScale
    drops.sway[i] = sway
    const out = ny > height + 16 || nx < -20 || nx > width + 20
    if (out || tryAccumulateSnowflake(nx, ny, caps)) {
      resetDropAt(drops, i, width, true)
    } else {
      drops.x[i] = nx
      drops.y[i] = ny
    }
    const r = drops.len[i]
    ctx.moveTo(drops.x[i] + r, drops.y[i])
    ctx.arc(drops.x[i], drops.y[i], r, 0, TWO_PI)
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

export function drawSnowCapsAndWipe(state: PrecipEngineState, dtScale: number): void {
  const { ctx, caps, wipePool, mouse } = state
  const dark = state.darkThemeRef.current
  const baseFill = dark ? 'rgba(241, 246, 255, 0.92)' : 'rgba(255, 255, 255, 0.96)'
  const sparkleFill = dark ? 'rgba(255, 255, 255, 0.98)' : 'rgba(226, 232, 240, 0.95)'
  for (let c = 0; c < caps.length; c += 1) {
    const maxInCap = applyPointerWipeToCap(caps[c], mouse, wipePool)
    if (maxInCap >= 1.2) renderSingleSnowCap(ctx, caps[c], baseFill, sparkleFill)
  }
  stepAndDrawWipePool(ctx, wipePool, baseFill, dtScale)
}

function buildBoltBranch(startX: number, startY: number): string {
  const dir = Math.random() < 0.5 ? -1 : 1
  const bx1 = startX + dir * (28 + Math.random() * 42)
  const by1 = startY + 28 + Math.random() * 34
  const bx2 = bx1 + dir * (18 + Math.random() * 38)
  const by2 = by1 + 26 + Math.random() * 36
  return `${Math.round(startX)},${Math.round(startY)} ${Math.round(bx1)},${Math.round(by1)} ${Math.round(bx2)},${Math.round(by2)}`
}

export function clearLightningTimers(
  timers: Set<ReturnType<typeof setTimeout>>,
  refs?: LightningDomRefs
): void {
  for (const id of timers) clearTimeout(id)
  timers.clear()
  if (refs?.boltSvg) refs.boltSvg.style.opacity = '0'
  if (refs?.flash) refs.flash.style.opacity = '0'
}

export function triggerLightningBolt(
  refs: LightningDomRefs,
  timers: Set<ReturnType<typeof setTimeout>>
): void {
  const { boltSvg, boltGlow, boltLine, boltBranch, flash } = refs
  if (!boltSvg || !boltLine || !flash) return
  clearLightningTimers(timers)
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
  if (boltBranch) {
    boltBranch.setAttribute(
      'points',
      branchStart ? buildBoltBranch(branchStart[0], branchStart[1]) : ''
    )
  }
  boltSvg.style.opacity = '0.98'
  flash.style.opacity = '0.3136'
  const sequence: ReadonlyArray<[number, number]> = [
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
