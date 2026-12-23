import { agentRunNotice, type AgentRunFinishedEvent } from '../../../../../shared/agentRunNotice'
import {
  formatWrapperNoticeSummaryLine,
  wrapperRunNotice,
  type WrapperRunFinishedEvent
} from '../../../../../shared/wrapperRunNotice'
import type { ChatItem } from '../../../types'
import { getUiLanguage } from '../../../lib/i18n'
import { redactProviderErrorMessage } from '../../../lib/providerErrors'
import { approvalItemFromEvent } from './approvalTimeline'
import { chatCopy } from './chatCopy'
import { chatEventCopy } from './chatEventCopy'
import {
  mcpSkipReasonCategory,
  skippedMcpNoticeFromEvent
} from '../../../../../shared/mcpSkippedServers'
import { readRemoteSkillSyncNotice } from '../../../../../shared/remoteSkillSyncNotice'
import {
  OLDER_KERNEL_BUSY_ERROR_CODE,
  TOOL_POLICY_DENIED_ERROR_CODE,
  type OlderKernelBusyErrorDetail
} from '../../../../../shared/errorCodes'
import { parseProviderErrorDetail } from '../../../../../shared/providerErrors'
import { isRecord } from '../../../../../shared/guards'
import { planCopy } from '../../plan/lib/planCopy'
import { planRunSnapshotFromUnknown } from '../../plan/lib/planRunView'
import {
  kernelErrorPresentationFromCode,
  localizeKernelHistoryMissingMessage
} from './kernelErrorCopy'

function createdAtField(createdAt?: string): { createdAt: string } | Record<string, never> {
  return typeof createdAt === 'string' ? { createdAt } : {}
}
function runIdField(runId?: unknown): { runId: string } | Record<string, never> {
  return typeof runId === 'string' && runId ? { runId } : {}
}

function parseOlderKernelBusyDetail(
  errorCode: unknown,
  errorDetail: unknown
): OlderKernelBusyErrorDetail | undefined {
  if (errorCode !== OLDER_KERNEL_BUSY_ERROR_CODE || !isRecord(errorDetail)) return undefined
  if (errorDetail.reason !== 'older_kernel_busy') return undefined
  const { holderPid, holderStartedAt, otherLockedSessions, canTakeover, kernelSessionId } =
    errorDetail
  if (
    typeof holderPid !== 'number' ||
    !Number.isInteger(holderPid) ||
    holderPid <= 0 ||
    typeof holderStartedAt !== 'string' ||
    holderStartedAt.length === 0 ||
    typeof otherLockedSessions !== 'number' ||
    !Number.isInteger(otherLockedSessions) ||
    otherLockedSessions < 0 ||
    typeof canTakeover !== 'boolean'
  ) {
    return undefined
  }
  return {
    reason: 'older_kernel_busy',
    holderPid,
    holderStartedAt,
    otherLockedSessions,
    canTakeover,
    ...(typeof kernelSessionId === 'string' && kernelSessionId ? { kernelSessionId } : {})
  }
}

function genericNoticeItem(
  id: string,
  event: {
    type?: string
    level?: unknown
    message?: unknown
    noticeSource?: unknown
    reason?: unknown
    totalCount?: unknown
    consecutiveFailureCount?: unknown
    createdAt?: string
  }
): ChatItem | null {
  if (event.type !== 'notice') return null
  if (event.noticeSource === 'continuation_policy') {
    const failureCount = boundedInteger(event.consecutiveFailureCount, 1, 100) ?? 3
    const totalLimit = boundedInteger(event.totalCount, 1, 100) ?? 12
    const isFailureLimit = event.reason === 'failure_limit'
    return {
      id,
      role: 'warning',
      noticeKind: 'continuation_paused',
      get content() {
        return isFailureLimit
          ? chatEventCopy.continuationFailureLimit(failureCount)
          : chatEventCopy.continuationTotalLimit(totalLimit)
      },
      ...createdAtField(event.createdAt)
    }
  }
  const message = typeof event.message === 'string' ? event.message.trim() : ''
  if (!message) return null
  return {
    id,
    role: event.level === 'error' ? 'error' : 'warning',
    content: message,
    ...createdAtField(event.createdAt)
  }
}

