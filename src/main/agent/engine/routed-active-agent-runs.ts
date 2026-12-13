import type { PhiAgentEvent } from './event-types'

const FINISH_TYPES = new Set([
  'agent_run_finished',
  'agent_run_finished_host',
  'agent_execution_completed'
])

const START_TYPES = new Set([
  'agent_run_started',
  'agent_execution_background',
  'agent_execution_started'
])

function extractEventRunId(record: Record<string, unknown>, type: string): string | undefined {
  if (typeof record.agentRunId === 'string') return record.agentRunId
  if (typeof record.runId === 'string' && type.startsWith('agent_run_')) return record.runId
  return undefined
}

function resolveAgentName(record: Record<string, unknown>): string {
  for (const key of ['agentName', 'displayName', 'agent'] as const) {
    if (typeof record[key] === 'string') return record[key]
  }
  return 'Agent'
}

function upsertActiveAgentRun(
  sessionId: string,
  current: readonly Record<string, unknown>[] | undefined,
  runId: string,
  record: Record<string, unknown>,
  type: string
): readonly Record<string, unknown>[] | undefined {
  const list = current ?? []
  const background =
    type === 'agent_execution_background' || record.background === true || record.origin === 'host'
  const existingIndex = list.findIndex((entry) => entry.runId === runId)
  if (existingIndex !== -1) {
    if (!background || list[existingIndex].background === true) return current
    return list.map((entry, idx) =>
      idx === existingIndex ? { ...entry, background: true } : entry
    )
  }
  return [
    ...list,
    {
      runId,
      agent: resolveAgentName(record),
      state: 'running',
      background,
      agentSessionId: sessionId
    }
  ]
}

export function syncCachedActiveAgentRunsFromEvent(
  sessionId: string,
  current: readonly Record<string, unknown>[] | undefined,
  event: PhiAgentEvent
): readonly Record<string, unknown>[] | undefined {
  const record = event as unknown as Record<string, unknown>
  const type = typeof record.type === 'string' ? record.type : ''
  const runId = extractEventRunId(record, type)
  if (!runId) return current
  if (FINISH_TYPES.has(type)) {
    return current ? current.filter((entry) => entry.runId !== runId) : current
  }
  if (START_TYPES.has(type)) {
    return upsertActiveAgentRun(sessionId, current, runId, record, type)
  }
  return current
}
