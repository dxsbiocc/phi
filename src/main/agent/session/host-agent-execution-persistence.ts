import { isAgentRunCancelActor } from '../../../shared/agentRunNotice'
import { isRecord } from '../../../shared/guards'
import { hostAgentExecutionId } from '../../../shared/hostAgentExecution'
import type { PersistedToolOutput } from './session-store'
import type { SessionEventPersistenceDeps } from './session-event-persistence'

export interface HostAgentExecutionPersistenceDeps {
  storage: SessionEventPersistenceDeps['storage']
  redactSensitiveText(text: string): string
  redactStructuredValue(value: unknown): unknown
  createdAtFromSummary(
    summary: Record<string, unknown>
  ): { createdAt: string } | Record<string, never>
}

interface HostRunIdentity {
  agentRunId: string
  toolCallId: string
  agentName: string
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function isoFromEpochMs(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value).toISOString()
    : undefined
}

function hostRunIdentity(run: Record<string, unknown>): HostRunIdentity | null {
  if (run.origin !== 'host' || nonEmptyString(run.toolCallId)) return null
  const agentRunId = nonEmptyString(run.runId) ?? nonEmptyString(run.id)
  if (!agentRunId) return null
  const agentName = nonEmptyString(run.displayName) ?? nonEmptyString(run.agent) ?? 'PlanStep'
  return {
    agentRunId,
    toolCallId: hostAgentExecutionId(agentRunId),
    agentName
  }
}

function baseHostEventFields(
  identity: HostRunIdentity,
  promptRunId: string | undefined,
  summary: Record<string, unknown>
): Record<string, unknown> {
  const agentSessionId = nonEmptyString(summary.agentSessionId)
  return {
    ...(promptRunId ? { runId: promptRunId } : {}),
    toolCallId: identity.toolCallId,
    agentName: identity.agentName,
    agentRunId: identity.agentRunId,
    ...(agentSessionId ? { agentSessionId } : {}),
    hiddenFromTranscript: true
  }
}

function persistTextOutput(
  phiSessionId: string,
  promptRunId: string | undefined,
  outputId: string,
  rawText: unknown,
  deps: HostAgentExecutionPersistenceDeps
): { redacted: string; persisted: PersistedToolOutput | null } {
  const text = nonEmptyString(rawText)
  if (!text) return { redacted: '', persisted: null }
  const redacted = deps.redactSensitiveText(text)
  return {
    redacted,
    persisted: deps.storage.persistToolOutput(phiSessionId, {
      runId: promptRunId ?? 'agent-run',
      toolCallId: outputId,
      output: redacted,
      inlineLimit: deps.storage.toolOutputInlineLimit
    })
  }
}

function persistedStepOutputFields(persisted: PersistedToolOutput | null): Record<string, unknown> {
  if (!persisted) return {}
  return {
    output: persisted.outputPreview,
    outputBytes: persisted.outputBytes,
    ...(persisted.outputPath ? { outputPath: persisted.outputPath } : {}),
    ...(persisted.truncated ? { outputTruncated: true } : {}),
    ...(persisted.outputArtifact ? { outputArtifact: persisted.outputArtifact } : {})
  }
}

function persistedReportFields(persisted: PersistedToolOutput | null): Record<string, unknown> {
  if (!persisted) return {}
  return {
    finalReport: persisted.outputPreview,
    finalReportBytes: persisted.outputBytes,
    finalReportTruncated: persisted.truncated,
    ...(persisted.outputPath ? { finalReportPath: persisted.outputPath } : {}),
    ...(persisted.outputArtifact ? { finalReportArtifact: persisted.outputArtifact } : {})
  }
}

function normalizedStepStatus(value: unknown): 'running' | 'done' | 'error' {
  return value === 'done' || value === 'error' || value === 'running' ? value : 'running'
}

function stepErrorText(
  step: Record<string, unknown>,
  status: 'running' | 'done' | 'error',
  redactedOutput: string,
  deps: HostAgentExecutionPersistenceDeps
): string | undefined {
  const rawError = nonEmptyString(step.error)
  if (rawError) return deps.redactSensitiveText(rawError)
  return status === 'error' && redactedOutput ? redactedOutput : undefined
}

function stepTimingFields(step: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(typeof step.createdAt === 'string' ? { createdAt: step.createdAt } : {}),
    ...(typeof step.completedAt === 'string' ? { completedAt: step.completedAt } : {})
  }
}

function persistHostStarted(
  phiSessionId: string,
  promptRunId: string | undefined,
  summary: Record<string, unknown>,
  deps: HostAgentExecutionPersistenceDeps
): Record<string, unknown> | null {
  const identity = hostRunIdentity(summary)
  if (!identity) return null
  const rawTask =
    typeof summary.prompt === 'string' && summary.prompt.trim()
      ? summary.prompt
      : typeof summary.task === 'string'
        ? summary.task
        : ''
  const task = deps.redactSensitiveText(rawTask)
  const createdAt = isoFromEpochMs(summary.startedAt)
  const stored = deps.storage.appendSessionEvent(phiSessionId, {
    type: 'agent_execution_started',
    ...baseHostEventFields(identity, promptRunId, summary),
    background: true,
    task,
    args: deps.redactStructuredValue({ task }),
    ...(createdAt ? { createdAt } : deps.createdAtFromSummary(summary))
  })
  return { source: 'phi', ...stored }
}

