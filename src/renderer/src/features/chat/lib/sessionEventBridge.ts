import type { AgentEventReducerState } from '../../../lib/agentEventReducer'
import {
  createAgentEventReducerState,
  reduceAgentEventBatch,
  reduceAgentEventState
} from '../../../lib/agentEventReducer'
import { isCoalescableAgentEvent } from './agentEventBatcher'
import {
  agentEventBelongsToActiveSession,
  agentEventMaterializesActiveFreshSession
} from '../../../lib/agentEventRouting'
import { shouldRefreshProjectGitStatusForAgentEvent } from '../../../lib/projectGitRefresh'
import {
  lookupProjectIdForSession,
  resolveProjectIdsForSession
} from '../../../lib/projectSessionRefresh'
import { recordAgentEventProcessing } from '../../../lib/rendererPerfDiagnostics'
import {
  idleSessionRuntimeState,
  reduceSessionRuntimeState
} from '../../../lib/sessionRuntimeState'
import type { WorkspaceSidebarMode } from '../../../lib/workspaceSidebar'
import {
  addPendingApproval,
  addPendingUserInteraction,
  carryPendingSessionRequests,
  clearPendingApprovals,
  clearPendingUserInteractions,
  pendingApprovalsBySession,
  pendingUserInteractionsBySession,
  reconcileRuntimeStateWithPendingRequests,
  reconcileSettledPendingRequestKeys,
  removePendingApproval,
  removePendingUserInteraction,
  sessionAgentEventStates,
  cacheSessionAgentEventState,
  isSessionAgentEventHistoryComplete,
  sessionRuntimeStates,
  sessionStateKey,
  sessionStateKeyFromAgentEvent,
  sessionStateKeyFromAgentUserInteraction,
  sessionStateKeyFromToolApproval
} from '../../../stores/sessionStore'
import type {
  AgentEventSummary,
  AgentUserInteractionRequest,
  AnalysisNotebookDraftChange,
  AnalysisNotebookFileChange,
  AuthInteractionEvent,
  CurrentSession,
  Project,
  RendererApi,
  SessionRuntimeState,
  ToolApprovalRequest
} from '../../../types'
import type {
  BrowserTrustedOverlayKind,
  BrowserTrustedOverlayRequest
} from '../../browser/lib/browserTrustedOverlayGate'

/**
 * Main-process session events, routed into the session store.
 *
 * Every subscription here shares one lifetime (the app shell's mount) and one
 * job: turn an event from the bridge into the state the window renders —
 * per-session runtime state, per-session reducer state, the pending approval or
 * user interaction, and the refresh nudges the sidebars need.
 *
 * The handlers are plain functions over an explicit dependency object, so the
 * routing rules (which event belongs to the active session, when a fresh session
 * is materialized, which session an approval belongs to) can be tested without
 * mounting the shell. The hook next to this file only wires the subscriptions.
 */

/** The slice of the session store the bridge reads and writes. */
export type SessionEventStoreState = {
  activePhiSessionId: string | null
  activeSessionPath: string | null
  activeCwd: string
  activeSessionGeneration: number
  activeAgentEventStateKey: string | null
  agentEventState: AgentEventReducerState
  pendingApproval: ToolApprovalRequest | null
  pendingUserInteraction?: AgentUserInteractionRequest | null
  setAgentEventState: (state: AgentEventReducerState) => void
  setActiveSessionRuntimeState: (state: SessionRuntimeState) => void
  setVisibleAgentEventState: (
    updater: (previous: AgentEventReducerState) => AgentEventReducerState
  ) => void
  setPendingApproval: (approval: ToolApprovalRequest | null) => void
  setPendingUserInteraction: (request: AgentUserInteractionRequest | null) => void
  storeSessionRuntimeState: (key: string, nextState: SessionRuntimeState) => boolean
  setProjectSessionRefreshKey: (updater: (previous: number) => number) => void
  bumpProjectSessionRefresh?: (projectIds?: string | readonly string[] | null) => void
  applyCurrentSession: (
    current: CurrentSession,
    options?: { resetSending?: boolean },
    callbacks?: { onCwdChanged?: () => void; onResetSending?: () => void }
  ) => void
  scheduleSessionRefresh: (projectIds?: string | readonly string[] | null) => void
  cancelScheduledSessionRefresh: () => void
}

