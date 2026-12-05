import type { AgentEventSummary, AgentExecutionStep, ChatItem } from '../../../types'
import { extractToolText, toolArgsPreview } from '../../../lib/chatItems'
import { ensureAgentExecution } from '../../../lib/agentExecutionRestore'
import { stripAgentReportMetadata } from '../../../../../shared/agentReportText'
import { isRecord } from '../../../../../shared/guards'
import { completedAtField, createdAtField, durationBetween } from './agentEventTiming'

function detailsFromToolResult(value: unknown): unknown {
  if (!isRecord(value)) return undefined
  return value.details
}

function agentResultDetails(value: unknown): Record<string, unknown> | null {
  const details = detailsFromToolResult(value)
  return isRecord(details) && details.kind === 'agent_result' ? details : null
}

function agentStepDetails(value: unknown): Record<string, unknown> | null {
  const details = detailsFromToolResult(value)
  if (!isRecord(details) || details.kind !== 'agent_step' || !isRecord(details.step)) return null
  return details.step
}

function outputArtifactFrom(value: unknown):
  | {
      kind: 'tool_output'
      path: string
      bytes: number
    }
  | undefined {
  if (!isRecord(value)) return undefined
  if (
    value.kind !== 'tool_output' ||
    typeof value.path !== 'string' ||
    typeof value.bytes !== 'number'
  ) {
    return undefined
  }
  return { kind: 'tool_output', path: value.path, bytes: value.bytes }
}

function argsJsonFrom(value: unknown): string {
  if (value === undefined) return ''
  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return ''
  }
}

type AgentExecutionStepUpdate = Partial<AgentExecutionStep> &
  Pick<AgentExecutionStep, 'id' | 'toolName' | 'status'>

function agentStepUpdateFromEvent(event: AgentEventSummary): AgentExecutionStepUpdate | null {
  const record =
    event.type === 'agent_execution_step'
      ? isRecord(event.step)
        ? event.step
        : null
      : agentStepDetails(event.partialResult)
  if (!record) return null

  const id =
    typeof record.id === 'string' && record.id
      ? record.id
      : event.toolCallId
        ? `${event.toolCallId}:step`
        : ''
  if (!id) return null
  const toolName = typeof record.toolName === 'string' && record.toolName ? record.toolName : 'tool'
  const status =
    record.status === 'done' || record.status === 'error' || record.status === 'running'
      ? record.status
      : 'running'
  const args = record.args
  const argsJson = argsJsonFrom(args)
  const output = typeof record.output === 'string' ? record.output : ''
  const artifact = outputArtifactFrom(record.outputArtifact)
  const createdAt =
    typeof record.createdAt === 'string'
      ? record.createdAt
      : status === 'running'
        ? event.createdAt
        : undefined
  const completedAt =
    typeof record.completedAt === 'string'
      ? record.completedAt
      : status !== 'running'
        ? event.createdAt
        : undefined
  const durationMs =
    typeof record.durationMs === 'number'
      ? record.durationMs
      : createdAt && completedAt
        ? durationBetween(createdAt, { ...event, createdAt: completedAt })
        : undefined

  return {
    id,
    toolName,
    status,
    ...(args !== undefined ? { argsPreview: toolArgsPreview(args), argsJson } : {}),
    ...(output ? { output } : {}),
    ...(typeof record.outputPath === 'string' ? { outputPath: record.outputPath } : {}),
    ...(typeof record.outputBytes === 'number' ? { outputBytes: record.outputBytes } : {}),
    ...(record.outputTruncated === true ? { outputTruncated: true } : {}),
    ...(artifact ? { outputArtifact: artifact } : {}),
    ...(typeof record.error === 'string' && record.error ? { error: record.error } : {}),
    ...createdAtField(createdAt),
    ...completedAtField(completedAt),
    ...(durationMs !== undefined ? { durationMs } : {})
  }
}

function mergeAgentStep(
  current: AgentExecutionStep | undefined,
  incoming: AgentExecutionStepUpdate
): AgentExecutionStep {
  const createdAt = incoming.createdAt ?? current?.createdAt
  const completedAt = incoming.completedAt ?? current?.completedAt
  const mergedDurationMs =
    incoming.durationMs ??
    (createdAt && completedAt
      ? durationBetween(createdAt, { type: 'agent_step', createdAt: completedAt })
      : undefined) ??
    current?.durationMs
  return {
    id: incoming.id,
    toolName: incoming.toolName || current?.toolName || 'tool',
    argsPreview: incoming.argsPreview ?? current?.argsPreview ?? '',
    argsJson: incoming.argsJson ?? current?.argsJson ?? '',
    output: incoming.output ?? current?.output ?? '',
    status: incoming.status,
    ...createdAtField(createdAt),
    ...completedAtField(completedAt),
    ...(mergedDurationMs !== undefined ? { durationMs: mergedDurationMs } : {}),
    ...((incoming.outputPath ?? current?.outputPath)
      ? { outputPath: incoming.outputPath ?? current?.outputPath }
      : {}),
    ...((incoming.outputBytes ?? current?.outputBytes)
      ? { outputBytes: incoming.outputBytes ?? current?.outputBytes }
      : {}),
    ...((incoming.outputTruncated ?? current?.outputTruncated)
      ? { outputTruncated: incoming.outputTruncated ?? current?.outputTruncated }
      : {}),
    ...((incoming.outputArtifact ?? current?.outputArtifact)
      ? { outputArtifact: incoming.outputArtifact ?? current?.outputArtifact }
      : {}),
    ...((incoming.error ?? current?.error) ? { error: incoming.error ?? current?.error } : {})
  }
}

