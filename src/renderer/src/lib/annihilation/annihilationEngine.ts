export interface SampledParticleInput {
  x: number
  y: number
  /** Normalized horizontal coordinate within source rect [0, 1]. */
  nx: number
  /** Normalized vertical coordinate within source rect [0, 1]. */
  ny: number
  r: number
  g: number
  b: number
  a: number
  size: number
}

export interface VaporizeBurstOptions {
  /** Optional ember/accent RGB tuple blended at the disintegration wavefront edge. */
  accentRgb?: readonly [number, number, number]
  /** Optional deterministic RNG for unit tests. */
  random?: () => number
}

export interface PoofBurstOptions {
  darkTheme?: boolean
  accentRgb?: readonly [number, number, number]
  random?: () => number
}

/**
 * Structure-of-Arrays (SoA) particle burst representation.
 * Particles are pre-grouped by packed RGB key at creation time so 60fps Canvas2D
 * rendering changes `ctx.fillStyle` only a handful of times per frame with zero
 * per-frame string/object heap allocations.
 */
export interface AnnihilationBurst {
  readonly id: number
  readonly mode: 'vaporize' | 'poof'
  readonly count: number
  readonly accentR: number
  readonly accentG: number
  readonly accentB: number
  readonly x: Float32Array
  readonly y: Float32Array
  readonly vx: Float32Array
  readonly vy: Float32Array
  readonly size: Float32Array
  /** Negative while waiting for wavefront; >= 0 once particle is actively disintegrating. */
  readonly lifeMs: Float32Array
  readonly maxLifeMs: Float32Array
  readonly phase: Float32Array
  readonly r: Uint8Array
  readonly g: Uint8Array
  readonly b: Uint8Array
  readonly a: Uint8Array
  /** Packed 24-bit RGB key `(r << 16) | (g << 8) | b` for O(1) fillStyle cache lookup. */
  readonly rgbKey: Uint32Array
  /** 0 = crisp pixel shard, 1 = soft radial smoke puff */
  readonly kind: Uint8Array
  aliveCount: number
}

export const MAX_PARTICLES_PER_BURST = 1600
export const MAX_ACTIVE_BURSTS = 4
const MAX_RGB_CACHE_ENTRIES = 512
const TWO_PI = Math.PI * 2
const INV_255 = 1 / 255

let nextBurstId = 1
const rgbStringCache = new Map<number, string>()

function clampByte(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : value | 0
}

function packRgb(r: number, g: number, b: number): number {
  return ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff)
}

function resolveRgbStyle(key: number): string {
  const cached = rgbStringCache.get(key)
  if (cached !== undefined) return cached
  if (rgbStringCache.size >= MAX_RGB_CACHE_ENTRIES) {
    rgbStringCache.clear()
  }
  const style = `rgb(${(key >> 16) & 0xff},${(key >> 8) & 0xff},${key & 0xff})`
  rgbStringCache.set(key, style)
  return style
}

function allocateBurstBuffers(
  mode: 'vaporize' | 'poof',
  count: number,
  accent: readonly [number, number, number]
): AnnihilationBurst {
  return {
    id: nextBurstId++,
    mode,
    count,
    accentR: accent[0],
    accentG: accent[1],
    accentB: accent[2],
    x: new Float32Array(count),
    y: new Float32Array(count),
    vx: new Float32Array(count),
    vy: new Float32Array(count),
    size: new Float32Array(count),
    lifeMs: new Float32Array(count),
    maxLifeMs: new Float32Array(count),
    phase: new Float32Array(count),
    r: new Uint8Array(count),
    g: new Uint8Array(count),
    b: new Uint8Array(count),
    a: new Uint8Array(count),
    rgbKey: new Uint32Array(count),
    kind: new Uint8Array(count),
    aliveCount: count
  }
}

