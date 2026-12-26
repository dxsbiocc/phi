import { Box, IconButton, Tooltip, Typography } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import {
  memo,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef
} from 'react'

import { PhiIcons } from '../../../icons'
import {
  advanceCardDrag,
  animateCardExit,
  CARD_EXIT_DURATION_MS,
  dismissDirection,
  releaseVelocity,
  snapCardBack,
  type CardDragState
} from '../lib/notificationCardGestures'

const CloseIcon = PhiIcons.action.close

export type ComposerNotificationTone = 'primary' | 'info' | 'warning' | 'success' | 'error'

export interface ComposerNotificationItem {
  readonly id: string
  readonly title: string
  readonly body?: string
  readonly badge?: string
  readonly tone?: ComposerNotificationTone
  readonly icon: ReactNode
  readonly actions?: ReactNode
  readonly role?: 'button' | 'region' | 'status' | 'alert'
  readonly ariaLive?: 'polite' | 'assertive'
  readonly dataAttributes?: Record<string, string>
  readonly dismissLabel?: string
  readonly onAction?: () => void
  readonly onDismiss?: () => void
}

function resolveToneColor(theme: Theme, tone: ComposerNotificationTone = 'primary'): string {
  if (tone === 'info') return theme.palette.info.main
  if (tone === 'warning') return theme.palette.warning.main
  if (tone === 'success') return theme.palette.success.main
  if (tone === 'error') return theme.palette.error.main
  return theme.palette.primary.main
}

function buildCardSurfaceSx(tone: ComposerNotificationTone, clickable: boolean): SxProps<Theme> {
  return (theme) => {
    const toneColor = resolveToneColor(theme, tone)
    const isDark = theme.palette.mode === 'dark'
    return {
      position: 'relative',
      display: 'flex',
      alignItems: 'center',
      gap: 1.5,
      width: '100%',
      px: 1.5,
      py: 1.125,
      borderRadius: '14px',
      border: '1px solid',
      borderColor: 'divider',
      bgcolor: 'background.paper',
      boxShadow: isDark ? '0 1px 3px rgba(0, 0, 0, 0.36)' : '0 1px 2px rgba(15, 23, 42, 0.06)',
      cursor: clickable ? 'pointer' : 'default',
      userSelect: 'none',
      touchAction: 'pan-y',
      outline: 'none',
      transition: 'border-color 150ms ease, box-shadow 150ms ease, background-color 150ms ease',
      '&:hover': {
        borderColor: alpha(toneColor, 0.45),
        boxShadow: isDark ? '0 2px 8px rgba(0, 0, 0, 0.44)' : '0 2px 8px rgba(15, 23, 42, 0.08)',
        '& .phi-notif-dismiss-btn': { opacity: 1 }
      },
      '&:focus-visible': {
        borderColor: toneColor,
        boxShadow: `0 0 0 2px ${alpha(toneColor, 0.22)}`
      }
    }
  }
}

function buildBadgeSx(tone: ComposerNotificationTone): SxProps<Theme> {
  return (theme) => {
    const toneColor = resolveToneColor(theme, tone)
    return {
      flexShrink: 0,
      px: 0.75,
      py: 0.125,
      borderRadius: '6px',
      fontSize: '0.72rem',
      fontWeight: 600,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      lineHeight: 1.4,
      color: toneColor,
      bgcolor: alpha(toneColor, theme.palette.mode === 'dark' ? 0.16 : 0.1)
    }
  }
}

function buildIconBoxSx(tone: ComposerNotificationTone): SxProps<Theme> {
  return (theme) => {
    const toneColor = resolveToneColor(theme, tone)
    return {
      width: 32,
      height: 32,
      borderRadius: '9px',
      flexShrink: 0,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      bgcolor: alpha(toneColor, theme.palette.mode === 'dark' ? 0.18 : 0.12),
      color: toneColor
    }
  }
}

const CARD_SURFACE_SX: Record<
  ComposerNotificationTone,
  { clickable: SxProps<Theme>; static: SxProps<Theme> }
