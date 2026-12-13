import type { ChatItem } from '../types'
import type { AgentExecutionItem, AgentExecutionStep } from './agentExecutionTypes'
import { agentDisplayNameFromCall } from '../../../shared/agentDisplayName'
import { stripAgentReportMetadata } from '../../../shared/agentReportText'
import { isHostAgentExecutionId } from '../../../shared/hostAgentExecution'

function runIdField(runId?: unknown): { runId: string } | Record<string, never> {
  return typeof runId === 'string' && runId ? { runId } : {}
}

function createdAtField(createdAt?: string): { createdAt: string } | Record<string, never> {
  return typeof createdAt === 'string' ? { createdAt } : {}
}

function completedAtField(completedAt?: string): { completedAt: string } | Record<string, never> {
  return typeof completedAt === 'string' ? { completedAt } : {}
}

function durationBetween(startedAt?: string, completedAt?: string): number | undefined {
  if (!startedAt || !completedAt) return undefined
  const start = Date.parse(startedAt)
  const end = Date.parse(completedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined
  return Math.max(0, end - start)
}

function argsJsonFrom(value: unknown): string {
  if (value === undefined) return ''
  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return ''
  }
}

function toolArgsPreview(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const record = args as Record<string, unknown>
  const preferred = ['command', 'path', 'file_path', 'pattern', 'code', 'query']
  for (const key of preferred) {
    if (typeof record[key] === 'string' && record[key]) return record[key] as string
  }
  const firstString = Object.values(record).find(
    (item): item is string => typeof item === 'string' && item.length > 0
  )
  return firstString ?? ''
}

function toolOutputArtifactFrom(value: unknown):
  | {
      kind: 'tool_output'
      path: string
      bytes: number
    }
  | undefined {
  if (!value || typeof value !== 'object') return undefined
  const artifact = value as { kind?: unknown; path?: unknown; bytes?: unknown }
  if (
    artifact.kind !== 'tool_output' ||
    typeof artifact.path !== 'string' ||
    typeof artifact.bytes !== 'number'
  ) {
    return undefined
  }
  return { kind: 'tool_output', path: artifact.path, bytes: artifact.bytes }
}

type AgentRowEvent = {
  type?: string
  runId?: string
  toolCallId?: string
  toolName?: string
  agentName?: string
  agentRunId?: unknown
  agentSessionId?: unknown
  background?: boolean
  hiddenFromTranscript?: boolean
  task?: string
  args?: unknown
  createdAt?: string
}

export function agentTaskFromArgs(args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || !('task' in args)) return undefined
  return typeof args.task === 'string' && args.task.trim() ? args.task.trim() : undefined
}

