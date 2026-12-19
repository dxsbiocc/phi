import {
  isBatchController,
  isClusterSchedulerKind,
  type ClusterSchedulerKind,
  type RemoteHpcSettings
} from '../../../../shared/wrapperRemoteTypes'
import {
  buildDetachedLaunchCommand,
  EXIT_CODE_FILE,
  joinRemote,
  readDetachedStatus,
  signalDetachedRun,
  type RemoteJobHandle,
  type RemoteRunStatus
} from '../executor-remote'
import { parseSbatchJobId, readSlurmJobStatus, signalSlurmJob } from '../executor-slurm'
import {
  REMOTE_JOB_ID_FILE,
  REMOTE_LAUNCH_ERROR_FILE,
  RemoteLaunchRejectedError,
  verifyRemoteCancelTarget
} from '../remote-launch-claim'
import { shellQuote, type RemoteSshSession } from '../remote-ssh-session'
import { buildRemoteBatchControllerScript, type RemoteRunLayout } from './remote-config'

const CONTROLLER_SCHEDULER_FILE = '.phi-controller-scheduler'
const SAFE_CLUSTER_JOB_ID_RE = /^[A-Za-z0-9._-]{1,128}$/

/**
 * Where the Nextflow head process runs, and how Phi starts, watches and stops it. Everything
 * after the launch (log streaming, outputs, reconnecting) is the same for both.
 *
 * - `login`: `setsid` on the login node, identified by its pid (`detached_ssh`).
 * - `sbatch` / `batch`: a cluster batch job of its own (`slurm`, `pbspro`, `pbs`, `lsf`, `sge`),
 *   identified by its job id, for sites that do not allow long-lived processes on login nodes.
 */
export interface RunController {
  /** Starts the run. Throws with the reason when the host or scheduler refuses. */
  start(
    session: RemoteSshSession,
    input: {
      layout: RemoteRunLayout
      runId: string
      hpc: RemoteHpcSettings | undefined
      beforeStart?: () => void
    }
  ): Promise<{ pid?: number; jobId?: string; note?: string }>
  status(session: RemoteSshSession, handle: RemoteJobHandle): Promise<RemoteRunStatus>
  signal(session: RemoteSshSession, handle: RemoteJobHandle, signal: 'TERM' | 'KILL'): Promise<void>
}

const loginNodeController: RunController = {
  async start(session, { layout, beforeStart }) {
    beforeStart?.()
    const started = await session.exec(buildDetachedLaunchCommand(layout.runDir))
    if (started.code !== 0) throw new Error(started.stderr || started.stdout)
    const rawPid = started.stdout.trim()
    const pid = Number(rawPid)
    if (!/^[1-9][0-9]*$/.test(rawPid) || !Number.isSafeInteger(pid)) {
      throw new Error('远程启动回执没有有效 PID')
    }
    return { pid }
  },
  status: readDetachedStatus,
  signal: signalDetachedRun
}

export function parseBatchControllerJobId(
  scheduler: ClusterSchedulerKind,
  stdout: string
): string | undefined {
  if (scheduler === 'slurm') return parseSbatchJobId(stdout)
  if (scheduler === 'lsf') {
    const match = /Job\s+<([0-9]+)>/i.exec(stdout)
    return match?.[1]
  }
  if (scheduler === 'sge') {
    const match = /Your job\s+([0-9]+)/i.exec(stdout)
    if (match?.[1]) return match[1]
  }
  const firstToken = stdout.trim().split(/\s+/)[0]?.trim()
  return firstToken && SAFE_CLUSTER_JOB_ID_RE.test(firstToken) ? firstToken : undefined
}

async function readExitCodeStatus(
  session: RemoteSshSession,
  remoteRunDir: string
): Promise<RemoteRunStatus | undefined> {
  const file = joinRemote(remoteRunDir, EXIT_CODE_FILE)
  if (!(await session.exists(file))) return undefined
  const code = Number.parseInt((await session.readTextFile(file)).trim(), 10)
  if (!Number.isFinite(code)) return undefined
  return { outcome: code === 0 ? 'completed' : 'failed', exitCode: code }
}

/**
 * The exit code the launch script recorded is Nextflow's own result, so it outranks the
 * scheduler's view once the job is over (and survives the scheduler forgetting the job). Only
 * when the job died without recording one (time limit, out of memory, cancelled) does the
 * scheduler's state decide.
 */
