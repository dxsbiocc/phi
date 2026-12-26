import { memo, useEffect, useRef, useSyncExternalStore, type CSSProperties } from 'react'
import { prefersReducedMotion, subscribePrefersReducedMotion } from '../../lib/motionTokens'

// Adapted from React Bits PromptBar (TS-TW): https://reactbits.dev/micro/prompt-bar
// Keep the effect separate from the editor so changing effort never remounts the draft.
// The drift is ambient: typing must never speed it up or brighten it.
type Spark = {
  x: number
  y: number
  radius: number
  velocity: number
  sway: number
  phase: number
  life: number
  span: number
}

const SPARK_COLOR = '#b39dff'
const SPARK_SPRITE_SIZE = 32
const SPARK_SPRITE_HALF = SPARK_SPRITE_SIZE / 2
const SPARK_SPRITE_DRAW_SCALE = 4.2

const INACTIVE_STYLE: CSSProperties = { display: 'none' }
const CANVAS_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  pointerEvents: 'none',
  borderRadius: 'inherit',
  zIndex: 0
}

let cachedSparkSprite: HTMLCanvasElement | null | undefined

/**
 * Pre-renders a single soft radial-glow spark sprite once per process so
 * per-frame rendering uses GPU-accelerated `drawImage` instead of invoking
 * Canvas 2D `shadowBlur` (~1,800 Gaussian blurs/sec at 60fps).
 */
function getSparkSprite(): HTMLCanvasElement | null {
  if (cachedSparkSprite !== undefined) return cachedSparkSprite
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    cachedSparkSprite = null
    return null
  }
  const sprite = document.createElement('canvas')
  sprite.width = SPARK_SPRITE_SIZE
  sprite.height = SPARK_SPRITE_SIZE
  const ctx = sprite.getContext?.('2d')
  if (!ctx || typeof ctx.createRadialGradient !== 'function') {
    cachedSparkSprite = null
    return null
  }
  const grad = ctx.createRadialGradient(
    SPARK_SPRITE_HALF,
    SPARK_SPRITE_HALF,
    0,
    SPARK_SPRITE_HALF,
    SPARK_SPRITE_HALF,
    SPARK_SPRITE_HALF
  )
  grad.addColorStop(0, 'rgba(218, 206, 255, 1)')
  grad.addColorStop(0.24, 'rgba(179, 157, 255, 0.95)')
  grad.addColorStop(0.52, 'rgba(179, 157, 255, 0.32)')
  grad.addColorStop(1, 'rgba(179, 157, 255, 0)')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, SPARK_SPRITE_SIZE, SPARK_SPRITE_SIZE)
  cachedSparkSprite = sprite
  return sprite
}

