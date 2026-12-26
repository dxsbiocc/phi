import {
  cloneElement,
  forwardRef,
  useEffect,
  useRef,
  type CSSProperties,
  type ForwardRefExoticComponent,
  type ReactElement,
  type ReactNode,
  type RefAttributes
} from 'react'
import { useForkRef } from '@mui/material/utils'
import { Transition } from 'react-transition-group'
import type { TransitionProps } from '@mui/material/transitions'
import { acquireUiTransitionBudget, prefersReducedMotion } from '../lib/motionTokens'

export const SCROLL_UNROLL_ENTER_MS = 380
export const SCROLL_UNROLL_EXIT_MS = 250
export const SCROLL_UNROLL_TIMEOUT = {
  enter: SCROLL_UNROLL_ENTER_MS,
  exit: SCROLL_UNROLL_EXIT_MS
} as const

// Monotonic spring-deceleration curve: brisk initial unfurl, smooth asymptotic
// cushion to rest with zero overshoot or post-open oscillation/jitter.
const SCROLL_UNROLL_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)'
const SCROLL_ROLLUP_EASE = 'cubic-bezier(0.32, 0, 0.67, 1)'

const INNER_WRAPPER_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  width: '100%',
  minHeight: 0,
  maxHeight: '100%'
}

type UnrollDirection = 'up' | 'down'

type ScrollUnrollChildProps = {
  ref?: React.Ref<HTMLElement>
  className?: string
  style?: CSSProperties
  children?: ReactNode
}

type ScrollUnrollProps = TransitionProps & {
  children: ReactElement<ScrollUnrollChildProps>
}

type SavedSurfaceStyles = {
  target: HTMLElement
  transformOrigin: string
  pointerEvents: string
  clipPath: string
}

function extractCornerRadius(style: CSSStyleDeclaration): string {
  const raw = style.borderTopLeftRadius
  if (!raw || raw === '0px') return '12px'
  const token = raw.split(' ')[0]?.trim()
  return token || '12px'
}

function resolveScrollSurface(node: HTMLElement): {
  surface: HTMLElement
  inner: HTMLElement | null
  radius: string
} {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return { surface: node, inner: null, radius: '12px' }
  }
  const style = window.getComputedStyle(node)
  const hasOwnSurface =
    (style.borderRadius && style.borderRadius !== '0px') ||
    (style.backgroundColor &&
      style.backgroundColor !== 'transparent' &&
      style.backgroundColor !== 'rgba(0, 0, 0, 0)')

  const first = node.firstElementChild
  const directInner =
    first instanceof HTMLElement && first.dataset.phiScrollInner === 'true' ? first : null

  if (hasOwnSurface) {
    return { surface: node, inner: directInner, radius: extractCornerRadius(style) }
  }
  const resolvedSurface =
    directInner && directInner.firstElementChild instanceof HTMLElement
      ? directInner.firstElementChild
      : first instanceof HTMLElement
        ? first
        : node
  const resolvedRadius =
    resolvedSurface === node
      ? extractCornerRadius(style)
      : extractCornerRadius(window.getComputedStyle(resolvedSurface))
  return {
    surface: resolvedSurface,
    inner: resolvedSurface === node ? directInner : null,
    radius: resolvedRadius
  }
}

function closedClip(isUp: boolean, pct: number, radius: string): string {
  return isUp
    ? `inset(${pct}% 0% 0% 0% round ${radius})`
    : `inset(0% 0% ${pct}% 0% round ${radius})`
}

