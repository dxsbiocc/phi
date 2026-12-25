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
  MOTION_EASE_BLOOM,
  MOTION_EASE_OUT,
  prefersReducedMotion
} from '../../../lib/motionTokens'

const SOFT_FADE_EXIT_EASE = 'cubic-bezier(0.4, 0, 0.2, 1)'

/**
 * Organic flower-bloom dialog transition driven entirely on the compositor
 * thread via Web Animations API (0 forced synchronous layout reflows).
 *
 * - Enter: unfolds radially from a centered elliptical bud (`clip-path: ellipse`)
 *   with a single continuous, kink-free subtle overshoot curve (`MOTION_EASE_BLOOM`),
 *   paired with a breathing radial core aura and staggered inner petal layers
 *   (sidebar, content, close button).
 * - Exit: fades out cleanly as a single unified composited layer (`opacity` +
 *   subtle 6px settle, `fill: 'forwards'`) without `clip-path` or decoupled
 *   inner fades that could briefly expose a blank background card.
 * - Interrupt-safe: cancels all active WAAPI handles on rapid toggle or unmount,
 *   and clears `will-change` once settled to avoid idle GPU layer retention.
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
      paper.style.opacity = '1'
      paper.style.transform = 'translate3d(0, 0, 0)'
      paper.style.transformOrigin = '50% 52%'

      if (!prefersReducedMotion() && typeof paper.animate === 'function') {
        budgetReleaseRef.current = acquireUiTransitionBudget(enterMs)
        paper.style.willChange = 'transform, opacity, clip-path'

        const clipAnim = paper.animate(
          [
            { clipPath: 'ellipse(12% 16% at 50% 54%)' },
            { clipPath: 'ellipse(115% 115% at 50% 50%)' }
          ],
          { duration: enterMs, easing: MOTION_EASE_OUT }
        )

        const transformAnim = paper.animate(
          [
            { transform: 'translate3d(0, 18px, 0) scale(0.84) rotate(-1.1deg)' },
            { transform: 'translate3d(0, 0, 0) scale(1) rotate(0deg)' }
          ],
          { duration: enterMs, easing: MOTION_EASE_BLOOM }
        )

        const opacityAnim = paper.animate([{ opacity: 0.94 }, { opacity: 1 }], {
          duration: Math.round(enterMs * 0.2),
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
        })

        const running: Animation[] = [clipAnim, transformAnim, opacityAnim]

        const sidebar = paper.querySelector(
          '[data-phi-settings-bloom-sidebar="true"]'
        ) as HTMLElement | null
        if (sidebar && typeof sidebar.animate === 'function') {
          running.push(
            sidebar.animate(
              [
                { opacity: 0, transform: 'translate3d(-10px, 8px, 0) scale(0.975)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
              ],
              {
                delay: Math.round(enterMs * 0.1),
                duration: Math.round(enterMs * 0.74),
                easing: MOTION_EASE_OUT,
                fill: 'backwards'
              }
            )
          )
        }

        const content = paper.querySelector(
          '[data-phi-settings-bloom-content="true"]'
        ) as HTMLElement | null
        if (content && typeof content.animate === 'function') {
          running.push(
            content.animate(
              [
                { opacity: 0, transform: 'translate3d(0, 12px, 0) scale(0.985)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
              ],
              {
                delay: Math.round(enterMs * 0.16),
                duration: Math.round(enterMs * 0.82),
                easing: MOTION_EASE_OUT,
                fill: 'backwards'
              }
            )
          )
        }

        const closeBtn = paper.querySelector(
          '[data-phi-settings-bloom-close="true"]'
        ) as HTMLElement | null
        if (closeBtn && typeof closeBtn.animate === 'function') {
          running.push(
            closeBtn.animate(
              [
                { opacity: 0, transform: 'scale(0.82) rotate(-24deg)' },
                { opacity: 1, transform: 'scale(1) rotate(0deg)' }
              ],
              {
                delay: Math.round(enterMs * 0.22),
                duration: Math.round(enterMs * 0.62),
                easing: MOTION_EASE_OUT,
                fill: 'backwards'
              }
            )
          )
        }

        const clearWillChange = (): void => {
          paper.style.willChange = ''
          budgetReleaseRef.current?.()
          budgetReleaseRef.current = null
        }
        clipAnim.onfinish = clearWillChange
        clipAnim.oncancel = clearWillChange
        animationsRef.current = running
      }
    }

    if (container) onEnter?.(container, isAppearing)
  }

  const handleExit = (): void => {
    const container = nodeRef.current
    const paper = container?.querySelector('.MuiDialog-paper') as HTMLElement | null
    cancelAnimations()

    if (paper) {
      paper.style.transformOrigin = '50% 50%'

      if (!prefersReducedMotion() && typeof paper.animate === 'function') {
        budgetReleaseRef.current = acquireUiTransitionBudget(exitMs)
        paper.style.willChange = 'transform, opacity'

        const fadeOutAnim = paper.animate(
          [
            {
              opacity: 1,
              transform: 'translate3d(0, 0, 0) scale(1)'
            },
            {
              opacity: 0,
              transform: 'translate3d(0, 6px, 0) scale(0.985)'
            }
          ],
          { duration: exitMs, easing: SOFT_FADE_EXIT_EASE, fill: 'forwards' }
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