> = {
  primary: {
    clickable: buildCardSurfaceSx('primary', true),
    static: buildCardSurfaceSx('primary', false)
  },
  info: {
    clickable: buildCardSurfaceSx('info', true),
    static: buildCardSurfaceSx('info', false)
  },
  warning: {
    clickable: buildCardSurfaceSx('warning', true),
    static: buildCardSurfaceSx('warning', false)
  },
  success: {
    clickable: buildCardSurfaceSx('success', true),
    static: buildCardSurfaceSx('success', false)
  },
  error: {
    clickable: buildCardSurfaceSx('error', true),
    static: buildCardSurfaceSx('error', false)
  }
}

const BADGE_SX_BY_TONE: Record<ComposerNotificationTone, SxProps<Theme>> = {
  primary: buildBadgeSx('primary'),
  info: buildBadgeSx('info'),
  warning: buildBadgeSx('warning'),
  success: buildBadgeSx('success'),
  error: buildBadgeSx('error')
}

const ICON_BOX_SX_BY_TONE: Record<ComposerNotificationTone, SxProps<Theme>> = {
  primary: buildIconBoxSx('primary'),
  info: buildIconBoxSx('info'),
  warning: buildIconBoxSx('warning'),
  success: buildIconBoxSx('success'),
  error: buildIconBoxSx('error')
}

const CARD_BODY_BASE_SX = {
  display: 'flex',
  alignItems: 'center',
  gap: 1.5,
  minWidth: 0,
  flex: 1,
  transition: 'opacity 180ms ease'
} as const
const CARD_BODY_ACTIVE_SX = { ...CARD_BODY_BASE_SX, opacity: 1 } as const
const CARD_BODY_MUTED_SX = { ...CARD_BODY_BASE_SX, opacity: 0 } as const
const CARD_TEXT_WRAP_SX = { minWidth: 0, flex: 1 } as const
const CARD_TITLE_ROW_SX = { display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 } as const
const CARD_TITLE_SX = {
  fontWeight: 600,
  fontSize: '0.84rem',
  lineHeight: 1.35,
  color: 'text.primary'
} as const
const CARD_BODY_TEXT_SX = {
  display: 'block',
  mt: 0.25,
  fontSize: '0.78rem',
  lineHeight: 1.4,
  color: 'text.secondary',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap'
} as const
const CARD_ACTIONS_WRAP_SX = {
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  gap: 0.75
} as const
const DISMISS_BTN_SX: SxProps<Theme> = (theme) => ({
  flexShrink: 0,
  alignSelf: 'center',
  width: 26,
  height: 26,
  p: 0,
  color: 'text.secondary',
  opacity: 0.65,
  transition: 'opacity 150ms ease, background-color 150ms ease, color 150ms ease',
  '&:hover': {
    opacity: 1,
    color: 'text.primary',
    bgcolor: alpha(theme.palette.text.primary, 0.08)
  },
  '&:focus-visible': { opacity: 1 }
})
const DISMISS_ICON_SX = { fontSize: 15 } as const

function NotificationBadge({
  label,
  tone = 'primary'
}: {
  label: string
  tone?: ComposerNotificationTone
}): React.JSX.Element {
  return (
    <Box component="span" sx={BADGE_SX_BY_TONE[tone]}>
      {label}
    </Box>
  )
}

function NotificationCardBody({
  item,
  muted
}: {
  item: ComposerNotificationItem
  muted: boolean
}): React.JSX.Element {
  const tone = item.tone ?? 'primary'
  return (
    <Box sx={muted ? CARD_BODY_MUTED_SX : CARD_BODY_ACTIVE_SX}>
      <Box aria-hidden="true" sx={ICON_BOX_SX_BY_TONE[tone]}>
        {item.icon}
      </Box>
      <Box sx={CARD_TEXT_WRAP_SX}>
        <Box sx={CARD_TITLE_ROW_SX}>
          <Typography variant="body2" noWrap sx={CARD_TITLE_SX}>
            {item.title}
          </Typography>
          {item.badge && <NotificationBadge label={item.badge} tone={tone} />}
        </Box>
        {item.body ? (
          muted ? (
            <Typography variant="caption" sx={CARD_BODY_TEXT_SX}>
              {item.body}
            </Typography>
          ) : (
            <Tooltip title={item.body} enterDelay={500}>
              <Typography variant="caption" sx={CARD_BODY_TEXT_SX}>
                {item.body}
              </Typography>
            </Tooltip>
          )
        ) : null}
      </Box>
    </Box>
  )
}

