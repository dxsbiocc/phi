import type { SessionLifecycle, SessionLifecycleRecord } from '../agent/session/session-lifecycle'
import type { SessionLifecycleRegistry } from '../app-state/session-lifecycle-registry'

export const DEFAULT_MAX_IDLE_SESSIONS = 5
export const DEFAULT_SESSION_IDLE_TTL_MS = 10 * 60 * 1000
export const DEFAULT_SESSION_IDLE_SWEEP_INTERVAL_MS = 60 * 1000

export type SessionIdleReapReason = 'lru' | 'ttl'

export interface SessionIdleTimerAdapter {
  setInterval: (callback: () => void, intervalMs: number) => ReturnType<typeof setInterval>
  clearInterval: (handle: ReturnType<typeof setInterval>) => void
  setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void
}

export interface SessionIdleReaperStats {
  mountedSessions: number
  trackedKeys: number
  totalReaped: number
  reapedByLru: number
  reapedByTtl: number
  timerActive: boolean
  maxIdleSessions: number
  idleTtlMs: number
}

export interface SessionIdleReaperDeps<TSessionResult> {
  lifecycles: Pick<SessionLifecycleRegistry<TSessionResult>, 'entries'>
  canonicalizeKey: (key: string) => string
  phiSessionIdForKey: (key: string) => string | undefined
  getActiveSessionKey: () => string
  hasSyncInFlightWork: (sessionKey: string, phiSessionId: string | undefined) => boolean
  hasInFlightWork: (
    sessionKey: string,
    phiSessionId: string | undefined
  ) => Promise<boolean> | boolean
  hasActiveBackgroundWork?: (phiSessionId: string) => Promise<boolean> | boolean
  isCleanupStarted?: () => boolean
  cleanupSessionRecord: (
    record: SessionLifecycleRecord<TSessionResult>,
    options?: { cancelApprovals?: boolean; abort?: boolean }
  ) => Promise<void>
  onReaped?: (details: {
    sessionKey: string
    phiSessionId: string | undefined
    reason: SessionIdleReapReason
    idleMs: number
    mountedBefore: number
    maxIdleSessions: number
    idleTtlMs: number
  }) => void
  maxIdleSessions?: number
  idleTtlMs?: number
  sweepIntervalMs?: number
  now?: () => number
  timer?: SessionIdleTimerAdapter
}

const DEFAULT_TIMER: SessionIdleTimerAdapter = {
  setInterval(callback, intervalMs) {
    const handle = setInterval(callback, intervalMs)
    handle.unref?.()
    return handle
  },
  clearInterval(handle) {
    clearInterval(handle)
  },
  setTimeout(callback, delayMs) {
    const handle = setTimeout(callback, delayMs)
    handle.unref?.()
    return handle
  },
  clearTimeout(handle) {
    clearTimeout(handle)
  }
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value < 0) return fallback
  return Math.floor(value)
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

interface IdleCandidate<TSessionResult> {
  sessionKey: string
  phiSessionId: string | undefined
  lifecycle: SessionLifecycle<TSessionResult>
  record: SessionLifecycleRecord<TSessionResult>
  lastUsedAt: number
}

/**
 * Reaps idle, non-focused, fully resolved session lifecycles (including remote
 * kernels, SSH reverse tunnels, and model gateway leases) when they exceed the
 * LRU capacity or idle TTL. Active, connecting, approval-blocked, and
 * background-job sessions are never evicted.
 */
export class SessionIdleReaper<TSessionResult> {
  private readonly lastUsedAtByKey = new Map<string, number>()
  private readonly maxIdleSessions: number
  private readonly idleTtlMs: number
  private readonly sweepIntervalMs: number
  private readonly now: () => number
  private readonly timer: SessionIdleTimerAdapter
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private scheduledSweepTimer: ReturnType<typeof setTimeout> | null = null
  private inFlightSweep: Promise<number> | null = null
  private disposed = false
  private totalReaped = 0
  private reapedByLru = 0
  private reapedByTtl = 0

  constructor(private readonly deps: SessionIdleReaperDeps<TSessionResult>) {
    this.maxIdleSessions = normalizeNonNegativeInt(deps.maxIdleSessions, DEFAULT_MAX_IDLE_SESSIONS)
    this.idleTtlMs = normalizePositiveInt(deps.idleTtlMs, DEFAULT_SESSION_IDLE_TTL_MS)
    this.sweepIntervalMs = normalizePositiveInt(
      deps.sweepIntervalMs,
      DEFAULT_SESSION_IDLE_SWEEP_INTERVAL_MS
    )
    this.now = deps.now ?? (() => Date.now())
    this.timer = deps.timer ?? DEFAULT_TIMER
  }

  start(): void {
    if (this.disposed || this.sweepTimer !== null) return
    this.sweepTimer = this.timer.setInterval(() => {
      void this.sweep()
    }, this.sweepIntervalMs)
  }

