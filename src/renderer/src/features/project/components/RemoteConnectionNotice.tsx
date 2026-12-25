import { memo } from 'react'
import {
  formatRemoteConnectionMessage,
  isRemoteConnectionBlocked,
  isRemoteSettingsRelevant,
  remoteConnectionCopy
} from '../../../lib/remoteConnectionPresentation'
import { useUiLanguage } from '../../../lib/i18n'
import { Box, Button, CircularProgress, Stack, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { LabeledIconButton } from '../../../components/LabeledIconButton'
import { PhiIcons } from '../../../icons'

import type { RemoteProjectConnectionState } from '../../../../../shared/projectLocation'

function ConnectingNotice({
  hostAlias,
  message,
  compact
}: {
  hostAlias?: string
  message: string
  compact: boolean
}): React.JSX.Element {
  return (
    <Stack
      role="status"
      aria-live="polite"
      direction="row"
      spacing={1}
      sx={{
        alignSelf: 'flex-start',
        alignItems: 'center',
        maxWidth: '100%',
        mx: compact ? 1 : 2,
        my: compact ? 1 : 1.5,
        px: 1.5,
        py: 0.75,
        borderRadius: 99,
        bgcolor: 'background.paper',
        boxShadow: 1,
        color: 'text.secondary'
      }}
    >
      <CircularProgress size={18} color="inherit" />
      <Typography variant="body2">
        {hostAlias ? `${hostAlias} · ` : ''}
        {message}
      </Typography>
    </Stack>
  )
}

export const RemoteConnectionNotice = memo(function RemoteConnectionNotice({
  hostAlias,
  connection,
  onRetry,
  onOpenRemoteSettings,
  compact = false
}: {
  hostAlias?: string
  connection?: RemoteProjectConnectionState
  onRetry: () => void
  onOpenRemoteSettings?: () => void
  compact?: boolean
}): React.JSX.Element | null {
  useUiLanguage()
  const phase = connection?.phase ?? 'unchecked'
  if (phase === 'reachable') return null
  const connecting = phase === 'connecting'
  const blocked = isRemoteConnectionBlocked(phase)
  const settingsRelevant = isRemoteSettingsRelevant(phase)
  const showCooldownGuidance = Boolean(connection?.suggestion?.includes('测试连接可立即重试'))
  const message = formatRemoteConnectionMessage(connection, connecting)
  if (connecting)
    return <ConnectingNotice hostAlias={hostAlias} message={message} compact={compact} />

  const tone = blocked ? 'error' : phase === 'offline' ? 'warning' : 'info'
  const StatusIcon =
    tone === 'error'
      ? PhiIcons.state.blocked
      : tone === 'warning'
        ? PhiIcons.state.warning
        : PhiIcons.state.info

  return (
    <Box
      role={blocked ? 'alert' : 'status'}
      aria-live={blocked ? 'assertive' : 'polite'}
      data-remote-connection-phase={phase}
      sx={(theme) => {
        const toneColor =
          tone === 'error'
            ? theme.palette.error.main
            : tone === 'warning'
              ? theme.palette.warning.main
              : theme.palette.primary.main
        const isDark = theme.palette.mode === 'dark'
        return {
          display: 'flex',
          alignItems: compact ? 'flex-start' : 'center',
          gap: compact ? 1 : 1.25,
          flexShrink: 0,
          borderRadius: 1.5,
          border: '1px solid',
          borderColor: alpha(toneColor, isDark ? 0.3 : 0.22),
          bgcolor: alpha(toneColor, isDark ? 0.09 : 0.045),
          px: compact ? 1.25 : 1.75,
          py: compact ? 1 : 1.125,
          ...(compact
            ? { mx: 1, my: 1 }
            : {
                width: 'calc(100% - 32px)',
                maxWidth: 820,
                mx: 'auto',
                mt: 1.5,
                mb: 0.5
              })
        }
      }}
    >
      <StatusIcon
        aria-hidden
        sx={{
          fontSize: 16,
          flexShrink: 0,
          mt: compact ? '2px' : 0,
          color:
            tone === 'error'
              ? 'error.main'
              : tone === 'warning'
                ? 'warning.main'
                : 'primary.main'
        }}
      />
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography
          variant="body2"
          sx={{ fontWeight: 600, color: 'text.primary', lineHeight: 1.45 }}
        >
          {hostAlias ? `${hostAlias} · ` : ''}
          {message}
        </Typography>
        {(!compact || showCooldownGuidance) && connection?.suggestion ? (
          <Typography
            variant="caption"
            sx={{ display: 'block', color: 'text.secondary', lineHeight: 1.5, mt: 0.25 }}
          >
            {connection.suggestion}
          </Typography>
        ) : null}
        {!compact && phase === 'offline' ? (
          <Typography
            variant="caption"
            sx={{ display: 'block', color: 'text.secondary', lineHeight: 1.5 }}
          >
            {remoteConnectionCopy.historyAndDraftsRemainAvailableVerifyUncertainFileChangesOr}
          </Typography>
        ) : null}
      </Box>
      <Stack
        direction={compact ? 'column' : 'row'}
        spacing={0.75}
        sx={{ flexShrink: 0, alignItems: 'center' }}
      >
        <LabeledIconButton label={remoteConnectionCopy.reconnect} size="small" onClick={onRetry}>
          <PhiIcons.action.refresh size={15} aria-hidden />
        </LabeledIconButton>
        {settingsRelevant && onOpenRemoteSettings ? (
          <Button
            size="small"
            variant="text"
            color="inherit"
            onClick={onOpenRemoteSettings}
            sx={{
              fontSize: '0.75rem',
              color: 'text.secondary',
              minHeight: 28,
              px: 1,
              '&:hover': { color: 'text.primary' }
            }}
          >
            {remoteConnectionCopy.settingsRemote}
          </Button>
        ) : null}
      </Stack>
    </Box>
  )
})