function createScrollUnrollTransition(
  direction: UnrollDirection
): ForwardRefExoticComponent<ScrollUnrollProps & RefAttributes<HTMLElement>> {
  const isUp = direction === 'up'
  const origin = isUp ? '50% 100%' : '50% 0%'
  const launchShiftY = isUp ? 6 : -6
  const innerShiftY = isUp ? 10 : -10

  return forwardRef(function ScrollUnrollTransition(
    props: TransitionProps & {
      children: ReactElement<ScrollUnrollChildProps>
    },
    ref: React.Ref<HTMLElement>
  ) {
    const {
      addEndListener: _addEndListener,
      appear = true,
      children,
      easing: _easing,
      in: inProp,
      mountOnEnter,
      unmountOnExit,
      onEnter,
      onEntered,
      onEntering,
      onExit,
      onExited,
      onExiting,
      timeout = SCROLL_UNROLL_TIMEOUT,
      ...other
    } = props
    void _addEndListener
    void _easing

    const nodeRef = useRef<HTMLElement | null>(null)
    const animationsRef = useRef<Animation[]>([])
    const savedStylesRef = useRef<SavedSurfaceStyles | null>(null)
    const budgetReleaseRef = useRef<(() => void) | null>(null)

    const handleRef = useForkRef(nodeRef, ref, children.props.ref)

    const releaseBudget = (): void => {
      budgetReleaseRef.current?.()
      budgetReleaseRef.current = null
    }

    const restoreSavedStyles = (): void => {
      const saved = savedStylesRef.current
      if (!saved) return
      saved.target.style.transformOrigin = saved.transformOrigin
      saved.target.style.pointerEvents = saved.pointerEvents
      saved.target.style.clipPath = saved.clipPath
      savedStylesRef.current = null
    }

    const cancelAll = (): void => {
      for (const animation of animationsRef.current) {
        animation.cancel()
      }
      animationsRef.current = []
      restoreSavedStyles()
      releaseBudget()
    }

    useEffect(() => cancelAll, [])

    const enterMs =
      typeof timeout === 'number' ? timeout : (timeout.enter ?? SCROLL_UNROLL_ENTER_MS)
    const exitMs = typeof timeout === 'number' ? timeout : (timeout.exit ?? SCROLL_UNROLL_EXIT_MS)

    const stageSurface = (target: HTMLElement, lockPointerEvents: boolean): void => {
      savedStylesRef.current = {
        target,
        transformOrigin: target.style.transformOrigin,
        pointerEvents: target.style.pointerEvents,
        clipPath: target.style.clipPath
      }
      target.style.transformOrigin = origin
      if (lockPointerEvents) {
        target.style.pointerEvents = 'none'
      }
    }

    const handleEnter = (isAppearing: boolean): void => {
      const node = nodeRef.current
      cancelAll()
      if (node) {
        node.style.opacity = '1'
        node.style.transform = ''
        onEnter?.(node, isAppearing)
      }
    }

    const handleEntering = (isAppearing: boolean): void => {
      const node = nodeRef.current
      if (!node) return

      onEntering?.(node, isAppearing)
      node.style.opacity = '1'

      if (prefersReducedMotion() || typeof node.animate !== 'function') return

      const { surface, inner, radius } = resolveScrollSurface(node)
      surface.style.opacity = '1'
      const fullOpenClip = `inset(0% 0% 0% 0% round ${radius})`
      const shadowSafeClip = `inset(-28% -28% -28% -28% round ${radius})`

      stageSurface(surface, false)
      budgetReleaseRef.current = acquireUiTransitionBudget(enterMs)

      // Single continuous curve across [0, 1] with monotonic asymptotic settle:
      // zero post-expansion rebound, zero multi-segment velocity kinks, zero 3D-to-2D AA snap.
      const surfaceAnim = surface.animate(
        [
          {
            offset: 0,
            opacity: 0,
            clipPath: closedClip(isUp, 88, radius),
            transform: `translateY(${launchShiftY}px) scaleY(0.94)`
          },
          {
            offset: 0.2,
            opacity: 1
          },
          {
            offset: 0.82,
            opacity: 1,
            clipPath: fullOpenClip
          },
          {
            offset: 1,
            opacity: 1,
            clipPath: shadowSafeClip,
            transform: 'translateY(0px) scaleY(1)'
          }
        ],
        {
          duration: enterMs,
          easing: SCROLL_UNROLL_EASE
        }
      )

      const running: Animation[] = [surfaceAnim]
      if (inner && typeof inner.animate === 'function') {
        running.push(
          inner.animate(
            [
              {
                offset: 0,
                opacity: 0.22,
                transform: `translateY(${innerShiftY}px)`
              },
              {
                offset: 1,
                opacity: 1,
                transform: 'translateY(0px)'
              }
            ],
            {
              duration: Math.round(enterMs * 0.84),
              easing: SCROLL_UNROLL_EASE,
              fill: 'backwards'
            }
          )
        )
      }

      const finishEnter = (): void => {
        restoreSavedStyles()
        releaseBudget()
      }
      surfaceAnim.onfinish = finishEnter
      surfaceAnim.oncancel = finishEnter
      animationsRef.current = running
    }

    const handleEntered = (isAppearing: boolean): void => {
      cancelAll()
      if (nodeRef.current) {
        onEntered?.(nodeRef.current, isAppearing)
      }
    }

    const handleExit = (): void => {
      const node = nodeRef.current
      cancelAll()
      if (!node) return

      const { surface, radius } = resolveScrollSurface(node)
      if (!prefersReducedMotion() && typeof surface.animate === 'function') {
        const shadowSafeClip = `inset(-24% -24% -24% -24% round ${radius})`
        const fullOpenClip = `inset(0% 0% 0% 0% round ${radius})`

        stageSurface(surface, true)
        budgetReleaseRef.current = acquireUiTransitionBudget(exitMs)

        const exitAnim = surface.animate(
          [
            {
              offset: 0,
              opacity: 1,
              clipPath: shadowSafeClip,
              transform: 'translateY(0px) scaleY(1)'
            },
            {
              offset: 0.14,
              opacity: 1,
              clipPath: fullOpenClip
            },
            {
              offset: 0.78,
              opacity: 0.92,
              clipPath: closedClip(isUp, 80, radius)
            },
            {
              offset: 1,
              opacity: 0,
              clipPath: closedClip(isUp, 92, radius),
              transform: `translateY(${launchShiftY}px) scaleY(0.94)`
            }
          ],
          {
            duration: exitMs,
            easing: SCROLL_ROLLUP_EASE,
            fill: 'forwards'
          }
        )

        exitAnim.onfinish = releaseBudget
        exitAnim.oncancel = releaseBudget
        animationsRef.current = [exitAnim]
      } else {
        node.style.opacity = '0'
      }

      onExit?.(node)
    }

    const handleExited = (): void => {
      cancelAll()
      if (nodeRef.current) {
        onExited?.(nodeRef.current)
      }
    }

    return (
      <Transition
        appear={appear}
        in={inProp}
        mountOnEnter={mountOnEnter}
        unmountOnExit={unmountOnExit}
        nodeRef={nodeRef}
        timeout={timeout}
        onEnter={handleEnter}
        onEntering={handleEntering}
        onEntered={handleEntered}
        onExit={handleExit}
        onExiting={() => {
          if (nodeRef.current) onExiting?.(nodeRef.current)
        }}
        onExited={handleExited}
        {...other}
      >
        {(state, childProps: Record<string, unknown> = {}) => {
          const { ownerState: _ownerState, ...restChildProps } = childProps
          void _ownerState
          const isHidden = state === 'exited' && !inProp
          return cloneElement(
            children,
            {
              ...restChildProps,
              ref: handleRef,
              style: {
                ...children.props.style,
                ...(state === 'entering' || state === 'entered' || state === 'exiting'
                  ? { opacity: 1 }
                  : {}),
                visibility: isHidden ? 'hidden' : undefined
              }
            },
            <div data-phi-scroll-inner="true" style={INNER_WRAPPER_STYLE}>
              {children.props.children}
            </div>
          )
        }}
      </Transition>
    )
  })
}

export const ScrollUnrollUpTransition = createScrollUnrollTransition('up')
export const ScrollUnrollDownTransition = createScrollUnrollTransition('down')
