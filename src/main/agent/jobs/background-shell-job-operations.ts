import {
  BACKGROUND_SHELL_OUTPUT_TAIL_CHARS,
  type BackgroundShellJob
} from '../../../shared/backgroundJobTypes'
import { isRecord } from '../../../shared/guards'
import { messageContentTitleText } from '../../../shared/sessionTitle'
import { getPhiEngine } from '../engine/in-process-engine'
import { findPhiSessionById } from '../session/session-store'
import { phiOnlySessionPath } from '../session/sessions'

interface JobOrigin {
  phiSessionId: string
  cwd: string
}

export interface BackgroundShellJobOperationsOptions {
  resolveOriginSession: (originSessionId: string | undefined) => JobOrigin | undefined
  optionalStringField: (record: Record<string, unknown>, key: string) => string | undefined
}

const SHELL_JOB_STATES = new Set(['queued', 'running', 'completed', 'failed', 'cancelled'])

// eslint-disable-next-line complexity -- Preserves the existing strict worker-record validation.
function backgroundShellJob(
  value: unknown,
  options: BackgroundShellJobOperationsOptions
): BackgroundShellJob[] {
  if (!isRecord(value)) return []
  const agentSessionId = options.optionalStringField(value, 'agentSessionId')
  const jobId = options.optionalStringField(value, 'jobId')
  const command = options.optionalStringField(value, 'command')
  const state = value.state
  const startedAt = value.startedAt
  if (
    !agentSessionId ||
    !jobId ||
    !command ||
    typeof state !== 'string' ||
    !SHELL_JOB_STATES.has(state) ||
    typeof startedAt !== 'number' ||
    !Number.isFinite(startedAt)
  )
    return []
  const origin = options.resolveOriginSession(agentSessionId)
  if (!origin) return []
  const manifest = findPhiSessionById(origin.phiSessionId)
  if (!manifest) return []
  const startedAtIso = new Date(startedAt).toISOString()
  const completedAtIso =
    typeof value.completedAt === 'number' && Number.isFinite(value.completedAt)
      ? new Date(value.completedAt).toISOString()
      : startedAtIso
  const output = options.optionalStringField(value, 'output')?.slice(-BACKGROUND_SHELL_OUTPUT_TAIL_CHARS)
  const rawDescription = options
    .optionalStringField(value, 'description')
    ?.replace(/\s+/g, ' ')
    .trim()
  const description =
    rawDescription && rawDescription.length > 160
      ? Array.from(rawDescription).slice(0, 160).join('')
      : rawDescription || undefined
  return [
    {
      agentSessionId,
      jobId,
      sessionId: origin.phiSessionId,
      sessionPath: phiOnlySessionPath(origin.phiSessionId),
      sessionTitle: messageContentTitleText(manifest.title) || '新对话',
      command: command.slice(0, 300),
      ...(description ? { description } : {}),
      state: state as BackgroundShellJob['state'],
      startedAt: startedAtIso,
      ...(state !== 'queued' && state !== 'running' ? { completedAt: completedAtIso } : {}),
      ...(output ? { output } : {})
    }
  ]
}

function isActiveShellJob(job: BackgroundShellJob): boolean {
  return job.state === 'queued' || job.state === 'running'
}

export async function listBackgroundShellJobs(
  options: BackgroundShellJobOperationsOptions
): Promise<BackgroundShellJob[]> {
  const raw = await getPhiEngine().shellJobs.list({})
  if (!Array.isArray(raw)) return []
  const combined = raw
    .flatMap((value) => backgroundShellJob(value, options))
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
  if (combined.length <= 50) return combined
  // Never evict active shell jobs when >50 historical jobs exist; keep newest-first order.
  const active = combined.filter(isActiveShellJob)
  if (active.length >= 50) return active.slice(0, 50)
  const inactive = combined
    .filter((job) => !isActiveShellJob(job))
    .slice(0, 50 - active.length)
  return [...active, ...inactive].sort((left, right) =>
    right.startedAt.localeCompare(left.startedAt)
  )
}

export async function stopBackgroundShellJob(
  agentSessionId: unknown,
  jobId: unknown
): Promise<void> {
  if (typeof agentSessionId !== 'string' || !agentSessionId) throw new Error('缺少会话')
  if (typeof jobId !== 'string' || !jobId) throw new Error('缺少后台命令编号')
  const result = await getPhiEngine().shellJobs.cancel({
    sessionId: agentSessionId,
    jobId
  })
  if (!result?.ok) throw new Error('这个后台命令已经结束')
}
