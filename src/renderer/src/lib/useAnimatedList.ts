import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { prefersReducedMotion } from './motionTokens'
import {
  ANIMATED_LIST_FADE_MASK,
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  HIDDEN_POSE,
  ROW_SELECTOR,
  applyRowRevealState,
  computeRowRevealState,
  computeRowRevealStateScalar,
  computeScrollGuardInterval,
  findVisibleRowRange,
  findVisibleRowRangeTyped,
  hasAnimatedRowMutation,
  offsetTopRelativeTo,
  quantizeFadePx,
  resolveRowTransition,
  type AnimatedListMode,
  type RowRevealState
} from './animatedListGeometry'

export {
  ANIMATED_LIST_FADE_MASK,
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  computeRowRevealState,
  computeScrollGuardInterval,
  findVisibleRowRange,
  hasAnimatedRowMutation,
  offsetTopRelativeTo,
  type AnimatedListMode,
  type RowRevealState
}

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

interface ResolvedListOptions {
  animation: AnimatedListMode
  stagger: number
  maxStaggerIndex: number
  animateOnce: boolean
  fadeSize: number
  disabled: boolean
}

interface AnimatedListEngine {
  readonly viewport: HTMLElement
  readonly content: HTMLElement | null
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
  boxTops: Float64Array
  boxHeights: Float64Array
  boxCount: number
  boxesSorted: boolean
  visibleRange: [number, number]
  guardMinScrollTop: number
  guardMaxScrollTop: number
  lastScrollTop: number
  scrollDirection: -1 | 0 | 1
  currentMode: AnimatedListMode | null
  fadeTopPx: number
  fadeBottomPx: number
  maskActive: boolean | null
  revealRafOuter: number
  pendingFullEntrance: boolean
  frameRaf: number
  dirtyMeasure: boolean
  pendingElements: Set<HTMLElement>
}

function updateViewportFades(state: EngineState): void {
  const span = Math.max(0, state.optionsRef.current.fadeSize)
  const { scrollTop, scrollHeight, clientHeight } = state.viewport
  const top = quantizeFadePx(Math.min(span, Math.max(0, scrollTop)), span)
  const bottom = quantizeFadePx(
    Math.min(span, Math.max(0, scrollHeight - clientHeight - scrollTop)),
    span
  )
  const shouldMask = top > 0 || bottom > 0
  const maskValue = shouldMask ? ANIMATED_LIST_FADE_MASK : 'none'
  if (shouldMask !== state.maskActive || state.viewport.style.maskImage !== maskValue) {
    state.maskActive = shouldMask
    state.viewport.style.maskImage = maskValue
    state.viewport.style.webkitMaskImage = maskValue
  }
  if (top !== state.fadeTopPx) {
    state.fadeTopPx = top
    state.viewport.style.setProperty('--al-fade-top', `${top}px`)
  }
  if (bottom !== state.fadeBottomPx) {
    state.fadeBottomPx = bottom
    state.viewport.style.setProperty('--al-fade-bottom', `${bottom}px`)
  }
}

function invalidateScrollGuard(state: EngineState): void {
  state.guardMinScrollTop = Infinity
  state.guardMaxScrollTop = -Infinity
}

function recomputeScrollGuard(state: EngineState, scrollTop: number, clientHeight: number): void {
  if (!state.boxesSorted) {
    invalidateScrollGuard(state)
    return
  }
  const [minScroll, maxScroll] = computeScrollGuardInterval(
    state.boxTops,
    state.boxHeights,
    state.boxCount,
    state.visibleRange,
    scrollTop,
    clientHeight
  )
  state.guardMinScrollTop = minScroll
  state.guardMaxScrollTop = maxScroll
}

