export interface OverlayThumbGeometryInput {
  scrollPos: number
  scrollSize: number
  clientSize: number
  trackStart: number
  trackLength: number
  minThumbSize?: number
}

export interface OverlayThumbGeometry {
  offset: number
  size: number
  maxScroll: number
  scrollableTrack: number
}

const DEFAULT_MIN_THUMB_SIZE = 28
const TRACK_INSET = 3
const THUMB_THICKNESS = 6
const HIDE_DELAY_MS = 650
const THUMB_BG = 'rgba(145, 158, 171, 0.45)'
const THUMB_BG_ACTIVE = 'rgba(145, 158, 171, 0.68)'

export function computeOverlayThumbGeometry({
  scrollPos,
  scrollSize,
  clientSize,
  trackStart,
  trackLength,
  minThumbSize = DEFAULT_MIN_THUMB_SIZE
}: OverlayThumbGeometryInput): OverlayThumbGeometry | null {
  const maxScroll = scrollSize - clientSize
  if (maxScroll <= 1 || clientSize <= 0 || trackLength <= 0) return null
  const clampedMin = Math.min(minThumbSize, trackLength)
  const rawSize = (clientSize / scrollSize) * trackLength
  const size = Math.min(trackLength, Math.max(clampedMin, rawSize))
  const scrollableTrack = Math.max(0, trackLength - size)
  const ratio = Math.min(1, Math.max(0, scrollPos / maxScroll))
  return {
    offset: trackStart + ratio * scrollableTrack,
    size,
    maxScroll,
    scrollableTrack
  }
}

type Axis = 'vertical' | 'horizontal'

interface AxisController {
  axis: Axis
  el: HTMLDivElement
  target: HTMLElement | null
  hideTimer: number
  releaseTimer: number
  dragRafId: number
  hovering: boolean
  dragging: boolean
  dragStartPointer: number
  dragStartScroll: number
  dragMaxScroll: number
  dragScrollableTrack: number
}

const OVERFLOW_CACHE_TTL_MS = 1000
let overflowCacheEpoch = 0
const overflowStyleCache = new WeakMap<
  HTMLElement,
  { x: string; y: string; ts: number; epoch: number }
>()

function readCachedOverflow(el: HTMLElement, axis: Axis): string {
  const now = performance.now()
  const cached = overflowStyleCache.get(el)
  if (cached && cached.epoch === overflowCacheEpoch && now - cached.ts < OVERFLOW_CACHE_TTL_MS) {
    return axis === 'vertical' ? cached.y : cached.x
  }
  const style = window.getComputedStyle(el)
  const entry = {
    x: style.overflowX,
    y: style.overflowY,
    ts: now,
    epoch: overflowCacheEpoch
  }
  overflowStyleCache.set(el, entry)
  return axis === 'vertical' ? entry.y : entry.x
}

function createThumbElement(axis: Axis): HTMLDivElement {
  const thumb = document.createElement('div')
  thumb.setAttribute('aria-hidden', 'true')
  thumb.dataset.phiGlobalOverlayThumb = axis
  Object.assign(thumb.style, {
    position: 'fixed',
    top: '0px',
    left: '0px',
    width: axis === 'vertical' ? `${THUMB_THICKNESS}px` : '0px',
    height: axis === 'horizontal' ? `${THUMB_THICKNESS}px` : '0px',
    borderRadius: '999px',
    backgroundColor: THUMB_BG,
    opacity: '0',
    pointerEvents: 'none',
    zIndex: '2000',
    transition: 'opacity 200ms ease, background-color 150ms ease'
  })
  return thumb
}

export function shouldSkipOverlayScrollbar(el: HTMLElement): boolean {
  if (el.dataset.phiOverlayScroll === 'true') return true
  if (el.dataset.phiNoOverlayScrollbar === 'true') return true
  if (el.getAttribute('role') === 'tablist') return true
  if (el.closest('.xterm')) return true
  return false
}

