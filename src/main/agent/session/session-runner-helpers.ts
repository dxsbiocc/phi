import {
  OLDER_KERNEL_BUSY_ERROR_CODE,
  errorCodeOf,
  errorMessage,
  isRetryable,
  type OlderKernelBusyErrorDetail,
  type RemoteOmpFailureDetail
} from '../../../shared/errorCodes'
import {
  classifyProviderError,
  mergeProviderErrorDetails,
  parseProviderErrorDetail,
  type ProviderErrorDetail
} from '../../../shared/providerErrors'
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

function hasProviderProvenance(record: Record<string, unknown>): boolean {
  return (
    record.providerError !== undefined ||
    record.errorClassificationMessage !== undefined ||
    record.errorStatus !== undefined ||
    record.status !== undefined ||
    record.statusCode !== undefined ||
    typeof record.provider === 'string' ||
    typeof record.model === 'string' ||
    typeof record.api === 'string'
  )
}

function providerErrorForPersistence(
  error: unknown,
  requireProvenance: boolean
): ProviderErrorDetail | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as Record<string, unknown>
  const parsed = parseProviderErrorDetail(record.providerError)
  if (requireProvenance && !hasProviderProvenance(record)) return parsed
  const status = record.errorStatus ?? record.status ?? record.statusCode
  const classified = classifyProviderError({
    message: errorMessage(error),
    classificationMessage: record.errorClassificationMessage,
    status,
    api: record.api,
    provider: record.provider,
    model: record.model
  })
  const merged = mergeProviderErrorDetails(parsed, classified)
  return merged && merged.kind !== 'unknown' ? merged : parsed
}

function remoteOmpFailureDetail(
  errorCode: string,
  error: unknown
): RemoteOmpFailureDetail | undefined {
  if (errorCode !== 'REMOTE_OMP_DOWNLOAD_FAILED' && errorCode !== 'REMOTE_OMP_HASH_MISMATCH') {
    return undefined
  }
  const candidate = remoteOmpFailureDetailForPersistence(error)
  if (errorCode === 'REMOTE_OMP_HASH_MISMATCH') {
    return candidate?.cause === 'checksum' ? candidate : undefined
  }
  return candidate?.cause !== 'checksum' ? candidate : undefined
}

/** Additive failure classification for the persisted event; uncoded errors stay as before. */
export function failureFields(error: unknown): {
  errorCode?: string
  retryable?: boolean
  errorDetail?: RemoteOmpFailureDetail | OlderKernelBusyErrorDetail
  providerError?: ProviderErrorDetail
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
  const providerError =
    errorCode === 'PROVIDER_ERROR'
      ? providerErrorForPersistence(error, false)
      : errorCode === 'UNKNOWN'
        ? providerErrorForPersistence(error, true)
        : undefined
  if (errorCode === 'UNKNOWN') {
    return providerError ? { providerError } : {}
  }
  const errorDetail = remoteOmpFailureDetail(errorCode, error)
  return {
    errorCode,
    retryable: isRetryable(error),
    ...(errorDetail ? { errorDetail } : {}),
    ...(providerError ? { providerError } : {})
  }
}

export function createStopReason(): Error {
  return new Error('运行已停止')
}

export function runDurationMs(run: { startedAtMs: number }, endedAtMs: number): number {
  if (!Number.isFinite(run.startedAtMs) || !Number.isFinite(endedAtMs)) return 0
  return Math.max(0, endedAtMs - run.startedAtMs)
}
