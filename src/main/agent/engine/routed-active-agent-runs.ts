import type { PhiAgentEvent } from './event-types'

const FINISH_TYPES = new Set([
  'agent_run_finished',
  'agent_run_finished_host',
  'agent_run_reported',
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

function resolveStartedAt(record: Record<string, unknown>): number {
  if (typeof record.startedAt === 'number' && Number.isFinite(record.startedAt)) {
    return record.startedAt
  }
  for (const key of ['acceptedAt', 'createdAt'] as const) {
    const raw = record[key]
    if (typeof raw === 'string') {
      const parsed = Date.parse(raw)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return Date.now()
}

export function removeCachedActiveAgentRun(
  current: readonly Record<string, unknown>[] | undefined,
  runId: string
): readonly Record<string, unknown>[] | undefined {
  if (!current) return current
  const next = current.filter((entry) => entry.runId !== runId)
  return next.length === current.length ? current : next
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
  const task = typeof record.task === 'string' ? record.task : undefined
  const existingIndex = list.findIndex((entry) => entry.runId === runId)
  if (existingIndex !== -1) {
    const existing = list[existingIndex]
    const needsBg = background && existing.background !== true
    const needsTask = task !== undefined && existing.task === undefined
    if (!needsBg && !needsTask) return current
    return list.map((entry, idx) =>
      idx === existingIndex
        ? { ...entry, ...(needsBg ? { background: true } : {}), ...(needsTask ? { task } : {}) }
        : entry
    )
  }
  return [
    ...list,
    {
      runId,
      agent: resolveAgentName(record),
      state: 'running',
      background,
      startedAt: resolveStartedAt(record),
      ...(task !== undefined ? { task } : {}),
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
    return removeCachedActiveAgentRun(current, runId)
  }
  if (START_TYPES.has(type)) {
    return upsertActiveAgentRun(sessionId, current, runId, record, type)
  }
  return current
}
