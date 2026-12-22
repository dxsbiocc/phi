export const STACK_PEEK = 8
export const STACK_VISIBLE_BEHIND = 2
export const STACK_GAP = 8
export const STACK_FALLBACK_HEIGHT = 62
export const CARD_EXIT_DURATION_MS = 180
export const CARD_EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)'

const DISMISS_DISTANCE = 96
const DISMISS_VELOCITY = 0.25
const AXIS_LOCK = 6
const VELOCITY_WINDOW_MS = 80

export interface CardDragState {
  pointerId: number
  startX: number
  startY: number
  dx: number
  axis: 'x' | 'y' | null
  samples: Array<{ t: number; x: number }>
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

export function releaseVelocity(samples: Array<{ t: number; x: number }>): number {
  const last = samples[samples.length - 1]
  if (!last) return 0
  let first = last
  for (let i = samples.length - 1; i >= 0; i -= 1) {
    const sample = samples[i]
    if (!sample || last.t - sample.t > VELOCITY_WINDOW_MS) break
    first = sample
  }
  const dt = last.t - first.t
  return dt > 0 ? (last.x - first.x) / dt : 0
}

export function dismissDirection(dx: number, velocity: number): 1 | -1 | 0 {
  const flick = Math.abs(velocity) > DISMISS_VELOCITY && Math.sign(velocity) === Math.sign(dx)
  if (Math.abs(dx) < DISMISS_DISTANCE && !flick) return 0
  return (dx === 0 ? velocity : dx) > 0 ? 1 : -1
}

export function paintCardDrag(node: HTMLDivElement | null, x: number): void {
  if (!node) return
  node.style.transition = 'none'
  node.style.transform = x === 0 ? '' : `translateX(${x}px)`
  node.style.opacity = x === 0 ? '' : `${Math.max(1 - Math.abs(x) / 240, 0.35)}`
}

export function snapCardBack(node: HTMLDivElement | null): void {
  if (!node) return
  node.style.transition = prefersReducedMotion()
    ? 'none'
    : `transform 220ms ${CARD_EASE_OUT}, opacity 220ms ${CARD_EASE_OUT}`
  node.style.transform = ''
  node.style.opacity = ''
}

export function animateCardExit(node: HTMLDivElement | null, direction: 1 | -1): void {
  if (!node) return
  if (prefersReducedMotion()) {
    node.style.transition = `opacity ${CARD_EXIT_DURATION_MS}ms ${CARD_EASE_OUT}`
    node.style.opacity = '0'
    return
  }
  const travel = Math.max(node.offsetWidth * 0.45, 160)
  node.style.transition = `transform ${CARD_EXIT_DURATION_MS}ms ${CARD_EASE_OUT}, opacity ${CARD_EXIT_DURATION_MS}ms ${CARD_EASE_OUT}`
  node.style.transform = `translateX(${direction * travel}px)`
  node.style.opacity = '0'
}

export interface AdvanceCardDragInput {
  current: CardDragState
  clientX: number
  clientY: number
  timeStamp: number
  target: HTMLDivElement
  cardNode: HTMLDivElement | null
}

export function advanceCardDrag({
  current,
  clientX,
  clientY,
  timeStamp,
  target,
  cardNode
}: AdvanceCardDragInput): void {
  const dx = clientX - current.startX
  const dy = clientY - current.startY
  if (current.axis === null) {
    if (Math.abs(dx) < AXIS_LOCK && Math.abs(dy) < AXIS_LOCK) return
    current.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'
    if (current.axis === 'x') target.setPointerCapture(current.pointerId)
  }
  if (current.axis !== 'x') return
  current.dx = dx
  current.samples.push({ t: timeStamp, x: dx })
  if (current.samples.length > 12) current.samples.shift()
  paintCardDrag(cardNode, dx)
}
