import { getProject, getProjectByCwd, type PermissionMode } from '../agent/projects'
import type { CurrentSessionPayload } from '../agent/session/current-session-reads'
import {
  isStaleSessionError,
  type SessionLifecycleRecord
} from '../agent/session/session-lifecycle'
import { createPhiSession, findPhiSessionById } from '../agent/session/session-store'
import { phiOnlySessionPath } from '../agent/session/sessions'
import type { BrowserWorkspaceRegistry } from '../browser/browser-workspace-registry'
import { messageContentTitleText } from '../../shared/sessionTitle'
import { browserPresentationSessionId } from '../../shared/browserSessionScope'
import type { PromptRunRegistry } from '../app-state/prompt-run-registry'
import type { SessionKeyRegistry } from '../app-state/session-key-registry'
import type { SessionLifecycleRegistry } from '../app-state/session-lifecycle-registry'
import type { SessionPreferenceTable } from '../app-state/session-preferences'
import type { SessionState } from '../app-state/session-state'
import type { SessionKeyLinking } from './session-key-linking'
import type { SessionResolution } from './session-resolution'
import type { ThinkingLevel } from '../agent/runtime/model-thinking-levels'

interface SwitchingPromptRun {
  phiSessionId: string
  runId: string
  cancelled: boolean
}

interface LoadedSkillNames {
  delete(phiSessionId: string): boolean
  has?(phiSessionId: string): boolean
}

export interface SessionSwitchingStores {
  getProject: typeof getProject
  getProjectByCwd: typeof getProjectByCwd
  createPhiSession: typeof createPhiSession
  findPhiSessionById?: typeof findPhiSessionById
}

const defaultStores: SessionSwitchingStores = {
  getProject,
  getProjectByCwd,
  createPhiSession,
  findPhiSessionById
}

export interface SessionSwitchingDeps<TSessionResult, TPromptRun extends SwitchingPromptRun> {
  state: {
    sessionState: Pick<SessionState, 'sessionKey' | 'selectedModel' | 'switchTo'>
    sessionKeys: Pick<
      SessionKeyRegistry,
      'createKey' | 'createPhiKey' | 'canonicalize' | 'phiSessionIdFor'
    >
    lifecycles: Pick<SessionLifecycleRegistry<TSessionResult>, 'forKey'> &
      Partial<Pick<SessionLifecycleRegistry<TSessionResult>, 'entries'>>
    promptRuns: Pick<PromptRunRegistry<TPromptRun>, 'activeRun' | 'advanceGeneration'> &
      Partial<Pick<PromptRunRegistry<TPromptRun>, 'activeEntries' | 'manualCompactionIds'>>
    permissionModes: Pick<SessionPreferenceTable<PermissionMode>, 'set'>
  }
  sessions: {
    linkPhiManagedSessionKey: SessionKeyLinking['linkPhiManagedSessionKey']
    resolveSessionPermissionMode: SessionResolution['resolveSessionPermissionMode']
    getCurrentSessionPayload: () => CurrentSessionPayload
    getNoProjectTaskFolder: () => string
  }
  creation: {
    getSelectedThinkingLevel: () => ThinkingLevel
    ensureRemoteProjectAnchor: (projectId: string) => string
  }
  invalidation: {
    loadedSkillNamesBySession: LoadedSkillNames
    cancelBrowserRun: (run: TPromptRun) => void
    cleanupBrowserRunTabs: (run: TPromptRun) => Promise<void>
    cancelPendingRunWaits: (scope?: { sessionId: string; runId?: string }) => void
    /** True while a plan step or background agent still owns the old runtime session. */
    hasActiveBackgroundWork?: (phiSessionId: string) => Promise<boolean>
    /** True while a session has foreground turns, approvals, input prompts, or compaction. */
    hasInFlightWork?: (
      sessionKey: string,
      phiSessionId: string | undefined
    ) => Promise<boolean> | boolean
    /** Synchronous pre-advance guard preventing TOCTOU races with newly started work. */
    hasSyncInFlightWork?: (sessionKey: string, phiSessionId: string | undefined) => boolean
    /** True while a foreground prompt or compaction owns the runtime turn right now. */
    hasActiveForegroundPrompt?: (sessionKey: string, phiSessionId: string | undefined) => boolean
    /** Non-destructive reload for skills, persona, and new agents when rebuild is deferred. */
    reloadSessionResourcesInPlace?: (
      sessionKey: string,
      phiSessionId: string | undefined
    ) => Promise<{ appliedInPlace: boolean; requiresSessionRefresh?: boolean }>
    /** Schedules monotonic-epoch in-place reconciliation for live remote SSH sessions. */
    reconcileRemoteSession?: (sessionKey: string) => boolean
    /** Evicts per-session remote reconciler state when a session is torn down. */
    evictRemoteSession?: (sessionKey: string) => void
    /** Called when an invalidation stays deferred so pending refreshes remain visible/logged. */
    notifyPendingRefresh?: (details: {
      sessionKey: string
      phiSessionId: string | undefined
      inPlaceReloaded: boolean
      requiresSessionRefresh: boolean
    }) => void
    /** Shutdown still aborts everything, so it never defers cleanup. */
    isCleanupStarted?: () => boolean
    cleanupSessionRecord: (
      record: SessionLifecycleRecord<TSessionResult> | null,
      options?: { cancelApprovals?: boolean; abort?: boolean }
    ) => Promise<void>
  }
  browser: {
    getRegistry: () => Pick<BrowserWorkspaceRegistry, 'setActiveSession'> | null | undefined
  }
  events: {
    notifySessionChanged: () => void
    writeAppLog: (entry: {
      level?: 'info' | 'warn' | 'error'
      event: 'browser_presentation_transition_failed' | 'session_invalidation_deferred'
      sessionId?: string
      metadata?: Record<string, unknown>
    }) => void
  }
  stores?: SessionSwitchingStores
}

