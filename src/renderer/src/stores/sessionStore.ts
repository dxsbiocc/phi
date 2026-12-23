import { create } from 'zustand'
import type { ProjectLocation } from '../../../shared/projectLocation'
import type { WorkMode } from '../../../shared/sessionMode'
import {
  type AgentEventReducerState,
  agentEventTranscript,
  createAgentEventReducerState,
  replaceAgentEventMessages,
  updateAgentEventMessages
} from '../lib/agentEventReducer'
import {
  idleSessionRuntimeState,
  mergeSessionRuntimeState,
  patchSessionSummariesFromCurrent,
  projectRefreshPatch,
  resolveAcknowledgedSessionRuntime,
  sessionRuntimeStateFrom,
  sessionRuntimeStateIsBusy,
  sessionRuntimeStateNeedsAcknowledgement,
  sessionRuntimeStatesEqual
} from '../lib/sessionRuntimeState'
import {
  MAX_CACHED_SESSION_AGENT_STATES,
  MAX_IDLE_CACHED_SESSION_AGENT_BYTES,
  SessionAgentEventCache,
  pruneCachedSessionAgentEventStates,
  sessionAgentEventStateHasLiveWork,
  setCachedSessionAgentEventState
} from '../lib/sessionAgentEventCache'
import { orderSessionsForDisplay } from '../lib/sessionOrder'
import { sessionTitleFromTranscript } from '../lib/sessionTitles'
import { getRendererApi } from '../lib/rendererApi'
import { lookupProjectIdForSession, registerSessionProject } from '../lib/projectSessionRefresh'
import {
  recordProjectRefreshBump,
  registerRendererPerfLiveStateProvider
} from '../lib/rendererPerfDiagnostics'
import { messageContentTitleText } from '../../../shared/sessionTitle'
import type {
  AgentUserInteractionRequest,
  AgentUserInteractionResponse,
  ChatItem,
  CurrentSession,
  PermissionMode,
  SessionRuntimeState,
  SessionSummary,
  ToolApprovalRequest,
  ToolApprovalResponseOptions
} from '../types'
import {
  addPendingApproval,
  addPendingUserInteraction,
  bindPendingRequestLifecycleCallbacks,
  carryPendingSessionRequests,
  clearPendingApprovals,
  clearPendingUserInteractions,
  hasPendingOrQueuedSessionRequest,
  pendingApprovalsBySession,
  pendingUserInteractionsBySession,
  queuedApprovalsBySession,
  queuedUserInteractionsBySession,
  reconcileRuntimeAfterPendingRequestSettled,
  reconcileRuntimeStateWithPendingRequests,
  removePendingApproval,
  removePendingUserInteraction,
  sessionStateKey,
  sessionStateKeyFromAgentEvent,
  sessionStateKeyFromAgentUserInteraction,
  sessionStateKeyFromToolApproval
} from './sessionPendingRequests'

export {
  addPendingApproval,
  addPendingUserInteraction,
  carryPendingSessionRequests,
  clearPendingApprovals,
  clearPendingUserInteractions,
  pendingApprovalsBySession,
  pendingUserInteractionsBySession,
  queuedApprovalsBySession,
  queuedUserInteractionsBySession,
  reconcileRuntimeAfterPendingRequestSettled,
  reconcileRuntimeStateWithPendingRequests,
  removePendingApproval,
  removePendingUserInteraction,
  sessionStateKey,
  sessionStateKeyFromAgentEvent,
  sessionStateKeyFromAgentUserInteraction,
  sessionStateKeyFromToolApproval
}

export const sessionRuntimeStates = new Map<string, SessionRuntimeState>()
export function captureSessionRuntimeSnapshot(): ReadonlyMap<string, SessionRuntimeState> {
  return new Map(sessionRuntimeStates)
}

export const sessionAgentEventStates = new SessionAgentEventCache()
export { MAX_CACHED_SESSION_AGENT_STATES, MAX_IDLE_CACHED_SESSION_AGENT_BYTES }

// Temporary child-run tabs subscribe to their owning session even when another chat is active.
const sessionEventListeners = new Map<string, Set<() => void>>()

export function subscribeSessionEvents(key: string, listener: () => void): () => void {
  const listeners = sessionEventListeners.get(key) ?? new Set<() => void>()
  listeners.add(listener)
  sessionEventListeners.set(key, listeners)
  return () => {
    if (
      listeners.delete(listener) &&
      listeners.size === 0 &&
      sessionEventListeners.get(key) === listeners
    ) {
      sessionEventListeners.delete(key)
      scheduleSessionAgentCachePrune(key)
    }
  }
}

export function notifySessionEventListeners(key?: string): void {
  if (key !== undefined) sessionEventListeners.get(key)?.forEach((listener) => listener())
  else for (const listeners of sessionEventListeners.values()) listeners.forEach((l) => l())
}

