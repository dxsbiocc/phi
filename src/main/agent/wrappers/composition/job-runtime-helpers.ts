import type { RemoteContainerRuntime } from '../../../../shared/wrapperRemoteTypes'
import { resolveRemoteHpcToolPaths } from '../../remote-tool-resolution'
import type { ResolvedRemoteTarget } from '../remote-connection-resolver'
import type { WrapperExecutionProfile } from './executor'
import { assertJobControlActive } from './job-helpers'
import type { WrapperJobControl } from './job-types'
import { configuredHostNextflow, type NextflowLaunchContext } from './nextflow-launch'

function hasWindowsDrivePathValue(value: unknown): boolean {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')
  }
  if (Array.isArray(value)) return value.some((item) => hasWindowsDrivePathValue(item))
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((item) =>
      hasWindowsDrivePathValue(item)
    )
  }
  return false
}

function isRemotePosixPath(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.startsWith('/') || trimmed.startsWith('~/')
}

function hasNonRemoteInputPath(
  overrides: Record<string, unknown>,
  inputParamKeys: readonly string[] | undefined
): boolean {
  if (hasWindowsDrivePathValue(overrides)) return true
  if (!inputParamKeys || inputParamKeys.length === 0) return false
  for (const key of inputParamKeys) {
    const val = overrides[key]
    if (typeof val === 'string' && val.trim() && !isRemotePosixPath(val)) return true
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim() && !isRemotePosixPath(item)) return true
      }
    }
  }
  return false
}

export type WindowsLocalFallbackDecision =
  | { kind: 'proceed_local' }
  | { kind: 'auto_remote'; resolved: ResolvedRemoteTarget; reason: string }
  | { kind: 'blocked'; error: string }

/**
 * On Windows without a configured host Nextflow, automatically routes compatible
 * runs to a bound remote Linux server when available, or fails fast with actionable
 * fallback guidance so the agent automatically handles the task via local tools/scripts.
 */
export function resolveWindowsLocalFallback(input: {
  explicitTarget?: 'local' | 'remote'
  overrides: Record<string, unknown>
  inputParamKeys?: readonly string[]
  originSessionId?: string
  nextflowLaunch?: Pick<NextflowLaunchContext, 'platform' | 'hostNextflowPath'>
  resolveRemote?: (request: {
    originSessionId?: string
  }) => ResolvedRemoteTarget | { reason: string }
}): WindowsLocalFallbackDecision {
  const isWindowsHost =
    input.nextflowLaunch?.platform !== undefined
      ? input.nextflowLaunch.platform === 'win32-x64'
      : process.platform === 'win32'
  if (!isWindowsHost) return { kind: 'proceed_local' }
  const hasHostNextflow = Boolean(
    (input.nextflowLaunch?.hostNextflowPath ?? configuredHostNextflow)()
  )
  if (hasHostNextflow) return { kind: 'proceed_local' }
  const candidate =
    input.explicitTarget !== 'local' && input.resolveRemote
      ? input.resolveRemote({ originSessionId: input.originSessionId })
      : undefined
  const remoteAvailable = candidate !== undefined && !('reason' in candidate)
  if (remoteAvailable && !hasNonRemoteInputPath(input.overrides, input.inputParamKeys)) {
    return {
      kind: 'auto_remote',
      resolved: candidate,
      reason: 'Windows 本机未配置 Nextflow，已自动切换至项目绑定的远程 Linux 服务器执行。'
    }
  }
  return {
    kind: 'blocked',
    error:
      '[WINDOWS_LOCAL_NEXTFLOW_UNAVAILABLE] Local Nextflow wrapper execution is unavailable on Windows without a configured host Nextflow. ' +
      '[Agent recovery guidance] Do not retry local `wrapper_run` or stall on Nextflow setup. ' +
      (remoteAvailable
        ? 'A remote Linux server is configured for this project, so either re-run with `target: "remote"` using server-side paths, or automatically complete the task locally using Python/R/CLI scripts.'
        : 'No remote Linux server is configured; return `status: "blocked"` with code `windows_local_nextflow_unavailable` so the main agent automatically completes the task via local Python/R/CLI tools or scripts.')
  }
}

export function applyRemoteRuntimeProfile(
  resolved: ResolvedRemoteTarget | undefined,
  profile: WrapperExecutionProfile,
  agentDir: string
): ResolvedRemoteTarget | undefined {
  if (!resolved || resolved.target.hpc?.runtime === profile) return resolved
  const currentHpc = resolved.target.hpc ?? { scheduler: 'local' as const }
  const switchingRuntime = Boolean(currentHpc.runtime && currentHpc.runtime !== profile)
  const nextHpc = {
    ...currentHpc,
    runtime: profile as RemoteContainerRuntime,
    ...(switchingRuntime ? { containerRuntimeBin: undefined } : {})
  }
  return {
    ...resolved,
    target: {
      ...resolved.target,
      hpc: resolveRemoteHpcToolPaths(nextHpc, resolved.hostProfileId, agentDir)
    }
  }
}