function NotificationDismissButton({
  label,
  interactive,
  onClick
}: {
  label: string
  interactive: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <Tooltip title={label}>
      <IconButton
        className="phi-notif-dismiss-btn"
        size="small"
        aria-label={label}
        tabIndex={interactive ? 0 : -1}
        onClick={(event) => {
          event.stopPropagation()
          onClick()
        }}
        sx={DISMISS_BTN_SX}
      >
        <CloseIcon sx={DISMISS_ICON_SX} />
      </IconButton>
    </Tooltip>
  )
}

interface CardInteractionBindings {
  cardRef: React.RefObject<HTMLDivElement | null>
  triggerDismiss: (direction?: 1 | -1) => void
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void
  onPointerMove: (event: PointerEvent<HTMLDivElement>) => void
  onPointerUp: (event: PointerEvent<HTMLDivElement>) => void
  onPointerCancel: (event: PointerEvent<HTMLDivElement>) => void
  onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => void
  onClick: () => void
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
}

function usePendingDismissFlush(
  id: string,
  onDismissComplete: (id: string) => void,
  onDismiss?: () => void
): {
  exitTimerRef: React.RefObject<number | null>
  flushDismiss: () => void
} {
  const exitTimerRef = useRef<number | null>(null)
  const completedRef = useRef(false)
  const callbacksRef = useRef({ id, onDismissComplete, onDismiss })
  useEffect(() => {
    callbacksRef.current = { id, onDismissComplete, onDismiss }
  }, [id, onDismiss, onDismissComplete])

  const flushDismiss = (): void => {
    if (completedRef.current) return
    completedRef.current = true
    const { id: currentId, onDismissComplete: done, onDismiss: dismiss } = callbacksRef.current
    done(currentId)
    dismiss?.()
  }

  useEffect(() => {
    return () => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current)
        exitTimerRef.current = null
        flushDismiss()
      }
    }
  }, [])

  return { exitTimerRef, flushDismiss }
}

function useSwipePointerHandlers(args: {
  canSwipe: boolean
  cardRef: React.RefObject<HTMLDivElement | null>
  isDismissed: () => boolean
  setSuppressClick: (suppress: boolean) => void
  triggerDismiss: (direction?: 1 | -1) => void
}): Pick<
  CardInteractionBindings,
  'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel' | 'onLostPointerCapture'
> {
  const dragRef = useRef<CardDragState | null>(null)

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (!args.canSwipe || args.isDismissed() || dragRef.current) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if ((event.target as Element | null)?.closest?.('button')) return
    args.setSuppressClick(false)
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dx: 0,
      axis: null,
      samples: []
    }
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const current = dragRef.current
    if (!current || current.pointerId !== event.pointerId) return
    advanceCardDrag({
      current,
      clientX: event.clientX,
      clientY: event.clientY,
      timeStamp: event.timeStamp,
      target: event.currentTarget,
      cardNode: args.cardRef.current
    })
  }

  const onPointerUp = (event: PointerEvent<HTMLDivElement>): void => {
    const current = dragRef.current
    if (!current || current.pointerId !== event.pointerId) return
    dragRef.current = null
    if (current.axis !== 'x') return
    args.setSuppressClick(true)
    const dir = dismissDirection(current.dx, releaseVelocity(current.samples))
    if (dir === 0) snapCardBack(args.cardRef.current)
    else args.triggerDismiss(dir)
  }

  const onPointerCancel = (event: PointerEvent<HTMLDivElement>): void => {
    const current = dragRef.current
    if (!current || current.pointerId !== event.pointerId) return
    dragRef.current = null
    if (current.axis === 'x') snapCardBack(args.cardRef.current)
  }

  const onLostPointerCapture = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    onPointerCancel(event)
  }

  return { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onLostPointerCapture }
}