function measureRows(state: EngineState): void {
  const n = state.items.length
  if (state.boxTops.length < n) {
    const capacity = Math.max(n, state.boxTops.length * 2, 32)
    state.boxTops = new Float64Array(capacity)
    state.boxHeights = new Float64Array(capacity)
  }
  state.boxCount = n
  const ancestor = state.viewport
  const ancestorOffsetParent = ancestor.offsetParent
  const ancestorOffsetTop = ancestor.offsetTop
  let cachedAncestorRectTop: number | null = null
  const getAncestorRectTop = (): number => {
    if (cachedAncestorRectTop === null) {
      cachedAncestorRectTop = ancestor.getBoundingClientRect().top
    }
    return cachedAncestorRectTop
  }

  const tops = state.boxTops
  const heights = state.boxHeights
  let sorted = true
  let prevTop = -Infinity
  let prevBottom = -Infinity
  for (let i = 0; i < n; i += 1) {
    const item = state.items[i]
    const height = item.offsetHeight
    if (height <= 0) {
      // Preserve monotonic binary-search bounds when a hidden/collapsed row has zero height.
      tops[i] = prevBottom === -Infinity ? 0 : prevBottom
      heights[i] = 0
      continue
    }
    const top = offsetTopRelativeTo(
      item,
      ancestor,
      ancestorOffsetParent,
      ancestorOffsetTop,
      getAncestorRectTop
    )
    if (top < prevTop || top + height < prevBottom) sorted = false
    prevTop = top
    prevBottom = top + height
    tops[i] = top
    heights[i] = height
  }
  state.boxesSorted = sorted
  state.dirtyMeasure = false
  invalidateScrollGuard(state)
}

