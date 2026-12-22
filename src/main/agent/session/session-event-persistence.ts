import { isPhiEventType } from '../engine/events'
import type { PhiAgentEvent } from '../engine/types'
import { redactSensitiveText } from '../redaction'
import {
  closingAssistantTextFromMessage,
  finalDeliverablePathsFromMessage
} from '../deliverables/final-declaration'
import {
  extractFinalReplyDeliverableItems,
  isOpaqueExecutionTool,
  recordRunArtifactPaths,
  resolveExplicitDeliverablePath,
  type FinalDeliverableCandidate
} from '../deliverables/run-artifact-ledger'
import {
  agentNamedEventFromSummary,
  agentStepEventFromSummary
} from './agent-delegation-event-persistence'
import {
  persistAssistantContentInOrder,
  persistCompletedThinkingBlocks,
  persistStreamedTextBeforeError
} from './assistant-message-event-persistence'
import {
  agentNameFromDetails,
  agentDisplayNameFromCall,
  agentResultDetails,
  agentRunRefFrom,
  agentTaskFromArgs,
  browserSafeAssistantMessage,
  browserSafeToolResultMessage,
  browserToolResultForEvent,
  detailsKind,
  extractToolText,
  isAgentDelegationEnd,
  isAgentDelegationStart,
  isAgentDelegationUpdate,
  isAgentToolName,
  isNotebookToolName,
  isTodoToolName,
  notebookToolDetailsFromResult,
  summaryTimestampMs,
  todoToolDetailsFromResult,
  toolArgsForPersistence
} from './session-event-payload-projection'
import {
  classifyProviderError,
  mergeProviderErrorDetails,
  parseProviderErrorDetail,
  type ProviderErrorDetail
} from '../../../shared/providerErrors'
import {
  toolResultDetailsForSession,
  type PersistedToolOutput,
  type SessionEventInput,
  type StoredSessionEvent
} from './session-store'

export interface SessionEventPersistenceRun {
  phiSessionId: string
  runId: string
  cancelled?: boolean
  recordedFailureMessage?: string
  recordedFailureProviderError?: ProviderErrorDetail
  policyDeniedFailureMessage?: string
  /** Tracks whether a post-denial turn has started so only a subsequent successful tool recovers the run. */
  policyDeniedRecoveryStage?: 'denied_in_current_turn' | 'awaiting_recovery_tool'
  persistedPolicyDenialIds?: Set<string>
  stoppingPermanentProviderError?: boolean
  closingDeliverableSnapshot?: {
    readonly explicitRawPaths: readonly string[]
    readonly replyText: string
  }
  finalDeliverablePaths?: string[]
  finalDeliverableCandidates?: FinalDeliverableCandidate[]
  producedArtifactPaths?: Set<string>
  opaqueExecution?: {
    startedAtMs?: number
    completed?: boolean
  }
  workspaceRoots?: readonly string[]
  toolCallArgsForLedger?: Map<string, { toolName: string; args: unknown }>
  thinkingBlocks: Map<number, string>
  thinkingBlockStartedAtMs: Map<number, number>
  compactionReasons: Map<string, string>
  agentToolCallIds: Set<string>
  sdkToolCallIds: Set<string>
  browserSdkToolCallIds: Set<string>
  persistedToolCallIds: Set<string>
  pendingProviderToolCalls: Map<string, { toolName: string; args: unknown; createdAt?: string }>
  session?: { runtimeSessionId?: string }
}

interface ToolOutputInput {
  runId: string
  toolCallId: string
  output: string
  inlineLimit?: number
}

export interface SessionEventPersistenceDeps {
  storage: {
    appendSessionEvent(sessionId: string, event: SessionEventInput): StoredSessionEvent
    persistToolOutput(sessionId: string, input: ToolOutputInput): PersistedToolOutput
    toolOutputInlineLimit: number
  }
  shared: {
    createdAtFromSummary(
      summary: Record<string, unknown>
    ): { createdAt: string } | Record<string, never>
    extractAssistantText(message: unknown): string
    persistSdkCompactionNotice(
      sessionId: string,
      runId: string | undefined,
      summary: Record<string, unknown>
    ): Record<string, unknown> | null
    persistSdkShakeEvent(
      sessionId: string,
      runId: string | undefined,
      summary: Record<string, unknown>,
      reason?: string
    ): Record<string, unknown> | null
    redactStructuredValue(value: unknown): unknown
  }
}