function useNotificationCardInteractions(args: {
  id: string
  interactive: boolean
  canSwipe: boolean
  onAction?: () => void
  onDismiss?: () => void
  onDismissStart: (id: string) => void
  onDismissComplete: (id: string) => void
}): CardInteractionBindings {
  const cardRef = useRef<HTMLDivElement | null>(null)
  const suppressClickRef = useRef(false)
  const dismissedRef = useRef(false)
  const { exitTimerRef, flushDismiss } = usePendingDismissFlush(
    args.id,
    args.onDismissComplete,
    args.onDismiss
  )

  const triggerDismiss = (direction: 1 | -1 = 1): void => {
    if (dismissedRef.current) return
    dismissedRef.current = true
    args.onDismissStart(args.id)
    animateCardExit(cardRef.current, direction)
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null
      flushDismiss()
    }, CARD_EXIT_DURATION_MS)
  }

  const pointerHandlers = useSwipePointerHandlers({
    canSwipe: args.canSwipe,
    cardRef,
    isDismissed: () => dismissedRef.current,
    setSuppressClick: (suppress) => {
      suppressClickRef.current = suppress
    },
    triggerDismiss
  })

  const onClick = (): void => {
    if (!args.interactive || dismissedRef.current) return
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    args.onAction?.()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!args.interactive || dismissedRef.current || event.target !== event.currentTarget) return
    if (
      args.onDismiss &&
      (event.key === 'Delete' || event.key === 'Backspace' || event.key === 'Escape')
    ) {
      event.preventDefault()
      triggerDismiss(1)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      args.onAction?.()
    }
  }

  return { cardRef, triggerDismiss, ...pointerHandlers, onClick, onKeyDown }
}

export interface ComposerNotificationCardProps {
  item: ComposerNotificationItem
  defaultDismissLabel: string
  muted: boolean
  interactive: boolean
  canSwipe: boolean
  onDismissStart: (id: string) => void
  onDismissComplete: (id: string) => void
}

export const ComposerNotificationCard = memo(function ComposerNotificationCard({
  item,
  defaultDismissLabel,
  muted,
  interactive,
  canSwipe,
  onDismissStart,
  onDismissComplete
}: ComposerNotificationCardProps): React.JSX.Element {
  const {
    cardRef,
    triggerDismiss,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onLostPointerCapture,
    onClick,
    onKeyDown
  } = useNotificationCardInteractions({
    id: item.id,
    interactive,
    canSwipe,
    onAction: item.onAction,
    onDismiss: item.onDismiss,
    onDismissStart,
    onDismissComplete
  })
  const tone = item.tone ?? 'primary'
  const surfaceSx = item.onAction ? CARD_SURFACE_SX[tone].clickable : CARD_SURFACE_SX[tone].static

  return (
    <Box
      ref={cardRef}
      role={item.role ?? (item.onAction ? 'button' : 'region')}
      aria-live={item.ariaLive}
      tabIndex={interactive && (item.onAction || item.onDismiss) ? 0 : -1}
      aria-label={item.body ? `${item.title}. ${item.body}` : item.title}
      {...item.dataAttributes}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onLostPointerCapture}
      onClick={onClick}
      onKeyDown={onKeyDown}
      sx={surfaceSx}
    >
      <NotificationCardBody item={item} muted={muted} />
      {!muted && item.actions ? (
        <Box onClick={(event) => event.stopPropagation()} sx={CARD_ACTIONS_WRAP_SX}>
          {item.actions}
        </Box>
      ) : null}
      {!muted && item.onDismiss ? (
        <NotificationDismissButton
          label={item.dismissLabel ?? defaultDismissLabel}
          interactive={interactive}
          onClick={() => triggerDismiss(1)}
        />
      ) : null}
    </Box>
  )
})