export type SessionEventActiveKeys = Partial<
  Pick<
    SessionEventStoreState,
    'activeAgentEventStateKey' | 'activePhiSessionId' | 'activeSessionPath'
  >
>

export type SessionEventStore = {
  getState: () => SessionEventStoreState
  setState: (partial: SessionEventActiveKeys) => void
}

export type SessionEventBridgeDeps = {
  store: SessionEventStore
  rendererApi: Pick<
    RendererApi,
    | 'submitAuthInteraction'
    | 'respondToolApproval'
    | 'showPendingRequests'
    | 'respondAgentUserInteraction'
    | 'onAgentEvent'
    | 'onAuthInteraction'
    | 'onToolApprovalRequest'
    | 'onToolApprovalCancelled'
    | 'onAgentUserInteractionRequest'
    | 'onAgentUserInteractionCancelled'
    | 'onAnalysisNotebookDraftChanged'
    | 'onAnalysisNotebookFileChanged'
    | 'onSessionChanged'
  >
  /** True while a prompt is in flight, so a fresh session may materialize. */
  isSendingRef: { current: boolean }
  projectsRef: { current: Project[] }
  refreshProjects: () => void
  enqueueTrustedOverlay: (request: BrowserTrustedOverlayRequest) => void
  cancelTrustedOverlay: (kind: BrowserTrustedOverlayKind, key?: string) => void
  handleAuthInteractionEvent: (event: AuthInteractionEvent) => boolean
  /** Reveals settings without the browser gate: the overlay already owns the screen. */
  showSettings: () => void
  handleNotebookDraftChanged: (change: AnalysisNotebookDraftChange) => void
  handleNotebookFileChangedEvent: (change: AnalysisNotebookFileChange) => void
  resetJupyterRuntimeForCwdChange: () => void
  workspaceSidebarMode?: WorkspaceSidebarMode
}

type ActiveSessionIdentity = {
  phiSessionId: string | null
  path: string | null
  cwd: string
  sessionGeneration: number
}

function perfNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function bumpProjectRefresh(
  state: SessionEventStoreState,
  projectIds: readonly string[] | undefined
): void {
  if (state.bumpProjectSessionRefresh) {
    state.bumpProjectSessionRefresh(projectIds)
    return
  }
  state.setProjectSessionRefreshKey((key) => key + 1)
}

function activeSessionIdentityFrom(state: SessionEventStoreState): ActiveSessionIdentity {
  return {
    phiSessionId: state.activePhiSessionId,
    path: state.activeSessionPath,
    cwd: state.activeCwd,
    sessionGeneration: state.activeSessionGeneration
  }
}

/** Pure deltas do not append Phi session events; thinking is accumulated in memory
 * until message_end, ordinary tool progress only forwards, and persisted agent steps
 * have their own structural event types. Keep new/legacy sessions and boundaries fresh.
 */
function shouldRefreshSessionSummary(
  event: AgentEventSummary,
  activeIdentity: ActiveSessionIdentity
): boolean {
  if (!event.sessionPath) return false
  if (!event.phiSessionId || !isCoalescableAgentEvent(event)) return true
  if (event.phiSessionId === activeIdentity.phiSessionId) return false
  const key = sessionStateKeyFromAgentEvent(event)
  return !key || (!sessionRuntimeStates.has(key) && !sessionAgentEventStates.has(key))
}

