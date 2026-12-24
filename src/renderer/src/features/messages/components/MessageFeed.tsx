import { memo, useMemo, useSyncExternalStore } from 'react'
import { Box, IconButton, Tooltip, Typography } from '@mui/material'
import { alpha, lighten, type Theme } from '@mui/material/styles'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { LuCheck, LuMail, LuX } from 'react-icons/lu'

import { useUiLanguage } from '../../../lib/i18n'
import {
  formatMessageRelativeTime,
  groupMessagesByDay,
  messageAccentColor,
  type Message
} from '../lib/messages'
import { messagesCopy } from '../lib/messagesCopy'
import { MessageIcon } from './MessageIcon'

const CARD_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1]
const RELATIVE_TIME_REFRESH_MS = 60_000
const UNREAD_DOT_SPRING = { type: 'spring', stiffness: 480, damping: 22 } as const
const INSTANT_TRANSITION = { duration: 0 } as const

const clockListeners = new Set<() => void>()
let clockNowMs = Date.now()
let clockTimer: number | null = null
let clockVisibilityListening = false

function notifyClockListeners(): void {
  clockNowMs = Date.now()
  for (const notify of clockListeners) notify()
}

function startClockTimer(): void {
  if (clockTimer !== null || typeof window === 'undefined') return
  if (typeof document !== 'undefined' && document.hidden) return
  clockTimer = window.setInterval(notifyClockListeners, RELATIVE_TIME_REFRESH_MS)
}

function stopClockTimer(): void {
  if (clockTimer !== null && typeof window !== 'undefined') {
    window.clearInterval(clockTimer)
    clockTimer = null
  }
}

function handleClockVisibilityChange(): void {
  if (typeof document === 'undefined') return
  if (document.hidden) {
    stopClockTimer()
    return
  }
  notifyClockListeners()
  startClockTimer()
}

function subscribeMinuteClock(listener: () => void): () => void {
  if (clockListeners.size === 0) clockNowMs = Date.now()
  clockListeners.add(listener)
  startClockTimer()
  if (!clockVisibilityListening && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleClockVisibilityChange)
    clockVisibilityListening = true
  }
  return () => {
    clockListeners.delete(listener)
    if (clockListeners.size === 0) {
      stopClockTimer()
      if (clockVisibilityListening && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleClockVisibilityChange)
        clockVisibilityListening = false
      }
    }
  }
}

const noopSubscribe = (): (() => void) => () => {}

function useRelativeTimeClock(enabled: boolean): number {
  return useSyncExternalStore(
    enabled ? subscribeMinuteClock : noopSubscribe,
    () => clockNowMs,
    () => clockNowMs
  )
}

const ROW_ACTION_BUTTON_SX = {
  width: 24,
  height: 24,
  p: 0.25,
  borderRadius: '6px',
  color: 'text.secondary',
  bgcolor: 'transparent',
  transition: 'background-color 140ms ease, color 140ms ease',
  '&:hover': { bgcolor: 'action.hover', color: 'text.primary' },
  '&:focus-visible': {
    outline: '2px solid',
    outlineColor: 'primary.main',
    outlineOffset: 1
  }
} as const

const ROW_DELETE_BUTTON_SX = {
  ...ROW_ACTION_BUTTON_SX,
  '&:hover': { bgcolor: 'action.hover', color: 'error.main' }
} as const

const DESCRIPTION_TEXT_SX = {
  m: 0,
  fontSize: '0.75rem',
  lineHeight: 1.45,
  color: 'text.secondary',
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden'
} as const

const META_TEXT_SX = {
  fontFamily: 'var(--font-mono)',
  fontSize: '0.68rem',
  lineHeight: 1.35,
  fontVariantNumeric: 'tabular-nums',
  color: 'text.secondary'
} as const

const UNREAD_DOT_SX = {
  flexShrink: 0,
  width: 6,
  height: 6,
  borderRadius: '50%',
  bgcolor: 'primary.main'
} as const

const FEED_CONTAINER_SX = {
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
  px: 1.5,
  py: 1.25
} as const

const GROUP_SECTION_SX = {
  display: 'flex',
  flexDirection: 'column',
  gap: 1
} as const

const GROUP_HEADING_SX = {
  m: 0,
  px: 0.5,
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  fontSize: '0.64rem',
  fontWeight: 600,
  letterSpacing: '0.06em',
  textTransform: 'uppercase',
  color: 'text.secondary'
} as const