type HandlerResult = Record<string, unknown> | undefined
type EventHandler = (
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
) => HandlerResult

function withRunId(
  run: SessionEventPersistenceRun,
  event: Record<string, unknown>
): Record<string, unknown> {
  return typeof event.runId === 'string' ? event : { ...event, runId: run.runId }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function policyVersionValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined
}

const MAX_RECORDED_APPROVAL_DENIED_KEYS = 2048
const recordedApprovalDeniedKeys = new Set<string>()

function approvalDeniedRecordKey(sessionId: string, runId: string, approvalId: string): string {
  return `${sessionId}\0${runId}\0${approvalId}`
}

/**
 * Claims exactly-once persistence for an `approval_denied` timeline entry across both
 * `SessionRunnerRegistry.markApprovalDenied` and `persistToolPolicyDeniedEvent`.
 */
export function claimApprovalDeniedPersistence(
  sessionId: string,
  runId: string,
  approvalId: string
): boolean {
  if (!sessionId || !runId || !approvalId) return true
  const key = approvalDeniedRecordKey(sessionId, runId, approvalId)
  if (recordedApprovalDeniedKeys.has(key)) return false
  recordedApprovalDeniedKeys.add(key)
  if (recordedApprovalDeniedKeys.size > MAX_RECORDED_APPROVAL_DENIED_KEYS) {
    const oldest = recordedApprovalDeniedKeys.values().next().value
    if (oldest !== undefined) recordedApprovalDeniedKeys.delete(oldest)
  }
  return true
}

function claimPolicyDenialDedupeKey(
  run: SessionEventPersistenceRun,
  dedupeKey: string | undefined
): boolean {
  if (!dedupeKey) return true
  run.persistedPolicyDenialIds ??= new Set()
  if (run.persistedPolicyDenialIds.has(dedupeKey)) return false
  run.persistedPolicyDenialIds.add(dedupeKey)
  return true
}