const LSF_ACTIVE_STATES = new Set(['PEND', 'RUN', 'PROV', 'PSUSP', 'USUSP', 'SSUSP'])

async function readLsfJobStatus(
  session: RemoteSshSession,
  jobId: string,
  remoteRunDir: string
): Promise<RemoteRunStatus> {
  const query = await session.exec(`bjobs -noheader -o stat ${shellQuote(jobId)} 2>/dev/null`)
  const stat = query.stdout.trim().split(/\s+/)[0]?.toUpperCase()
  if (query.code === 0 && stat && LSF_ACTIVE_STATES.has(stat)) return { outcome: 'running' }
  const exit = await readExitCodeStatus(session, remoteRunDir)
  if (exit) return exit
  if (stat === 'DONE') return { outcome: 'completed', exitCode: 0 }
  if (stat === 'EXIT') return { outcome: 'failed', detail: 'EXIT' }
  return { outcome: 'lost', detail: stat || 'LSF job no longer visible' }
}

async function readSgeJobStatus(
  session: RemoteSshSession,
  jobId: string,
  remoteRunDir: string
): Promise<RemoteRunStatus> {
  // SGE requires `qstat -j <jobId>` (bare `qstat <jobId>` is invalid in Grid Engine).
  const query = await session.exec(`qstat -j ${shellQuote(jobId)} >/dev/null 2>&1`)
  if (query.code === 0) return { outcome: 'running' }
  return (
    (await readExitCodeStatus(session, remoteRunDir)) ?? {
      outcome: 'lost',
      detail: `sge job ${jobId} exited without exit_code`
    }
  )
}

async function readPbsJobStatus(
  session: RemoteSshSession,
  scheduler: 'pbspro' | 'pbs',
  jobId: string,
  remoteRunDir: string
): Promise<RemoteRunStatus> {
  // pbspro | pbs: prefer `qstat -f` job_state parsing to avoid false positives on job/user names.
  const query = await session.exec(`qstat -f ${shellQuote(jobId)} 2>/dev/null`)
  if (query.code === 0 && query.stdout.trim().length > 0) {
    const state = /^\s*job_state\s*=\s*([A-Z])/m.exec(query.stdout)?.[1]
    if (!state || (state !== 'C' && state !== 'F')) return { outcome: 'running' }
  }
  return (
    (await readExitCodeStatus(session, remoteRunDir)) ?? {
      outcome: 'lost',
      detail: `${scheduler} job ${jobId} exited without exit_code`
    }
  )
}

async function readBatchJobStatus(
  session: RemoteSshSession,
  scheduler: ClusterSchedulerKind,
  handle: RemoteJobHandle
): Promise<RemoteRunStatus> {
  if (scheduler === 'slurm') {
    const slurm = await readSlurmJobStatus(session, handle.jobId)
    if (slurm.outcome === 'running') return slurm
    return (await readExitCodeStatus(session, handle.remoteRunDir)) ?? slurm
  }
  const jobId = handle.jobId
  if (!jobId || !SAFE_CLUSTER_JOB_ID_RE.test(jobId)) {
    return { outcome: 'lost', detail: `invalid ${scheduler} job id` }
  }
  if (scheduler === 'lsf') return readLsfJobStatus(session, jobId, handle.remoteRunDir)
  if (scheduler === 'sge') return readSgeJobStatus(session, jobId, handle.remoteRunDir)
  return readPbsJobStatus(session, scheduler, jobId, handle.remoteRunDir)
}

async function signalBatchJob(
  session: RemoteSshSession,
  scheduler: ClusterSchedulerKind,
  handle: RemoteJobHandle,
  signal: 'TERM' | 'KILL'
): Promise<void> {
  if (scheduler === 'slurm') {
    await signalSlurmJob(session, handle, signal)
    return
  }
  const jobId = handle.jobId
  if (!jobId) return
  if (!SAFE_CLUSTER_JOB_ID_RE.test(jobId)) {
    throw new Error(`${scheduler} 作业号无效，拒绝发送取消信号`)
  }
  await verifyRemoteCancelTarget(session, handle.remoteRunDir, handle.runId, 'sbatch', jobId)
  const cancelCmd = scheduler === 'lsf' ? `bkill ${shellQuote(jobId)}` : `qdel ${shellQuote(jobId)}`
  const cancelled = await session.exec(`${cancelCmd} 2>/dev/null`)
  if (cancelled.code !== 0) {
    throw new Error(`${scheduler} 作业 ${jobId} 未能取消，请稍后重试`)
  }
}