function scrollViewportRect(el: HTMLElement): {
  top: number
  left: number
  right: number
  bottom: number
  width: number
  height: number
} {
  if (el === document.documentElement || el === document.body) {
    const width = window.innerWidth
    const height = window.innerHeight
    return { top: 0, left: 0, right: width, bottom: height, width, height }
  }
  const rect = el.getBoundingClientRect()
  const top = rect.top + el.clientTop
  const left = rect.left + el.clientLeft
  const width = el.clientWidth
  const height = el.clientHeight
  return { top, left, right: left + width, bottom: top + height, width, height }
}

type ViewportRect = ReturnType<typeof scrollViewportRect>

function hideAxis(ctrl: AxisController, immediateRelease = false): void {
  window.clearTimeout(ctrl.hideTimer)
  ctrl.hideTimer = 0
  window.clearTimeout(ctrl.releaseTimer)
  ctrl.releaseTimer = 0
  ctrl.el.style.opacity = '0'
  ctrl.el.style.pointerEvents = 'none'
  ctrl.el.style.backgroundColor = THUMB_BG
  if (immediateRelease) {
    ctrl.el.style.willChange = ''
    ctrl.target = null
    return
  }
  ctrl.releaseTimer = window.setTimeout(() => {
    ctrl.releaseTimer = 0
    if (ctrl.el.style.opacity === '0') {
      ctrl.el.style.willChange = ''
      if (!ctrl.hovering && !ctrl.dragging) {
        ctrl.target = null
      }
    }
  }, 220)
}

function isAxisTargetLive(target: HTMLElement | null): target is HTMLElement {
  return Boolean(target && target.isConnected && target.clientWidth > 0 && target.clientHeight > 0)
}

function scheduleHide(ctrl: AxisController): void {
  window.clearTimeout(ctrl.hideTimer)
  ctrl.hideTimer = window.setTimeout(() => {
    if (!isAxisTargetLive(ctrl.target)) {
      hideAxis(ctrl, true)
      return
    }
    if (!ctrl.hovering && !ctrl.dragging) hideAxis(ctrl)
  }, HIDE_DELAY_MS)
}

function positionAxis(
  ctrl: AxisController,
  target: HTMLElement,
  sharedRect?: { value: ViewportRect | null }
): boolean {
  const isVertical = ctrl.axis === 'vertical'
  const scrollSize = isVertical ? target.scrollHeight : target.scrollWidth
  const clientSize = isVertical ? target.clientHeight : target.clientWidth
  if (scrollSize - clientSize <= 1 || clientSize <= THUMB_THICKNESS * 2) return false
  if (!isVertical && target.clientHeight <= 44 && target.scrollHeight - target.clientHeight <= 1) {
    return false
  }

  const overflowValue = readCachedOverflow(target, ctrl.axis)
  if (overflowValue === 'hidden' || overflowValue === 'clip') return false

  const rect = sharedRect
    ? (sharedRect.value ?? (sharedRect.value = scrollViewportRect(target)))
    : scrollViewportRect(target)
  if (rect.width <= THUMB_THICKNESS * 2 || rect.height <= THUMB_THICKNESS * 2) return false

  const geometry = computeOverlayThumbGeometry({
    scrollPos: isVertical ? target.scrollTop : target.scrollLeft,
    scrollSize,
    clientSize,
    trackStart: (isVertical ? rect.top : rect.left) + TRACK_INSET,
    trackLength: Math.max(0, (isVertical ? rect.height : rect.width) - TRACK_INSET * 2)
  })
  if (!geometry) return false

  window.clearTimeout(ctrl.releaseTimer)
  ctrl.releaseTimer = 0
  ctrl.target = target
  if (ctrl.el.style.willChange !== 'transform, opacity') {
    ctrl.el.style.willChange = 'transform, opacity'
  }
  if (isVertical) {
    const x = Math.max(0, rect.right - TRACK_INSET - THUMB_THICKNESS)
    ctrl.el.style.height = `${geometry.size}px`
    ctrl.el.style.width = `${THUMB_THICKNESS}px`
    ctrl.el.style.transform = `translate3d(${x}px, ${geometry.offset}px, 0)`
  } else {
    const y = Math.max(0, rect.bottom - TRACK_INSET - THUMB_THICKNESS)
    ctrl.el.style.width = `${geometry.size}px`
    ctrl.el.style.height = `${THUMB_THICKNESS}px`
    ctrl.el.style.transform = `translate3d(${geometry.offset}px, ${y}px, 0)`
  }
  ctrl.el.style.opacity = '1'
  ctrl.el.style.pointerEvents = 'auto'
  return true
}

