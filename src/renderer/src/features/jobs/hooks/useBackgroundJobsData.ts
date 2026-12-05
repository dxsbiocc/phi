import { jobsCopy } from '../lib/jobsCopy'
import { useEffect, useSyncExternalStore } from 'react'

import type {
  BackgroundAgentJob,
  BackgroundShellJob
} from '../../../../../shared/backgroundJobTypes'
import type { EnvironmentBuild } from '../../../../../shared/environmentBuildTypes'
import type { McpConnectorSetupProgress } from '../../../../../shared/mcpConnectorCatalog'
import type { RemoteJupyterStartJob } from '../../../../../shared/remoteJupyterJobTypes'
import type { NotebookAiGenerationJob } from '../../../../../shared/notebookAiJobTypes'
import type { PluginInstallJob } from '../../../../../shared/pluginInstallJobTypes'
import type {
  ResourceUninstallJob,
  ResourceUninstallTargetKind
} from '../../../../../shared/resourceUninstallJobTypes'
import type { RemoteProjectUploadJob } from '../../../../../shared/remoteProjectUploadTypes'
import type { WrapperRun } from '../../../../../shared/wrapperTypes'
import { errorMessage } from '../../../../../shared/errorCodes'
import { sharedWallClockTicker, type WallClockTicker } from '../../../lib/wallClockTicker'
import type { AgentEventSummary } from '../../../types'
import { BackgroundJobHistory, backgroundJobHistoryStorage } from '../lib/backgroundJobHistory'
import { selectBackgroundJobs, type UnifiedBackgroundJob } from '../lib/backgroundJobs'
import { groupBackgroundJobs } from '../lib/backgroundJobGroups'
import {
  applyPlanRunEventToActiveMap,
  deriveSessionBackgroundActivity,
  EMPTY_SESSION_BACKGROUND_ACTIVITY,
  type ActivePlanRunRecord,
  type SessionBackgroundActivity
} from '../lib/sessionBackgroundActivity'

const REFRESH_MS = 2000
const EMPTY_ACTIVE_PLAN_RUNS: ReadonlyMap<string, ActivePlanRunRecord> = new Map()

export type BackgroundJobsData = {
  agentJobs: BackgroundAgentJob[]
  shellJobs: BackgroundShellJob[]
  wrapperRuns: WrapperRun[]
  environmentBuilds: EnvironmentBuild[]
  connectorJobs: McpConnectorSetupProgress[]
  uploadJobs: RemoteProjectUploadJob[]
  jupyterJobs: RemoteJupyterStartJob[]
  notebookAiJobs: NotebookAiGenerationJob[]
  pluginInstallJobs: PluginInstallJob[]
  resourceUninstallJobs: ResourceUninstallJob[]
}

type JobLists = { active: UnifiedBackgroundJob[]; recent: UnifiedBackgroundJob[] }
type Snapshot = {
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
  resourceUninstallJobs: []
}

function upsertBy<T>(current: readonly T[], next: T, same: (item: T) => boolean): T[] {
  const index = current.findIndex(same)
  if (index === -1) return [next, ...current]
  const copy = current.slice()
  copy[index] = next
  return copy
}

function listOrEmpty<T>(list: (() => Promise<T[]>) | undefined): Promise<T[]> {
  return typeof list === 'function' ? list() : Promise.resolve([])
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
    data.resourceUninstallJobs
  )
}

export type BackgroundJobsStoreOptions = {
  ticker?: WallClockTicker
  getApi?: () => Window['api'] | undefined
  setInterval?: (callback: () => void, delayMs: number) => ReturnType<typeof globalThis.setInterval>
  clearInterval?: (handle: ReturnType<typeof globalThis.setInterval>) => void
}

/** One source poller per renderer, retained by the app even when the panel is closed. */
export class BackgroundJobsStore {
  private readonly history = new BackgroundJobHistory(backgroundJobHistoryStorage())
  private readonly ticker: WallClockTicker
  private readonly getApi: () => Window['api'] | undefined
  private readonly setIntervalFn: NonNullable<BackgroundJobsStoreOptions['setInterval']>
  private readonly clearIntervalFn: NonNullable<BackgroundJobsStoreOptions['clearInterval']>
  private historyHydration: Promise<void> | undefined
  private historyReady = false
  private historyWriteQueue: Promise<void> = Promise.resolve()
  private persistedHistory: string | null = null
  private pendingHistory: string | null = null
  private state: Snapshot
  private readonly listeners = new Set<() => void>()
  private references = 0
  private timer: ReturnType<typeof globalThis.setInterval> | undefined
  private unsubscribeTick: (() => void) | undefined
  private refreshing = false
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

