export interface RemoteHostEnvironmentSummaryInput {
  hostLabel: string
  environments: ReadonlyArray<{
    ref: string
    baseRef: string
    state: 'ready' | 'incomplete'
    aliases?: readonly string[]
  }>
}

/**
 * Indexes ready remote managed environments by canonical environment ref (`baseRef`, `ref`,
 * and aliases) so the local Environment Settings list can surface remote-ready badges.
 */
export function indexRemoteReadyHostsByRef(
  snapshots: readonly RemoteHostEnvironmentSummaryInput[]
): Record<string, string[]> {
  const byRef = new Map<string, Set<string>>()
  const register = (ref: string | undefined, hostLabel: string): void => {
    const trimmed = ref?.trim()
    if (!trimmed) return
    let hosts = byRef.get(trimmed)
    if (!hosts) {
      hosts = new Set<string>()
      byRef.set(trimmed, hosts)
    }
    hosts.add(hostLabel)
  }
  for (const snapshot of snapshots) {
    const label = snapshot.hostLabel.trim()
    if (!label) continue
    for (const env of snapshot.environments) {
      if (env.state !== 'ready') continue
      register(env.baseRef, label)
      register(env.ref, label)
      for (const alias of env.aliases ?? []) {
        register(alias, label)
      }
    }
  }
  const result: Record<string, string[]> = {}
  for (const [ref, hosts] of byRef.entries()) {
    result[ref] = [...hosts]
  }
  return result
}

export interface RemoteReadyHostsSummary {
  readonly hostCount: number
  readonly byRef: Readonly<Record<string, readonly string[]>>
}

export interface RemoteHostLite {
  readonly id: string
  readonly label?: string
  readonly hostAlias?: string
}

export interface RemoteReadyHostsProbeApi {
  listRemoteHosts: () => Promise<ReadonlyArray<RemoteHostLite>>
  listRemoteManagedEnvironments: (
    hostId: string
  ) => Promise<{ environments: RemoteHostEnvironmentSummaryInput['environments'] }>
}

const REMOTE_READY_CACHE_TTL_MS = 60_000
const MAX_REMOTE_PROBE_HOSTS = 3

interface TimedEntry<T> {
  readonly value: T
  readonly expiresAt: number
}

let hostsListCache: TimedEntry<readonly RemoteHostLite[]> | null = null
let hostsListInFlight: Promise<readonly RemoteHostLite[]> | null = null
let hostsListGeneration = 0
const hostSnapshots = new Map<string, TimedEntry<RemoteHostEnvironmentSummaryInput>>()
const hostInFlight = new Map<string, Promise<RemoteHostEnvironmentSummaryInput>>()
const hostGenerations = new Map<string, number>()

function hostDisplayLabel(host: RemoteHostLite): string {
  return host.label || host.hostAlias || host.id
}

function prioritizeHosts(
  hosts: readonly RemoteHostLite[],
  activeRemoteHostId?: string
): RemoteHostLite[] {
  return [...hosts]
    .sort((a, b) => {
      if (a.id === activeRemoteHostId) return -1
      if (b.id === activeRemoteHostId) return 1
      return 0
    })
    .slice(0, MAX_REMOTE_PROBE_HOSTS)
}

function nextGeneration(hostId: string): number {
  const next = (hostGenerations.get(hostId) ?? 0) + 1
  hostGenerations.set(hostId, next)
  return next
}

function readCacheState(
  activeRemoteHostId: string | undefined,
  now: number
): { summary: RemoteReadyHostsSummary; complete: boolean } | undefined {
  if (!hostsListCache || hostsListCache.expiresAt <= now) return undefined
  const hosts = hostsListCache.value
  if (hosts.length === 0) return { summary: { hostCount: 0, byRef: {} }, complete: true }
  const prioritized = prioritizeHosts(hosts, activeRemoteHostId)
  const fresh: RemoteHostEnvironmentSummaryInput[] = []
  let complete = true
  for (const host of prioritized) {
    const entry = hostSnapshots.get(host.id)
    if (!entry || entry.expiresAt <= now) {
      complete = false
      continue
    }
    fresh.push(entry.value)
  }
  if (fresh.length === 0 && !complete) return undefined
  return {
    summary: {
      hostCount: hosts.length,
      byRef: indexRemoteReadyHostsByRef(fresh)
    },
    complete
  }
}

/**
 * Synchronously builds a summary from currently fresh per-host cache entries so
 * switching projects or reopening Settings -> Environments renders with zero latency,
 * even when another configured host is offline or still probing.
 */
export function readRemoteReadyHostsCache(
  activeRemoteHostId?: string,
  now: number = Date.now()
): RemoteReadyHostsSummary | undefined {
  return readCacheState(activeRemoteHostId, now)?.summary
}