function cacheChangedAgentEventState(
  key: string,
  next: AgentEventReducerState,
  base: AgentEventReducerState,
  active: SessionEventStoreState,
  belongsToActiveSession: boolean
): void {
  const sourceKey = active.activeAgentEventStateKey
  const carriesCompleteHistory =
    belongsToActiveSession &&
    sourceKey !== null &&
    key !== sourceKey &&
    base === active.agentEventState &&
    isSessionAgentEventHistoryComplete(sourceKey)
  if (
    sessionAgentEventStates.get(key) !== next ||
    (carriesCompleteHistory && !isSessionAgentEventHistoryComplete(key))
  ) {
    cacheSessionAgentEventState(key, next, {
      ...(carriesCompleteHistory ? { historyComplete: true } : {}),
      protectDuringCommit: belongsToActiveSession && key !== sourceKey
    })
  }
}

function buildActiveSessionKeyPatch(
  state: SessionEventStoreState,
  eventStateKey: string,
  materializes: boolean,
  phiSessionId?: string,
  sessionPath?: string | null
): SessionEventActiveKeys | null {
  const patch: SessionEventActiveKeys = {}
  let changed = false
  if (state.activeAgentEventStateKey !== eventStateKey) {
    patch.activeAgentEventStateKey = eventStateKey
    changed = true
  }
  if (
    materializes &&
    typeof phiSessionId === 'string' &&
    state.activePhiSessionId !== phiSessionId
  ) {
    patch.activePhiSessionId = phiSessionId
    changed = true
  }
  if (materializes && typeof sessionPath === 'string' && state.activeSessionPath !== sessionPath) {
    patch.activeSessionPath = sessionPath
    changed = true
  }
  return changed ? patch : null
}

function partitionAgentEventBatch(
  events: readonly AgentEventSummary[]
): Map<string, AgentEventSummary[]> | null {
  const batches = new Map<string, AgentEventSummary[]>()
  for (const event of events) {
    if (!event.phiSessionId || !isCoalescableAgentEvent(event)) return null
    const key = sessionStateKeyFromAgentEvent(event)
    if (!key) return null
    const bucket = batches.get(key)
    if (bucket) bucket.push(event)
    else batches.set(key, [event])
  }
  return batches
}

function syncActivePendingRequestsForKey(
  state: SessionEventStoreState,
  nextStateKey: string
): void {
  const activeApproval = pendingApprovalsBySession.get(nextStateKey) ?? null
  if (state.pendingApproval !== activeApproval) {
    state.setPendingApproval(activeApproval)
  }
  const activeInteraction = pendingUserInteractionsBySession.get(nextStateKey) ?? null
  if ((state.pendingUserInteraction ?? null) !== activeInteraction) {
    state.setPendingUserInteraction(activeInteraction)
  }
}