export function createVaporizeBurst(
  samples: readonly SampledParticleInput[],
  options: VaporizeBurstOptions = {}
): AnnihilationBurst | null {
  if (samples.length === 0) return null
  const rng = options.random ?? Math.random
  const step =
    samples.length > MAX_PARTICLES_PER_BURST ? samples.length / MAX_PARTICLES_PER_BURST : 1
  const count = Math.min(samples.length, MAX_PARTICLES_PER_BURST)
  const burst = allocateBurstBuffers('vaporize', count, options.accentRgb ?? [249, 115, 22])

  // Pre-sort selected indices by packed RGB once at burst creation (~0.04ms) so
  // 60fps Canvas2D rendering batches identical-color particles with minimal fillStyle switches.
  const order = new Int32Array(count)
  const sortKeys = new Uint32Array(count)
  for (let i = 0; i < count; i += 1) {
    const srcIdx = Math.min(samples.length - 1, Math.floor(i * step))
    const sample = samples[srcIdx]
    order[i] = srcIdx
    sortKeys[i] = packRgb(clampByte(sample.r), clampByte(sample.g), clampByte(sample.b))
  }
  const indices = Array.from({ length: count }, (_, idx) => idx)
  indices.sort((aIdx, bIdx) => sortKeys[aIdx] - sortKeys[bIdx])

  for (let i = 0; i < count; i += 1) {
    const sample = samples[order[indices[i]]]
    burst.x[i] = sample.x
    burst.y[i] = sample.y

    // Diagonal wavefront sweeping from bottom-left (0) toward top-right (1).
    const delay = (sample.nx * 0.72 + (1 - sample.ny) * 0.28) * 210 + rng() * 34
    burst.lifeMs[i] = delay > 0 ? -delay : 0
    burst.maxLifeMs[i] = 410 + rng() * 250

    const angle = -0.62 + (rng() - 0.5) * 0.95
    const speed = 26 + rng() * 68
    burst.vx[i] = Math.cos(angle) * speed
    burst.vy[i] = Math.sin(angle) * speed - (14 + rng() * 24)
    burst.size[i] = Math.max(1.6, sample.size * (0.88 + rng() * 0.34))
    burst.phase[i] = rng() * TWO_PI

    const cr = clampByte(sample.r)
    const cg = clampByte(sample.g)
    const cb = clampByte(sample.b)
    burst.r[i] = cr
    burst.g[i] = cg
    burst.b[i] = cb
    burst.a[i] = clampByte(sample.a)
    burst.rgbKey[i] = packRgb(cr, cg, cb)
    burst.kind[i] = 0
  }

  return burst
}

export function createPoofBurst(
  point: { x: number; y: number },
  options: PoofBurstOptions = {}
): AnnihilationBurst {
  const rng = options.random ?? Math.random
  const darkTheme = options.darkTheme ?? true
  const accent = options.accentRgb ?? [248, 113, 113]
  const puffCount = 44
  const sparkCount = 28
  const count = puffCount + sparkCount
  const burst = allocateBurstBuffers('poof', count, accent)
  const accentKey = packRgb(accent[0], accent[1], accent[2])

  for (let i = 0; i < count; i += 1) {
    const isPuff = i < puffCount
    const theta = (i / (isPuff ? puffCount : sparkCount)) * TWO_PI + (rng() - 0.5) * 0.35
    const radialOffset = isPuff ? rng() * 6 : rng() * 4
    burst.x[i] = point.x + Math.cos(theta) * radialOffset
    burst.y[i] = point.y + Math.sin(theta) * radialOffset

    const speed = isPuff ? 46 + rng() * 115 : 85 + rng() * 175
    burst.vx[i] = Math.cos(theta) * speed
    burst.vy[i] = Math.sin(theta) * speed - (isPuff ? 18 : 10)
    burst.size[i] = isPuff ? 7 + rng() * 11 : 1.8 + rng() * 2.2
    burst.lifeMs[i] = -(rng() * 22)
    burst.maxLifeMs[i] = isPuff ? 340 + rng() * 170 : 260 + rng() * 150
    burst.phase[i] = rng() * TWO_PI

    if (isPuff) {
      // Quantize puff shade to 8-step bands for high fillStyle cache hit rate.
      const rawShade = darkTheme ? 196 + ((rng() * 42) | 0) : 112 + ((rng() * 44) | 0)
      const shade = rawShade & 0xf8
      const cb = clampByte(shade + 8)
      burst.r[i] = shade
      burst.g[i] = shade
      burst.b[i] = cb
      burst.a[i] = darkTheme ? 132 : 116
      burst.rgbKey[i] = packRgb(shade, shade, cb)
      burst.kind[i] = 1
    } else {
      burst.r[i] = accent[0]
      burst.g[i] = accent[1]
      burst.b[i] = accent[2]
      burst.a[i] = 225
      burst.rgbKey[i] = accentKey
      burst.kind[i] = 0
    }
  }

  return burst
}

/**
 * Advances a burst by `dtMs` milliseconds in-place with zero heap allocations.
 * Returns `true` while at least one particle remains alive.
 */
export function stepAnnihilationBurst(burst: AnnihilationBurst, dtMs: number): boolean {
  const clampedDt = Math.min(40, Math.max(0.5, dtMs))
  const dtSec = clampedDt * 0.001
  const isPoof = burst.mode === 'poof'
  const drag = Math.pow(isPoof ? 0.06 : 0.42, dtSec)
  const curlAmpX = isPoof ? 18 : 34
  const curlAmpY = isPoof ? 14 : 24
  const liftY = isPoof ? 28 : 38
  const puffExpand = 16 * dtSec

  const { count, x, y, vx, vy, size, lifeMs, maxLifeMs, phase, kind } = burst
  let alive = 0

  for (let i = 0; i < count; i += 1) {
    const nextLife = lifeMs[i] + clampedDt
    const maxLife = maxLifeMs[i]
    if (nextLife >= maxLife) {
      lifeMs[i] = maxLife
      continue
    }
    lifeMs[i] = nextLife
    alive += 1

    // Waiting for diagonal wavefront arrival: keep pixel locked in place.
    if (nextLife <= 0) continue

    const ph = phase[i] + nextLife * 0.011
    const curlX = Math.cos(ph) * curlAmpX
    const curlY = Math.sin(ph * 1.3) * curlAmpY - liftY

    const nextVx = (vx[i] + curlX * dtSec) * drag
    const nextVy = (vy[i] + curlY * dtSec) * drag
    vx[i] = nextVx
    vy[i] = nextVy
    x[i] += nextVx * dtSec
    y[i] += nextVy * dtSec

    if (kind[i] === 1) {
      size[i] += puffExpand
    }
  }

  burst.aliveCount = alive
  return alive > 0
}

