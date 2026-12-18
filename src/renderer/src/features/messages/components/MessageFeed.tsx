import { Box, IconButton, Tooltip, Typography } from '@mui/material'
import { alpha, lighten } from '@mui/material/styles'
import { LuMail, LuMailOpen } from 'react-icons/lu'

import { PhiIcons } from '../../../icons'
import { RUNNING_BEACON_SIZE_PX } from '../../../lib/sessionBeacon'
import { messageAccentColor, type Message } from '../lib/messages'
import { messagesCopy } from '../lib/messagesCopy'
import { MessageIcon } from './MessageIcon'

const DeleteIcon = PhiIcons.action.delete

const UNREAD_DOT_SX = {
  width: RUNNING_BEACON_SIZE_PX,
  height: RUNNING_BEACON_SIZE_PX,
  borderRadius: '50%',
  bgcolor: 'success.main',
  flexShrink: 0,
  opacity: 0.95
} as const

const MESSAGE_ROW_SX = {
  display: 'flex',
  alignItems: 'center',
  gap: 1.25,
  px: 1.25,
  py: 1,
  borderRadius: 1.5,
  minWidth: 0,
  cursor: 'pointer',
  transition: 'background-color 140ms ease',
  '&:hover': { bgcolor: 'action.hover' },
  '&:hover .phi-message-row-actions, &:focus-visible .phi-message-row-actions, &:has(:focus-visible) .phi-message-row-actions':
    {
      display: 'inline-flex'
    },
  '&:focus-visible': {
    outline: '2px solid',
    outlineColor: 'primary.main',
    outlineOffset: 1
  },
  '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
} as const

const ROW_ACTIONS_SX = {
  display: 'none',
  alignItems: 'center',
  gap: 0.25,
  flexShrink: 0,
  bgcolor: 'transparent'
} as const

const ROW_ACTION_BUTTON_SX = {
  width: 24,
  height: 24,
  p: 0.25,
  borderRadius: 1,
  color: 'text.secondary',
  bgcolor: 'transparent',
  '&:hover': { bgcolor: 'action.selected', color: 'text.primary' }
} as const

const ROW_DELETE_BUTTON_SX = {
  ...ROW_ACTION_BUTTON_SX,
  '&:hover': { bgcolor: 'action.selected', color: 'error.main' }
} as const

const BODY_TEXT_BASE_SX = {
  m: 0,
  flex: 1,
  minWidth: 0,
  fontSize: '0.82rem',
  lineHeight: 1.45,
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis'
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
  return (
    <Box sx={{ flex: 1, minWidth: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
        {!read ? (
          <Box
            component="span"
            role="img"
            aria-label={messagesCopy.unreadMessage}
            title={messagesCopy.unreadMessage}
            data-phi-slot="message-unread-dot"
            sx={UNREAD_DOT_SX}
          />
        ) : null}

        <Typography
          component="p"
          title={message.title}
          sx={{
            ...BODY_TEXT_BASE_SX,
            color: read ? 'text.secondary' : 'text.primary',
            fontWeight: read ? 400 : 500
          }}
        >
          {message.title}
        </Typography>
      </Box>

      <Box sx={{ mt: 0.25, display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
        {message.subtitle ? (
          <Typography component="span" noWrap sx={META_TEXT_SX}>
            {message.subtitle}
          </Typography>
        ) : null}

        {message.kind !== 'system-notice' && message.status ? (
          <Box
            component="span"
            sx={(theme) => ({
              flexShrink: 0,
              px: 0.65,
              py: 0.1,
              borderRadius: 999,
              fontSize: '0.66rem',
              fontWeight: 600,
              lineHeight: 1.35,
              color: theme.palette.mode === 'dark' ? lighten(accent, 0.35) : accent,
              bgcolor: alpha(accent, theme.palette.mode === 'dark' ? 0.22 : 0.1)
            })}
          >
            {message.status}
          </Box>
        ) : null}
      </Box>
    </Box>
  )
}

function MessageRowActions({
  messageId,
  read,
  onMarkRead,
  onMarkUnread,
  onRemoveMessage
}: {
  messageId: string
  read: boolean
  onMarkRead: (messageId: string) => void
  onMarkUnread: (messageId: string) => void
  onRemoveMessage: (messageId: string) => void
}): React.JSX.Element {
  const toggleReadLabel = read ? messagesCopy.markUnread : messagesCopy.markRead
  return (
    <Box
      className="phi-message-row-actions"
      data-phi-message-actions={messageId}
      sx={ROW_ACTIONS_SX}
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
              onMarkUnread(messageId)
            } else {
              onMarkRead(messageId)
            }
          }}
          sx={ROW_ACTION_BUTTON_SX}
        >
          {read ? <LuMail size={14} /> : <LuMailOpen size={14} />}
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
            onRemoveMessage(messageId)
          }}
          sx={ROW_DELETE_BUTTON_SX}
        >
          <DeleteIcon size={14} />
        </IconButton>
      </Tooltip>
    </Box>
  )
}

function MessageItemRow({
  message,
  read,
  onOpenMessage,
  onMarkRead,
  onMarkUnread,
  onRemoveMessage
}: {
  message: Message
  read: boolean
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
      sx={MESSAGE_ROW_SX}
    >
      <Box sx={{ flexShrink: 0, display: 'flex', alignItems: 'center' }}>
        <MessageIcon
          kind={message.kind}
          packageType={message.packageType}
          noticeSeverity={message.systemNotice?.severity}
        />
      </Box>

      <MessageRowContent message={message} read={read} accent={accent} />

      <MessageRowActions
        messageId={message.id}
        read={read}
        onMarkRead={onMarkRead}
        onMarkUnread={onMarkUnread}
        onRemoveMessage={onRemoveMessage}
      />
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
  return (
    <Box
      data-phi-messages-feed="true"
      sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, px: 1, py: 1.25 }}
    >
      {messages.map((message) => (
        <MessageItemRow
          key={message.id}
          message={message}
          read={readIds.has(message.id)}
          onOpenMessage={onOpenMessage}
          onMarkRead={onMarkRead}
          onMarkUnread={onMarkUnread}
          onRemoveMessage={onRemoveMessage}
        />
      ))}
    </Box>
  )
}
