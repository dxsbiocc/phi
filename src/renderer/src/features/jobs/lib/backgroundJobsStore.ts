import { jobsCopy } from './jobsCopy'

import type { OlderKernelWaitJob } from '../../../../../shared/olderKernelWaitJobTypes'
import type { ResourceUninstallJob } from '../../../../../shared/resourceUninstallJobTypes'
import { sharedWallClockTicker, type WallClockTicker } from '../../../lib/wallClockTicker'
import type { AgentEventSummary } from '../../../types'
import { BackgroundJobHistory, backgroundJobHistoryStorage } from './backgroundJobHistory'
import {
  selectBackgroundJobs,
  type LiveBackgroundJob,
  type UnifiedBackgroundJob
} from './backgroundJobs'
import { applyPlanRunEventToActiveMap, type ActivePlanRunRecord } from './sessionBackgroundActivity'

import {
  POLL_SOURCES,
  SOURCE_READERS,
  needsFastPoll,
  type BackgroundJobsData,
  type PollSource
} from './backgroundJobSources'

export type { BackgroundJobsData } from './backgroundJobSources'

const REFRESH_MS = 2000
const RECONCILE_MS = 5 * 60_000
const PENDING_AGENT_START_TTL_MS = 60_000
const PENDING_AGENT_START_UNNAMED_TTL_MS = 10_000
const UNNAMED_PENDING_AGENT_KEY = '__unnamed__'
const MAX_WRAPPER_DELTA_BATCH = 64
const EMPTY_ACTIVE_PLAN_RUNS: ReadonlyMap<string, ActivePlanRunRecord> = new Map()
const AGENT_JOB_EVENT_TYPES = new Set([
  'agent_execution_started',
  'agent_execution_background',
  'agent_execution_completed',
  'plan_run_updated',
  'plan_run_finished'
])
const RELEVANT_BACKGROUND_JOB_EVENT_TYPES = new Set([
  ...AGENT_JOB_EVENT_TYPES,
  'agent_execution_step',
  'shell_job_started',
  'shell_job_finished',
  'tool_execution_end',
  'agent_end'
])

type JobLists = { active: UnifiedBackgroundJob[]; recent: UnifiedBackgroundJob[] }
export type BackgroundJobsSnapshot = {
  data: BackgroundJobsData
  activePlanRuns: ReadonlyMap<string, ActivePlanRunRecord>
  jobs: JobLists
  loaded: boolean
  error: string
  nowMs: number
}

const EMPTY: BackgroundJobsData = {
  agentJobs: [],
  shellJobs: [],
  wrapperRuns: [],
  environmentBuilds: [],
  connectorJobs: [],
  uploadJobs: [],
  jupyterJobs: [],
  notebookAiJobs: [],
  pluginInstallJobs: [],
  resourceUninstallJobs: [],
  olderKernelWaitJobs: []
}

function upsertBy<T>(current: T[], next: T, same: (item: T) => boolean): T[] {
  const index = current.findIndex(same)
  if (index === -1) return [next, ...current]
  if (sameRecord(current[index], next)) return current
  const copy = current.slice()
  copy[index] = next
  return copy
}

function capFinishedJobs<T>(items: T[], isActive: (item: T) => boolean, maxFinished = 50): T[] {
  let finishedCount = 0
  let exceeds = false
  for (let i = 0; i < items.length; i += 1) {
    if (!isActive(items[i]!)) {
      finishedCount += 1
      if (finishedCount > maxFinished) {
        exceeds = true
        break
      }
    }
  }
  if (!exceeds) return items
  const capped: T[] = []
  let keptFinished = 0
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    if (isActive(item)) {
      capped.push(item)
    } else if (keptFinished < maxFinished) {
      keptFinished += 1
      capped.push(item)
    }
  }
  return capped
}

