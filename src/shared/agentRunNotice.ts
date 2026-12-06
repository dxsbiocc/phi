import type { UiLanguage } from './uiLanguage'
import { formatWrapperRunDuration } from './wrapperRunNotice'
import { greekSymbolForRunName } from './agentAvatar'

/**
 * The timeline event and the wording used when a background agent run ends.
 * Shared so the chat (renderer) and the OS notification (main) say the same
 * thing. `agentRunId` is deliberately not `runId`: session events already use
 * `runId` for the chat prompt run.
 */

export type AgentRunEndState = 'done' | 'error' | 'cancelled'
export type AgentRunCancelActor =
  'user' | 'main_agent' | 'session_abort' | 'session_dispose' | 'parent_signal'

const AGENT_RUN_CANCEL_ACTORS = new Set<string>([
  'user',
  'main_agent',
  'session_abort',
  'session_dispose',
  'parent_signal'
])

export function isAgentRunCancelActor(value: unknown): value is AgentRunCancelActor {
  return typeof value === 'string' && AGENT_RUN_CANCEL_ACTORS.has(value)
}

export interface AgentRunFinishedEvent {
  type: 'agent_run_finished'
  agentRunId: string
  agent: string
  state: AgentRunEndState
  task: string
  elapsedSeconds: number
  toolCalls?: number
  /** The agent's final report, for `done`. */
  report?: string
  /** Why it stopped, for `error` and `cancelled`. */
  error?: string
  cancelActor?: AgentRunCancelActor
  cancelReason?: string
}

export function isAgentRunEndState(value: unknown): value is AgentRunEndState {
  return value === 'done' || value === 'error' || value === 'cancelled'
}

const TITLE_SUFFIX: Record<AgentRunEndState, string> = {
  done: '后台任务已完成',
  error: '后台任务失败',
  cancelled: '后台任务已取消'
}

const TASK_PREVIEW = 60
const ERROR_PREVIEW = 200

function preview(value: string, limit: number): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

export function agentRunNotice(
  event: AgentRunFinishedEvent,
  language: UiLanguage = 'zh-CN'
): { title: string; body: string } {
  const displayName = greekSymbolForRunName(event.agent) ?? event.agent
  if (language === 'en') {
    const suffixes = {
      done: 'background task completed',
      error: 'background task failed',
      cancelled: 'background task cancelled'
    }
    const lines = [
      `Task: ${preview(event.task, TASK_PREVIEW)}`,
      `Elapsed ${formatWrapperRunDuration(event.elapsedSeconds, language)}`
    ]
    if (event.state === 'error' && event.error) lines.push(preview(event.error, ERROR_PREVIEW))
    lines.push(`Run ID: ${event.agentRunId}`)
    return { title: `${displayName} ${suffixes[event.state]}`, body: lines.join('\n') }
  }
  const lines = [
    `任务：${preview(event.task, TASK_PREVIEW)}`,
    `用时 ${formatWrapperRunDuration(event.elapsedSeconds)}`
  ]
  if (event.state === 'error' && event.error) lines.push(preview(event.error, ERROR_PREVIEW))
  lines.push(`运行编号：${event.agentRunId}`)
  return { title: `${displayName} ${TITLE_SUFFIX[event.state]}`, body: lines.join('\n') }
}