export interface SessionSwitching<TSessionResult> {
  createPhiManagedSession: (
    cwd: string,
    permissionMode: PermissionMode,
    title?: string
  ) => { path: string; sessionId: string; permissionMode: PermissionMode }
  createRemoteManagedSession: (projectId: string) => {
    path: string
    sessionId: string
    cwd: string
    permissionMode: PermissionMode
  }
  getCurrentResolvedSession: () => Promise<TSessionResult | null>
  invalidateAgentSession: (options?: { readonly preferRemoteInPlace?: boolean }) => Promise<void>
  /** Immediately retires cached sessions bound to a superseded SSH host so Reconnect starts fresh. */
  invalidateRemoteHostSessions: (
    hostProfileId: string,
    options?: { readonly onlyMatching?: (result: TSessionResult) => boolean }
  ) => Promise<void>
  /** Applies a deferred invalidation, or returns undefined when there is nothing to replay. */
  flushPendingInvalidation: (sessionKey?: string) => Promise<void> | void
  clearPendingInvalidation: (phiSessionId: string | undefined) => void
  clearPendingInvalidations: () => void
  disposeAndSwitchSession: (
    path: string | undefined,
    cwd?: string,
    permissionMode?: PermissionMode,
    options?: { notify?: boolean }
  ) => Promise<CurrentSessionPayload>
}

type SessionCreationOperations<TSessionResult> = Pick<
  SessionSwitching<TSessionResult>,
  'createPhiManagedSession' | 'createRemoteManagedSession'
>

