import type { BackgroundAgentJob } from '../../../../../shared/backgroundJobTypes'
import { stripAgentReportMetadata } from '../../../../../shared/agentReportText'
import {
  hostAgentExecutionId,
  isHostAgentExecutionId
} from '../../../../../shared/hostAgentExecution'
import type { PlanRunState, PlanRunTimelineStepSnapshot } from '../../../../../shared/planRunTypes'
import type { AgentExecutionItem } from '../../../lib/agentExecutionTypes'
import {
  workspaceSubagentTabKey,
  type WorkspaceSubagentTab
} from '../../../lib/workspaceResourceTabs'
import type { ChatItem } from '../../../types'

export function subagentSessionTab(
  item: AgentExecutionItem,
  parent: {
    stateKey: string
    sessionId?: string | null
    sessionPath: string | null
    cwd: string
    remoteFiles?: WorkspaceSubagentTab['remoteFiles']
    title?: string
  }
): WorkspaceSubagentTab {
  return {
    key: workspaceSubagentTabKey(parent.stateKey, item.id),
    kind: 'subagent',
    itemId: item.id,
    title: parent.title ?? item.agentName,
    parentStateKey: parent.stateKey,
    ...(parent.sessionId ? { parentSessionId: parent.sessionId } : {}),
    parentSessionPath: parent.sessionPath,
    cwd: parent.cwd,
    remoteFiles: parent.remoteFiles,
    initialItem: item
  }
}

export function planStepSessionTitle(
  step: Pick<PlanRunTimelineStepSnapshot, 'title' | 'agent'>,
  fallbackAgent = 'PlanStep'
): string {
  const agent = step.agent || fallbackAgent
  return step.title ? `${agent} · ${step.title}` : agent
}

function stepExecutionStatus(
  status: PlanRunTimelineStepSnapshot['status']
): AgentExecutionItem['status'] {
  if (status === 'running' || status === 'launching') return 'running'
  return status === 'done' ? 'done' : 'error'
}

function fallbackStepReportFields(
  step: PlanRunTimelineStepSnapshot,
  details: PlanRunState | null | undefined,
  cancelled: boolean
): Partial<Pick<AgentExecutionItem, 'finalReport' | 'rawFinalReport' | 'error'>> {
  const fullStep = details?.steps[step.id]
  const report = fullStep?.report?.text
  const error = fullStep?.error ?? step.error
  const stripped = report ? stripAgentReportMetadata(report) : undefined
  return {
    ...(report
      ? {
          finalReport: stripped,
          ...(report.trim() !== stripped ? { rawFinalReport: report } : {})
        }
      : {}),
    ...(!cancelled && error ? { error } : {})
  }
}

function formatPlanStepPromptFallback(
  specStep: PlanRunState['spec']['steps'][number] | undefined,
  stepTitle: string
): string {
  if (!specStep) return stepTitle
  const parts = [`## ${specStep.id}: ${specStep.title}`, specStep.instructions]
  if (specStep.acceptance?.trim()) {
    parts.push(`Acceptance criteria:\n${specStep.acceptance}`)
  }
  return parts.join('\n\n')
}

function patchLegacyResearchTask(
  existing: AgentExecutionItem,
  step: PlanRunTimelineStepSnapshot,
  details?: PlanRunState | null
): AgentExecutionItem {
  const specStep = details?.spec.steps.find((candidate) => candidate.id === step.id)
  const researchQuestion = details?.spec.researchQuestion?.trim()
  if (!researchQuestion || !specStep || existing.task.trim() !== researchQuestion) return existing
  const task = formatPlanStepPromptFallback(specStep, step.title)
  return {
    ...existing,
    task,
    argsPreview: specStep.title,
    argsJson: JSON.stringify({ task }, null, 2)
  }
}

export function resolvePlanStepExecutionItem(
  messages: readonly ChatItem[],
  step: PlanRunTimelineStepSnapshot,
  details?: PlanRunState | null
): AgentExecutionItem | null {
  if (!step.agentRunId || /:launch-\d+$/.test(step.agentRunId)) return null
  const hostId = hostAgentExecutionId(step.agentRunId)
  const existing = messages.findLast(
    (item): item is AgentExecutionItem =>
      item.role === 'agent_execution' && (item.id === hostId || item.agentRunId === step.agentRunId)
  )
  if (existing) return patchLegacyResearchTask(existing, step, details)

  const specStep = details?.spec.steps.find((candidate) => candidate.id === step.id)
  const task = formatPlanStepPromptFallback(specStep, step.title)
  const cancelled = step.status === 'cancelled' || step.status === 'interrupted'
  return {
    id: hostId,
    role: 'agent_execution',
    agentRunId: step.agentRunId,
    background: true,
    hiddenFromTranscript: true,
    ...(cancelled ? { cancelled: true } : {}),
    agentName: step.agent ?? 'PlanStep',
    task,
    argsPreview: task,
    argsJson: task ? JSON.stringify({ task }, null, 2) : '',
    status: stepExecutionStatus(step.status),
    steps: [],
    ...(step.startedAt ? { createdAt: step.startedAt } : {}),
    ...(step.finishedAt ? { completedAt: step.finishedAt } : {}),
    ...fallbackStepReportFields(step, details, cancelled)
  }
}

function jobExecutionStatus(state: BackgroundAgentJob['state']): AgentExecutionItem['status'] {
  if (state === 'queued' || state === 'running') return 'running'
  return state === 'done' ? 'done' : 'error'
}

export function resolveJobAgentExecutionItem(
  messages: readonly ChatItem[],
  job: BackgroundAgentJob
): AgentExecutionItem {
  const hostId = hostAgentExecutionId(job.agentRunId)
  const existing = messages.findLast(
    (item): item is AgentExecutionItem =>
      item.role === 'agent_execution' &&
      ((job.toolCallId !== undefined && item.id === job.toolCallId) ||
        item.id === hostId ||
        item.agentRunId === job.agentRunId)
  )
  if (existing) return existing

  const id = job.toolCallId ?? hostId
  const cancelled = job.state === 'cancelled' || job.state === 'interrupted'
  return {
    id,
    role: 'agent_execution',
    agentRunId: job.agentRunId,
    ...(job.agentSessionId ? { agentSessionId: job.agentSessionId } : {}),
    background: job.background,
    ...(isHostAgentExecutionId(id) ? { hiddenFromTranscript: true } : {}),
    ...(cancelled ? { cancelled: true } : {}),
    agentName: job.agentName,
    task: job.task,
    argsPreview: job.task,
    argsJson: job.task ? JSON.stringify({ task: job.task }, null, 2) : '',
    status: jobExecutionStatus(job.state),
    steps: [],
    createdAt: job.startedAt,
    ...(job.completedAt ? { completedAt: job.completedAt } : {}),
    ...(job.toolCalls !== undefined ? { toolCalls: job.toolCalls } : {})
  }
}