  getSnapshot = (): Snapshot => this.state

  retain = (): (() => void) => {
    this.references += 1
    if (this.references === 1) {
      this.generation += 1
      if (this.state.jobs.active.length > 0) {
        this.state = { ...this.state, nowMs: this.ticker.now() }
      }
      this.syncTickSubscription()
      void this.refresh()
      this.timer = this.setIntervalFn(() => void this.refresh(), REFRESH_MS)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      this.references -= 1
      if (this.references !== 0) return
      this.generation += 1
      if (this.timer !== undefined) {
        this.clearIntervalFn(this.timer)
        this.timer = undefined
      }
      this.syncTickSubscription()
      for (const unsubscribe of this.unsubscribes ?? []) unsubscribe?.()
      this.unsubscribes = undefined
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    const release = this.retain()
    return () => {
      this.listeners.delete(listener)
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
    const finished = next.filter((item) => item.state !== 'running')
    const capped =
      finished.length > 50
        ? next.filter((item) => item.state === 'running' || !finished.slice(50).includes(item))
        : next
    this.publish({
      ...this.state.data,
      resourceUninstallJobs: capped
    })
  }

  clearCompleted = (): void => {
    this.history.clearCompleted(liveJobs(this.state.data).recent)
    this.publish(this.state.data)
  }

  refresh = async (): Promise<void> => {
    if (this.refreshing) return
    this.refreshing = true
    const generation = this.generation
    try {
      await this.hydrateHistory()
      const api = this.getApi()
      if (typeof api?.listAgentJobs !== 'function') {
        this.state = { ...this.state, error: jobsCopy.restartPhiToViewBackgroundJobs, loaded: true }
        this.emit()
        return
      }
      this.attachEvents(api)
      const results = await Promise.allSettled([
        api.listAgentJobs(),
        listOrEmpty(api.listShellJobs),
        api.listWrapperRuns(),
        listOrEmpty(api.listEnvironmentBuilds),
        listOrEmpty(api.listLocalConnectorJobs),
        listOrEmpty(api.listRemoteProjectUploads),
        listOrEmpty(api.listRemoteJupyterJobs),
        listOrEmpty(api.listNotebookAiGenerationJobs),
        listOrEmpty(api.listPluginInstallJobs)
      ] as const)
      if (generation !== this.generation) return
      const [agents, shells, wrappers, builds, connectors, uploads, jupyter, notebookAi, plugins] =
        results
      const current = this.state.data
      this.state = {
        ...this.state,
        loaded: true,
        error: results.some((result) => result.status === 'rejected')
          ? jobsCopy.someJobStatusesAreTemporarilyUnavailableTheyWillRetryAutomatically
          : ''
      }
      const settled = <T>(result: PromiseSettledResult<T>, fallback: T): T =>
        result.status === 'fulfilled' ? result.value : fallback
      this.publish({
        agentJobs: settled(agents, current.agentJobs),
        shellJobs: settled(shells, current.shellJobs),
        wrapperRuns: settled(wrappers, current.wrapperRuns),
        environmentBuilds: settled(builds, current.environmentBuilds),
        connectorJobs: settled(connectors, current.connectorJobs),
        uploadJobs: settled(uploads, current.uploadJobs),
        jupyterJobs: settled(jupyter, current.jupyterJobs),
        notebookAiJobs: settled(notebookAi, current.notebookAiJobs),
        pluginInstallJobs: settled(plugins, current.pluginInstallJobs),
        resourceUninstallJobs: this.state.data.resourceUninstallJobs
      })
    } finally {
      this.refreshing = false
      if (generation !== this.generation && this.references > 0) void this.refresh()
    }
  }

  private syncTickSubscription(): void {
    const shouldTick = this.references > 0 && this.state.jobs.active.length > 0
    if (shouldTick && !this.unsubscribeTick) {
      this.unsubscribeTick = this.ticker.subscribe(
        (nowMs) => {
          if (this.references <= 0 || this.state.jobs.active.length === 0) return
          this.state = { ...this.state, nowMs }
          this.emit()
        },
        { syncImmediately: false }
      )
    } else if (!shouldTick && this.unsubscribeTick) {
      this.unsubscribeTick()
      this.unsubscribeTick = undefined
    }
  }

  private publish(data: BackgroundJobsData): void {
    const live = liveJobs(data)
    this.history.observe([...live.active, ...live.recent])
    this.persistHistory()
    this.state = {
      ...this.state,
      data,
      jobs: this.history.select(live),
      nowMs: this.ticker.now()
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

  private persistHistory(): void {
    const api = this.getApi()
    if (!this.historyReady || typeof api?.writeBackgroundJobHistory !== 'function') return
    const serialized = this.history.serialize()
    if (serialized === this.persistedHistory || serialized === this.pendingHistory) return
    this.pendingHistory = serialized
    this.historyWriteQueue = this.historyWriteQueue
      .catch(() => undefined)
      .then(() => api.writeBackgroundJobHistory(serialized))
      .then(() => {
        this.persistedHistory = serialized
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.pendingHistory === serialized) this.pendingHistory = null
      })
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }

  private handleAgentEvent(event: AgentEventSummary): void {
    const nextPlanRuns = applyPlanRunEventToActiveMap(this.state.activePlanRuns, event)
    if (nextPlanRuns !== this.state.activePlanRuns) {
      this.state = { ...this.state, activePlanRuns: nextPlanRuns }
      this.emit()
    }
    if (
      event.type === 'agent_execution_background' ||
      event.type === 'agent_execution_completed' ||
      event.type === 'plan_run_updated' ||
      event.type === 'plan_run_finished'
    ) {
      void this.refresh()
    }
  }

  private attachEvents(api: Window['api']): void {
    if (this.unsubscribes) return
    this.unsubscribes = [
      api.onAgentEvent?.((rawEvent) => {
        if (typeof rawEvent.type !== 'string') return
        this.handleAgentEvent(rawEvent as unknown as AgentEventSummary)
      }),
      api.onWrapperRunsChanged?.(() => {
        void this.refresh()
      }),
      api.onEnvironmentBuildsChanged?.((build) =>
        this.publish({
          ...this.state.data,
          environmentBuilds: upsertBy(
            this.state.data.environmentBuilds,
            build,
            (item) => item.envId === build.envId
          )
        })
      ),
      api.onMcpConnectorSetupChanged?.((setup) => {
        if (setup.kind !== 'local-stdio') return
        this.publish({
          ...this.state.data,
          connectorJobs: upsertBy(
            this.state.data.connectorJobs,
            setup,
            (item) => item.id === setup.id
          )
        })
      }),
      api.onRemoteProjectUploadsChanged?.((job) =>
        this.publish({
          ...this.state.data,
          uploadJobs: upsertBy(this.state.data.uploadJobs, job, (item) => item.id === job.id)
        })
      ),
      api.onRemoteJupyterJobsChanged?.((job) =>
        this.publish({
          ...this.state.data,
          jupyterJobs: upsertBy(this.state.data.jupyterJobs, job, (item) => item.id === job.id)
        })
      )
    ]
  }
}

let shared: BackgroundJobsStore | undefined
function jobsStore(): BackgroundJobsStore {
  return (shared ??= new BackgroundJobsStore())
}

type JupyterStartupOverview = {
  signature: string
  projectIds: readonly string[]
}

let jupyterStartupOverview: JupyterStartupOverview = { signature: '[]', projectIds: [] }

function currentJupyterStartupOverview(): JupyterStartupOverview {
  const jobs = jobsStore().getSnapshot().data.jupyterJobs
  const signature = JSON.stringify(
    jobs.map(({ id, projectId, state, phase }) => [id, projectId, state, phase])
  )
  if (signature !== jupyterStartupOverview.signature) {
    jupyterStartupOverview = {
      signature,
      projectIds: [...new Set(jobs.map((job) => job.projectId))]
    }
  }
  return jupyterStartupOverview
}

/** Changes only when a Jupyter attempt appears or changes phase, not on every log line. */
export function useJupyterStartupOverview(): JupyterStartupOverview {
  const store = jobsStore()
  return useSyncExternalStore(
    store.subscribe,
    currentJupyterStartupOverview,
    () => jupyterStartupOverview
  )
}

/** Keeps terminal snapshots up to date without subscribing the application to polling renders. */
export function useBackgroundJobRetention(): void {
  useEffect(() => jobsStore().retain(), [])
}

const EMPTY_PLUGIN_INSTALLS: ReadonlyMap<string, PluginInstallJob> = new Map()

let activePluginInstallsSnapshot: {
  signature: string
  installs: ReadonlyMap<string, PluginInstallJob>
} = { signature: '', installs: EMPTY_PLUGIN_INSTALLS }

function currentActivePluginInstalls(): ReadonlyMap<string, PluginInstallJob> {
  const running = jobsStore()
    .getSnapshot()
    .data.pluginInstallJobs.filter((install) => install.state === 'running')
  const signature = running.map((install) => `${install.id}:${install.pluginId}`).join('|')
  if (signature !== activePluginInstallsSnapshot.signature) {
    activePluginInstallsSnapshot = {
      signature,
      installs: new Map(running.map((install) => [install.pluginId, install]))
    }
  }
  return activePluginInstallsSnapshot.installs
}

/**
 * Running plugin installs keyed by plugin ID. The snapshot stays stable between
 * polls so a plugin catalog dialog only re-renders when an attempt starts or ends.
 */
export function useActivePluginInstalls(): ReadonlyMap<string, PluginInstallJob> {
  const store = jobsStore()
  return useSyncExternalStore(
    store.subscribe,
    currentActivePluginInstalls,
    () => EMPTY_PLUGIN_INSTALLS
  )
}

let resourceUninstallSequence = 0

/**
 * Starts a non-blocking uninstall/removal job in the shared Background Jobs store so confirmation
 * dialogs can close immediately without freezing the renderer UI while cleanup finishes.
 */
export function runResourceUninstallInBackground({
  targetKind,
  targetId,
  title,
  version,
  detail,
  run,
  onSuccess,
  onError
}: {
  targetKind: ResourceUninstallTargetKind
  targetId: string
  title: string
  version?: string
  detail?: string
  run: () => Promise<void>
  onSuccess?: () => void
  onError?: (message: string) => void
}): Promise<boolean> {
  const store = jobsStore()
  const existing = store
    .getSnapshot()
    .data.resourceUninstallJobs.find(
      (item) =>
        item.targetKind === targetKind && item.targetId === targetId && item.state === 'running'
    )
  if (existing) return Promise.resolve(false)
  resourceUninstallSequence += 1
  const startedAt = new Date().toISOString()
  const base: ResourceUninstallJob = {
    id: `resource-uninstall-${resourceUninstallSequence}`,
    targetKind,
    targetId,
    title,
    ...(version ? { version } : {}),
    ...(detail ? { detail } : {}),
    state: 'running',
    startedAt
  }
  store.upsertResourceUninstall(base)
  return Promise.resolve()
    .then(run)
    .then(() => {
      store.upsertResourceUninstall({
        ...base,
        state: 'succeeded',
        finishedAt: new Date().toISOString()
      })
      onSuccess?.()
      return true
    })
    .catch((cause: unknown) => {
      const message = errorMessage(cause)
      store.upsertResourceUninstall({
        ...base,
        state: 'failed',
        finishedAt: new Date().toISOString(),
        error: message
      })
      onError?.(message)
      return false
    })
}

/** Uses the same shared poller as the panel without subscribing the app shell. */
export function refreshBackgroundJobs(): Promise<void> {
  return jobsStore().refresh()
}

let sessionBackgroundActivitySnapshot: {
  signature: string
  bySession: ReadonlyMap<string, SessionBackgroundActivity>
} = { signature: '', bySession: EMPTY_SESSION_BACKGROUND_ACTIVITY }

function currentSessionBackgroundActivity(): ReadonlyMap<string, SessionBackgroundActivity> {
  const { data, activePlanRuns } = jobsStore().getSnapshot()
  const derived = deriveSessionBackgroundActivity({
    agentJobs: data.agentJobs,
    shellJobs: data.shellJobs,
    wrapperRuns: data.wrapperRuns,
    activePlanRuns
  })
  if (derived.signature !== sessionBackgroundActivitySnapshot.signature) {
    sessionBackgroundActivitySnapshot = derived
  }
  return sessionBackgroundActivitySnapshot.bySession
}

/**
 * Active background work keyed by Phi session ID and session path.
 * Reference-stable across 1s wall-clock ticks and unchanged 2s polls.
 */
export function useSessionBackgroundActivity(): ReadonlyMap<string, SessionBackgroundActivity> {
  const store = jobsStore()
  return useSyncExternalStore(
    store.subscribe,
    currentSessionBackgroundActivity,
    () => EMPTY_SESSION_BACKGROUND_ACTIVITY
  )
}

/** Subscribe the toolbar only to count changes, rather than every polling timestamp. */
export function useActiveBackgroundJobCount(): number {
  const store = jobsStore()
  return useSyncExternalStore(
    store.subscribe,
    () => {
      const { active, recent } = store.getSnapshot().jobs
      return groupBackgroundJobs([...active, ...recent]).filter((item) => item.active).length
    },
    () => 0
  )
}

export function useBackgroundJobsData(): Snapshot & {
  refresh: () => Promise<void>
  clearCompleted: () => void
  setError: (error: string) => void
} {
  const store = jobsStore()
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  return {
    ...snapshot,
    refresh: store.refresh,
    clearCompleted: store.clearCompleted,
    setError: store.setError
  }
}