function applyKeyedSessionEventBatch(
  deps: SessionEventBridgeDeps,
  state: SessionEventStoreState,
  activeIdentity: ActiveSessionIdentity,
  eventStateKey: string,
  sessionEvents: readonly AgentEventSummary[]
): { runtimeStateChanged: boolean; shouldRefreshProjects: boolean } {
  let materializes = false
  let materializedPhiSessionId: string | undefined
  let materializedSessionPath: string | undefined
  let belongsToActiveSession = false
  let shouldRefreshProjects = false
  const previousStateKey = state.activeAgentEventStateKey
  let nextRuntimeState = sessionRuntimeStates.get(eventStateKey) ?? idleSessionRuntimeState()

  for (const event of sessionEvents) {
    if (
      agentEventMaterializesActiveFreshSession(event, activeIdentity, deps.isSendingRef.current)
    ) {
      materializes = true
      if (typeof event.phiSessionId === 'string') materializedPhiSessionId = event.phiSessionId
      if (typeof event.sessionPath === 'string') materializedSessionPath = event.sessionPath
    }
    if (materializes || agentEventBelongsToActiveSession(event, activeIdentity)) {
      belongsToActiveSession = true
    }
    nextRuntimeState = reduceSessionRuntimeState(nextRuntimeState, event)
    if (shouldRefreshProjectGitStatusForAgentEvent(event, deps.projectsRef.current)) {
      shouldRefreshProjects = true
    }
  }

  if (
    belongsToActiveSession &&
    materializes &&
    previousStateKey &&
    previousStateKey !== eventStateKey
  ) {
    carryPendingSessionRequests(previousStateKey, eventStateKey)
  }
  const lastEventType = sessionEvents[sessionEvents.length - 1]?.type
  nextRuntimeState = reconcileRuntimeStateWithPendingRequests(
    eventStateKey,
    nextRuntimeState,
    lastEventType
  )
  const runtimeStateChanged = state.storeSessionRuntimeState(eventStateKey, nextRuntimeState)
  const reduceStartMs = perfNowMs()
  const baseState =
    sessionAgentEventStates.get(eventStateKey) ??
    (belongsToActiveSession ? state.agentEventState : createAgentEventReducerState())
  const nextState = reduceAgentEventBatch(baseState, sessionEvents)
  cacheChangedAgentEventState(eventStateKey, nextState, baseState, state, belongsToActiveSession)
  recordAgentEventProcessing({
    mode: 'batch',
    eventCount: sessionEvents.length,
    belongsToActiveSession,
    durationMs: perfNowMs() - reduceStartMs
  })

  if (belongsToActiveSession) {
    const patch = buildActiveSessionKeyPatch(
      state,
      eventStateKey,
      materializes,
      materializedPhiSessionId,
      materializedSessionPath
    )
    if (patch) {
      deps.store.setState(patch)
      if (patch.activeAgentEventStateKey) {
        syncActivePendingRequestsForKey(state, eventStateKey)
      }
    }
    if (nextState !== state.agentEventState) state.setAgentEventState(nextState)
    state.setActiveSessionRuntimeState(nextRuntimeState)
  }

  return { runtimeStateChanged, shouldRefreshProjects }
}

function resolveCanonicalEventStateKey(
  event: AgentEventSummary,
  belongsToActiveSession: boolean,
  activeSessionIdentity: ReturnType<typeof activeSessionIdentityFrom>
): string | null {
  const eventStateKey = sessionStateKeyFromAgentEvent(event)
  if (
    eventStateKey &&
    !event.phiSessionId &&
    belongsToActiveSession &&
    activeSessionIdentity.phiSessionId
  ) {
    // A legacy path-keyed event for the already selected Phi session must edit the
    // same canonical cache entry; otherwise the next Phi-keyed delta would resume
    // an older transcript and silently discard the legacy update.
    return sessionStateKey(activeSessionIdentity)
  }
  return eventStateKey
}

