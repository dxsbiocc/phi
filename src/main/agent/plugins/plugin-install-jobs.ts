import type {
  InstallPackageType,
  PluginInstallAction,
  PluginInstallFailure,
  PluginInstallJob,
  PluginInstallStepCode
} from '../../../shared/pluginInstallJobTypes'

export interface PluginInstallStartInput {
  pluginId: string
  packageType?: InstallPackageType
  title: string
  version: string
  action: PluginInstallAction
}

export interface PluginInstallJobHandle {
  readonly job: PluginInstallJob
  step(code: PluginInstallStepCode, detail?: string): void
  progress(bytesDone: number, bytesTotal: number): void
  succeed(): void
  fail(failure: PluginInstallFailure): void
}

export interface PluginInstallJobsOptions {
  now?: () => Date
  /** Finished attempts retained for the panel; running attempts are never dropped. */
  maxFinished?: number
}

const DEFAULT_MAX_FINISHED = 50

/**
 * In-memory registry for Phi Plugin installations and upgrades.
 *
 * One running attempt per plugin: a second concurrent start for the same plugin
 * is rejected so the panel cannot show contradictory states. A new attempt
 * replaces the previous finished record for that plugin; durable history comes
 * from the renderer's background job history instead.
 */
function cloneJob(job: PluginInstallJob): PluginInstallJob {
  return {
    ...job,
    ...(job.entries ? { entries: job.entries.map((entry) => ({ ...entry })) } : {}),
    ...(job.progress ? { progress: { ...job.progress } } : {})
  }
}

export class PluginInstallJobs {
  private jobs: PluginInstallJob[] = []
  private sequence = 0
  private readonly now: () => Date
  private readonly maxFinished: number
  private readonly listeners = new Set<(job: PluginInstallJob) => void>()

  constructor(options: PluginInstallJobsOptions = {}) {
    this.now = options.now ?? (() => new Date())
    this.maxFinished = Math.max(1, options.maxFinished ?? DEFAULT_MAX_FINISHED)
  }

  list(): PluginInstallJob[] {
    return this.jobs.map(cloneJob)
  }

  subscribe(listener: (job: PluginInstallJob) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(job: PluginInstallJob): void {
    if (this.listeners.size === 0) return
    const snapshot = cloneJob(job)
    for (const listener of this.listeners) {
      listener(snapshot)
    }
  }

  /** Returns `undefined` when the same package is already installing or upgrading. */
  begin(input: PluginInstallStartInput): PluginInstallJobHandle | undefined {
    const targetType = input.packageType ?? 'plugin'
    const sameTarget = (job: PluginInstallJob): boolean =>
      job.pluginId === input.pluginId && (job.packageType ?? 'plugin') === targetType
    if (this.jobs.some((job) => sameTarget(job) && job.state === 'running')) {
      return undefined
    }
    this.jobs = this.jobs.filter((job) => !sameTarget(job))
    this.sequence += 1
    const job: PluginInstallJob = {
      id: `plugin-install-${this.sequence}`,
      pluginId: input.pluginId,
      ...(input.packageType ? { packageType: input.packageType } : {}),
      title: input.title,
      version: input.version,
      action: input.action,
      state: 'running',
      startedAt: this.now().toISOString()
    }
    this.jobs.unshift(job)
    this.emit(job)
    return {
      job,
      step: (code, detail) => this.recordStep(job, code, detail),
      progress: (bytesDone, bytesTotal) => this.recordProgress(job, bytesDone, bytesTotal),
      succeed: () => this.finish(job, 'succeeded'),
      fail: (failure) => this.finish(job, 'failed', failure)
    }
  }

  private recordStep(job: PluginInstallJob, code: PluginInstallStepCode, detail?: string): void {
    if (job.state !== 'running') return
    const trimmed = detail?.trim() || undefined
    let progressCleared = false
    if (code !== 'downloading' && job.progress !== undefined) {
      delete job.progress
      progressCleared = true
    }
    const entries = (job.entries ??= [])
    const last = entries[entries.length - 1]
    if (last && last.code === code) {
      if (trimmed !== undefined && last.detail !== trimmed) {
        last.detail = trimmed
        this.emit(job)
      } else if (progressCleared) {
        this.emit(job)
      }
      return
    }
    entries.push({
      code,
      at: this.now().toISOString(),
      ...(trimmed ? { detail: trimmed } : {})
    })
    this.emit(job)
  }

  private recordProgress(job: PluginInstallJob, bytesDone: number, bytesTotal: number): void {
    if (job.state !== 'running') return
    if (!Number.isFinite(bytesDone) || !Number.isFinite(bytesTotal) || bytesTotal <= 0) return
    const clampedDone = Math.max(0, Math.min(bytesTotal, bytesDone))
    if (job.progress?.bytesDone === clampedDone && job.progress.bytesTotal === bytesTotal) {
      return
    }
    job.progress = {
      bytesDone: clampedDone,
      bytesTotal
    }
    this.emit(job)
  }

  private finish(
    job: PluginInstallJob,
    state: 'succeeded' | 'failed',
    failure?: PluginInstallFailure
  ): void {
    if (job.state !== 'running') return
    delete job.progress
    job.state = state
    job.finishedAt = this.now().toISOString()
    if (failure) job.failure = failure
    const finished = this.jobs.filter((item) => item.state !== 'running')
    for (const stale of finished.slice(this.maxFinished)) {
      this.jobs = this.jobs.filter((item) => item !== stale)
    }
    this.emit(job)
  }
}

export function createPluginInstallJobs(options: PluginInstallJobsOptions = {}): PluginInstallJobs {
  return new PluginInstallJobs(options)
}
