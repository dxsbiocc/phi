import { isPhiEventType } from '../engine/events'
import type { PhiAgentEvent } from '../engine/types'
import { redactSensitiveText } from '../redaction'
import type {
  SessionEventPersistenceDeps,
  SessionEventPersistenceRun
} from './session-event-persistence'

type CompactionEndEvent = Extract<
  PhiAgentEvent,
  { type: 'auto_compaction_end' | 'manual_compaction_end' }
>

function withRunId(
  run: SessionEventPersistenceRun,
  event: Record<string, unknown>
): Record<string, unknown> {
  return typeof event.runId === 'string' ? event : { ...event, runId: run.runId }
}

function compactionEndAction(summary: CompactionEndEvent): string {
  return summary.type === 'auto_compaction_end' ? summary.action : 'manual'
}

function compactionResultFields(result: CompactionEndEvent['result']): Record<string, unknown> {
  return {
    ...(typeof result?.shortSummary === 'string' ? { shortSummary: result.shortSummary } : {}),
    ...(typeof result?.summary === 'string' ? { summary: result.summary } : {}),
    ...(typeof result?.tokensBefore === 'number' ? { tokensBefore: result.tokensBefore } : {})
  }
}

function compactionTokensAfterFields(tokensAfter: unknown): Record<string, unknown> {
  return typeof tokensAfter === 'number' && Number.isFinite(tokensAfter) && tokensAfter >= 0
    ? { tokensAfter }
    : {}
}

function persistFailedCompaction(
  run: SessionEventPersistenceRun,
  summary: CompactionEndEvent,
  reason: string | undefined,
  deps: SessionEventPersistenceDeps
): Record<string, unknown> {
  const stored = deps.storage.appendSessionEvent(run.phiSessionId, {
    type: 'context_compaction_failed',
    runId: run.runId,
    action: compactionEndAction(summary),
    ...deps.shared.createdAtFromSummary(summary),
    ...(reason ? { reason } : {}),
    errorMessage:
      typeof summary.errorMessage === 'string'
        ? redactSensitiveText(summary.errorMessage)
        : '已取消'
  })
  return { source: 'phi', ...stored }
}

function persistCompletedCompaction(
  run: SessionEventPersistenceRun,
  summary: CompactionEndEvent,
  reason: string | undefined,
  deps: SessionEventPersistenceDeps
): Record<string, unknown> {
  const stored = deps.storage.appendSessionEvent(run.phiSessionId, {
    type: 'context_compacted',
    runId: run.runId,
    action: compactionEndAction(summary),
    ...deps.shared.createdAtFromSummary(summary),
    ...(reason ? { reason } : {}),
    ...compactionResultFields(summary.result),
    ...compactionTokensAfterFields(summary.tokensAfter)
  })
  return { source: 'phi', ...stored }
}

function persistCompactionEnd(
  run: SessionEventPersistenceRun,
  summary: CompactionEndEvent,
  deps: SessionEventPersistenceDeps
): Record<string, unknown> {
  const action = compactionEndAction(summary)
  const reason = run.compactionReasons.get(action)
  run.compactionReasons.delete(action)
  if (summary.type === 'auto_compaction_end' && summary.action === 'shake') {
    return (
      deps.shared.persistSdkShakeEvent(run.phiSessionId, run.runId, summary, reason) ??
      withRunId(run, summary)
    )
  }
  if (summary.skipped) return withRunId(run, summary)
  if (summary.aborted || summary.errorMessage) {
    return persistFailedCompaction(run, summary, reason, deps)
  }
  return persistCompletedCompaction(run, summary, reason, deps)
}

const COMPACTION_DEAD_END_NOTICE_RE =
  /compaction freed too little context|compaction cannot create headroom|pausing automatic maintenance/i

export function isCompactionDeadEndNotice(message: unknown): message is string {
  return typeof message === 'string' && COMPACTION_DEAD_END_NOTICE_RE.test(message)
}

export function persistCompactionAndRetryEvent(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps,
  onRetrySucceededResetFailure: (run: SessionEventPersistenceRun) => void,
  onCompactionDeadEnd?: (run: SessionEventPersistenceRun, message: string) => void
): Record<string, unknown> | undefined {
  const notice =
    summary.type === 'notice'
      ? deps.shared.persistSdkCompactionNotice(run.phiSessionId, run.runId, summary)
      : null
  if (notice) {
    const noticeText =
      typeof notice.noticeText === 'string'
        ? notice.noticeText
        : typeof summary.message === 'string'
          ? summary.message
          : undefined
    if (isCompactionDeadEndNotice(noticeText)) {
      onCompactionDeadEnd?.(run, noticeText)
    }
    return notice
  }
  if (summary.type === 'auto_retry_start') {
    if (typeof summary.errorMessage === 'string') {
      const redacted = redactSensitiveText(summary.errorMessage)
      if (redacted !== summary.errorMessage) {
        return withRunId(run, { ...summary, errorMessage: redacted })
      }
    }
    return withRunId(run, summary)
  }
  if (summary.type === 'auto_retry_end') {
    if (
      isPhiEventType(summary, 'auto_retry_end') &&
      summary.success &&
      !run.stoppingPermanentProviderError
    ) {
      onRetrySucceededResetFailure(run)
    }
    const rawFinalError = typeof summary.finalError === 'string' ? summary.finalError : undefined
    const redactedFinalError =
      rawFinalError !== undefined ? redactSensitiveText(rawFinalError) : undefined
    let retryErrorsChanged = false
    const sanitizedRetryErrors = Array.isArray(summary.retryErrors)
      ? summary.retryErrors.map((entry) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
          const record = entry as Record<string, unknown>
          const rawEntryError =
            typeof record.errorMessage === 'string' ? record.errorMessage : undefined
          const redactedEntryError =
            rawEntryError !== undefined ? redactSensitiveText(rawEntryError) : undefined
          const hasClassification = 'errorClassificationMessage' in record
          if (redactedEntryError === rawEntryError && !hasClassification) return entry
          retryErrorsChanged = true
          const cleaned = { ...record }
          delete cleaned.errorClassificationMessage
          if (redactedEntryError !== undefined) cleaned.errorMessage = redactedEntryError
          return cleaned
        })
      : undefined
    if (redactedFinalError !== rawFinalError || retryErrorsChanged) {
      return withRunId(run, {
        ...summary,
        ...(redactedFinalError !== rawFinalError ? { finalError: redactedFinalError } : {}),
        ...(retryErrorsChanged ? { retryErrors: sanitizedRetryErrors } : {})
      })
    }
    return withRunId(run, summary)
  }
  if (summary.type === 'auto_compaction_start' && typeof summary.action === 'string') {
    if (typeof summary.reason === 'string')
      run.compactionReasons.set(summary.action, summary.reason)
    return withRunId(run, summary)
  }
  if (summary.type === 'manual_compaction_start') {
    if (typeof summary.mode === 'string' && summary.mode.length > 0)
      run.compactionReasons.set('manual', summary.mode)
    return withRunId(run, summary)
  }
  if (
    !isPhiEventType(summary, 'auto_compaction_end') &&
    !isPhiEventType(summary, 'manual_compaction_end')
  )
    return undefined
  return persistCompactionEnd(run, summary, deps)
}
