import type { WorkspaceSidePanelMode } from '../workspaceSidePanelMode'
import { prefersReducedMotion } from '../motionTokens'

/**
 * macOS Genie Effect (神奇效果) renderer for right-side workspace panels.
 *
 * Uses a transient fixed-viewport `<canvas>` overlay (detached & zero-sized
 * when idle to keep 0 bytes of GPU backing store) and adaptive coalesced
 * device-pixel scanlines along a C∞ cosine S-curve funnel so panels pour
 * smoothly into/out of their top-right toolbar icon with zero overlap, zero
 * alpha stacking, and minimal GPU draw calls.
 */

const SIDE_PANEL_GENIE_CLOSE_MS = 440
const SIDE_PANEL_GENIE_OPEN_MS = 420
const SIDE_PANEL_GENIE_BUMP_RATIO = 0.82

const SKIPPED_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH'])
const COALESCE_TOLERANCE_PX = 0.65

interface GenieTargetRect {
  left: number
  right: number
  centerY: number
}

interface DirtyRect {
  x: number
  y: number
  w: number
  h: number
}

interface ActiveGenieJob {
  id: number
  mode: WorkspaceSidePanelMode
  direction: 'open' | 'close'
  panelEl: HTMLElement | null
  snapshot: HTMLCanvasElement
  winRect: { left: number; right: number; top: number; bottom: number; width: number; height: number }
  target: GenieTargetRect | null
  useSettledIconPosition: boolean
  duration: number
  startTime: number
  bumped: boolean
  onBump?: () => void
  onComplete?: () => void
}

let overlayCanvas: HTMLCanvasElement | null = null
let overlayCtx: CanvasRenderingContext2D | null = null
let activeJobs: ActiveGenieJob[] = []
let rafId: number | null = null
let nextJobId = 1
let lastDirtyRect: DirtyRect | null = null

function disposeJobSnapshot(job: ActiveGenieJob): void {
  job.snapshot.width = 0
  job.snapshot.height = 0
}

function easeOutCubic(t: number): number {
  const inv = 1 - t
  return 1 - inv * inv * inv
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}

function easeInOutSine(t: number): number {
  return -(Math.cos(Math.PI * t) - 1) / 2
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function ensureOverlayCanvas(): HTMLCanvasElement | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null
  if (!overlayCanvas || !overlayCanvas.isConnected) {
    const canvas = document.createElement('canvas')
    canvas.setAttribute('data-phi-genie-overlay', 'true')
    canvas.setAttribute('aria-hidden', 'true')
    Object.assign(canvas.style, {
      position: 'fixed',
      inset: '0',
      width: '100vw',
      height: '100vh',
      pointerEvents: 'none',
      zIndex: '60'
    })
    document.body.appendChild(canvas)
    overlayCanvas = canvas
    overlayCtx = canvas.getContext('2d')
    lastDirtyRect = null
  }
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const targetW = Math.round(window.innerWidth * dpr)
  const targetH = Math.round(window.innerHeight * dpr)
  if (overlayCanvas.width !== targetW || overlayCanvas.height !== targetH) {
    overlayCanvas.width = targetW
    overlayCanvas.height = targetH
    lastDirtyRect = null
  }
  return overlayCanvas
}

function releaseOverlayIfIdle(): void {
  if (activeJobs.length > 0) return
  if (rafId !== null) {
    window.cancelAnimationFrame(rafId)
    rafId = null
  }
  if (overlayCanvas) {
    // Release the fullscreen GPU backing texture completely when idle.
    overlayCanvas.width = 0
    overlayCanvas.height = 0
    overlayCanvas.remove()
    overlayCanvas = null
    overlayCtx = null
    lastDirtyRect = null
  }
}

