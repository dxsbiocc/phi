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
  hovering: boolean
  dragging: boolean
  dragStartPointer: number
  dragStartScroll: number
  dragMaxScroll: number
  dragScrollableTrack: number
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
    transition: 'opacity 200ms ease, background-color 150ms ease',
    willChange: 'transform, opacity'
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

function hideAxis(ctrl: AxisController): void {
  window.clearTimeout(ctrl.hideTimer)
  ctrl.hideTimer = 0
  ctrl.el.style.opacity = '0'
  ctrl.el.style.pointerEvents = 'none'
  ctrl.el.style.backgroundColor = THUMB_BG
}

function scheduleHide(ctrl: AxisController): void {
  window.clearTimeout(ctrl.hideTimer)
  ctrl.hideTimer = window.setTimeout(() => {
    if (!ctrl.hovering && !ctrl.dragging) hideAxis(ctrl)
  }, HIDE_DELAY_MS)
}

function positionAxis(ctrl: AxisController, target: HTMLElement): boolean {
  const rect = scrollViewportRect(target)
  if (rect.width <= THUMB_THICKNESS * 2 || rect.height <= THUMB_THICKNESS * 2) return false
  const style = window.getComputedStyle(target)
  const overflowValue = ctrl.axis === 'vertical' ? style.overflowY : style.overflowX
  if (overflowValue === 'hidden' || overflowValue === 'clip') return false

  const isVertical = ctrl.axis === 'vertical'
  if (!isVertical && rect.height <= 44 && target.scrollHeight - target.clientHeight <= 1) {
    return false
  }
  const geometry = computeOverlayThumbGeometry({
    scrollPos: isVertical ? target.scrollTop : target.scrollLeft,
    scrollSize: isVertical ? target.scrollHeight : target.scrollWidth,
    clientSize: isVertical ? target.clientHeight : target.clientWidth,
    trackStart: (isVertical ? rect.top : rect.left) + TRACK_INSET,
    trackLength: Math.max(0, (isVertical ? rect.height : rect.width) - TRACK_INSET * 2)
  })
  if (!geometry) return false

  ctrl.target = target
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

  ctrl.el.addEventListener('pointermove', (event) => {
    if (!ctrl.dragging || !ctrl.target || !ctrl.target.isConnected) return
    const isVertical = ctrl.axis === 'vertical'
    const delta = (isVertical ? event.clientY : event.clientX) - ctrl.dragStartPointer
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
  })

  const endDrag = (): void => {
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

    if (positionAxis(vertical, el)) {
      scheduleHide(vertical)
    } else if (vertical.target === el) {
      hideAxis(vertical)
    }

    if (positionAxis(horizontal, el)) {
      scheduleHide(horizontal)
    } else if (horizontal.target === el) {
      hideAxis(horizontal)
    }
  }

  const onResize = (): void => {
    hideAxis(vertical)
    hideAxis(horizontal)
  }

  window.addEventListener('scroll', onScroll, { capture: true, passive: true })
  window.addEventListener('resize', onResize, { passive: true })

  return () => {
    window.removeEventListener('scroll', onScroll, { capture: true })
    window.removeEventListener('resize', onResize)
    hideAxis(vertical)
    hideAxis(horizontal)
    vertical.el.remove()
    horizontal.el.remove()
  }
}