function submitCommandFor(scheduler: ClusterSchedulerKind, scriptPath: string): string {
  const quoted = shellQuote(scriptPath)
  if (scheduler === 'slurm') return `sbatch ${quoted}`
  if (scheduler === 'lsf') return `bsub < ${quoted}`
  return `qsub ${quoted}`
}

function createBatchController(scheduler: ClusterSchedulerKind): RunController {
  return {
    async start(session, { layout, runId, hpc, beforeStart }) {
      const effectiveHpc: RemoteHpcSettings = hpc ?? {
        scheduler,
        controller: scheduler === 'slurm' ? 'sbatch' : 'batch'
      }
      const { fileName, script } = buildRemoteBatchControllerScript({
        layout,
        runId,
        hpc: effectiveHpc,
        scheduler
      })
      const scriptPath = joinRemote(layout.runDir, fileName)
      await session.writeTextFile(scriptPath, script)
      if (scheduler !== 'slurm') {
        await session.writeTextFile(
          joinRemote(layout.runDir, CONTROLLER_SCHEDULER_FILE),
          `${scheduler}\n`
        )
      }
      beforeStart?.()
      const result = await session.exec(submitCommandFor(scheduler, scriptPath))
      if (result.code !== 0) {
        const prefix =
          scheduler === 'slurm'
            ? 'sbatch refused the job'
            : `${scheduler} refused the controller job`
        const reason = `${prefix}: ${(result.stderr || result.stdout).trim()}`
        await session.writeTextFile(
          joinRemote(layout.runDir, REMOTE_LAUNCH_ERROR_FILE),
          `${reason}\n`
        )
        throw new RemoteLaunchRejectedError(reason)
      }
      const jobId = parseBatchControllerJobId(scheduler, result.stdout)
      if (jobId === undefined) {
        const label = scheduler === 'slurm' ? 'sbatch' : scheduler
        throw new Error(`could not read the job id from ${label}'s reply: ${result.stdout.trim()}`)
      }
      await session.writeTextFile(joinRemote(layout.runDir, REMOTE_JOB_ID_FILE), `${jobId}\n`)
      const label = scheduler === 'slurm' ? 'Slurm' : scheduler
      return {
        jobId,
        note: `Submitted ${label} controller job ${jobId}; Nextflow starts when the scheduler has room for it.`
      }
    },
    status: (session, handle) => readBatchJobStatus(session, scheduler, handle),
    signal: (session, handle, signal) => signalBatchJob(session, scheduler, handle, signal)
  }
}

const slurmBatchController = createBatchController('slurm')

async function resolveHandleScheduler(
  session: RemoteSshSession,
  handle: RemoteJobHandle
): Promise<ClusterSchedulerKind> {
  if (handle.scheduler) return handle.scheduler
  const file = joinRemote(handle.remoteRunDir, CONTROLLER_SCHEDULER_FILE)
  if (await session.exists(file)) {
    const raw = (await session.readTextFile(file)).trim()
    if (isClusterSchedulerKind(raw)) return raw
  }
  return 'slurm'
}

const dynamicBatchHandleController: RunController = {
  start: slurmBatchController.start,
  async status(session, handle) {
    const scheduler = await resolveHandleScheduler(session, handle)
    return readBatchJobStatus(session, scheduler, handle)
  },
  async signal(session, handle, signal) {
    const scheduler = await resolveHandleScheduler(session, handle)
    return signalBatchJob(session, scheduler, handle, signal)
  }
}

export function controllerFor(hpc: RemoteHpcSettings | undefined): RunController {
  if (hpc?.controller === 'sbatch' && hpc.scheduler !== 'slurm') {
    throw new Error('sbatch 控制方式必须使用 Slurm 调度')
  }
  if (hpc?.controller === 'batch' && (!hpc.scheduler || hpc.scheduler === 'local')) {
    throw new Error('集群作业控制方式必须使用集群调度器')
  }
  if (!isBatchController(hpc?.controller)) return loginNodeController
  const scheduler = hpc!.scheduler as ClusterSchedulerKind
  return scheduler === 'slurm' ? slurmBatchController : createBatchController(scheduler)
}

/** A run already launched is watched the way it was launched, whatever the setting says now. */
export function controllerForHandle(handle: RemoteJobHandle): RunController {
  if (handle.jobId === undefined) return loginNodeController
  if (handle.scheduler) return createBatchController(handle.scheduler)
  return dynamicBatchHandleController
}
