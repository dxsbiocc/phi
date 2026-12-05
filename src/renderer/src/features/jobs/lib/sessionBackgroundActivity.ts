import type {
  BackgroundAgentJob,
  BackgroundShellJob
} from '../../../../../shared/backgroundJobTypes'
import type { PlanRunTimelineSnapshot } from '../../../../../shared/planRunTypes'
import type { WrapperRun } from '../../../../../shared/wrapperTypes'
import { planRunSnapshotFromUnknown } from '../../plan/lib/planRunView'
import type { AgentEventSummary, SessionSummary } from '../../../types'

const PHI_SESSION_PATH_PREFIX = 'phi-session:'

const ACTIVE_WRAPPER_STATES = new Set<WrapperRun['state']>([
  'created',
  'validating',
  'provisioning',
  'queued',
  'running',
  'collecting',
  'cancelling'
])

export type SessionBackgroundActivity = {
  backgroundRunning: true
  backgroundStartedAt?: string
}

export type ActivePlanRunRecord = {
  runId: string
  sessionId?: string
  sessionPath?: string
  startedAt: string
}

export const EMPTY_SESSION_BACKGROUND_ACTIVITY: ReadonlyMap<string, SessionBackgroundActivity> =
  new Map()

function phiSessionPathForId(sessionId: string): string {
  return `${PHI_SESSION_PATH_PREFIX}${sessionId}`
}

function phiSessionIdFromPath(path: string | null | undefined): string | undefined {
  if (!path || !path.startsWith(PHI_SESSION_PATH_PREFIX)) return undefined
  const id = path.slice(PHI_SESSION_PATH_PREFIX.length)
  return id.length > 0 ? id : undefined
}

function isValidIsoTimestamp(value: string | undefined): value is string {
  return Boolean(value && Number.isFinite(Date.parse(value)))
}

function earliestTimestamp(
  current: string | undefined,
  incoming: string | undefined
): string | undefined {
  if (!isValidIsoTimestamp(incoming)) return current
  if (!isValidIsoTimestamp(current)) return incoming
  return Date.parse(incoming) < Date.parse(current) ? incoming : current
}

function resolveSessionKeys(
  sessionId: string | undefined,
  sessionPath: string | undefined
): { sessionId?: string; sessionPath?: string } | null {
  const normalizedId = sessionId?.trim() || phiSessionIdFromPath(sessionPath)
  const normalizedPath =
    sessionPath?.trim() || (normalizedId ? phiSessionPathForId(normalizedId) : undefined)
  if (!normalizedId && !normalizedPath) return null
  return {
    ...(normalizedId ? { sessionId: normalizedId } : {}),
    ...(normalizedPath ? { sessionPath: normalizedPath } : {})
  }
}

function recordSessionStart(
  startsByKey: Map<string, string | undefined>,
  sessionId: string | undefined,
  sessionPath: string | undefined,
  startedAt: string | undefined
): void {
  const resolved = resolveSessionKeys(sessionId, sessionPath)
  if (!resolved) return

  for (const key of [resolved.sessionId, resolved.sessionPath]) {
    if (!key) continue
    if (!startsByKey.has(key)) {
      startsByKey.set(key, isValidIsoTimestamp(startedAt) ? startedAt : undefined)
      continue
    }
    startsByKey.set(key, earliestTimestamp(startsByKey.get(key), startedAt))
  }
}

export function isPlanRunSnapshotActive(snapshot: PlanRunTimelineSnapshot): boolean {
  if (snapshot.status === 'running') return true
  return snapshot.steps.some((step) => step.status === 'running' || step.status === 'launching')
}

function eventSessionIdentity(
  event: AgentEventSummary
): { sessionId?: string; sessionPath?: string } | null {
  const rawId = typeof event.phiSessionId === 'string' ? event.phiSessionId : undefined
  const rawPath = typeof event.sessionPath === 'string' ? event.sessionPath : undefined
  return resolveSessionKeys(rawId, rawPath)
}

function samePlanRunRecord(left: ActivePlanRunRecord, right: ActivePlanRunRecord): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.sessionPath === right.sessionPath &&
    left.startedAt === right.startedAt
  )
}

