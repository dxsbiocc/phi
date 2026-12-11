import { ButtonBase, CircularProgress, Snackbar, Tooltip } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import { useEffect, useRef, useState } from 'react'

import { PhiIcons } from '../../icons'
import {
  publishEnvSetupState,
  resetEnvSetupState,
  subscribeEnvSetupCompletion,
  useEnvSetupState,
  type EnvSetupState
} from '../../lib/envSetupStore'
import { useUiLanguage } from '../../lib/i18n'
import AppSnackbarCard, { type SnackbarNotice } from '../AppSnackbarCard'

const PILL_HEIGHT_PX = 28

function runtimeDisplayName(runtime: EnvSetupState['runtime']): string {
  return runtime === 'r' ? 'R' : 'Python'
}

function formatPillLabel(state: EnvSetupState, isZh: boolean): string {
  const rt = runtimeDisplayName(state.runtime)
  if (state.stage === 'preparing') {
    const pct = Math.max(0, Math.min(100, Math.round(state.percent)))
    return isZh ? `准备 ${rt} 环境 ${pct}%` : `Preparing ${rt} ${pct}%`
  }
  if (state.stage === 'done') {
    return isZh ? `${rt} 环境就绪` : `${rt} ready`
  }
  if (state.stage === 'error') {
    return isZh ? `${rt} 环境失败` : `${rt} failed`
  }
  return ''
}

function formatCompletionMessage(state: EnvSetupState, isZh: boolean): string {
  const target = state.envName
    ? `${runtimeDisplayName(state.runtime)} (${state.envName})`
    : runtimeDisplayName(state.runtime)
  if (state.stage === 'done') {
    return isZh ? `${target} 运行环境已准备就绪` : `${target} environment is ready`
  }
  const reason = state.message ? `: ${state.message}` : ''
  return isZh
    ? `${target} 运行环境准备失败${reason}`
    : `${target} environment setup failed${reason}`
}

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
 * Shows live progress in the top bar and emits a toast notification upon completion or failure.
 */
export function EnvSetupTopBarIndicator({
  stateOverride
}: {
  stateOverride?: EnvSetupState
}): React.JSX.Element | null {
  const language = useUiLanguage()
  const isZh = language === 'zh-CN'
  const liveState = useEnvSetupState()
  const state = stateOverride ?? liveState
  const [notice, setNotice] = useState<SnackbarNotice | null>(null)
  const noticeIdRef = useRef(1)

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
      const id = noticeIdRef.current++
      setNotice({
        id,
        severity: completed.stage === 'done' ? 'success' : 'error',
        message: formatCompletionMessage(completed, isZh),
        persistent: completed.stage === 'error'
      })
      if (completed.stage === 'done') {
        queueMicrotask(() => resetEnvSetupState())
      }
    })
  }, [isZh])

  const showPill = state.stage !== 'idle'
  if (!showPill && !notice) return null

  return (
    <>
      {showPill ? (
        <Tooltip title={state.message || formatPillLabel(state, isZh)}>
          <ButtonBase
            data-phi-env-setup-indicator={state.stage}
            onClick={() => {
              if (state.stage === 'error' || state.stage === 'done') {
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
            <span>{formatPillLabel(state, isZh)}</span>
          </ButtonBase>
        </Tooltip>
      ) : null}

      <Snackbar
        open={Boolean(notice)}
        autoHideDuration={notice?.persistent ? null : 4500}
        onClose={(_event, reason) => {
          if (reason === 'clickaway' && notice?.persistent) return
          setNotice(null)
        }}
        anchorOrigin={{ vertical: 'top', horizontal: 'right' }}
      >
        {notice ? <AppSnackbarCard notice={notice} onClose={() => setNotice(null)} /> : <span />}
      </Snackbar>
    </>
  )
}
