import { Box, Button, CircularProgress, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import * as ReactModule from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { type OlderKernelBusyErrorDetail } from '../../../../../shared/errorCodes'
import { defineCopy, useUiLanguage } from '../../../lib/i18n'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type { OlderKernelTakeoverOutcome } from '../../../../../shared/olderKernelWaitJobTypes'
import { PhiIcons } from '../../../icons'
import type { UserMessageRetryTarget } from '../../../components/chat/ChatUserMessage'
import { useOlderKernelWaitJob } from '../../jobs/hooks/useBackgroundJobsData'
import {
  cancelOlderKernelWaitJob,
  startOlderKernelWaitJob
} from '../../jobs/lib/olderKernelWaitRunner'

const safeMemo: typeof ReactModule.memo =
  typeof ReactModule.memo === 'function'
    ? ReactModule.memo
    : (((component: unknown) => component) as typeof ReactModule.memo)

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

const olderKernelCopy = defineCopy(
  {
    terminated: 'Older kernel terminated. Taking over this session.',
    alreadyReleased: 'Older kernel exited and released the session lock. Taking over this session.',
    holderChanged: 'Session lock holder changed. Retry or resend your message.',
    stillRunning:
      'Older kernel is still running after SIGTERM. Force kill (SIGKILL) or keep waiting in background.',
    notOlderBuild:
      'The process holding this lock is not an older Phi kernel; automatic termination was skipped for safety.',
    permissionDenied: 'Permission denied when signaling the older kernel process.',
    releasedReadyToSend: 'Older kernel released the session lock. You can resend your message now.',
    resumingAuto: 'Older kernel released the lock; resuming task automatically…',
    pollingCount: (count: number) =>
      `Polling in background (checked ${count} time(s)); will continue automatically once released…`,
    pollingStarted: 'Background polling started; will continue automatically once released…',
    viewBackgroundJobs: 'View background jobs',
    cancelWait: 'Cancel wait',
    forceKillShort: 'Force kill older kernel',
    switchToTerminate: 'Terminate older kernel instead',
    terminating: 'Terminating older kernel…',
    forceKillSigkill: 'Force kill older kernel (SIGKILL)',
    terminateAndTakeover: 'Terminate older kernel & take over',
    continueWaitingPoll: 'Keep waiting (background poll)',
    pollFailed: (error: string) => `Background polling failed: ${error}`,
    releasedManualRetry:
      'Older kernel lock was released, but automatic retry did not run. Please resend manually.',
    terminateFailed: 'Failed to terminate older kernel',
    releasedReturnToRetry:
      'Lock released, but could not resume the original message automatically. Return to the session to retry.',
    siblingWarning: (pid: number, count: number) =>
      `This older kernel process (PID ${pid}) also holds ${count} other session(s); terminating it will interrupt them.`
  },
  {
    terminated: '旧内核已终止，正在重新接管此会话。',
    alreadyReleased: '旧内核已退出并释放会话锁，正在重新接管此会话。',
    holderChanged: '会话锁持有者已变更，请重试或重新发送消息。',
    stillRunning: '旧内核在收到 SIGTERM 后仍在运行，可选择强制结束 (SIGKILL) 或继续后台等待。',
    notOlderBuild: '当前占用锁的进程并非旧版 Phi 内核，为安全起见无法自动终止。',
    permissionDenied: '权限不足，无法向旧内核进程发送终止信号。',
    releasedReadyToSend: '旧内核已释放会话锁，现在可以重新发送消息。',
    resumingAuto: '检测到旧内核已释放锁，正在自动恢复任务…',
    pollingCount: (count: number) => `后台自动轮询中（已检查 ${count} 次），锁释放后将自动继续…`,
    pollingStarted: '已启动后台轮询任务，锁释放后将自动继续…',
    viewBackgroundJobs: '查看后台任务',
    cancelWait: '取消等待',
    forceKillShort: '强制结束旧内核',
    switchToTerminate: '改用终止旧内核',
    terminating: '正在终止旧内核…',
    forceKillSigkill: '强制结束旧内核 (SIGKILL)',
    terminateAndTakeover: '终止旧内核并接管',
    continueWaitingPoll: '继续等待（后台轮询）',
    pollFailed: (error: string) => `后台轮询失败：${error}`,
    releasedManualRetry: '旧内核锁已释放，但自动重试未触发，请手动重新发送消息。',
    terminateFailed: '终止旧内核失败',
    releasedReturnToRetry: '锁已释放，但未能自动恢复原消息，请返回该会话手动重试。',
    siblingWarning: (pid: number, count: number) =>
      `该旧内核进程 (PID ${pid}) 同时还占用着另外 ${count} 个会话，终止将会中断它们的运行。`
  }
)

function outcomeHint(outcome: OlderKernelTakeoverOutcome): string {
  switch (outcome) {
    case 'terminated':
      return olderKernelCopy.terminated
    case 'already_released':
      return olderKernelCopy.alreadyReleased
    case 'holder_changed':
      return olderKernelCopy.holderChanged
    case 'still_running':
      return olderKernelCopy.stillRunning
    case 'not_older_build':
      return olderKernelCopy.notOlderBuild
    case 'permission_denied':
      return olderKernelCopy.permissionDenied
  }
}

function takeoverFeedback(
  outcome: OlderKernelTakeoverOutcome,
  hasResumeTarget: boolean
): { phase: TakeoverPhase; tone: 'info' | 'warning' | 'error'; message: string } {
  if (outcome === 'still_running') {
    return { phase: 'needs_force', tone: 'warning', message: outcomeHint(outcome) }
  }
  if (outcome === 'not_older_build' || outcome === 'permission_denied') {
    return { phase: 'idle', tone: 'error', message: outcomeHint(outcome) }
  }
  return {
    phase: 'resolved',
    tone: outcome === 'holder_changed' ? 'warning' : 'info',
    message: hasResumeTarget ? outcomeHint(outcome) : olderKernelCopy.releasedReadyToSend
  }
}

function isReleasedOutcome(outcome: OlderKernelTakeoverOutcome): boolean {
  return outcome === 'terminated' || outcome === 'already_released' || outcome === 'holder_changed'
}

const WaitingActions = safeMemo(function WaitingActions({
  pollCount,
  isResuming,
  canTakeover,
  phase,
  onOpenBackgroundJobs,
  onCancelWait,
  onTakeover
}: {
  pollCount: number
  isResuming: boolean
  canTakeover: boolean
  phase: TakeoverPhase
  onOpenBackgroundJobs: () => void
  onCancelWait: () => void
  onTakeover: (force: boolean) => void
}): React.JSX.Element {
  const statusText = isResuming
    ? olderKernelCopy.resumingAuto
    : pollCount > 0
      ? olderKernelCopy.pollingCount(pollCount)
      : olderKernelCopy.pollingStarted
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, pt: 0.25 }}>
      <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
        <CircularProgress size={13} thickness={5} />
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {statusText}
        </Typography>
      </Box>
      <Button
        size="small"
        variant="text"
        onClick={onOpenBackgroundJobs}
        sx={{ minHeight: 26, py: 0, px: 0.75, textTransform: 'none' }}
      >
        {olderKernelCopy.viewBackgroundJobs}
      </Button>
      <Button
        size="small"
        variant="outlined"
        color="inherit"
        onClick={onCancelWait}
        sx={{ minHeight: 26, py: 0, px: 1, textTransform: 'none' }}
      >
        {olderKernelCopy.cancelWait}
      </Button>
      {canTakeover ? (
        <Button
          size="small"
          variant="outlined"
          color="error"
          disabled={phase === 'terminating'}
          onClick={() => onTakeover(phase === 'needs_force')}
          sx={{ minHeight: 26, py: 0, px: 1, textTransform: 'none' }}
        >
          {phase === 'needs_force'
            ? olderKernelCopy.forceKillShort
            : olderKernelCopy.switchToTerminate}
        </Button>
      ) : null}
    </Box>
  )
})