function resolveIconTargetRect(
  mode: WorkspaceSidePanelMode,
  panelRect: { left: number },
  useSettledIconPosition: boolean
): GenieTargetRect {
  const iconEl = document.querySelector<HTMLButtonElement>(
    `[data-phi-workspace-panel-toggle="${mode}"]`
  )
  if (!iconEl) {
    const fallbackX = Math.min(window.innerWidth - 32, panelRect.left + 28)
    return { left: fallbackX - 10, right: fallbackX + 10, centerY: 22 }
  }
  const iRect = iconEl.getBoundingClientRect()
  let centerX = iRect.left + iRect.width / 2
  if (useSettledIconPosition) {
    const chromeEl = iconEl.closest<HTMLElement>('[data-phi-workspace-top-right-chrome="true"]')
    const targetRightAttr = chromeEl?.getAttribute('data-phi-target-right-px')
    const targetRightPx =
      targetRightAttr !== null && targetRightAttr !== undefined ? Number(targetRightAttr) : NaN
    if (chromeEl && Number.isFinite(targetRightPx)) {
      const chromeRect = chromeEl.getBoundingClientRect()
      const offsetFromChromeRight = chromeRect.right - centerX
      centerX = window.innerWidth - targetRightPx - offsetFromChromeRight
    }
  }
  const halfWidth = Math.max(8, Math.min(13, iRect.width * 0.4))
  return {
    left: centerX - halfWidth,
    right: centerX + halfWidth,
    centerY: iRect.top + iRect.height * 0.52
  }
}

/**
 * Zero-reflow text sampler: avoids `offsetParent` / `getBoundingClientRect`
 * inside the walk so snapshot capture triggers 0 forced synchronous layouts.
 */
function extractVisibleTextLines(panelEl: HTMLElement, maxLines: number): string[] {
  const lines: string[] = []
  const walker = document.createTreeWalker(panelEl, NodeFilter.SHOW_TEXT)
  let node: Node | null = walker.nextNode()
  let visited = 0
  while (node && lines.length < maxLines && visited < 80) {
    visited += 1
    const raw = node.textContent?.trim()
    if (raw && raw.length > 1) {
      const parent = node.parentElement
      if (
        parent &&
        !SKIPPED_TEXT_TAGS.has(parent.tagName) &&
        !parent.hidden &&
        parent.getAttribute('aria-hidden') !== 'true'
      ) {
        lines.push(raw.length > 48 ? `${raw.slice(0, 48)}…` : raw)
      }
    }
    node = walker.nextNode()
  }
  return lines
}

function createPanelGenieSnapshot(
  panelEl: HTMLElement,
  title: string,
  width: number,
  height: number
): HTMLCanvasElement {
  const offscreen = document.createElement('canvas')
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
  offscreen.width = Math.max(1, Math.round(width * dpr))
  offscreen.height = Math.max(1, Math.round(height * dpr))
  const ctx = offscreen.getContext('2d')
  if (!ctx) return offscreen
  ctx.scale(dpr, dpr)

  const computed = window.getComputedStyle(panelEl)
  const bg = computed.backgroundColor || 'rgba(255, 255, 255, 0.72)'
  const border = computed.borderColor || 'rgba(148, 163, 184, 0.28)'
  const textColor = computed.color || '#1e293b'
  const isDark =
    document.documentElement.dataset.theme === 'dark' ||
    (() => {
      const match = bg.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i)
      if (match) {
        const r = Number(match[1])
        const g = Number(match[2])
        const b = Number(match[3])
        return (r * 299 + g * 587 + b * 114) / 1000 < 128
      }
      return typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)').matches
        : false
    })()

  // Card body matching WorkspaceSidePanelSlotCard (16px radius) using its exact
  // computed backgroundColor without extra opaque white tinting.
  ctx.fillStyle = bg
  ctx.beginPath()
  ctx.roundRect(0.5, 0.5, width - 1, height - 1, 16)
  ctx.fill()

  ctx.strokeStyle = border
  ctx.lineWidth = 1
  ctx.stroke()

  // Header strip + title
  const headerH = 40
  ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(15, 23, 42, 0.03)'
  ctx.beginPath()
  ctx.roundRect(1, 1, width - 2, headerH, [15, 15, 0, 0])
  ctx.fill()

  ctx.fillStyle = textColor
  ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  ctx.fillText(title, 14, 25, Math.max(20, width - 64))

  // Subtle divider
  ctx.strokeStyle = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.08)'
  ctx.beginPath()
  ctx.moveTo(1, headerH + 0.5)
  ctx.lineTo(width - 1, headerH + 0.5)
  ctx.stroke()

  // Lightweight visual sampling of visible text & card blocks inside the panel
  const lines = extractVisibleTextLines(panelEl, 12).filter((line) => line !== title)
  ctx.font = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  const secondaryText = isDark ? 'rgba(226, 232, 240, 0.72)' : 'rgba(51, 65, 85, 0.78)'
  const cardFill = isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(15, 23, 42, 0.035)'
  let cursorY = headerH + 22
  const maxY = height - 20

  for (let idx = 0; idx < lines.length && cursorY < maxY; idx++) {
    if (idx % 3 === 0 && cursorY + 46 < maxY) {
      ctx.fillStyle = cardFill
      ctx.beginPath()
      ctx.roundRect(12, cursorY - 12, width - 24, 54, 10)
      ctx.fill()
    }
    ctx.fillStyle = secondaryText
    ctx.fillText(lines[idx], 22, cursorY + 4, Math.max(20, width - 44))
    cursorY += idx % 3 === 2 ? 28 : 19
  }

  return offscreen
}