function createSessionCreationOperations<TSessionResult, TPromptRun extends SwitchingPromptRun>(
  deps: SessionSwitchingDeps<TSessionResult, TPromptRun>,
  stores: SessionSwitchingStores
): SessionCreationOperations<TSessionResult> {
  const createPhiManagedSession: SessionSwitching<TSessionResult>['createPhiManagedSession'] = (
    cwd,
    permissionMode,
    title
  ) => {
    const project = stores.getProjectByCwd(cwd)
    const model =
      deps.state.sessionState.selectedModel !== undefined
        ? deps.state.sessionState.selectedModel
        : (project?.defaultModel ?? null)
    const sessionTitle = messageContentTitleText(title)
    const session = stores.createPhiSession({
      kind: project ? 'project' : 'ordinary',
      projectId: project?.id ?? null,
      cwd,
      cwdRealPath: project?.workingDirectoryRealPath ?? cwd,
      ...(sessionTitle ? { title: sessionTitle } : {}),
      permissionMode,
      model,
      thinkingLevel: project?.defaultThinkingLevel ?? deps.creation.getSelectedThinkingLevel()
    })
    const path = phiOnlySessionPath(session.sessionId)
    const key = deps.state.sessionKeys.createPhiKey(session.sessionId, cwd)
    deps.sessions.linkPhiManagedSessionKey(key, cwd, session.sessionId)
    deps.state.permissionModes.set(deps.state.sessionKeys.canonicalize(key), permissionMode)
    return { path, sessionId: session.sessionId, permissionMode }
  }

  const createRemoteManagedSession: SessionSwitching<TSessionResult>['createRemoteManagedSession'] =
    (projectId) => {
      const project = stores.getProject(projectId)
      if (!project || project.location.kind !== 'ssh') throw new Error('远程项目不存在')
      const cwd = deps.creation.ensureRemoteProjectAnchor(project.id)
      const model =
        deps.state.sessionState.selectedModel !== undefined &&
        deps.state.sessionState.selectedModel !== null
          ? deps.state.sessionState.selectedModel
          : (project.defaultModel ?? null)
      const session = stores.createPhiSession({
        kind: 'project',
        projectId: project.id,
        projectLocation: project.location,
        cwd,
        cwdRealPath: cwd,
        remoteRuntime: 'rpc',
        permissionMode: project.permissionMode,
        model,
        thinkingLevel: project.defaultThinkingLevel ?? deps.creation.getSelectedThinkingLevel()
      })
      const path = phiOnlySessionPath(session.sessionId)
      const key = deps.state.sessionKeys.createPhiKey(session.sessionId, cwd)
      deps.sessions.linkPhiManagedSessionKey(key, cwd, session.sessionId)
      deps.state.permissionModes.set(
        deps.state.sessionKeys.canonicalize(key),
        project.permissionMode
      )
      return { path, sessionId: session.sessionId, cwd, permissionMode: project.permissionMode }
    }

  return { createPhiManagedSession, createRemoteManagedSession }
}

async function hasInFlightSessionWork<TSessionResult, TPromptRun extends SwitchingPromptRun>(
  deps: SessionSwitchingDeps<TSessionResult, TPromptRun>,
  sessionKey: string,
  phiSessionId: string | undefined
): Promise<boolean> {
  // Shutdown must still abort everything, so it never defers cleanup.
  if (deps.invalidation.isCleanupStarted?.() === true) return false
  if (deps.state.promptRuns.activeRun(sessionKey)) return true
  if (phiSessionId && deps.state.promptRuns.manualCompactionIds?.has(phiSessionId)) return true
  try {
    if (
      phiSessionId &&
      (await deps.invalidation.hasActiveBackgroundWork?.(phiSessionId)) === true
    ) {
      return true
    }
    if ((await deps.invalidation.hasInFlightWork?.(sessionKey, phiSessionId)) === true) {
      return true
    }
  } catch {
    // Protect running work when an activity probe cannot answer.
    return true
  }
  return false
}

function hasSynchronousInFlightWork<TSessionResult, TPromptRun extends SwitchingPromptRun>(
  deps: SessionSwitchingDeps<TSessionResult, TPromptRun>,
  sessionKey: string,
  phiSessionId: string | undefined
): boolean {
  if (deps.invalidation.isCleanupStarted?.() === true) return false
  if (deps.state.promptRuns.activeRun(sessionKey)) return true
  if (phiSessionId && deps.state.promptRuns.manualCompactionIds?.has(phiSessionId)) return true
  try {
    if (deps.invalidation.hasSyncInFlightWork?.(sessionKey, phiSessionId) === true) return true
  } catch {
    return true
  }
  return false
}

function hasActiveForegroundTurn<TSessionResult, TPromptRun extends SwitchingPromptRun>(
  deps: SessionSwitchingDeps<TSessionResult, TPromptRun>,
  sessionKey: string,
  phiSessionId: string | undefined
): boolean {
  if (deps.state.promptRuns.activeRun(sessionKey)) return true
  if (phiSessionId && deps.state.promptRuns.manualCompactionIds?.has(phiSessionId)) return true
  return deps.invalidation.hasActiveForegroundPrompt?.(sessionKey, phiSessionId) === true
}

