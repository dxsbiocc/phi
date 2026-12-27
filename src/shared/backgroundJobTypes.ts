export type BackgroundAgentStepEntry = {
  at: string
  label: string
  status?: 'running' | 'completed' | 'failed' | 'cancelled'
}

export type BackgroundAgentJob = {
  agentSessionId: string
  agentRunId: string
  sessionId: string
  sessionPath: string
  sessionTitle: string
  agentName: string
  task: string
  state: 'queued' | 'running' | 'done' | 'error' | 'cancelled' | 'interrupted'
  /** False for restart metadata, which has no live SDK handle. */
  canControl?: boolean
  historyAvailable?: boolean
  background: boolean
  startedAt: string
  completedAt?: string
  lastStep?: string
  recentSteps?: BackgroundAgentStepEntry[]
  toolCalls?: number
  toolCallId?: string
}

/** A Bash command running in the background of a conversation. */
export type BackgroundShellJob = {
  agentSessionId: string
  jobId: string
  sessionId: string
  sessionPath: string
  sessionTitle: string
  command: string
  description?: string
  state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  startedAt: string
  completedAt?: string
  exitCode?: number
  output?: string
  outputPath?: string
  outputTruncated?: boolean
}

export type StartChatShellJobRequest = { sessionId: string; command: string }

export type ShellJobTimelineEvent =
  | { type: 'shell_job_started'; shellJob: BackgroundShellJob; shellJobLaunchId: string }
  | { type: 'shell_job_finished'; shellJob: BackgroundShellJob }

export type ShellJobFinishedEvent = Extract<ShellJobTimelineEvent, { type: 'shell_job_finished' }>

export const BACKGROUND_SHELL_OUTPUT_TAIL_CHARS = 2_400

/**
 * Extracts a single compact line (the latest non-empty output line) capped to `maxChars`
 * for list-row subtitles, preventing multi-line command output from flooding the UI.
 */
export function summarizeBackgroundOutputLine(
  output: string | undefined,
  maxChars = 80
): string | undefined {
  if (!output) return undefined
  const lines = output.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = lines[i]!.replace(/\s+/g, ' ').trim()
    if (!cleaned) continue
    if (cleaned.length <= maxChars) return cleaned
    return `${Array.from(cleaned)
      .slice(0, Math.max(1, maxChars - 1))
      .join('')}…`
  }
  return undefined
}

const EXECUTION_CONTEXT_PREFIX = 'Phi execution context:'
const DELEGATED_TASK_MARKER = /\r?\nDelegated task:\s*/

/**
 * Strips the internal `Phi execution context: ... Delegated task:` wrapper injected by
 * `buildAgentTool` so UI subtitles and detail fields display the actual delegated task.
 */
export function stripDelegatedTaskContext(task: string): string {
  const trimmed = task.trim()
  if (!trimmed.startsWith(EXECUTION_CONTEXT_PREFIX)) return trimmed
  const match = DELEGATED_TASK_MARKER.exec(trimmed)
  if (!match) return ''
  return trimmed.slice(match.index + match[0].length).trim()
}