function bindThumbInteractions(ctrl: AxisController): void {
  ctrl.el.addEventListener('pointerenter', () => {
    ctrl.hovering = true
    window.clearTimeout(ctrl.hideTimer)
    ctrl.el.style.backgroundColor = THUMB_BG_ACTIVE
  })

  ctrl.el.addEventListener('pointerleave', () => {
    ctrl.hovering = false
    if (!ctrl.dragging) {
      ctrl.el.style.backgroundColor = THUMB_BG
      scheduleHide(ctrl)
    }
  })

  ctrl.el.addEventListener('pointerdown', (event) => {
    const target = ctrl.target
    if (!target || !target.isConnected) return
    event.preventDefault()
    event.stopPropagation()
    const isVertical = ctrl.axis === 'vertical'
    const rect = scrollViewportRect(target)
    const geometry = computeOverlayThumbGeometry({
      scrollPos: isVertical ? target.scrollTop : target.scrollLeft,
      scrollSize: isVertical ? target.scrollHeight : target.scrollWidth,
      clientSize: isVertical ? target.clientHeight : target.clientWidth,
      trackStart: (isVertical ? rect.top : rect.left) + TRACK_INSET,
      trackLength: Math.max(0, (isVertical ? rect.height : rect.width) - TRACK_INSET * 2)
    })
    if (!geometry || geometry.scrollableTrack <= 0) return

    ctrl.dragging = true
    ctrl.dragStartPointer = isVertical ? event.clientY : event.clientX
    ctrl.dragStartScroll = isVertical ? target.scrollTop : target.scrollLeft
    ctrl.dragMaxScroll = geometry.maxScroll
    ctrl.dragScrollableTrack = geometry.scrollableTrack
    ctrl.el.style.backgroundColor = THUMB_BG_ACTIVE
    ctrl.el.setPointerCapture(event.pointerId)
  })

  let pendingDragPointer: number | null = null

  const flushDrag = (): void => {
    ctrl.dragRafId = 0
    if (pendingDragPointer === null || !ctrl.dragging || !ctrl.target || !ctrl.target.isConnected) {
      return
    }
    const isVertical = ctrl.axis === 'vertical'
    const delta = pendingDragPointer - ctrl.dragStartPointer
    const nextScroll = Math.min(
      ctrl.dragMaxScroll,
      Math.max(0, ctrl.dragStartScroll + (delta / ctrl.dragScrollableTrack) * ctrl.dragMaxScroll)
    )
    if (isVertical) {
      ctrl.target.scrollTop = nextScroll
    } else {
      ctrl.target.scrollLeft = nextScroll
    }
    positionAxis(ctrl, ctrl.target)
  }

  ctrl.el.addEventListener('pointermove', (event) => {
    if (!ctrl.dragging || !ctrl.target || !ctrl.target.isConnected) return
    pendingDragPointer = ctrl.axis === 'vertical' ? event.clientY : event.clientX
    if (ctrl.dragRafId === 0) {
      ctrl.dragRafId = window.requestAnimationFrame(flushDrag)
    }
  })

  const endDrag = (): void => {
    if (ctrl.dragRafId !== 0) {
      window.cancelAnimationFrame(ctrl.dragRafId)
      flushDrag()
    }
    pendingDragPointer = null
    if (!ctrl.dragging) return
    ctrl.dragging = false
    if (!ctrl.hovering) {
      ctrl.el.style.backgroundColor = THUMB_BG
      scheduleHide(ctrl)
    }
  }
  ctrl.el.addEventListener('pointerup', endDrag)
  ctrl.el.addEventListener('pointercancel', endDrag)
}

