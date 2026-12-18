import type { RemoteContainerRuntime } from '../../../../shared/wrapperRemoteTypes'
import { resolveRemoteHpcToolPaths } from '../../remote-tool-resolution'
import type { ResolvedRemoteTarget } from '../remote-connection-resolver'
import type { WrapperExecutionProfile } from './executor'
import { assertJobControlActive } from './job-helpers'
import type { WrapperJobControl } from './job-types'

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
