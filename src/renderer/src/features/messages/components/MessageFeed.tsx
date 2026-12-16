import { Box, IconButton, Tooltip, Typography } from '@mui/material'
import { alpha, lighten } from '@mui/material/styles'
import { LuMail, LuMailOpen } from 'react-icons/lu'

import { PhiIcons } from '../../../icons'
import { RUNNING_BEACON_SIZE_PX } from '../../../lib/sessionBeacon'
import {
  groupMessagesForFeed,
  messageAccentColor,
  type Message,
  type MessageRun
} from '../lib/messages'
import { messagesCopy } from '../lib/messagesCopy'
import { MessageIcon } from './MessageIcon'

const DeleteIcon = PhiIcons.action.delete

const UNREAD_DOT_SX = {
  width: RUNNING_BEACON_SIZE_PX,
  height: RUNNING_BEACON_SIZE_PX,
  borderRadius: '50%',
  bgcolor: 'success.main',
  flexShrink: 0,
  mt: '0.48em',
  opacity: 0.95
} as const

const MESSAGE_ROW_SX = {
  position: 'relative',
  display: 'flex',
  alignItems: 'flex-start',
  gap: 0.75,
  mx: -0.75,
  px: 0.75,
  py: 0.4,
  borderRadius: 1.5,
  minWidth: 0,
  cursor: 'pointer',
  transition: 'background-color 140ms ease',
  '&:hover': { bgcolor: 'action.hover' },
  '&:hover .phi-message-row-actions, &:focus-within .phi-message-row-actions': {
    opacity: 1,
    pointerEvents: 'auto'
  },
  '&:focus-visible': {
    outline: '2px solid',
    outlineColor: 'primary.main',
    outlineOffset: 1
  },
  '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
} as const

const ROW_ACTIONS_SX = {
  position: 'absolute',
  top: '50%',
  right: 4,
  transform: 'translateY(-50%)',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.25,
  px: 0.35,
  py: 0.2,
  borderRadius: 1,
  bgcolor: 'background.paper',
  border: 1,
  borderColor: 'divider',
  boxShadow: 1,
  opacity: 0,
  pointerEvents: 'none',
  transition: 'opacity 120ms ease',
  '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
} as const

const ROW_ACTION_BUTTON_SX = {
  width: 22,
  height: 22,
  p: 0.25,
  borderRadius: 0.75,
  color: 'text.secondary',
  '&:hover': { bgcolor: 'action.hover', color: 'text.primary' }
} as const

const ROW_DELETE_BUTTON_SX = {
  ...ROW_ACTION_BUTTON_SX,
  '&:hover': { bgcolor: 'action.hover', color: 'error.main' }
} as const

const BODY_TEXT_BASE_SX = {
  m: 0,
  minWidth: 0,
  fontSize: '0.82rem',
  lineHeight: 1.45,
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis'
} as const

const TIMESTAMP_CAPTION_SX = {
  display: 'block',
  mt: 0.15,
  fontFamily: 'var(--font-mono)',
  fontSize: '0.68rem',
  lineHeight: 1.3,
  fontVariantNumeric: 'tabular-nums',
  color: 'text.secondary'
} as const

const INLINE_TIME_SX = {
  flexShrink: 0,
  mt: '0.18em',
  fontFamily: 'var(--font-mono)',
  fontSize: '0.68rem',
  fontVariantNumeric: 'tabular-nums',
  color: 'text.disabled'
} as const

function messageBodyText(message: Message): string {
  return message.kind === 'package-update' ? message.status : message.title
}