function drawGenieJobFrame(
  ctx: CanvasRenderingContext2D,
  job: ActiveGenieJob,
  rawProgress: number,
  canvasDpr: number
): DirtyRect | null {
  if (!job.target) {
    job.target = resolveIconTargetRect(job.mode, job.winRect, job.useSettledIconPosition)
  }

  const progress = job.direction === 'close' ? rawProgress : 1 - rawProgress
  const alpha = 1 - clamp01((progress - 0.85) / 0.15)
  if (alpha <= 0.005) return null

  const { winRect, target, snapshot } = job

  // Phase 1 (0 ~ 0.48): side rails smoothly curve inward into a C∞ cosine S-curve funnel
  // Phase 2 (0.08 ~ 1.0): whole sheet glides upward along the stationary S-curve rails
  const funnelProgress = easeOutCubic(clamp01(progress / 0.48))
  const slideProgress = easeInOutCubic(clamp01((progress - 0.08) / 0.92))

  const winLeft = winRect.left
  const winRight = winRect.right
  const winTop = winRect.top
  const winBottom = winRect.bottom
  const leftDelta = winLeft - target.left
  const rightDelta = winRight - target.right

  // Smooth non-clamped top/bottom trajectories create natural liquid stretch with zero kinks
  const topSlide = easeInOutSine(Math.pow(slideProgress, 0.76))
  const bottomSlide = easeInOutSine(Math.pow(slideProgress, 1.18))

  const currentTopY = winTop + (target.centerY - winTop) * topSlide
  const currentBottomY = winBottom + (target.centerY - winBottom) * bottomSlide
  const currentHeight = Math.max(currentBottomY - currentTopY, 1)

  const invFunnelSpan = 1 / Math.max(winBottom - target.centerY, 1)

  // Tile destination scanlines on the exact device-pixel grid and coalesce
  // adjacent bands whose horizontal edges deviate by <0.65px. This guarantees
  // 0% overlap (no alpha stacking into white), 0% hairline gaps, and an 8x–500x
  // reduction in per-frame `drawImage` GPU calls.
  const yStartDev = Math.floor(currentTopY * canvasDpr)
  const yEndDev = Math.ceil(currentBottomY * canvasDpr)
  if (yStartDev >= yEndDev) return null

  const minBandDev = Math.max(1, Math.round(2 * canvasDpr))
  const topDev = currentTopY * canvasDpr
  const invTotalHeightDev = 1 / Math.max(1, currentHeight * canvasDpr)
  const invDpr = 1 / canvasDpr
  const snapW = snapshot.width
  const snapH = snapshot.height
  if (snapW <= 0 || snapH <= 0) return null

  // Analytic O(1) band sizing from |dx/dy| = (π/2) * f * |Δx| / H * sin(πu):
  // eliminates 2px probing loops and per-probe tuple allocations completely.
  const maxDeltaX = Math.max(Math.abs(leftDelta), Math.abs(rightDelta))
  const slopeFactor = Math.PI * 0.5 * funnelProgress * maxDeltaX * invFunnelSpan

  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY

  ctx.save()
  ctx.globalAlpha = alpha
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'low'

  let bandStartDev = yStartDev
  while (bandStartDev < yEndDev) {
    const sampleY = (bandStartDev + minBandDev * 0.5) * invDpr
    const u = clamp01((sampleY - target.centerY) * invFunnelSpan)
    const localSlope = slopeFactor * Math.sin(Math.PI * u)
    const jumpCss = localSlope > 1e-4 ? COALESCE_TOLERANCE_PX / localSlope : currentHeight
    const bandHeightDev = Math.max(minBandDev, Math.floor(jumpCss * canvasDpr))
    const bandEndDev = Math.min(bandStartDev + bandHeightDev, yEndDev)

    // Midpoint sampling halves the worst-case horizontal approximation error.
    const midY = (bandStartDev + bandEndDev) * 0.5 * invDpr
    const uMid = clamp01((midY - target.centerY) * invFunnelSpan)
    const edgeScale = 1 - funnelProgress * (0.5 + 0.5 * Math.cos(Math.PI * uMid))
    const sliceLeft = target.left + leftDelta * edgeScale
    const sliceRight = target.right + rightDelta * edgeScale
    const sliceWidth = Math.max(sliceRight - sliceLeft, 1)

    if (sliceLeft < minX) minX = sliceLeft
    if (sliceRight > maxX) maxX = sliceRight

    const destY = bandStartDev * invDpr
    const destH = (bandEndDev - bandStartDev) * invDpr
    const normStart = clamp01((bandStartDev - topDev) * invTotalHeightDev)
    const normEnd = clamp01((bandEndDev - topDev) * invTotalHeightDev)
    const srcY = Math.min(snapH - 1, normStart * snapH)
    const srcH = Math.max(0.5, Math.min(snapH - srcY, (normEnd - normStart) * snapH))

    ctx.drawImage(snapshot, 0, srcY, snapW, srcH, sliceLeft, destY, sliceWidth, destH)
    bandStartDev = bandEndDev
  }

  ctx.restore()

  if (minX === Number.POSITIVE_INFINITY) return null
  return {
    x: Math.floor(minX) - 2,
    y: Math.floor(currentTopY) - 2,
    w: Math.ceil(maxX - minX) + 4,
    h: Math.ceil(currentHeight) + 6
  }
}