const GROUP_LIST_SX = {
  position: 'relative',
  m: 0,
  p: 0,
  listStyle: 'none',
  display: 'flex',
  flexDirection: 'column',
  gap: 1
} as const

const TIME_TEXT_SX = {
  fontSize: '0.66rem',
  lineHeight: 1.38,
  fontVariantNumeric: 'tabular-nums',
  color: 'text.secondary'
} as const

const ACTIONS_ROW_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.25
} as const

const LIST_ITEM_STYLE = { listStyle: 'none' } as const

function messageCardSx(read: boolean) {
  return (theme: Theme) => {
    const isDark = theme.palette.mode === 'dark'
    return {
      display: 'flex',
      alignItems: 'center',
      gap: 1.5,
      minHeight: 68,
      px: 1.5,
      py: 1.25,
      borderRadius: '12px',
      border: '1px solid',
      borderColor: !read
        ? alpha(theme.palette.primary.main, isDark ? 0.34 : 0.24)
        : alpha(theme.palette.text.primary, isDark ? 0.1 : 0.08),
      bgcolor: !read
        ? alpha(theme.palette.primary.main, isDark ? 0.14 : 0.08)
        : alpha(theme.palette.background.paper, isDark ? 0.48 : 0.58),
      boxShadow: isDark
        ? 'inset 0 1px 0 rgba(255, 255, 255, 0.05)'
        : 'inset 0 1px 0 rgba(255, 255, 255, 0.6)',
      minWidth: 0,
      cursor: 'pointer',
      transition: 'background-color 150ms ease, border-color 150ms ease',
      '&:hover': {
        bgcolor: !read
          ? alpha(theme.palette.primary.main, isDark ? 0.18 : 0.11)
          : alpha(theme.palette.background.paper, isDark ? 0.64 : 0.76),
        borderColor: !read
          ? alpha(theme.palette.primary.main, isDark ? 0.44 : 0.34)
          : alpha(theme.palette.text.primary, isDark ? 0.22 : 0.2)
      },
      '&:focus-visible': {
        outline: '2px solid',
        outlineColor: 'primary.main',
        outlineOffset: 1
      },
      '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
    }
  }
}

const MESSAGE_CARD_READ_SX = messageCardSx(true)
const MESSAGE_CARD_UNREAD_SX = messageCardSx(false)

function MessageRowSubtitle({
  message,
  accent
}: {
  message: Message
  accent: string
}): React.JSX.Element {
  if (message.kind === 'system-notice' && Boolean(message.description)) {
    return (
      <Typography component="p" sx={DESCRIPTION_TEXT_SX}>
        {message.description}
      </Typography>
    )
  }
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap', minWidth: 0 }}>
      {message.subtitle ? (
        <Typography component="span" noWrap sx={META_TEXT_SX}>
          {message.subtitle}
        </Typography>
      ) : null}
      {message.status ? (
        <Box
          component="span"
          sx={(theme) => ({
            flexShrink: 0,
            px: 0.7,
            py: 0.1,
            borderRadius: 999,
            fontSize: '0.66rem',
            fontWeight: 600,
            lineHeight: 1.35,
            color: theme.palette.mode === 'dark' ? lighten(accent, 0.35) : accent,
            bgcolor: alpha(accent, theme.palette.mode === 'dark' ? 0.2 : 0.1)
          })}
        >
          {message.status}
        </Box>
      ) : null}
    </Box>
  )
}

