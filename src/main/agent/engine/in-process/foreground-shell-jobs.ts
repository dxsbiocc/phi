import { BACKGROUND_SHELL_OUTPUT_TAIL_CHARS } from '../../../../shared/backgroundJobTypes'
import { isRecord } from '../../../../shared/guards'
import { redactSensitiveText } from '../../redaction'
import { cleanShellCommand } from './process-cleanup'
import { getShellJobDescription } from './shell-job-descriptions'
import { extractToolOutputText } from './tool-result-text'

export const FOREGROUND_SHELL_JOB_PREFIX = 'fg:'
export const FOREGROUND_BASH_MONITOR_THRESHOLD_MS = 3_000
const MAX_ACTIVE_FOREGROUND_PER_SESSION = 64
const MAX_RECENT_TERMINAL_PER_SESSION = 16
const TERMINAL_RETENTION_MS = 60_000

export type ForegroundShellJobState = 'running' | 'completed' | 'failed' | 'cancelled'

export interface ForegroundShellJobRecord {
  agentSessionId: string
  jobId: string
  state: ForegroundShellJobState
  command: string
  description?: string
  startedAt: number
  completedAt?: number
  output?: string
}

interface ActiveForegroundCall {
  readonly toolCallId: string
  readonly command: string
  readonly startedAt: number
  surfaced: boolean
  output?: string
}

interface TerminalForegroundCall {
  readonly toolCallId: string
  readonly command: string
  readonly state: Exclude<ForegroundShellJobState, 'running'>
  readonly startedAt: number
  readonly completedAt: number
  readonly output?: string
}

function normalizeTail(raw: string): string | undefined {
  const trimmed = redactSensitiveText(raw).trim()
  if (!trimmed) return undefined
  return trimmed.slice(-BACKGROUND_SHELL_OUTPUT_TAIL_CHARS)
}

const activeBySession = new Map<string, Map<string, ActiveForegroundCall>>()
const recentTerminalBySession = new Map<string, Map<string, TerminalForegroundCall>>()

function extractForegroundBashStart(
  event: {
    type?: unknown
    toolName?: unknown
    args?: unknown
  },
  toolCallId: string,
  now: number
): ActiveForegroundCall | undefined {
  if (
    event.type !== 'tool_execution_start' ||
    (event.toolName !== 'bash' && event.toolName !== 'powershell')
  ) {
    return undefined
  }
  const args = isRecord(event.args) ? event.args : undefined
  if (args?.async === true) return undefined
  const command = typeof args?.command === 'string' ? cleanShellCommand(args.command) : ''
  if (!command) return undefined
  return {
    toolCallId,
    command,
    startedAt: now,
    surfaced: false
  }
}

