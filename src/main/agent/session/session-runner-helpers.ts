import {
  OLDER_KERNEL_BUSY_ERROR_CODE,
  errorCodeOf,
  errorMessage,
  isRetryable,
  type OlderKernelBusyErrorDetail,
  type RemoteOmpFailureDetail
} from '../../../shared/errorCodes'
import { redactSensitiveText } from '../redaction'
import {
  olderKernelBusyDetailForPersistence,
  remoteOmpFailureDetailForPersistence
} from './session-event-payload-projection'
import type { StoredSessionEvent } from './session-store'

export interface QueuedRunPosition {
  readonly sessionId: string
  readonly runId: string
  readonly queuePosition: number
  readonly maxActiveRuns: number
}

export function queuedRunUpdatedEvent(entry: QueuedRunPosition): StoredSessionEvent {
  return {
    eventId: `queue-${entry.runId}-${entry.queuePosition}-${entry.maxActiveRuns}`,
    sessionId: entry.sessionId,
    type: 'run_queue_updated',
    runId: entry.runId,
    queuePosition: entry.queuePosition,
    maxActiveRuns: entry.maxActiveRuns,
    createdAt: new Date().toISOString()
  }
}

/** Shared text plus redaction: these messages reach the persisted timeline. */
export function redactedErrorMessage(error: unknown): string {
  return redactSensitiveText(errorMessage(error))
}

/** Additive failure classification for the persisted event; uncoded errors stay as before. */
export function failureFields(error: unknown): {
  errorCode?: string
  retryable?: boolean
  errorDetail?: RemoteOmpFailureDetail | OlderKernelBusyErrorDetail
} {
  const olderKernelBusy = olderKernelBusyDetailForPersistence(error)
  if (olderKernelBusy) {
    return {
      errorCode: OLDER_KERNEL_BUSY_ERROR_CODE,
      retryable: true,
      errorDetail: olderKernelBusy
    }
  }
  const errorCode = errorCodeOf(error)
  if (errorCode === 'UNKNOWN') return {}
  const candidate =
    errorCode === 'REMOTE_OMP_DOWNLOAD_FAILED' || errorCode === 'REMOTE_OMP_HASH_MISMATCH'
      ? remoteOmpFailureDetailForPersistence(error)
      : undefined
  const errorDetail =
    (errorCode === 'REMOTE_OMP_HASH_MISMATCH' && candidate?.cause === 'checksum') ||
    (errorCode === 'REMOTE_OMP_DOWNLOAD_FAILED' && candidate?.cause !== 'checksum')
      ? candidate
      : undefined
  return {
    errorCode,
    retryable: isRetryable(error),
    ...(errorDetail ? { errorDetail } : {})
  }
}

export function createStopReason(): Error {
  return new Error('运行已停止')
}

export function runDurationMs(run: { startedAtMs: number }, endedAtMs: number): number {
  if (!Number.isFinite(run.startedAtMs) || !Number.isFinite(endedAtMs)) return 0
  return Math.max(0, endedAtMs - run.startedAtMs)
}
