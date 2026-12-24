import { useEffect, useLayoutEffect, useRef, type CSSProperties, type RefObject } from 'react'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export type AnimatedListMode = 'pop' | 'slide' | 'fade' | 'none'
export type RowRevealState = 'in' | 'above' | 'below'

const ROW_SELECTOR = '[data-phi-animated-row="true"]'

const HIDDEN_POSE: Record<Exclude<AnimatedListMode, 'none'>, Record<'above' | 'below', string>> = {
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

interface ResolvedListOptions {
  animation: AnimatedListMode
  stagger: number
  maxStaggerIndex: number
  animateOnce: boolean
  fadeSize: number
  disabled: boolean
}

interface AnimatedListEngine {
  sync: (forceReset?: boolean) => void
  reveal: () => void
  updateFades: () => void
  dispose: () => void
}

interface EngineState {
  viewport: HTMLElement
  optionsRef: RefObject<ResolvedListOptions>
  reducedMotion: boolean
  transition: string
  items: HTMLElement[]
  rowStates: RowRevealState[]
  seen: WeakSet<HTMLElement>
  boxes: Array<[number, number]>
  boxesSorted: boolean
  visibleRange: [number, number]
  currentMode: AnimatedListMode | null
  fadeTopPx: number
  fadeBottomPx: number
  revealRafOuter: number
  revealRafInner: number
  frameRaf: number
  dirtyMeasure: boolean
  pendingElements: Set<HTMLElement>
}

function offsetTopRelativeTo(
  element: HTMLElement,
  ancestor: HTMLElement,
  getAncestorTop: () => number
): number {
  let top = 0
  let node: HTMLElement | null = element
  while (node && node !== ancestor) {
    top += node.offsetTop
    node = node.offsetParent as HTMLElement | null
  }
  if (node === ancestor) return top
  return element.getBoundingClientRect().top - getAncestorTop() + ancestor.scrollTop
}

function resolveRowTransition(): string {
  const supportsLinear =
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('transition-timing-function', 'linear(0, 1)')
  const springEase = supportsLinear ? SPRING_EASE : 'cubic-bezier(0.34, 1.4, 0.64, 1)'
  return `transform 620ms ${springEase}, opacity 320ms cubic-bezier(0.22, 1, 0.36, 1)`
}

function applyRowRevealState(
  element: HTMLElement,
  mode: AnimatedListMode | null,
  state: RowRevealState
): void {
  element.dataset.alState = state
  const pose = mode && mode !== 'none' && state !== 'in' ? HIDDEN_POSE[mode][state] : ''
  element.style.transform = pose
  element.style.opacity = pose ? '0' : ''
}

export function computeRowRevealState(
  box: readonly [number, number],
  scrollTop: number,
  viewHeight: number,
  config: { mode: AnimatedListMode | null; animateOnce: boolean; seen: boolean }
): RowRevealState {
  if (config.mode === 'none' || (config.animateOnce && config.seen)) return 'in'
  const start = box[0] - scrollTop
  const overlap = Math.min(viewHeight, start + box[1]) - Math.max(0, start)
  if (overlap >= Math.min(box[1], viewHeight) * 0.25) return 'in'
  return start + box[1] / 2 < viewHeight / 2 ? 'above' : 'below'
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

  // First index whose bottom edge reaches scrollTop.
  let lo = 0
  let hi = n
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (boxes[mid][0] + boxes[mid][1] <= scrollTop) lo = mid + 1
    else hi = mid
  }
  const start = lo
  if (start >= n || boxes[start][0] >= viewBottom) return [0, -1]

  // Last index whose top edge is strictly above viewBottom.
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

function nodeContainsAnimatedRow(node: Node): boolean {
  if (node.nodeType !== 1) return false
  const el = node as HTMLElement
  return el.dataset?.phiAnimatedRow === 'true' || el.querySelector?.(ROW_SELECTOR) !== null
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

function updateViewportFades(state: EngineState): void {
  const span = Math.max(0, state.optionsRef.current.fadeSize)
  const { scrollTop, scrollHeight, clientHeight } = state.viewport
  const top = span > 0 ? Math.round(Math.min(span, Math.max(0, scrollTop)) * 10) / 10 : 0
  const bottom =
    span > 0
      ? Math.round(Math.min(span, Math.max(0, scrollHeight - clientHeight - scrollTop)) * 10) / 10
      : 0
  if (top !== state.fadeTopPx) {
    state.fadeTopPx = top
    state.viewport.style.setProperty('--al-fade-top', `${top}px`)
  }
  if (bottom !== state.fadeBottomPx) {
    state.fadeBottomPx = bottom
    state.viewport.style.setProperty('--al-fade-bottom', `${bottom}px`)
  }
}

function measureRows(state: EngineState): void {
  let cachedAncestorTop: number | null = null
  const getAncestorTop = (): number => {
    if (cachedAncestorTop === null) {
      cachedAncestorTop = state.viewport.getBoundingClientRect().top
    }
    return cachedAncestorTop
  }
  const boxes: Array<[number, number]> = new Array(state.items.length)
  let sorted = true
  let prevTop = -Infinity
  let prevBottom = -Infinity
  for (let i = 0; i < state.items.length; i += 1) {
    const item = state.items[i]
    const top = offsetTopRelativeTo(item, state.viewport, getAncestorTop)
    const height = item.offsetHeight
    if (top < prevTop || top + height < prevBottom) sorted = false
    prevTop = top
    prevBottom = top + height
    boxes[i] = [top, height]
  }
  state.boxes = boxes
  state.boxesSorted = sorted
  state.dirtyMeasure = false
}

function cancelScheduledReveal(state: EngineState): void {
  if (state.revealRafOuter !== 0) {
    window.cancelAnimationFrame(state.revealRafOuter)
    state.revealRafOuter = 0
  }
  if (state.revealRafInner !== 0) {
    window.cancelAnimationFrame(state.revealRafInner)
    state.revealRafInner = 0
  }
}

function flushPendingTransitions(state: EngineState): boolean {
  if (state.pendingElements.size === 0) return false
  const transition = state.currentMode === 'none' ? '' : state.transition
  for (const item of state.pendingElements) {
    if (item.isConnected) item.style.transition = transition
  }
  state.pendingElements.clear()
  return true
}

function updateRowAtIndex(
  state: EngineState,
  index: number,
  scrollTop: number,
  clientHeight: number,
  opts: ResolvedListOptions,
  useEntrance: boolean,
  orderRef: { value: number }
): void {
  const item = state.items[index]
  const box = state.boxes[index]
  if (!item || !box || box[1] <= 0) return
  const nextState = computeRowRevealState(box, scrollTop, clientHeight, {
    mode: state.currentMode,
    animateOnce: opts.animateOnce,
    seen: state.seen.has(item)
  })
  if (nextState === state.rowStates[index]) return
  const delay =
    useEntrance && nextState === 'in'
      ? Math.min(orderRef.value++, opts.maxStaggerIndex) * Math.max(0, opts.stagger)
      : 0
  if (delay > 0) {
    item.style.transitionDelay = `${delay.toFixed(3)}s`
  } else if (item.style.transitionDelay !== '') {
    item.style.transitionDelay = ''
  }
  if (nextState === 'in') state.seen.add(item)
  state.rowStates[index] = nextState
  applyRowRevealState(item, state.currentMode, nextState)
}

function revealRows(state: EngineState, entrance: boolean): void {
  const opts = state.optionsRef.current
  if (opts.disabled || state.viewport.clientHeight <= 0) return
  const hadPending = flushPendingTransitions(state)
  const useEntrance = entrance || hadPending
  const { scrollTop, clientHeight } = state.viewport
  const orderRef = { value: 0 }

  if (state.boxesSorted && !useEntrance && state.currentMode !== 'none') {
    const [nextStart, nextEnd] = findVisibleRowRange(state.boxes, scrollTop, clientHeight)
    const [prevStart, prevEnd] = state.visibleRange
    const maxIndex = state.items.length - 1
    // Visit previous visible window first so rows leaving the viewport hide cleanly,
    // then visit the current visible window (skipping any already-visited overlap).
    if (prevEnd >= prevStart) {
      const clampedPrevStart = Math.max(0, prevStart)
      const clampedPrevEnd = Math.min(maxIndex, prevEnd)
      for (let i = clampedPrevStart; i <= clampedPrevEnd; i += 1) {
        updateRowAtIndex(state, i, scrollTop, clientHeight, opts, false, orderRef)
      }
    }
    if (nextEnd >= nextStart) {
      for (let i = nextStart; i <= nextEnd; i += 1) {
        if (prevEnd >= prevStart && i >= prevStart && i <= prevEnd) continue
        updateRowAtIndex(state, i, scrollTop, clientHeight, opts, false, orderRef)
      }
    }
    state.visibleRange = [nextStart, nextEnd]
    return
  }

  let visStart = -1
  let visEnd = -1
  for (let i = 0; i < state.items.length; i += 1) {
    updateRowAtIndex(state, i, scrollTop, clientHeight, opts, useEntrance, orderRef)
    if (state.rowStates[i] === 'in') {
      if (visStart === -1) visStart = i
      visEnd = i
    }
  }
  state.visibleRange = visStart === -1 ? [0, -1] : [visStart, visEnd]
}

function schedulePostPaintEntrance(state: EngineState): void {
  cancelScheduledReveal(state)
  // Wait for one committed paint frame in the hidden `below` pose so Blink
  // reliably runs the staggered spring transition instead of coalescing pre-paint styles.
  state.revealRafOuter = window.requestAnimationFrame(() => {
    state.revealRafOuter = 0
    state.revealRafInner = window.requestAnimationFrame(() => {
      state.revealRafInner = 0
      measureRows(state)
      updateViewportFades(state)
      revealRows(state, true)
    })
  })
}

function stageRowsForEntrance(
  state: EngineState,
  restyle: HTMLElement[],
  nextMode: AnimatedListMode
): void {
  const disabled = nextMode === 'none'
  for (const item of restyle) {
    item.style.transition = disabled ? '' : 'none'
    if (item.style.transitionDelay !== '') item.style.transitionDelay = ''
    const initialState: RowRevealState = disabled
      ? 'in'
      : ((item.dataset.alState as RowRevealState | undefined) ?? 'below')
    applyRowRevealState(item, nextMode, initialState)
    if (!disabled) state.pendingElements.add(item)
  }
  state.rowStates = state.items.map(
    (item) => (item.dataset.alState as RowRevealState | undefined) ?? 'below'
  )
  state.visibleRange = [0, state.items.length - 1]
  if (disabled) {
    state.pendingElements.clear()
    measureRows(state)
    updateViewportFades(state)
    return
  }
  schedulePostPaintEntrance(state)
}

function syncRows(state: EngineState, forceReset: boolean): void {
  state.items = Array.from(state.viewport.querySelectorAll<HTMLElement>(ROW_SELECTOR))
  const chosen = state.optionsRef.current.animation
  const nextMode: AnimatedListMode =
    chosen === 'none' || !HIDDEN_POSE[chosen] ? 'none' : state.reducedMotion ? 'fade' : chosen
  const modeChanged = nextMode !== state.currentMode
  state.currentMode = nextMode
  if (forceReset) {
    state.pendingElements.clear()
    state.seen = new WeakSet()
    for (const item of state.items) {
      delete item.dataset.alState
    }
  }
  const restyle =
    modeChanged || forceReset ? state.items : state.items.filter((el) => !el.dataset.alState)
  if (restyle.length > 0) {
    stageRowsForEntrance(state, restyle, nextMode)
    return
  }
  state.rowStates = state.items.map(
    (item) => (item.dataset.alState as RowRevealState | undefined) ?? 'in'
  )
  // If an entrance reveal is already queued for the next paint frame, let it
  // perform the measurement and fade update instead of forcing an extra layout pass now.
  if (state.revealRafOuter !== 0 || state.revealRafInner !== 0) return
  measureRows(state)
  updateViewportFades(state)
  if (state.pendingElements.size === 0) revealRows(state, false)
}

function createAnimatedListEngine(
  viewport: HTMLElement,
  content: HTMLElement | null,
  optionsRef: RefObject<ResolvedListOptions>
): AnimatedListEngine {
  const state: EngineState = {
    viewport,
    optionsRef,
    reducedMotion:
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    transition: resolveRowTransition(),
    items: [],
    rowStates: [],
    seen: new WeakSet(),
    boxes: [],
    boxesSorted: false,
    visibleRange: [0, -1],
    currentMode: null,
    fadeTopPx: -1,
    fadeBottomPx: -1,
    revealRafOuter: 0,
    revealRafInner: 0,
    frameRaf: 0,
    dirtyMeasure: false,
    pendingElements: new Set()
  }
  let mutationRaf = 0

  const scheduleFrameUpdate = (needsMeasure: boolean): void => {
    if (needsMeasure) state.dirtyMeasure = true
    if (state.frameRaf !== 0) return
    state.frameRaf = window.requestAnimationFrame(() => {
      state.frameRaf = 0
      if (state.dirtyMeasure) measureRows(state)
      updateViewportFades(state)
      if (state.revealRafOuter === 0 && state.revealRafInner === 0) {
        revealRows(state, false)
      }
    })
  }

  const scheduleSync = (): void => {
    if (mutationRaf !== 0) return
    mutationRaf = window.requestAnimationFrame(() => {
      mutationRaf = 0
      syncRows(state, false)
    })
  }

  const mutationObserver =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver((records) => {
          if (hasAnimatedRowMutation(records)) scheduleSync()
        })
      : null
  mutationObserver?.observe(viewport, { childList: true, subtree: true })

  const resizeObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => scheduleFrameUpdate(true))
      : null
  resizeObserver?.observe(viewport)
  if (content) resizeObserver?.observe(content)

  const onScroll = (): void => scheduleFrameUpdate(false)
  viewport.addEventListener('scroll', onScroll, { passive: true })
  syncRows(state, true)

  return {
    sync: (forceReset = false) => syncRows(state, forceReset),
    reveal: () => scheduleFrameUpdate(true),
    updateFades: () => updateViewportFades(state),
    dispose: () => {
      cancelScheduledReveal(state)
      if (state.frameRaf !== 0) window.cancelAnimationFrame(state.frameRaf)
      if (mutationRaf !== 0) window.cancelAnimationFrame(mutationRaf)
      mutationObserver?.disconnect()
      resizeObserver?.disconnect()
      viewport.removeEventListener('scroll', onScroll)
    }
  }
}

export interface UseAnimatedListOptions {
  /** Optional inner content wrapper observed for height changes (e.g. project expand/collapse). */
  contentRef?: RefObject<HTMLElement | null>
  /** Changing this key (e.g. switching between conversations and projects) replays the entrance stagger. */
  resetKey?: string | number
  /** Animation style inspired by React Bits AnimatedList. Defaults to 'pop'. */
  animation?: AnimatedListMode
  /** Delay between staggered rows in seconds. Defaults to 0.055s. */
  stagger?: number
  /** Maximum stagger index so long viewports finish quickly. Defaults to 14. */
  maxStaggerIndex?: number
  /** Whether each row animates only once or also when scrolling back into view. Defaults to false. */
  animateOnce?: boolean
  /** Top/bottom edge fade size in px. Set to 0 to disable edge fades. Defaults to 36. */
  fadeSize?: number
  /** Pause reveal updates while dragging or resizing. */
  disabled?: boolean
}

/**
 * Scroll-driven staggered entrance & edge-fade engine for sidebar and settings lists.
 * Mutates only CSS transforms/opacity and `--al-fade-top/bottom` custom properties
 * directly on `[data-phi-animated-row="true"]` elements — zero React re-renders on scroll.
 */
export function useAnimatedList(
  viewportRef: RefObject<HTMLElement | null>,
  {
    contentRef,
    resetKey = '',
    animation = 'pop',
    stagger = 0.055,
    maxStaggerIndex = 14,
    animateOnce = false,
    fadeSize = 36,
    disabled = false
  }: UseAnimatedListOptions = {}
): void {
  const optionsRef = useRef<ResolvedListOptions>({
    animation,
    stagger,
    maxStaggerIndex,
    animateOnce,
    fadeSize,
    disabled
  })
  const engineRef = useRef<AnimatedListEngine | null>(null)
  const syncedResetRef = useRef<{ resetKey: string | number; animation: AnimatedListMode }>({
    resetKey,
    animation
  })

  useIsomorphicLayoutEffect(() => {
    optionsRef.current = {
      animation,
      stagger,
      maxStaggerIndex,
      animateOnce,
      fadeSize,
      disabled
    }
  })

  useIsomorphicLayoutEffect(() => {
    const viewport = viewportRef.current
    if (!viewport || typeof window === 'undefined') return
    syncedResetRef.current = { resetKey, animation }
    const engine = createAnimatedListEngine(viewport, contentRef?.current ?? null, optionsRef)
    engineRef.current = engine
    return () => {
      engine.dispose()
      engineRef.current = null
    }
    // Only recreate the engine when the observed refs change; resetKey/animation
    // changes are synced incrementally by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentRef, viewportRef])

  useIsomorphicLayoutEffect(() => {
    const prev = syncedResetRef.current
    if (prev.resetKey === resetKey && prev.animation === animation) return
    syncedResetRef.current = { resetKey, animation }
    engineRef.current?.sync(true)
  }, [resetKey, animation])

  useEffect(() => {
    if (!disabled) engineRef.current?.reveal()
  }, [disabled])

  useEffect(() => {
    engineRef.current?.updateFades()
  }, [fadeSize])
}
