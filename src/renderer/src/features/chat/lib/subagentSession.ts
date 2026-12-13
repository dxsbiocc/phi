import { errorMessage } from '../../../../../shared/errorCodes'
import type { AgentExecutionItem, ChatItem } from '../../../types'
import { stepAsToolCall } from '../../../lib/agentStepPresentation'
import { outputPreviewText } from '../../../lib/toolOutputPresentation'

/** The delegation's original instruction, before any one-line task preview. */
export function subagentPrompt(item: Pick<AgentExecutionItem, 'task' | 'argsJson'>): string {
  try {
    const args: unknown = JSON.parse(item.argsJson)
    if (args && typeof args === 'object' && 'task' in args && typeof args.task === 'string') {
      if (args.task.trim()) return args.task
    }
  } catch {
    // Restored legacy executions may have no serialized arguments.
  }
  return item.task
}

export function agentControlErrorText(error: unknown): string {
  const message = errorMessage(error)
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function projectSubagentStep(
  step: AgentExecutionItem['steps'][number],
  item: Pick<AgentExecutionItem, 'status' | 'completedAt' | 'cancelled'>,
  runId: string
): ChatItem {
  const tool = stepAsToolCall(step)
  if (item.status === 'running' || step.status !== 'running') {
    return { ...tool, runId }
  }
  const completedAt = step.completedAt ?? item.completedAt
  const startMs = step.createdAt ? Date.parse(step.createdAt) : Number.NaN
  const endMs = completedAt ? Date.parse(completedAt) : Number.NaN
  const durationMs =
    step.durationMs ??
    (Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : undefined)
  return {
    ...tool,
    status: item.status === 'error' || item.cancelled === true ? 'error' : 'done',
    ...(completedAt ? { completedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    runId
  }
}

function subagentEndedItem(item: AgentExecutionItem, runId: string): ChatItem | null {
  if (item.status === 'running') return null
  if (!item.completedAt && !item.createdAt && item.steps.length === 0) return null
  return {
    id: `${item.id}:ended`,
    role: 'run',
    event: item.cancelled ? 'interrupted' : item.status === 'error' ? 'failed' : 'completed',
    runId,
    ...(item.completedAt ? { createdAt: item.completedAt } : {}),
    ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {})
  }
}

/** Project an execution into the same timeline model consumed by ordinary conversations. */
export function subagentSessionMessages(item: AgentExecutionItem): ChatItem[] {
  const runId = item.agentRunId ?? item.id
  const messages: ChatItem[] = [
    {
      id: `${item.id}:assignment`,
      role: 'user',
      content: subagentPrompt(item),
      runId,
      createdAt: item.createdAt
    }
  ]
  if (item.createdAt)
    messages.push({
      id: `${item.id}:started`,
      role: 'run',
      event: 'started',
      runId,
      createdAt: item.createdAt
    })
  const progress: ChatItem[] = item.steps.map((step) => projectSubagentStep(step, item, runId))
  for (const [index, steer] of (item.steers ?? []).entries())
    progress.push({
      id: `${item.id}:steer:${index}`,
      role: 'user',
      content: steer.text,
      runId,
      createdAt: steer.createdAt
    })
  // Timestamped steering sits among the tools it guided. Legacy undated records retain order.
  if (progress.every((entry) => Number.isFinite(Date.parse(entry.createdAt ?? '')))) {
    progress.sort((a, b) => Date.parse(a.createdAt!) - Date.parse(b.createdAt!))
  }
  messages.push(...progress)
  const ended = subagentEndedItem(item, runId)
  if (ended) messages.push(ended)
  const reportSource = item.rawFinalReport ?? item.finalReport
  if (reportSource)
    messages.push({
      id: `${item.id}:report`,
      role: 'assistant',
      runId,
      content: outputPreviewText({
        output: reportSource,
        outputPath: item.finalReportPath,
        outputTruncated: item.finalReportTruncated
      }),
      createdAt: item.completedAt
    })
  if (item.error)
    messages.push({
      id: `${item.id}:error`,
      role: 'error',
      content: item.error,
      runId,
      createdAt: item.completedAt
    })
  return messages
}