  touch(sessionKey: string, options?: { scheduleSweepIfOverCapacity?: boolean }): void {
    if (this.disposed || !sessionKey) return
    const canonicalKey = this.deps.canonicalizeKey(sessionKey)
    this.lastUsedAtByKey.set(canonicalKey, this.now())
    if (options?.scheduleSweepIfOverCapacity !== false) {
      const mountedCount = this.countMountedSessions()
      if (mountedCount > this.maxIdleSessions + 1) {
        this.scheduleSweep()
      }
    }
  }

  scheduleSweep(delayMs = 50): void {
    if (this.disposed || this.scheduledSweepTimer !== null) return
    this.scheduledSweepTimer = this.timer.setTimeout(
      () => {
        this.scheduledSweepTimer = null
        void this.sweep()
      },
      Math.max(0, delayMs)
    )
  }

  countMountedSessions(): number {
    let count = 0
    for (const [, lifecycle] of this.deps.lifecycles.entries()) {
      if (lifecycle.currentRecord !== null) count += 1
    }
    return count
  }

  stats(): SessionIdleReaperStats {
    return {
      mountedSessions: this.countMountedSessions(),
      trackedKeys: this.lastUsedAtByKey.size,
      totalReaped: this.totalReaped,
      reapedByLru: this.reapedByLru,
      reapedByTtl: this.reapedByTtl,
      timerActive: this.sweepTimer !== null,
      maxIdleSessions: this.maxIdleSessions,
      idleTtlMs: this.idleTtlMs
    }
  }

  async sweep(): Promise<number> {
    if (this.disposed || this.deps.isCleanupStarted?.() === true) return 0
    if (this.inFlightSweep) return this.inFlightSweep
    const run = this.performSweep().finally(() => {
      if (this.inFlightSweep === run) {
        this.inFlightSweep = null
      }
    })
    this.inFlightSweep = run
    return run
  }