function cancelScheduledReveal(state: EngineState): void {
  if (state.revealRafOuter !== 0) {
    window.cancelAnimationFrame(state.revealRafOuter)
    state.revealRafOuter = 0
  }
  state.pendingFullEntrance = false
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
  if (!item || index >= state.boxCount) return
  const height = state.boxHeights[index]
  if (height <= 0) return
  const top = state.boxTops[index]
  const nextState = computeRowRevealStateScalar(
    top,
    height,
    scrollTop,
    clientHeight,
    state.currentMode,
    opts.animateOnce,
    state.seen.has(item)
  )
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

function revealRows(state: EngineState, entrance: boolean, reconcileAll = false): void {
  const opts = state.optionsRef.current
  if (opts.disabled || state.viewport.clientHeight <= 0) {
    if (entrance) state.pendingFullEntrance = true
    return
  }
  const hadPending = flushPendingTransitions(state)
  // Apply multi-row stagger only on explicit initial/reset entrances; incremental DOM mutations reveal immediately.
  const useEntrance = entrance || state.pendingFullEntrance
  state.pendingFullEntrance = false
  const { scrollTop, clientHeight } = state.viewport
  const orderRef = { value: 0 }

  if (
    state.boxesSorted &&
    !useEntrance &&
    !reconcileAll &&
    !hadPending &&
    state.currentMode !== 'none'
  ) {
    const [nextStart, nextEnd] = findVisibleRowRangeTyped(
      state.boxTops,
      state.boxHeights,
      state.boxCount,
      scrollTop,
      clientHeight
    )
    const [prevStart, prevEnd] = state.visibleRange
    const maxIndex = state.items.length - 1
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
    recomputeScrollGuard(state, scrollTop, clientHeight)
    return
  }

  for (let i = 0; i < state.items.length; i += 1) {
    updateRowAtIndex(state, i, scrollTop, clientHeight, opts, useEntrance, orderRef)
  }
  // visibleRange must reflect the geometric viewport slice, not rows kept 'in' by animateOnce;
  // otherwise previously-seen rows far above/below widen the scroll guard across unseen rows.
  state.visibleRange = state.boxesSorted
    ? findVisibleRowRangeTyped(
        state.boxTops,
        state.boxHeights,
        state.boxCount,
        scrollTop,
        clientHeight
      )
    : [0, state.items.length - 1]
  recomputeScrollGuard(state, scrollTop, clientHeight)
}

function schedulePostPaintEntrance(state: EngineState, fullEntrance: boolean): void {
  state.pendingFullEntrance = state.pendingFullEntrance || fullEntrance
  if (state.revealRafOuter !== 0) return
  state.revealRafOuter = window.requestAnimationFrame(() => {
    state.revealRafOuter = 0
    const runFullEntrance = state.pendingFullEntrance
    state.pendingFullEntrance = false
    measureRows(state)
    updateViewportFades(state)
    revealRows(state, runFullEntrance, true)
    state.scrollDirection = 0
  })
}

function stageRowsForEntrance(
  state: EngineState,
  restyle: HTMLElement[],
  nextMode: AnimatedListMode,
  fullEntrance: boolean
): void {
  const passthrough = nextMode === 'none' || state.optionsRef.current.disabled
  const defaultHiddenPose: RowRevealState =
    !fullEntrance && state.scrollDirection < 0 ? 'above' : 'below'

  for (const item of restyle) {
    item.style.transition = passthrough ? '' : 'none'
    if (item.style.transitionDelay !== '') item.style.transitionDelay = ''
    const initialState: RowRevealState = passthrough
      ? 'in'
      : ((item.dataset.alState as RowRevealState | undefined) ?? defaultHiddenPose)
    applyRowRevealState(item, nextMode, initialState)
    if (!passthrough) state.pendingElements.add(item)
  }
  state.rowStates = state.items.map(
    (item) => (item.dataset.alState as RowRevealState | undefined) ?? defaultHiddenPose
  )
  state.visibleRange = [0, state.items.length - 1]
  invalidateScrollGuard(state)
  if (passthrough) {
    state.pendingElements.clear()
    measureRows(state)
    updateViewportFades(state)
    return
  }
  schedulePostPaintEntrance(state, fullEntrance)
}

function syncRows(state: EngineState, forceReset: boolean): void {
  state.items = Array.from(state.viewport.querySelectorAll<HTMLElement>(ROW_SELECTOR))
  const chosen = state.optionsRef.current.animation
  const nextMode: AnimatedListMode =
    chosen === 'none' || !HIDDEN_POSE[chosen] ? 'none' : state.reducedMotion ? 'fade' : chosen
  const modeChanged = nextMode !== state.currentMode
  state.currentMode = nextMode
  const fullEntrance = modeChanged || forceReset
  if (forceReset) {
    state.pendingElements.clear()
    state.seen = new WeakSet()
    state.scrollDirection = 0
    for (const item of state.items) {
      delete item.dataset.alState
    }
  }
  const restyle = fullEntrance ? state.items : state.items.filter((el) => !el.dataset.alState)
  if (restyle.length > 0) {
    stageRowsForEntrance(state, restyle, nextMode, fullEntrance)
    return
  }
  if (state.pendingElements.size > 0) {
    for (const item of state.pendingElements) {
      if (!item.isConnected) state.pendingElements.delete(item)
    }
  }
  state.rowStates = state.items.map(
    (item) => (item.dataset.alState as RowRevealState | undefined) ?? 'in'
  )
  if (state.revealRafOuter !== 0) return
  measureRows(state)
  updateViewportFades(state)
  revealRows(state, false, true)
}

export function createAnimatedListEngine(
  viewport: HTMLElement,
  content: HTMLElement | null,
  optionsRef: RefObject<ResolvedListOptions>
): AnimatedListEngine {
  const state: EngineState = {
    viewport,
    optionsRef,
    reducedMotion: prefersReducedMotion(),
    transition: resolveRowTransition(),
    items: [],
    rowStates: [],
    seen: new WeakSet(),
    boxTops: new Float64Array(32),
    boxHeights: new Float64Array(32),
    boxCount: 0,
    boxesSorted: false,
    visibleRange: [0, -1],
    guardMinScrollTop: Infinity,
    guardMaxScrollTop: -Infinity,
    lastScrollTop: viewport.scrollTop,
    scrollDirection: 0,
    currentMode: null,
    fadeTopPx: -1,
    fadeBottomPx: -1,
    maskActive: null,
    revealRafOuter: 0,
    pendingFullEntrance: false,
    frameRaf: 0,
    dirtyMeasure: false,
    pendingElements: new Set()
  }
  let mutationRaf = 0

  const scheduleFrameUpdate = (needsMeasure: boolean): void => {
    if (needsMeasure) {
      state.dirtyMeasure = true
      invalidateScrollGuard(state)
    }
    if (state.frameRaf !== 0) return
    state.frameRaf = window.requestAnimationFrame(() => {
      state.frameRaf = 0
      const { scrollTop, scrollHeight, clientHeight } = state.viewport
      const span = Math.max(0, state.optionsRef.current.fadeSize)

      if (!state.dirtyMeasure && state.revealRafOuter === 0 && state.pendingElements.size === 0) {
        // Fast O(1) edge-fade check: only update mask variables when near top/bottom fade zones.
        const maxScroll = Math.max(0, scrollHeight - clientHeight)
        const inMidFadeSteadyState =
          span <= 0 ||
          (state.fadeTopPx === span &&
            state.fadeBottomPx === span &&
            scrollTop >= span &&
            maxScroll - scrollTop >= span)
        if (!inMidFadeSteadyState) {
          updateViewportFades(state)
        }
        // Fast O(1) row-visibility guard: skip binary search & row loops when no boundary crossed.
        if (scrollTop >= state.guardMinScrollTop && scrollTop <= state.guardMaxScrollTop) {
          return
        }
        revealRows(state, false)
        return
      }

      const remeasured = state.dirtyMeasure
      if (remeasured) measureRows(state)
      updateViewportFades(state)
      if (state.revealRafOuter === 0) {
        revealRows(state, false, remeasured)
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

  const onScroll = (): void => {
    const nextScrollTop = viewport.scrollTop
    const delta = nextScrollTop - state.lastScrollTop
    if (delta !== 0) {
      state.scrollDirection = delta > 0 ? 1 : -1
      state.lastScrollTop = nextScrollTop
    }
    scheduleFrameUpdate(false)
  }
  viewport.addEventListener('scroll', onScroll, { passive: true })
  syncRows(state, true)

  return {
    viewport,
    content,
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
      for (const item of state.items) {
        item.style.opacity = ''
        item.style.transform = ''
        item.style.transition = ''
        item.style.transitionDelay = ''
        delete item.dataset.alState
      }
      viewport.style.maskImage = ''
      viewport.style.webkitMaskImage = ''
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
  /** Pause reveal updates while dragging, resizing, or rolling up a closing menu. */
  disabled?: boolean
  /**
   * Controls whether the engine and its DOM observers are mounted at all.
   * Use `enabled: false` for hidden panels, non-self-scrolling accordion groups,
   * or detail subviews so zero observers or DOM mutations are allocated.
   */
  enabled?: boolean
}

/**
 * Scroll-driven staggered entrance & edge-fade engine for sidebar and panel lists.
 * Mutates only CSS transforms/opacity and `--al-fade-top/bottom` custom properties
 * directly on `[data-phi-animated-row="true"]` elements — zero React re-renders on scroll.
 */
export function useAnimatedList(
  viewportRef: RefObject<HTMLElement | null>,
  {
    contentRef,
    resetKey = '',
    animation = 'pop',
    stagger = 0.022,
    maxStaggerIndex = 10,
    animateOnce = false,
    fadeSize = 36,
    disabled = false,
    enabled = true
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

  // Sync latest options and track live DOM element identity (`viewportRef.current` /
  // `contentRef.current`) in a single layout effect so conditional unmounts/remounts
  // never leave the engine bound to a detached viewport node, and `enabled === false`
  // allocates zero observers.
  useIsomorphicLayoutEffect(() => {
    optionsRef.current = {
      animation,
      stagger,
      maxStaggerIndex,
      animateOnce,
      fadeSize,
      disabled
    }
    if (typeof window === 'undefined') return
    const viewport = enabled ? viewportRef.current : null
    const content = enabled ? (contentRef?.current ?? null) : null
    const existing = engineRef.current

    if (!viewport) {
      if (existing) {
        existing.dispose()
        engineRef.current = null
      }
      return
    }

    if (!existing || existing.viewport !== viewport || existing.content !== content) {
      existing?.dispose()
      syncedResetRef.current = { resetKey, animation }
      engineRef.current = createAnimatedListEngine(viewport, content, optionsRef)
      return
    }

    const prev = syncedResetRef.current
    if (prev.resetKey !== resetKey || prev.animation !== animation) {
      syncedResetRef.current = { resetKey, animation }
      existing.sync(true)
    }
  })

  useEffect(
    () => () => {
      engineRef.current?.dispose()
      engineRef.current = null
    },
    []
  )

  useEffect(() => {
    if (enabled && !disabled) engineRef.current?.reveal()
  }, [disabled, enabled])

  useEffect(() => {
    if (enabled) engineRef.current?.updateFades()
  }, [enabled, fadeSize])
}
