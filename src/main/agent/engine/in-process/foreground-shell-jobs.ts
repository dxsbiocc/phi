import { isRecord } from '../../../../shared/guards'
import { stripLeadingBashOwnershipHeaders } from '../phi-extension'
import { getShellJobDescription, normalizeShellJobDescription } from './shell-job-descriptions'

export const FOREGROUND_SHELL_JOB_PREFIX = 'fg:'
export const FOREGROUND_BASH_MONITOR_THRESHOLD_MS = 3_000
const MAX_ACTIVE_FOREGROUND_PER_SESSION = 64

export interface ForegroundShellJobRecord {
  agentSessionId: string
  jobId: string
  state: 'running'
  command: string
  description?: string
  startedAt: number
}

interface ActiveForegroundCall {
  readonly toolCallId: string
  readonly command: string
  readonly description?: string
  readonly startedAt: number
}

const activeBySession = new Map<string, Map<string, ActiveForegroundCall>>()

function cleanCommand(raw: string): string {
  const cleaned = stripLeadingBashOwnershipHeaders(raw.trim()).replace(/\s+/g, ' ').trim()
  return (cleaned || raw.trim()).slice(0, 300)
}

function extractForegroundBashStart(
  event: {
    type?: unknown
    toolName?: unknown
    args?: unknown
    intent?: unknown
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
  const command = typeof args?.command === 'string' ? cleanCommand(args.command) : ''
  if (!command) return undefined
  const intent = typeof event.intent === 'string' ? normalizeShellJobDescription(event.intent) : ''
  return {
    toolCallId,
    command,
    ...(intent ? { description: intent } : {}),
    startedAt: now
  }
}

/**
 * Tracks active synchronous foreground `bash`/`powershell` tool calls so that
 * commands running longer than `FOREGROUND_BASH_MONITOR_THRESHOLD_MS` are
 * surfaced in Background Jobs UI even when the model did not pass `async: true`.
 */
export function trackForegroundShellEvent(
  sessionId: string,
  event: {
    type?: unknown
    toolName?: unknown
    toolCallId?: unknown
    args?: unknown
    intent?: unknown
  },
  now = Date.now()
): void {
  const sid = sessionId.trim()
  if (!sid) return
  if (event.type === 'agent_end') {
    activeBySession.delete(sid)
    return
  }
  const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId.trim() : ''
  if (!toolCallId) return
  if (event.type === 'tool_execution_end') {
    removeForegroundShellJob(sid, toolCallId)
    return
  }
  const started = extractForegroundBashStart(event, toolCallId, now)
  if (!started) return
  let map = activeBySession.get(sid)
  if (!map) {
    map = new Map()
    activeBySession.set(sid, map)
  }
  map.delete(toolCallId)
  map.set(toolCallId, started)
  if (map.size > MAX_ACTIVE_FOREGROUND_PER_SESSION) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

export function listLongRunningForegroundShellJobs(options: {
  sessionId: string
  trackedToolCallIds?: ReadonlySet<string>
  now?: number
  thresholdMs?: number
}): { jobs: ForegroundShellJobRecord[]; toolCallIds: string[] } {
  const map = activeBySession.get(options.sessionId)
  if (!map || map.size === 0) return { jobs: [], toolCallIds: [] }
  const now = options.now ?? Date.now()
  const thresholdMs = options.thresholdMs ?? FOREGROUND_BASH_MONITOR_THRESHOLD_MS
  const tracked = options.trackedToolCallIds
  const jobs: ForegroundShellJobRecord[] = []
  const toolCallIds: string[] = []
  for (const entry of map.values()) {
    if (tracked?.has(entry.toolCallId)) continue
    if (now - entry.startedAt < thresholdMs) continue
    const description =
      entry.description ?? getShellJobDescription(options.sessionId, entry.toolCallId)
    jobs.push({
      agentSessionId: options.sessionId,
      jobId: `${FOREGROUND_SHELL_JOB_PREFIX}${entry.toolCallId}`,
      state: 'running',
      command: entry.command,
      ...(description ? { description } : {}),
      startedAt: entry.startedAt
    })
    toolCallIds.push(entry.toolCallId)
  }
  return { jobs, toolCallIds }
}

export function removeForegroundShellJob(sessionId: string, toolCallId: string): boolean {
  const map = activeBySession.get(sessionId)
  if (!map) return false
  const removed = map.delete(toolCallId)
  if (map.size === 0) activeBySession.delete(sessionId)
  return removed
}

export function clearForegroundShellJobs(sessionId: string): void {
  activeBySession.delete(sessionId)
}