export function createSessionSwitching<TSessionResult, TPromptRun extends SwitchingPromptRun>(
  deps: SessionSwitchingDeps<TSessionResult, TPromptRun>
): SessionSwitching<TSessionResult> {
  const stores = deps.stores ?? defaultStores
  const sessionCreation = createSessionCreationOperations(deps, stores)

  const getCurrentResolvedSession = async (): Promise<TSessionResult | null> => {
    const lifecycle = deps.state.lifecycles.forKey(deps.state.sessionState.sessionKey)
    const record = lifecycle.currentRecord
    if (!record) return null

    try {
      const result = await record.promise
      return lifecycle.isCurrent(record) ? result : null
    } catch (error) {
      if (!isStaleSessionError(error)) {
        throw error
      }
      return null
    }
  }

  // A skip must survive until the in-flight work or async jobs it protected have settled.
  // Keyed by phiSessionId (or canonical sessionKey before materialization) so repeated
  // invalidations of one session coalesce into a single replay across conversation switches.
  let invalidationEpoch = 0
  const pendingInvalidations = new Map<string, number>()
  const reloadedInPlaceEpochs = new Map<string, number>()
  type SessionOp = { kind: 'invalidate' | 'flush'; promise: Promise<void> }
  const activeOps = new Map<string, SessionOp>()

  const resolveSessionIdentity = (
    sessionKey: string
  ): { phiSessionId: string | undefined; invalidationKey: string; canonicalKey: string } => {
    const activeRun = deps.state.promptRuns.activeRun(sessionKey)
    const canonicalKey = deps.state.sessionKeys.canonicalize(sessionKey)
    const phiSessionId =
      deps.state.sessionKeys.phiSessionIdFor(sessionKey) ?? activeRun?.phiSessionId
    return {
      phiSessionId,
      canonicalKey,
      invalidationKey: phiSessionId ?? canonicalKey
    }
  }

  const opLookupKeys = (
    phiSessionId: string | undefined,
    invalidationKey: string,
    canonicalKey: string
  ): string[] => {
    const keys = [invalidationKey]
    if (phiSessionId && phiSessionId !== invalidationKey) keys.push(phiSessionId)
    if (canonicalKey !== invalidationKey && canonicalKey !== phiSessionId) keys.push(canonicalKey)
    return keys
  }

  const findActiveOp = (
    phiSessionId: string | undefined,
    invalidationKey: string,
    canonicalKey: string
  ): SessionOp | undefined => {
    for (const key of opLookupKeys(phiSessionId, invalidationKey, canonicalKey)) {
      const existing = activeOps.get(key)
      if (existing) return existing
    }
    return undefined
  }

  const enqueueSessionOp = (
    keys: readonly string[],
    kind: SessionOp['kind'],
    run: (previous: SessionOp | undefined) => Promise<void>
  ): SessionOp => {
    let previous: SessionOp | undefined
    for (const key of keys) {
      previous = activeOps.get(key)
      if (previous) break
    }
    const op: SessionOp = { kind, promise: Promise.resolve() }
    for (const key of keys) activeOps.set(key, op)
    op.promise = (async () => {
      try {
        await run(previous)
      } finally {
        for (const key of keys) {
          if (activeOps.get(key) === op) activeOps.delete(key)
        }
      }
    })()
    return op
  }

  const clearPendingInvalidation = (phiSessionId: string | undefined): void => {
    if (!phiSessionId) return
    pendingInvalidations.delete(phiSessionId)
    reloadedInPlaceEpochs.delete(phiSessionId)
  }

  const applyInvalidation = async (
    sessionKey: string,
    options: { abort: boolean; deferEpoch?: number }
  ): Promise<void> => {
    const { phiSessionId, invalidationKey } = resolveSessionIdentity(sessionKey)
    if (!options.abort && hasSynchronousInFlightWork(deps, sessionKey, phiSessionId)) {
      await deferSessionInvalidation(
        sessionKey,
        phiSessionId,
        invalidationKey,
        options.deferEpoch ?? ++invalidationEpoch,
        { allowInPlaceReload: false }
      )
      return
    }
    pendingInvalidations.delete(invalidationKey)
    reloadedInPlaceEpochs.delete(invalidationKey)
    if (phiSessionId) {
      pendingInvalidations.delete(phiSessionId)
      reloadedInPlaceEpochs.delete(phiSessionId)
      deps.invalidation.loadedSkillNamesBySession.delete(phiSessionId)
    }
    const lifecycle = deps.state.lifecycles.forKey(sessionKey)
    const previous = lifecycle.advance()
    deps.invalidation.evictRemoteSession?.(sessionKey)
    deps.state.promptRuns.advanceGeneration(sessionKey)
    if (options.abort) {
      const activePromptRun = deps.state.promptRuns.activeRun(sessionKey)
      if (activePromptRun) {
        activePromptRun.cancelled = true
        deps.invalidation.cancelBrowserRun(activePromptRun)
        void deps.invalidation.cleanupBrowserRunTabs(activePromptRun)
      }
      const waitScope = activePromptRun
        ? { sessionId: activePromptRun.phiSessionId, runId: activePromptRun.runId }
        : phiSessionId
          ? { sessionId: phiSessionId }
          : undefined
      if (waitScope || deps.invalidation.isCleanupStarted?.() === true) {
        deps.invalidation.cancelPendingRunWaits(waitScope)
      }
    }
    deps.events.notifySessionChanged()
    void deps.invalidation.cleanupSessionRecord(previous, {
      cancelApprovals: false,
      abort: options.abort
    })
  }

  const deferSessionInvalidation = async (
    sessionKey: string,
    phiSessionId: string | undefined,
    invalidationKey: string,
    epoch: number,
    options: { allowInPlaceReload: boolean }
  ): Promise<void> => {
    pendingInvalidations.set(invalidationKey, epoch)
    let inPlaceReloaded = false
    let requiresSessionRefresh = true
    if (
      options.allowInPlaceReload &&
      deps.invalidation.reloadSessionResourcesInPlace &&
      reloadedInPlaceEpochs.get(invalidationKey) !== epoch &&
      !hasActiveForegroundTurn(deps, sessionKey, phiSessionId)
    ) {
      reloadedInPlaceEpochs.set(invalidationKey, epoch)
      try {
        const outcome = await deps.invalidation.reloadSessionResourcesInPlace(
          sessionKey,
          phiSessionId
        )
        inPlaceReloaded = outcome.appliedInPlace
        requiresSessionRefresh = outcome.requiresSessionRefresh === true || !outcome.appliedInPlace
        if (phiSessionId && outcome.appliedInPlace) {
          deps.invalidation.loadedSkillNamesBySession.delete(phiSessionId)
        }
      } catch {
        inPlaceReloaded = false
        requiresSessionRefresh = true
      }
    }
    deps.events.writeAppLog({
      level: 'info',
      event: 'session_invalidation_deferred',
      ...(phiSessionId ? { sessionId: phiSessionId } : {}),
      metadata: { inPlaceReloaded, requiresSessionRefresh }
    })
    deps.invalidation.notifyPendingRefresh?.({
      sessionKey,
      phiSessionId,
      inPlaceReloaded,
      requiresSessionRefresh
    })
  }

  const candidateInvalidationKeys = (): string[] => {
    const candidates: string[] = []
    const seenCanonical = new Set<string>()
    const addCandidate = (sessionKey: string): void => {
      const canonicalKey = deps.state.sessionKeys.canonicalize(sessionKey)
      if (seenCanonical.has(canonicalKey)) return
      seenCanonical.add(canonicalKey)
      candidates.push(sessionKey)
    }
    for (const [sessionKey] of deps.state.lifecycles.entries?.() ?? []) {
      addCandidate(sessionKey)
    }
    for (const [sessionKey] of deps.state.promptRuns.activeEntries?.() ?? []) {
      addCandidate(sessionKey)
    }
    addCandidate(deps.state.sessionState.sessionKey)
    return candidates
  }

  const runSessionInvalidationTarget = async (
    sessionKey: string,
    canonicalCurrentKey: string,
    epoch: number,
    previousOp: SessionOp | undefined,
    preferRemoteInPlace: boolean
  ): Promise<void> => {
    if (previousOp) {
      await previousOp.promise.catch(() => undefined)
    }
    const { phiSessionId, invalidationKey, canonicalKey } = resolveSessionIdentity(sessionKey)
    const lifecycle = deps.state.lifecycles.forKey(sessionKey)
    const activeRun = deps.state.promptRuns.activeRun(sessionKey)
    const hasLoadedSkills = Boolean(
      phiSessionId && deps.invalidation.loadedSkillNamesBySession.has?.(phiSessionId)
    )
    const hasPending = pendingInvalidations.has(invalidationKey)
    if (!lifecycle.currentRecord && !activeRun && !hasLoadedSkills && !hasPending) {
      return
    }
    if (preferRemoteInPlace && deps.invalidation.reconcileRemoteSession?.(sessionKey)) {
      return
    }
    // Non-current sessions stay untouched and mark stale lazily until their own next prompt;
    // idle current sessions retire cleanly without abort semantics when no work/async job runs.
    const isCurrentSession = canonicalKey === canonicalCurrentKey
    if (!isCurrentSession || (await hasInFlightSessionWork(deps, sessionKey, phiSessionId))) {
      await deferSessionInvalidation(sessionKey, phiSessionId, invalidationKey, epoch, {
        allowInPlaceReload: isCurrentSession
      })
      return
    }
    await applyInvalidation(sessionKey, { abort: false, deferEpoch: epoch })
  }

  const invalidateAgentSession = async (options?: {
    readonly preferRemoteInPlace?: boolean
  }): Promise<void> => {
    const isShutdown = deps.invalidation.isCleanupStarted?.() === true
    const targets = candidateInvalidationKeys()
    if (isShutdown) {
      for (const sessionKey of targets) {
        await applyInvalidation(sessionKey, { abort: true })
      }
      return
    }
    const preferRemoteInPlace = options?.preferRemoteInPlace === true
    const canonicalCurrentKey = deps.state.sessionKeys.canonicalize(
      deps.state.sessionState.sessionKey
    )
    const epoch = ++invalidationEpoch
    // Register every per-session invalidation op synchronously before awaiting async probes,
    // so any prompt submitted mid-probe waits on flushPending rather than racing lifecycle.advance().
    const operations = targets.map((sessionKey) => {
      const { phiSessionId, invalidationKey, canonicalKey } = resolveSessionIdentity(sessionKey)
      return enqueueSessionOp(
        opLookupKeys(phiSessionId, invalidationKey, canonicalKey),
        'invalidate',
        (previous) =>
          runSessionInvalidationTarget(
            sessionKey,
            canonicalCurrentKey,
            epoch,
            previous,
            preferRemoteInPlace
          )
      ).promise
    })
    await Promise.all(operations)
  }

  const invalidateRemoteHostSessions = async (
    hostProfileId: string,
    options?: { readonly onlyMatching?: (result: TSessionResult) => boolean }
  ): Promise<void> => {
    if (!hostProfileId) return
    const onlyMatching = options?.onlyMatching
    const targets = candidateInvalidationKeys().filter((sessionKey) => {
      const { phiSessionId } = resolveSessionIdentity(sessionKey)
      if (!phiSessionId) return false
      const manifest = (stores.findPhiSessionById ?? findPhiSessionById)(phiSessionId)
      const manifestHostId =
        manifest?.projectLocation?.kind === 'ssh'
          ? manifest.projectLocation.hostProfileId
          : manifest?.projectId
            ? (() => {
                const project = stores.getProject(manifest.projectId)
                return project?.location.kind === 'ssh'
                  ? project.location.hostProfileId
                  : undefined
              })()
            : undefined
      return manifestHostId === hostProfileId
    })
    if (targets.length === 0) return
    const epoch = ++invalidationEpoch
    const operations = targets.map((sessionKey) => {
      const { phiSessionId, invalidationKey, canonicalKey } = resolveSessionIdentity(sessionKey)
      return enqueueSessionOp(
        opLookupKeys(phiSessionId, invalidationKey, canonicalKey),
        'invalidate',
        async (previous) => {
          if (previous) await previous.promise.catch(() => undefined)
          const lifecycle = deps.state.lifecycles.forKey(sessionKey)
          if (!lifecycle.currentRecord && !pendingInvalidations.has(invalidationKey)) return
          if (onlyMatching) {
            const resolved = lifecycle.currentResolvedResult()
            if (!resolved || !onlyMatching(resolved)) return
          }
          await applyInvalidation(sessionKey, { abort: false, deferEpoch: epoch })
        }
      ).promise
    })
    await Promise.all(operations)
  }

  const flushPendingInvalidation = (
    sessionKey = deps.state.sessionState.sessionKey
  ): Promise<void> | void => {
    const { phiSessionId, invalidationKey, canonicalKey } = resolveSessionIdentity(sessionKey)
    const inFlight = findActiveOp(phiSessionId, invalidationKey, canonicalKey)
    const pendingKey = pendingInvalidations.has(invalidationKey)
      ? invalidationKey
      : phiSessionId && pendingInvalidations.has(phiSessionId)
        ? phiSessionId
        : undefined
    if (!inFlight && !pendingKey) return
    // Coalesce concurrent prompt flushes while waiting for any active invalidation probe first.
    if (inFlight?.kind === 'flush') return inFlight.promise
    const keys = opLookupKeys(phiSessionId, pendingKey ?? invalidationKey, canonicalKey)
    return enqueueSessionOp(keys, 'flush', async (previous) => {
      if (previous) await previous.promise.catch(() => undefined)
      const resolved = resolveSessionIdentity(sessionKey)
      const effectiveKey = pendingInvalidations.has(resolved.invalidationKey)
        ? resolved.invalidationKey
        : resolved.phiSessionId && pendingInvalidations.has(resolved.phiSessionId)
          ? resolved.phiSessionId
          : pendingKey
      if (!effectiveKey) return
      const pendingEpoch = pendingInvalidations.get(effectiveKey)
      if (pendingEpoch === undefined) return
      if (await hasInFlightSessionWork(deps, sessionKey, resolved.phiSessionId)) {
        await deferSessionInvalidation(
          sessionKey,
          resolved.phiSessionId,
          effectiveKey,
          pendingEpoch,
          { allowInPlaceReload: true }
        )
        return
      }
      if (!pendingInvalidations.has(effectiveKey)) return
      await applyInvalidation(sessionKey, {
        abort: deps.invalidation.isCleanupStarted?.() === true,
        deferEpoch: pendingEpoch
      })
    }).promise
  }

  const clearPendingInvalidations = (): void => {
    pendingInvalidations.clear()
    reloadedInPlaceEpochs.clear()
    activeOps.clear()
  }

  // A user-visible conversation switch points future getAgentSession() calls at a
  // different file/cwd/permission mode. It deliberately does not abort the old
  // session: switching conversations is navigation, not stop.
  const disposeAndSwitchSession: SessionSwitching<TSessionResult>['disposeAndSwitchSession'] =
    async (
      path,
      cwd = deps.sessions.getNoProjectTaskFolder(),
      permissionMode = 'auto',
      options = {}
    ) => {
      // A deferred invalidation stays pending across switches: it is keyed by session and
      // replays before that session's next prompt, whichever conversation is current.
      deps.state.sessionState.switchTo(path, cwd, permissionMode, {
        createSessionKey: deps.state.sessionKeys.createKey.bind(deps.state.sessionKeys),
        resolveSessionPermissionMode: deps.sessions.resolveSessionPermissionMode,
        resolveSessionKeyAlias: deps.state.sessionKeys.canonicalize.bind(deps.state.sessionKeys),
        sessionPermissionModes: deps.state.permissionModes
      })
      const target = deps.sessions.getCurrentSessionPayload()
      try {
        await deps.browser
          .getRegistry()
          ?.setActiveSession(browserPresentationSessionId(target.phiSessionId))
      } catch {
        deps.events.writeAppLog({
          level: 'error',
          event: 'browser_presentation_transition_failed'
        })
      }
      if (options.notify !== false) {
        deps.events.notifySessionChanged()
      }
      return target
    }

  return {
    ...sessionCreation,
    getCurrentResolvedSession,
    invalidateAgentSession,
    invalidateRemoteHostSessions,
    flushPendingInvalidation,
    clearPendingInvalidation,
    clearPendingInvalidations,
    disposeAndSwitchSession
  }
}