const IdleActions = safeMemo(function IdleActions({
  canTakeover,
  hasSession,
  phase,
  onTakeover,
  onStartWait
}: {
  canTakeover: boolean
  hasSession: boolean
  phase: TakeoverPhase
  onTakeover: (force: boolean) => void
  onStartWait: () => void
}): React.JSX.Element {
  const busy = phase === 'terminating' || phase === 'resolved'
  const takeoverLabel =
    phase === 'terminating'
      ? olderKernelCopy.terminating
      : phase === 'needs_force'
        ? olderKernelCopy.forceKillSigkill
        : olderKernelCopy.terminateAndTakeover
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, pt: 0.25 }}>
      {canTakeover ? (
        <Button
          size="small"
          variant={phase === 'needs_force' ? 'contained' : 'outlined'}
          color="error"
          disabled={busy}
          onClick={() => onTakeover(phase === 'needs_force')}
          startIcon={
            phase === 'terminating' ? <CircularProgress size={12} color="inherit" /> : undefined
          }
          sx={{ minHeight: 28, py: 0, px: 1.25, textTransform: 'none' }}
        >
          {takeoverLabel}
        </Button>
      ) : null}
      {hasSession ? (
        <Button
          size="small"
          variant="outlined"
          color="primary"
          disabled={busy}
          onClick={onStartWait}
          sx={{ minHeight: 28, py: 0, px: 1.25, textTransform: 'none' }}
        >
          {olderKernelCopy.continueWaitingPoll}
        </Button>
      ) : null}
    </Box>
  )
})

