import { memo, useEffect, useRef, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { annihilationStore } from '../lib/annihilation/annihilationEngine'

const subscribeAnnihilation = (listener: () => void): (() => void) =>
  annihilationStore.subscribe(listener)
const getAnnihilationSnapshot = (): boolean => annihilationStore.hasActiveBursts
const getAnnihilationServerSnapshot = (): boolean => false

const PORTAL_CANVAS_STYLE = {
  position: 'fixed',
  inset: 0,
  width: '100vw',
  height: '100vh',
  pointerEvents: 'none',
  zIndex: 9999
} as const

/**
 * Shared top-level micro-particle annihilation overlay portal.
 *
 * Resource discipline:
 * - Renders `null` (0 DOM nodes, 0 GPU backing textures, 0 RAF callbacks)
 *   whenever no deletion burst is active.
 * - Mounts a `pointer-events: none` fixed `<canvas>` only for the ~650ms
 *   duration of an active burst, then zeroes `width/height` and unmounts
 *   immediately when the last particle finishes.
 */
export const AnnihilationPortal = memo(function AnnihilationPortal(): React.JSX.Element | null {
  const active = useSyncExternalStore(
    subscribeAnnihilation,
    getAnnihilationSnapshot,
    getAnnihilationServerSnapshot
  )
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    if (!active || typeof window === 'undefined') return
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) {
      annihilationStore.clear()
      return
    }

    let logicalW = 0
    let logicalH = 0
    const syncCanvasSize = (): void => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      logicalW = Math.max(1, window.innerWidth)
      logicalH = Math.max(1, window.innerHeight)
      canvas.width = Math.round(logicalW * dpr)
      canvas.height = Math.round(logicalH * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }

    syncCanvasSize()
    window.addEventListener('resize', syncCanvasSize, { passive: true })

    let rafId = 0
    let lastTime = performance.now()
    let cancelled = false

    const handleVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') annihilationStore.clear()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)

    const frame = (now: number): void => {
      if (cancelled) return
      const dtMs = Math.min(40, Math.max(1, now - lastTime))
      lastTime = now
      if (annihilationStore.stepAndRender(ctx, logicalW, logicalH, dtMs) && !cancelled) {
        rafId = window.requestAnimationFrame(frame)
      }
    }
    rafId = window.requestAnimationFrame(frame)

    return () => {
      cancelled = true
      if (rafId) window.cancelAnimationFrame(rafId)
      window.removeEventListener('resize', syncCanvasSize)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      canvas.width = 0
      canvas.height = 0
    }
  }, [active])

  if (!active || typeof document === 'undefined' || !document.body) {
    return null
  }

  return createPortal(
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-phi-annihilation-portal="true"
      style={PORTAL_CANVAS_STYLE}
    />,
    document.body
  )
})