function mergeDirtyRect(a: DirtyRect | null, b: DirtyRect): DirtyRect {
  if (!a) return b
  const minX = Math.min(a.x, b.x)
  const minY = Math.min(a.y, b.y)
  const maxX = Math.max(a.x + a.w, b.x + b.w)
  const maxY = Math.max(a.y + a.h, b.y + b.h)
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

function tickGenieLoop(now: number): void {
  const canvas = overlayCanvas
  const ctx = overlayCtx
  if (!canvas || !ctx || activeJobs.length === 0) {
    rafId = null
    releaseOverlayIfIdle()
    return
  }
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const targetW = Math.round(window.innerWidth * dpr)
  const targetH = Math.round(window.innerHeight * dpr)
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW
    canvas.height = targetH
    lastDirtyRect = null
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

  if (lastDirtyRect) {
    ctx.clearRect(
      lastDirtyRect.x - 4,
      lastDirtyRect.y - 4,
      lastDirtyRect.w + 8,
      lastDirtyRect.h + 8
    )
  } else {
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight)
  }

  let nextDirty: DirtyRect | null = null
  const remaining: ActiveGenieJob[] = []
  for (const job of activeJobs) {
    const rawProgress = clamp01((now - job.startTime) / job.duration)
    if (job.direction === 'close' && !job.bumped && rawProgress >= SIDE_PANEL_GENIE_BUMP_RATIO) {
      job.bumped = true
      job.onBump?.()
    }
    if (rawProgress < 1) {
      const bounds = drawGenieJobFrame(ctx, job, rawProgress, dpr)
      if (bounds) nextDirty = mergeDirtyRect(nextDirty, bounds)
      remaining.push(job)
    } else {
      if (job.direction === 'open' && job.panelEl) {
        job.panelEl.style.opacity = ''
      }
      disposeJobSnapshot(job)
      job.onComplete?.()
    }
  }

  lastDirtyRect = nextDirty
  activeJobs = remaining
  if (activeJobs.length > 0) {
    rafId = window.requestAnimationFrame(tickGenieLoop)
  } else {
    rafId = null
    releaseOverlayIfIdle()
  }
}