  dispose(): void {
    this.disposed = true
    if (this.sweepTimer !== null) {
      this.timer.clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    if (this.scheduledSweepTimer !== null) {
      this.timer.clearTimeout(this.scheduledSweepTimer)
      this.scheduledSweepTimer = null
    }
    this.lastUsedAtByKey.clear()
  }

  private async isSessionBusy(
    sessionKey: string,
    phiSessionId: string | undefined
  ): Promise<boolean> {
    if (this.deps.hasSyncInFlightWork(sessionKey, phiSessionId)) return true
    if (await this.deps.hasInFlightWork(sessionKey, phiSessionId)) return true
    if (phiSessionId && this.deps.hasActiveBackgroundWork) {
      if (await this.deps.hasActiveBackgroundWork(phiSessionId)) return true
    }
    return false
  }

  private isStopped(): boolean {
    return this.disposed || this.deps.isCleanupStarted?.() === true
  }

  private collectSyncIdleCandidates(now: number): {
    mountedBefore: number
    candidates: IdleCandidate<TSessionResult>[]
  } {
    const activeCanonicalKey = this.deps.canonicalizeKey(this.deps.getActiveSessionKey())
    let mountedBefore = 0
    const candidates: IdleCandidate<TSessionResult>[] = []
    for (const [sessionKey, lifecycle] of this.deps.lifecycles.entries()) {
      const record = lifecycle.currentRecord
      if (!record) {
        this.lastUsedAtByKey.delete(sessionKey)
        continue
      }
      mountedBefore += 1
      if (sessionKey === activeCanonicalKey) {
        this.lastUsedAtByKey.set(sessionKey, now)
        continue
      }
      if (lifecycle.currentResolvedResult() === undefined) continue
      const lastUsedAt = this.lastUsedAtByKey.get(sessionKey) ?? now
      if (!this.lastUsedAtByKey.has(sessionKey)) this.lastUsedAtByKey.set(sessionKey, lastUsedAt)
      const phiSessionId = this.deps.phiSessionIdForKey(sessionKey)
      if (this.deps.hasSyncInFlightWork(sessionKey, phiSessionId)) {
        this.lastUsedAtByKey.set(sessionKey, now)
        continue
      }
      candidates.push({ sessionKey, phiSessionId, lifecycle, record, lastUsedAt })
    }
    return { mountedBefore, candidates }
  }

  private selectCandidatesToReap(
    eligibleIdle: IdleCandidate<TSessionResult>[],
    now: number
  ): Array<{ candidate: IdleCandidate<TSessionResult>; reason: SessionIdleReapReason }> {
    eligibleIdle.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
    const toReap: Array<{
      candidate: IdleCandidate<TSessionResult>
      reason: SessionIdleReapReason
    }> = []
    const ttlExpired = new Set<string>()
    for (const candidate of eligibleIdle) {
      if (now - candidate.lastUsedAt >= this.idleTtlMs) {
        ttlExpired.add(candidate.sessionKey)
        toReap.push({ candidate, reason: 'ttl' })
      }
    }
    const remaining = eligibleIdle.filter((c) => !ttlExpired.has(c.sessionKey))
    const lruOverflow = Math.max(0, remaining.length - this.maxIdleSessions)
    for (let i = 0; i < lruOverflow; i += 1) {
      const candidate = remaining[i]
      if (candidate) toReap.push({ candidate, reason: 'lru' })
    }
    return toReap
  }

  private async reapCandidate(
    candidate: IdleCandidate<TSessionResult>,
    reason: SessionIdleReapReason,
    mountedBefore: number
  ): Promise<boolean> {
    if (this.deps.canonicalizeKey(this.deps.getActiveSessionKey()) === candidate.sessionKey) {
      return false
    }
    if (!candidate.lifecycle.isCurrent(candidate.record)) return false
    if (this.deps.hasSyncInFlightWork(candidate.sessionKey, candidate.phiSessionId)) {
      this.lastUsedAtByKey.set(candidate.sessionKey, this.now())
      return false
    }
    const previous = candidate.lifecycle.advance()
    this.lastUsedAtByKey.delete(candidate.sessionKey)
    if (!previous) return false
    try {
      await this.deps.cleanupSessionRecord(previous, { cancelApprovals: false, abort: false })
    } catch {
      // Cleanup errors are already logged by cleanupSessionRecord; keep sweeping.
    }
    this.totalReaped += 1
    if (reason === 'lru') this.reapedByLru += 1
    else this.reapedByTtl += 1
    this.deps.onReaped?.({
      sessionKey: candidate.sessionKey,
      phiSessionId: candidate.phiSessionId,
      reason,
      idleMs: Math.max(0, this.now() - candidate.lastUsedAt),
      mountedBefore,
      maxIdleSessions: this.maxIdleSessions,
      idleTtlMs: this.idleTtlMs
    })
    return true
  }

  private async performSweep(): Promise<number> {
    if (this.isStopped()) return 0
    const now = this.now()
    const { mountedBefore, candidates } = this.collectSyncIdleCandidates(now)
    if (candidates.length === 0) return 0

    const eligibleIdle: IdleCandidate<TSessionResult>[] = []
    for (const candidate of candidates) {
      if (this.isStopped()) return 0
      if (await this.isSessionBusy(candidate.sessionKey, candidate.phiSessionId)) {
        this.lastUsedAtByKey.set(candidate.sessionKey, this.now())
        continue
      }
      eligibleIdle.push(candidate)
    }
    if (eligibleIdle.length === 0) return 0

    let reapedCount = 0
    for (const { candidate, reason } of this.selectCandidatesToReap(eligibleIdle, now)) {
      if (this.isStopped()) break
      if (await this.reapCandidate(candidate, reason, mountedBefore)) reapedCount += 1
    }
    return reapedCount
  }
}

export function createSessionIdleReaper<TSessionResult>(
  deps: SessionIdleReaperDeps<TSessionResult>
): SessionIdleReaper<TSessionResult> {
  return new SessionIdleReaper(deps)
}

export function createMainPerfSnapshotRecorder(deps: {
  getSessionLifecyclesCount: () => number
  getIdleReaperStats: () => Pick<SessionIdleReaperStats, 'mountedSessions' | 'totalReaped'>
  getActivePromptRunsCount: () => number
  getActiveRunnerRunsCount: () => number
  getQueuedRunnerRunsCount: () => number
  writeLog: (entry: {
    level: 'info'
    event: 'renderer_perf_snapshot'
    metadata: Record<string, unknown>
  }) => void
}): (snapshot: Record<string, unknown>) => {
  sessionLifecycles: number
  mountedSessions: number
  reapedIdleSessions: number
  activePromptRuns: number
  activeRunnerRuns: number
  queuedRunnerRuns: number
  rssMb: number
  heapUsedMb: number
} {
  return (snapshot) => {
    const mem = process.memoryUsage()
    const reaperStats = deps.getIdleReaperStats()
    const mainStats = {
      sessionLifecycles: deps.getSessionLifecyclesCount(),
      mountedSessions: reaperStats.mountedSessions,
      reapedIdleSessions: reaperStats.totalReaped,
      activePromptRuns: deps.getActivePromptRunsCount(),
      activeRunnerRuns: deps.getActiveRunnerRunsCount(),
      queuedRunnerRuns: deps.getQueuedRunnerRunsCount(),
      rssMb: Math.round((mem.rss / (1024 * 1024)) * 100) / 100,
      heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100
    }
    deps.writeLog({
      level: 'info',
      event: 'renderer_perf_snapshot',
      metadata: { renderer: snapshot, main: mainStats }
    })
    return mainStats
  }
}

export function wrapSessionSwitchWithIdleReaper<TArgs extends unknown[], TResult>(
  reaper: Pick<SessionIdleReaper<unknown>, 'touch'>,
  getSessionKey: () => string | null,
  switchFn: (...args: TArgs) => Promise<TResult>
): (...args: TArgs) => Promise<TResult> {
  return async (...args) => {
    const previousKey = getSessionKey()
    if (previousKey) reaper.touch(previousKey, { scheduleSweepIfOverCapacity: false })
    const result = await switchFn(...args)
    const nextKey = getSessionKey()
    if (nextKey) reaper.touch(nextKey)
    return result
  }
}