/** The streaming tool preview and the executed delegation share one timeline position. */
export function ensureAgentExecution(items: ChatItem[], event: AgentRowEvent): number {
  const id = event.toolCallId ?? `agent-${event.runId ?? items.length}`
  const index = items.findLastIndex(
    (item) =>
      (item.role === 'agent_execution' || item.role === 'tool') &&
      item.id === id &&
      (!item.runId || !event.runId || item.runId === event.runId)
  )
  const previous = items[index]
  const task = event.task ?? agentTaskFromArgs(event.args) ?? ''
  const args = event.args ?? (task ? { task } : undefined)
  const isStart = event.type === 'agent_execution_started' || event.type === 'tool_execution_start'
  const hiddenFromTranscript = event.hiddenFromTranscript === true || isHostAgentExecutionId(id)
  const background = event.background === true || isHostAgentExecutionId(id)
  if (previous?.role === 'agent_execution') {
    if (isStart && (!previous.task || event.agentRunId || event.agentSessionId)) {
      items[index] = {
        ...previous,
        ...agentRunRefFields(event),
        ...(background ? { background: true } : {}),
        ...(hiddenFromTranscript ? { hiddenFromTranscript: true } : {}),
        ...(event.agentName ? { agentName: event.agentName } : {}),
        ...(task && !previous.task
          ? {
              task,
              argsPreview: task || toolArgsPreview(args) || previous.argsPreview,
              argsJson: argsJsonFrom(args) || previous.argsJson
            }
          : {}),
        ...(event.createdAt && !previous.createdAt ? { createdAt: event.createdAt } : {})
      }
    }
    return index
  }
  const preview = previous?.role === 'tool' ? previous : undefined
  const createdAt = (isStart ? event.createdAt : undefined) ?? preview?.createdAt ?? event.createdAt
  const card: AgentExecutionItem = {
    id,
    role: 'agent_execution',
    ...runIdField(event.runId ?? preview?.runId),
    ...agentRunRefFields(event),
    ...(background ? { background: true } : {}),
    ...(hiddenFromTranscript ? { hiddenFromTranscript: true } : {}),
    agentName:
      event.agentName ?? agentDisplayNameFromCall(event.toolName ?? preview?.toolName) ?? 'Agent',
    task,
    argsPreview: task || toolArgsPreview(args) || preview?.argsPreview || '',
    argsJson: argsJsonFrom(args) || preview?.argsJson || '',
    status: 'running',
    steps: [],
    ...createdAtField(createdAt)
  }
  if (index < 0) return items.push(card) - 1
  items[index] = card
  return index
}

function agentStepFromTimelineEvent(message: {
  toolCallId?: string
  step?: unknown
  createdAt?: string
}): (Partial<AgentExecutionStep> & Pick<AgentExecutionStep, 'id' | 'toolName' | 'status'>) | null {
  if (!message.step || typeof message.step !== 'object' || Array.isArray(message.step)) {
    return null
  }
  const step = message.step as Record<string, unknown>
  const id =
    typeof step.id === 'string' && step.id
      ? step.id
      : message.toolCallId
        ? `${message.toolCallId}:step`
        : ''
  if (!id) return null
  const toolName = typeof step.toolName === 'string' && step.toolName ? step.toolName : 'tool'
  const status =
    step.status === 'done' || step.status === 'error' || step.status === 'running'
      ? step.status
      : 'running'
  const args = step.args
  const argsJson = argsJsonFrom(args)
  const outputArtifact = toolOutputArtifactFrom(step.outputArtifact)
  const createdAt =
    typeof step.createdAt === 'string'
      ? step.createdAt
      : status === 'running'
        ? message.createdAt
        : undefined
  const completedAt = typeof step.completedAt === 'string' ? step.completedAt : undefined
  const durationMs =
    typeof step.durationMs === 'number' ? step.durationMs : durationBetween(createdAt, completedAt)

  return {
    id,
    toolName,
    status,
    ...(args !== undefined ? { argsPreview: toolArgsPreview(args), argsJson } : {}),
    ...(typeof step.output === 'string' ? { output: step.output } : {}),
    ...(typeof step.outputPath === 'string' ? { outputPath: step.outputPath } : {}),
    ...(typeof step.outputBytes === 'number' ? { outputBytes: step.outputBytes } : {}),
    ...(step.outputTruncated === true ? { outputTruncated: true } : {}),
    ...(outputArtifact ? { outputArtifact } : {}),
    ...(typeof step.error === 'string' && step.error ? { error: step.error } : {}),
    ...createdAtField(createdAt),
    ...completedAtField(completedAt),
    ...(durationMs !== undefined ? { durationMs } : {})
  }
}