function MessageItemRow({
  message,
  read,
  accent,
  showInlineTime,
  showSubtitleBelow,
  onOpenMessage,
  onMarkRead,
  onMarkUnread,
  onRemoveMessage
}: {
  message: Message
  read: boolean
  accent: string
  showInlineTime: boolean
  showSubtitleBelow: boolean
  onOpenMessage: (message: Message) => void
  onMarkRead: (messageId: string) => void
  onMarkUnread: (messageId: string) => void
  onRemoveMessage: (messageId: string) => void
}): React.JSX.Element {
  const openLabel = messagesCopy.openMessage(message.title)
  const toggleReadLabel = read ? messagesCopy.markUnread : messagesCopy.markRead
  const bodyText = messageBodyText(message)

  return (
    <Box
      role="button"
      tabIndex={0}
      aria-label={read ? openLabel : `${messagesCopy.unreadMessage} · ${openLabel}`}
      data-phi-message={message.id}
      data-phi-message-read={read}
      onClick={() => onOpenMessage(message)}
      onKeyDown={(event) => {
        if (event.currentTarget !== event.target) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpenMessage(message)
        }
      }}
      sx={MESSAGE_ROW_SX}
    >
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

      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography
          component="p"
          title={bodyText}
          sx={{
            ...BODY_TEXT_BASE_SX,
            color: read ? 'text.secondary' : 'text.primary',
            fontWeight: read ? 400 : 500
          }}
        >
          {bodyText}
        </Typography>

        {showSubtitleBelow && message.subtitle ? (
          <Typography component="span" noWrap sx={TIMESTAMP_CAPTION_SX}>
            {message.subtitle}
          </Typography>
        ) : null}
      </Box>

      {message.kind === 'app-update' ? (
        <Box
          component="span"
          sx={(theme) => ({
            flexShrink: 0,
            alignSelf: 'center',
            px: 0.75,
            py: 0.15,
            borderRadius: 999,
            fontSize: '0.68rem',
            fontWeight: 600,
            lineHeight: 1.35,
            color: theme.palette.mode === 'dark' ? lighten(accent, 0.35) : accent,
            bgcolor: alpha(accent, theme.palette.mode === 'dark' ? 0.22 : 0.1)
          })}
        >
          {message.status}
        </Box>
      ) : null}

      {showInlineTime ? (
        <Typography component="span" noWrap sx={INLINE_TIME_SX}>
          {message.subtitle}
        </Typography>
      ) : null}

      <Box
        className="phi-message-row-actions"
        data-phi-message-actions={message.id}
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
              if (read) {
                onMarkUnread(message.id)
              } else {
                onMarkRead(message.id)
              }
            }}
            sx={ROW_ACTION_BUTTON_SX}
          >
            {read ? <LuMail size={13} /> : <LuMailOpen size={13} />}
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
              onRemoveMessage(message.id)
            }}
            sx={ROW_DELETE_BUTTON_SX}
          >
            <DeleteIcon size={13} />
          </IconButton>
        </Tooltip>
      </Box>
    </Box>
  )
}

function MessageRunRow({
  run,
  readIds,
  onOpenMessage,
  onMarkRead,
  onMarkUnread,
  onRemoveMessage
}: {
  run: MessageRun
  readIds: ReadonlySet<string>
  onOpenMessage: (message: Message) => void
  onMarkRead: (messageId: string) => void
  onMarkUnread: (messageId: string) => void
  onRemoveMessage: (messageId: string) => void
}): React.JSX.Element {
  const isSystemNotice = run.lead.kind === 'system-notice'
  const runHasUnread = run.messages.some((message) => !readIds.has(message.id))
  const accent = messageAccentColor(
    run.lead.kind,
    run.lead.packageType,
    run.lead.systemNotice?.severity
  )

  return (
    <Box
      data-phi-message-run={run.senderKey}
      sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.5, minWidth: 0 }}
    >
      <Box sx={{ mt: 0.25, flexShrink: 0 }}>
        <MessageIcon
          kind={run.lead.kind}
          packageType={run.lead.packageType}
          noticeSeverity={run.lead.systemNotice?.severity}
        />
      </Box>

      <Box sx={{ minWidth: 0, flex: 1 }}>
        {!isSystemNotice ? (
          <Box
            sx={{ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0, flexWrap: 'wrap' }}
          >
            <Typography
              component="span"
              noWrap
              sx={{
                fontSize: '0.84rem',
                fontWeight: runHasUnread ? 600 : 500,
                lineHeight: 1.35,
                color: 'text.primary',
                maxWidth: '100%'
              }}
            >
              {run.senderLabel}
            </Typography>
            {run.lead.subtitle ? (
              <Typography
                component="span"
                noWrap
                sx={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '0.7rem',
                  lineHeight: 1.35,
                  fontVariantNumeric: 'tabular-nums',
                  color: 'text.secondary'
                }}
              >
                {run.lead.subtitle}
              </Typography>
            ) : null}
          </Box>
        ) : null}

        <Box
          sx={{
            mt: isSystemNotice ? 0 : 0.35,
            display: 'flex',
            flexDirection: 'column',
            gap: 0.25
          }}
        >
          {run.messages.map((message, index) => (
            <MessageItemRow
              key={message.id}
              message={message}
              read={readIds.has(message.id)}
              accent={accent}
              showInlineTime={
                !isSystemNotice &&
                index > 0 &&
                Boolean(message.subtitle) &&
                message.subtitle !== run.messages[index - 1]?.subtitle
              }
              showSubtitleBelow={isSystemNotice}
              onOpenMessage={onOpenMessage}
              onMarkRead={onMarkRead}
              onMarkUnread={onMarkUnread}
              onRemoveMessage={onRemoveMessage}
            />
          ))}
        </Box>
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
  const runs = groupMessagesForFeed(messages, readIds)

  return (
    <Box
      data-phi-messages-feed="true"
      sx={{ display: 'flex', flexDirection: 'column', gap: 2, px: 2, py: 2 }}
    >
      {runs.map((run) => (
        <MessageRunRow
          key={run.key}
          run={run}
          readIds={readIds}
          onOpenMessage={onOpenMessage}
          onMarkRead={onMarkRead}
          onMarkUnread={onMarkUnread}
          onRemoveMessage={onRemoveMessage}
        />
      ))}
    </Box>
  )
}
