import { Box, Button, CircularProgress, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import * as ReactModule from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { type OlderKernelBusyErrorDetail } from '../../../../../shared/errorCodes'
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
    message: hasResumeTarget ? outcomeHint(outcome) : '旧内核已释放会话锁，现在可以重新发送消息。'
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
    ? '检测到旧内核已释放锁，正在自动恢复任务…'
    : pollCount > 0
      ? `后台自动轮询中（已检查 ${pollCount} 次），锁释放后将自动继续…`
      : '已启动后台轮询任务，锁释放后将自动继续…'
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
        查看后台任务
      </Button>
      <Button
        size="small"
        variant="outlined"
        color="inherit"
        onClick={onCancelWait}
        sx={{ minHeight: 26, py: 0, px: 1, textTransform: 'none' }}
      >
        取消等待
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
          {phase === 'needs_force' ? '强制结束旧内核' : '改用终止旧内核'}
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
      ? '正在终止旧内核…'
      : phase === 'needs_force'
        ? '强制结束旧内核 (SIGKILL)'
        : '终止旧内核并接管'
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
          继续等待（后台轮询）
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
      {`后台轮询失败：${failedWaitError}`}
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
            applyFeedback(
              'idle',
              'warning',
              '旧内核锁已释放，但自动重试未触发，请手动重新发送消息。'
            )
            return
          }
          const next = takeoverFeedback(
            result.outcome,
            Boolean(latestContext?.retryTarget && latestContext.onResumePrompt)
          )
          applyFeedback(next.phase, next.tone, next.message)
        })
        .catch((err: unknown) => {
          applyFeedback('idle', 'error', formatUserFacingError(err, '终止旧内核失败'))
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
          throw new Error('锁已释放，但未能自动恢复原消息，请返回该会话手动重试。')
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
        {`该旧内核进程 (PID ${holderPid}) 同时还占用着另外 ${count} 个会话，终止将会中断它们的运行。`}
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
