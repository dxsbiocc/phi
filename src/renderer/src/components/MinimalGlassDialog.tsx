import {
  cloneElement,
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  type CSSProperties,
  type ReactElement,
  type ReactNode
} from 'react'
import { Box, Dialog, Typography, type DialogProps } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { Transition } from 'react-transition-group'
import type { TransitionProps } from '@mui/material/transitions'
import { LuX } from 'react-icons/lu'

import { acquireUiTransitionBudget, prefersReducedMotion } from '../lib/motionTokens'

export type GlassBlurIntensity = 'sm' | 'md' | 'xl'

const BLUR_PX: Record<GlassBlurIntensity, number> = {
  sm: 12,
  md: 20,
  xl: 28
}

const GLASS_ENTER_MS = 320
const GLASS_EXIT_MS = 180
const SHAKE_MS = 320
const EXIT_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)'

/**
 * Spring-like WAAPI enter/exit transition approximating
 * `{ type: 'spring', stiffness: 460, damping: 34, mass: 0.8 }`
 * entirely on the compositor thread with zero layout thrash.
 */
const GlassDialogTransition = forwardRef(function GlassDialogTransition(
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
    timeout = { enter: GLASS_ENTER_MS, exit: GLASS_EXIT_MS }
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

  const enterMs = typeof timeout === 'number' ? timeout : (timeout.enter ?? GLASS_ENTER_MS)
  const exitMs = typeof timeout === 'number' ? timeout : (timeout.exit ?? GLASS_EXIT_MS)

  const handleEnter = (isAppearing: boolean): void => {
    const container = nodeRef.current
    const paper = container?.querySelector('.MuiDialog-paper') as HTMLElement | null
    cancelAnimations()

    if (paper) {
      paper.style.opacity = '1'
      paper.style.transform = 'translate3d(0, 0, 0) scale(1)'
      paper.style.transformOrigin = '50% 50%'

      if (!prefersReducedMotion() && typeof paper.animate === 'function') {
        budgetReleaseRef.current = acquireUiTransitionBudget(enterMs)
        paper.style.willChange = 'transform, opacity'

        const enterAnim = paper.animate(
          [
            {
              opacity: 0,
              transform: 'translate3d(0, 14px, 0) scale(0.94)',
              offset: 0
            },
            {
              opacity: 1,
              transform: 'translate3d(0, -1px, 0) scale(1.006)',
              offset: 0.62
            },
            {
              opacity: 1,
              transform: 'translate3d(0, 0, 0) scale(1)',
              offset: 1
            }
          ],
          {
            duration: enterMs,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
          }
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
      paper.style.transformOrigin = '50% 50%'

      if (!prefersReducedMotion() && typeof paper.animate === 'function') {
        budgetReleaseRef.current = acquireUiTransitionBudget(exitMs)
        paper.style.willChange = 'transform, opacity'

        const exitAnim = paper.animate(
          [
            { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
            { opacity: 0, transform: 'translate3d(0, 8px, 0) scale(0.96)' }
          ],
          { duration: exitMs, easing: EXIT_EASE, fill: 'forwards' }
        )

        const clearWillChange = (): void => {
          paper.style.willChange = ''
          budgetReleaseRef.current?.()
          budgetReleaseRef.current = null
        }
        exitAnim.onfinish = clearWillChange
        exitAnim.oncancel = clearWillChange
        animationsRef.current = [exitAnim]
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

export interface MinimalGlassDialogProps {
  open: boolean
  onClose: () => void
  title?: ReactNode
  description?: ReactNode
  /** Optional eyebrow label rendered above the title. */
  eyebrow?: ReactNode
  /** Optional leading icon tile rendered beside the header text. */
  headerIcon?: ReactNode
  /** Optional metadata chips/timestamps rendered below the title/description. */
  headerMeta?: ReactNode
  /** Optional right-side action placed next to the circular close button. */
  headerAction?: ReactNode
  children: ReactNode
  footer?: ReactNode
  closeLabel?: string
  closeOnOverlayClick?: boolean
  blurIntensity?: GlassBlurIntensity
  /**
   * Backdrop treatment behind the glass card (never blurred so the modal's own
   * `backdrop-filter` refracts crisp background content without double-blur):
   * - `'clear'` (default): transparent click-capture scrim in light mode (macOS Spotlight/HUD style)
   * - `'dim'`: light unblurred dimming scrim for higher-stakes confirmation/update flows
   */
  backdropTone?: 'clear' | 'dim'
  maxWidth?: number | string
  /** Optional semantic tint for the soft top ambient light halo. */
  accentColor?: string
  /** Extra props forwarded to MUI Dialog (e.g. data-* test hooks). */
  dialogProps?: Partial<Omit<DialogProps, 'open' | 'onClose' | 'children'>>
}

/**
 * Apple liquid-glass inspired minimal modal built on MUI Dialog + WAAPI spring
 * physics. Harmonizes with Phi's light/dark theme and workspace atmosphere
 * CSS variables while preserving full keyboard/ARIA accessibility and SSR/test
 * compatibility.
 */
export function MinimalGlassDialog({
  open,
  onClose,
  title,
  description,
  eyebrow,
  headerIcon,
  headerMeta,
  headerAction,
  children,
  footer,
  closeLabel = 'Close',
  closeOnOverlayClick = true,
  blurIntensity = 'xl',
  backdropTone = 'clear',
  maxWidth = 460,
  accentColor,
  dialogProps
}: MinimalGlassDialogProps): React.JSX.Element {
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const blurPx = BLUR_PX[blurIntensity]

  const triggerBlockedShake = useCallback((): void => {
    const paper = bodyRef.current?.closest('.MuiDialog-paper') as HTMLElement | null
    if (!paper || prefersReducedMotion() || typeof paper.animate !== 'function') return
    paper.animate(
      [
        { transform: 'scale(1)' },
        { transform: 'scale(1.018)', offset: 0.25 },
        { transform: 'scale(0.988)', offset: 0.55 },
        { transform: 'scale(1.005)', offset: 0.8 },
        { transform: 'scale(1)' }
      ],
      { duration: SHAKE_MS, easing: 'ease-out' }
    )
  }, [])

  const handleDialogClose = useCallback<NonNullable<DialogProps['onClose']>>(
    (_event, reason) => {
      if (reason === 'backdropClick' && !closeOnOverlayClick) {
        triggerBlockedShake()
        return
      }
      onClose()
    },
    [closeOnOverlayClick, onClose, triggerBlockedShake]
  )

  return (
    <Dialog
      data-phi-glass-dialog="true"
      {...dialogProps}
      open={open}
      onClose={handleDialogClose}
      maxWidth={false}
      fullWidth
      slots={{ transition: GlassDialogTransition }}
      sx={[
        (theme) => {
          const isDark = theme.palette.mode === 'dark'
          const backgroundColor =
            backdropTone === 'dim'
              ? isDark
                ? 'rgba(0, 0, 0, 0.36)'
                : 'rgba(15, 23, 42, 0.14)'
              : 'transparent'
          return {
            // Override MuiDialog's theme `'& .MuiBackdrop-root'` rule at matching
            // selector specificity so the transparent backdrop is never tinted grey.
            '& .MuiBackdrop-root': {
              backgroundColor,
              backdropFilter: 'none',
              WebkitBackdropFilter: 'none'
            }
          }
        },
        ...(Array.isArray(dialogProps?.sx)
          ? dialogProps.sx
          : dialogProps?.sx
            ? [dialogProps.sx]
            : [])
      ]}
      slotProps={{
        backdrop: {
          timeout: { enter: 180, exit: 150 }
        },
        paper: {
          sx: (theme) => {
            const isDark = theme.palette.mode === 'dark'
            return {
              position: 'relative',
              width: '100%',
              maxWidth,
              m: { xs: 2, sm: 3 },
              p: 3,
              borderRadius: '24px',
              overflow: 'hidden',
              backgroundImage: 'none',
              // Keep true translucency (~72% alpha) so sharp background content
              // visibly refracts through the glass while preserving high text contrast.
              backgroundColor: isDark
                ? 'color-mix(in srgb, color-mix(in srgb, var(--phi-workspace-bg-color, #18181b) 38%, #16161a) 72%, transparent)'
                : 'color-mix(in srgb, color-mix(in srgb, var(--phi-workspace-bg-color, #ffffff) 34%, #ffffff) 72%, transparent)',
              border: isDark
                ? '1px solid rgba(255, 255, 255, 0.16)'
                : '1px solid rgba(255, 255, 255, 0.72)',
              boxShadow: isDark
                ? '0 0 0 0.5px rgba(0, 0, 0, 0.55), 0 28px 70px -12px rgba(0, 0, 0, 0.76), 0 8px 24px -4px rgba(0, 0, 0, 0.42), inset 0 1px 0 0 rgba(255, 255, 255, 0.18)'
                : '0 0 0 0.5px rgba(15, 23, 42, 0.08), 0 24px 64px -12px rgba(15, 23, 42, 0.2), 0 6px 20px -4px rgba(15, 23, 42, 0.08), inset 0 1px 0 0 rgba(255, 255, 255, 0.92)',
              backdropFilter: `blur(${blurPx}px) saturate(1.8)`,
              WebkitBackdropFilter: `blur(${blurPx}px) saturate(1.8)`
            }
          }
        }
      }}
    >
      {/* Top ambient specular highlight glow */}
      <Box
        aria-hidden="true"
        sx={(theme) => {
          const isDark = theme.palette.mode === 'dark'
          return {
            pointerEvents: 'none',
            position: 'absolute',
            top: -96,
            left: '50%',
            width: 300,
            height: 160,
            transform: 'translateX(-50%)',
            borderRadius: '9999px',
            filter: 'blur(48px)',
            bgcolor: accentColor
              ? alpha(accentColor, isDark ? 0.18 : 0.15)
              : isDark
                ? 'rgba(255, 255, 255, 0.1)'
                : 'rgba(255, 255, 255, 0.55)'
          }
        }}
      />
      {accentColor ? (
        <Box
          aria-hidden="true"
          sx={(theme) => ({
            pointerEvents: 'none',
            position: 'absolute',
            top: -88,
            left: '50%',
            width: 180,
            height: 112,
            transform: 'translateX(-50%)',
            borderRadius: '9999px',
            filter: 'blur(36px)',
            bgcolor:
              theme.palette.mode === 'dark'
                ? 'rgba(255, 255, 255, 0.07)'
                : 'rgba(255, 255, 255, 0.5)'
          })}
        />
      ) : null}

      {/* Header */}
      <Box
        sx={{
          position: 'relative',
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 2
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.5, minWidth: 0, flex: 1 }}>
          {headerIcon ? <Box sx={{ flexShrink: 0, pt: 0.15 }}>{headerIcon}</Box> : null}
          <Box sx={{ minWidth: 0, flex: 1 }}>
            {eyebrow ? (
              <Typography
                component="div"
                sx={{
                  fontSize: '0.68rem',
                  fontWeight: 600,
                  letterSpacing: '0.06em',
                  textTransform: 'uppercase',
                  color: 'text.secondary',
                  mb: 0.25
                }}
              >
                {eyebrow}
              </Typography>
            ) : null}
            {title ? (
              <Typography
                component="h3"
                sx={{
                  m: 0,
                  fontSize: '1.0625rem',
                  fontWeight: 600,
                  letterSpacing: '-0.015em',
                  lineHeight: 1.35,
                  color: 'text.primary',
                  overflowWrap: 'anywhere'
                }}
              >
                {title}
              </Typography>
            ) : null}
            {description ? (
              <Typography
                component="div"
                sx={{
                  mt: 0.5,
                  fontSize: '0.8125rem',
                  lineHeight: 1.55,
                  color: 'text.secondary'
                }}
              >
                {description}
              </Typography>
            ) : null}
            {headerMeta ? <Box sx={{ mt: 1 }}>{headerMeta}</Box> : null}
          </Box>
        </Box>

        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexShrink: 0 }}>
          {headerAction}
          <Box
            component="button"
            type="button"
            onClick={onClose}
            aria-label={closeLabel}
            sx={(theme) => {
              const isDark = theme.palette.mode === 'dark'
              return {
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 28,
                height: 28,
                p: 0,
                border: 0,
                borderRadius: '50%',
                cursor: 'pointer',
                bgcolor: isDark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.055)',
                color: isDark ? 'rgba(255, 255, 255, 0.68)' : 'rgba(23, 23, 23, 0.58)',
                transition: 'background-color 140ms ease, color 140ms ease, transform 120ms ease',
                '&:hover': {
                  bgcolor: isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.1)',
                  color: isDark ? '#ffffff' : '#171717'
                },
                '&:active': {
                  transform: 'scale(0.94)'
                },
                '&:focus-visible': {
                  outline: '2px solid',
                  outlineColor: 'primary.main',
                  outlineOffset: 2
                }
              }
            }}
          >
            <LuX size={14} />
          </Box>
        </Box>
      </Box>

      {/* Body */}
      <Box
        ref={bodyRef}
        sx={{
          position: 'relative',
          mt: 2,
          fontSize: '0.875rem',
          lineHeight: 1.6,
          color: 'text.primary'
        }}
      >
        {children}
      </Box>

      {/* Footer */}
      {footer ? (
        <Box
          sx={{
            position: 'relative',
            mt: 2.5,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 1.25,
            flexWrap: 'wrap'
          }}
        >
          {footer}
        </Box>
      ) : null}
    </Dialog>
  )
}