function workModeSelectionItem(event: {
  type?: string
  eventId?: string
  execute?: unknown
  reason?: unknown
  createdAt?: string
}): ChatItem | null {
  if (event.type !== 'work_mode_selected' || typeof event.execute !== 'boolean') return null
  const reason = typeof event.reason === 'string' ? event.reason.trim() : ''
  if (!reason) return null
  return {
    id: event.eventId ?? `work-mode-${event.execute ? 'execute' : 'review'}`,
    role: 'warning',
    noticeKind: 'work_mode_selected',
    get content() {
      return planCopy.agentSelectedPlan(event.execute === true, reason)
    },
    ...createdAtField(event.createdAt)
  }
}

function boundedInteger(value: unknown, minimum: number, maximum: number): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= maximum
    ? value
    : undefined
}

function remoteOmpFailureMessage(errorCode: unknown, errorDetail: unknown): string | null {
  if (errorCode !== 'REMOTE_OMP_DOWNLOAD_FAILED' && errorCode !== 'REMOTE_OMP_HASH_MISMATCH') {
    return null
  }
  if (!isRecord(errorDetail)) return chatEventCopy.remoteOmpDownloadFailed
  if (
    (errorCode === 'REMOTE_OMP_HASH_MISMATCH' && errorDetail.cause !== 'checksum') ||
    (errorCode === 'REMOTE_OMP_DOWNLOAD_FAILED' && errorDetail.cause === 'checksum')
  ) {
    return chatEventCopy.remoteOmpDownloadFailed
  }
  const attempts = boundedInteger(errorDetail.attempts, 1, 100)
  switch (errorDetail.cause) {
    case 'http':
      return chatEventCopy.remoteOmpDownloadHttpFailed(
        boundedInteger(errorDetail.httpStatus, 100, 599),
        attempts
      )
    case 'stall':
      return chatEventCopy.remoteOmpDownloadStalled(
        boundedInteger(errorDetail.stallMs, 1, 3_600_000),
        attempts
      )
    case 'network':
      return chatEventCopy.remoteOmpDownloadNetworkFailed(attempts)
    case 'checksum':
      return chatEventCopy.remoteOmpHashMismatch
    case 'invalid_response':
      return chatEventCopy.remoteOmpDownloadInvalidResponse(attempts)
    default:
      return chatEventCopy.remoteOmpDownloadFailed
  }
}

