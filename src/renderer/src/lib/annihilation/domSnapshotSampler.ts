import {
  annihilationStore,
  createPoofBurst,
  createVaporizeBurst,
  MAX_PARTICLES_PER_BURST,
  type PoofBurstOptions,
  type SampledParticleInput,
  type VaporizeBurstOptions
} from './annihilationEngine'

const MAX_SAMPLE_WIDTH = 920
const MAX_SAMPLE_HEIGHT = 380
const MAX_CHILD_BOXES = 52
const MAX_TEXT_RECTS = 60

let scratchCanvas: HTMLCanvasElement | null = null

export function prefersReducedMotionEnabled(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

function isTransparentCssColor(color: string | null | undefined): boolean {
  if (!color || color === 'rgba(0, 0, 0, 0)' || color === 'transparent') return true
  const trimmed = color.trim().toLowerCase()
  return (
    trimmed === '' ||
    trimmed === 'transparent' ||
    trimmed === 'rgba(0, 0, 0, 0)' ||
    trimmed === 'rgba(0,0,0,0)'
  )
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function resolveFallbackSurfaceColor(element: HTMLElement): string {
  let cursor: HTMLElement | null = element
  let depth = 0
  while (cursor && depth < 6) {
    const bg = window.getComputedStyle(cursor).backgroundColor
    if (!isTransparentCssColor(bg)) return bg
    cursor = cursor.parentElement
    depth += 1
  }
  const dark =
    typeof document !== 'undefined' &&
    document.documentElement.getAttribute('data-mui-color-scheme') === 'dark'
  return dark ? 'rgba(30, 41, 59, 0.72)' : 'rgba(226, 232, 240, 0.85)'
}

interface SampleBounds {
  left: number
  top: number
  width: number
  height: number
  stride: number
  gridW: number
  gridH: number
}

function measureSampleBounds(element: HTMLElement): SampleBounds | null {
  const rawRect = element.getBoundingClientRect()
  if (rawRect.width < 6 || rawRect.height < 6) return null

  const viewportW = window.innerWidth || 1280
  const viewportH = window.innerHeight || 800
  const left = Math.max(0, rawRect.left)
  const top = Math.max(0, rawRect.top)
  const width = Math.min(MAX_SAMPLE_WIDTH, Math.min(viewportW, rawRect.right) - left)
  const height = Math.min(MAX_SAMPLE_HEIGHT, Math.min(viewportH, rawRect.bottom) - top)
  if (width < 6 || height < 6) return null

  const stride = clamp(Math.ceil(Math.sqrt((width * height) / 1150)), 3, 8)
  return {
    left,
    top,
    width,
    height,
    stride,
    gridW: Math.max(2, Math.ceil(width / stride)),
    gridH: Math.max(2, Math.ceil(height / stride))
  }
}

function paintDescendantBoxes(
  ctx: CanvasRenderingContext2D,
  element: HTMLElement,
  bounds: SampleBounds,
  borderColor: string
): void {
  const descendants = element.querySelectorAll<HTMLElement>(
    'svg, button, code, [data-phi-slot], .cm-line'
  )
  const maxBoxes = Math.min(descendants.length, MAX_CHILD_BOXES)
  for (let i = 0; i < maxBoxes; i += 1) {
    const child = descendants[i]
    const cRect = child.getBoundingClientRect()
    if (cRect.width < 2 || cRect.height < 2) continue
    const cx = cRect.left - bounds.left
    const cy = cRect.top - bounds.top
    if (cx >= bounds.width || cy >= bounds.height) continue
    if (cx + cRect.width <= 0 || cy + cRect.height <= 0) continue

    const cStyle = window.getComputedStyle(child)
    if (cStyle.visibility === 'hidden' || cStyle.opacity === '0') continue

    const isSvg = child.tagName.toLowerCase() === 'svg'
    if (!isSvg && isTransparentCssColor(cStyle.backgroundColor)) continue

    ctx.globalAlpha = isSvg ? 0.92 : 0.72
    ctx.fillStyle = isSvg ? cStyle.color || borderColor : cStyle.backgroundColor
    ctx.fillRect(
      cx,
      cy,
      Math.min(cRect.width, bounds.width - cx),
      Math.min(cRect.height, bounds.height - cy)
    )
  }
}

interface TextPaintContext {
  ctx: CanvasRenderingContext2D
  range: Range
  bounds: SampleBounds
  fallbackColor: string
  lastParent: HTMLElement | null
  lastColor: string
}

function paintSingleTextNode(
  paint: TextPaintContext,
  textNode: Node,
  remainingBudget: number
): number {
  const text = textNode.nodeValue
  if (!text || !text.trim()) return 0

  const parentEl = textNode.parentElement
  let textColor = paint.fallbackColor
  if (parentEl) {
    if (parentEl === paint.lastParent) {
      textColor = paint.lastColor
    } else {
      textColor = window.getComputedStyle(parentEl).color
      paint.lastParent = parentEl
      paint.lastColor = textColor
    }
  }
  paint.range.selectNodeContents(textNode)
  const rects = paint.range.getClientRects()
  paint.ctx.globalAlpha = 0.95
  paint.ctx.fillStyle = textColor || '#94a3b8'

  let painted = 0
  const { bounds } = paint
  for (let i = 0; i < rects.length && painted < remainingBudget; i += 1) {
    const tr = rects[i]
    if (tr.width < 2 || tr.height < 2) continue
    const tx = tr.left - bounds.left
    const ty = tr.top - bounds.top + tr.height * 0.18
    const th = Math.max(bounds.stride, tr.height * 0.62)
    if (tx >= bounds.width || ty >= bounds.height || tx + tr.width <= 0 || ty + th <= 0) continue
    paint.ctx.fillRect(
      tx,
      ty,
      Math.min(tr.width, bounds.width - tx),
      Math.min(th, bounds.height - ty)
    )
    painted += 1
  }
  return painted
}

function paintTextGlyphBars(
  ctx: CanvasRenderingContext2D,
  element: HTMLElement,
  bounds: SampleBounds,
  fallbackColor: string
): void {
  if (
    typeof document.createTreeWalker !== 'function' ||
    typeof document.createRange !== 'function'
  ) {
    return
  }
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  const paint: TextPaintContext = {
    ctx,
    range,
    bounds,
    fallbackColor,
    lastParent: null,
    lastColor: fallbackColor
  }
  let paintedTotal = 0
  let textNode = walker.nextNode()
  while (textNode && paintedTotal < MAX_TEXT_RECTS) {
    paintedTotal += paintSingleTextNode(paint, textNode, MAX_TEXT_RECTS - paintedTotal)
    textNode = walker.nextNode()
  }
  range.detach?.()
}

function extractParticlesFromGrid(
  imageData: Uint8ClampedArray,
  bounds: SampleBounds
): SampledParticleInput[] {
  const particles: SampledParticleInput[] = []
  const particleSize = Math.max(2, bounds.stride * 0.78)
  const { left, top, width, height, stride, gridW, gridH } = bounds

  for (let gy = 0; gy < gridH; gy += 1) {
    const py = gy * stride + stride * 0.5
    const ny = clamp(py / height, 0, 1)
    for (let gx = 0; gx < gridW; gx += 1) {
      const offset = (gy * gridW + gx) * 4
      const alpha = imageData[offset + 3]
      if (alpha < 22) continue
      const px = gx * stride + stride * 0.5
      particles.push({
        x: left + px,
        y: top + py,
        nx: clamp(px / width, 0, 1),
        ny,
        r: imageData[offset],
        g: imageData[offset + 1],
        b: imageData[offset + 2],
        a: alpha,
        size: particleSize
      })
      if (particles.length >= MAX_PARTICLES_PER_BURST) return particles
    }
  }
  return particles
}

export function sampleElementParticles(element: HTMLElement): SampledParticleInput[] {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    prefersReducedMotionEnabled()
  ) {
    return []
  }

  const bounds = measureSampleBounds(element)
  if (!bounds) return []

  if (!scratchCanvas) scratchCanvas = document.createElement('canvas')
  scratchCanvas.width = bounds.gridW
  scratchCanvas.height = bounds.gridH
  const ctx = scratchCanvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) {
    scratchCanvas.width = 0
    scratchCanvas.height = 0
    return []
  }

  try {
    const scale = 1 / bounds.stride
    ctx.clearRect(0, 0, bounds.gridW, bounds.gridH)
    ctx.save()
    ctx.scale(scale, scale)

    const rootStyle = window.getComputedStyle(element)
    const rootBg = !isTransparentCssColor(rootStyle.backgroundColor)
      ? rootStyle.backgroundColor
      : resolveFallbackSurfaceColor(element)
    const borderColor = !isTransparentCssColor(rootStyle.borderTopColor)
      ? rootStyle.borderTopColor
      : rootStyle.color || '#64748b'

    ctx.globalAlpha = 0.48
    ctx.fillStyle = rootBg
    ctx.fillRect(0, 0, bounds.width, bounds.height)

    ctx.globalAlpha = 0.9
    ctx.strokeStyle = borderColor
    ctx.lineWidth = Math.max(1.4, bounds.stride * 0.45)
    ctx.strokeRect(0.5, 0.5, Math.max(1, bounds.width - 1), Math.max(1, bounds.height - 1))

    paintDescendantBoxes(ctx, element, bounds, borderColor)
    paintTextGlyphBars(ctx, element, bounds, rootStyle.color)
    ctx.restore()

    const pixels = ctx.getImageData(0, 0, bounds.gridW, bounds.gridH).data
    return extractParticlesFromGrid(pixels, bounds)
  } catch {
    return []
  } finally {
    scratchCanvas.width = 0
    scratchCanvas.height = 0
  }
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

export function triggerElementAnnihilation(
  element: HTMLElement | null | undefined,
  options?: VaporizeBurstOptions
): boolean {
  if (
    !element ||
    !annihilationStore.hasSubscribers ||
    isDocumentHidden() ||
    prefersReducedMotionEnabled()
  ) {
    return false
  }
  const samples = sampleElementParticles(element)
  if (samples.length === 0) return false
  return annihilationStore.enqueue(createVaporizeBurst(samples, options))
}

export function triggerPoofAnnihilation(
  point: { x: number; y: number } | null | undefined,
  options?: PoofBurstOptions
): boolean {
  if (
    !point ||
    !annihilationStore.hasSubscribers ||
    isDocumentHidden() ||
    prefersReducedMotionEnabled()
  ) {
    return false
  }
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return false
  const darkTheme =
    options?.darkTheme ??
    (typeof document !== 'undefined' &&
      document.documentElement.getAttribute('data-mui-color-scheme') !== 'light')
  return annihilationStore.enqueue(createPoofBurst(point, { ...options, darkTheme }))
}