function recordTerminalForegroundCall(
  sessionId: string,
  entry: ActiveForegroundCall,
  state: Exclude<ForegroundShellJobState, 'running'>,
  now: number
): void {
  let map = recentTerminalBySession.get(sessionId)
  if (!map) {
    map = new Map()
    recentTerminalBySession.set(sessionId, map)
  }
  map.delete(entry.toolCallId)
  map.set(entry.toolCallId, {
    toolCallId: entry.toolCallId,
    command: entry.command,
    state,
    startedAt: entry.startedAt,
    completedAt: now,
    ...(entry.output ? { output: entry.output } : {})
  })
  if (map.size > MAX_RECENT_TERMINAL_PER_SESSION) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

function finishActiveForegroundCall(
  sessionId: string,
  toolCallId: string,
  state: Exclude<ForegroundShellJobState, 'running'>,
  now: number,
  forceRecord = false
): boolean {
  const map = activeBySession.get(sessionId)
  const entry = map?.get(toolCallId)
  if (!map || !entry) return false
  map.delete(toolCallId)
  if (map.size === 0) activeBySession.delete(sessionId)
  if (
    forceRecord ||
    entry.surfaced ||
    now - entry.startedAt >= FOREGROUND_BASH_MONITOR_THRESHOLD_MS
  ) {
    recordTerminalForegroundCall(sessionId, entry, state, now)
  }
  return true
}

function finalizeActiveOnAgentEnd(
  sessionId: string,
  state: Exclude<ForegroundShellJobState, 'running'>,
  now: number
): void {
  const active = activeBySession.get(sessionId)
  if (!active) return
  for (const entry of active.values()) {
    if (entry.surfaced || now - entry.startedAt >= FOREGROUND_BASH_MONITOR_THRESHOLD_MS) {
      recordTerminalForegroundCall(sessionId, entry, state, now)
    }
  }
  activeBySession.delete(sessionId)
}

function recordActiveForegroundCall(sessionId: string, started: ActiveForegroundCall): void {
  let map = activeBySession.get(sessionId)
  if (!map) {
    map = new Map()
    activeBySession.set(sessionId, map)
  }
  map.delete(started.toolCallId)
  map.set(started.toolCallId, started)
  if (map.size > MAX_ACTIVE_FOREGROUND_PER_SESSION) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

/**
 * Tracks active synchronous foreground `bash`/`powershell` tool calls so that
 * commands running longer than `FOREGROUND_BASH_MONITOR_THRESHOLD_MS` are
 * surfaced in Background Jobs UI even when the model did not pass `async: true`,
 * and retain their true terminal state (`completed` / `failed` / `cancelled`) on exit.
 */
export function trackForegroundShellEvent(
  sessionId: string,
  event: {
    type?: unknown
    toolName?: unknown
    toolCallId?: unknown
    args?: unknown
    partialResult?: unknown
    result?: unknown
    isError?: unknown
    aborted?: unknown
    cancelled?: unknown
    reason?: unknown
  },
  now = Date.now()
): void {
  const sid = sessionId.trim()
  if (!sid) return
  if (event.type === 'agent_end') {
    const terminalState: Exclude<ForegroundShellJobState, 'running'> =
      event.aborted === true || event.cancelled === true || event.reason === 'aborted'
        ? 'cancelled'
        : 'completed'
    finalizeActiveOnAgentEnd(sid, terminalState, now)
    return
  }
  const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId.trim() : ''
  if (!toolCallId) return
  if (event.type === 'tool_execution_update') {
    const entry = activeBySession.get(sid)?.get(toolCallId)
    if (entry) {
      const nextOutput = normalizeTail(extractToolOutputText(event.partialResult))
      if (nextOutput) entry.output = nextOutput
    }
    return
  }
  if (event.type === 'tool_execution_end') {
    const entry = activeBySession.get(sid)?.get(toolCallId)
    if (entry) {
      const finalOutput = normalizeTail(extractToolOutputText(event.result))
      if (finalOutput) entry.output = finalOutput
    }
    finishActiveForegroundCall(
      sid,
      toolCallId,
      event.isError === true ? 'failed' : 'completed',
      now
    )
    return
  }
  const started = extractForegroundBashStart(event, toolCallId, now)
  if (started) recordActiveForegroundCall(sid, started)
}

function collectRecentTerminalForegroundJobs(
  sessionId: string,
  active: ReadonlyMap<string, ActiveForegroundCall> | undefined,
  tracked: ReadonlySet<string> | undefined,
  now: number
): ForegroundShellJobRecord[] {
  const recent = recentTerminalBySession.get(sessionId)
  if (!recent || recent.size === 0) return []
  const jobs: ForegroundShellJobRecord[] = []
  for (const [toolCallId, entry] of recent) {
    if (now - entry.completedAt > TERMINAL_RETENTION_MS) {
      recent.delete(toolCallId)
      continue
    }
    if (tracked?.has(toolCallId) || active?.has(toolCallId)) continue
    const description = getShellJobDescription(sessionId, toolCallId)
    jobs.push({
      agentSessionId: sessionId,
      jobId: `${FOREGROUND_SHELL_JOB_PREFIX}${toolCallId}`,
      state: entry.state,
      command: entry.command,
      ...(description ? { description } : {}),
      startedAt: entry.startedAt,
      completedAt: entry.completedAt,
      ...(entry.output ? { output: entry.output } : {})
    })
  }
  if (recent.size === 0) recentTerminalBySession.delete(sessionId)
  return jobs
}

export function listLongRunningForegroundShellJobs(options: {
  sessionId: string
  trackedToolCallIds?: ReadonlySet<string>
  now?: number
  thresholdMs?: number
}): { jobs: ForegroundShellJobRecord[]; toolCallIds: string[] } {
  const now = options.now ?? Date.now()
  const thresholdMs = options.thresholdMs ?? FOREGROUND_BASH_MONITOR_THRESHOLD_MS
  const tracked = options.trackedToolCallIds
  const jobs: ForegroundShellJobRecord[] = []
  const toolCallIds: string[] = []

  const active = activeBySession.get(options.sessionId)
  if (active && active.size > 0) {
    for (const entry of active.values()) {
      if (tracked?.has(entry.toolCallId) || now - entry.startedAt < thresholdMs) continue
      entry.surfaced = true
      const description = getShellJobDescription(options.sessionId, entry.toolCallId)
      jobs.push({
        agentSessionId: options.sessionId,
        jobId: `${FOREGROUND_SHELL_JOB_PREFIX}${entry.toolCallId}`,
        state: 'running',
        command: entry.command,
        ...(description ? { description } : {}),
        startedAt: entry.startedAt,
        ...(entry.output ? { output: entry.output } : {})
      })
      toolCallIds.push(entry.toolCallId)
    }
  }

  jobs.push(...collectRecentTerminalForegroundJobs(options.sessionId, active, tracked, now))
  return { jobs, toolCallIds }
}

export function cancelForegroundShellJob(
  sessionId: string,
  toolCallId: string,
  now = Date.now()
): boolean {
  return finishActiveForegroundCall(sessionId, toolCallId, 'cancelled', now, true)
}

export function clearForegroundShellJobs(sessionId: string): void {
  activeBySession.delete(sessionId)
  recentTerminalBySession.delete(sessionId)
}