function buildPolicyDeniedEventInput(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  redactedReason: string,
  deps: SessionEventPersistenceDeps
): SessionEventInput {
  const approvalId = nonEmptyString(summary.approvalId)
  const toolCallId = nonEmptyString(summary.toolCallId)
  const toolName = nonEmptyString(summary.toolName)
  const policyVersion = policyVersionValue(summary.policyVersion)
  const effectiveApprovalId = approvalId ?? (toolCallId ? `policy-deny:${toolCallId}` : undefined)
  return {
    type: 'approval_denied',
    runId: run.runId,
    ...(effectiveApprovalId ? { approvalId: effectiveApprovalId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolName ? { toolName } : {}),
    summary: redactedReason,
    policyDenied: true,
    ...(policyVersion !== undefined ? { policyVersion } : {}),
    ...deps.shared.createdAtFromSummary(summary)
  }
}

function persistToolPolicyDeniedEvent(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
): HandlerResult {
  if (summary.type !== 'tool_policy_denied') return undefined
  const rawReason = nonEmptyString(summary.reason)
  const redactedReason = redactSensitiveText(rawReason?.trim() ? rawReason : '操作被策略拒绝')
  if (nonEmptyString(summary.agentRunId)) {
    return withRunId(run, { ...summary, reason: redactedReason })
  }
  const approvalId = nonEmptyString(summary.approvalId)
  const toolCallId = nonEmptyString(summary.toolCallId)
  const dedupeKey = approvalId ?? toolCallId
  if (!claimPolicyDenialDedupeKey(run, dedupeKey)) {
    return withRunId(run, { ...summary, reason: redactedReason })
  }
  run.policyDeniedFailureMessage = redactedReason
  setRecordedFailure(run, run.policyDeniedFailureMessage)
  run.policyDeniedRecoveryStage = 'denied_in_current_turn'
  clearFinalDeliverables(run)
  const effectiveApprovalId = approvalId ?? (toolCallId ? `policy-deny:${toolCallId}` : undefined)
  if (
    effectiveApprovalId &&
    !claimApprovalDeniedPersistence(run.phiSessionId, run.runId, effectiveApprovalId)
  ) {
    return withRunId(run, { ...summary, reason: redactedReason })
  }
  const stored = deps.storage.appendSessionEvent(
    run.phiSessionId,
    buildPolicyDeniedEventInput(run, summary, redactedReason, deps)
  )
  return { source: 'phi', ...stored }
}

const UNEXPECTED_ASSISTANT_ABORT_MESSAGE = '模型响应意外中断，未完成当前任务；请继续或重试。'

function setRecordedFailure(
  run: SessionEventPersistenceRun,
  message: string,
  providerError?: ProviderErrorDetail
): void {
  run.recordedFailureMessage = message
  if (providerError) {
    run.recordedFailureProviderError = providerError
  } else {
    delete run.recordedFailureProviderError
  }
}

function clearRecordedFailure(run: SessionEventPersistenceRun): void {
  delete run.recordedFailureMessage
  delete run.recordedFailureProviderError
}

function resetRecordedFailureToPolicyDenialOrClear(run: SessionEventPersistenceRun): void {
  if (run.policyDeniedFailureMessage) {
    setRecordedFailure(run, run.policyDeniedFailureMessage)
  } else {
    clearRecordedFailure(run)
  }
}

function isCursorStreamEndError(message: string | undefined): boolean {
  return (
    message === 'Cursor stream ended before turnEnded' ||
    message ===
      'stream closed before a terminal response event: Cursor stream ended before turnEnded'
  )
}

type CompactionEndEvent = Extract<
  PhiAgentEvent,
  { type: 'auto_compaction_end' | 'manual_compaction_end' }
>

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

function persistCompactionEvent(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
): HandlerResult {
  const notice =
    summary.type === 'notice'
      ? deps.shared.persistSdkCompactionNotice(run.phiSessionId, run.runId, summary)
      : null
  if (notice) return notice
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
      resetRecordedFailureToPolicyDenialOrClear(run)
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

function reconcileSettledAssistantFailure(
  run: SessionEventPersistenceRun,
  api: unknown,
  stopReason: unknown
): void {
  if (stopReason === 'aborted') {
    if (!run.cancelled && !run.stoppingPermanentProviderError && !run.recordedFailureMessage) {
      setRecordedFailure(run, UNEXPECTED_ASSISTANT_ABORT_MESSAGE)
    }
    return
  }
  if (run.stoppingPermanentProviderError) return
  if (
    api === 'cursor-agent' &&
    stopReason === 'stop' &&
    isCursorStreamEndError(run.recordedFailureMessage)
  ) {
    resetRecordedFailureToPolicyDenialOrClear(run)
    return
  }
  if (
    (stopReason === 'stop' || stopReason === 'toolUse') &&
    run.recordedFailureMessage === UNEXPECTED_ASSISTANT_ABORT_MESSAGE
  ) {
    resetRecordedFailureToPolicyDenialOrClear(run)
  }
}

function clearThinkingBuffers(run: SessionEventPersistenceRun): void {
  run.thinkingBlocks.clear()
  run.thinkingBlockStartedAtMs.clear()
}

function clearFinalDeliverables(run: SessionEventPersistenceRun): void {
  delete run.closingDeliverableSnapshot
  delete run.finalDeliverablePaths
  delete run.finalDeliverableCandidates
}

function recomputeFinalDeliverables(run: SessionEventPersistenceRun): void {
  delete run.finalDeliverablePaths
  delete run.finalDeliverableCandidates
  const snapshot = run.closingDeliverableSnapshot
  if (
    !snapshot ||
    run.cancelled ||
    run.recordedFailureMessage ||
    run.policyDeniedFailureMessage ||
    run.stoppingPermanentProviderError
  ) {
    return
  }
  const producedSet = run.producedArtifactPaths ?? new Set()
  const explicitPaths = [
    ...new Set(
      snapshot.explicitRawPaths.map(
        (rawPath) =>
          resolveExplicitDeliverablePath(rawPath, producedSet, run.workspaceRoots) ?? rawPath
      )
    )
  ]
  const ledgerItems = extractFinalReplyDeliverableItems(
    snapshot.replyText,
    producedSet,
    run.workspaceRoots,
    { includeUnverifiedMentions: Boolean(run.opaqueExecution?.completed) }
  )
  if (explicitPaths.length > 0) {
    const descByPath = new Map(
      ledgerItems
        .filter((item): item is { path: string; description: string } => Boolean(item.description))
        .map((item) => [item.path.toLowerCase(), item.description])
    )
    run.finalDeliverablePaths = explicitPaths
    run.finalDeliverableCandidates = explicitPaths.map((path) => {
      const description = descByPath.get(path.toLowerCase())
      return description ? { path, description } : { path }
    })
  } else if (ledgerItems.length > 0) {
    run.finalDeliverablePaths = ledgerItems.map((item) => item.path)
    run.finalDeliverableCandidates = ledgerItems
  }
}

function rawProviderErrorMatches(
  raw: unknown,
  canonical: ProviderErrorDetail | undefined
): boolean {
  if (canonical === undefined) return raw === undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const record = raw as Record<string, unknown>
  if (Object.keys(record).length !== Object.keys(canonical).length) return false
  return (
    record.kind === canonical.kind &&
    record.provider === canonical.provider &&
    record.model === canonical.model &&
    record.httpStatus === canonical.httpStatus
  )
}

function sanitizeErrorAssistantMessage(
  assistantMessage: Record<string, unknown>,
  rawError: string | undefined,
  redactedError: string,
  providerError: ProviderErrorDetail | undefined
): Record<string, unknown> | undefined {
  const needsRedactedError = rawError !== undefined && redactedError !== rawError
  const needsProviderError =
    ('providerError' in assistantMessage || providerError !== undefined) &&
    !rawProviderErrorMatches(assistantMessage.providerError, providerError)
  const hasClassificationMessage = 'errorClassificationMessage' in assistantMessage
  if (!needsRedactedError && !needsProviderError && !hasClassificationMessage) return undefined
  const sanitized = { ...assistantMessage }
  delete sanitized.errorClassificationMessage
  if (needsRedactedError) sanitized.errorMessage = redactedError
  if (needsProviderError) {
    if (providerError) sanitized.providerError = providerError
    else delete sanitized.providerError
  }
  return sanitized
}

function persistAssistantMessageEnd(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
): Record<string, unknown> {
  const assistantMessage = summary.message as Record<string, unknown>
  clearFinalDeliverables(run)
  try {
    if (assistantMessage.stopReason === 'error') {
      const { errorMessage: rawErrorValue } = assistantMessage
      const rawError = typeof rawErrorValue === 'string' ? rawErrorValue : undefined
      const errorMessage = rawError !== undefined ? redactSensitiveText(rawError) : '请求失败'
      const parsedProviderError = parseProviderErrorDetail(assistantMessage.providerError)
      const classifiedProviderError = classifyProviderError({
        message: rawError,
        classificationMessage: assistantMessage.errorClassificationMessage,
        status: assistantMessage.errorStatus,
        api: assistantMessage.api,
        provider: assistantMessage.provider,
        model: assistantMessage.model
      })
      const providerError = mergeProviderErrorDetails(parsedProviderError, classifiedProviderError)
      persistCompletedThinkingBlocks(run, summary, deps)
      persistStreamedTextBeforeError(run, summary, deps, rawError)
      const cursorStreamFailure =
        assistantMessage.api === 'cursor-agent' && isCursorStreamEndError(errorMessage)
      if (
        !run.stoppingPermanentProviderError &&
        (!cursorStreamFailure ||
          !run.recordedFailureMessage ||
          isCursorStreamEndError(run.recordedFailureMessage))
      ) {
        setRecordedFailure(run, errorMessage, providerError)
      }
      const sanitizedMessage = sanitizeErrorAssistantMessage(
        assistantMessage,
        rawError,
        errorMessage,
        providerError
      )
      return sanitizedMessage
        ? withRunId(run, { ...summary, message: sanitizedMessage })
        : withRunId(run, summary)
    }
    persistAssistantContentInOrder(run, summary, deps)
    reconcileSettledAssistantFailure(run, assistantMessage.api, assistantMessage.stopReason)
    if (
      assistantMessage.stopReason === 'toolUse' &&
      run.policyDeniedRecoveryStage === 'denied_in_current_turn'
    ) {
      run.policyDeniedRecoveryStage = 'awaiting_recovery_tool'
    }
    if (
      !run.cancelled &&
      !run.recordedFailureMessage &&
      !run.policyDeniedFailureMessage &&
      !run.stoppingPermanentProviderError
    ) {
      const explicitRawPaths = finalDeliverablePathsFromMessage(summary.message)
      const replyText = closingAssistantTextFromMessage(
        summary.message,
        deps.shared.extractAssistantText
      )
      if (explicitRawPaths.length > 0 || replyText) {
        run.closingDeliverableSnapshot = { explicitRawPaths, replyText }
        recomputeFinalDeliverables(run)
      }
    }
    return withRunId(run, { ...summary, message: browserSafeAssistantMessage(summary.message) })
  } finally {
    clearThinkingBuffers(run)
  }
}

function persistAssistantMessageUpdate(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent
): Record<string, unknown> {
  if (!isPhiEventType(summary, 'message_update') || summary.message.role !== 'assistant') {
    return withRunId(run, summary)
  }
  const ame = summary.assistantMessageEvent
  if (ame?.type === 'thinking_delta' && typeof ame.delta === 'string') {
    const contentIndex = typeof ame.contentIndex === 'number' ? ame.contentIndex : 0
    if (!run.thinkingBlockStartedAtMs.has(contentIndex)) {
      run.thinkingBlockStartedAtMs.set(contentIndex, summaryTimestampMs(summary))
    }
    const prev = run.thinkingBlocks.get(contentIndex)
    if (prev === undefined || ame.delta.length > 0) {
      run.thinkingBlocks.set(contentIndex, prev === undefined ? ame.delta : `${prev}${ame.delta}`)
    }
  }
  return withRunId(run, summary)
}

function persistAssistantMessageEvent(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
): HandlerResult {
  if (isPhiEventType(summary, 'message_start') && summary.message.role === 'assistant') {
    clearThinkingBuffers(run)
    return withRunId(run, summary)
  }
  if (!isPhiEventType(summary, 'message_end') || summary.message.role !== 'assistant')
    return undefined
  return persistAssistantMessageEnd(run, summary, deps)
}

function markOpaqueExecutionStarted(
  run: SessionEventPersistenceRun,
  toolName: string,
  isAgent = false
): void {
  if (!isAgent && !isOpaqueExecutionTool(toolName)) return
  run.opaqueExecution ??= {}
  run.opaqueExecution.startedAtMs ??= Date.now()
}

function markOpaqueExecutionCompleted(
  run: SessionEventPersistenceRun,
  toolName: string,
  isAgent = false,
  fallbackStartedAtMs?: number
): void {
  if (!isAgent && !isOpaqueExecutionTool(toolName)) return
  run.opaqueExecution ??= {}
  run.opaqueExecution.startedAtMs ??= fallbackStartedAtMs ?? Date.now()
  run.opaqueExecution.completed = true
}

function recordProviderToolResultArtifacts(
  run: SessionEventPersistenceRun,
  pending: { toolName: string; args: unknown; createdAt?: string },
  toolOutputText: string,
  isError: boolean
): void {
  if (isError) return
  const parsedStart = pending.createdAt ? Date.parse(pending.createdAt) : Number.NaN
  markOpaqueExecutionCompleted(
    run,
    pending.toolName,
    false,
    Number.isFinite(parsedStart) ? parsedStart : undefined
  )
  run.producedArtifactPaths ??= new Set()
  recordRunArtifactPaths(
    run.producedArtifactPaths,
    pending.toolName,
    pending.args,
    toolOutputText,
    run.workspaceRoots
  )
  if (run.closingDeliverableSnapshot) recomputeFinalDeliverables(run)
}

function persistToolResultMessage(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
): HandlerResult {
  if (!isPhiEventType(summary, 'message_end') || summary.message.role !== 'toolResult')
    return undefined
  const result = summary.message
  const toolCallId = result.toolCallId
  if (typeof toolCallId !== 'string') return withRunId(run, summary)
  const pending = run.pendingProviderToolCalls.get(toolCallId)
  run.pendingProviderToolCalls.delete(toolCallId)
  const browserSdkToolResult = run.browserSdkToolCallIds.delete(toolCallId)
  if (!pending || run.sdkToolCallIds.has(toolCallId)) {
    return withRunId(
      run,
      browserSdkToolResult
        ? { ...summary, message: browserSafeToolResultMessage(summary.message) }
        : summary
    )
  }
  if (!run.persistedToolCallIds.has(toolCallId)) {
    run.persistedToolCallIds.add(toolCallId)
    deps.storage.appendSessionEvent(run.phiSessionId, {
      type: 'tool_call_started',
      runId: run.runId,
      toolCallId,
      toolName: pending.toolName,
      args: pending.args,
      ...(pending.createdAt
        ? { createdAt: pending.createdAt }
        : deps.shared.createdAtFromSummary(summary))
    })
  }
  const toolOutputText = extractToolText(result.content)
  if (result.isError !== true) {
    markPolicyDenialRecovered(run)
  }
  recordProviderToolResultArtifacts(run, pending, toolOutputText, result.isError === true)
  const persisted = deps.storage.persistToolOutput(run.phiSessionId, {
    runId: run.runId,
    toolCallId,
    output: toolOutputText,
    inlineLimit: deps.storage.toolOutputInlineLimit
  })
  const todoDetails =
    result.isError !== true && isTodoToolName(pending.toolName)
      ? todoToolDetailsFromResult(result)
      : undefined
  const completed = deps.storage.appendSessionEvent(run.phiSessionId, {
    type: 'tool_call_completed',
    runId: run.runId,
    toolCallId,
    toolName: pending.toolName,
    isError: result.isError === true,
    ...deps.shared.createdAtFromSummary(summary),
    output: persisted.outputPreview,
    outputBytes: persisted.outputBytes,
    outputTruncated: persisted.truncated,
    ...(todoDetails ? { details: todoDetails } : {}),
    ...(persisted.outputPath ? { outputPath: persisted.outputPath } : {}),
    ...(persisted.outputArtifact ? { outputArtifact: persisted.outputArtifact } : {})
  })
  return { ...completed, type: 'provider_tool_call_completed', args: pending.args, source: 'phi' }
}

function persistToolExecutionStart(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
): HandlerResult {
  if (summary.type !== 'tool_execution_start' || typeof summary.toolCallId !== 'string')
    return undefined
  run.sdkToolCallIds.add(summary.toolCallId)
  // Once claimed by SDK tool execution, persistToolResultMessage never reads pendingProviderToolCalls.
  run.pendingProviderToolCalls.delete(summary.toolCallId)
  const startedToolName = typeof summary.toolName === 'string' ? summary.toolName : ''
  run.toolCallArgsForLedger ??= new Map()
  run.toolCallArgsForLedger.set(summary.toolCallId, {
    toolName: startedToolName,
    args: summary.args
  })
  const isAgentStart = isAgentDelegationStart(summary)
  markOpaqueExecutionStarted(run, startedToolName, isAgentStart)
  if (summary.toolName === 'browser') run.browserSdkToolCallIds.add(summary.toolCallId)
  if (isAgentStart) {
    run.agentToolCallIds.add(summary.toolCallId)
    const task = agentTaskFromArgs(summary.args) ?? ''
    const event = {
      type: 'agent_execution_started',
      runId: run.runId,
      toolCallId: summary.toolCallId,
      agentName: agentDisplayNameFromCall(summary.toolName) ?? 'Agent',
      task: redactSensitiveText(task),
      args: deps.shared.redactStructuredValue(summary.args),
      ...deps.shared.createdAtFromSummary(summary)
    }
    deps.storage.appendSessionEvent(run.phiSessionId, event)
    return event
  }
  const persistedArgs = toolArgsForPersistence(summary.toolName, summary.args)
  if (!run.persistedToolCallIds.has(summary.toolCallId)) {
    run.persistedToolCallIds.add(summary.toolCallId)
    deps.storage.appendSessionEvent(run.phiSessionId, {
      type: 'tool_call_started',
      runId: run.runId,
      toolCallId: summary.toolCallId,
      toolName: summary.toolName,
      args: persistedArgs,
      ...deps.shared.createdAtFromSummary(summary)
    })
  }
  return withRunId(
    run,
    summary.toolName === 'browser' ? { ...summary, args: persistedArgs } : summary
  )
}

function persistAgentDelegationUpdate(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
): HandlerResult {
  if (!isAgentDelegationUpdate(run, summary)) return undefined
  const event =
    agentNamedEventFromSummary(run, summary, deps) ?? agentStepEventFromSummary(run, summary, deps)
  if (event) {
    deps.storage.appendSessionEvent(run.phiSessionId, event)
    return event
  }
  return withRunId(run, summary)
}

function forwardNonToolExecutionEnd(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent
): HandlerResult {
  if (summary.type !== 'tool_execution_end' || typeof summary.toolCallId !== 'string') {
    return withRunId(run, summary)
  }
  run.sdkToolCallIds.add(summary.toolCallId)
  run.pendingProviderToolCalls.delete(summary.toolCallId)
  return undefined
}

function persistBackgroundDelegationEnd(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
): Record<string, unknown> {
  // The agent carries on after this tool call returns. Its card stays running; its steps
  // and its end reach the card later, from the agent worker (see agent/agents/run-host.ts).
  run.agentToolCallIds.delete(summary.toolCallId as string)
  if (!summary.isError) {
    markPolicyDenialRecovered(run)
  }
  const event = {
    type: 'agent_execution_background',
    runId: run.runId,
    toolCallId: summary.toolCallId,
    agentName:
      agentNameFromDetails(summary.result) ??
      (isAgentToolName(summary.toolName) ? summary.toolName : 'Agent'),
    ...agentRunRefFrom(run, summary.result),
    ...deps.shared.createdAtFromSummary(summary)
  }
  deps.storage.appendSessionEvent(run.phiSessionId, event)
  return event
}

function truncatedToolResult(persisted: PersistedToolOutput): Record<string, unknown> {
  return {
    output: persisted.outputPreview,
    outputPath: persisted.outputPath,
    outputBytes: persisted.outputBytes,
    truncated: true,
    outputArtifact: persisted.outputArtifact
  }
}

function persistCompletedDelegationEnd(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
): Record<string, unknown> {
  const toolCallId = summary.toolCallId as string
  const output = extractToolText(summary.result)
  const persisted = deps.storage.persistToolOutput(run.phiSessionId, {
    runId: run.runId,
    toolCallId,
    output,
    inlineLimit: deps.storage.toolOutputInlineLimit
  })
  const details = agentResultDetails(summary.result)
  const event = {
    type: 'agent_execution_completed',
    runId: run.runId,
    toolCallId,
    agentName:
      (typeof details?.agent === 'string' && details.agent) ||
      (isAgentToolName(summary.toolName) ? summary.toolName : 'Agent'),
    isError: summary.isError,
    ...deps.shared.createdAtFromSummary(summary),
    finalReport: persisted.outputPreview,
    finalReportBytes: persisted.outputBytes,
    finalReportTruncated: persisted.truncated,
    ...(persisted.outputPath ? { finalReportPath: persisted.outputPath } : {}),
    ...(persisted.outputArtifact ? { finalReportArtifact: persisted.outputArtifact } : {}),
    ...(typeof details?.toolCalls === 'number' ? { toolCalls: details.toolCalls } : {}),
    ...(summary.isError && output ? { error: redactSensitiveText(output) } : {})
  }
  run.agentToolCallIds.delete(toolCallId)
  run.toolCallArgsForLedger?.delete(toolCallId)
  if (!summary.isError) {
    markPolicyDenialRecovered(run)
    const agentToolName = typeof summary.toolName === 'string' ? summary.toolName : ''
    markOpaqueExecutionCompleted(run, agentToolName, true)
    run.producedArtifactPaths ??= new Set()
    recordRunArtifactPaths(
      run.producedArtifactPaths,
      agentToolName,
      undefined,
      output,
      run.workspaceRoots
    )
  }
  deps.storage.appendSessionEvent(run.phiSessionId, event)
  if (!persisted.truncated) return event
  return { ...event, result: truncatedToolResult(persisted) }
}

function persistAgentDelegationEnd(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
): HandlerResult {
  if (!isAgentDelegationEnd(run, summary)) return undefined
  if (detailsKind(summary.result) === 'agent_started') {
    return persistBackgroundDelegationEnd(run, summary, deps)
  }
  return persistCompletedDelegationEnd(run, summary, deps)
}

function persistToolExecutionEnd(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
): HandlerResult {
  if (summary.type !== 'tool_execution_end' || typeof summary.toolCallId !== 'string')
    return undefined
  const output = extractToolText(summary.result)
  const savedCall = run.toolCallArgsForLedger?.get(summary.toolCallId)
  run.toolCallArgsForLedger?.delete(summary.toolCallId)
  if (!summary.isError) {
    markPolicyDenialRecovered(run)
    run.producedArtifactPaths ??= new Set()
    const resolvedToolName =
      savedCall?.toolName || (typeof summary.toolName === 'string' ? summary.toolName : '')
    markOpaqueExecutionCompleted(run, resolvedToolName)
    recordRunArtifactPaths(
      run.producedArtifactPaths,
      resolvedToolName,
      savedCall?.args,
      output,
      run.workspaceRoots
    )
  }
  const notebookDetails = isNotebookToolName(summary.toolName)
    ? notebookToolDetailsFromResult(summary.result)
    : undefined
  const todoDetails =
    !summary.isError && isTodoToolName(summary.toolName)
      ? todoToolDetailsFromResult(summary.result)
      : undefined
  const sessionDetails =
    toolResultDetailsForSession(summary.toolName, summary.result) ?? notebookDetails ?? todoDetails
  const persisted = deps.storage.persistToolOutput(run.phiSessionId, {
    runId: run.runId,
    toolCallId: summary.toolCallId,
    output,
    inlineLimit: deps.storage.toolOutputInlineLimit
  })
  deps.storage.appendSessionEvent(run.phiSessionId, {
    type: 'tool_call_completed',
    runId: run.runId,
    toolCallId: summary.toolCallId,
    toolName: summary.toolName,
    isError: summary.isError,
    ...deps.shared.createdAtFromSummary(summary),
    output: persisted.outputPreview,
    outputBytes: persisted.outputBytes,
    outputTruncated: persisted.truncated,
    ...(sessionDetails ? { details: sessionDetails } : {}),
    ...(persisted.outputPath ? { outputPath: persisted.outputPath } : {}),
    ...(persisted.outputArtifact ? { outputArtifact: persisted.outputArtifact } : {})
  })
  if (!persisted.truncated) {
    return withRunId(
      run,
      summary.toolName === 'browser'
        ? { ...summary, result: browserToolResultForEvent(summary.result) }
        : summary
    )
  }
  return withRunId(run, {
    ...summary,
    result: {
      ...truncatedToolResult(persisted),
      ...(sessionDetails ? { details: sessionDetails } : {})
    }
  })
}

const orderedHandlers: EventHandler[] = [
  persistToolPolicyDeniedEvent,
  persistCompactionEvent,
  persistAssistantMessageEvent,
  persistToolResultMessage,
  persistToolExecutionStart,
  persistAgentDelegationUpdate,
  forwardNonToolExecutionEnd,
  persistAgentDelegationEnd,
  persistToolExecutionEnd
]

function markPolicyDenialRecovered(run: SessionEventPersistenceRun): void {
  if (run.policyDeniedRecoveryStage !== 'awaiting_recovery_tool') return
  if (run.recordedFailureMessage === run.policyDeniedFailureMessage) {
    clearRecordedFailure(run)
  }
  delete run.policyDeniedFailureMessage
  delete run.policyDeniedRecoveryStage
}

function startsNewAssistantTurn(summary: PhiAgentEvent): boolean {
  if (summary.type === 'turn_start') return true
  if (summary.type !== 'message_start') return false
  const message = summary.message
  const role =
    message && typeof message === 'object' ? (message as { role?: unknown }).role : undefined
  return role === 'assistant'
}

function startsNewTurnOrAssistantStep(summary: PhiAgentEvent): boolean {
  if (summary.type === 'turn_start' || summary.type === 'tool_execution_start') return true
  if (summary.type !== 'message_start') return false
  const message = summary.message
  const role =
    message && typeof message === 'object' ? (message as { role?: unknown }).role : undefined
  return role === 'assistant' || role === 'user' || role === undefined
}

export function persistSessionEvent(
  run: SessionEventPersistenceRun,
  summary: PhiAgentEvent,
  deps: SessionEventPersistenceDeps
): Record<string, unknown> {
  if (
    run.policyDeniedRecoveryStage === 'denied_in_current_turn' &&
    startsNewAssistantTurn(summary)
  ) {
    run.policyDeniedRecoveryStage = 'awaiting_recovery_tool'
  }
  // No stale declaration may survive an additional turn, tool execution, or new assistant reply,
  // while preserving post-assistant buffered toolResult/context drains (e.g. cursor-agent).
  if (startsNewTurnOrAssistantStep(summary)) {
    clearFinalDeliverables(run)
  }
  if (summary.type === 'message_update') return persistAssistantMessageUpdate(run, summary)
  if (
    (summary.type === 'turn_end' ||
      summary.type === 'agent_end' ||
      summary.type === 'agent_pause') &&
    run.closingDeliverableSnapshot
  ) {
    recomputeFinalDeliverables(run)
  }
  for (const handler of orderedHandlers) {
    const forwarded = handler(run, summary, deps)
    if (forwarded !== undefined) return forwarded
  }
  return withRunId(run, summary)
}