export function mergeAgentStep(
  current: AgentExecutionStep | undefined,
  incoming: Partial<AgentExecutionStep> & Pick<AgentExecutionStep, 'id' | 'toolName' | 'status'>
): AgentExecutionStep {
  if (current && current.status !== 'running' && incoming.status === 'running') {
    return current
  }
  const createdAt = incoming.createdAt ?? current?.createdAt
  const completedAt = incoming.completedAt ?? current?.completedAt
  const mergedDurationMs =
    incoming.durationMs ??
    (createdAt && completedAt ? durationBetween(createdAt, completedAt) : undefined) ??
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

export function terminalToolStatusForRunEvent(eventType?: string): 'done' | 'error' | null {
  if (eventType === 'run_completed') return 'done'
  if (eventType === 'run_failed' || eventType === 'run_interrupted') return 'error'
  return null
}

export function finalizeRunningChatItem<
  T extends Extract<ChatItem, { role: 'tool' | 'wrapper_plan' | 'agent_execution' }>
>(item: T, status: 'done' | 'error', completedAt?: string, durationMs?: number): T {
  const completed = {
    status,
    ...completedAtField(completedAt),
    ...(durationMs !== undefined ? { durationMs } : {})
  }
  if (item.role === 'agent_execution') {
    return {
      ...item,
      ...completed,
      steps: settleOpenAgentSteps(item.steps, completedAt, status)
    }
  }
  return {
    ...item,
    ...completed
  }
}

export function settleOpenAgentSteps(
  steps: AgentExecutionStep[],
  completedAt?: string,
  terminalStatus: 'done' | 'error' = 'error'
): AgentExecutionStep[] {
  if (!Array.isArray(steps) || !steps.some((step) => step.status === 'running')) return steps
  return steps.map((step) => {
    if (step.status !== 'running') return step
    const stepCompletedAt = step.completedAt ?? completedAt
    const durationMs = step.durationMs ?? durationBetween(step.createdAt, stepCompletedAt)
    return {
      ...step,
      status: terminalStatus,
      ...completedAtField(stepCompletedAt),
      ...(durationMs !== undefined ? { durationMs } : {})
    }
  })
}

type AgentRunRefMessage = { agentRunId?: unknown; agentSessionId?: unknown }

function agentRunRefFields(message: AgentRunRefMessage): {
  agentRunId?: string
  agentSessionId?: string
} {
  return {
    ...(typeof message.agentRunId === 'string' && message.agentRunId
      ? { agentRunId: message.agentRunId }
      : {}),
    ...(typeof message.agentSessionId === 'string' && message.agentSessionId
      ? { agentSessionId: message.agentSessionId }
      : {})
  }
}

export function applyAgentBackgroundTimelineEvent(
  items: ChatItem[],
  message: {
    runId?: string
    toolCallId?: string
    agentName?: string
    createdAt?: string
  } & AgentRunRefMessage
): number | undefined {
  const index = ensureAgentExecution(items, message)
  const current = items[index]
  if (current.role !== 'agent_execution') return
  items[index] = { ...current, ...agentRunRefFields(message), background: true }
  return index
}

/** Phi names a General run after its call starts. */
export function applyAgentNamedTimelineEvent(
  items: ChatItem[],
  message: {
    runId?: string
    toolCallId?: string
    agentName?: string
    createdAt?: string
  } & AgentRunRefMessage
): number | undefined {
  if (!message.agentName) return
  const index = ensureAgentExecution(items, message)
  const current = items[index]
  if (current.role !== 'agent_execution') return
  items[index] = { ...current, ...agentRunRefFields(message), agentName: message.agentName }
  return index
}

export function applyAgentSteeredTimelineEvent(
  items: ChatItem[],
  message: {
    runId?: string
    toolCallId?: string
    agentName?: string
    text?: unknown
    createdAt?: string
  }
): number | undefined {
  const text = typeof message.text === 'string' ? message.text.trim() : ''
  if (!text) return
  const index = ensureAgentExecution(items, message)
  const current = items[index]
  if (current.role !== 'agent_execution') return
  items[index] = {
    ...current,
    steers: [...(current.steers ?? []), { text, ...createdAtField(message.createdAt) }]
  }
  return index
}

export function applyAgentStepTimelineEvent(
  items: ChatItem[],
  message: {
    runId?: string
    toolCallId?: string
    agentName?: string
    step?: unknown
    createdAt?: string
  } & AgentRunRefMessage
): number | undefined {
  const incoming = agentStepFromTimelineEvent(message)
  if (!incoming) return
  const index = ensureAgentExecution(items, message)
  const current = items[index]
  if (current.role !== 'agent_execution') return
  if (current.status !== 'running' && incoming.status === 'running') return index
  const stepIndex = current.steps.findIndex((step) => step.id === incoming.id)
  if (stepIndex >= 0) {
    const existing = current.steps[stepIndex]
    const merged = mergeAgentStep(existing, incoming)
    if (merged === existing) {
      const runRefs = agentRunRefFields(message)
      const hasNewRunRefs =
        (runRefs.agentRunId !== undefined && runRefs.agentRunId !== current.agentRunId) ||
        (runRefs.agentSessionId !== undefined && runRefs.agentSessionId !== current.agentSessionId)
      if (hasNewRunRefs) {
        items[index] = { ...current, ...runRefs }
      }
      return index
    }
    const steps = current.steps.map((step, currentIndex) =>
      currentIndex === stepIndex ? merged : step
    )
    items[index] = { ...current, ...agentRunRefFields(message), steps }
    return index
  }
  const steps = [...current.steps, mergeAgentStep(undefined, incoming)]
  items[index] = { ...current, ...agentRunRefFields(message), steps }
  return index
}

export function applyAgentCompletedTimelineEvent(
  items: ChatItem[],
  message: {
    runId?: string
    toolCallId?: string
    agentName?: string
    hiddenFromTranscript?: boolean
    isError?: boolean
    cancelled?: boolean
    finalReport?: string
    finalReportPath?: string
    finalReportBytes?: number
    finalReportTruncated?: boolean
    finalReportArtifact?: unknown
    toolCalls?: number
    durationMs?: number
    error?: string
    createdAt?: string
  } & AgentRunRefMessage
): number | undefined {
  const index = ensureAgentExecution(items, message)
  const current = items[index]
  if (current.role !== 'agent_execution') return
  const finalReportArtifact = toolOutputArtifactFrom(message.finalReportArtifact)
  const durationMs =
    typeof message.durationMs === 'number' && Number.isFinite(message.durationMs)
      ? Math.max(0, message.durationMs)
      : durationBetween(current.createdAt, message.createdAt)
  const terminalStatus: 'done' | 'error' =
    message.isError || message.cancelled === true ? 'error' : 'done'
  items[index] = {
    ...current,
    ...agentRunRefFields(message),
    ...(message.hiddenFromTranscript === true ? { hiddenFromTranscript: true } : {}),
    agentName: message.agentName ?? current.agentName,
    status: message.isError ? 'error' : 'done',
    steps: settleOpenAgentSteps(current.steps, message.createdAt, terminalStatus),
    // A stopped run is not a failure: do not surface the recovery reason as an error.
    ...(message.cancelled === true ? { cancelled: true, error: undefined } : {}),
    ...(typeof message.finalReport === 'string'
      ? (() => {
          const finalReport = stripAgentReportMetadata(message.finalReport)
          return {
            finalReport,
            ...(message.finalReport.trim() && message.finalReport.trim() !== finalReport
              ? { rawFinalReport: message.finalReport }
              : {})
          }
        })()
      : {}),
    ...(typeof message.finalReportPath === 'string'
      ? { finalReportPath: message.finalReportPath }
      : {}),
    ...(typeof message.finalReportBytes === 'number'
      ? { finalReportBytes: message.finalReportBytes }
      : {}),
    ...(message.finalReportTruncated === true ? { finalReportTruncated: true } : {}),
    ...(finalReportArtifact ? { finalReportArtifact } : {}),
    ...(typeof message.toolCalls === 'number' ? { toolCalls: message.toolCalls } : {}),
    ...(message.cancelled !== true && typeof message.error === 'string' && message.error
      ? { error: message.error }
      : {}),
    ...completedAtField(message.createdAt),
    ...(durationMs !== undefined ? { durationMs } : {})
  }
  return index
}
