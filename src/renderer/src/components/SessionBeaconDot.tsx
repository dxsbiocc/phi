import { Box } from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'
import { useUiLanguage } from '../lib/i18n'
import { navigationCopy } from '../lib/navigationCopy'
import { RUNNING_BEACON_SIZE_PX, type SessionBeaconKind } from '../lib/sessionBeacon'

function sessionBeaconColor(kind: SessionBeaconKind): string {
  if (kind === 'queued') return 'text.disabled'
  if (kind === 'approval' || kind === 'input') return 'warning.main'
  if (kind === 'running' || kind === 'background') return 'info.main'
  if (kind === 'failed') return 'error.main'
  return 'success.main'
}

function sessionBeaconLabel(kind: SessionBeaconKind): string {
  switch (kind) {
    case 'queued':
      return navigationCopy.conversationQueued
    case 'running':
      return navigationCopy.conversationRunning
    case 'background':
      return navigationCopy.conversationBackgroundRunning
    case 'approval':
      return navigationCopy.conversationRequestingPermission
    case 'input':
      return navigationCopy.conversationAwaitingInput
    case 'failed':
      return navigationCopy.unreadConversationFailure
    case 'completed':
      return navigationCopy.unreadCompletedConversation
  }
}

export function SessionBeaconDot({
  kind,
  sizePx = RUNNING_BEACON_SIZE_PX,
  slot = 'session-attention-beacon'
}: {
  kind: SessionBeaconKind
  sizePx?: number
  slot?: string
}): React.JSX.Element {
  useUiLanguage()
  const label = sessionBeaconLabel(kind)
  const isForegroundRunning = kind === 'running'
  const isBackgroundRunning = kind === 'background'
  const isQueued = kind === 'queued'
  const ringBorderPx = sizePx <= 7 ? 1.75 : 2

  return (
    <Box
      component="span"
      aria-label={label}
      title={label}
      data-phi-slot={slot}
      data-phi-beacon-kind={kind}
      sx={{
        width: `${sizePx}px`,
        height: `${sizePx}px`,
        boxSizing: 'border-box',
        borderRadius: '50%',
        flexShrink: 0,
        ...(isBackgroundRunning
          ? {
              border: `${ringBorderPx}px solid`,
              borderColor: 'info.main',
              bgcolor: (theme: Theme) => alpha(theme.palette.info.main, 0.18),
              opacity: 0.86,
              boxShadow: 'none',
              animation: 'sessionBackgroundBeacon 2.2s ease-in-out infinite'
            }
          : isQueued
            ? {
                border: `${ringBorderPx}px solid`,
                borderColor: 'text.disabled',
                bgcolor: (theme: Theme) => alpha(theme.palette.text.secondary, 0.14),
                opacity: 0.72,
                boxShadow: 'none',
                animation: 'sessionQueuedBeacon 2.6s ease-in-out infinite'
              }
            : {
                bgcolor: sessionBeaconColor(kind),
                opacity: isForegroundRunning ? 0.78 : 0.95,
                boxShadow: isForegroundRunning ? 'none' : '0 0 0 3px rgba(0, 0, 0, 0.04)',
                animation: isForegroundRunning
                  ? 'sessionRunningBeacon 1.45s ease-in-out infinite'
                  : 'none'
              }),
        '@keyframes sessionRunningBeacon': {
          '0%, 100%': { opacity: 0.45 },
          '50%': { opacity: 1 }
        },
        '@keyframes sessionBackgroundBeacon': {
          '0%, 100%': { opacity: 0.32 },
          '50%': { opacity: 0.96 }
        },
        '@keyframes sessionQueuedBeacon': {
          '0%, 100%': { opacity: 0.35 },
          '50%': { opacity: 0.85 }
        },
        '@media (prefers-reduced-motion: reduce)': {
          animation: 'none',
          opacity: 0.9
        }
      }}
    />
  )
}
