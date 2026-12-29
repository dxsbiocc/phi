import type { CSSProperties } from 'react'

export type AnimatedListMode = 'pop' | 'slide' | 'fade' | 'none'
export type RowRevealState = 'in' | 'above' | 'below'

export const ROW_SELECTOR = '[data-phi-animated-row="true"]'

export const HIDDEN_POSE: Record<
  Exclude<AnimatedListMode, 'none'>,
  Record<'above' | 'below', string>
> = {
  pop: {
    above: 'translate3d(0, -14px, 0) scale(0.82)',
    below: 'translate3d(0, 16px, 0) scale(0.82)'
  },
  slide: {
    above: 'translate3d(0, -28px, 0) scale(0.96)',
    below: 'translate3d(0, 28px, 0) scale(0.96)'
  },
  fade: {
    above: 'translate3d(0, -6px, 0)',
    below: 'translate3d(0, 6px, 0)'
  }
}

const SPRING_EASE =
  'linear(0, 0.0603, 0.2033, 0.3821, 0.5633, 0.7258, 0.8584, 0.9574, 1.0242, 1.0634, 1.0809, 1.0828, 1.0747, 1.0613, 1.046, 1.0313, 1.0186, 1.0085, 1.0012, 0.9965, 0.994, 0.9931, 0.9933, 0.9941, 0.9953, 0.9966, 0.9978, 0.9988, 1)'

const smootherstep = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10)

export const ANIMATED_LIST_FADE_MASK = (() => {
  const steps = [0, 0.15, 0.3, 0.45, 0.6, 0.75, 0.9, 1]
  const top = steps.map(
    (t) => `rgba(0, 0, 0, ${smootherstep(t).toFixed(3)}) calc(var(--al-fade-top, 0px) * ${t})`
  )
  const bottom = [...steps]
    .reverse()
    .map(
      (t) =>
        `rgba(0, 0, 0, ${smootherstep(t).toFixed(3)}) calc(100% - var(--al-fade-bottom, 0px) * ${t})`
    )
  return `linear-gradient(to bottom, ${[...top, ...bottom].join(', ')})`
})()

export const ANIMATED_LIST_VIEWPORT_STYLE: CSSProperties = {
  maskImage: ANIMATED_LIST_FADE_MASK,
  WebkitMaskImage: ANIMATED_LIST_FADE_MASK
}

/** Shared MUI `sx` fragment that keeps unrevealed rows hidden until layout staging runs. */
export const ANIMATED_LIST_VIEWPORT_SX = {
  '& [data-phi-animated-row="true"]:not([data-al-state])': { opacity: 0 }
} as const

export function resolveRowTransition(): string {
  const supportsLinear =
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('transition-timing-function', 'linear(0, 1)')
  const springEase = supportsLinear ? SPRING_EASE : 'cubic-bezier(0.34, 1.4, 0.64, 1)'
  return `transform 520ms ${springEase}, opacity 280ms cubic-bezier(0.22, 1, 0.36, 1), background-color 150ms ease, border-color 150ms ease`
}

export function offsetTopRelativeTo(
  element: HTMLElement,
  ancestor: HTMLElement,
  ancestorOffsetParent: Element | null,
  ancestorOffsetTop: number,
  getAncestorRectTop: () => number
): number {
  const directParent = element.offsetParent
  if (directParent === ancestor) return element.offsetTop
  if (directParent !== null && directParent === ancestorOffsetParent) {
    return element.offsetTop - ancestorOffsetTop
  }
  let top = 0
  let node: HTMLElement | null = element
  while (node && node !== ancestor) {
    top += node.offsetTop
    const nextParent = node.offsetParent as HTMLElement | null
    if (nextParent !== null && nextParent !== ancestor && nextParent.scrollTop > 0) {
      top -= nextParent.scrollTop
    }
    if (nextParent !== null && nextParent === ancestorOffsetParent) {
      return top - ancestorOffsetTop
    }
    node = nextParent
  }
  if (node === ancestor) return top
  return element.getBoundingClientRect().top - getAncestorRectTop() + ancestor.scrollTop
}

export function applyRowRevealState(
  element: HTMLElement,
  mode: AnimatedListMode | null,
  state: RowRevealState
): void {
  element.dataset.alState = state
  const pose = mode && mode !== 'none' && state !== 'in' ? HIDDEN_POSE[mode][state] : ''
  element.style.transform = pose
  element.style.opacity = pose ? '0' : ''
}

export function computeRowRevealStateScalar(
  top: number,
  height: number,
  scrollTop: number,
  viewHeight: number,
  mode: AnimatedListMode | null,
  animateOnce: boolean,
  seen: boolean
): RowRevealState {
  if (mode === 'none' || (animateOnce && seen)) return 'in'
  const start = top - scrollTop
  const overlap = Math.min(viewHeight, start + height) - Math.max(0, start)
  if (overlap >= Math.min(height, viewHeight) * 0.25) return 'in'
  return start + height * 0.5 < viewHeight * 0.5 ? 'above' : 'below'
}

export function computeRowRevealState(
  box: readonly [number, number],
  scrollTop: number,
  viewHeight: number,
  config: { mode: AnimatedListMode | null; animateOnce: boolean; seen: boolean }
): RowRevealState {
  return computeRowRevealStateScalar(
    box[0],
    box[1],
    scrollTop,
    viewHeight,
    config.mode,
    config.animateOnce,
    config.seen
  )
}