export function playSidePanelGenieAnimation(options: {
  mode: WorkspaceSidePanelMode
  panelEl: HTMLElement
  title: string
  direction: 'open' | 'close'
  useSettledIconPosition?: boolean
  deferTargetResolution?: boolean
  hidePanelDuringAnimation?: boolean
  onBump?: () => void
  onComplete?: () => void
}): () => void {
  if (prefersReducedMotion()) {
    options.onComplete?.()
    return () => {}
  }

  const canvas = ensureOverlayCanvas()
  if (!canvas) {
    options.onComplete?.()
    return () => {}
  }

  const rect = options.panelEl.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) {
    options.onComplete?.()
    return () => {}
  }

  // Cancel any existing genie job for the same panel mode
  activeJobs = activeJobs.filter((job) => {
    if (job.mode !== options.mode) return true
    if (job.direction === 'open' && job.panelEl) job.panelEl.style.opacity = ''
    disposeJobSnapshot(job)
    return false
  })

  const snapshot = createPanelGenieSnapshot(options.panelEl, options.title, rect.width, rect.height)
  const useSettledIconPosition = Boolean(options.useSettledIconPosition)
  const target = options.deferTargetResolution
    ? null
    : resolveIconTargetRect(options.mode, rect, useSettledIconPosition)

  const shouldHide = options.hidePanelDuringAnimation ?? options.direction === 'open'
  if (shouldHide) {
    options.panelEl.style.opacity = '0'
  }

  const jobId = nextJobId++
  const job: ActiveGenieJob = {
    id: jobId,
    mode: options.mode,
    direction: options.direction,
    panelEl: shouldHide ? options.panelEl : null,
    snapshot,
    winRect: {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height
    },
    target,
    useSettledIconPosition,
    duration: options.direction === 'close' ? SIDE_PANEL_GENIE_CLOSE_MS : SIDE_PANEL_GENIE_OPEN_MS,
    startTime: performance.now(),
    bumped: false,
    onBump: options.onBump,
    onComplete: options.onComplete
  }

  activeJobs.push(job)
  if (rafId === null) {
    rafId = window.requestAnimationFrame(tickGenieLoop)
  }

  return () => {
    const beforeLen = activeJobs.length
    activeJobs = activeJobs.filter((item) => {
      if (item.id !== jobId) return true
      disposeJobSnapshot(item)
      return false
    })
    if (activeJobs.length !== beforeLen && shouldHide) {
      options.panelEl.style.opacity = ''
    }
    releaseOverlayIfIdle()
  }
}

/**
 * Captures the live DOM slot card right before React unmounts it and launches
 * the macOS Genie Effect suction upward into the settled top-right icon.
 */
export function captureAndPlaySidePanelCloseGenie(
  mode: WorkspaceSidePanelMode,
  onBump?: () => void
): void {
  if (typeof document === 'undefined' || prefersReducedMotion()) return
  const panelEl = document.querySelector<HTMLElement>(
    `[data-phi-workspace-side-panel-slot="${mode}"]`
  )
  if (!panelEl) return
  playSidePanelGenieAnimation({
    mode,
    panelEl,
    title: panelEl.getAttribute('aria-label') || mode,
    direction: 'close',
    useSettledIconPosition: true,
    deferTargetResolution: true,
    hidePanelDuringAnimation: false,
    onBump
  })
}