function isProtectedSessionAgentCacheKey(candidate: string): boolean {
  const runtime = sessionRuntimeStates.get(candidate)
  if (
    candidate === useSessionStore.getState().activeAgentEventStateKey ||
    sessionEventListeners.has(candidate) ||
    hasPendingOrQueuedSessionRequest(candidate) ||
    sessionAgentCacheReleasePending.has(candidate) ||
    sessionRuntimeStateIsBusy(runtime)
  ) {
    return true
  }
  const state = sessionAgentEventStates.get(candidate)
  // Failed/interrupted runs can leave streaming block IDs without a message_end.
  // A terminal runtime fact releases these stale IDs, but not running child jobs.
  return !!state && sessionAgentEventStateHasLiveWork(state, !runtime?.lastRunOutcome)
}

let sessionAgentCachePruneScheduled = false
const sessionAgentCacheReleasePending = new Set<string>()
function scheduleSessionAgentCachePrune(releasedKey?: string | null): void {
  if (releasedKey) {
    if (!sessionAgentEventStates.has(releasedKey)) return
    sessionAgentCacheReleasePending.add(releasedKey)
  }
  if (sessionAgentCachePruneScheduled) return
  sessionAgentCachePruneScheduled = true
  // Runtime/approval changes precede the reducer's terminal event commit. Keep
  // releasing entries protected until the entire synchronous event batch ends,
  // not just the first terminal reducer call.
  queueMicrotask(() => {
    sessionAgentCachePruneScheduled = false
    sessionAgentCacheReleasePending.clear()
    pruneCachedSessionAgentEventStates(sessionAgentEventStates, isProtectedSessionAgentCacheKey)
  })
}

bindPendingRequestLifecycleCallbacks({
  onReleaseSessionKey: (key) => scheduleSessionAgentCachePrune(key),
  onNotifySessionListeners: (key) => notifySessionEventListeners(key)
})

export function isSessionAgentEventHistoryComplete(key: string): boolean {
  return sessionAgentEventStates.hasCompleteHistory(key)
}

export function cacheSessionAgentEventState(
  key: string,
  state: AgentEventReducerState,
  options: { historyComplete?: boolean; protectDuringCommit?: boolean } = {}
): void {
  const historyComplete = options.historyComplete ?? isSessionAgentEventHistoryComplete(key)
  setCachedSessionAgentEventState(
    sessionAgentEventStates,
    key,
    state,
    (candidate) =>
      (candidate === key && options.protectDuringCommit === true) ||
      isProtectedSessionAgentCacheKey(candidate)
  )
  if (historyComplete) sessionAgentEventStates.markHistoryComplete(key)
  if (options.protectDuringCommit) scheduleSessionAgentCachePrune()
  sessionEventListeners.get(key)?.forEach((listener) => listener())
}

let sessionRefreshTimer: ReturnType<typeof globalThis.setTimeout> | null = null
let pendingScheduledRefreshAll = false
let pendingScheduledRefreshOrdinary = false
const pendingScheduledProjectRefreshIds = new Set<string>()
let activeSessionRefresh: Promise<void> | null = null
let trailingSessionRefresh: Promise<void> | null = null
const activeSessionAcknowledgementRequests = new Set<string>()

// One full snapshot read at a time. Requests made during it share a trailing
// read, rather than racing older results or missing a mutation during the read.
function enqueueSessionRefresh(read: () => Promise<void>): Promise<void> {
  if (activeSessionRefresh) {
    trailingSessionRefresh ??= activeSessionRefresh
      .catch(() => undefined)
      .then(() => {
        trailingSessionRefresh = null
        return enqueueSessionRefresh(read)
      })
    return trailingSessionRefresh
  }
  const current = Promise.resolve().then(read)
  activeSessionRefresh = current
  const clear = (): void => {
    if (activeSessionRefresh === current) activeSessionRefresh = null
  }
  void current.then(clear, clear)
  return current
}

function sameSessionSummary(left: SessionSummary, right: SessionSummary): boolean {
  if (left === right) return true
  let leftCount = 0
  for (const key in left) {
    if (!Object.hasOwn(left, key)) continue
    leftCount += 1
    if (
      !Object.hasOwn(right, key) ||
      !Object.is(
        left[key as keyof SessionSummary],
        right[key as keyof SessionSummary]
      )
    ) {
      return false
    }
  }
  let rightCount = 0
  for (const key in right) {
    if (Object.hasOwn(right, key)) rightCount += 1
  }
  return leftCount === rightCount
}

function sameSessionIdentity(
  left: { path: string | null; phiSessionId?: string | null },
  right: { path: string | null; phiSessionId?: string | null }
): boolean {
  return left.phiSessionId && right.phiSessionId
    ? left.phiSessionId === right.phiSessionId
    : left.path !== null && left.path === right.path
}

export type SessionDeletionMode = 'local' | 'remote'

export interface DeletedActiveSessionSnapshot {
  readonly activeSessionPath: string | null
  readonly activePhiSessionId: string | null
  readonly activeSessionName: string | null
}

export interface BeginSessionDeletionResult {
  readonly removedSummary: SessionSummary | null
  readonly previousActive: DeletedActiveSessionSnapshot | null
}

export const EMPTY_DELETING_SESSIONS: ReadonlyMap<string, SessionDeletionMode> = new Map()

