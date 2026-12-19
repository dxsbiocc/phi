import { Box, Button, CircularProgress, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { useState, type ReactNode } from 'react'
import { errorMessage, type OlderKernelBusyErrorDetail } from '../../../../../shared/errorCodes'
import type { OlderKernelTakeoverOutcome } from '../../../../../shared/olderKernelWaitJobTypes'
import { PhiIcons } from '../../../icons'
import type { UserMessageRetryTarget } from '../../../components/chat/ChatUserMessage'
import { useOlderKernelWaitJob } from '../../jobs/hooks/useBackgroundJobsData'
import {
  cancelOlderKernelWaitJob,
  startOlderKernelWaitJob
} from '../../jobs/lib/olderKernelWaitRunner'

export interface OlderKernelResumePromptParams {
  sessionId: string
  sessionPath: string | null
  cwd?: string
  message: UserMessageRetryTarget
}

export interface OlderKernelBusyContext {
  sessionId: string
  sessionPath: string | null
  sessionTitle?: string
  cwd?: string
  retryTarget?: UserMessageRetryTarget
  /** True when subsequent turns already exist after this error (historical resolved error). */
  superseded?: boolean
  onResumePrompt?: (params: OlderKernelResumePromptParams) => Promise<boolean> | void
}

type TakeoverPhase = 'idle' | 'terminating' | 'needs_force' | 'resolved'

function outcomeHint(outcome: OlderKernelTakeoverOutcome): string {
  switch (outcome) {
    case 'terminated':
      return '旧内核已终止，正在重新接管此会话。'
    case 'already_released':
      return '旧内核已退出并释放会话锁，正在重新接管此会话。'
    case 'holder_changed':
      return '会话锁持有者已变更，请重试或重新发送消息。'
    case 'still_running':
      return '旧内核在收到 SIGTERM 后仍在运行，可选择强制结束 (SIGKILL) 或继续后台等待。'
    case 'not_older_build':
      return '当前占用锁的进程并非旧版 Phi 内核，为安全起见无法自动终止。'
    case 'permission_denied':
      return '权限不足，无法向旧内核进程发送终止信号。'
  }
}

export function OlderKernelBusyCard({
  messageText,
  detail,
  context,
  onOpenBackgroundJobs
}: {
  messageText: string
  detail: OlderKernelBusyErrorDetail
  context?: OlderKernelBusyContext
  onOpenBackgroundJobs: () => void
}): ReactNode {
  const sessionId = context?.sessionId
  const waitJob = useOlderKernelWaitJob(sessionId)
  const [phase, setPhase] = useState<TakeoverPhase>('idle')
  const [feedback, setFeedback] = useState<string | null>(null)
  const [feedbackTone, setFeedbackTone] = useState<'info' | 'warning' | 'error'>('info')

  const isWaiting = waitJob?.state === 'waiting' || waitJob?.state === 'resuming'
  const isReadOnlyHistorical = Boolean(context?.superseded && !isWaiting)
  const effectiveOtherSessions =
    typeof waitJob?.otherLockedSessions === 'number'
      ? waitJob.otherLockedSessions
      : detail.otherLockedSessions

  const triggerResume = async (): Promise<boolean> => {
    if (!context?.retryTarget || !context.onResumePrompt) return true
    const resumed = await context.onResumePrompt({
      sessionId: context.sessionId,
      sessionPath: context.sessionPath,
      cwd: context.cwd,
      message: context.retryTarget
    })
    return resumed !== false
  }

  const handleTakeover = async (force: boolean): Promise<void> => {
    if (!sessionId || typeof window === 'undefined' || !window.api?.takeoverOlderKernel) return
    cancelOlderKernelWaitJob(sessionId)
    setPhase('terminating')
    setFeedback(null)
    try {
      const result = await window.api.takeoverOlderKernel({
        phiSessionId: sessionId,
        expectedPid: detail.holderPid,
        expectedStartedAt: detail.holderStartedAt,
        force,
        kernelSessionId: detail.kernelSessionId
      })
      if (
        result.outcome === 'terminated' ||
        result.outcome === 'already_released' ||
        result.outcome === 'holder_changed'
      ) {
        const resumed = await triggerResume()
        if (!resumed) {
          setPhase('idle')
          setFeedbackTone('warning')
          setFeedback('旧内核锁已释放，但自动重试未触发，请手动重新发送消息。')
          return
        }
        setPhase('resolved')
        setFeedbackTone(result.outcome === 'holder_changed' ? 'warning' : 'info')
        setFeedback(
          context?.retryTarget && context.onResumePrompt
            ? outcomeHint(result.outcome)
            : '旧内核已释放会话锁，现在可以重新发送消息。'
        )
        return
      }
      if (result.outcome === 'still_running') {
        setPhase('needs_force')
        setFeedbackTone('warning')
        setFeedback(outcomeHint(result.outcome))
        return
      }
      setPhase('idle')
      setFeedbackTone('error')
      setFeedback(outcomeHint(result.outcome))
    } catch (err) {
      setPhase('idle')
      setFeedbackTone('error')
      setFeedback(errorMessage(err) || '终止旧内核失败')
    }
  }

  const handleStartWait = (): void => {
    if (!sessionId) return
    setFeedback(null)
    const capturedContext = context
    void startOlderKernelWaitJob({
      sessionId,
      sessionPath: capturedContext?.sessionPath ?? null,
      sessionTitle: capturedContext?.sessionTitle,
      holderPid: detail.holderPid,
      holderStartedAt: detail.holderStartedAt,
      otherLockedSessions: detail.otherLockedSessions,
      kernelSessionId: detail.kernelSessionId,
      onReleased: async () => {
        if (capturedContext?.retryTarget && capturedContext.onResumePrompt) {
          const resumed = await capturedContext.onResumePrompt({
            sessionId: capturedContext.sessionId,
            sessionPath: capturedContext.sessionPath,
            cwd: capturedContext.cwd,
            message: capturedContext.retryTarget
          })
          if (resumed === false) {
            throw new Error('锁已释放，但未能自动恢复原消息，请返回该会话手动重试。')
          }
        }
      }
    })
  }

  const handleCancelWait = (): void => {
    if (!sessionId) return
    cancelOlderKernelWaitJob(sessionId)
  }

  const ErrorIcon = PhiIcons.state.blocked
  const WarningIcon = PhiIcons.state.warning

  return (
    <Box
      data-phi-older-kernel-busy-card="true"
      sx={(theme) => ({
        alignSelf: 'stretch',
        minWidth: 0,
        borderRadius: 1.5,
        border: '1px solid',
        borderColor: alpha(theme.palette.error.main, 0.28),
        bgcolor: alpha(theme.palette.error.main, theme.palette.mode === 'dark' ? 0.08 : 0.04),
        px: 1.5,
        py: 1.25,
        display: 'flex',
        flexDirection: 'column',
        gap: 1
      })}
    >
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.75, minWidth: 0 }}>
        <ErrorIcon
          aria-hidden
          sx={{ fontSize: 16, flexShrink: 0, color: 'error.main', mt: '2px' }}
        />
        <Typography
          variant="body2"
          sx={{ color: 'text.primary', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
        >
          {messageText}
        </Typography>
      </Box>

      {!isReadOnlyHistorical && effectiveOtherSessions > 0 ? (
        <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.75, pl: 0.25 }}>
          <WarningIcon
            aria-hidden
            sx={{ fontSize: 15, flexShrink: 0, color: 'warning.main', mt: '2px' }}
          />
          <Typography variant="caption" sx={{ color: 'warning.main' }}>
            {`该旧内核进程 (PID ${detail.holderPid}) 同时还占用着另外 ${effectiveOtherSessions} 个会话，终止将会中断它们的运行。`}
          </Typography>
        </Box>
      ) : null}

      {isReadOnlyHistorical ? null : isWaiting && waitJob ? (
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 1,
            pt: 0.25
          }}
        >
          <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
            <CircularProgress size={13} thickness={5} />
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              {waitJob.state === 'resuming'
                ? '检测到旧内核已释放锁，正在自动恢复任务…'
                : waitJob.pollCount > 0
                  ? `后台自动轮询中（已检查 ${waitJob.pollCount} 次），锁释放后将自动继续…`
                  : '已启动后台轮询任务，锁释放后将自动继续…'}
            </Typography>
          </Box>
          <Button
            size="small"
            variant="text"
            onClick={onOpenBackgroundJobs}
            sx={{ minHeight: 26, py: 0, px: 0.75, textTransform: 'none' }}
          >
            查看后台任务
          </Button>
          <Button
            size="small"
            variant="outlined"
            color="inherit"
            onClick={handleCancelWait}
            sx={{ minHeight: 26, py: 0, px: 1, textTransform: 'none' }}
          >
            取消等待
          </Button>
          {detail.canTakeover && sessionId ? (
            <Button
              size="small"
              variant="outlined"
              color="error"
              disabled={phase === 'terminating'}
              onClick={() => void handleTakeover(phase === 'needs_force')}
              sx={{ minHeight: 26, py: 0, px: 1, textTransform: 'none' }}
            >
              {phase === 'needs_force' ? '强制结束旧内核' : '改用终止旧内核'}
            </Button>
          ) : null}
        </Box>
      ) : (
        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, pt: 0.25 }}>
          {detail.canTakeover && sessionId ? (
            <Button
              size="small"
              variant={phase === 'needs_force' ? 'contained' : 'outlined'}
              color="error"
              disabled={phase === 'terminating' || phase === 'resolved'}
              onClick={() => void handleTakeover(phase === 'needs_force')}
              startIcon={
                phase === 'terminating' ? <CircularProgress size={12} color="inherit" /> : undefined
              }
              sx={{ minHeight: 28, py: 0, px: 1.25, textTransform: 'none' }}
            >
              {phase === 'terminating'
                ? '正在终止旧内核…'
                : phase === 'needs_force'
                  ? '强制结束旧内核 (SIGKILL)'
                  : '终止旧内核并接管'}
            </Button>
          ) : null}
          {sessionId ? (
            <Button
              size="small"
              variant="outlined"
              color="primary"
              disabled={phase === 'terminating' || phase === 'resolved'}
              onClick={handleStartWait}
              sx={{ minHeight: 28, py: 0, px: 1.25, textTransform: 'none' }}
            >
              继续等待（后台轮询）
            </Button>
          ) : null}
        </Box>
      )}

      {feedback ? (
        <Typography
          variant="caption"
          sx={{
            color:
              feedbackTone === 'error'
                ? 'error.main'
                : feedbackTone === 'warning'
                  ? 'warning.main'
                  : 'text.secondary'
          }}
        >
          {feedback}
        </Typography>
      ) : waitJob?.state === 'failed' && waitJob.error ? (
        <Typography variant="caption" sx={{ color: 'error.main' }}>
          {`后台轮询失败：${waitJob.error}`}
        </Typography>
      ) : null}
    </Box>
  )
}