function MessageRowContent({
  message,
  read,
  accent,
  reduceMotion
}: {
  message: Message
  read: boolean
  accent: string
  reduceMotion: boolean
}): React.JSX.Element {
  const fullTooltip = message.systemNotice?.message ?? message.title

  return (
    <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.35 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
        <Typography
          component="p"
          noWrap
          title={fullTooltip}
          sx={{
            m: 0,
            flex: '0 1 auto',
            minWidth: 0,
            fontSize: '0.84rem',
            lineHeight: 1.38,
            color: 'text.primary',
            opacity: read ? 0.88 : 1,
            fontWeight: read ? 450 : 600
          }}
        >
          {message.title}
        </Typography>
        <AnimatePresence initial={false}>
          {!read ? (
            <Box
              component={motion.span}
              key="unread-dot"
              initial={reduceMotion ? false : { scale: 0.4, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={reduceMotion ? { opacity: 0 } : { scale: 0.4, opacity: 0 }}
              transition={reduceMotion ? INSTANT_TRANSITION : UNREAD_DOT_SPRING}
              aria-hidden="true"
              title={messagesCopy.unreadMessage}
              data-phi-slot="message-unread-dot"
              sx={UNREAD_DOT_SX}
            />
          ) : null}
        </AnimatePresence>
      </Box>
      <MessageRowSubtitle message={message} accent={accent} />
    </Box>
  )
}

function MessageRowTrailing({
  message,
  read,
  nowMs,
  onMarkRead,
  onMarkUnread,
  onRemoveMessage
}: {
  message: Message
  read: boolean
  nowMs: number
  onMarkRead: (messageId: string) => void
  onMarkUnread: (messageId: string) => void
  onRemoveMessage: (messageId: string) => void
}): React.JSX.Element {
  const toggleReadLabel = read ? messagesCopy.markUnread : messagesCopy.markRead
  const relativeTime = formatMessageRelativeTime(message.createdAt, nowMs)

  return (
    <Box
      sx={{
        flexShrink: 0,
        alignSelf: 'stretch',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-end',
        justifyContent: relativeTime ? 'space-between' : 'center',
        gap: 0.5
      }}
    >
      {relativeTime ? (
        <Typography component="time" dateTime={message.createdAt} sx={TIME_TEXT_SX}>
          {relativeTime}
        </Typography>
      ) : null}

      <Box
        data-phi-message-actions={message.id}
        sx={ACTIONS_ROW_SX}
        onClick={(event) => event.stopPropagation()}
      >
        <Tooltip title={toggleReadLabel}>
          <IconButton
            type="button"
            size="small"
            aria-label={toggleReadLabel}
            data-phi-message-action={read ? 'mark-unread' : 'mark-read'}
            onClick={(event) => {
              event.stopPropagation()
              if (event.detail > 0) event.currentTarget.blur()
              if (read) onMarkUnread(message.id)
              else onMarkRead(message.id)
            }}
            sx={ROW_ACTION_BUTTON_SX}
          >
            {read ? <LuMail size={13.5} /> : <LuCheck size={14} />}
          </IconButton>
        </Tooltip>
        <Tooltip title={messagesCopy.deleteMessage}>
          <IconButton
            type="button"
            size="small"
            aria-label={messagesCopy.deleteMessage}
            data-phi-message-action="delete"
            onClick={(event) => {
              event.stopPropagation()
              if (event.detail > 0) event.currentTarget.blur()
              onRemoveMessage(message.id)
            }}
            sx={ROW_DELETE_BUTTON_SX}
          >
            <LuX size={14} />
          </IconButton>
        </Tooltip>
      </Box>
    </Box>
  )
}

interface MessageItemCardProps {
  message: Message
  staggerIndex: number
  read: boolean
  nowMs: number
  reduceMotion: boolean
  onOpenMessage: (message: Message) => void
  onMarkRead: (messageId: string) => void
  onMarkUnread: (messageId: string) => void
  onRemoveMessage: (messageId: string) => void
}

const MessageItemCard = memo(function MessageItemCard({
  message,
  staggerIndex,
  read,
  nowMs,
  reduceMotion,
  onOpenMessage,
  onMarkRead,
  onMarkUnread,
  onRemoveMessage
}: MessageItemCardProps): React.JSX.Element {
  const openLabel = messagesCopy.openMessage(message.title)
  const accent = messageAccentColor(
    message.kind,
    message.packageType,
    message.systemNotice?.severity
  )
  const enterDelay = reduceMotion ? 0 : staggerIndex * 0.03

  return (
    <motion.li
      layout={reduceMotion ? false : 'position'}
      initial={reduceMotion ? false : { opacity: 0, y: -6 }}
      animate={{
        opacity: 1,
        y: 0,
        transition: { duration: reduceMotion ? 0 : 0.24, delay: enterDelay, ease: CARD_EASE }
      }}
      exit={
        reduceMotion
          ? { opacity: 0, transition: INSTANT_TRANSITION }
          : { opacity: 0, x: 16, transition: { duration: 0.18, ease: CARD_EASE } }
      }
      transition={{ layout: { duration: reduceMotion ? 0 : 0.22, ease: CARD_EASE } }}
      style={LIST_ITEM_STYLE}
    >
      <Box
        role="button"
        tabIndex={0}
        aria-label={read ? openLabel : `${messagesCopy.unreadMessage} · ${openLabel}`}
        data-phi-message={message.id}
        data-phi-message-read={read}
        onClick={(event) => {
          if (event.detail > 0) event.currentTarget.blur()
          onOpenMessage(message)
        }}
        onKeyDown={(event) => {
          if (event.currentTarget !== event.target) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onOpenMessage(message)
          }
        }}
        sx={read ? MESSAGE_CARD_READ_SX : MESSAGE_CARD_UNREAD_SX}
      >
        <MessageIcon
          kind={message.kind}
          packageType={message.packageType}
          noticeSeverity={message.systemNotice?.severity}
        />
        <MessageRowContent
          message={message}
          read={read}
          accent={accent}
          reduceMotion={reduceMotion}
        />
        <MessageRowTrailing
          message={message}
          read={read}
          nowMs={nowMs}
          onMarkRead={onMarkRead}
          onMarkUnread={onMarkUnread}
          onRemoveMessage={onRemoveMessage}
        />
      </Box>
    </motion.li>
  )
})

function MessageDayGroup({
  groupKey,
  label,
  items,
  readIds,
  nowMs,
  reduceMotion,
  onOpenMessage,
  onMarkRead,
  onMarkUnread,
  onRemoveMessage
}: {
  groupKey: string
  label: string
  items: readonly Message[]
  readIds: ReadonlySet<string>
  nowMs: number
  reduceMotion: boolean
  onOpenMessage: (message: Message) => void
  onMarkRead: (messageId: string) => void
  onMarkUnread: (messageId: string) => void
  onRemoveMessage: (messageId: string) => void
}): React.JSX.Element {
  return (
    <Box
      component={motion.section}
      layout={reduceMotion ? false : 'position'}
      initial={reduceMotion ? false : { opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, transition: { duration: reduceMotion ? 0 : 0.16, ease: CARD_EASE } }}
      transition={{
        duration: reduceMotion ? 0 : 0.22,
        ease: CARD_EASE,
        layout: { duration: reduceMotion ? 0 : 0.22, ease: CARD_EASE }
      }}
      data-phi-message-group={groupKey}
      sx={GROUP_SECTION_SX}
    >
      <Box component="h4" sx={GROUP_HEADING_SX}>
        <span>{label}</span>
        <Box
          component="span"
          aria-hidden="true"
          sx={{ flex: 1, height: '1px', bgcolor: 'divider' }}
        />
      </Box>
      <Box component="ul" sx={GROUP_LIST_SX}>
        <AnimatePresence mode="popLayout">
          {items.map((message, index) => (
            <MessageItemCard
              key={message.id}
              message={message}
              staggerIndex={Math.min(index, 6)}
              read={readIds.has(message.id)}
              nowMs={nowMs}
              reduceMotion={reduceMotion}
              onOpenMessage={onOpenMessage}
              onMarkRead={onMarkRead}
              onMarkUnread={onMarkUnread}
              onRemoveMessage={onRemoveMessage}
            />
          ))}
        </AnimatePresence>
      </Box>
    </Box>
  )
}

export function MessageFeed({
  messages,
  readIds,
  onOpenMessage,
  onMarkRead,
  onMarkUnread,
  onRemoveMessage
}: {
  messages: readonly Message[]
  readIds: ReadonlySet<string>
  onOpenMessage: (message: Message) => void
  onMarkRead: (messageId: string) => void
  onMarkUnread: (messageId: string) => void
  onRemoveMessage: (messageId: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const reduceMotion = useReducedMotion() ?? false
  const hasTimestamps = useMemo(
    () => messages.some((message) => Boolean(message.createdAt)),
    [messages]
  )
  const nowMs = useRelativeTimeClock(hasTimestamps)
  const groups = useMemo(() => groupMessagesByDay(messages, nowMs), [messages, nowMs])

  return (
    <Box data-phi-messages-feed="true" sx={FEED_CONTAINER_SX}>
      <AnimatePresence mode="popLayout">
        {groups.map((group) => (
          <MessageDayGroup
            key={group.key}
            groupKey={group.key}
            label={group.label}
            items={group.items}
            readIds={readIds}
            nowMs={nowMs}
            reduceMotion={reduceMotion}
            onOpenMessage={onOpenMessage}
            onMarkRead={onMarkRead}
            onMarkUnread={onMarkUnread}
            onRemoveMessage={onRemoveMessage}
          />
        ))}
      </AnimatePresence>
    </Box>
  )
}