export function handleAgentEvent(deps: SessionEventBridgeDeps, event: AgentEventSummary): void {
  const state = deps.store.getState()
  const activeSessionIdentity = activeSessionIdentityFrom(state)
  let resolvedProjectIds: string[] | undefined
  const getTargetProjectIds = (): string[] =>
    (resolvedProjectIds ??= resolveProjectIdsForSession(
      {
        phiSessionId: event.phiSessionId,
        sessionPath: event.sessionPath,
        cwd: event.cwd
      },
      deps.projectsRef.current
    ))
  if (shouldRefreshSessionSummary(event, activeSessionIdentity)) {
    state.scheduleSessionRefresh(getTargetProjectIds())
  }

  const materializesActiveFreshSession = agentEventMaterializesActiveFreshSession(
    event,
    activeSessionIdentity,
    deps.isSendingRef.current
  )
  const belongsToActiveSession =
    materializesActiveFreshSession || agentEventBelongsToActiveSession(event, activeSessionIdentity)
  const eventStateKey = resolveCanonicalEventStateKey(
    event,
    belongsToActiveSession,
    activeSessionIdentity
  )
  if (!eventStateKey) {
    if (belongsToActiveSession) {
      state.setVisibleAgentEventState((prev) => reduceAgentEventState(prev, event))
    }
    return
  }

  const previousStateKey = state.activeAgentEventStateKey
  if (
    belongsToActiveSession &&
    materializesActiveFreshSession &&
    previousStateKey &&
    previousStateKey !== eventStateKey
  ) {
    carryPendingSessionRequests(previousStateKey, eventStateKey)
  }
  const nextRuntimeState = reconcileRuntimeStateWithPendingRequests(
    eventStateKey,
    reduceSessionRuntimeState(
      sessionRuntimeStates.get(eventStateKey) ?? idleSessionRuntimeState(),
      event
    ),
    event.type
  )
  const runtimeStateChanged = state.storeSessionRuntimeState(eventStateKey, nextRuntimeState)
  const reduceStartMs = perfNowMs()
  const baseState =
    sessionAgentEventStates.get(eventStateKey) ??
    (belongsToActiveSession ? state.agentEventState : createAgentEventReducerState())
  const nextState = reduceAgentEventState(baseState, event)
  cacheChangedAgentEventState(eventStateKey, nextState, baseState, state, belongsToActiveSession)
  recordAgentEventProcessing({
    mode: 'single',
    eventCount: 1,
    belongsToActiveSession,
    durationMs: perfNowMs() - reduceStartMs
  })
  if (belongsToActiveSession) {
    const patch = buildActiveSessionKeyPatch(
      state,
      eventStateKey,
      materializesActiveFreshSession,
      event.phiSessionId,
      event.sessionPath
    )
    if (patch) {
      deps.store.setState(patch)
      if (patch.activeAgentEventStateKey) {
        syncActivePendingRequestsForKey(state, eventStateKey)
      }
    }
    if (nextState !== state.agentEventState) state.setAgentEventState(nextState)
    state.setActiveSessionRuntimeState(nextRuntimeState)
  }
  if (runtimeStateChanged && event.type !== 'run_queue_updated') {
    bumpProjectRefresh(state, getTargetProjectIds())
  }
  if (shouldRefreshProjectGitStatusForAgentEvent(event, deps.projectsRef.current)) {
    void deps.refreshProjects()
  }
}

/**
 * Applies a frame-coalesced batch of streaming agent events with at most one
 * store/cache commit per affected session, avoiding per-token React re-renders.
 */
export function handleAgentEventBatch(
  deps: SessionEventBridgeDeps,
  events: readonly AgentEventSummary[]
): void {
  if (events.length === 0) return
  const batches = partitionAgentEventBatch(events)
  if (!batches) {
    // A boundary/legacy event routed separately can change the active identity.
    for (const event of events) handleAgentEvent(deps, event)
    return
  }

  const state = deps.store.getState()
  const activeIdentity = activeSessionIdentityFrom(state)
  const summaryProjectIds = new Set<string>()
  let needsSummaryRefresh = false
  for (const event of events) {
    if (!shouldRefreshSessionSummary(event, activeIdentity)) continue
    needsSummaryRefresh = true
    for (const id of resolveProjectIdsForSession(
      { phiSessionId: event.phiSessionId, sessionPath: event.sessionPath, cwd: event.cwd },
      deps.projectsRef.current
    )) {
      summaryProjectIds.add(id)
    }
  }
  if (needsSummaryRefresh) {
    state.scheduleSessionRefresh(Array.from(summaryProjectIds))
  }

  let anyRuntimeStateChanged = false
  let shouldRefreshProjects = false
  const changedProjectIds = new Set<string>()
  for (const [eventStateKey, sessionEvents] of batches) {
    const outcome = applyKeyedSessionEventBatch(
      deps,
      state,
      activeIdentity,
      eventStateKey,
      sessionEvents
    )
    if (outcome.runtimeStateChanged) {
      anyRuntimeStateChanged = true
      const sample = sessionEvents[0]
      const matchedIds = sample
        ? resolveProjectIdsForSession(
            { phiSessionId: sample.phiSessionId, sessionPath: sample.sessionPath, cwd: sample.cwd },
            deps.projectsRef.current
          )
        : []
      matchedIds.forEach((id) => changedProjectIds.add(id))
    }
    if (outcome.shouldRefreshProjects) shouldRefreshProjects = true
  }

  if (anyRuntimeStateChanged) bumpProjectRefresh(state, Array.from(changedProjectIds))
  if (shouldRefreshProjects) void deps.refreshProjects()
}