export function chatItemFromPhiTimelineEvent(event: {
  type?: string
  eventId?: string
  runId?: string
  approvalId?: string
  phiSessionId?: string
  sessionId?: string
  toolCallId?: string
  toolName?: unknown
  summary?: unknown
  shortSummary?: unknown
  reason?: unknown
  action?: unknown
  tokensBefore?: unknown
  tokensAfter?: unknown
  noticeText?: unknown
  noticeLevel?: unknown
  level?: unknown
  message?: unknown
  noticeSource?: unknown
  totalCount?: unknown
  consecutiveFailureCount?: unknown
  skippedMcpServers?: unknown
  skippedMcpOmitted?: unknown
  remoteSkillSyncNotice?: unknown
  errorMessage?: unknown
  errorCode?: unknown
  errorDetail?: unknown
  providerError?: unknown
  createdAt?: string
  fromProviderId?: unknown
  fromModelId?: unknown
  toProviderId?: unknown
  toModelId?: unknown
  toModelName?: unknown
  state?: unknown
  execute?: unknown
}): ChatItem | null {
  const approval = approvalItemFromEvent(event)
  if (approval) return approval
  const workModeSelection = workModeSelectionItem(event)
  if (workModeSelection) return workModeSelection
  const id = event.eventId ?? `${event.type ?? 'phi'}-${event.runId ?? event.approvalId ?? 'event'}`
  const notice = genericNoticeItem(id, event)
  if (notice) return notice
  if (event.type === 'plan_run_updated') return null
  if (event.type === 'plan_run_finished') {
    const run = planRunSnapshotFromUnknown(event.state)
    if (!run || (run.status !== 'completed' && run.status !== 'stopped')) return null
    return {
      id,
      role: 'plan_run',
      runId: run.id,
      run,
      ...createdAtField(event.createdAt)
    }
  }
  if (event.type === 'run_interrupted') {
    return {
      id,
      role: 'warning',
      noticeKind: 'run_interrupted',
      ...(event.reason === 'app_restarted' ? { interruptedReason: 'app_restarted' as const } : {}),
      get content() {
        return event.reason === 'app_restarted'
          ? chatEventCopy.interruptedByRestart
          : chatEventCopy.interrupted
      },
      ...createdAtField(event.createdAt)
    }
  }
  if (event.type === 'run_failed') {
    const error = typeof event.errorMessage === 'string' ? event.errorMessage.trim() : ''
    const isToolPolicyDenied = event.errorCode === TOOL_POLICY_DENIED_ERROR_CODE
    const olderKernelBusy = parseOlderKernelBusyDetail(event.errorCode, event.errorDetail)
    const isDedicatedRuntimeFailure =
      !isToolPolicyDenied &&
      !olderKernelBusy &&
      (event.errorCode === 'REMOTE_OMP_DOWNLOAD_FAILED' ||
        event.errorCode === 'REMOTE_OMP_HASH_MISMATCH' ||
        event.errorCode === 'REMOTE_KERNEL_UPLOAD_FAILED' ||
        Boolean(kernelErrorPresentationFromCode(event.errorCode)) ||
        Boolean(localizeKernelHistoryMissingMessage(error)))
    const providerError = isDedicatedRuntimeFailure
      ? undefined
      : parseProviderErrorDetail(event.providerError)
    return {
      id,
      role: 'error',
      ...(isToolPolicyDenied
        ? { noticeKind: 'tool_policy_denied' as const }
        : isDedicatedRuntimeFailure
          ? { noticeKind: 'runtime_failure' as const }
          : {}),
      ...(olderKernelBusy ? { olderKernelBusy } : {}),
      ...(providerError ? { providerError } : {}),
      get content() {
        return (
          remoteOmpFailureMessage(event.errorCode, event.errorDetail) ??
          localizeKernelHistoryMissingMessage(error) ??
          (event.errorCode === 'REMOTE_KERNEL_UPLOAD_FAILED'
            ? chatEventCopy.remoteKernelUploadFailed
            : undefined) ??
          kernelErrorPresentationFromCode(event.errorCode)?.message ??
          (error || chatEventCopy.runFailed)
        )
      },
      ...runIdField(event.runId),
      ...createdAtField(event.createdAt)
    }
  }
  if (event.type === 'context_compacted') {
    return {
      id,
      role: 'warning',
      get content() {
        return chatEventCopy.contextCompacted
      },
      contextCompaction: {
        action: typeof event.action === 'string' ? event.action : 'unknown',
        ...(typeof event.reason === 'string' ? { reason: event.reason } : {}),
        ...(typeof event.tokensBefore === 'number' &&
        Number.isFinite(event.tokensBefore) &&
        event.tokensBefore >= 0
          ? { tokensBefore: event.tokensBefore }
          : {}),
        ...(typeof event.tokensAfter === 'number' &&
        Number.isFinite(event.tokensAfter) &&
        event.tokensAfter >= 0
          ? { tokensAfter: event.tokensAfter }
          : {}),
        ...(typeof event.summary === 'string' ? { summary: event.summary } : {}),
        ...(typeof event.shortSummary === 'string' ? { shortSummary: event.shortSummary } : {})
      },
      ...runIdField(event.runId),
      ...createdAtField(event.createdAt)
    }
  }
  if (event.type === 'context_shaken') {
    return {
      id,
      role: 'warning',
      get content() {
        return chatCopy.contextCompacted
      },
      contextCompaction: { action: 'shake' },
      ...runIdField(event.runId),
      ...createdAtField(event.createdAt)
    }
  }
  if (event.type === 'remote_run_stopped') {
    return {
      id,
      role: 'warning',
      noticeKind: 'remote_run_stopped',
      get content() {
        return chatEventCopy.remoteRunStopped
      },
      ...createdAtField(event.createdAt)
    }
  }
  if (event.type === 'mcp_servers_skipped') {
    const { servers, omitted } = skippedMcpNoticeFromEvent(event)
    if (servers.length === 0) return null
    return {
      id,
      role: 'warning',
      noticeKind: 'mcp_servers_skipped',
      get content() {
        const sep = chatEventCopy.listSeparator
        const local = servers.filter((server) => server.reason === 'stdio_not_allowed')
        const others = servers.filter((server) => server.reason !== 'stdio_not_allowed')
        return [
          local.length
            ? chatEventCopy.mcpLocalSkipped(local.map((server) => server.name).join(sep))
            : '',
          others.length
            ? chatEventCopy.mcpOthersSkipped(
                others
                  .map((server) =>
                    chatEventCopy.mcpOther(
                      server.name,
                      chatEventCopy.mcpReason[mcpSkipReasonCategory(server.reason)] ??
                        chatEventCopy.mcpReason.not_connected
                    )
                  )
                  .join(sep)
              )
            : '',
          omitted > 0 ? chatEventCopy.mcpMore(omitted) : ''
        ]
          .filter(Boolean)
          .join(' ')
      },
      ...createdAtField(event.createdAt)
    }
  }
  if (event.type === 'remote_skill_sync_failed') {
    const notice = readRemoteSkillSyncNotice(event.remoteSkillSyncNotice)
    if (!notice) return null
    return {
      id,
      role: 'warning',
      noticeKind: 'remote_skill_sync_failed',
      get content() {
        const reasonByName = new Map(
          (notice.failureDetails ?? []).map((detail) => [detail.name, detail.reason])
        )
        const formattedSkills = notice.failedSkillNames.map((name) => {
          const reason = reasonByName.get(name)
          return reason ? `${name} (${reason})` : name
        })
        return [
          formattedSkills.length
            ? chatEventCopy.remoteSkillsNotUploaded(
                formattedSkills.join(chatEventCopy.listSeparator)
              )
            : '',
          notice.omittedSkillCount
            ? chatEventCopy.remoteSkillFailuresOmitted(notice.omittedSkillCount)
            : '',
          notice.projectScanFailed ? chatEventCopy.remoteProjectSkillScanFailed : ''
        ]
          .filter(Boolean)
          .join(' ')
      },
      ...createdAtField(event.createdAt)
    }
  }
  if (event.type === 'context_maintenance_notice') {
    const raw =
      typeof event.noticeText === 'string' ? redactProviderErrorMessage(event.noticeText) : ''
    const isDeadEndNotice =
      /compaction freed too little context|compaction cannot create headroom|pausing automatic maintenance/i.test(
        raw
      )
    // Successful maintenance has its own compacted status; its routine diagnostics stay in storage.
    if (event.noticeLevel !== 'warning' && event.noticeLevel !== 'error' && !isDeadEndNotice) {
      return null
    }
    const images = raw.match(/dropped (\d+) attached images?/i)

    return {
      id,
      role: event.noticeLevel === 'error' ? 'error' : 'warning',
      noticeKind: 'context_maintenance',
      get content() {
        return images
          ? chatEventCopy.imagesRemoved(images[1])
          : chatEventCopy.maintenanceNotice(raw || chatCopy.noFurtherDetails)
      },
      ...runIdField(event.runId),
      ...createdAtField(event.createdAt)
    }
  }
  if (event.type === 'context_compaction_failed') {
    const error = typeof event.errorMessage === 'string' ? event.errorMessage : ''
    return {
      id,
      role: 'error',
      get content() {
        return chatEventCopy.compactionFailure(error)
      },
      contextCompaction: {
        action: typeof event.action === 'string' ? event.action : 'unknown',
        ...(typeof event.reason === 'string' ? { reason: event.reason } : {})
      },
      ...runIdField(event.runId),
      ...createdAtField(event.createdAt)
    }
  }
  if (event.type === 'model_selection_migrated' || event.type === 'model_fallback') {
    const from =
      typeof event.fromProviderId === 'string' && typeof event.fromModelId === 'string'
        ? `${event.fromProviderId}/${event.fromModelId}`
        : null
    const to =
      typeof event.toProviderId === 'string' && typeof event.toModelId === 'string'
        ? `${event.toProviderId}/${event.toModelId}`
        : typeof event.toModelName === 'string'
          ? event.toModelName
          : null
    return {
      id,
      role: 'warning',
      noticeKind: event.type === 'model_fallback' ? 'model_fallback' : 'model_migrated',
      get content() {
        const previous = from ?? chatEventCopy.previousModel
        const available = to ?? chatEventCopy.availableModel
        return event.type === 'model_fallback'
          ? chatEventCopy.modelFallback(previous, available)
          : chatEventCopy.modelMigrated(previous, available)
      },
      ...runIdField(event.runId),
      ...createdAtField(event.createdAt)
    }
  }
  if (event.type === 'wrapper_run_finished') {
    const finished = event as unknown as WrapperRunFinishedEvent
    return {
      id,
      role: 'warning',
      get content() {
        const notice = wrapperRunNotice(finished, getUiLanguage())
        return `${notice.title}\n${notice.body}`
      },
      backgroundJobNotice: {
        state: finished.state,
        wrapperId: finished.wrapperId,
        ...(finished.profile ? { profile: finished.profile } : {}),
        ...(finished.exitCode !== undefined ? { exitCode: finished.exitCode } : {}),
        get summaryLine() {
          return formatWrapperNoticeSummaryLine(finished, getUiLanguage(), 1)
        },
        formatSummaryLine: (attemptCount: number) =>
          formatWrapperNoticeSummaryLine(finished, getUiLanguage(), attemptCount)
      },
      ...createdAtField(event.createdAt)
    }
  }
  if (event.type === 'agent_run_finished') {
    const finished = event as unknown as AgentRunFinishedEvent
    const stateMap = { done: 'completed', error: 'failed', cancelled: 'cancelled' } as const
    return {
      id,
      role: 'warning',
      get content() {
        const notice = agentRunNotice(finished, getUiLanguage())
        return `${notice.title}\n${notice.body}`
      },
      backgroundJobNotice: { state: stateMap[finished.state] },
      ...createdAtField(event.createdAt)
    }
  }
  return null
}

export function resolveOlderKernelRowMeta<TImages = unknown>(
  getSingleItem: (index: number) =>
    | {
        role: string
        id: string
        content?: string
        images?: TImages
      }
    | undefined,
  index: number,
  total: number
): { retryTarget?: { id: string; content: string; images?: TImages }; superseded: boolean } {
  let retryTarget: { id: string; content: string; images?: TImages } | undefined
  for (let i = index - 1; i >= 0; i -= 1) {
    const prev = getSingleItem(i)
    if (prev?.role === 'user') {
      retryTarget = { id: prev.id, content: prev.content ?? '', images: prev.images }
      break
    }
  }
  let superseded = false
  for (let i = index + 1; i < total; i += 1) {
    const next = getSingleItem(i)
    if (next && (next.role === 'user' || next.role === 'assistant')) {
      superseded = true
      break
    }
  }
  return { retryTarget, superseded }
}
