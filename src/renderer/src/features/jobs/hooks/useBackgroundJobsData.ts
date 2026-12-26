import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { OlderKernelWaitJob } from '../../../../../shared/olderKernelWaitJobTypes'
import type { PluginInstallJob } from '../../../../../shared/pluginInstallJobTypes'
import type {
  ResourceUninstallJob,
  ResourceUninstallTargetKind
} from '../../../../../shared/resourceUninstallJobTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
import {
  deriveSessionBackgroundActivity,
  lookupSessionBackgroundActivity,
  EMPTY_SESSION_BACKGROUND_ACTIVITY,
  type ActivePlanRunRecord,
  type SessionBackgroundActivity
} from '../lib/sessionBackgroundActivity'
import type { BackgroundJobsSnapshot, BackgroundJobsData } from '../lib/backgroundJobsStore'
import { BackgroundJobsStore } from '../lib/backgroundJobsStore'

export { BackgroundJobsStore }
export type { BackgroundJobsData, BackgroundJobsStoreOptions } from '../lib/backgroundJobsStore'

let shared: BackgroundJobsStore | undefined
function jobsStore(): BackgroundJobsStore {
  return (shared ??= new BackgroundJobsStore())
}

export function getSharedBackgroundJobsStore(): BackgroundJobsStore {
  return jobsStore()
}

type JupyterStartupOverview = {
  signature: string
  projectIds: readonly string[]
}

let lastJupyterJobs: BackgroundJobsData['jupyterJobs'] | undefined
let jupyterStartupOverview: JupyterStartupOverview = { signature: '[]', projectIds: [] }

function currentJupyterStartupOverview(): JupyterStartupOverview {
  const jobs = jobsStore().getSnapshot().data.jupyterJobs
  if (jobs === lastJupyterJobs) return jupyterStartupOverview
  lastJupyterJobs = jobs
  const signature = jobs
    .map(({ id, projectId, state, phase }) => `${id}\0${projectId}\0${state}\0${phase ?? ''}`)
    .join('\x01')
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
    store.subscribeData,
    currentJupyterStartupOverview,
    () => jupyterStartupOverview
  )
}

/** Keeps terminal snapshots up to date without subscribing the application to polling renders. */
export function useBackgroundJobRetention(): void {
  useEffect(() => jobsStore().retain(), [])
}

const EMPTY_PLUGIN_INSTALLS: ReadonlyMap<string, PluginInstallJob> = new Map()

let lastPluginInstalls: BackgroundJobsData['pluginInstallJobs'] | undefined
let activePluginInstallsSnapshot: {
  signature: string
  installs: ReadonlyMap<string, PluginInstallJob>
} = { signature: '', installs: EMPTY_PLUGIN_INSTALLS }

function currentActivePluginInstalls(): ReadonlyMap<string, PluginInstallJob> {
  const installs = jobsStore().getSnapshot().data.pluginInstallJobs
  if (lastPluginInstalls === installs) return activePluginInstallsSnapshot.installs
  lastPluginInstalls = installs
  const running = installs.filter(
    (install) =>
      install.state === 'running' &&
      (install.packageType === undefined || install.packageType === 'plugin')
  )
  const signature = running.map((install) => `${install.id}:${install.pluginId}`).join('|')
  if (signature !== activePluginInstallsSnapshot.signature) {
    activePluginInstallsSnapshot = {
      signature,
      installs: new Map(running.map((install) => [install.pluginId, install]))
    }
  }
  return activePluginInstallsSnapshot.installs
}

const getEmptyPluginInstalls = (): ReadonlyMap<string, PluginInstallJob> => EMPTY_PLUGIN_INSTALLS

/**
 * Running plugin installs keyed by plugin ID. The snapshot stays stable between
 * polls so a plugin catalog dialog only re-renders when an attempt starts or ends.
 */