function persistHostStep(
  phiSessionId: string,
  promptRunId: string | undefined,
  summary: Record<string, unknown>,
  deps: HostAgentExecutionPersistenceDeps
): Record<string, unknown> | null {
  if (!isRecord(summary.run) || !isRecord(summary.step)) return null
  const identity = hostRunIdentity(summary.run)
  const step = summary.step
  const stepId = identity ? nonEmptyString(step.id) : undefined
  if (!identity || !stepId) return null
  const { redacted, persisted } = persistTextOutput(
    phiSessionId,
    promptRunId,
    `${identity.toolCallId}-${stepId}`,
    step.output,
    deps
  )
  const status = normalizedStepStatus(step.status)
  const error = stepErrorText(step, status, redacted, deps)
  const stored = deps.storage.appendSessionEvent(phiSessionId, {
    type: 'agent_execution_step',
    ...baseHostEventFields(identity, promptRunId, summary),
    ...deps.createdAtFromSummary(summary),
    step: {
      id: stepId,
      toolName: nonEmptyString(step.toolName) ?? 'tool',
      status,
      ...(step.args !== undefined ? { args: deps.redactStructuredValue(step.args) } : {}),
      ...persistedStepOutputFields(persisted),
      ...(error ? { error } : {}),
      ...stepTimingFields(step)
    }
  })
  return { source: 'phi', ...stored }
}

function hostCompletionTiming(summary: Record<string, unknown>): Record<string, unknown> {
  const durationMs =
    typeof summary.startedAt === 'number' &&
    Number.isFinite(summary.startedAt) &&
    typeof summary.completedAt === 'number' &&
    Number.isFinite(summary.completedAt)
      ? Math.max(0, summary.completedAt - summary.startedAt)
      : undefined
  const toolCalls =
    typeof summary.toolCalls === 'number' && Number.isFinite(summary.toolCalls)
      ? Math.max(0, Math.trunc(summary.toolCalls))
      : undefined
  return {
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {})
  }
}

function isTerminalHostState(state: unknown): state is 'done' | 'error' | 'cancelled' | 'unknown' {
  return state === 'done' || state === 'error' || state === 'cancelled' || state === 'unknown'
}

const MAX_CANCEL_REASON_LENGTH = 240

function hostCancelAttribution(
  summary: Record<string, unknown>,
  deps: HostAgentExecutionPersistenceDeps
): Record<string, unknown> {
  if (summary.state !== 'cancelled') return {}
  const cancelActor = isAgentRunCancelActor(summary.cancelActor) ? summary.cancelActor : undefined
  const rawReason = nonEmptyString(summary.cancelReason)
  const cleaned = rawReason ? deps.redactSensitiveText(rawReason).replace(/\s+/g, ' ').trim() : ''
  const cancelReason = cleaned
    ? cleaned.length > MAX_CANCEL_REASON_LENGTH
      ? `${cleaned.slice(0, MAX_CANCEL_REASON_LENGTH - 1)}…`
      : cleaned
    : undefined
  return {
    ...(cancelActor ? { cancelActor } : {}),
    ...(cancelReason ? { cancelReason } : {})
  }
}

function persistHostCompleted(
  phiSessionId: string,
  promptRunId: string | undefined,
  summary: Record<string, unknown>,
  deps: HostAgentExecutionPersistenceDeps
): Record<string, unknown> | null {
  const identity = hostRunIdentity(summary)
  if (!identity || !isTerminalHostState(summary.state)) return null
  const { persisted } = persistTextOutput(
    phiSessionId,
    promptRunId,
    `${identity.toolCallId}-final`,
    summary.report,
    deps
  )
  const isError = summary.state === 'error' || summary.state === 'unknown'
  const rawError = isError ? nonEmptyString(summary.error) : undefined
  const createdAt = isoFromEpochMs(summary.completedAt)
  const stored = deps.storage.appendSessionEvent(phiSessionId, {
    type: 'agent_execution_completed',
    ...baseHostEventFields(identity, promptRunId, summary),
    isError,
    ...(summary.state === 'cancelled' ? { cancelled: true } : {}),
    ...hostCancelAttribution(summary, deps),
    ...persistedReportFields(persisted),
    ...hostCompletionTiming(summary),
    ...(rawError ? { error: deps.redactSensitiveText(rawError) } : {}),
    ...(createdAt ? { createdAt } : deps.createdAtFromSummary(summary))
  })
  return { source: 'phi', ...stored }
}

export function persistHostAgentExecutionEvent(
  phiSessionId: string,
  promptRunId: string | undefined,
  summary: Record<string, unknown>,
  deps: HostAgentExecutionPersistenceDeps
): Record<string, unknown> | null {
  if (summary.type === 'agent_run_started') {
    return persistHostStarted(phiSessionId, promptRunId, summary, deps)
  }
  if (summary.type === 'agent_run_step') {
    return persistHostStep(phiSessionId, promptRunId, summary, deps)
  }
  if (summary.type === 'agent_run_finished_host') {
    return persistHostCompleted(phiSessionId, promptRunId, summary, deps)
  }
  return null
}
