import type {
  ManagedEnvironmentCheckResult,
  ManagedEnvironmentCleanResult,
  ManagedEnvironmentEntry,
  ManagedEnvironmentRemoveOptions,
  ManagedEnvironmentRemoveResult,
  ManagedEnvironmentTrimCacheResult
} from '../../../../../shared/environmentTypes'
import {
  indexRemoteReadyHostsByRef,
  type RemoteHostEnvironmentSummaryInput
} from './environmentPanel'

export type ManagedEnvironmentRendererApi = {
  listManagedEnvironments: (
    projectCwd?: string,
    includeDynamic?: boolean
  ) => Promise<ManagedEnvironmentEntry[]>
  buildManagedEnvironment: (
    ref: string,
    projectCwd?: string,
    pluginId?: string
  ) => Promise<{ envId: string }>
  rebuildManagedEnvironment: (envId: string) => Promise<void>
  checkManagedEnvironment: (envId: string) => Promise<ManagedEnvironmentCheckResult>
  removeManagedEnvironment: (
    envId: string,
    options?: ManagedEnvironmentRemoveOptions
  ) => Promise<ManagedEnvironmentRemoveResult>
  cleanManagedEnvironments: () => Promise<ManagedEnvironmentCleanResult>
  trimManagedEnvironmentCache: () => Promise<ManagedEnvironmentTrimCacheResult>
}

export interface RemoteReadyHostsSummary {
  readonly hostCount: number
  readonly byRef: Readonly<Record<string, readonly string[]>>
}

const GLOBAL_ENVIRONMENT_SCOPE = '<global>'
const REMOTE_READY_CACHE_TTL_MS = 60_000
const MAX_REMOTE_PROBE_HOSTS = 3
const managedEnvironmentCache = new Map<string, ManagedEnvironmentEntry[]>()
const managedEnvironmentRefreshes = new Map<string, Promise<ManagedEnvironmentEntry[]>>()

interface RemoteReadyHostsCacheEntry {
  readonly key: string
  readonly value: RemoteReadyHostsSummary
  readonly expiresAt: number
}

let remoteReadyHostsCache: RemoteReadyHostsCacheEntry | null = null
const remoteReadyHostsInFlight = new Map<string, Promise<RemoteReadyHostsSummary>>()

function cacheKey(projectCwd?: string): string {
  return projectCwd?.trim() || GLOBAL_ENVIRONMENT_SCOPE
}

export function readManagedEnvironmentCache(
  projectCwd?: string
): readonly ManagedEnvironmentEntry[] | undefined {
  return managedEnvironmentCache.get(cacheKey(projectCwd))
}

export function writeManagedEnvironmentCache(
  projectCwd: string | undefined,
  environments: readonly ManagedEnvironmentEntry[]
): void {
  managedEnvironmentCache.set(cacheKey(projectCwd), [...environments])
}

export async function refreshManagedEnvironmentCache(
  projectCwd: string | undefined,
  loader: () => Promise<ManagedEnvironmentEntry[]>,
  options: { force?: boolean; scope?: string } = {}
): Promise<ManagedEnvironmentEntry[]> {
  const key = cacheKey(projectCwd)
  const refreshKey = `${key}\0${options.scope ?? 'default'}`
  const pending = managedEnvironmentRefreshes.get(refreshKey)
  if (pending && !options.force) return pending
  if (pending && options.force) {
    await pending.catch(() => undefined)
  }

  const refresh = loader()
    .then((environments) => {
      writeManagedEnvironmentCache(projectCwd, environments)
      return environments
    })
    .finally(() => {
      if (managedEnvironmentRefreshes.get(refreshKey) === refresh) {
        managedEnvironmentRefreshes.delete(refreshKey)
      }
    })
  managedEnvironmentRefreshes.set(refreshKey, refresh)
  return refresh
}

export function readRemoteReadyHostsCache(
  activeRemoteHostId?: string,
  now: number = Date.now()
): RemoteReadyHostsSummary | undefined {
  const key = activeRemoteHostId?.trim() || GLOBAL_ENVIRONMENT_SCOPE
  if (!remoteReadyHostsCache || remoteReadyHostsCache.key !== key) return undefined
  if (remoteReadyHostsCache.expiresAt <= now) return undefined
  return remoteReadyHostsCache.value
}

export interface RemoteReadyHostsProbeApi {
  listRemoteHosts: () => Promise<ReadonlyArray<{ id: string; label?: string; hostAlias?: string }>>
  listRemoteManagedEnvironments: (
    hostId: string
  ) => Promise<{ environments: RemoteHostEnvironmentSummaryInput['environments'] }>
}

/**
 * Probes configured SSH hosts (up to 3, prioritizing the active remote host) with TTL
 * caching and in-flight deduplication so reopening Settings -> Environments does not
 * repeatedly trigger cold SSH connections and remote `du -sk` scans.
 */
export async function refreshRemoteReadyHostsCache(
  api: RemoteReadyHostsProbeApi,
  options: { activeRemoteHostId?: string; force?: boolean; ttlMs?: number; now?: () => number } = {}
): Promise<RemoteReadyHostsSummary> {
  const nowFn = options.now ?? Date.now
  const key = options.activeRemoteHostId?.trim() || GLOBAL_ENVIRONMENT_SCOPE
  if (!options.force) {
    const cached = readRemoteReadyHostsCache(options.activeRemoteHostId, nowFn())
    if (cached) return cached
    const pending = remoteReadyHostsInFlight.get(key)
    if (pending) return pending
  }

  const run = (async (): Promise<RemoteReadyHostsSummary> => {
    const hosts = await api.listRemoteHosts()
    if (hosts.length === 0) {
      const empty: RemoteReadyHostsSummary = { hostCount: 0, byRef: {} }
      remoteReadyHostsCache = {
        key,
        value: empty,
        expiresAt: nowFn() + (options.ttlMs ?? REMOTE_READY_CACHE_TTL_MS)
      }
      return empty
    }
    const activeId = options.activeRemoteHostId
    const prioritized = [...hosts]
      .sort((a, b) => {
        if (a.id === activeId) return -1
        if (b.id === activeId) return 1
        return 0
      })
      .slice(0, MAX_REMOTE_PROBE_HOSTS)
    const settled = await Promise.allSettled(
      prioritized.map(async (host): Promise<RemoteHostEnvironmentSummaryInput> => {
        const remoteSnapshot = await api.listRemoteManagedEnvironments(host.id)
        return {
          hostLabel: host.label || host.hostAlias || host.id,
          environments: remoteSnapshot.environments
        }
      })
    )
    const readySnapshots: RemoteHostEnvironmentSummaryInput[] = []
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') readySnapshots.push(outcome.value)
    }
    const summary: RemoteReadyHostsSummary = {
      hostCount: hosts.length,
      byRef: indexRemoteReadyHostsByRef(readySnapshots)
    }
    remoteReadyHostsCache = {
      key,
      value: summary,
      expiresAt: nowFn() + (options.ttlMs ?? REMOTE_READY_CACHE_TTL_MS)
    }
    return summary
  })().finally(() => {
    if (remoteReadyHostsInFlight.get(key) === run) {
      remoteReadyHostsInFlight.delete(key)
    }
  })

  remoteReadyHostsInFlight.set(key, run)
  return run
}

export function clearRemoteReadyHostsCache(): void {
  remoteReadyHostsCache = null
  remoteReadyHostsInFlight.clear()
}

export function clearManagedEnvironmentCache(): void {
  managedEnvironmentCache.clear()
  managedEnvironmentRefreshes.clear()
  clearRemoteReadyHostsCache()
}
