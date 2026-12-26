import { sanitizeAgentTaskText } from '../../../shared/agentTaskText'
import type {
  BackgroundAgentJob,
  BackgroundAgentStepEntry
} from '../../../shared/backgroundJobTypes'
import { isRecord } from '../../../shared/guards'
import { hostAgentExecutionId } from '../../../shared/hostAgentExecution'
import { messageContentTitleText } from '../../../shared/sessionTitle'
import { writeAppLog } from '../app-logger'
import { getPhiEngine } from '../engine/in-process-engine'
import { readColdChildRuns } from '../session/child-run-recovery'
import {
  readColdKernelChildRuns,
  readColdSessionAgentRuns
} from '../session/kernel-child-run-recovery'
import {
  parseRuntimeReference,
  type KernelLocalRuntimeRef,
  type KernelRuntimeRef,
  type RemoteOmpScope
} from '../session/runtime-reference'
import {
  findPhiSessionById,
  listPhiSessions,
  type PhiSessionManifest
} from '../session/session-store'
import { phiOnlySessionPath } from '../session/sessions'

interface JobOrigin {
  phiSessionId: string
  cwd: string
}

export interface BackgroundAgentJobListingOptions {
  agentDir: string
  resolveRecoverableJobOrigin: (originSessionId: string | undefined) => JobOrigin | undefined
  currentRuntimeOriginScope: (manifest: PhiSessionManifest) => RemoteOmpScope | undefined
  optionalStringField: (record: Record<string, unknown>, key: string) => string | undefined
  /** Test seam; production reads the routed engine. */
  listAgentRuns?: () => Promise<readonly unknown[]>
}

const loggedUnavailableChildRecoveryMetadata = new Set<string>()

/** Kernel DTOs use runId/agent/started for their pre-terminal lifecycle. */
function liveAgentJobState(value: unknown): BackgroundAgentJob['state'] | undefined {
  if (value === 'accepted') return 'queued'
  if (value === 'started') return 'running'
  if (value === 'unknown') return 'interrupted'
  return value === 'queued' ||
    value === 'running' ||
    value === 'done' ||
    value === 'error' ||
    value === 'cancelled' ||
    value === 'interrupted'
    ? value
    : undefined
}

function liveStartedAt(value: Record<string, unknown>): number | undefined {
  if (typeof value.startedAt === 'number' && Number.isFinite(value.startedAt)) {
    return value.startedAt
  }
  const acceptedAt = value.acceptedAt
  if (typeof acceptedAt !== 'string') return undefined
  const parsed = Date.parse(acceptedAt)
  return Number.isFinite(parsed) ? parsed : undefined
}