const FeedbackLine = safeMemo(function FeedbackLine({
  feedback,
  tone,
  failedWaitError
}: {
  feedback: string | null
  tone: 'info' | 'warning' | 'error'
  failedWaitError?: string
}): React.JSX.Element | null {
  if (feedback) {
    const color =
      tone === 'error' ? 'error.main' : tone === 'warning' ? 'warning.main' : 'text.secondary'
    return (
      <Typography variant="caption" sx={{ color }}>
        {feedback}
      </Typography>
    )
  }
  if (!failedWaitError) return null
  return (
    <Typography variant="caption" sx={{ color: 'error.main' }}>
      {olderKernelCopy.pollFailed(failedWaitError)}
    </Typography>
  )
})

function resumeFromContext(context?: OlderKernelBusyContext): Promise<boolean> {
  if (!context?.retryTarget || !context.onResumePrompt) return Promise.resolve(true)
  return Promise.resolve(
    context.onResumePrompt({
      sessionId: context.sessionId,
      sessionPath: context.sessionPath,
      cwd: context.cwd,
      message: context.retryTarget
    })
  ).then((resumed) => resumed !== false)
}

function useTakeoverController(
  detail: OlderKernelBusyErrorDetail,
  context?: OlderKernelBusyContext
): {
  phase: TakeoverPhase
  feedback: string | null
  feedbackTone: 'info' | 'warning' | 'error'
  handleTakeover: (force: boolean) => void
  handleStartWait: () => void
  handleCancelWait: () => void
} {
  const detailRef = useRef(detail)
  const contextRef = useRef(context)
  useEffect(() => {
    detailRef.current = detail
    contextRef.current = context
  }, [detail, context])

  const [phase, setPhase] = useState<TakeoverPhase>('idle')
  const [feedback, setFeedback] = useState<string | null>(null)
  const [feedbackTone, setFeedbackTone] = useState<'info' | 'warning' | 'error'>('info')

  const applyFeedback = useCallback(
    (nextPhase: TakeoverPhase, tone: 'info' | 'warning' | 'error', message: string): void => {
      setPhase(nextPhase)
      setFeedbackTone(tone)
      setFeedback(message)
    },
    []
  )

  const handleTakeover = useCallback(
    (force: boolean): void => {
      const currentContext = contextRef.current
      const currentDetail = detailRef.current
      const sessionId = currentContext?.sessionId
      if (!sessionId || typeof window === 'undefined' || !window.api?.takeoverOlderKernel) return
      cancelOlderKernelWaitJob(sessionId)
      setPhase('terminating')
      setFeedback(null)
      void window.api
        .takeoverOlderKernel({
          phiSessionId: sessionId,
          expectedPid: currentDetail.holderPid,
          expectedStartedAt: currentDetail.holderStartedAt,
          force,
          kernelSessionId: currentDetail.kernelSessionId
        })
        .then(async (result) => {
          const latestContext = contextRef.current
          if (isReleasedOutcome(result.outcome) && !(await resumeFromContext(latestContext))) {
            applyFeedback('idle', 'warning', olderKernelCopy.releasedManualRetry)
            return
          }
          const next = takeoverFeedback(
            result.outcome,
            Boolean(latestContext?.retryTarget && latestContext.onResumePrompt)
          )
          applyFeedback(next.phase, next.tone, next.message)
        })
        .catch((err: unknown) => {
          applyFeedback(
            'idle',
            'error',
            formatUserFacingError(err, olderKernelCopy.terminateFailed)
          )
        })
    },
    [applyFeedback]
  )

  const handleStartWait = useCallback((): void => {
    const currentContext = contextRef.current
    const currentDetail = detailRef.current
    const sessionId = currentContext?.sessionId
    if (!sessionId) return
    setFeedback(null)
    void startOlderKernelWaitJob({
      sessionId,
      sessionPath: currentContext?.sessionPath ?? null,
      sessionTitle: currentContext?.sessionTitle,
      holderPid: currentDetail.holderPid,
      holderStartedAt: currentDetail.holderStartedAt,
      otherLockedSessions: currentDetail.otherLockedSessions,
      kernelSessionId: currentDetail.kernelSessionId,
      onReleased: async () => {
        if (!(await resumeFromContext(contextRef.current))) {
          throw new Error(olderKernelCopy.releasedReturnToRetry)
        }
      }
    })
  }, [])

  const handleCancelWait = useCallback((): void => {
    const sessionId = contextRef.current?.sessionId
    if (sessionId) cancelOlderKernelWaitJob(sessionId)
  }, [])

  return { phase, feedback, feedbackTone, handleTakeover, handleStartWait, handleCancelWait }
}