// IPC job DTOs are serializable records. Structural zero-allocation equality
// short-circuits on the first mismatch without allocating JSON strings every 2s.
function sameRecord(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!sameRecord(left[index], right[index])) return false
    }
    return true
  }
  const leftObj = left as Record<string, unknown>
  const rightObj = right as Record<string, unknown>
  const leftKeys = Object.keys(leftObj)
  const rightKeys = Object.keys(rightObj)
  if (leftKeys.length !== rightKeys.length) return false
  for (let index = 0; index < leftKeys.length; index += 1) {
    const key = leftKeys[index]
    if (!Object.hasOwn(rightObj, key)) return false
    if (!sameRecord(leftObj[key], rightObj[key])) return false
  }
  return true
}

function sameList<T>(left: readonly T[], right: readonly T[]): boolean {
  return (
    left === right ||
    (left.length === right.length && left.every((item, index) => sameRecord(item, right[index])))
  )
}

const SYNTHETIC_SHELL_JOB_PREFIXES = ['proc:', 'container:', 'fg:'] as const

function isSyntheticShellJobId(jobId: string): boolean {
  return SYNTHETIC_SHELL_JOB_PREFIXES.some((prefix) => jobId.startsWith(prefix))
}

function synthesizeVanishedShellJobs(
  previousActive: readonly UnifiedBackgroundJob[],
  nextLive: { active: readonly LiveBackgroundJob[]; recent: readonly LiveBackgroundJob[] },
  nowIso: string
): LiveBackgroundJob[] {
  let nextKeys: Set<string> | undefined
  const vanished: LiveBackgroundJob[] = []
  for (const item of previousActive) {
    if (item.kind !== 'shell' || !isSyntheticShellJobId(item.run.jobId)) {
      continue
    }
    if (!nextKeys) {
      nextKeys = new Set<string>()
      for (const next of nextLive.active) nextKeys.add(next.key)
      for (const next of nextLive.recent) nextKeys.add(next.key)
    }
    if (nextKeys.has(item.key)) continue
    vanished.push({
      ...item,
      active: false,
      timestamp: nowIso,
      run: {
        ...item.run,
        state: 'completed',
        completedAt: nowIso
      }
    })
  }
  return vanished
}

function liveJobs(data: BackgroundJobsData): ReturnType<typeof selectBackgroundJobs> {
  return selectBackgroundJobs(
    data.agentJobs,
    data.wrapperRuns,
    { maxRecent: Number.MAX_SAFE_INTEGER },
    data.shellJobs,
    data.environmentBuilds,
    data.connectorJobs,
    data.uploadJobs,
    data.jupyterJobs,
    data.notebookAiJobs,
    data.pluginInstallJobs,
    data.resourceUninstallJobs,
    data.olderKernelWaitJobs
  )
}

export type BackgroundJobsStoreOptions = {
  ticker?: WallClockTicker
  getApi?: () => Window['api'] | undefined
  setInterval?: (callback: () => void, delayMs: number) => ReturnType<typeof globalThis.setInterval>
  clearInterval?: (handle: ReturnType<typeof globalThis.setInterval>) => void
}

/** Retained by the app even when the panel is closed; each source reconciles independently. */
export class BackgroundJobsStore {
  private readonly history = new BackgroundJobHistory(backgroundJobHistoryStorage())
  private readonly ticker: WallClockTicker
  private readonly getApi: () => Window['api'] | undefined
  private readonly setIntervalFn: NonNullable<BackgroundJobsStoreOptions['setInterval']>
  private readonly clearIntervalFn: NonNullable<BackgroundJobsStoreOptions['clearInterval']>
  private historyHydration: Promise<void> | undefined
  private historyReady = false
  private writingHistory = false
  private persistedHistory: string | null = null
  private desiredHistory: string | null = null
  private state: BackgroundJobsSnapshot
  private readonly listeners = new Set<() => void>()
  private readonly dataListeners = new Set<() => void>()
  private references = 0
  private timer: ReturnType<typeof globalThis.setInterval> | undefined
  private unsubscribeVisibility: (() => void) | undefined
  private unsubscribeTick: (() => void) | undefined
  private readonly flights = new Map<PollSource, Promise<void>>()
  private readonly dirtySources = new Set<PollSource>()
  private readonly failedSources = new Set<PollSource>()
  private wrapperRunsLoaded = false
  private readonly sourceRevisions = new Map<PollSource, number>()
  private readonly dirtyWrapperIds = new Set<string>()
  private readonly pendingAgentStarts = new Map<string, number>()
  private lastReconciledAt = 0
  private generation = 0
  private unsubscribes: Array<(() => void) | undefined> | undefined