// eslint-disable-next-line complexity -- Preserves the existing strict worker-record validation.
function liveBackgroundAgentJob(
  value: unknown,
  options: BackgroundAgentJobListingOptions
): BackgroundAgentJob[] {
  if (!isRecord(value)) return []
  const agentSessionId = options.optionalStringField(value, 'agentSessionId')
  const agentRunId =
    options.optionalStringField(value, 'agentRunId') ??
    options.optionalStringField(value, 'runId') ??
    (value.state === 'accepted' ? options.optionalStringField(value, 'requestId') : undefined)
  const agentName =
    options.optionalStringField(value, 'agentName') ?? options.optionalStringField(value, 'agent')
  const state = liveAgentJobState(value.state)
  const startedAt = liveStartedAt(value)
  if (!agentSessionId || !agentRunId || !agentName || !state || startedAt === undefined) return []
  const origin = options.resolveRecoverableJobOrigin(agentSessionId)
  if (!origin) return []
  const manifest = findPhiSessionById(origin.phiSessionId)
  if (!manifest) return []
  return [
    {
      agentSessionId,
      agentRunId,
      sessionId: origin.phiSessionId,
      sessionPath: phiOnlySessionPath(origin.phiSessionId),
      sessionTitle: messageContentTitleText(manifest.title) || '新对话',
      agentName,
      task: sanitizeAgentTaskText(options.optionalStringField(value, 'task') ?? '').slice(0, 300),
      state,
      background: value.background === true,
      startedAt: new Date(startedAt).toISOString(),
      ...(typeof value.completedAt === 'number' && Number.isFinite(value.completedAt)
        ? { completedAt: new Date(value.completedAt).toISOString() }
        : {}),
      ...(options.optionalStringField(value, 'lastStep')
        ? { lastStep: options.optionalStringField(value, 'lastStep')?.slice(0, 2000) }
        : {}),
      ...(() => {
        const rawSteps = Array.isArray(value.recentSteps) ? value.recentSteps : undefined
        if (!rawSteps?.length) return {}
        const parsedSteps = rawSteps
          .filter(isRecord)
          .flatMap((entry) => {
            const at = options.optionalStringField(entry, 'at')
            const label = options.optionalStringField(entry, 'label')
            if (!at || !label) return []
            const status: BackgroundAgentStepEntry['status'] =
              entry.status === 'running' ||
              entry.status === 'completed' ||
              entry.status === 'failed' ||
              entry.status === 'cancelled'
                ? entry.status
                : undefined
            return [{ at, label: label.slice(0, 500), ...(status ? { status } : {}) }]
          })
          .slice(-50)
        return parsedSteps.length > 0 ? { recentSteps: parsedSteps } : {}
      })(),
      ...(typeof value.toolCalls === 'number' && Number.isFinite(value.toolCalls)
        ? { toolCalls: Math.max(0, Math.trunc(value.toolCalls)) }
        : {}),
      ...(options.optionalStringField(value, 'toolCallId')
        ? { toolCallId: options.optionalStringField(value, 'toolCallId') }
        : value.origin === 'host'
          ? { toolCallId: hostAgentExecutionId(agentRunId) }
          : {})
    }
  ]
}

interface ColdRun {
  readonly id: string
  readonly agent: string
  readonly task?: string
  readonly background: boolean
  readonly status: 'queued' | 'running' | 'completed' | 'failed' | 'aborted' | 'interrupted'
  readonly startedAt: number
  readonly completedAt?: number
  readonly toolCallId?: string
  readonly toolCalls?: number
}

interface LiveRunIndex {
  readonly runIds: ReadonlySet<string>
  readonly toolCallIds: ReadonlySet<string>
}

function coldBackgroundAgentJob(
  manifest: PhiSessionManifest,
  run: ColdRun,
  liveIndex: LiveRunIndex
): BackgroundAgentJob[] {
  if (liveIndex.runIds.has(`${manifest.sessionId}:${run.id}`)) return []
  if (run.toolCallId && liveIndex.toolCallIds.has(`${manifest.sessionId}:${run.toolCallId}`)) {
    return []
  }
  return [
    {
      agentSessionId: '',
      agentRunId: run.id,
      sessionId: manifest.sessionId,
      sessionPath: phiOnlySessionPath(manifest.sessionId),
      sessionTitle: messageContentTitleText(manifest.title) || '新对话',
      agentName: run.agent,
      task: sanitizeAgentTaskText(run.task ?? '').slice(0, 300),
      state:
        run.status === 'completed'
          ? 'done'
          : run.status === 'failed'
            ? 'error'
            : run.status === 'aborted'
              ? 'cancelled'
              : 'interrupted',
      background: run.background,
      canControl: false,
      historyAvailable: false,
      startedAt: new Date(run.startedAt).toISOString(),
      ...(run.completedAt !== undefined
        ? { completedAt: new Date(run.completedAt).toISOString() }
        : {}),
      ...(run.toolCalls !== undefined ? { toolCalls: run.toolCalls } : {}),
      ...(run.toolCallId ? { toolCallId: run.toolCallId } : {})
    }
  ]
}

function logUnavailableChildRecovery(manifest: PhiSessionManifest): void {
  if (loggedUnavailableChildRecoveryMetadata.has(manifest.sessionId)) return
  loggedUnavailableChildRecoveryMetadata.add(manifest.sessionId)
  writeAppLog({
    level: 'warn',
    event: 'child_recovery_metadata_unavailable',
    sessionId: manifest.sessionId
  })
}