type SessionStoreState = {
  sessions: SessionSummary[]
  deletingSessionsByPath: ReadonlyMap<string, SessionDeletionMode>
  activeSessionPath: string | null
  activePhiSessionId: string | null
  /** Title from the live session payload. Project chats are absent from `sessions`. */
  activeSessionName: string | null
  activeCwd: string
  activeDisplayCwd: string
  activeProjectId: string | null
  activeProjectLocation: ProjectLocation | null
  activeLegacyRemoteSession: boolean
  activeSessionGeneration: number
  activeAgentEventStateKey: string | null
  activeChatScrollResetKey: string
  isSessionChanging: boolean
  currentPermissionMode: PermissionMode
  currentWorkMode: WorkMode
  projectSessionRefreshKey: number
  projectSessionRefreshVersions: Record<string, number>
  projectSessionRefreshSequence: number
  agentEventState: AgentEventReducerState
  pendingApproval: ToolApprovalRequest | null
  pendingUserInteraction: AgentUserInteractionRequest | null
  activeSessionRuntimeState: SessionRuntimeState
  draftInputs: Record<string, string>

  setSessions: (updater: SessionSummary[] | ((prev: SessionSummary[]) => SessionSummary[])) => void
  setActiveSessionPath: (path: string | null) => void
  setActivePhiSessionId: (id: string | null) => void
  setActiveCwd: (cwd: string) => void
  setActiveSessionGeneration: (generation: number) => void
  setIsSessionChanging: (value: boolean) => void
  setCurrentPermissionMode: (mode: PermissionMode) => void
  setProjectSessionRefreshKey: (updater: number | ((prev: number) => number)) => void
  bumpProjectSessionRefresh: (projectIds?: string | readonly string[] | null) => void
  setPendingApproval: (approval: ToolApprovalRequest | null) => void
  setPendingUserInteraction: (request: AgentUserInteractionRequest | null) => void
  setAgentEventState: (state: AgentEventReducerState) => void
  setActiveSessionRuntimeState: (state: SessionRuntimeState) => void
  setDraftInputs: (
    updater: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>)
  ) => void

  storeSessionRuntimeState: (key: string, nextState: SessionRuntimeState) => boolean
  mergeSessionSummariesRuntimeState: (
    list: SessionSummary[],
    cwd: string,
    runtimeAtReadStart?: ReadonlyMap<string, SessionRuntimeState>
  ) => SessionSummary[]
  getSessionRuntimeState: (
    path: string,
    cwd: string,
    phiSessionId?: string | null
  ) => SessionRuntimeState | null
  setVisibleAgentEventState: (
    updater: (previous: AgentEventReducerState) => AgentEventReducerState,
    options?: { historyComplete?: boolean }
  ) => void
  replaceMessages: (nextMessages: ChatItem[]) => void
  updateMessages: (updater: (prev: ChatItem[]) => ChatItem[]) => void
  applyCurrentSession: (
    current: CurrentSession,
    options?: { resetSending?: boolean },
    callbacks?: { onCwdChanged?: () => void; onResetSending?: () => void }
  ) => void
  beginSessionDeletion: (path: string, mode: SessionDeletionMode) => BeginSessionDeletionResult
  finishSessionDeletion: (
    path: string,
    options?: {
      restore?: SessionSummary | null
      restoreActive?: DeletedActiveSessionSnapshot | null
      removeFromList?: boolean
    }
  ) => void
  refreshSessions: () => Promise<void>
  acknowledgeActiveSession: (options?: { force?: boolean }) => Promise<boolean>
  startFreshChat: () => void
  scheduleSessionRefresh: (projectIds?: string | readonly string[] | null) => void
  cancelScheduledSessionRefresh: () => void
  onRenameSession: (path: string, name: string) => Promise<void>
  onRespondToolApproval: (
    requestId: string,
    approved: boolean,
    options?: ToolApprovalResponseOptions
  ) => Promise<void>
  onRespondAgentUserInteraction: (
    requestId: string,
    response: AgentUserInteractionResponse,
    cancelled?: boolean
  ) => Promise<void>
}

/** The app shell observes the message-derived title and empty state, not stream deltas or sidebar refresh versions. */
export function selectSessionShellState(state: SessionStoreState): Omit<
  SessionStoreState,
  | 'agentEventState'
  | 'deletingSessionsByPath'
  | 'projectSessionRefreshKey'
  | 'projectSessionRefreshVersions'
  | 'projectSessionRefreshSequence'
> & {
  hasMessages: boolean
  messageTitle: string | null
} {
  const {
    agentEventState,
    deletingSessionsByPath,
    projectSessionRefreshKey,
    projectSessionRefreshVersions,
    projectSessionRefreshSequence,
    ...shellState
  } = state
  void deletingSessionsByPath
  void projectSessionRefreshKey
  void projectSessionRefreshVersions
  void projectSessionRefreshSequence
  const transcript = agentEventTranscript(agentEventState)
  return {
    ...shellState,
    hasMessages: transcript.length > 0,
    messageTitle: messageContentTitleText(shellState.activeSessionName)
      ? null
      : sessionTitleFromTranscript(transcript)
  }
}

