import { useSyncExternalStore } from 'react'
import { Box, IconButton, Tooltip, Typography } from '@mui/material'
import { alpha, lighten } from '@mui/material/styles'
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

const clockListeners = new Set<() => void>()
let clockNowMs = Date.now()
let clockTimer: number | null = null

function subscribeMinuteClock(listener: () => void): () => void {
  if (clockListeners.size === 0) clockNowMs = Date.now()
  clockListeners.add(listener)
  if (clockTimer === null && typeof window !== 'undefined') {
    clockTimer = window.setInterval(() => {
      clockNowMs = Date.now()
      for (const notify of clockListeners) notify()
    }, RELATIVE_TIME_REFRESH_MS)
  }
  return () => {
    clockListeners.delete(listener)
    if (clockListeners.size === 0 && clockTimer !== null && typeof window !== 'undefined') {
      window.clearInterval(clockTimer)
      clockTimer = null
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

function MessageRowContent({
  message,
  read,
  accent
}: {
  message: Message
  read: boolean
  accent: string
}): React.JSX.Element {
  const fullTooltip = message.systemNotice?.message ?? message.title
  const showNoticeDescription = message.kind === 'system-notice' && Boolean(message.description)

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
        {!read ? (
          <Box
            component="span"
            aria-hidden="true"
            title={messagesCopy.unreadMessage}
            data-phi-slot="message-unread-dot"
            sx={{
              flexShrink: 0,
              width: 6,
              height: 6,
              borderRadius: '50%',
              bgcolor: 'primary.main'
            }}
          />
        ) : null}
      </Box>

      {showNoticeDescription ? (
        <Typography component="p" sx={DESCRIPTION_TEXT_SX}>
          {message.description}
        </Typography>
      ) : (
        <Box
          sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap', minWidth: 0 }}
        >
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
      )}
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
        <Typography
          component="time"
          dateTime={message.createdAt}
          sx={{
            fontSize: '0.66rem',
            lineHeight: 1.38,
            fontVariantNumeric: 'tabular-nums',
            color: 'text.secondary'
          }}
        >
          {relativeTime}
        </Typography>
      ) : null}

      <Box
        data-phi-message-actions={message.id}
        sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25 }}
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
              if (read) {
                onMarkUnread(message.id)
              } else {
                onMarkRead(message.id)
              }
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

function MessageItemCard({
  message,
  read,
  nowMs,
  reduceMotion,
  onOpenMessage,
  onMarkRead,
  onMarkUnread,
  onRemoveMessage
}: {
  message: Message
  read: boolean
  nowMs: number
  reduceMotion: boolean
  onOpenMessage: (message: Message) => void
  onMarkRead: (messageId: string) => void
  onMarkUnread: (messageId: string) => void
  onRemoveMessage: (messageId: string) => void
}): React.JSX.Element {
  const openLabel = messagesCopy.openMessage(message.title)
  const accent = messageAccentColor(
    message.kind,
    message.packageType,
    message.systemNotice?.severity
  )

  return (
    <motion.li
      layout={!reduceMotion}
      initial={reduceMotion ? false : { opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={reduceMotion ? { opacity: 0 } : { opacity: 0, x: 16 }}
      transition={{ duration: reduceMotion ? 0 : 0.24, ease: CARD_EASE }}
      style={{ listStyle: 'none' }}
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
        sx={(theme) => {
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
              : theme.palette.divider,
            bgcolor: !read
              ? alpha(theme.palette.primary.main, isDark ? 0.09 : 0.035)
              : 'background.paper',
            minWidth: 0,
            cursor: 'pointer',
            transition: 'background-color 150ms ease, border-color 150ms ease',
            '&:hover': {
              bgcolor: !read
                ? alpha(theme.palette.primary.main, isDark ? 0.13 : 0.06)
                : alpha(theme.palette.text.primary, isDark ? 0.05 : 0.025),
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
        }}
      >
        <MessageIcon
          kind={message.kind}
          packageType={message.packageType}
          noticeSeverity={message.systemNotice?.severity}
        />

        <MessageRowContent message={message} read={read} accent={accent} />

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
  const hasTimestamps = messages.some((message) => Boolean(message.createdAt))
  const nowMs = useRelativeTimeClock(hasTimestamps)
  const groups = groupMessagesByDay(messages, nowMs)

  return (
    <Box
      data-phi-messages-feed="true"
      sx={{ display: 'flex', flexDirection: 'column', gap: 2, px: 1.5, py: 1.25 }}
    >
      <AnimatePresence initial={false}>
        {groups.map((group) => (
          <Box
            key={group.key}
            component={motion.section}
            initial={reduceMotion ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduceMotion ? 0 : 0.2, ease: CARD_EASE }}
            data-phi-message-group={group.key}
            sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}
          >
            <Box
              component="h4"
              sx={{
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
              }}
            >
              <span>{group.label}</span>
              <Box
                component="span"
                aria-hidden="true"
                sx={{ flex: 1, height: '1px', bgcolor: 'divider' }}
              />
            </Box>

            <Box
              component="ul"
              sx={{
                m: 0,
                p: 0,
                listStyle: 'none',
                display: 'flex',
                flexDirection: 'column',
                gap: 1
              }}
            >
              <AnimatePresence initial={false}>
                {group.items.map((message) => (
                  <MessageItemCard
                    key={message.id}
                    message={message}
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
        ))}
      </AnimatePresence>
    </Box>
  )
}
