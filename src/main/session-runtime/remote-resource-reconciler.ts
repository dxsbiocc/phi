export interface RemoteSessionReloadOutcome {
  readonly appliedInPlace: boolean
  readonly requiresSessionRefresh?: boolean
}

export interface RemoteReconcileTarget {
  readonly sessionKey: string
  readonly phiSessionId?: string
}

export interface RemoteResourceReconcilerDeps {
  readonly debounceMs?: number
  readonly timeoutMs?: number
  canonicalizeKey?(sessionKey: string): string
  listActiveRemoteSessions(): readonly RemoteReconcileTarget[]
  resolveRemoteSession(sessionKey: string): RemoteReconcileTarget | undefined
  isSessionBusy(sessionKey: string, phiSessionId: string | undefined): boolean | Promise<boolean>
  reloadSessionResourcesInPlace(
    sessionKey: string,
    phiSessionId: string | undefined
  ): Promise<RemoteSessionReloadOutcome>
  onSessionSynced?(target: RemoteReconcileTarget, epoch: number): void
  onSessionNeedsRefresh?(target: RemoteReconcileTarget, epoch: number, reason: string): void
  onLog?(event: string, metadata: Record<string, unknown>, sessionId?: string): void
}

export interface RemoteResourceReconciler {
  readonly currentEpoch: () => number
  notifyResourceChange(options?: { immediate?: boolean }): number
  scheduleSessionReconcile(sessionKey: string): boolean
  onSessionIdle(sessionKey: string): void
  ensureSyncedBeforePrompt(sessionKey: string): Promise<void>
  evictSession(sessionKey: string): void
  dispose(): void
}

interface PerSessionReconcileState {
  syncedEpoch: number
  pendingEpoch: number
  needsRefreshEpoch: number
  inFlight?: Promise<void>
}

const DEFAULT_DEBOUNCE_MS = 150
const DEFAULT_RECONCILE_TIMEOUT_MS = 30_000

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return promise
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Remote session resource reconcile timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * Level-triggered, monotonic-epoch reconciler for active SSH sessions.
 *
 * - Never blocks desktop UI IPCs.
 * - Coalesces rapid sidebar toggles via debounce + per-session single-flight trailing loops.
 * - Never interrupts running or approval-blocked turns (defers until idle or pre-prompt).
 * - Isolates per-session network/timeout failures so one unhealthy SSH host never impacts others.
 */