  constructor(options: BackgroundJobsStoreOptions = {}) {
    this.ticker = options.ticker ?? sharedWallClockTicker
    this.getApi = options.getApi ?? (() => (typeof window === 'undefined' ? undefined : window.api))
    this.setIntervalFn =
      options.setInterval ?? ((callback, delayMs) => globalThis.setInterval(callback, delayMs))
    this.clearIntervalFn = options.clearInterval ?? ((handle) => globalThis.clearInterval(handle))
    this.state = {
      data: EMPTY,
      activePlanRuns: EMPTY_ACTIVE_PLAN_RUNS,
      jobs: this.history.select({ active: [], recent: [] }),
      loaded: false,
      error: '',
      nowMs: this.ticker.now()
    }
  }

  getSnapshot = (): BackgroundJobsSnapshot => this.state

  retain = (): (() => void) => {
    this.references += 1
    if (this.references === 1) {
      this.generation += 1
      this.resetSourceFlights()
      if (this.state.jobs.active.length > 0) {
        this.state = { ...this.state, nowMs: this.ticker.now() }
      }
      this.syncTickSubscription()
      this.lastReconciledAt = this.ticker.now()
      void this.refresh()
      this.timer = this.setIntervalFn(() => this.poll(), REFRESH_MS)
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        const onVisibilityChange = (): void => {
          if (document.visibilityState === 'visible') this.poll()
        }
        document.addEventListener('visibilitychange', onVisibilityChange)
        this.unsubscribeVisibility = () => {
          document.removeEventListener('visibilitychange', onVisibilityChange)
        }
      }
    }
    let released = false
    return () => {
      if (released) return
      released = true
      this.references -= 1
      if (this.references !== 0) return
      this.generation += 1
      this.resetSourceFlights()
      if (this.timer !== undefined) {
        this.clearIntervalFn(this.timer)
        this.timer = undefined
      }
      this.unsubscribeVisibility?.()
      this.unsubscribeVisibility = undefined
      this.syncTickSubscription()
      for (const unsubscribe of this.unsubscribes ?? []) unsubscribe?.()
      this.unsubscribes = undefined
    }
  }

  private resetSourceFlights(): void {
    this.flights.clear()
    this.dirtySources.clear()
    this.dirtyWrapperIds.clear()
    this.failedSources.clear()
    this.wrapperRunsLoaded = false
    this.sourceRevisions.clear()
    this.pendingAgentStarts.clear()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    const release = this.retain()
    this.syncTickSubscription()
    return () => {
      this.listeners.delete(listener)
      release()
      this.syncTickSubscription()
    }
  }

  /**
   * Subscribes only to structural job data/status changes, never 1Hz wall-clock
   * elapsed-time ticks. Keeps toolbar badges, tabs, and sidebars idle while the
   * Background Jobs panel is closed or ticking.
   */
  subscribeData = (listener: () => void): (() => void) => {
    this.dataListeners.add(listener)
    const release = this.retain()
    return () => {
      this.dataListeners.delete(listener)
      release()
    }
  }

  setError = (error: string): void => {
    this.state = { ...this.state, error }
    this.emit()
  }

  upsertResourceUninstall = (job: ResourceUninstallJob): void => {
    const next = upsertBy(
      this.state.data.resourceUninstallJobs,
      job,
      (item) => item.targetKind === job.targetKind && item.targetId === job.targetId
    )
    this.publish({
      ...this.state.data,
      resourceUninstallJobs: capFinishedJobs(next, (item) => item.state === 'running')
    })
  }

  upsertOlderKernelWaitJob = (job: OlderKernelWaitJob): void => {
    const next = upsertBy(
      this.state.data.olderKernelWaitJobs,
      job,
      (item) => item.sessionId === job.sessionId
    )
    this.publish({
      ...this.state.data,
      olderKernelWaitJobs: capFinishedJobs(
        next,
        (item) => item.state === 'waiting' || item.state === 'resuming'
      )
    })
  }

  clearCompleted = (): void => {
    this.history.clearCompleted(liveJobs(this.state.data).recent)
    this.publish(this.state.data)
  }

  refresh = async (): Promise<void> => {
    const generation = this.generation
    const api = this.getApi()
    if (typeof api?.listAgentJobs !== 'function') {
      this.state = { ...this.state, error: jobsCopy.restartPhiToViewBackgroundJobs, loaded: true }
      this.emit()
      return
    }
    if (this.references > 0) this.attachEvents(api)
    // Subscribe before hydrating or querying: a job can start during disk/IPC work.
    await Promise.all([
      this.hydrateHistory(),
      ...POLL_SOURCES.map((source) => this.requestSource(source))
    ])
    if (generation === this.generation && !this.state.loaded) {
      this.state = { ...this.state, loaded: true }
      this.emit()
    }
  }

  /** Wrapper catalogue and Jobs tray share a single authoritative list. */
  refreshWrapperRuns = async (force = true): Promise<void> => {
    const generation = this.generation
    if (force || !this.wrapperRunsLoaded) {
      await (force
        ? this.requestSource('wrapperRuns')
        : (this.flights.get('wrapperRuns') ?? this.requestSource('wrapperRuns')))
      if (generation === this.generation && this.failedSources.has('wrapperRuns')) {
        throw new Error(jobsCopy.someJobStatusesAreTemporarilyUnavailableTheyWillRetryAutomatically)
      }
    }
  }

  private shouldPollSource(source: PollSource, api: Window['api'], reconcile: boolean): boolean {
    if (this.flights.has(source) && !reconcile) return false
    return (
      reconcile ||
      this.failedSources.has(source) ||
      needsFastPoll(source, api, this.state.data) ||
      (source === 'agentJobs' && this.hasPendingAgentStarts())
    )
  }

  private poll(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    const api = this.getApi()
    if (typeof api?.listAgentJobs !== 'function') return
    if (!this.unsubscribes || (!this.state.loaded && this.flights.size === 0)) {
      // On a retained store, retry bootstrap after IPC availability changes.
      if (this.flights.size === 0) void this.refresh()
      return
    }
    if (!this.historyReady) void this.hydrateHistory()
    const reconcile = this.reconciliationDue()
    for (const source of POLL_SOURCES) {
      if (this.shouldPollSource(source, api, reconcile)) void this.requestSource(source)
    }
  }

  private hasPendingAgentStarts(): boolean {
    if (this.pendingAgentStarts.size === 0) return false
    const now = this.ticker.now()
    for (const [key, startedAt] of this.pendingAgentStarts) {
      const ttl =
        key === UNNAMED_PENDING_AGENT_KEY
          ? PENDING_AGENT_START_UNNAMED_TTL_MS
          : PENDING_AGENT_START_TTL_MS
      if (now < startedAt || now - startedAt >= ttl) {
        this.pendingAgentStarts.delete(key)
      }
    }
    return this.pendingAgentStarts.size > 0
  }

  private reconciliationDue(): boolean {
    const now = this.ticker.now()
    if (now >= this.lastReconciledAt && now - this.lastReconciledAt < RECONCILE_MS) return false
    this.lastReconciledAt = now
    return true
  }

  private invalidate(source: PollSource): void {
    this.sourceRevisions.set(source, (this.sourceRevisions.get(source) ?? 0) + 1)
  }

  private requestSource(source: PollSource): Promise<void> {
    this.dirtySources.add(source)
    return this.startSourceFlight(source)
  }

  private startSourceFlight(source: PollSource): Promise<void> {
    const existing = this.flights.get(source)
    if (existing) return existing
    const generation = this.generation
    const flight = Promise.resolve()
      .then(() => this.drainSource(source, generation))
      .finally(() => {
        if (this.flights.get(source) !== flight) return
        this.flights.delete(source)
        // A synchronous subscriber can invalidate just as the previous drain finishes.
        if (
          this.dirtySources.has(source) ||
          (source === 'wrapperRuns' && this.dirtyWrapperIds.size)
        ) {
          void this.startSourceFlight(source)
        }
      })
    this.flights.set(source, flight)
    return flight
  }

  private async drainSource(source: PollSource, generation: number): Promise<void> {
    while (generation === this.generation) {
      const full = this.dirtySources.delete(source)
      const wrapperIds = source === 'wrapperRuns' ? this.takeWrapperIds(full) : []
      if (!full && wrapperIds.length === 0) return
      const api = this.getApi()
      if (!api) {
        this.reportSourceResult(source, false)
        return
      }
      try {
        const applied = full
          ? await this.readFullSource(source, api, generation)
          : await this.readWrapperChanges(wrapperIds, api, generation)
        if (applied && generation === this.generation) this.reportSourceResult(source, true)
      } catch {
        if (generation !== this.generation) return
        // Keep last-known records. The next fast poll recovers a failed delta/list.
        this.reportSourceResult(source, false)
      }
    }
  }

  private takeWrapperIds(full: boolean): string[] {
    if (full) {
      this.dirtyWrapperIds.clear()
      return []
    }
    const batch: string[] = []
    for (const id of this.dirtyWrapperIds) {
      this.dirtyWrapperIds.delete(id)
      batch.push(id)
      if (batch.length >= MAX_WRAPPER_DELTA_BATCH) break
    }
    return batch
  }

  private async readFullSource(
    source: PollSource,
    api: Window['api'],
    generation: number
  ): Promise<boolean> {
    const revision = this.sourceRevisions.get(source) ?? 0
    const next = await SOURCE_READERS[source](api)
    if (generation !== this.generation) return false
    if ((this.sourceRevisions.get(source) ?? 0) !== revision) {
      // A pushed update/invalidation is newer than this query. Reconcile again
      // instead of applying an older snapshot over it (including on initial load).
      this.dirtySources.add(source)
      return false
    }
    if (source === 'wrapperRuns') this.wrapperRunsLoaded = true
    this.replaceSource(source, next)
    return true
  }

  private async readWrapperChanges(
    wrapperIds: string[],
    api: Window['api'],
    generation: number
  ): Promise<boolean> {
    // Re-read only changed persistent records for ordinary progress/status updates.
    const next = await Promise.all(wrapperIds.map((id) => api.getWrapperRun(id)))
    if (generation !== this.generation) return false
    let runs = this.state.data.wrapperRuns
    for (const [index, id] of wrapperIds.entries()) {
      // Only a newer write to this specific run invalidates its read. Other
      // run notifications are queued for the next batch and cannot starve it.
      if (this.dirtyWrapperIds.has(id)) continue
      const run = next[index]
      runs = run
        ? upsertBy(runs, run, (item) => item.runId === id)
        : runs.filter((item) => item.runId !== id)
    }
    this.replaceSource('wrapperRuns', runs)
    return true
  }

  private reportSourceResult(source: PollSource, success: boolean): void {
    if (success) this.failedSources.delete(source)
    else this.failedSources.add(source)
    const error = this.failedSources.size
      ? jobsCopy.someJobStatusesAreTemporarilyUnavailableTheyWillRetryAutomatically
      : ''
    if (this.state.error !== error) {
      this.state = { ...this.state, error }
      this.emit()
    }
  }

  private replaceSource<S extends PollSource>(source: S, next: BackgroundJobsData[S]): void {
    if (source === 'agentJobs' && this.pendingAgentStarts.size > 0) {
      const jobs = next as BackgroundJobsData['agentJobs']
      for (const job of jobs) {
        if (job.toolCallId) this.pendingAgentStarts.delete(job.toolCallId)
      }
      if (
        this.pendingAgentStarts.has(UNNAMED_PENDING_AGENT_KEY) &&
        jobs.some((job) => job.state === 'queued' || job.state === 'running')
      ) {
        this.pendingAgentStarts.delete(UNNAMED_PENDING_AGENT_KEY)
      }
    }
    if (sameList<unknown>(this.state.data[source], next)) return
    this.publish({ ...this.state.data, [source]: next })
  }

  private patchSource<S extends PollSource>(source: S, next: BackgroundJobsData[S]): void {
    this.invalidate(source)
    this.replaceSource(source, next)
  }

  private syncTickSubscription(): void {
    const shouldTick = this.listeners.size > 0 && this.state.jobs.active.length > 0
    if (shouldTick && !this.unsubscribeTick) {
      this.unsubscribeTick = this.ticker.subscribe(
        (nowMs) => {
          if (this.listeners.size === 0 || this.state.jobs.active.length === 0) return
          this.state = { ...this.state, nowMs }
          this.emitTick()
        },
        { syncImmediately: false }
      )
    } else if (!shouldTick && this.unsubscribeTick) {
      this.unsubscribeTick()
      this.unsubscribeTick = undefined
    }
  }

  private publish(data: BackgroundJobsData): void {
    const nowMs = this.ticker.now()
    const live = liveJobs(data)
    const vanished = synthesizeVanishedShellJobs(
      this.state.jobs.active,
      live,
      new Date(nowMs).toISOString()
    )
    this.persistHistory(this.history.observeLive(live, vanished))
    this.state = {
      ...this.state,
      data,
      jobs: this.history.select(live),
      nowMs
    }
    this.syncTickSubscription()
    this.emit()
  }

  private hydrateHistory(): Promise<void> {
    this.historyHydration ??= (async () => {
      const api = this.getApi()
      if (typeof api?.readBackgroundJobHistory === 'function') {
        try {
          const serialized = await api.readBackgroundJobHistory()
          if (serialized) this.history.mergeSerialized(serialized)
          this.persistedHistory = serialized
        } catch {
          // Retry on the next refresh without overwriting a history we could not read.
          this.historyHydration = undefined
          return
        }
      }
      this.historyReady = true
      this.state = {
        ...this.state,
        jobs: this.history.select(liveJobs(this.state.data))
      }
      this.syncTickSubscription()
      this.emit()
      this.persistHistory()
    })()
    return this.historyHydration
  }

  private persistHistory(observed?: string): void {
    const api = this.getApi()
    if (!this.historyReady || typeof api?.writeBackgroundJobHistory !== 'function') return
    const serialized = observed ?? this.history.serialize()
    this.desiredHistory = serialized
    if (!this.writingHistory && serialized === this.persistedHistory) {
      this.desiredHistory = null
      return
    }
    if (this.writingHistory) return
    this.writingHistory = true
    void this.drainHistoryWrites()
  }

  private async drainHistoryWrites(): Promise<void> {
    try {
      while (this.desiredHistory !== null && this.desiredHistory !== this.persistedHistory) {
        const api = this.getApi()
        if (typeof api?.writeBackgroundJobHistory !== 'function') {
          this.desiredHistory = null
          break
        }
        const target = this.desiredHistory
        try {
          await api.writeBackgroundJobHistory(target)
          this.persistedHistory = target
        } catch {
          if (this.desiredHistory === target) this.desiredHistory = null
          break
        }
      }
      if (this.desiredHistory === this.persistedHistory) {
        this.desiredHistory = null
      }
    } finally {
      this.writingHistory = false
      if (this.desiredHistory !== null && this.desiredHistory !== this.persistedHistory) {
        this.writingHistory = true
        void this.drainHistoryWrites()
      }
    }
  }

  private emitTick(): void {
    for (const listener of this.listeners) listener()
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
    for (const listener of this.dataListeners) listener()
  }

  private isAgentJobEvent(event: AgentEventSummary): boolean {
    return AGENT_JOB_EVENT_TYPES.has(event.type)
  }

  private isShellJobEvent(event: AgentEventSummary): boolean {
    if (event.type === 'shell_job_started' || event.type === 'shell_job_finished') return true
    if (event.type === 'tool_execution_end') {
      const toolName = (event as { toolName?: unknown }).toolName
      return toolName === 'bash' || toolName === 'powershell' || toolName === 'wait'
    }
    return (
      event.type === 'agent_end' &&
      this.state.data.shellJobs.some((job) => job.state === 'queued' || job.state === 'running')
    )
  }

  private isStepTracked(event: AgentEventSummary): boolean {
    const stepRunId =
      typeof (event as { agentRunId?: unknown }).agentRunId === 'string'
        ? (event as { agentRunId: string }).agentRunId
        : undefined
    const stepToolCallId =
      typeof (event as { toolCallId?: unknown }).toolCallId === 'string'
        ? (event as { toolCallId: string }).toolCallId
        : undefined
    return this.state.data.agentJobs.some(
      (job) =>
        (job.state === 'queued' || job.state === 'running') &&
        (stepRunId
          ? job.agentRunId === stepRunId
          : stepToolCallId
            ? job.toolCallId === stepToolCallId
            : true)
    )
  }

  private handleAgentEvent(event: AgentEventSummary): void {
    if (!RELEVANT_BACKGROUND_JOB_EVENT_TYPES.has(event.type)) return
    const nextPlanRuns = applyPlanRunEventToActiveMap(this.state.activePlanRuns, event)
    if (nextPlanRuns !== this.state.activePlanRuns) {
      this.state = { ...this.state, activePlanRuns: nextPlanRuns }
      this.emit()
    }
    const rawToolCallId = (event as { toolCallId?: unknown }).toolCallId
    const eventToolCallId =
      typeof rawToolCallId === 'string' && rawToolCallId.trim().length > 0
        ? rawToolCallId
        : undefined
    if (this.isAgentJobEvent(event)) {
      if (event.type === 'agent_execution_started') {
        this.pendingAgentStarts.set(eventToolCallId ?? UNNAMED_PENDING_AGENT_KEY, this.ticker.now())
      } else if (event.type === 'agent_execution_completed') {
        this.pendingAgentStarts.delete(eventToolCallId ?? UNNAMED_PENDING_AGENT_KEY)
      }
      this.invalidate('agentJobs')
      void this.requestSource('agentJobs')
    } else if (event.type === 'agent_execution_step' && !this.isStepTracked(event)) {
      void this.requestSource('agentJobs')
    } else if (this.isShellJobEvent(event)) {
      this.invalidate('shellJobs')
      void this.requestSource('shellJobs')
    }
  }

  private attachEvents(api: Window['api']): void {
    if (this.unsubscribes) return
    const generation = this.generation
    const current = (): boolean => generation === this.generation && this.references > 0
    this.unsubscribes = [
      api.onAgentEvent?.((rawEvent) => {
        if (!current() || typeof rawEvent.type !== 'string') return
        this.handleAgentEvent(rawEvent as unknown as AgentEventSummary)
      }),
      api.onWrapperRunsChanged?.(({ runId }) => {
        if (!current()) return
        this.invalidate('wrapperRuns')
        if (typeof api.getWrapperRun !== 'function') {
          void this.requestSource('wrapperRuns')
          return
        }
        this.dirtyWrapperIds.add(runId)
        void this.startSourceFlight('wrapperRuns')
      }),
      api.onEnvironmentBuildsChanged?.((build) => {
        if (current())
          this.patchSource(
            'environmentBuilds',
            upsertBy(this.state.data.environmentBuilds, build, (item) => item.envId === build.envId)
          )
      }),
      api.onMcpConnectorSetupChanged?.((setup) => {
        if (!current() || setup.kind !== 'local-stdio') return
        this.patchSource(
          'connectorJobs',
          upsertBy(this.state.data.connectorJobs, setup, (item) => item.id === setup.id)
        )
      }),
      api.onRemoteProjectUploadsChanged?.((job) => {
        if (current())
          this.patchSource(
            'uploadJobs',
            upsertBy(this.state.data.uploadJobs, job, (item) => item.id === job.id)
          )
      }),
      api.onRemoteJupyterJobsChanged?.((job) => {
        if (current())
          this.patchSource(
            'jupyterJobs',
            upsertBy(this.state.data.jupyterJobs, job, (item) => item.id === job.id)
          )
      }),
      api.onPluginInstallJobsChanged?.((job) => {
        if (!current()) return
        const targetType = job.packageType ?? 'plugin'
        const next = upsertBy(
          this.state.data.pluginInstallJobs,
          job,
          (item) => item.pluginId === job.pluginId && (item.packageType ?? 'plugin') === targetType
        )
        this.patchSource(
          'pluginInstallJobs',
          capFinishedJobs(next, (item) => item.state === 'running')
        )
      })
    ]
  }
}