export function renderAnnihilationBurst(
  ctx: CanvasRenderingContext2D,
  burst: AnnihilationBurst
): void {
  const {
    count,
    x,
    y,
    size,
    lifeMs,
    maxLifeMs,
    r,
    g,
    b,
    a,
    rgbKey,
    kind,
    accentR,
    accentG,
    accentB
  } = burst

  let lastColorKey = -1

  for (let i = 0; i < count; i += 1) {
    const life = lifeMs[i]
    const maxLife = maxLifeMs[i]
    if (life >= maxLife) continue

    const baseAlpha = a[i] * INV_255
    if (baseAlpha <= 0.01) continue

    if (life <= 0) {
      const key = rgbKey[i]
      if (key !== lastColorKey) {
        ctx.fillStyle = resolveRgbStyle(key)
        lastColorKey = key
      }
      ctx.globalAlpha = baseAlpha
      const s = size[i]
      ctx.fillRect(x[i] - s * 0.5, y[i] - s * 0.5, s, s)
      continue
    }

    const progress = life / maxLife
    const invProgress = 1 - progress
    const alphaOut = baseAlpha * invProgress * invProgress
    if (alphaOut <= 0.012) continue

    if (kind[i] === 1) {
      const key = rgbKey[i]
      if (key !== lastColorKey) {
        ctx.fillStyle = resolveRgbStyle(key)
        lastColorKey = key
      }
      ctx.globalAlpha = alphaOut * 0.55
      ctx.beginPath()
      ctx.arc(x[i], y[i], size[i] * 0.5, 0, TWO_PI)
      ctx.fill()
      continue
    }

    const s = size[i] * (1 - progress * 0.42)
    if (s <= 0.35) continue

    // Brief quantized ember tint right as the wavefront fractures the pixel (progress < 0.18).
    let key = rgbKey[i]
    if (progress < 0.18) {
      const mix = (1 - progress / 0.18) * 0.55
      const invMix = 1 - mix
      const drawR = clampByte(r[i] * invMix + accentR * mix) & 0xf8
      const drawG = clampByte(g[i] * invMix + accentG * mix) & 0xf8
      const drawB = clampByte(b[i] * invMix + accentB * mix) & 0xf8
      key = packRgb(drawR, drawG, drawB)
    }

    if (key !== lastColorKey) {
      ctx.fillStyle = resolveRgbStyle(key)
      lastColorKey = key
    }
    ctx.globalAlpha = alphaOut
    ctx.fillRect(x[i] - s * 0.5, y[i] - s * 0.5, s, s)
  }

  ctx.globalAlpha = 1
}

type ActivityListener = (hasActiveBursts: boolean) => void

class AnnihilationStore {
  private readonly bursts: AnnihilationBurst[] = []
  private readonly listeners = new Set<ActivityListener>()

  get hasActiveBursts(): boolean {
    return this.bursts.length > 0
  }

  get hasSubscribers(): boolean {
    return this.listeners.size > 0
  }

  get activeBurstCount(): number {
    return this.bursts.length
  }

  enqueue(burst: AnnihilationBurst | null): boolean {
    if (!burst || burst.count === 0) return false
    const wasEmpty = this.bursts.length === 0
    if (this.bursts.length >= MAX_ACTIVE_BURSTS) {
      this.bursts.shift()
    }
    this.bursts.push(burst)
    if (wasEmpty) {
      this.notify(true)
    }
    return true
  }

  stepAndRender(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    dtMs: number
  ): boolean {
    ctx.clearRect(0, 0, width, height)
    for (let i = this.bursts.length - 1; i >= 0; i -= 1) {
      const burst = this.bursts[i]
      const alive = stepAnnihilationBurst(burst, dtMs)
      if (alive) {
        renderAnnihilationBurst(ctx, burst)
      } else {
        this.bursts.splice(i, 1)
      }
    }
    if (this.bursts.length === 0) {
      this.notify(false)
      return false
    }
    return true
  }

  clear(): void {
    if (this.bursts.length === 0) return
    this.bursts.length = 0
    this.notify(false)
  }

  subscribe(listener: ActivityListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(active: boolean): void {
    for (const listener of this.listeners) {
      listener(active)
    }
  }
}

export const annihilationStore = new AnnihilationStore()