export function createRemoteResourceReconciler(
  deps: RemoteResourceReconcilerDeps
): RemoteResourceReconciler {
  const debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const timeoutMs = deps.timeoutMs ?? DEFAULT_RECONCILE_TIMEOUT_MS
  const canonicalKeyOf = (sessionKey: string): string =>
    deps.canonicalizeKey ? deps.canonicalizeKey(sessionKey) : sessionKey
  let resourceEpoch = 0
  let fanoutTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  const states = new Map<string, PerSessionReconcileState>()

  const stateFor = (sessionKey: string): PerSessionReconcileState => {
    const key = canonicalKeyOf(sessionKey)
    let state = states.get(key)
    if (!state) {
      state = { syncedEpoch: 0, pendingEpoch: 0, needsRefreshEpoch: 0 }
      states.set(key, state)
    }
    return state
  }

  const runSingleFlight = (
    target: RemoteReconcileTarget,
    options?: { bypassBusyCheck?: boolean }
  ): Promise<void> => {
    const key = canonicalKeyOf(target.sessionKey)
    const state = stateFor(target.sessionKey)
    if (state.inFlight) return state.inFlight

    const run = (async (): Promise<void> => {
      while (
        !disposed &&
        state.pendingEpoch > state.syncedEpoch &&
        state.pendingEpoch > state.needsRefreshEpoch
      ) {
        const attemptEpoch = state.pendingEpoch
        const liveTarget = deps.resolveRemoteSession(target.sessionKey)
        if (!liveTarget) {
          states.delete(key)
          return
        }
        if (!options?.bypassBusyCheck) {
          const busy = await Promise.resolve(
            deps.isSessionBusy(liveTarget.sessionKey, liveTarget.phiSessionId)
          ).catch(() => true)
          if (busy) {
            deps.onLog?.(
              'remote_resource_reconcile_deferred_busy',
              { sessionKey: liveTarget.sessionKey, pendingEpoch: attemptEpoch },
              liveTarget.phiSessionId
            )
            return
          }
        }
        try {
          const outcome = await withTimeout(
            deps.reloadSessionResourcesInPlace(liveTarget.sessionKey, liveTarget.phiSessionId),
            timeoutMs
          )
          if (outcome.appliedInPlace && outcome.requiresSessionRefresh !== true) {
            state.syncedEpoch = Math.max(state.syncedEpoch, attemptEpoch)
            deps.onSessionSynced?.(liveTarget, attemptEpoch)
            deps.onLog?.(
              'remote_resource_reconciled',
              { sessionKey: liveTarget.sessionKey, epoch: attemptEpoch },
              liveTarget.phiSessionId
            )
          } else {
            state.needsRefreshEpoch = Math.max(state.needsRefreshEpoch, attemptEpoch)
            deps.onSessionNeedsRefresh?.(liveTarget, attemptEpoch, 'requires_session_refresh')
            deps.onLog?.(
              'remote_resource_reconcile_needs_refresh',
              { sessionKey: liveTarget.sessionKey, epoch: attemptEpoch },
              liveTarget.phiSessionId
            )
            return
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          deps.onSessionNeedsRefresh?.(liveTarget, attemptEpoch, message)
          deps.onLog?.(
            'remote_resource_reconcile_failed',
            { sessionKey: liveTarget.sessionKey, epoch: attemptEpoch, message },
            liveTarget.phiSessionId
          )
          return
        }
      }
    })().finally(() => {
      if (states.get(key)?.inFlight === run) {
        state.inFlight = undefined
      }
    })

    state.inFlight = run
    return run
  }

  const stampActiveSessions = (epoch: number): void => {
    for (const target of deps.listActiveRemoteSessions()) {
      const state = stateFor(target.sessionKey)
      if (epoch > state.pendingEpoch) {
        state.pendingEpoch = epoch
      }
    }
  }

  const flushFanout = (): void => {
    fanoutTimer = undefined
    if (disposed) return
    for (const target of deps.listActiveRemoteSessions()) {
      const state = states.get(canonicalKeyOf(target.sessionKey))
      if (
        state &&
        state.pendingEpoch > state.syncedEpoch &&
        state.pendingEpoch > state.needsRefreshEpoch
      ) {
        void runSingleFlight(target)
      }
    }
  }

  const scheduleFanout = (immediate: boolean): void => {
    if (disposed) return
    if (fanoutTimer) {
      clearTimeout(fanoutTimer)
      fanoutTimer = undefined
    }
    if (immediate || debounceMs <= 0) {
      fanoutTimer = setTimeout(flushFanout, 0)
    } else {
      fanoutTimer = setTimeout(flushFanout, debounceMs)
    }
  }

  return {
    currentEpoch: () => resourceEpoch,
    notifyResourceChange(options) {
      resourceEpoch += 1
      stampActiveSessions(resourceEpoch)
      scheduleFanout(options?.immediate === true)
      return resourceEpoch
    },
    scheduleSessionReconcile(sessionKey) {
      const target = deps.resolveRemoteSession(sessionKey)
      if (!target) return false
      if (resourceEpoch === 0) resourceEpoch = 1
      const state = stateFor(target.sessionKey)
      if (state.pendingEpoch < resourceEpoch) {
        state.pendingEpoch = resourceEpoch
        scheduleFanout(false)
      } else if (
        state.pendingEpoch > state.syncedEpoch &&
        state.pendingEpoch > state.needsRefreshEpoch &&
        !fanoutTimer &&
        !state.inFlight
      ) {
        scheduleFanout(false)
      }
      return true
    },
    onSessionIdle(sessionKey) {
      if (disposed) return
      const key = canonicalKeyOf(sessionKey)
      const state = states.get(key)
      if (
        !state ||
        state.pendingEpoch <= state.syncedEpoch ||
        state.pendingEpoch <= state.needsRefreshEpoch
      ) {
        return
      }
      const target = deps.resolveRemoteSession(sessionKey)
      if (!target) {
        states.delete(key)
        return
      }
      void runSingleFlight(target)
    },
    async ensureSyncedBeforePrompt(sessionKey) {
      if (disposed) return
      const key = canonicalKeyOf(sessionKey)
      const state = states.get(key)
      if (!state) return
      if (state.inFlight) {
        await state.inFlight.catch(() => undefined)
      }
      if (state.pendingEpoch > state.syncedEpoch && state.pendingEpoch > state.needsRefreshEpoch) {
        const target = deps.resolveRemoteSession(sessionKey)
        if (!target) {
          states.delete(key)
          return
        }
        await runSingleFlight(target, { bypassBusyCheck: true }).catch(() => undefined)
      }
    },
    evictSession(sessionKey) {
      states.delete(canonicalKeyOf(sessionKey))
    },
    dispose() {
      disposed = true
      if (fanoutTimer) {
        clearTimeout(fanoutTimer)
        fanoutTimer = undefined
      }
      states.clear()
    }
  }
}

export interface AppRemoteResourceReconcilerDeps {
  readonly canonicalizeKey: (sessionKey: string) => string
  readonly phiSessionIdForKey: (sessionKey: string) => string | undefined
  readonly listLifecycleSessionKeys: () => Iterable<string>
  readonly hasActiveRuntimeSession: (sessionKey: string) => boolean
  readonly isSshPhiSession: (phiSessionId: string) => boolean
  readonly hasActiveForegroundPrompt: (
    sessionKey: string,
    phiSessionId: string | undefined
  ) => boolean
  readonly hasPendingBackgroundApproval: (phiSessionId: string) => boolean
  readonly reloadSessionResourcesInPlace: (
    sessionKey: string,
    phiSessionId: string | undefined
  ) => Promise<RemoteSessionReloadOutcome>
  readonly onClearLoadedSkills: (phiSessionId: string) => void
  readonly notifyPendingRefresh: () => void
  readonly writeLog: (entry: {
    readonly level: 'info' | 'warn'
    readonly event: string
    readonly sessionId?: string
    readonly metadata: Record<string, unknown>
  }) => void
}

export function createAppRemoteResourceReconciler(
  deps: AppRemoteResourceReconcilerDeps
): RemoteResourceReconciler {
  const resolveLiveRemoteSession = (sessionKey: string): RemoteReconcileTarget | undefined => {
    if (!deps.hasActiveRuntimeSession(sessionKey)) return undefined
    const phiSessionId = deps.phiSessionIdForKey(sessionKey)
    if (!phiSessionId || !deps.isSshPhiSession(phiSessionId)) return undefined
    return { sessionKey, phiSessionId }
  }

  return createRemoteResourceReconciler({
    canonicalizeKey: deps.canonicalizeKey,
    listActiveRemoteSessions: () => {
      const targets: RemoteReconcileTarget[] = []
      const seen = new Set<string>()
      for (const sessionKey of deps.listLifecycleSessionKeys()) {
        const canonical = deps.canonicalizeKey(sessionKey)
        if (seen.has(canonical)) continue
        seen.add(canonical)
        const target = resolveLiveRemoteSession(sessionKey)
        if (target) targets.push(target)
      }
      return targets
    },
    resolveRemoteSession: resolveLiveRemoteSession,
    isSessionBusy: (sessionKey, phiSessionId) =>
      deps.hasActiveForegroundPrompt(sessionKey, phiSessionId) ||
      Boolean(phiSessionId && deps.hasPendingBackgroundApproval(phiSessionId)),
    reloadSessionResourcesInPlace: deps.reloadSessionResourcesInPlace,
    onSessionSynced: (target) => {
      if (target.phiSessionId) deps.onClearLoadedSkills(target.phiSessionId)
    },
    onSessionNeedsRefresh: (_target, _epoch, reason) => {
      if (reason === 'requires_session_refresh') {
        deps.notifyPendingRefresh()
      }
    },
    onLog: (event, metadata, sessionId) => {
      deps.writeLog({
        level: event.endsWith('_failed') ? 'warn' : 'info',
        event,
        ...(sessionId ? { sessionId } : {}),
        metadata
      })
    }
  })
}
