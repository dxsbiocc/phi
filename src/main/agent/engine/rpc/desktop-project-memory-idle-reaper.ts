export const DEFAULT_PROJECT_MEMORY_IDLE_TTL_MS = 30 * 60 * 1000
export const DEFAULT_PROJECT_MEMORY_SWEEP_INTERVAL_MS = 60 * 1000
export const DEFAULT_MEMORY_JOB_TIMEOUT_MS = 10 * 60 * 1000

export const projectMemoryScopeReaperKey = (scopeId: string): string => `scope:${scopeId}`
export const projectMemoryProjectReaperKey = (projectKey: string): string => `project:${projectKey}`

export function normalizeMemoryJobTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MEMORY_JOB_TIMEOUT_MS
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

export function armUnrefTimeout(delayMs: number, callback: () => void): () => void {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return () => undefined
  const timer = setTimeout(callback, Math.floor(delayMs))
  timer.unref?.()
  return () => clearTimeout(timer)
}

export type ProjectMemorySweepTimerHandle = ReturnType<typeof setInterval>

export interface ProjectMemoryIdleTimerAdapter {
  setInterval: (callback: () => void, intervalMs: number) => ProjectMemorySweepTimerHandle
  clearInterval: (handle: ProjectMemorySweepTimerHandle) => void
}

export interface DesktopProjectMemoryIdleReaperOptions {
  idleTtlMs?: number
  sweepIntervalMs?: number
  now?: () => number
  timer?: ProjectMemoryIdleTimerAdapter
}

export interface DesktopProjectMemoryIdleEntryHooks {
  isActive?: () => boolean
  onIdle: () => void
}

export interface DesktopProjectMemoryIdleReaperStats {
  trackedCount: number
  timerActive: boolean
  idleTtlMs: number
  sweepIntervalMs: number
}

interface TrackedEntry {
  readonly key: string
  lastActivityAt: number
  activeOps: number
  isActive?: () => boolean
  onIdle: () => void
}

const DEFAULT_SWEEP_TIMER: ProjectMemoryIdleTimerAdapter = {
  setInterval(callback, intervalMs) {
    return setInterval(callback, intervalMs)
  },
  clearInterval(handle) {
    clearInterval(handle)
  }
}

function normalizeIdleTtlMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_PROJECT_MEMORY_IDLE_TTL_MS
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