export function useActivePluginInstalls(enabled = true): ReadonlyMap<string, PluginInstallJob> {
  const store = jobsStore()
  return useSyncExternalStore(
    enabled ? store.subscribeData : noopSubscribe,
    enabled ? currentActivePluginInstalls : getEmptyPluginInstalls,
    getEmptyPluginInstalls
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
      const message = formatUserFacingError(cause)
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

/** Clears completed job history without subscribing the app shell. */
export function clearCompletedBackgroundJobs(): void {
  jobsStore().clearCompleted()
}

export function useHasClearableBackgroundJobs(enabled = true): boolean {
  const store = jobsStore()
  return useSyncExternalStore(
    enabled ? store.subscribeData : noopSubscribe,
    () => {
      const snapshot = store.getSnapshot()
      return snapshot.loaded && snapshot.jobs.recent.length > 0
    },
    () => false
  )
}

/** Shared run records for both Jobs and the Wrapper catalogue. */
export function useBackgroundWrapperRuns(): BackgroundJobsData['wrapperRuns'] {
  const store = jobsStore()
  const getRuns = (): BackgroundJobsData['wrapperRuns'] => store.getSnapshot().data.wrapperRuns
  return useSyncExternalStore(store.subscribeData, getRuns, getRuns)
}

export function refreshBackgroundWrapperRuns(force = true): Promise<void> {
  return jobsStore().refreshWrapperRuns(force)
}

let lastSessionActivitySources:
  | (Pick<BackgroundJobsData, 'agentJobs' | 'shellJobs' | 'wrapperRuns'> & {
      activePlanRuns: ReadonlyMap<string, ActivePlanRunRecord>
    })
  | undefined
let sessionBackgroundActivitySnapshot: {
  signature: string
  bySession: ReadonlyMap<string, SessionBackgroundActivity>
} = { signature: '', bySession: EMPTY_SESSION_BACKGROUND_ACTIVITY }

function currentSessionBackgroundActivity(): ReadonlyMap<string, SessionBackgroundActivity> {
  const { data, activePlanRuns } = jobsStore().getSnapshot()
  if (
    lastSessionActivitySources?.agentJobs === data.agentJobs &&
    lastSessionActivitySources.shellJobs === data.shellJobs &&
    lastSessionActivitySources.wrapperRuns === data.wrapperRuns &&
    lastSessionActivitySources.activePlanRuns === activePlanRuns
  ) {
    return sessionBackgroundActivitySnapshot.bySession
  }
  lastSessionActivitySources = {
    agentJobs: data.agentJobs,
    shellJobs: data.shellJobs,
    wrapperRuns: data.wrapperRuns,
    activePlanRuns
  }
  const derived = deriveSessionBackgroundActivity(lastSessionActivitySources)
  if (derived.signature !== sessionBackgroundActivitySnapshot.signature) {
    sessionBackgroundActivitySnapshot = derived
  }
  return sessionBackgroundActivitySnapshot.bySession
}

/**
 * Active background work keyed by Phi session ID and session path.
 * Reference-stable across 1s wall-clock ticks and unchanged 2s polls.
 */
const NOOP_UNSUBSCRIBE = (): void => {}
const noopSubscribe = (): (() => void) => NOOP_UNSUBSCRIBE
const getEmptySessionBackgroundActivity = (): ReadonlyMap<string, SessionBackgroundActivity> =>
  EMPTY_SESSION_BACKGROUND_ACTIVITY

export function useSessionBackgroundActivity(
  enabled = true
): ReadonlyMap<string, SessionBackgroundActivity> {
  const store = jobsStore()
  return useSyncExternalStore(
    enabled ? store.subscribeData : noopSubscribe,
    enabled ? currentSessionBackgroundActivity : getEmptySessionBackgroundActivity,
    getEmptySessionBackgroundActivity
  )
}

export function getSessionHasBackgroundActivity(identity: {
  phiSessionId?: string | null
  path?: string | null
}): boolean {
  if (!identity.phiSessionId && !identity.path) return false
  return Boolean(lookupSessionBackgroundActivity(currentSessionBackgroundActivity(), identity))
}

/** A shell tab only observes its own active-work beacon, never the global job map. */
export function useSessionHasBackgroundActivity(
  phiSessionId: string | null,
  path: string | null
): boolean {
  const store = jobsStore()
  const getSnapshot = useCallback(
    () => getSessionHasBackgroundActivity({ phiSessionId, path }),
    [phiSessionId, path]
  )
  return useSyncExternalStore(store.subscribeData, getSnapshot, () => false)
}

let lastCountJobs: BackgroundJobsSnapshot['jobs'] | undefined
let activeBackgroundJobCount = 0
function currentActiveBackgroundJobCount(): number {
  const jobs = jobsStore().getSnapshot().jobs
  if (jobs !== lastCountJobs) {
    lastCountJobs = jobs
    activeBackgroundJobCount = jobs.active.length
  }
  return activeBackgroundJobCount
}

/** Subscribe the toolbar only to count changes, rather than every polling timestamp. */
export function useActiveBackgroundJobCount(): number {
  const store = jobsStore()
  return useSyncExternalStore(store.subscribeData, currentActiveBackgroundJobCount, () => 0)
}

// Notifications need membership/state changes, not elapsed-time wall-clock ticks.
let arrivalSnapshot: Pick<BackgroundJobsSnapshot, 'loaded' | 'jobs'> | undefined
function currentBackgroundJobArrivalsData(): Pick<BackgroundJobsSnapshot, 'loaded' | 'jobs'> {
  const { jobs, loaded } = jobsStore().getSnapshot()
  if (arrivalSnapshot?.jobs !== jobs || arrivalSnapshot.loaded !== loaded) {
    arrivalSnapshot = { jobs, loaded }
  }
  return arrivalSnapshot
}

export function useBackgroundJobArrivalsData(): Pick<BackgroundJobsSnapshot, 'loaded' | 'jobs'> {
  const store = jobsStore()
  return useSyncExternalStore(
    store.subscribeData,
    currentBackgroundJobArrivalsData,
    currentBackgroundJobArrivalsData
  )
}

export function useOlderKernelWaitJob(
  sessionId: string | undefined
): OlderKernelWaitJob | undefined {
  const store = jobsStore()
  const getJob = useCallback((): OlderKernelWaitJob | undefined => {
    if (!sessionId) return undefined
    return store.getSnapshot().data.olderKernelWaitJobs.find((item) => item.sessionId === sessionId)
  }, [store, sessionId])
  return useSyncExternalStore(store.subscribeData, getJob, getJob)
}

let listSnapshot: Omit<BackgroundJobsSnapshot, 'nowMs'> | undefined
function currentBackgroundJobsListSnapshot(): Omit<BackgroundJobsSnapshot, 'nowMs'> {
  const { data, jobs, activePlanRuns, loaded, error } = jobsStore().getSnapshot()
  if (
    !listSnapshot ||
    listSnapshot.data !== data ||
    listSnapshot.jobs !== jobs ||
    listSnapshot.activePlanRuns !== activePlanRuns ||
    listSnapshot.loaded !== loaded ||
    listSnapshot.error !== error
  ) {
    listSnapshot = { data, jobs, activePlanRuns, loaded, error }
  }
  return listSnapshot
}

/**
 * Subscribes only to job data/status changes (not the 1Hz elapsed-time clock),
 * preventing full-panel re-renders every second when viewing the jobs list.
 */
export function useBackgroundJobsListData(enabled = true): Omit<BackgroundJobsSnapshot, 'nowMs'> & {
  refresh: () => Promise<void>
  clearCompleted: () => void
  setError: (error: string) => void
} {
  const store = jobsStore()
  const snapshot = useSyncExternalStore(
    enabled ? store.subscribeData : noopSubscribe,
    currentBackgroundJobsListSnapshot,
    currentBackgroundJobsListSnapshot
  )
  return {
    ...snapshot,
    refresh: store.refresh,
    clearCompleted: store.clearCompleted,
    setError: store.setError
  }
}

function currentBackgroundJobsClockNowMs(): number {
  return jobsStore().getSnapshot().nowMs
}

/** Subscribes a leaf component (e.g. BackgroundJobDetail) to the 1Hz clock tick. */
export function useBackgroundJobsClockNowMs(): number {
  const store = jobsStore()
  return useSyncExternalStore(
    store.subscribe,
    currentBackgroundJobsClockNowMs,
    currentBackgroundJobsClockNowMs
  )
}

export function useBackgroundJobsData(options?: {
  subscribeToTick?: boolean
}): BackgroundJobsSnapshot & {
  refresh: () => Promise<void>
  clearCompleted: () => void
  setError: (error: string) => void
} {
  const store = jobsStore()
  const subscribe = options?.subscribeToTick === false ? store.subscribeData : store.subscribe
  const snapshot = useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot)
  return {
    ...snapshot,
    refresh: store.refresh,
    clearCompleted: store.clearCompleted,
    setError: store.setError
  }
}
