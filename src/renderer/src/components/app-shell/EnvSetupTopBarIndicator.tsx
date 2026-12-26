import { ButtonBase, CircularProgress, Tooltip } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import { useEffect } from 'react'

import {
  archiveSystemNoticeMessage,
  hasSystemNoticeContaining
} from '../../features/messages/hooks/useMessages'
import { PhiIcons } from '../../icons'
import {
  formatEnvSetupPillLabel,
  formatEnvSetupTooltip,
  publishEnvSetupState,
  resetEnvSetupState,
  subscribeEnvSetupCompletion,
  summarizeEnvSetupError,
  useEnvSetupState,
  type EnvSetupState
} from '../../lib/envSetupStore'
import { useUiLanguage } from '../../lib/i18n'

const PILL_HEIGHT_PX = 28

function pillSx(stage: EnvSetupState['stage']): SxProps<Theme> {
  const tone = stage === 'done' ? 'success' : stage === 'error' ? 'error' : 'info'
  return {
    height: PILL_HEIGHT_PX,
    px: 1.1,
    gap: 0.6,
    borderRadius: '999px',
    display: 'inline-flex',
    alignItems: 'center',
    fontSize: '0.75rem',
    fontWeight: 600,
    lineHeight: 1,
    whiteSpace: 'nowrap',
    pointerEvents: 'auto',
    WebkitAppRegion: 'no-drag',
    border: 1,
    color: `${tone}.main`,
    borderColor: (theme) => alpha(theme.palette[tone].main, 0.3),
    bgcolor: (theme) => alpha(theme.palette[tone].main, 0.12),
    transition: 'background-color 140ms ease',
    '&:hover': {
      bgcolor: (theme) => alpha(theme.palette[tone].main, 0.2)
    }
  }
}

/**
 * Top-bar pill for lazy Python/R environment preparation (mirrors AppUpdateTopBarIndicator).
 * Shows live progress in the top bar; completion/failure notifications flow through the
 * unified global toast + Messages panel instead of a duplicate private Snackbar.
 */
export function EnvSetupTopBarIndicator({
  stateOverride,
  onOpenMessages
}: {
  stateOverride?: EnvSetupState
  onOpenMessages?: () => void
}): React.JSX.Element | null {
  const language = useUiLanguage()
  const isZh = language === 'zh-CN'
  const liveState = useEnvSetupState()
  const state = stateOverride ?? liveState

  useEffect(() => {
    const unsubscribeIpc = window.api?.onEnvSetupProgress?.((next) => {
      publishEnvSetupState(next)
    })
    return () => {
      unsubscribeIpc?.()
    }
  }, [])

  useEffect(() => {
    return subscribeEnvSetupCompletion((completed) => {
      if (completed.stage === 'done') {
        queueMicrotask(() => resetEnvSetupState())
      }
    })
  }, [])

  if (state.stage !== 'preparing' && state.stage !== 'done' && state.stage !== 'error') {
    return null
  }

  return (
    <Tooltip title={formatEnvSetupTooltip(state, isZh)}>
      <ButtonBase
        data-phi-env-setup-indicator={state.stage}
        onClick={() => {
          if (state.stage === 'error') {
            const summary = summarizeEnvSetupError(state.message, state.runtime, isZh)
            const fullDetail = state.message.trim()
            if (!hasSystemNoticeContaining('error', fullDetail || summary)) {
              archiveSystemNoticeMessage({
                severity: 'error',
                message:
                  fullDetail && fullDetail !== summary ? `${summary}\n${fullDetail}` : summary
              })
            }
            onOpenMessages?.()
            resetEnvSetupState()
          } else if (state.stage === 'done') {
            resetEnvSetupState()
          }
        }}
        sx={pillSx(state.stage)}
      >
        {state.stage === 'preparing' ? (
          <CircularProgress size={11} color="inherit" />
        ) : state.stage === 'done' ? (
          <PhiIcons.state.done size={13} aria-hidden />
        ) : (
          <PhiIcons.state.failed size={13} aria-hidden />
        )}
        <span>{formatEnvSetupPillLabel(state, isZh)}</span>
      </ButtonBase>
    </Tooltip>
  )
}