export function handleAuthInteraction(
  deps: SessionEventBridgeDeps,
  event: AuthInteractionEvent
): void {
  deps.enqueueTrustedOverlay({
    kind: 'auth',
    key: event.type === 'prompt' ? event.requestId : `${event.attemptId}:${event.event.type}`,
    onCancel:
      event.type === 'prompt'
        ? () => deps.rendererApi.submitAuthInteraction(event.requestId, '')
        : undefined,
    publish: () => {
      if (deps.handleAuthInteractionEvent(event)) deps.showSettings()
    }
  })
}

export function handleToolApprovalRequest(
  deps: SessionEventBridgeDeps,
  event: ToolApprovalRequest
): void {
  deps.enqueueTrustedOverlay({
    kind: 'approval',
    key: event.requestId,
    onCancel: () => deps.rendererApi.respondToolApproval(event.requestId, false),
    publish: () => {
      const state = deps.store.getState()
      const approvalStateKey = sessionStateKeyFromToolApproval(event, state.activeSessionGeneration)
      if (approvalStateKey) {
        const shown = addPendingApproval(approvalStateKey, event)
        const nextRuntimeState = reconcileRuntimeStateWithPendingRequests(approvalStateKey, {
          ...(sessionRuntimeStates.get(approvalStateKey) ?? idleSessionRuntimeState()),
          status: 'running',
          currentRunId: event.runId
        })
        state.storeSessionRuntimeState(approvalStateKey, nextRuntimeState)
        if (approvalStateKey === state.activeAgentEventStateKey) {
          state.setPendingApproval(shown)
          state.setActiveSessionRuntimeState(nextRuntimeState)
        }
      } else {
        state.setPendingApproval(event)
      }
      const approvalProjectIds = resolveProjectIdsForSession(
        {
          phiSessionId: event.sessionId,
          sessionPath: event.sessionPath,
          cwd: event.cwd
        },
        deps.projectsRef.current
      )
      bumpProjectRefresh(state, approvalProjectIds)
      state.scheduleSessionRefresh(approvalProjectIds)
    }
  })
}

function projectIdsFromStateKeys(affectedKeys: Iterable<string>): string[] {
  const ids = new Set<string>()
  for (const key of affectedKeys) {
    if (!key.startsWith('phi:')) continue
    const phiSessionId = key.slice('phi:'.length)
    const projectId = lookupProjectIdForSession({
      phiSessionId,
      sessionPath: `phi-session:${phiSessionId}`
    })
    if (projectId) ids.add(projectId)
  }
  return [...ids]
}

export function handleToolApprovalCancelled(
  deps: SessionEventBridgeDeps,
  requestId?: string
): void {
  deps.cancelTrustedOverlay('approval', requestId)
  const state = deps.store.getState()
  const affectedKeys = requestId ? removePendingApproval(requestId) : clearPendingApprovals()
  reconcileSettledPendingRequestKeys(
    affectedKeys,
    'cancelled',
    sessionRuntimeStates,
    (key, reconciled) => {
      state.storeSessionRuntimeState(key, reconciled)
      if (key === state.activeAgentEventStateKey) state.setActiveSessionRuntimeState(reconciled)
    }
  )
  if (!requestId) {
    state.setPendingApproval(null)
  } else if (!state.pendingApproval || state.pendingApproval.requestId === requestId) {
    const activeKey = state.activeAgentEventStateKey
    state.setPendingApproval((activeKey && pendingApprovalsBySession.get(activeKey)) || null)
  }
  const projectIds = projectIdsFromStateKeys(affectedKeys)
  if (projectIds.length > 0) {
    bumpProjectRefresh(state, projectIds)
    state.scheduleSessionRefresh(projectIds)
  } else {
    state.scheduleSessionRefresh()
  }
}