function agentRunRefFields(event: AgentEventSummary): {
  agentRunId?: string
  agentSessionId?: string
} {
  return {
    ...(typeof event.agentRunId === 'string' && event.agentRunId
      ? { agentRunId: event.agentRunId }
      : {}),
    ...(typeof event.agentSessionId === 'string' && event.agentSessionId
      ? { agentSessionId: event.agentSessionId }
      : {})
  }
}

function applyAgentExecutionBackground(edit: () => ChatItem[], event: AgentEventSummary): boolean {
  if (event.type !== 'agent_execution_background') return false
  const next = edit()
  const index = ensureAgentExecution(next, event)
  const current = next[index]
  if (current.role !== 'agent_execution') return true
  next[index] = { ...current, ...agentRunRefFields(event), background: true }
  return true
}

/** Phi names a General run after its call starts: live as a tool update, restored as its own event. */
function applyAgentExecutionNamed(edit: () => ChatItem[], event: AgentEventSummary): boolean {
  const live =
    event.type === 'tool_execution_update' ? detailsFromToolResult(event.partialResult) : null
  const details = isRecord(live) && live.kind === 'agent_named' ? live : null
  if (event.type !== 'agent_execution_named' && !details) return false
  const agentName = event.agentName ?? (typeof details?.agent === 'string' ? details.agent : '')
  if (!agentName) return true
  const next = edit()
  const index = ensureAgentExecution(next, event)
  const current = next[index]
  if (current?.role !== 'agent_execution') return true
  next[index] = { ...current, ...agentRunRefFields({ ...details, ...event }), agentName }
  return true
}

function applyAgentExecutionSteered(edit: () => ChatItem[], event: AgentEventSummary): boolean {
  if (event.type !== 'agent_execution_steered') return false
  const text = typeof event.text === 'string' ? event.text.trim() : ''
  if (!text) return true
  const next = edit()
  const index = ensureAgentExecution(next, event)
  const current = next[index]
  if (current.role !== 'agent_execution') return true
  next[index] = {
    ...current,
    steers: [...(current.steers ?? []), { text, ...createdAtField(event.createdAt) }]
  }
  return true
}

function applyAgentExecutionStep(edit: () => ChatItem[], event: AgentEventSummary): boolean {
  if (
    event.type !== 'agent_execution_step' &&
    !(event.type === 'tool_execution_update' && agentStepDetails(event.partialResult))
  ) {
    return false
  }
  const incoming = agentStepUpdateFromEvent(event)
  if (!incoming) return false
  const next = edit()
  const index = ensureAgentExecution(next, event)
  const current = next[index]
  if (current.role !== 'agent_execution') return true
  const stepIndex = current.steps.findIndex((step) => step.id === incoming.id)
  const steps =
    stepIndex >= 0
      ? current.steps.map((step, currentIndex) =>
          currentIndex === stepIndex ? mergeAgentStep(step, incoming) : step
        )
      : [...current.steps, mergeAgentStep(undefined, incoming)]
  next[index] = {
    ...current,
    ...agentRunRefFields(event),
    steps
  }
  return true
}

function applyAgentExecutionCompleted(edit: () => ChatItem[], event: AgentEventSummary): boolean {
  const details = agentResultDetails(event.result)
  if (
    event.type !== 'agent_execution_completed' &&
    !(event.type === 'tool_execution_end' && details)
  ) {
    return false
  }
  const next = edit()
  const index = ensureAgentExecution(next, event)
  const current = next[index]
  if (current.role !== 'agent_execution') return true
  const finalReport = stripAgentReportMetadata(
    typeof event.finalReport === 'string' ? event.finalReport : extractToolText(event.result)
  )
  const completedAt = event.createdAt
  const durationMs =
    typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
      ? Math.max(0, event.durationMs)
      : durationBetween(current.createdAt, event)
  const artifact = outputArtifactFrom(event.finalReportArtifact)
  next[index] = {
    ...current,
    ...agentRunRefFields(event),
    ...(event.hiddenFromTranscript === true ? { hiddenFromTranscript: true } : {}),
    agentName:
      event.agentName ?? (typeof details?.agent === 'string' ? details.agent : current.agentName),
    status: event.isError ? 'error' : 'done',
    // A stopped run is not a failure: do not surface the reason as an error.
    ...(event.cancelled === true ? { cancelled: true, error: undefined } : {}),
    ...(finalReport ? { finalReport } : {}),
    ...(typeof event.finalReportPath === 'string'
      ? { finalReportPath: event.finalReportPath }
      : {}),
    ...(typeof event.finalReportBytes === 'number'
      ? { finalReportBytes: event.finalReportBytes }
      : {}),
    ...(event.finalReportTruncated === true ? { finalReportTruncated: true } : {}),
    ...(artifact ? { finalReportArtifact: artifact } : {}),
    ...(typeof event.toolCalls === 'number'
      ? { toolCalls: event.toolCalls }
      : typeof details?.toolCalls === 'number'
        ? { toolCalls: details.toolCalls }
        : {}),
    ...(event.cancelled !== true && event.isError && (event.error || finalReport)
      ? { error: event.error || finalReport }
      : {}),
    ...completedAtField(completedAt),
    ...(durationMs !== undefined ? { durationMs } : {})
  }
  return true
}

/** Apply delegation changes without cloning an unrelated transcript for non-agent events. */
export function applyAgentExecutionUpdate(
  edit: () => ChatItem[],
  event: AgentEventSummary
): boolean {
  return (
    applyAgentExecutionBackground(edit, event) ||
    applyAgentExecutionNamed(edit, event) ||
    applyAgentExecutionSteered(edit, event) ||
    applyAgentExecutionStep(edit, event) ||
    applyAgentExecutionCompleted(edit, event)
  )
}