/**
 * Updates a single host's cached snapshot directly (e.g. after the user refreshes
 * or inspects that host in Settings -> Remote), avoiding redundant SSH probes.
 */
export function updateRemoteHostEnvironmentCache(
  hostId: string,
  hostLabel: string,
  environments: RemoteHostEnvironmentSummaryInput['environments'],
  options: { ttlMs?: number; now?: number } = {}
): void {
  nextGeneration(hostId)
  const now = options.now ?? Date.now()
  hostSnapshots.set(hostId, {
    value: { hostLabel, environments },
    expiresAt: now + (options.ttlMs ?? REMOTE_READY_CACHE_TTL_MS)
  })
}

export function invalidateRemoteHostEnvironmentCache(hostId: string): void {
  nextGeneration(hostId)
  hostSnapshots.delete(hostId)
  hostInFlight.delete(hostId)
}

async function loadHostsList(
  api: RemoteReadyHostsProbeApi,
  options: { force?: boolean; ttlMs: number; nowFn: () => number }
): Promise<readonly RemoteHostLite[]> {
  if (!options.force && hostsListCache && hostsListCache.expiresAt > options.nowFn()) {
    return hostsListCache.value
  }
  if (!options.force && hostsListInFlight) return hostsListInFlight
  const generation = ++hostsListGeneration
  const request = api
    .listRemoteHosts()
    .then((hosts) => {
      if (hostsListGeneration === generation) {
        hostsListCache = { value: hosts, expiresAt: options.nowFn() + options.ttlMs }
      }
      return hosts
    })
    .finally(() => {
      if (hostsListInFlight === request) hostsListInFlight = null
    })
  hostsListInFlight = request
  return request
}

async function probeSingleHost(
  api: RemoteReadyHostsProbeApi,
  host: RemoteHostLite,
  options: { force?: boolean; ttlMs: number; nowFn: () => number }
): Promise<RemoteHostEnvironmentSummaryInput> {
  if (!options.force) {
    const cached = hostSnapshots.get(host.id)
    if (cached && cached.expiresAt > options.nowFn()) return cached.value
    const pending = hostInFlight.get(host.id)
    if (pending) return pending
  }
  const generation = nextGeneration(host.id)
  const request = api
    .listRemoteManagedEnvironments(host.id)
    .then((snapshot): RemoteHostEnvironmentSummaryInput => {
      const value: RemoteHostEnvironmentSummaryInput = {
        hostLabel: hostDisplayLabel(host),
        environments: snapshot.environments
      }
      if (hostGenerations.get(host.id) === generation) {
        hostSnapshots.set(host.id, { value, expiresAt: options.nowFn() + options.ttlMs })
      }
      return value
    })
    .finally(() => {
      if (hostInFlight.get(host.id) === request) hostInFlight.delete(host.id)
    })
  hostInFlight.set(host.id, request)
  return request
}

/**
 * Probes configured SSH hosts (up to 3, prioritizing the active remote host) using
 * per-host TTL caching, in-flight deduplication, and generation guards so:
 * - Switching projects on the same host(s) achieves 100% cache hit (0 SSH calls).
 * - Transient SSH failures are never negatively cached for the full TTL.
 * - Forced refreshes cannot be overwritten by slower earlier in-flight probes.
 */
export async function refreshRemoteReadyHostsCache(
  api: RemoteReadyHostsProbeApi,
  options: { activeRemoteHostId?: string; force?: boolean; ttlMs?: number; now?: () => number } = {}
): Promise<RemoteReadyHostsSummary> {
  const nowFn = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? REMOTE_READY_CACHE_TTL_MS
  if (!options.force) {
    const state = readCacheState(options.activeRemoteHostId, nowFn())
    if (state?.complete) return state.summary
  }
  const hosts = await loadHostsList(api, { force: options.force, ttlMs, nowFn })
  if (hosts.length === 0) return { hostCount: 0, byRef: {} }

  const prioritized = prioritizeHosts(hosts, options.activeRemoteHostId)
  const settled = await Promise.allSettled(
    prioritized.map((host) => probeSingleHost(api, host, { force: options.force, ttlMs, nowFn }))
  )
  const readySnapshots: RemoteHostEnvironmentSummaryInput[] = []
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') readySnapshots.push(outcome.value)
  }
  return {
    hostCount: hosts.length,
    byRef: indexRemoteReadyHostsByRef(readySnapshots)
  }
}

export function clearRemoteReadyHostsCache(): void {
  hostsListGeneration += 1
  hostsListCache = null
  hostsListInFlight = null
  hostSnapshots.clear()
  hostInFlight.clear()
  hostGenerations.clear()
}