export function handleAgentUserInteractionRequest(
  deps: SessionEventBridgeDeps,
  event: AgentUserInteractionRequest
): void {
  deps.enqueueTrustedOverlay({
    kind: 'interaction',
    key: event.requestId,
    onCancel: () =>
      deps.rendererApi.respondAgentUserInteraction(
        event.requestId,
        { requestId: event.requestId, answers: [], cancelled: true },
        true
      ),
    publish: () => {
      const state = deps.store.getState()
      const interactionStateKey = sessionStateKeyFromAgentUserInteraction(
        event,
        state.activeSessionGeneration
      )
      if (interactionStateKey) {
        const shown = addPendingUserInteraction(interactionStateKey, event)
        const nextRuntimeState = reconcileRuntimeStateWithPendingRequests(interactionStateKey, {
          ...(sessionRuntimeStates.get(interactionStateKey) ?? idleSessionRuntimeState()),
          status: 'running',
          currentRunId: event.runId
        })
        state.storeSessionRuntimeState(interactionStateKey, nextRuntimeState)
        if (interactionStateKey === state.activeAgentEventStateKey) {
          state.setPendingUserInteraction(shown)
          state.setActiveSessionRuntimeState(nextRuntimeState)
        }
      } else {
        state.setPendingUserInteraction(event)
      }
      const interactionProjectIds = resolveProjectIdsForSession(
        {
          phiSessionId: event.sessionId,
          sessionPath: event.sessionPath,
          cwd: event.cwd
        },
        deps.projectsRef.current
      )
      bumpProjectRefresh(state, interactionProjectIds)
      state.scheduleSessionRefresh(interactionProjectIds)
    }
  })
}

export function handleAgentUserInteractionCancelled(
  deps: SessionEventBridgeDeps,
  requestId?: string
): void {
  deps.cancelTrustedOverlay('interaction', requestId)
  const state = deps.store.getState()
  const affectedKeys = requestId
    ? removePendingUserInteraction(requestId)
    : clearPendingUserInteractions()
  reconcileSettledPendingRequestKeys(
    affectedKeys,
    'cancelled',
    sessionRuntimeStates,
    (key, reconciled) => {
      state.storeSessionRuntimeState(key, reconciled)
      if (key === state.activeAgentEventStateKey) state.setActiveSessionRuntimeState(reconciled)
    }
  )
  if (!requestId) {
    state.setPendingUserInteraction(null)
  } else if (
    !state.pendingUserInteraction ||
    state.pendingUserInteraction.requestId === requestId
  ) {
    const activeKey = state.activeAgentEventStateKey
    state.setPendingUserInteraction(
      (activeKey && pendingUserInteractionsBySession.get(activeKey)) || null
    )
  }
  const projectIds = projectIdsFromStateKeys(affectedKeys)
  if (projectIds.length > 0) {
    bumpProjectRefresh(state, projectIds)
    state.scheduleSessionRefresh(projectIds)
  } else {
    state.scheduleSessionRefresh()
  }
}

export function handleSessionChanged(deps: SessionEventBridgeDeps, session: CurrentSession): void {
  const state = deps.store.getState()
  // This notification also fires for background metadata updates (for example,
  // automatic title generation). Navigation is owned by the explicit create and
  // switch requests; a late notification must not reselect an older session.
  const samePhiSession =
    state.activePhiSessionId && session.phiSessionId
      ? state.activePhiSessionId === session.phiSessionId
      : null
  const samePath = state.activeSessionPath === session.path
  if (samePhiSession === false || (samePhiSession === null && !samePath)) return
  state.applyCurrentSession(session, undefined, {
    onCwdChanged: deps.resetJupyterRuntimeForCwdChange
  })
  const changedProjectIds = resolveProjectIdsForSession(
    {
      projectId: session.projectId,
      phiSessionId: session.phiSessionId,
      sessionPath: session.path,
      cwd: session.cwd
    },
    deps.projectsRef.current
  )
  bumpProjectRefresh(state, changedProjectIds)
  // Git status refreshes only on project enter/switch (App cwd effect), run completion and
  // manual refresh; metadata updates must not rerun git.
}
