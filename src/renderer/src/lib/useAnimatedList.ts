import { useEffect, useLayoutEffect, useRef, type CSSProperties, type RefObject } from 'react'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export type AnimatedListMode = 'pop' | 'slide' | 'fade' | 'none'
type RowRevealState = 'in' | 'above' | 'below'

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
  updateFades: () => void
  dispose: () => void
}

interface EngineState {
  viewport: HTMLElement
  optionsRef: RefObject<ResolvedListOptions>
  reducedMotion: boolean
  transition: string
  items: HTMLElement[]
  boxes: Array<[number, number]>
  currentMode: AnimatedListMode | null
  fades: { top: string; bottom: string }
  revealRafOuter: number
  revealRafInner: number
  pendingElements: Set<HTMLElement>
}

function offsetTopRelativeTo(element: HTMLElement, ancestor: HTMLElement): number {
  let top = 0
  let node: HTMLElement | null = element
  while (node && node !== ancestor) {
    top += node.offsetTop
    node = node.offsetParent as HTMLElement | null
  }
  if (node === ancestor) return top
  return (
    element.getBoundingClientRect().top - ancestor.getBoundingClientRect().top + ancestor.scrollTop
  )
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

function computeRowRevealState(
  item: HTMLElement,
  box: [number, number],
  scrollTop: number,
  viewHeight: number,
  config: { mode: AnimatedListMode | null; animateOnce: boolean }
): RowRevealState {
  if (config.mode === 'none' || (config.animateOnce && item.dataset.alSeen === 'true')) return 'in'
  const start = box[0] - scrollTop
  const overlap = Math.min(viewHeight, start + box[1]) - Math.max(0, start)
  if (overlap >= Math.min(box[1], viewHeight) * 0.25) return 'in'
  return start + box[1] / 2 < viewHeight / 2 ? 'above' : 'below'
}

function updateViewportFades(state: EngineState): void {
  const span = Math.max(0, state.optionsRef.current.fadeSize)
  const { scrollTop, scrollHeight, clientHeight } = state.viewport
  const top = span > 0 ? Math.min(span, Math.max(0, scrollTop)) : 0
  const bottom = span > 0 ? Math.min(span, Math.max(0, scrollHeight - clientHeight - scrollTop)) : 0
  const nextTop = `${top.toFixed(1)}px`
  const nextBottom = `${bottom.toFixed(1)}px`
  if (nextTop !== state.fades.top) {
    state.fades.top = nextTop
    state.viewport.style.setProperty('--al-fade-top', nextTop)
  }
  if (nextBottom !== state.fades.bottom) {
    state.fades.bottom = nextBottom
    state.viewport.style.setProperty('--al-fade-bottom', nextBottom)
  }
}

function measureRows(state: EngineState): void {
  state.boxes = state.items.map((item) => [
    offsetTopRelativeTo(item, state.viewport),
    item.offsetHeight
  ])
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

function revealRows(state: EngineState, entrance: boolean): void {
  const opts = state.optionsRef.current
  if (opts.disabled || state.viewport.clientHeight <= 0) return
  const { scrollTop, clientHeight } = state.viewport
  const config = { mode: state.currentMode, animateOnce: opts.animateOnce }
  let order = 0
  for (let i = 0; i < state.items.length; i += 1) {
    const item = state.items[i]
    const box = state.boxes[i]
    if (!item || !box || box[1] <= 0) continue
    const nextState = computeRowRevealState(item, box, scrollTop, clientHeight, config)
    if (nextState === item.dataset.alState) continue
    const delay =
      entrance && nextState === 'in'
        ? Math.min(order++, opts.maxStaggerIndex) * Math.max(0, opts.stagger)
        : 0
    item.style.transitionDelay = delay > 0 ? `${delay.toFixed(3)}s, ${delay.toFixed(3)}s` : ''
    if (nextState === 'in') item.dataset.alSeen = 'true'
    applyRowRevealState(item, state.currentMode, nextState)
  }
}

function schedulePostPaintEntrance(state: EngineState): void {
  cancelScheduledReveal(state)
  // Wait for one committed paint frame in the hidden `below` pose so Blink
  // reliably runs the staggered spring transition instead of coalescing pre-paint styles.
  state.revealRafOuter = window.requestAnimationFrame(() => {
    state.revealRafOuter = 0
    state.revealRafInner = window.requestAnimationFrame(() => {
      state.revealRafInner = 0
      const transition = state.currentMode === 'none' ? '' : state.transition
      for (const item of state.pendingElements) {
        item.style.transition = transition
      }
      state.pendingElements.clear()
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
    item.style.transition = 'none'
    item.style.transitionDelay = ''
    item.style.willChange = disabled ? '' : 'transform, opacity'
    const initialState = disabled
      ? 'in'
      : ((item.dataset.alState as RowRevealState | undefined) ?? 'below')
    applyRowRevealState(item, nextMode, initialState)
    if (!disabled) state.pendingElements.add(item)
  }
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
    for (const item of state.items) {
      delete item.dataset.alState
      delete item.dataset.alSeen
    }
  }
  const restyle =
    modeChanged || forceReset ? state.items : state.items.filter((el) => !el.dataset.alState)
  if (restyle.length > 0) {
    stageRowsForEntrance(state, restyle, nextMode)
    return
  }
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
    boxes: [],
    currentMode: null,
    fades: { top: '', bottom: '' },
    revealRafOuter: 0,
    revealRafInner: 0,
    pendingElements: new Set()
  }
  let mutationRaf = 0

  const scheduleSync = (): void => {
    if (mutationRaf !== 0) return
    mutationRaf = window.requestAnimationFrame(() => {
      mutationRaf = 0
      syncRows(state, false)
    })
  }

  const mutationObserver =
    typeof MutationObserver !== 'undefined' ? new MutationObserver(scheduleSync) : null
  mutationObserver?.observe(viewport, { childList: true, subtree: true })

  const resizeObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          measureRows(state)
          updateViewportFades(state)
          if (state.pendingElements.size === 0) revealRows(state, false)
        })
      : null
  resizeObserver?.observe(viewport)
  if (content) resizeObserver?.observe(content)

  const onScroll = (): void => {
    updateViewportFades(state)
    if (state.pendingElements.size === 0) revealRows(state, false)
  }
  viewport.addEventListener('scroll', onScroll, { passive: true })
  syncRows(state, true)

  return {
    sync: (forceReset = false) => syncRows(state, forceReset),
    updateFades: () => updateViewportFades(state),
    dispose: () => {
      cancelScheduledReveal(state)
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
 * Scroll-driven staggered entrance & edge-fade engine for sidebar lists.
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
  const didMountRef = useRef(false)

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
    const engine = createAnimatedListEngine(viewport, contentRef?.current ?? null, optionsRef)
    engineRef.current = engine
    didMountRef.current = true
    return () => {
      didMountRef.current = false
      engine.dispose()
      engineRef.current = null
    }
  }, [contentRef, viewportRef])

  useIsomorphicLayoutEffect(() => {
    if (!didMountRef.current) return
    engineRef.current?.sync(true)
  }, [resetKey, animation])

  useEffect(() => {
    engineRef.current?.updateFades()
  }, [fadeSize])
}
