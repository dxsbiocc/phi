import type { AgentEventReducerState } from '../../../lib/agentEventReducer'
import { createAgentEventReducerState, reduceAgentEventState } from '../../../lib/agentEventReducer'
import {
  agentEventBelongsToActiveSession,
  agentEventMaterializesActiveFreshSession
} from '../../../lib/agentEventRouting'
import { shouldRefreshProjectGitStatusForAgentEvent } from '../../../lib/projectGitRefresh'
import {
  idleSessionRuntimeState,
  reduceSessionRuntimeState
} from '../../../lib/sessionRuntimeState'
import type { WorkspaceSidebarMode } from '../../../lib/workspaceSidebar'
import {
  addPendingApproval,
  clearPendingApprovals,
  pendingApprovalsBySession,
  pendingUserInteractionsBySession,
  removePendingApproval,
  sessionAgentEventStates,
  cacheSessionAgentEventState,
  sessionRuntimeStates,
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
  setAgentEventState: (state: AgentEventReducerState) => void
  setActiveSessionRuntimeState: (state: SessionRuntimeState) => void
  setVisibleAgentEventState: (
    updater: (previous: AgentEventReducerState) => AgentEventReducerState
  ) => void
  setPendingApproval: (approval: ToolApprovalRequest | null) => void
  setPendingUserInteraction: (request: AgentUserInteractionRequest | null) => void
  storeSessionRuntimeState: (key: string, nextState: SessionRuntimeState) => boolean
  setProjectSessionRefreshKey: (updater: (previous: number) => number) => void
  applyCurrentSession: (
    current: CurrentSession,
    options?: { resetSending?: boolean },
    callbacks?: { onCwdChanged?: () => void; onResetSending?: () => void }
  ) => void
  scheduleSessionRefresh: () => void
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
  workspaceSidebarMode: WorkspaceSidebarMode
}

type ActiveSessionIdentity = {
  phiSessionId: string | null
  path: string | null
  cwd: string
  sessionGeneration: number
}

