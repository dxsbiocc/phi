import type { WorkspaceSidePanelMode } from '../workspaceSidePanelMode'
import { acquireUiTransitionBudget, prefersReducedMotion } from '../motionTokens'

/**
 * macOS Genie Effect (神奇效果) renderer for right-side workspace panels.
 *
 * Uses a persistent bounding-box-scoped `<canvas>` overlay (hidden via
 * `display: none` and collapsed to 0x0 when idle to keep 0 bytes of GPU backing
 * store while avoiding DOM teardown/recreation) and adaptive coalesced
 * device-pixel scanlines along a C∞ cosine S-curve funnel so panels pour
 * smoothly into/out of their top-right toolbar icon with synchronized width &
 * height convergence, zero overlap, and minimal GPU memory & draw calls.
 */

const SIDE_PANEL_GENIE_CLOSE_MS = 340
const SIDE_PANEL_GENIE_OPEN_MS = 320
const SIDE_PANEL_GENIE_BUMP_RATIO = 0.85

const SKIPPED_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH'])
const COALESCE_TOLERANCE_PX = 0.65
const OVERLAY_PADDING_PX = 20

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
  winRect: {
    left: number
    right: number
    top: number
    bottom: number
    width: number
    height: number
  }
  target: GenieTargetRect | null
  useSettledIconPosition: boolean
  duration: number
  /** -1 until anchored to the first rAF timestamp so frame 0 never skips. */
  startTime: number
  bumped: boolean
  onBump?: () => void
  onComplete?: () => void
}

let overlayCanvas: HTMLCanvasElement | null = null
let overlayCtx: CanvasRenderingContext2D | null = null
let overlayBox: DirtyRect | null = null
let activeJobs: ActiveGenieJob[] = []
let rafId: number | null = null
let nextJobId = 1
let lastDirtyRect: DirtyRect | null = null
let releaseTransitionBudget: (() => void) | null = null
const snapshotCanvasPool: HTMLCanvasElement[] = []

function acquireSnapshotCanvas(): HTMLCanvasElement {
  return snapshotCanvasPool.pop() ?? document.createElement('canvas')
}

function disposeJobSnapshot(job: ActiveGenieJob): void {
  job.snapshot.width = 0
  job.snapshot.height = 0
  if (snapshotCanvasPool.length < 4) {
    snapshotCanvasPool.push(job.snapshot)
  }
}

function easeOutPower(t: number, power: number): number {
  return 1 - Math.pow(1 - t, power)
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function computeJobsOverlayBox(jobs: readonly ActiveGenieJob[]): DirtyRect {
  const vw = window.innerWidth
  const vh = window.innerHeight
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY

  for (const job of jobs) {
    const r = job.winRect
    minX = Math.min(minX, r.left)
    maxX = Math.max(maxX, r.right)
    minY = Math.min(minY, r.top)
    maxY = Math.max(maxY, r.bottom)
    if (job.target) {
      minX = Math.min(minX, job.target.left)
      maxX = Math.max(maxX, job.target.right)
      minY = Math.min(minY, job.target.centerY)
      maxY = Math.max(maxY, job.target.centerY)
    } else {
      minY = 0
      maxX = vw
    }
  }

  if (!Number.isFinite(minX)) {
    return { x: 0, y: 0, w: Math.max(1, vw), h: Math.max(1, vh) }
  }

  const x = Math.max(0, Math.floor(minX - OVERLAY_PADDING_PX))
  const y = Math.max(0, Math.floor(minY - OVERLAY_PADDING_PX))
  const right = Math.min(vw, Math.ceil(maxX + OVERLAY_PADDING_PX))
  const bottom = Math.min(vh, Math.ceil(maxY + OVERLAY_PADDING_PX))
  return {
    x,
    y,
    w: Math.max(1, right - x),
    h: Math.max(1, bottom - y)
  }
}

function setGenieActiveFlag(active: boolean): void {
  if (active) {
    if (!releaseTransitionBudget) {
      releaseTransitionBudget = acquireUiTransitionBudget()
    }
  } else if (releaseTransitionBudget) {
    releaseTransitionBudget()
    releaseTransitionBudget = null
  }
}

function ensureOverlayCanvas(box: DirtyRect): HTMLCanvasElement | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null
  if (!overlayCanvas || !overlayCanvas.isConnected) {
    const canvas = document.createElement('canvas')
    canvas.setAttribute('data-phi-genie-overlay', 'true')
    canvas.setAttribute('aria-hidden', 'true')
    Object.assign(canvas.style, {
      position: 'fixed',
      pointerEvents: 'none',
      zIndex: '60'
    })
    document.body.appendChild(canvas)
    overlayCanvas = canvas
    overlayCtx = canvas.getContext('2d')
    overlayBox = null
    lastDirtyRect = null
  } else if (overlayCanvas.style.display === 'none') {
    overlayCanvas.style.display = ''
  }
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const targetW = Math.max(1, Math.round(box.w * dpr))
  const targetH = Math.max(1, Math.round(box.h * dpr))
  const needsResize =
    !overlayBox ||
    overlayBox.x > box.x ||
    overlayBox.y > box.y ||
    overlayBox.x + overlayBox.w < box.x + box.w ||
    overlayBox.y + overlayBox.h < box.y + box.h ||
    overlayCanvas.width < targetW ||
    overlayCanvas.height < targetH

  if (needsResize) {
    overlayBox = box
    overlayCanvas.style.left = `${box.x}px`
    overlayCanvas.style.top = `${box.y}px`
    overlayCanvas.style.width = `${box.w}px`
    overlayCanvas.style.height = `${box.h}px`
    overlayCanvas.width = targetW
    overlayCanvas.height = targetH
    lastDirtyRect = null
  }
  return overlayCanvas
}