export class SparkAnimation {
  private frame = 0
  private last = performance.now()
  private width = 0
  private height = 0
  private due = 0
  private clock = 0
  private disposed = false
  private readonly sparks: Spark[] = []
  private readonly sprite: HTMLCanvasElement | null

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly context: CanvasRenderingContext2D
  ) {
    this.sprite = typeof context.drawImage === 'function' ? getSparkSprite() : null
  }

  start(): () => void {
    this.disposed = false
    this.resize()
    for (let index = 0; index < 26; index += 1) this.spawn(true)
    const observer = new ResizeObserver(this.resize)
    observer.observe(this.canvas)
    const hasDoc =
      typeof document !== 'undefined' && typeof document.addEventListener === 'function'
    const onVisibility = (): void => {
      if (this.disposed) return
      if (typeof document !== 'undefined' && document.hidden) {
        this.stopLoop()
        return
      }
      this.ensureLoop()
    }
    if (hasDoc) {
      document.addEventListener('visibilitychange', onVisibility)
    }
    this.ensureLoop()
    return () => {
      this.disposed = true
      this.stopLoop()
      if (hasDoc) {
        document.removeEventListener('visibilitychange', onVisibility)
      }
      observer.disconnect()
      this.context.clearRect(0, 0, this.width, this.height)
    }
  }

  private stopLoop(): void {
    if (this.frame) {
      cancelAnimationFrame(this.frame)
      this.frame = 0
    }
  }

  private ensureLoop(): void {
    if (this.disposed || this.frame) return
    if (typeof document !== 'undefined' && document.hidden) return
    if (this.width <= 0 || this.height <= 0) return
    this.last = performance.now()
    this.frame = requestAnimationFrame(this.tick)
  }

  private readonly resize = (): void => {
    const rect = this.canvas.getBoundingClientRect()
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    this.width = rect.width
    this.height = rect.height
    this.canvas.width = Math.round(this.width * dpr)
    this.canvas.height = Math.round(this.height * dpr)
    this.context.setTransform(dpr, 0, 0, dpr, 0, 0)
    if (this.width <= 0 || this.height <= 0) {
      this.stopLoop()
    } else {
      this.ensureLoop()
    }
  }

  private spawn(burst: boolean): void {
    this.sparks.push({
      x: Math.random() * this.width,
      y: burst ? this.height * (0.2 + Math.random() * 0.8) : this.height + 3,
      radius: 0.9 + Math.random() * 1.1,
      velocity: -(7 + Math.random() * 9),
      sway: (Math.random() - 0.5) * 10,
      phase: Math.random() * Math.PI * 2,
      life: burst ? Math.random() * 1.2 : 0,
      span: 2.4 + Math.random() * 2.4
    })
  }

  private readonly tick = (now: number): void => {
    this.frame = 0
    if (this.disposed) return
    if (typeof document !== 'undefined' && document.hidden) return
    if (this.width <= 0 || this.height <= 0) return
    if (
      typeof document !== 'undefined' &&
      document.documentElement?.dataset?.phiGenieActive === 'true'
    ) {
      this.last = now
      this.frame = requestAnimationFrame(this.tick)
      return
    }
    const dt = Math.min(0.05, (now - this.last) / 1000)
    this.last = now
    this.clock += dt
    this.due += dt
    while (this.due > 0.14) {
      this.due -= 0.14
      if (this.sparks.length < 30) this.spawn(false)
    }
    this.drawSparks(dt)
    this.frame = requestAnimationFrame(this.tick)
  }

  private drawSparks(dt: number): void {
    this.context.clearRect(0, 0, this.width, this.height)
    if (!this.sprite) {
      this.context.fillStyle = SPARK_COLOR
    }
    for (let index = this.sparks.length - 1; index >= 0; index -= 1) {
      const spark = this.sparks[index]
      spark.life += dt
      if (spark.life > spark.span) {
        const last = this.sparks.pop()
        if (last && index < this.sparks.length) {
          this.sparks[index] = last
        }
        continue
      }
      this.drawSpark(spark, dt)
    }
    this.context.globalAlpha = 1
  }

  private drawSpark(spark: Spark, dt: number): void {
    const progress = spark.life / spark.span
    const twinkle = 0.7 + 0.3 * Math.sin(this.clock * 6.25 + spark.phase)
    spark.y += spark.velocity * dt
    if (spark.y < -4) {
      spark.y = this.height + 3
      spark.x = Math.random() * this.width
    }
    const edge = Math.min(1, Math.max(0, spark.y / 14), Math.max(0, (this.height - spark.y) / 14))
    const alpha = Math.min(1, Math.sin(progress * Math.PI) * 0.9 * twinkle) * edge
    if (alpha <= 0.005) return
    const drawX = spark.x + Math.sin(this.clock * 1.11 + spark.phase) * spark.sway
    const drawR = spark.radius * twinkle
    this.context.globalAlpha = alpha
    if (this.sprite) {
      const size = drawR * SPARK_SPRITE_DRAW_SCALE * 2
      const half = size * 0.5
      this.context.drawImage(this.sprite, drawX - half, spark.y - half, size, size)
      return
    }
    this.context.beginPath()
    this.context.arc(drawX, spark.y, drawR, 0, Math.PI * 2)
    this.context.fill()
  }
}

const subscribeReducedMotionStore = (onStoreChange: () => void): (() => void) =>
  subscribePrefersReducedMotion(() => onStoreChange())

const getServerReducedMotionSnapshot = (): boolean => false

export const PromptBarSparkles = memo(function PromptBarSparkles({
  active
}: {
  active: boolean
}): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const reducedMotion = useSyncExternalStore(
    subscribeReducedMotionStore,
    prefersReducedMotion,
    getServerReducedMotionSnapshot
  )

  const isActive = active && !reducedMotion

  useEffect(() => {
    const canvas = canvasRef.current
    if (!isActive || !canvas) return undefined
    const context = canvas.getContext('2d')
    if (!context) return undefined
    return new SparkAnimation(canvas, context).start()
  }, [isActive])

  if (!isActive) {
    return (
      <span aria-hidden="true" data-phi-prompt-bar-sparkles="inactive" style={INACTIVE_STYLE} />
    )
  }

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-phi-prompt-bar-sparkles="active"
      style={CANVAS_STYLE}
    />
  )
})