function coldLegacyBackgroundAgentJobsForManifest(
  manifest: PhiSessionManifest,
  liveIndex: LiveRunIndex,
  options: BackgroundAgentJobListingOptions
): BackgroundAgentJob[] {
  const runtimeRef = manifest.runtimeRef
  if (!runtimeRef) return []
  try {
    const scope = options.currentRuntimeOriginScope(manifest)
    if (!scope) return []
    const reference = parseRuntimeReference(runtimeRef, manifest.sessionId)
    return readColdChildRuns(
      { phiSessionId: manifest.sessionId, reference },
      options.agentDir
    ).flatMap((run) => coldBackgroundAgentJob(manifest, run, liveIndex))
  } catch {
    logUnavailableChildRecovery(manifest)
    return []
  }
}

function isLocalKernelReference(reference: KernelRuntimeRef): reference is KernelLocalRuntimeRef {
  return reference.host.kind === 'local'
}

function coldKernelBackgroundAgentJobsForManifest(
  manifest: PhiSessionManifest,
  liveIndex: LiveRunIndex,
  options: BackgroundAgentJobListingOptions
): BackgroundAgentJob[] {
  const reference = manifest.kernelRuntimeRef
  if (!reference) return []
  try {
    const runs = isLocalKernelReference(reference)
      ? readColdKernelChildRuns(reference)
      : readColdSessionAgentRuns(manifest.sessionId, {
          agentDir: options.agentDir,
          messageCount: manifest.messageCount
        })
    return runs.flatMap((run) => coldBackgroundAgentJob(manifest, run, liveIndex))
  } catch {
    logUnavailableChildRecovery(manifest)
    return []
  }
}

function coldBackgroundAgentJobsForManifest(
  manifest: PhiSessionManifest,
  liveIndex: LiveRunIndex,
  options: BackgroundAgentJobListingOptions
): BackgroundAgentJob[] {
  if (manifest.runtimeRef) {
    return coldLegacyBackgroundAgentJobsForManifest(manifest, liveIndex, options)
  }
  if (manifest.kernelRuntimeRef) {
    return coldKernelBackgroundAgentJobsForManifest(manifest, liveIndex, options)
  }
  return []
}

export async function listBackgroundAgentJobs(
  options: BackgroundAgentJobListingOptions
): Promise<BackgroundAgentJob[]> {
  const raw = await (options.listAgentRuns?.() ?? getPhiEngine().agentRuns.list({}))
  if (!Array.isArray(raw)) throw new Error('后台 Agent 状态暂时不可用')
  const live = raw.flatMap((value) => liveBackgroundAgentJob(value, options))
  // Only a successful live listing establishes absence. Persisted records never grant control.
  const liveIndex: LiveRunIndex = {
    runIds: new Set(live.map((run) => `${run.sessionId}:${run.agentRunId}`)),
    toolCallIds: new Set(
      live.flatMap((run) => (run.toolCallId ? [`${run.sessionId}:${run.toolCallId}`] : []))
    )
  }
  const cold = listPhiSessions().flatMap((manifest) =>
    coldBackgroundAgentJobsForManifest(manifest, liveIndex, options)
  )
  const combined = [...live, ...cold].sort((left, right) =>
    right.startedAt.localeCompare(left.startedAt)
  )
  if (combined.length <= 50) return combined
  // Never evict active runs when >50 historical/cold runs exist; keep newest-first order.
  const active = combined.filter((job) => job.state === 'queued' || job.state === 'running')
  if (active.length >= 50) return active.slice(0, 50)
  const remainingSlots = 50 - active.length
  const inactive = combined
    .filter((job) => job.state !== 'queued' && job.state !== 'running')
    .slice(0, remainingSlots)
  return [...active, ...inactive].sort((left, right) =>
    right.startedAt.localeCompare(left.startedAt)
  )
}