function releaseOverlayIfIdle(): void {
  if (activeJobs.length > 0) return
  setGenieActiveFlag(false)
  if (rafId !== null) {
    window.cancelAnimationFrame(rafId)
    rafId = null
  }
  if (overlayCanvas) {
    if (overlayCtx && overlayBox) {
      overlayCtx.setTransform(1, 0, 0, 1, 0, 0)
      overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height)
    }
    overlayCanvas.width = 0
    overlayCanvas.height = 0
    overlayCanvas.style.display = 'none'
    overlayBox = null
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
  height: number,
  sampleBodyText: boolean
): HTMLCanvasElement {
  const offscreen = acquireSnapshotCanvas()
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
  offscreen.width = Math.max(1, Math.round(width * dpr))
  offscreen.height = Math.max(1, Math.round(height * dpr))
  const ctx = offscreen.getContext('2d')
  if (!ctx) return offscreen
  ctx.scale(dpr, dpr)

  const root = document.documentElement
  const isDark =
    root.dataset.theme === 'dark' ||
    (root.dataset.theme !== 'light' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches)

  let bg: string
  let border: string
  let textColor: string

  if (!sampleBodyText) {
    // Frame-0 open fast path: read inline CSS custom properties synced on :root
    // without calling getComputedStyle(panelEl), avoiding a synchronous style
    // recalculation flush across the newly revealed panel subtree.
    const translucent =
      panelEl.closest('[data-phi-workspace-side-panel-translucent="true"]') !== null
    const rootStyle = root.style
    bg = translucent
      ? isDark
        ? 'rgba(15, 23, 42, 0.32)'
        : 'rgba(255, 255, 255, 0.36)'
      : rootStyle.getPropertyValue('--phi-workspace-bg-color').trim() ||
        (isDark ? 'rgba(15, 23, 42, 0.84)' : 'rgba(255, 255, 255, 0.86)')
    border = translucent
      ? isDark
        ? 'rgba(255, 255, 255, 0.14)'
        : 'rgba(0, 0, 0, 0.09)'
      : rootStyle.getPropertyValue('--phi-workspace-border-color').trim() ||
        (isDark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(15, 23, 42, 0.09)')
    textColor = isDark ? '#f1f5f9' : '#1e293b'
  } else {
    const computed = window.getComputedStyle(panelEl)
    bg =
      computed.backgroundColor || (isDark ? 'rgba(15, 23, 42, 0.84)' : 'rgba(255, 255, 255, 0.72)')
    border = computed.borderColor || 'rgba(148, 163, 184, 0.28)'
    textColor = computed.color || (isDark ? '#f1f5f9' : '#1e293b')
  }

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

  // Skip DOM TreeWalker sampling on open (freshly mounted panels are often
  // still hydrating async content) to keep first-open snapshot capture < 0.3ms.
  if (sampleBodyText) {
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
  const alpha = 1 - clamp01((progress - 0.88) / 0.12)
  if (alpha <= 0.005) return null

  const { winRect, target, snapshot } = job

  // Synchronized C∞ convergence: all three axes start at t = 0 and reach 1.0
  // together at t = 1. Height uses a steeper ease-out exponent (2.35 vs 1.85)
  // to compensate for the ~2.5x–3x taller vertical span so width and height
  // stay visually proportional and arrive at 0 simultaneously.
  const funnelProgress = easeOutPower(progress, 1.85)
  const bottomSlide = easeOutPower(progress, 2.35)
  const topSlide = easeOutPower(progress, 2.8)

  const winLeft = winRect.left
  const winRight = winRect.right
  const winTop = winRect.top
  const winBottom = winRect.bottom
  const leftDelta = winLeft - target.left
  const rightDelta = winRight - target.right

  const currentTopY = winTop + (target.centerY - winTop) * topSlide
  const currentBottomY = winBottom + (target.centerY - winBottom) * bottomSlide
  const currentHeight = Math.max(currentBottomY - currentTopY, 1)

  const invFunnelSpan = 1 / Math.max(winBottom - target.centerY, 1)

  // Tile destination scanlines on the exact device-pixel grid with bounded
  // analytic band sizing so zero-slope endpoints (u=0 or u=1) never jump past
  // the curved waist of the funnel.
  const yStartDev = Math.floor(currentTopY * canvasDpr)
  const yEndDev = Math.ceil(currentBottomY * canvasDpr)
  if (yStartDev >= yEndDev) return null

  const minBandDev = Math.max(1, Math.round(2 * canvasDpr))
  const maxBandDev = Math.max(minBandDev, Math.round(12 * canvasDpr))
  const topDev = currentTopY * canvasDpr
  const invTotalHeightDev = 1 / Math.max(1, currentHeight * canvasDpr)
  const invDpr = 1 / canvasDpr
  const snapW = snapshot.width
  const snapH = snapshot.height
  if (snapW <= 0 || snapH <= 0) return null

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
    const probeEndDev = Math.min(bandStartDev + maxBandDev, yEndDev)
    const sampleY = (bandStartDev + probeEndDev) * 0.5 * invDpr
    const u = clamp01((sampleY - target.centerY) * invFunnelSpan)
    const localSlope = slopeFactor * Math.sin(Math.PI * u)
    const jumpCss = localSlope > 1e-4 ? COALESCE_TOLERANCE_PX / localSlope : 12
    const bandHeightDev = Math.min(
      maxBandDev,
      Math.max(minBandDev, Math.floor(jumpCss * canvasDpr))
    )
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
  if (activeJobs.length === 0) {
    rafId = null
    releaseOverlayIfIdle()
    return
  }

  for (const job of activeJobs) {
    if (!job.target) {
      job.target = resolveIconTargetRect(job.mode, job.winRect, job.useSettledIconPosition)
    }
  }

  const box = computeJobsOverlayBox(activeJobs)
  const canvas = ensureOverlayCanvas(box)
  const ctx = overlayCtx
  const activeBox = overlayBox
  if (!canvas || !ctx || !activeBox) {
    rafId = null
    releaseOverlayIfIdle()
    return
  }

  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  // Translate canvas space so all drawing stays in viewport CSS coordinates
  // while the GPU backing texture covers only the active panel+icon bounding box.
  ctx.setTransform(dpr, 0, 0, dpr, -activeBox.x * dpr, -activeBox.y * dpr)

  if (lastDirtyRect) {
    ctx.clearRect(
      lastDirtyRect.x - 4,
      lastDirtyRect.y - 4,
      lastDirtyRect.w + 8,
      lastDirtyRect.h + 8
    )
  } else {
    ctx.clearRect(activeBox.x, activeBox.y, activeBox.w, activeBox.h)
  }

  let nextDirty: DirtyRect | null = null
  const remaining: ActiveGenieJob[] = []
  for (const job of activeJobs) {
    if (job.startTime < 0) {
      job.startTime = now
    }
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
        job.panelEl.style.visibility = ''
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
  precomputedRect?: {
    left: number
    right: number
    top: number
    bottom: number
    width: number
    height: number
  }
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

  const rect = options.precomputedRect ?? options.panelEl.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) {
    options.onComplete?.()
    return () => {}
  }

  // Cancel any existing genie job for the same panel mode
  activeJobs = activeJobs.filter((job) => {
    if (job.mode !== options.mode) return true
    if (job.direction === 'open' && job.panelEl) job.panelEl.style.visibility = ''
    disposeJobSnapshot(job)
    return false
  })

  const snapshot = createPanelGenieSnapshot(
    options.panelEl,
    options.title,
    rect.width,
    rect.height,
    options.direction === 'close'
  )
  const useSettledIconPosition = Boolean(options.useSettledIconPosition)
  const target = options.deferTargetResolution
    ? null
    : resolveIconTargetRect(options.mode, rect, useSettledIconPosition)

  const shouldHide = options.hidePanelDuringAnimation ?? options.direction === 'open'
  if (shouldHide) {
    // visibility:hidden skips the GPU backdrop-filter blur pass on the hidden
    // real DOM card while the Genie overlay animates, unlike opacity:0.
    options.panelEl.style.visibility = 'hidden'
  }

  const now = performance.now()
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
    startTime: !options.deferTargetResolution && options.direction === 'open' ? now - 14 : -1,
    bumped: false,
    onBump: options.onBump,
    onComplete: options.onComplete
  }

  activeJobs.push(job)
  setGenieActiveFlag(true)
  const canvas = ensureOverlayCanvas(computeJobsOverlayBox(activeJobs))
  if (!canvas) {
    activeJobs = activeJobs.filter((item) => item.id !== jobId)
    if (shouldHide) options.panelEl.style.visibility = ''
    disposeJobSnapshot(job)
    releaseOverlayIfIdle()
    options.onComplete?.()
    return () => {}
  }

  if (rafId === null) {
    if (!options.deferTargetResolution) {
      tickGenieLoop(now)
    } else {
      rafId = window.requestAnimationFrame(tickGenieLoop)
    }
  }

  return () => {
    const beforeLen = activeJobs.length
    activeJobs = activeJobs.filter((item) => {
      if (item.id !== jobId) return true
      disposeJobSnapshot(item)
      return false
    })
    if (activeJobs.length !== beforeLen && shouldHide) {
      options.panelEl.style.visibility = ''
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