function normalizeSweepIntervalMs(value: number | undefined, idleTtlMs: number): number {
  if (idleTtlMs <= 0) return 0
  if (value === undefined) {
    return Math.max(1, Math.min(DEFAULT_PROJECT_MEMORY_SWEEP_INTERVAL_MS, idleTtlMs))
  }
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

export class DesktopProjectMemoryIdleReaper {
  private idleTtlMs: number
  private sweepIntervalMs: number
  private now: () => number
  private timer: ProjectMemoryIdleTimerAdapter
  private sweepTimer: ProjectMemorySweepTimerHandle | undefined
  private readonly entries = new Map<string, TrackedEntry>()

  constructor(options: DesktopProjectMemoryIdleReaperOptions = {}) {
    this.idleTtlMs = normalizeIdleTtlMs(options.idleTtlMs)
    this.sweepIntervalMs = normalizeSweepIntervalMs(options.sweepIntervalMs, this.idleTtlMs)
    this.now = options.now ?? (() => Date.now())
    this.timer = options.timer ?? DEFAULT_SWEEP_TIMER
  }

  configure(options: DesktopProjectMemoryIdleReaperOptions = {}): void {
    this.stopTimer()
    this.idleTtlMs = normalizeIdleTtlMs(options.idleTtlMs)
    this.sweepIntervalMs = normalizeSweepIntervalMs(options.sweepIntervalMs, this.idleTtlMs)
    this.now = options.now ?? (() => Date.now())
    this.timer = options.timer ?? DEFAULT_SWEEP_TIMER
    this.ensureTimer()
  }

  track(key: string, hooks: DesktopProjectMemoryIdleEntryHooks): void {
    const existing = this.entries.get(key)
    if (existing) {
      existing.lastActivityAt = this.now()
      existing.isActive = hooks.isActive
      existing.onIdle = hooks.onIdle
    } else {
      this.entries.set(key, {
        key,
        lastActivityAt: this.now(),
        activeOps: 0,
        isActive: hooks.isActive,
        onIdle: hooks.onIdle
      })
    }
    this.ensureTimer()
  }

  touch(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    entry.lastActivityAt = this.now()
  }

  beginOperation(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    entry.activeOps += 1
    entry.lastActivityAt = this.now()
  }

  endOperation(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    if (entry.activeOps > 0) entry.activeOps -= 1
    entry.lastActivityAt = this.now()
  }

  untrack(key: string): void {
    if (!this.entries.delete(key)) return
    if (this.entries.size === 0) this.stopTimer()
  }

  sweepNow(): string[] {
    if (this.idleTtlMs <= 0 || this.entries.size === 0) {
      if (this.entries.size === 0) this.stopTimer()
      return []
    }
    const now = this.now()
    const reaped: string[] = []
    for (const entry of [...this.entries.values()]) {
      if (this.entries.get(entry.key) !== entry) continue
      if (entry.activeOps > 0 || entry.isActive?.()) {
        entry.lastActivityAt = now
        continue
      }
      if (now - entry.lastActivityAt < this.idleTtlMs) continue
      this.entries.delete(entry.key)
      reaped.push(entry.key)
      entry.onIdle()
    }
    if (this.entries.size === 0) this.stopTimer()
    return reaped
  }

  dispose(): void {
    this.stopTimer()
    this.entries.clear()
  }

  has(key: string): boolean {
    return this.entries.has(key)
  }

  lastActivityAt(key: string): number | undefined {
    return this.entries.get(key)?.lastActivityAt
  }

  activeOperationCount(key: string): number {
    return this.entries.get(key)?.activeOps ?? 0
  }

  stats(): DesktopProjectMemoryIdleReaperStats {
    return {
      trackedCount: this.entries.size,
      timerActive: this.sweepTimer !== undefined,
      idleTtlMs: this.idleTtlMs,
      sweepIntervalMs: this.sweepIntervalMs
    }
  }

  private ensureTimer(): void {
    if (this.sweepTimer !== undefined || this.entries.size === 0 || this.sweepIntervalMs <= 0) {
      return
    }
    const handle = this.timer.setInterval(() => {
      this.sweepNow()
    }, this.sweepIntervalMs)
    handle.unref?.()
    this.sweepTimer = handle
  }

  private stopTimer(): void {
    if (this.sweepTimer === undefined) return
    this.timer.clearInterval(this.sweepTimer)
    this.sweepTimer = undefined
  }
}

export interface LifecycleProjectState {
  readonly job?: { readonly owner: string }
  readonly retiring: number
}

export interface LifecycleProjectEntry<
  TValue extends LifecycleProjectState = LifecycleProjectState
> {
  readonly promise: Promise<TValue>
  value?: TValue
}

export interface LifecycleScopeEntry {
  readonly id: string
  readonly controller: AbortController
  readonly calls: { readonly size: number }
}

export interface ProjectMemoryLifecycleConfig<
  TProject extends LifecycleProjectState,
  TScope extends LifecycleScopeEntry
> {
  projects: Map<string, LifecycleProjectEntry<TProject>>
  scopes: Map<string, TScope>
  projectKeyOf: (scope: TScope) => string
  closeScope: (scopeId: string) => void
}

export interface ProjectMemoryLifecycleStats {
  scopes: number
  projects: number
  tracked: number
  timerActive: boolean
  idleTtlMs: number
  jobTimeoutMs: number
}

export class ProjectMemoryLifecycleController<
  TProject extends LifecycleProjectState,
  TScope extends LifecycleScopeEntry
> {
  private readonly reaper = new DesktopProjectMemoryIdleReaper()
  private jobTimeoutMs = DEFAULT_MEMORY_JOB_TIMEOUT_MS

  constructor(private readonly config: ProjectMemoryLifecycleConfig<TProject, TScope>) {}

  private isProjectActive(projectKey: string, entry: LifecycleProjectEntry<TProject>): boolean {
    if (this.config.projects.get(projectKey) !== entry) return false
    if (!entry.value || entry.value.job || entry.value.retiring > 0) return true
    for (const scope of this.config.scopes.values()) {
      if (this.config.projectKeyOf(scope) === projectKey) return true
    }
    return false
  }

  private isScopeActive(scope: TScope): boolean {
    if (this.config.scopes.get(scope.id) !== scope || scope.controller.signal.aborted) return false
    if (scope.calls.size > 0) return true
    return this.config.projects.get(this.config.projectKeyOf(scope))?.value?.job?.owner === scope.id
  }

  registerProject(projectKey: string, entry: LifecycleProjectEntry<TProject>): void {
    this.config.projects.set(projectKey, entry)
    this.reaper.track(projectMemoryProjectReaperKey(projectKey), {
      isActive: () => this.isProjectActive(projectKey, entry),
      onIdle: () => {
        if (
          this.config.projects.get(projectKey) === entry &&
          !this.isProjectActive(projectKey, entry)
        ) {
          this.config.projects.delete(projectKey)
        }
      }
    })
    void entry.promise.then(
      (project) => {
        if (this.config.projects.get(projectKey) === entry) entry.value = project
      },
      () => {
        if (this.config.projects.get(projectKey) !== entry) return
        this.config.projects.delete(projectKey)
        this.reaper.untrack(projectMemoryProjectReaperKey(projectKey))
      }
    )
  }

  touchProject(projectKey: string): void {
    this.reaper.touch(projectMemoryProjectReaperKey(projectKey))
  }

  untrackProject(projectKey: string): void {
    this.reaper.untrack(projectMemoryProjectReaperKey(projectKey))
  }

  beginScopeCreate(scope: TScope): void {
    const scopeKey = projectMemoryScopeReaperKey(scope.id)
    this.reaper.track(scopeKey, {
      isActive: () => this.isScopeActive(scope),
      onIdle: () => this.config.closeScope(scope.id)
    })
    this.reaper.beginOperation(scopeKey)
  }

  finishScopeCreate(scope: TScope): void {
    this.reaper.endOperation(projectMemoryScopeReaperKey(scope.id))
    this.touchScope(scope)
  }

  touchScope(scope: TScope): void {
    this.reaper.touch(projectMemoryScopeReaperKey(scope.id))
    this.reaper.touch(projectMemoryProjectReaperKey(this.config.projectKeyOf(scope)))
  }

  untrackScope(scopeId: string): void {
    this.reaper.untrack(projectMemoryScopeReaperKey(scopeId))
  }

  evictInactiveProjects(): void {
    for (const [projectKey, entry] of [...this.config.projects]) {
      if (this.isProjectActive(projectKey, entry)) continue
      this.config.projects.delete(projectKey)
      this.reaper.untrack(projectMemoryProjectReaperKey(projectKey))
    }
  }

  armJobTimeout(onTimeout: () => void): () => void {
    return armUnrefTimeout(this.jobTimeoutMs, onTimeout)
  }

  configure(options: DesktopProjectMemoryIdleReaperOptions & { jobTimeoutMs?: number } = {}): void {
    this.reaper.configure(options)
    if ('jobTimeoutMs' in options) {
      this.jobTimeoutMs = normalizeMemoryJobTimeoutMs(options.jobTimeoutMs)
    }
  }

  sweepNow(): string[] {
    return this.reaper.sweepNow()
  }

  stats(): ProjectMemoryLifecycleStats {
    const stats = this.reaper.stats()
    return {
      scopes: this.config.scopes.size,
      projects: this.config.projects.size,
      tracked: stats.trackedCount,
      timerActive: stats.timerActive,
      idleTtlMs: stats.idleTtlMs,
      jobTimeoutMs: this.jobTimeoutMs
    }
  }
}