export function applyPlanRunEventToActiveMap(
  current: ReadonlyMap<string, ActivePlanRunRecord>,
  event: AgentEventSummary
): ReadonlyMap<string, ActivePlanRunRecord> {
  if (event.type !== 'plan_run_updated' && event.type !== 'plan_run_finished') return current
  const snapshot = planRunSnapshotFromUnknown(event.state)
  const identity = snapshot ? eventSessionIdentity(event) : null
  if (!snapshot || !identity) return current

  const mapKey = `${identity.sessionId ?? identity.sessionPath}:${snapshot.id}`
  const active = event.type !== 'plan_run_finished' && isPlanRunSnapshotActive(snapshot)
  if (!active) {
    if (!current.has(mapKey)) return current
    const next = new Map(current)
    next.delete(mapKey)
    return next
  }

  const nextRecord: ActivePlanRunRecord = {
    runId: snapshot.id,
    ...identity,
    startedAt: snapshot.createdAt
  }
  const existing = current.get(mapKey)
  if (existing && samePlanRunRecord(existing, nextRecord)) return current
  const next = new Map(current)
  next.set(mapKey, nextRecord)
  return next
}

function collectBackgroundStarts(input: {
  agentJobs: readonly BackgroundAgentJob[]
  shellJobs: readonly BackgroundShellJob[]
  wrapperRuns: readonly WrapperRun[]
  activePlanRuns?: ReadonlyMap<string, ActivePlanRunRecord>
}): Map<string, string | undefined> {
  const startsByKey = new Map<string, string | undefined>()

  for (const job of input.agentJobs) {
    if (!job.background || job.canControl === false) continue
    if (job.state !== 'queued' && job.state !== 'running') continue
    recordSessionStart(startsByKey, job.sessionId, job.sessionPath, job.startedAt)
  }

  for (const job of input.shellJobs) {
    if (job.state !== 'queued' && job.state !== 'running') continue
    recordSessionStart(startsByKey, job.sessionId, job.sessionPath, job.startedAt)
  }

  for (const run of input.wrapperRuns) {
    if (!ACTIVE_WRAPPER_STATES.has(run.state) || (!run.sessionId && !run.sessionPath)) continue
    recordSessionStart(startsByKey, run.sessionId, run.sessionPath, run.startedAt ?? run.createdAt)
  }

  for (const planRun of input.activePlanRuns?.values() ?? []) {
    recordSessionStart(startsByKey, planRun.sessionId, planRun.sessionPath, planRun.startedAt)
  }

  return startsByKey
}

export function deriveSessionBackgroundActivity(input: {
  agentJobs: readonly BackgroundAgentJob[]
  shellJobs: readonly BackgroundShellJob[]
  wrapperRuns: readonly WrapperRun[]
  activePlanRuns?: ReadonlyMap<string, ActivePlanRunRecord>
}): {
  signature: string
  bySession: ReadonlyMap<string, SessionBackgroundActivity>
} {
  const startsByKey = collectBackgroundStarts(input)
  if (startsByKey.size === 0) {
    return { signature: '', bySession: EMPTY_SESSION_BACKGROUND_ACTIVITY }
  }

  const sortedKeys = [...startsByKey.keys()].sort()
  const bySession = new Map<string, SessionBackgroundActivity>()
  const parts: string[] = []
  for (const key of sortedKeys) {
    const startedAt = startsByKey.get(key)
    bySession.set(
      key,
      startedAt
        ? { backgroundRunning: true, backgroundStartedAt: startedAt }
        : { backgroundRunning: true }
    )
    parts.push(`${key}@${startedAt ?? ''}`)
  }

  return { signature: parts.join('|'), bySession }
}

export function lookupSessionBackgroundActivity(
  activityBySession: ReadonlyMap<string, SessionBackgroundActivity>,
  session: { phiSessionId?: string | null; path?: string | null }
): SessionBackgroundActivity | undefined {
  if (activityBySession.size === 0) return undefined
  if (session.phiSessionId) {
    const byId = activityBySession.get(session.phiSessionId)
    if (byId) return byId
  }
  if (session.path) {
    const byPath = activityBySession.get(session.path)
    if (byPath) return byPath
    const parsedId = phiSessionIdFromPath(session.path)
    if (parsedId) return activityBySession.get(parsedId)
  }
  return undefined
}

export function withSessionBackgroundActivity(
  session: SessionSummary,
  activityBySession: ReadonlyMap<string, SessionBackgroundActivity>
): SessionSummary {
  const activity = lookupSessionBackgroundActivity(activityBySession, session)
  if (!activity) return session
  if (
    session.backgroundRunning === true &&
    session.backgroundStartedAt === activity.backgroundStartedAt
  ) {
    return session
  }
  return { ...session, ...activity }
}