const SiblingSessionWarning = safeMemo(function SiblingSessionWarning({
  holderPid,
  count
}: {
  holderPid: number
  count: number
}): React.JSX.Element | null {
  if (count <= 0) return null
  const WarningIcon = PhiIcons.state.warning
  return (
    <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.75, pl: 0.25 }}>
      <WarningIcon
        aria-hidden
        sx={{ fontSize: 15, flexShrink: 0, color: 'warning.main', mt: '2px' }}
      />
      <Typography variant="caption" sx={{ color: 'warning.main' }}>
        {olderKernelCopy.siblingWarning(holderPid, count)}
      </Typography>
    </Box>
  )
})

const CardActions = safeMemo(function CardActions({
  isReadOnlyHistorical,
  isWaiting,
  pollCount = 0,
  isResuming = false,
  canTakeover,
  hasSession,
  phase,
  onOpenBackgroundJobs,
  onCancelWait,
  onTakeover,
  onStartWait
}: {
  isReadOnlyHistorical: boolean
  isWaiting: boolean
  pollCount?: number
  isResuming?: boolean
  canTakeover: boolean
  hasSession: boolean
  phase: TakeoverPhase
  onOpenBackgroundJobs: () => void
  onCancelWait: () => void
  onTakeover: (force: boolean) => void
  onStartWait: () => void
}): React.JSX.Element | null {
  if (isReadOnlyHistorical) return null
  if (isWaiting) {
    return (
      <WaitingActions
        pollCount={pollCount}
        isResuming={isResuming}
        canTakeover={canTakeover}
        phase={phase}
        onOpenBackgroundJobs={onOpenBackgroundJobs}
        onCancelWait={onCancelWait}
        onTakeover={onTakeover}
      />
    )
  }
  return (
    <IdleActions
      canTakeover={canTakeover}
      hasSession={hasSession}
      phase={phase}
      onTakeover={onTakeover}
      onStartWait={onStartWait}
    />
  )
})

export const OlderKernelBusyCard = safeMemo(function OlderKernelBusyCard({
  messageText,
  detail,
  context,
  onOpenBackgroundJobs
}: {
  messageText: string
  detail: OlderKernelBusyErrorDetail
  context?: OlderKernelBusyContext
  onOpenBackgroundJobs: () => void
}): React.JSX.Element {
  useUiLanguage()
  const sessionId = context?.sessionId
  const waitJob = useOlderKernelWaitJob(sessionId)
  const ctrl = useTakeoverController(detail, context)
  const isWaiting = Boolean(waitJob?.state === 'waiting' || waitJob?.state === 'resuming')
  const isReadOnlyHistorical = Boolean(context?.superseded && !isWaiting)
  const otherCount =
    typeof waitJob?.otherLockedSessions === 'number'
      ? waitJob.otherLockedSessions
      : detail.otherLockedSessions
  const ErrorIcon = PhiIcons.state.blocked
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
      {isReadOnlyHistorical ? null : (
        <SiblingSessionWarning holderPid={detail.holderPid} count={otherCount} />
      )}
      <CardActions
        isReadOnlyHistorical={isReadOnlyHistorical}
        isWaiting={isWaiting}
        pollCount={waitJob?.pollCount ?? 0}
        isResuming={waitJob?.state === 'resuming'}
        canTakeover={Boolean(detail.canTakeover && sessionId)}
        hasSession={Boolean(sessionId)}
        phase={ctrl.phase}
        onOpenBackgroundJobs={onOpenBackgroundJobs}
        onCancelWait={ctrl.handleCancelWait}
        onTakeover={ctrl.handleTakeover}
        onStartWait={ctrl.handleStartWait}
      />
      <FeedbackLine
        feedback={ctrl.feedback}
        tone={ctrl.feedbackTone}
        failedWaitError={waitJob?.state === 'failed' ? waitJob.error : undefined}
      />
    </Box>
  )
})
