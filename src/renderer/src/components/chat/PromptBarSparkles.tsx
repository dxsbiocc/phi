import { useEffect, useRef, useSyncExternalStore } from 'react'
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

export class SparkAnimation {
  private frame = 0
  private last = performance.now()
  private width = 0
  private height = 0
  private due = 0
  private clock = 0
  private disposed = false
  private readonly sparks: Spark[] = []

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly context: CanvasRenderingContext2D
  ) {}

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
        if (this.frame) {
          cancelAnimationFrame(this.frame)
          this.frame = 0
        }
        return
      }
      if (!this.frame) {
        this.last = performance.now()
        this.frame = requestAnimationFrame(this.tick)
      }
    }
    if (hasDoc) {
      document.addEventListener('visibilitychange', onVisibility)
    }
    if (!(typeof document !== 'undefined' && document.hidden)) {
      this.frame = requestAnimationFrame(this.tick)
    }
    return () => {
      this.disposed = true
      if (this.frame) {
        cancelAnimationFrame(this.frame)
        this.frame = 0
      }
      if (hasDoc) {
        document.removeEventListener('visibilitychange', onVisibility)
      }
      observer.disconnect()
      this.context.clearRect(0, 0, this.width, this.height)
    }
  }

  private readonly resize = (): void => {
    const rect = this.canvas.getBoundingClientRect()
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    this.width = rect.width
    this.height = rect.height
    this.canvas.width = Math.round(this.width * dpr)
    this.canvas.height = Math.round(this.height * dpr)
    this.context.setTransform(dpr, 0, 0, dpr, 0, 0)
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
    this.context.fillStyle = SPARK_COLOR
    this.context.shadowColor = SPARK_COLOR
    this.context.shadowBlur = 6
    for (let index = this.sparks.length - 1; index >= 0; index -= 1) {
      const spark = this.sparks[index]
      spark.life += dt
      if (spark.life > spark.span) {
        this.sparks.splice(index, 1)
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
    this.context.globalAlpha = Math.min(1, Math.sin(progress * Math.PI) * 0.9 * twinkle) * edge
    this.context.beginPath()
    this.context.arc(
      spark.x + Math.sin(this.clock * 1.11 + spark.phase) * spark.sway,
      spark.y,
      spark.radius * twinkle,
      0,
      Math.PI * 2
    )
    this.context.fill()
  }
}

const subscribeReducedMotionStore = (onStoreChange: () => void): (() => void) =>
  subscribePrefersReducedMotion(() => onStoreChange())

const getServerReducedMotionSnapshot = (): boolean => false

export function PromptBarSparkles({ active }: { active: boolean }): React.JSX.Element {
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
      <span
        aria-hidden="true"
        data-phi-prompt-bar-sparkles="inactive"
        style={{ display: 'none' }}
      />
    )
  }

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-phi-prompt-bar-sparkles="active"
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
        borderRadius: 'inherit',
        zIndex: 0
      }}
    />
  )
}
