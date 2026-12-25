import {
  cloneElement,
  forwardRef,
  useEffect,
  useRef,
  type CSSProperties,
  type ReactElement
} from 'react'
import { Transition } from 'react-transition-group'
import type { TransitionProps } from '@mui/material/transitions'
import {
  acquireUiTransitionBudget,
  MOTION_DIALOG_BLOOM_ENTER_MS,
  MOTION_DIALOG_BLOOM_EXIT_MS,
  prefersReducedMotion
} from '../../../lib/motionTokens'

const CALM_ENTER_EASE = 'cubic-bezier(0.2, 0, 0, 1)'
const CALM_EXIT_EASE = 'cubic-bezier(0.4, 0, 0.2, 1)'

/**
 * Calm, eye-friendly single-surface dialog transition on the compositor thread.
 *
 * Avoids radial `clip-path` expansion, slight rotation, and split inner-layer
 * animations — all of which cause sweeping ripple edges and subpixel raster
 * seam lines across large bordered surfaces in Chromium/Skia.
 */
export const SettingsBloomTransition = forwardRef(function SettingsBloomTransition(
  props: TransitionProps & {
    children: ReactElement<{ ref?: React.Ref<HTMLElement>; style?: CSSProperties }>
  },
  ref: React.Ref<HTMLElement>
) {
  const {
    appear = true,
    children,
    in: inProp,
    mountOnEnter,
    unmountOnExit,
    onEnter,
    onEntered,
    onEntering,
    onExit,
    onExited,
    onExiting,
    timeout = { enter: MOTION_DIALOG_BLOOM_ENTER_MS, exit: MOTION_DIALOG_BLOOM_EXIT_MS }
  } = props
  const nodeRef = useRef<HTMLElement | null>(null)
  const animationsRef = useRef<Animation[]>([])
  const budgetReleaseRef = useRef<(() => void) | null>(null)

  const cancelAnimations = (): void => {
    for (const animation of animationsRef.current) {
      animation.cancel()
    }
    animationsRef.current = []
    budgetReleaseRef.current?.()
    budgetReleaseRef.current = null
  }

  useEffect(() => cancelAnimations, [])

  const setMergedRef = (node: HTMLElement | null): void => {
    nodeRef.current = node
    if (typeof ref === 'function') {
      ref(node)
    } else if (ref && typeof ref === 'object') {
      ;(ref as React.MutableRefObject<HTMLElement | null>).current = node
    }
  }

  const enterMs =
    typeof timeout === 'number' ? timeout : (timeout.enter ?? MOTION_DIALOG_BLOOM_ENTER_MS)
  const exitMs =
    typeof timeout === 'number' ? timeout : (timeout.exit ?? MOTION_DIALOG_BLOOM_EXIT_MS)

  const handleEnter = (isAppearing: boolean): void => {
    const container = nodeRef.current
    const paper = container?.querySelector('.MuiDialog-paper') as HTMLElement | null
    cancelAnimations()

    if (paper) {
      paper.style.clipPath = ''
      paper.style.opacity = '1'
      paper.style.transform = 'translate3d(0, 0, 0)'
      paper.style.transformOrigin = '50% 50%'

      if (!prefersReducedMotion() && typeof paper.animate === 'function') {
        budgetReleaseRef.current = acquireUiTransitionBudget(enterMs)
        paper.style.willChange = 'transform, opacity'

        const enterAnim = paper.animate(
          [
            { opacity: 0, transform: 'translate3d(0, 6px, 0) scale(0.985)' },
            { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
          ],
          { duration: enterMs, easing: CALM_ENTER_EASE }
        )

        const clearWillChange = (): void => {
          paper.style.willChange = ''
          budgetReleaseRef.current?.()
          budgetReleaseRef.current = null
        }
        enterAnim.onfinish = clearWillChange
        enterAnim.oncancel = clearWillChange
        animationsRef.current = [enterAnim]
      }
    }

    if (container) onEnter?.(container, isAppearing)
  }

  const handleExit = (): void => {
    const container = nodeRef.current
    const paper = container?.querySelector('.MuiDialog-paper') as HTMLElement | null
    cancelAnimations()

    if (paper) {
      paper.style.clipPath = ''
      paper.style.transformOrigin = '50% 50%'

      if (!prefersReducedMotion() && typeof paper.animate === 'function') {
        budgetReleaseRef.current = acquireUiTransitionBudget(exitMs)
        paper.style.willChange = 'transform, opacity'

        const fadeOutAnim = paper.animate(
          [
            { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
            { opacity: 0, transform: 'translate3d(0, 4px, 0) scale(0.99)' }
          ],
          { duration: exitMs, easing: CALM_EXIT_EASE, fill: 'forwards' }
        )

        const clearWillChange = (): void => {
          paper.style.willChange = ''
          budgetReleaseRef.current?.()
          budgetReleaseRef.current = null
        }
        fadeOutAnim.onfinish = clearWillChange
        fadeOutAnim.oncancel = clearWillChange
        animationsRef.current = [fadeOutAnim]
      } else {
        paper.style.opacity = '0'
      }
    }

    if (container) onExit?.(container)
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
      onEntering={(isAppearing) => {
        if (nodeRef.current) onEntering?.(nodeRef.current, isAppearing)
      }}
      onEntered={(isAppearing) => {
        if (nodeRef.current) onEntered?.(nodeRef.current, isAppearing)
      }}
      onExit={handleExit}
      onExiting={() => {
        if (nodeRef.current) onExiting?.(nodeRef.current)
      }}
      onExited={() => {
        if (nodeRef.current) onExited?.(nodeRef.current)
      }}
    >
      {(state) =>
        cloneElement(children, {
          ref: setMergedRef,
          style: {
            ...children.props.style,
            visibility: state === 'exited' && !inProp ? 'hidden' : undefined
          }
        })
      }
    </Transition>
  )
})
