import { Box, Typography } from '@mui/material'
import { alpha, lighten } from '@mui/material/styles'

import { RUNNING_BEACON_SIZE_PX } from '../../../lib/sessionBeacon'
import {
  groupMessagesForFeed,
  messageAccentColor,
  type Message,
  type MessageRun
} from '../lib/messages'
import { messagesCopy } from '../lib/messagesCopy'
import { MessageIcon } from './MessageIcon'

const UNREAD_DOT_SX = {
  width: RUNNING_BEACON_SIZE_PX,
  height: RUNNING_BEACON_SIZE_PX,
  borderRadius: '50%',
  bgcolor: 'success.main',
  flexShrink: 0,
  mt: '0.52em',
  opacity: 0.95
} as const

const MESSAGE_ROW_SX = {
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
  '&:focus-visible': {
    outline: '2px solid',
    outlineColor: 'primary.main',
    outlineOffset: 1
  },
  '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
} as const

const BODY_TEXT_BASE_SX = {
  m: 0,
  flex: 1,
  minWidth: 0,
  fontSize: '0.82rem',
  lineHeight: 1.55,
  overflow: 'hidden',
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 3,
  overflowWrap: 'anywhere'
} as const

const INLINE_TIME_SX = {
  flexShrink: 0,
  mt: '0.2em',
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
  onOpenMessage
}: {
  message: Message
  read: boolean
  accent: string
  showInlineTime: boolean
  onOpenMessage: (message: Message) => void
}): React.JSX.Element {
  const openLabel = messagesCopy.openMessage(message.title)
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

      <Typography
        component="p"
        sx={{
          ...BODY_TEXT_BASE_SX,
          color: read ? 'text.secondary' : 'text.primary',
          fontWeight: read ? 400 : 500
        }}
      >
        {messageBodyText(message)}
      </Typography>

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
    </Box>
  )
}

function MessageRunRow({
  run,
  readIds,
  onOpenMessage
}: {
  run: MessageRun
  readIds: ReadonlySet<string>
  onOpenMessage: (message: Message) => void
}): React.JSX.Element {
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
      <Box sx={{ mt: 0.15, flexShrink: 0 }}>
        <MessageIcon
          kind={run.lead.kind}
          packageType={run.lead.packageType}
          noticeSeverity={run.lead.systemNotice?.severity}
        />
      </Box>

      <Box sx={{ minWidth: 0, flex: 1 }}>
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

        <Box sx={{ mt: 0.35, display: 'flex', flexDirection: 'column', gap: 0.25 }}>
          {run.messages.map((message, index) => (
            <MessageItemRow
              key={message.id}
              message={message}
              read={readIds.has(message.id)}
              accent={accent}
              showInlineTime={
                index > 0 &&
                Boolean(message.subtitle) &&
                message.subtitle !== run.messages[index - 1]?.subtitle
              }
              onOpenMessage={onOpenMessage}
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
  onOpenMessage
}: {
  messages: readonly Message[]
  readIds: ReadonlySet<string>
  onOpenMessage: (message: Message) => void
}): React.JSX.Element {
  const runs = groupMessagesForFeed(messages, readIds)

  return (
    <Box
      data-phi-messages-feed="true"
      sx={{ display: 'flex', flexDirection: 'column', gap: 2.25, px: 2, py: 2 }}
    >
      {runs.map((run) => (
        <MessageRunRow key={run.key} run={run} readIds={readIds} onOpenMessage={onOpenMessage} />
      ))}
    </Box>
  )
}