export const useSessionStore = create<SessionStoreState>()((set, get) => ({
  sessions: [],
  deletingSessionsByPath: EMPTY_DELETING_SESSIONS,
  activeSessionPath: null,
  activePhiSessionId: null,
  activeSessionName: null,
  activeCwd: '',
  activeDisplayCwd: '',
  activeProjectId: null,
  activeProjectLocation: null,
  activeLegacyRemoteSession: false,
  activeSessionGeneration: 0,
  activeAgentEventStateKey: null,
  activeChatScrollResetKey: sessionStateKey({
    phiSessionId: null,
    path: null,
    cwd: '',
    sessionGeneration: 0
  }),
  isSessionChanging: false,
  currentPermissionMode: 'auto',
  currentWorkMode: 'auto',
  projectSessionRefreshKey: 0,
  projectSessionRefreshVersions: {},
  projectSessionRefreshSequence: 0,
  agentEventState: createAgentEventReducerState(),
  pendingApproval: null,
  pendingUserInteraction: null,
  activeSessionRuntimeState: idleSessionRuntimeState(),
  draftInputs: {},

  setSessions: (updater) =>
    set((state) => ({
      sessions: typeof updater === 'function' ? updater(state.sessions) : updater
    })),
  setActiveSessionPath: (path) => set({ activeSessionPath: path }),
  setActivePhiSessionId: (id) => set({ activePhiSessionId: id }),
  setActiveCwd: (cwd) => set({ activeCwd: cwd }),
  setActiveSessionGeneration: (generation) => set({ activeSessionGeneration: generation }),
  setIsSessionChanging: (value) => set({ isSessionChanging: value }),
  setCurrentPermissionMode: (mode) => set({ currentPermissionMode: mode }),
  setProjectSessionRefreshKey: (updater) => {
    recordProjectRefreshBump('global')
    set((state) => ({
      projectSessionRefreshKey:
        typeof updater === 'function' ? updater(state.projectSessionRefreshKey) : updater,
      projectSessionRefreshSequence: state.projectSessionRefreshSequence + 1
    }))
  },
  bumpProjectSessionRefresh: (projectIds) => {
    if (projectIds === undefined || projectIds === null) {
      recordProjectRefreshBump('global')
      set((state) => ({
        projectSessionRefreshKey: state.projectSessionRefreshKey + 1,
        projectSessionRefreshSequence: state.projectSessionRefreshSequence + 1
      }))
      return
    }
    const rawIds = typeof projectIds === 'string' ? [projectIds] : projectIds
    const uniqueIds: string[] = []
    for (const id of rawIds) {
      if (typeof id === 'string' && id.length > 0 && !uniqueIds.includes(id)) {
        uniqueIds.push(id)
      }
    }
    if (uniqueIds.length === 0) {
      recordProjectRefreshBump('skipped')
      return
    }
    recordProjectRefreshBump('targeted', uniqueIds.length)
    set((state) => {
      const nextVersions = { ...state.projectSessionRefreshVersions }
      for (const id of uniqueIds) {
        nextVersions[id] = (nextVersions[id] ?? 0) + 1
      }
      return {
        projectSessionRefreshVersions: nextVersions,
        projectSessionRefreshSequence: state.projectSessionRefreshSequence + 1
      }
    })
  },
  setPendingApproval: (approval) => set({ pendingApproval: approval }),
  setPendingUserInteraction: (request) => {
    set({ pendingUserInteraction: request })
    if (request === null) scheduleSessionAgentCachePrune()
  },
  setAgentEventState: (agentEventState) =>
    set((state) => (state.agentEventState === agentEventState ? state : { agentEventState })),
  setActiveSessionRuntimeState: (activeSessionRuntimeState) =>
    set((state) =>
      sessionRuntimeStatesEqual(state.activeSessionRuntimeState, activeSessionRuntimeState)
        ? state
        : { activeSessionRuntimeState }
    ),
  setDraftInputs: (updater) =>
    set((state) => ({
      draftInputs: typeof updater === 'function' ? updater(state.draftInputs) : updater
    })),

  storeSessionRuntimeState: (key, nextState) => {
    const previous = sessionRuntimeStates.get(key)
    if (sessionRuntimeStatesEqual(previous, nextState)) return false
    sessionRuntimeStates.set(key, nextState)
    if (
      !sessionRuntimeStateIsBusy(nextState) &&
      (sessionRuntimeStateIsBusy(previous) ||
        (!previous?.lastRunOutcome && nextState.lastRunOutcome))
    ) {
      scheduleSessionAgentCachePrune(key)
    }
    return true
  },

  mergeSessionSummariesRuntimeState: (list, cwd, runtimeAtReadStart) => {
    const { storeSessionRuntimeState, activeSessionGeneration } = get()
    return list.map((session) => {
      const stateKey = sessionStateKey({
        phiSessionId: session.phiSessionId,
        path: session.path,
        cwd,
        sessionGeneration: activeSessionGeneration
      })
      const live = sessionRuntimeStates.get(stateKey)
      // An event/acknowledgement received while IPC was pending is newer than
      // the requested snapshot. Never roll it back to a stale summary.
      const newerLive =
        runtimeAtReadStart && live && live !== runtimeAtReadStart.get(stateKey) ? live : undefined
      const nextRuntimeState = newerLive ?? mergeSessionRuntimeState(live, session)
      storeSessionRuntimeState(stateKey, nextRuntimeState)
      const normalizedNext = newerLive ? sessionRuntimeStateFrom(newerLive) : nextRuntimeState
      if (
        session.status === normalizedNext.status &&
        session.unreadKind === normalizedNext.unreadKind &&
        session.lastRunOutcome === normalizedNext.lastRunOutcome &&
        session.currentRunId === normalizedNext.currentRunId &&
        session.currentRunStartedAt === normalizedNext.currentRunStartedAt &&
        session.queuePosition === normalizedNext.queuePosition &&
        session.lastActivityAt === normalizedNext.lastActivityAt
      ) {
        return session
      }
      return { ...session, ...normalizedNext }
    })
  },

  getSessionRuntimeState: (path, cwd, phiSessionId) =>
    sessionRuntimeStates.get(
      sessionStateKey({
        phiSessionId,
        path,
        cwd,
        sessionGeneration: get().activeSessionGeneration
      })
    ) ?? null,

  setVisibleAgentEventState: (updater, options) => {
    set((state) => {
      const next = updater(state.agentEventState)
      if (next === state.agentEventState) return state
      const activeKey = state.activeAgentEventStateKey
      if (activeKey) {
        cacheSessionAgentEventState(activeKey, next, options)
      }
      return { agentEventState: next }
    })
  },

  replaceMessages: (nextMessages) => {
    get().setVisibleAgentEventState((prev) => replaceAgentEventMessages(prev, nextMessages), {
      historyComplete: true
    })
  },

  updateMessages: (updater) => {
    get().setVisibleAgentEventState((prev) => updateAgentEventMessages(prev, updater))
  },

  applyCurrentSession: (current, options = {}, callbacks = {}) => {
    const state = get()
    const previousPath = state.activeSessionPath
    const previousPhiSessionId = state.activePhiSessionId
    const previousCwd = state.activeCwd
    const previousGeneration = state.activeSessionGeneration
    const previousStateKey = state.activeAgentEventStateKey
    const currentPhiSessionId = current.phiSessionId ?? null
    const matchesPreviousPhi =
      currentPhiSessionId !== null && currentPhiSessionId === previousPhiSessionId
    const matchesPreviousPath = current.path !== null && current.path === previousPath
    const matchesFreshTarget =
      currentPhiSessionId === null &&
      current.path === null &&
      previousPhiSessionId === null &&
      previousPath === null
    const isSameTarget =
      current.cwd === previousCwd &&
      (matchesPreviousPhi || matchesPreviousPath || matchesFreshTarget)
    if (isSameTarget && current.sessionGeneration < previousGeneration) return

    const nextStateKey = sessionStateKey({
      phiSessionId: currentPhiSessionId,
      path: current.path,
      cwd: current.cwd,
      sessionGeneration: current.sessionGeneration
    })
    const generationChanged = current.sessionGeneration !== previousGeneration
    const targetChanged = !isSameTarget
    const stateKeyChanged = nextStateKey !== previousStateKey
    const materializesFreshPath = previousPath === null && current.path !== null
    const recordsPhiForKnownPath =
      previousPath !== null && current.path === previousPath && currentPhiSessionId !== null
    const shouldCarryActiveState =
      stateKeyChanged &&
      previousPhiSessionId === null &&
      current.cwd === previousCwd &&
      current.sessionGeneration === previousGeneration &&
      (materializesFreshPath || recordsPhiForKnownPath)
    if (shouldCarryActiveState && previousStateKey) {
      carryPendingSessionRequests(previousStateKey, nextStateKey)
      const previousRuntimeState = sessionRuntimeStates.get(previousStateKey)
      if (previousRuntimeState && !sessionRuntimeStates.has(nextStateKey)) {
        sessionRuntimeStates.set(nextStateKey, previousRuntimeState)
      }
      set((s) => {
        if (
          s.draftInputs[nextStateKey] !== undefined ||
          s.draftInputs[previousStateKey] === undefined
        ) {
          return s
        }
        const next = { ...s.draftInputs, [nextStateKey]: s.draftInputs[previousStateKey] }
        delete next[previousStateKey]
        return { draftInputs: next }
      })
    }

    if (current.cwd !== previousCwd) {
      callbacks.onCwdChanged?.()
    }

    const nextRuntimeState = reconcileRuntimeStateWithPendingRequests(
      nextStateKey,
      mergeSessionRuntimeState(sessionRuntimeStates.get(nextStateKey), current, {
        preserveBusy: false
      })
    )
    const runtimeStateChanged = get().storeSessionRuntimeState(nextStateKey, nextRuntimeState)
    const nextSessionName = messageContentTitleText(current.name) || null
    const sessions = patchSessionSummariesFromCurrent(
      state.sessions,
      { phiSessionId: currentPhiSessionId, path: current.path },
      nextSessionName,
      nextRuntimeState,
      runtimeStateChanged
    )

    let nextAgentEventState = state.agentEventState
    if (generationChanged || targetChanged || stateKeyChanged) {
      const cached = sessionAgentEventStates.get(nextStateKey)
      nextAgentEventState =
        cached ?? (shouldCarryActiveState ? state.agentEventState : createAgentEventReducerState())
      cacheSessionAgentEventState(nextStateKey, nextAgentEventState, {
        protectDuringCommit: true,
        historyComplete:
          isSessionAgentEventHistoryComplete(nextStateKey) ||
          (!cached &&
            shouldCarryActiveState &&
            previousStateKey !== null &&
            isSessionAgentEventHistoryComplete(previousStateKey))
      })
    }

    registerSessionProject(
      { phiSessionId: currentPhiSessionId, sessionPath: current.path },
      current.projectId
    )
    const targetProjectId =
      current.projectId ??
      lookupProjectIdForSession({ phiSessionId: currentPhiSessionId, sessionPath: current.path })
    const bumpProjectId = runtimeStateChanged && targetProjectId ? targetProjectId : null
    if (bumpProjectId) recordProjectRefreshBump('targeted', 1)
    set((s) => ({
      activeSessionGeneration: current.sessionGeneration,
      activeSessionPath: current.path,
      activePhiSessionId: currentPhiSessionId,
      activeSessionName: nextSessionName,
      sessions,
      activeCwd: current.cwd,
      activeDisplayCwd: current.displayCwd ?? current.cwd,
      activeProjectId: current.projectId ?? null,
      activeProjectLocation: current.projectLocation ?? null,
      activeLegacyRemoteSession: current.legacyRemoteSession === true,
      activeAgentEventStateKey: nextStateKey,
      activeChatScrollResetKey: shouldCarryActiveState ? s.activeChatScrollResetKey : nextStateKey,
      currentPermissionMode: current.permissionMode ?? 'auto',
      currentWorkMode: current.workMode ?? 'auto',
      activeSessionRuntimeState: nextRuntimeState,
      pendingApproval: pendingApprovalsBySession.get(nextStateKey) ?? null,
      pendingUserInteraction: pendingUserInteractionsBySession.get(nextStateKey) ?? null,
      agentEventState: nextAgentEventState,
      ...(bumpProjectId ? projectRefreshPatch(s, bumpProjectId) : {})
    }))

    if (options.resetSending || generationChanged || targetChanged) {
      callbacks.onResetSending?.()
    }
  },

  beginSessionDeletion: (path, mode) => {
    const state = get()
    const removedSummary = state.sessions.find((session) => session.path === path) ?? null
    const nextDeleting = new Map(state.deletingSessionsByPath)
    nextDeleting.set(path, mode)
    const clearsActive = mode === 'local' && state.activeSessionPath === path
    const previousActive: DeletedActiveSessionSnapshot | null = clearsActive
      ? {
          activeSessionPath: state.activeSessionPath,
          activePhiSessionId: state.activePhiSessionId,
          activeSessionName: state.activeSessionName
        }
      : null
    set({
      deletingSessionsByPath: nextDeleting,
      ...(mode === 'local' && removedSummary
        ? { sessions: state.sessions.filter((session) => session.path !== path) }
        : {}),
      ...(clearsActive
        ? { activeSessionPath: null, activePhiSessionId: null, activeSessionName: null }
        : {})
    })
    return { removedSummary, previousActive }
  },

  finishSessionDeletion: (path, options) => {
    const state = get()
    const hadEntry = state.deletingSessionsByPath.has(path)
    let nextDeleting = state.deletingSessionsByPath
    if (hadEntry) {
      const updated = new Map(state.deletingSessionsByPath)
      updated.delete(path)
      nextDeleting = updated.size === 0 ? EMPTY_DELETING_SESSIONS : updated
    }
    let nextSessions = state.sessions
    if (options?.restore && !state.sessions.some((session) => session.path === options.restore!.path)) {
      nextSessions = orderSessionsForDisplay([...state.sessions, options.restore])
    } else if (options?.removeFromList) {
      nextSessions = state.sessions.filter((session) => session.path !== path)
    }
    const shouldRestoreActive = Boolean(options?.restoreActive) && state.activeSessionPath === null
    if (
      nextDeleting !== state.deletingSessionsByPath ||
      nextSessions !== state.sessions ||
      shouldRestoreActive
    ) {
      set({
        deletingSessionsByPath: nextDeleting,
        ...(nextSessions !== state.sessions ? { sessions: nextSessions } : {}),
        ...(shouldRestoreActive && options?.restoreActive ? options.restoreActive : {})
      })
    }
  },

  refreshSessions: () =>
    enqueueSessionRefresh(async () => {
      const runtimeAtReadStart = captureSessionRuntimeSnapshot()
      const summaries = await getRendererApi().listSessions()
      const state = get()
      const visibleSummaries = summaries.filter(
        (summary) => state.deletingSessionsByPath.get(summary.path) !== 'local'
      )
      const previousByPath = new Map(state.sessions.map((session) => [session.path, session]))
      const list = orderSessionsForDisplay(
        state
          .mergeSessionSummariesRuntimeState(visibleSummaries, state.activeCwd, runtimeAtReadStart)
          .map((session) => {
            const previous = previousByPath.get(session.path)
            return previous && sameSessionSummary(previous, session) ? previous : session
          })
      )
      const active = list.find((session) =>
        state.activePhiSessionId
          ? session.phiSessionId === state.activePhiSessionId
          : session.path === state.activeSessionPath
      )
      const activeKey =
        active &&
        sessionStateKey({
          phiSessionId: active.phiSessionId ?? state.activePhiSessionId,
          path: active.path,
          cwd: state.activeCwd,
          sessionGeneration: state.activeSessionGeneration
        })
      const activeRuntime = activeKey ? sessionRuntimeStates.get(activeKey) : undefined
      const unchanged =
        state.sessions.length === list.length &&
        state.sessions.every((session, index) => session === list[index])
      const nextActiveRuntime =
        activeRuntime &&
        activeKey === state.activeAgentEventStateKey &&
        !sessionRuntimeStatesEqual(state.activeSessionRuntimeState, activeRuntime)
          ? activeRuntime
          : undefined
      if (!unchanged || nextActiveRuntime) {
        set({
          ...(unchanged ? {} : { sessions: list }),
          ...(nextActiveRuntime ? { activeSessionRuntimeState: nextActiveRuntime } : {})
        })
      }
    }),

  acknowledgeActiveSession: async (options = {}) => {
    const state = get()
    const path = state.activeSessionPath
    if (!path) return false

    const activeSummary = state.sessions.find((session) =>
      sameSessionIdentity(session, { path, phiSessionId: state.activePhiSessionId })
    )
    if (
      !options.force &&
      !sessionRuntimeStateNeedsAcknowledgement(state.activeSessionRuntimeState) &&
      !sessionRuntimeStateNeedsAcknowledgement(activeSummary)
    ) {
      return false
    }

    const requestKey =
      state.activeAgentEventStateKey ??
      sessionStateKey({
        phiSessionId: state.activePhiSessionId,
        path,
        cwd: state.activeCwd,
        sessionGeneration: state.activeSessionGeneration
      })
    if (activeSessionAcknowledgementRequests.has(requestKey)) return false
    activeSessionAcknowledgementRequests.add(requestKey)
    const runtimeAtStart = sessionRuntimeStates.get(requestKey)

    try {
      const acknowledged = await getRendererApi().acknowledgeSession(path)
      if (
        acknowledged &&
        !sameSessionIdentity(acknowledged, { path, phiSessionId: state.activePhiSessionId })
      )
        return false

      const acknowledgedIdentity = {
        path: acknowledged?.path ?? path,
        phiSessionId: acknowledged?.phiSessionId ?? state.activePhiSessionId
      }
      const latest = get()
      const activeStillMatches = sameSessionIdentity(acknowledgedIdentity, {
        path: latest.activeSessionPath,
        phiSessionId: latest.activePhiSessionId
      })
      const stateKey = activeStillMatches
        ? (latest.activeAgentEventStateKey ??
          sessionStateKey({
            phiSessionId: latest.activePhiSessionId,
            path: latest.activeSessionPath,
            cwd: latest.activeCwd,
            sessionGeneration: latest.activeSessionGeneration
          }))
        : requestKey
      const nextRuntimeState = resolveAcknowledgedSessionRuntime({
        acknowledged,
        liveRuntime: sessionRuntimeStates.get(stateKey),
        runtimeAtStart,
        activeRuntime: latest.activeSessionRuntimeState,
        summary: latest.sessions.find((s) => sameSessionIdentity(s, acknowledgedIdentity)),
        activeStillMatches,
        force: options.force === true
      })
      if (!nextRuntimeState) return false
      latest.storeSessionRuntimeState(stateKey, nextRuntimeState)
      const acknowledgedProjectId =
        (activeStillMatches ? latest.activeProjectId : state.activeProjectId) ??
        lookupProjectIdForSession({
          phiSessionId: acknowledgedIdentity.phiSessionId,
          sessionPath: acknowledgedIdentity.path
        })
      if (acknowledgedProjectId) {
        recordProjectRefreshBump('targeted', 1)
      } else {
        recordProjectRefreshBump('global')
      }
      set((current) => ({
        sessions: current.sessions.map((session) =>
          sameSessionIdentity(session, acknowledgedIdentity)
            ? { ...session, ...sessionRuntimeStateFrom(nextRuntimeState) }
            : session
        ),
        activeSessionRuntimeState: activeStillMatches
          ? nextRuntimeState
          : current.activeSessionRuntimeState,
        ...projectRefreshPatch(current, acknowledgedProjectId)
      }))

      return true
    } finally {
      activeSessionAcknowledgementRequests.delete(requestKey)
    }
  },

  startFreshChat: () => {
    get().replaceMessages([])
  },

  scheduleSessionRefresh: (projectIds) => {
    if (projectIds === undefined || projectIds === null) {
      pendingScheduledRefreshAll = true
      pendingScheduledRefreshOrdinary = true
    } else if (typeof projectIds === 'string') {
      if (projectIds.length > 0) pendingScheduledProjectRefreshIds.add(projectIds)
      else pendingScheduledRefreshOrdinary = true
    } else if (projectIds.length === 0) {
      pendingScheduledRefreshOrdinary = true
    } else {
      for (const id of projectIds) {
        if (typeof id === 'string' && id.length > 0) {
          pendingScheduledProjectRefreshIds.add(id)
        }
      }
    }
    if (sessionRefreshTimer !== null) return
    sessionRefreshTimer = globalThis.setTimeout(() => {
      sessionRefreshTimer = null
      const refreshAll = pendingScheduledRefreshAll
      const refreshOrdinary = pendingScheduledRefreshOrdinary
      const targetIds = refreshAll ? null : Array.from(pendingScheduledProjectRefreshIds)
      pendingScheduledRefreshAll = false
      pendingScheduledRefreshOrdinary = false
      pendingScheduledProjectRefreshIds.clear()
      // Only fetch the ordinary (non-project) session list when an ordinary
      // chat changed or a global refresh was requested. Project-scoped events
      // only invalidate their owning ProjectRow(s).
      if (refreshOrdinary) {
        // A transient IPC failure must not become an unhandled rejection. Future
        // invalidations still request a fresh snapshot.
        void get()
          .refreshSessions()
          .catch(() => undefined)
      }
      if (refreshAll) {
        get().bumpProjectSessionRefresh()
      } else if (targetIds && targetIds.length > 0) {
        get().bumpProjectSessionRefresh(targetIds)
      }
    }, 900)
  },

  cancelScheduledSessionRefresh: () => {
    pendingScheduledRefreshAll = false
    pendingScheduledRefreshOrdinary = false
    pendingScheduledProjectRefreshIds.clear()
    if (sessionRefreshTimer !== null) {
      globalThis.clearTimeout(sessionRefreshTimer)
      sessionRefreshTimer = null
    }
  },

  onRenameSession: async (path, name) => {
    const rendererApi = getRendererApi()
    await rendererApi.renameSession(path, name)
    const targetProjectId = lookupProjectIdForSession({ sessionPath: path })
    if (targetProjectId) {
      get().bumpProjectSessionRefresh(targetProjectId)
    } else {
      await get().refreshSessions()
    }
  },

  onRespondToolApproval: async (requestId, approved, options) => {
    const rendererApi = getRendererApi()
    const affectedKeys = removePendingApproval(requestId)
    const activeKey = get().activeAgentEventStateKey
    for (const key of affectedKeys) {
      const reconciled = reconcileRuntimeAfterPendingRequestSettled(
        key,
        sessionRuntimeStates.get(key),
        'responded'
      )
      if (reconciled) {
        get().storeSessionRuntimeState(key, reconciled)
        if (key === activeKey) get().setActiveSessionRuntimeState(reconciled)
      }
    }
    set({ pendingApproval: (activeKey && pendingApprovalsBySession.get(activeKey)) || null })
    await rendererApi.respondToolApproval(requestId, approved, options)
    const activeProjectId = get().activeProjectId
    if (activeProjectId) {
      get().bumpProjectSessionRefresh(activeProjectId)
    } else {
      await get().refreshSessions()
    }
  },

  onRespondAgentUserInteraction: async (requestId, response, cancelled = false) => {
    const rendererApi = getRendererApi()
    const affectedKeys = removePendingUserInteraction(requestId)
    const activeKey = get().activeAgentEventStateKey
    for (const key of affectedKeys) {
      const reconciled = reconcileRuntimeAfterPendingRequestSettled(
        key,
        sessionRuntimeStates.get(key),
        'responded'
      )
      if (reconciled) {
        get().storeSessionRuntimeState(key, reconciled)
        if (key === activeKey) get().setActiveSessionRuntimeState(reconciled)
      }
    }
    set({
      pendingUserInteraction: (activeKey && pendingUserInteractionsBySession.get(activeKey)) || null
    })
    await rendererApi.respondAgentUserInteraction(requestId, response, cancelled)
    const activeProjectId = get().activeProjectId
    if (activeProjectId) {
      get().bumpProjectSessionRefresh(activeProjectId)
    } else {
      await get().refreshSessions()
    }
  }
}))

registerRendererPerfLiveStateProvider(() => ({
  cachedSessionAgentStates: sessionAgentEventStates.size,
  cachedSessionRuntimeStates: sessionRuntimeStates.size
}))

// Includes direct identity patches from streamed events (fresh -> materialized).
useSessionStore.subscribe((state, previous) => {
  if (state.activeAgentEventStateKey !== previous.activeAgentEventStateKey) {
    scheduleSessionAgentCachePrune(previous.activeAgentEventStateKey)
  }
})