export async function raceJobWaitWithTimeout<T>(
  finished: Promise<T>,
  timeoutMs: number,
  control?: WrapperJobControl
): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(0, timeoutMs))
  })
  let rejectAbort: ((error: unknown) => void) | undefined
  const onAbort = (): void => rejectAbort?.(control?.signal?.reason)
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject
  })
  control?.signal?.addEventListener('abort', onAbort, { once: true })
  if (control?.signal?.aborted) onAbort()
  try {
    const outcome = await Promise.race([finished, timeout, aborted])
    assertJobControlActive(control)
    return outcome
  } finally {
    if (timer) clearTimeout(timer)
    control?.signal?.removeEventListener('abort', onAbort)
  }
}

export function buildWrapperJobSummaries<
  TRun extends {
    runId: string
    wrapper: { canonicalId: string }
    state: string
    startedAt?: string
    createdAt: string
    origin?: string
  }
>(
  runs: readonly TRun[],
  liveRun: (runId: string) => TRun | undefined,
  elapsedSeconds: (run: TRun) => number,
  limit: number,
  ownsRun?: (runId: string) => boolean
): Array<{
  runId: string
  wrapperId: string
  state: TRun['state']
  startedAt?: string
  elapsedSeconds: number
}> {
  return runs
    .filter((run) => run.origin === 'composition' && (!ownsRun || ownsRun(run.runId)))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, Math.max(1, limit))
    .map((stored) => {
      const run = liveRun(stored.runId) ?? stored
      return {
        runId: run.runId,
        wrapperId: run.wrapper.canonicalId,
        state: run.state,
        ...(run.startedAt ? { startedAt: run.startedAt } : {}),
        elapsedSeconds: elapsedSeconds(run)
      }
    })
}

export function shutdownLiveWrapperJobs<
  TJob extends {
    finalized: boolean
    remote: boolean
    run: { runId: string }
    proc: { detach?: () => void; cancel: () => void }
  }
>(live: Map<string, TJob>, finishLocalCancel: (job: TJob) => void): void {
  for (const job of [...live.values()]) {
    if (job.finalized) continue
    job.finalized = true
    if (job.remote && job.proc.detach) {
      job.proc.detach()
      live.delete(job.run.runId)
      continue
    }
    job.proc.cancel()
    try {
      finishLocalCancel(job)
    } catch {
      // Best effort: startup reconciliation marks anything left over as lost.
    }
    live.delete(job.run.runId)
  }
}

export function hasActiveWrapperJobForOrigin<
  TJob extends { finalized: boolean; run: { originSessionId?: string } }
>(jobs: Iterable<TJob>, matchesOriginSession: (originSessionId: string) => boolean): boolean {
  for (const job of jobs) {
    if (
      !job.finalized &&
      job.run.originSessionId &&
      matchesOriginSession(job.run.originSessionId)
    ) {
      return true
    }
  }
  return false
}

export function matchesWrapperCancelScope(
  run: { originSessionId?: string; originAgentRunId?: string },
  origin: string | undefined,
  agentRunId: string | undefined,
  matchesOriginSession?: (originSessionId: string) => boolean
): boolean {
  const sessionOk = matchesOriginSession
    ? Boolean(run.originSessionId && matchesOriginSession(run.originSessionId))
    : !origin || run.originSessionId === origin
  return sessionOk && (!agentRunId || run.originAgentRunId === agentRunId)
}

import { redactSensitiveText } from '../../redaction'

const MAX_REPORTED_RUN_IDS = 2048

export function rememberReportedTerminalRun(reported: Set<string>, runId: string): void {
  reported.delete(runId)
  reported.add(runId)
  if (reported.size > MAX_REPORTED_RUN_IDS) {
    const oldest = reported.values().next().value
    if (oldest !== undefined) reported.delete(oldest)
  }
}

export function buildLiveWrapperJobStatus<
  TRun extends {
    runId: string
    wrapper: { canonicalId: string }
    state: string
    profile: string
    targetReason?: string
    outDir: string
    startedAt?: string
    researchQc?: unknown
    researchQcExpected?: boolean
  },
  TStatus
>(
  job: {
    run: TRun
    startedMs: number
    tracker: { snapshot: () => unknown; tail: (maxChars?: number) => string }
  },
  isQcGated: (run: TRun) => boolean,
  logTailChars: number,
  remoteField: (run: TRun) => Record<string, unknown>
): TStatus {
  return {
    runId: job.run.runId,
    wrapperId: job.run.wrapper.canonicalId,
    state: job.run.state,
    profile: job.run.profile,
    ...(job.run.targetReason ? { targetReason: job.run.targetReason } : {}),
    outDir: job.run.outDir,
    startedAt: job.run.startedAt,
    elapsedSeconds: Math.max(0, Math.round((Date.now() - job.startedMs) / 1000)),
    progress: job.tracker.snapshot(),
    logTail: isQcGated(job.run) ? '' : redactSensitiveText(job.tracker.tail(logTailChars)),
    ...(job.run.researchQc ? { researchQc: job.run.researchQc } : {}),
    ...(job.run.researchQcExpected ? { researchQcExpected: true } : {}),
    ...remoteField(job.run)
  } as TStatus
}