export function findVisibleRowRangeTyped(
  tops: Float64Array,
  heights: Float64Array,
  n: number,
  scrollTop: number,
  viewHeight: number
): [number, number] {
  if (n === 0 || viewHeight <= 0) return [0, -1]
  const viewBottom = scrollTop + viewHeight

  let lo = 0
  let hi = n
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (tops[mid] + heights[mid] <= scrollTop) lo = mid + 1
    else hi = mid
  }
  const start = lo
  if (start >= n || tops[start] >= viewBottom) return [0, -1]

  lo = start
  hi = n
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (tops[mid] < viewBottom) lo = mid + 1
    else hi = mid
  }
  const end = lo - 1
  return end >= start ? [start, end] : [0, -1]
}

/**
 * Binary-searches a vertically sorted `boxes` array (`[top, height][]`) to locate
 * the inclusive index slice `[start, end]` intersecting `[scrollTop, scrollTop + viewHeight]`.
 * Returns `[0, -1]` when no rows intersect.
 */
export function findVisibleRowRange(
  boxes: ReadonlyArray<readonly [number, number]>,
  scrollTop: number,
  viewHeight: number
): [number, number] {
  const n = boxes.length
  if (n === 0 || viewHeight <= 0) return [0, -1]
  const viewBottom = scrollTop + viewHeight

  let lo = 0
  let hi = n
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (boxes[mid][0] + boxes[mid][1] <= scrollTop) lo = mid + 1
    else hi = mid
  }
  const start = lo
  if (start >= n || boxes[start][0] >= viewBottom) return [0, -1]

  lo = start
  hi = n
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (boxes[mid][0] < viewBottom) lo = mid + 1
    else hi = mid
  }
  const end = lo - 1
  return end >= start ? [start, end] : [0, -1]
}

/**
 * Computes the exact `[minScrollTop, maxScrollTop]` steady-state guard interval within which
 * no boundary row around `visibleRange` crosses its 25% overlap threshold (`T_bot` or `T_top`).
 *
 * For every positive-height row `i`, `T_bot = tops[i] + th - clientHeight < T_top = tops[i] + heights[i] - th`
 * partitions `scrollTop` into three exact state intervals:
 * - `(-Infinity, T_bot)` -> `'below'`
 * - `[T_bot, T_top]`     -> `'in'`
 * - `(T_top, +Infinity)` -> `'above'`
 */
export function computeScrollGuardInterval(
  tops: Float64Array,
  heights: Float64Array,
  n: number,
  visibleRange: readonly [number, number],
  scrollTop: number,
  clientHeight: number
): [number, number] {
  const [start, end] = visibleRange
  if (n === 0 || clientHeight <= 0 || end < start || start < 0 || end >= n) {
    return [Infinity, -Infinity]
  }

  const EPS = 1e-4
  let minScroll = -Infinity
  let maxScroll = Infinity

  const constrainByRow = (idx: number): void => {
    if (idx < 0 || idx >= n) return
    const h = heights[idx]
    if (h <= 0) return
    const top = tops[idx]
    const th = Math.min(h, clientHeight) * 0.25
    const tBot = top + th - clientHeight
    const tTop = top + h - th

    if (scrollTop < tBot) {
      maxScroll = Math.min(maxScroll, tBot - EPS)
    } else if (scrollTop > tTop) {
      minScroll = Math.max(minScroll, tTop + EPS)
    } else {
      minScroll = Math.max(minScroll, tBot)
      maxScroll = Math.min(maxScroll, tTop)
    }
  }

  constrainByRow(start - 1)
  constrainByRow(start)
  constrainByRow(start + 1)
  if (end - 1 > start + 1) constrainByRow(end - 1)
  if (end > start + 1) constrainByRow(end)
  if (end + 1 > start + 1) constrainByRow(end + 1)

  return minScroll <= scrollTop && scrollTop <= maxScroll
    ? [minScroll, maxScroll]
    : [Infinity, -Infinity]
}

function nodeContainsAnimatedRow(node: Node): boolean {
  if (node.nodeType !== 1) return false
  const el = node as HTMLElement
  if (el.dataset?.phiAnimatedRow === 'true') return true
  // Fast O(1) leaf exit skips querySelector subtree scans on badges, ripples, text spans, and SVGs.
  if (el.childElementCount === 0) return false
  return el.querySelector?.(ROW_SELECTOR) !== null
}

/** Filters MutationObserver batches so hover/tooltip/badge ticks never trigger DOM rescans. */
export function hasAnimatedRowMutation(records: readonly MutationRecord[]): boolean {
  for (let i = 0; i < records.length; i += 1) {
    const { addedNodes, removedNodes } = records[i]
    for (let j = 0; j < addedNodes.length; j += 1) {
      if (nodeContainsAnimatedRow(addedNodes[j])) return true
    }
    for (let j = 0; j < removedNodes.length; j += 1) {
      if (nodeContainsAnimatedRow(removedNodes[j])) return true
    }
  }
  return false
}

export function quantizeFadePx(raw: number, span: number): number {
  if (span <= 0 || raw <= 0.5) return 0
  if (raw >= span - 0.5) return span
  return Math.round(raw / 2) * 2
}