function activeSessionIdentityFrom(state: SessionEventStoreState): ActiveSessionIdentity {
  return {
    phiSessionId: state.activePhiSessionId,
    path: state.activeSessionPath,
    cwd: state.activeCwd,
    sessionGeneration: state.activeSessionGeneration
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
  events: readonly AgentEventSummary[],
  activeIdentity: ActiveSessionIdentity
): {
  keyedBatches: Map<string, AgentEventSummary[]>
  keylessActiveEvents: AgentEventSummary[]
} {
  const keyedBatches = new Map<string, AgentEventSummary[]>()
  const keylessActiveEvents: AgentEventSummary[] = []
  for (const event of events) {
    const eventStateKey = sessionStateKeyFromAgentEvent(event)
    if (eventStateKey) {
      const bucket = keyedBatches.get(eventStateKey)
      if (bucket) bucket.push(event)
      else keyedBatches.set(eventStateKey, [event])
    } else if (agentEventBelongsToActiveSession(event, activeIdentity)) {
      keylessActiveEvents.push(event)
    }
  }
  return { keyedBatches, keylessActiveEvents }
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

  const runtimeStateChanged = state.storeSessionRuntimeState(eventStateKey, nextRuntimeState)
  const baseState =
    sessionAgentEventStates.get(eventStateKey) ??
    (belongsToActiveSession ? state.agentEventState : createAgentEventReducerState())
  let nextState = baseState
  for (const event of sessionEvents) {
    nextState = reduceAgentEventState(nextState, event)
  }
  cacheSessionAgentEventState(eventStateKey, nextState)

  if (belongsToActiveSession) {
    const patch = buildActiveSessionKeyPatch(
      state,
      eventStateKey,
      materializes,
      materializedPhiSessionId,
      materializedSessionPath
    )
    if (patch) deps.store.setState(patch)
    if (nextState !== state.agentEventState) state.setAgentEventState(nextState)
    state.setActiveSessionRuntimeState(nextRuntimeState)
  }

  return { runtimeStateChanged, shouldRefreshProjects }
}

export function handleAgentEvent(deps: SessionEventBridgeDeps, event: AgentEventSummary): void {
  const state = deps.store.getState()
  if (event.sessionPath) state.scheduleSessionRefresh()

  const activeSessionIdentity = activeSessionIdentityFrom(state)
  const materializesActiveFreshSession = agentEventMaterializesActiveFreshSession(
    event,
    activeSessionIdentity,
    deps.isSendingRef.current
  )
  const belongsToActiveSession =
    materializesActiveFreshSession || agentEventBelongsToActiveSession(event, activeSessionIdentity)
  const eventStateKey = sessionStateKeyFromAgentEvent(event)
  if (!eventStateKey) {
    if (belongsToActiveSession) {
      state.setVisibleAgentEventState((prev) => reduceAgentEventState(prev, event))
    }
    return
  }

  const nextRuntimeState = reduceSessionRuntimeState(
    sessionRuntimeStates.get(eventStateKey) ?? idleSessionRuntimeState(),
    event
  )
  const runtimeStateChanged = state.storeSessionRuntimeState(eventStateKey, nextRuntimeState)
  const baseState =
    sessionAgentEventStates.get(eventStateKey) ??
    (belongsToActiveSession ? state.agentEventState : createAgentEventReducerState())
  const nextState = reduceAgentEventState(baseState, event)
  cacheSessionAgentEventState(eventStateKey, nextState)
  if (belongsToActiveSession) {
    const patch = buildActiveSessionKeyPatch(
      state,
      eventStateKey,
      materializesActiveFreshSession,
      event.phiSessionId,
      event.sessionPath
    )
    if (patch) deps.store.setState(patch)
    state.setAgentEventState(nextState)
    state.setActiveSessionRuntimeState(nextRuntimeState)
  }
  if (runtimeStateChanged) state.setProjectSessionRefreshKey((key) => key + 1)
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

  const state = deps.store.getState()
  if (events.some((event) => Boolean(event.sessionPath))) {
    state.scheduleSessionRefresh()
  }

  const activeIdentity = activeSessionIdentityFrom(state)
  const { keyedBatches, keylessActiveEvents } = partitionAgentEventBatch(events, activeIdentity)

  let anyRuntimeStateChanged = false
  let shouldRefreshProjects = false
  for (const [eventStateKey, sessionEvents] of keyedBatches) {
    const outcome = applyKeyedSessionEventBatch(
      deps,
      state,
      activeIdentity,
      eventStateKey,
      sessionEvents
    )
    if (outcome.runtimeStateChanged) anyRuntimeStateChanged = true
    if (outcome.shouldRefreshProjects) shouldRefreshProjects = true
  }

  if (keylessActiveEvents.length > 0) {
    state.setVisibleAgentEventState((prev) =>
      keylessActiveEvents.reduce(reduceAgentEventState, prev)
    )
  }
  if (anyRuntimeStateChanged) state.setProjectSessionRefreshKey((key) => key + 1)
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
        const nextRuntimeState = {
          ...(sessionRuntimeStates.get(approvalStateKey) ?? idleSessionRuntimeState()),
          status: 'needs_approval' as const,
          unreadKind: 'approval' as const,
          currentRunId: event.runId
        }
        state.storeSessionRuntimeState(approvalStateKey, nextRuntimeState)
        if (approvalStateKey === state.activeAgentEventStateKey) {
          state.setPendingApproval(shown)
          state.setActiveSessionRuntimeState(nextRuntimeState)
        }
      } else {
        state.setPendingApproval(event)
      }
      state.setProjectSessionRefreshKey((key) => key + 1)
      state.scheduleSessionRefresh()
    }
  })
}

export function handleToolApprovalCancelled(
  deps: SessionEventBridgeDeps,
  requestId?: string
): void {
  deps.cancelTrustedOverlay('approval', requestId)
  const state = deps.store.getState()
  if (requestId) {
    removePendingApproval(requestId)
    if (state.pendingApproval?.requestId === requestId) {
      const activeKey = state.activeAgentEventStateKey
      state.setPendingApproval((activeKey && pendingApprovalsBySession.get(activeKey)) || null)
    }
  } else {
    clearPendingApprovals()
    state.setPendingApproval(null)
  }
  state.scheduleSessionRefresh()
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
        pendingUserInteractionsBySession.set(interactionStateKey, event)
        const nextRuntimeState = {
          ...(sessionRuntimeStates.get(interactionStateKey) ?? idleSessionRuntimeState()),
          status: 'needs_input' as const,
          unreadKind: 'input' as const,
          currentRunId: event.runId
        }
        state.storeSessionRuntimeState(interactionStateKey, nextRuntimeState)
        if (interactionStateKey === state.activeAgentEventStateKey) {
          state.setPendingUserInteraction(event)
          state.setActiveSessionRuntimeState(nextRuntimeState)
        }
      } else {
        state.setPendingUserInteraction(event)
      }
      state.setProjectSessionRefreshKey((key) => key + 1)
      state.scheduleSessionRefresh()
    }
  })
}

export function handleAgentUserInteractionCancelled(deps: SessionEventBridgeDeps): void {
  deps.cancelTrustedOverlay('interaction')
  pendingUserInteractionsBySession.clear()
  const state = deps.store.getState()
  state.setPendingUserInteraction(null)
  state.scheduleSessionRefresh()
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
  state.setProjectSessionRefreshKey((key) => key + 1)
  // Git status refreshes only on project enter/switch (App cwd effect), run completion and
  // manual refresh; metadata updates must not rerun git.
}