export function initGlobalOverlayScrollbars(): () => void {
  const vertical: AxisController = {
    axis: 'vertical',
    el: createThumbElement('vertical'),
    target: null,
    hideTimer: 0,
    releaseTimer: 0,
    dragRafId: 0,
    hovering: false,
    dragging: false,
    dragStartPointer: 0,
    dragStartScroll: 0,
    dragMaxScroll: 0,
    dragScrollableTrack: 0
  }
  const horizontal: AxisController = {
    axis: 'horizontal',
    el: createThumbElement('horizontal'),
    target: null,
    hideTimer: 0,
    releaseTimer: 0,
    dragRafId: 0,
    hovering: false,
    dragging: false,
    dragStartPointer: 0,
    dragStartScroll: 0,
    dragMaxScroll: 0,
    dragScrollableTrack: 0
  }

  let mounted = false
  const ensureMounted = (): boolean => {
    if (mounted) return true
    if (!document.body) return false
    document.body.appendChild(vertical.el)
    document.body.appendChild(horizontal.el)
    bindThumbInteractions(vertical)
    bindThumbInteractions(horizontal)
    mounted = true
    return true
  }

  let scrollRafId = 0
  let pendingScrollTarget: HTMLElement | null = null

  const flushScroll = (): void => {
    scrollRafId = 0
    const el = pendingScrollTarget
    pendingScrollTarget = null
    if (!el || !el.isConnected) return

    const sharedRect: { value: ViewportRect | null } = { value: null }
    if (positionAxis(vertical, el, sharedRect)) {
      scheduleHide(vertical)
    } else if (vertical.target === el) {
      hideAxis(vertical)
    }

    if (positionAxis(horizontal, el, sharedRect)) {
      scheduleHide(horizontal)
    } else if (horizontal.target === el) {
      hideAxis(horizontal)
    }
  }

  const onScroll = (event: Event): void => {
    if (!ensureMounted()) return
    const rawTarget = event.target
    const el =
      rawTarget instanceof HTMLElement
        ? rawTarget
        : rawTarget === document
          ? document.documentElement
          : null
    if (!el || shouldSkipOverlayScrollbar(el)) return

    pendingScrollTarget = el
    if (scrollRafId === 0) {
      scrollRafId = window.requestAnimationFrame(flushScroll)
    }
  }

  const onResize = (): void => {
    overflowCacheEpoch += 1
    hideAxis(vertical)
    hideAxis(horizontal)
  }

  let validateRafId = 0
  const scheduleTargetValidation = (): void => {
    if (!vertical.target && !horizontal.target) return
    if (validateRafId !== 0) return
    validateRafId = window.requestAnimationFrame(() => {
      validateRafId = 0
      if (vertical.target && !isAxisTargetLive(vertical.target)) {
        hideAxis(vertical, true)
      }
      if (horizontal.target && !isAxisTargetLive(horizontal.target)) {
        hideAxis(horizontal, true)
      }
    })
  }

  const onPointerDown = (event: PointerEvent): void => {
    const node = event.target instanceof Node ? event.target : null
    if (node && (vertical.el.contains(node) || horizontal.el.contains(node))) return
    if (
      (vertical.target && (!node || !vertical.target.contains(node))) ||
      (horizontal.target && (!node || !horizontal.target.contains(node)))
    ) {
      scheduleTargetValidation()
    }
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') scheduleTargetValidation()
  }

  window.addEventListener('scroll', onScroll, { capture: true, passive: true })
  window.addEventListener('resize', onResize, { passive: true })
  window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true })
  window.addEventListener('keydown', onKeyDown, { capture: true, passive: true })

  return () => {
    if (scrollRafId !== 0) {
      window.cancelAnimationFrame(scrollRafId)
      scrollRafId = 0
    }
    if (validateRafId !== 0) {
      window.cancelAnimationFrame(validateRafId)
      validateRafId = 0
    }
    if (vertical.dragRafId !== 0) {
      window.cancelAnimationFrame(vertical.dragRafId)
      vertical.dragRafId = 0
    }
    if (horizontal.dragRafId !== 0) {
      window.cancelAnimationFrame(horizontal.dragRafId)
      horizontal.dragRafId = 0
    }
    pendingScrollTarget = null
    window.removeEventListener('scroll', onScroll, { capture: true })
    window.removeEventListener('resize', onResize)
    window.removeEventListener('pointerdown', onPointerDown, { capture: true })
    window.removeEventListener('keydown', onKeyDown, { capture: true })
    hideAxis(vertical, true)
    hideAxis(horizontal, true)
    vertical.el.remove()
    horizontal.el.remove()
  }
}
