import { unregisterSessionProject } from '../lib/projectSessionRefresh'
import { orderSessionsForDisplay } from '../lib/sessionOrder'
import { idleSessionRuntimeState } from '../lib/sessionRuntimeState'
import type {
  AgentUserInteractionRequest,
  SessionRuntimeState,
  SessionSummary,
  ToolApprovalRequest
} from '../types'
import {
  clearPendingRequestsForSession,
  collectSessionStateKeysForDeletion
} from './sessionPendingRequests'

export type SessionDeletionMode = 'local' | 'remote'

export interface DeletedActiveSessionSnapshot {
  readonly activeSessionPath: string | null
  readonly activePhiSessionId: string | null
  readonly activeSessionName: string | null
  readonly activeAgentEventStateKey: string | null
  readonly activeSessionRuntimeState: SessionRuntimeState
  readonly pendingApproval: ToolApprovalRequest | null
  readonly pendingUserInteraction: AgentUserInteractionRequest | null
}

export interface BeginSessionDeletionResult {
  readonly removedSummary: SessionSummary | null
  readonly previousActive: DeletedActiveSessionSnapshot | null
}

export interface FinishSessionDeletionOptions {
  readonly restore?: SessionSummary | null
  readonly restoreActive?: DeletedActiveSessionSnapshot | null
  readonly removeFromList?: boolean
}

export type DeletableSessionSlice = {
  sessions: SessionSummary[]
  deletingSessionsByPath: ReadonlyMap<string, SessionDeletionMode>
  activeSessionPath: string | null
  activePhiSessionId: string | null
  activeSessionName: string | null
  activeAgentEventStateKey: string | null
  activeSessionRuntimeState: SessionRuntimeState
  pendingApproval: ToolApprovalRequest | null
  pendingUserInteraction: AgentUserInteractionRequest | null
  draftInputs: Record<string, string>
}

export const EMPTY_DELETING_SESSIONS: ReadonlyMap<string, SessionDeletionMode> = new Map()
const deletingSessionKeysByPath = new Map<string, readonly string[]>()

const CLEARED_ACTIVE_SESSION_PATCH = {
  activeSessionPath: null,
  activePhiSessionId: null,
  activeSessionName: null,
  activeAgentEventStateKey: null,
  pendingApproval: null,
  pendingUserInteraction: null
} as const

export function buildBeginSessionDeletionTransition(
  state: DeletableSessionSlice,
  path: string,
  mode: SessionDeletionMode
): {
  patch: Partial<DeletableSessionSlice>
  result: BeginSessionDeletionResult
} {
  const removedSummary = state.sessions.find((session) => session.path === path) ?? null
  const isActiveTarget = state.activeSessionPath === path
  deletingSessionKeysByPath.set(
    path,
    collectSessionStateKeysForDeletion({
      path,
      phiSessionId:
        removedSummary?.phiSessionId ?? (isActiveTarget ? state.activePhiSessionId : null),
      activeStateKey: isActiveTarget ? state.activeAgentEventStateKey : null
    })
  )
  const nextDeleting = new Map(state.deletingSessionsByPath)
  nextDeleting.set(path, mode)
  const clearsActive = mode === 'local' && isActiveTarget
  const previousActive: DeletedActiveSessionSnapshot | null = clearsActive
    ? {
        activeSessionPath: state.activeSessionPath,
        activePhiSessionId: state.activePhiSessionId,
        activeSessionName: state.activeSessionName,
        activeAgentEventStateKey: state.activeAgentEventStateKey,
        activeSessionRuntimeState: state.activeSessionRuntimeState,
        pendingApproval: state.pendingApproval,
        pendingUserInteraction: state.pendingUserInteraction
      }
    : null
  return {
    patch: {
      deletingSessionsByPath: nextDeleting,
      ...(mode === 'local' && removedSummary
        ? { sessions: state.sessions.filter((session) => session.path !== path) }
        : {}),
      ...(clearsActive
        ? { ...CLEARED_ACTIVE_SESSION_PATCH, activeSessionRuntimeState: idleSessionRuntimeState() }
        : {})
    },
    result: { removedSummary, previousActive }
  }
}

function evictDeletedSessionKeys(
  path: string,
  trackedKeys: readonly string[] | undefined,
  onEvictKey: (key: string) => void
): ReadonlySet<string> {
  const evicted = new Set<string>([
    ...(trackedKeys ?? []),
    ...collectSessionStateKeysForDeletion({ path })
  ])
  unregisterSessionProject({ sessionPath: path })
  for (const key of evicted) {
    if (key.startsWith('phi:')) unregisterSessionProject({ phiSessionId: key.slice(4) })
    clearPendingRequestsForSession(key)
    onEvictKey(key)
  }
  return evicted
}

function pruneDraftInputsForKeys(
  draftInputs: Record<string, string>,
  evictedKeys: ReadonlySet<string> | null
): Record<string, string> {
  if (!evictedKeys) return draftInputs
  let nextDrafts = draftInputs
  for (const key of evictedKeys) {
    if (Object.hasOwn(nextDrafts, key)) {
      if (nextDrafts === draftInputs) nextDrafts = { ...draftInputs }
      delete nextDrafts[key]
    }
  }
  return nextDrafts
}

function computeNextDeletingMap(
  current: ReadonlyMap<string, SessionDeletionMode>,
  path: string
): ReadonlyMap<string, SessionDeletionMode> {
  if (!current.has(path)) return current
  const updated = new Map(current)
  updated.delete(path)
  return updated.size === 0 ? EMPTY_DELETING_SESSIONS : updated
}

function computeNextSessionsAfterDeletion(
  sessions: SessionSummary[],
  path: string,
  options?: FinishSessionDeletionOptions
): SessionSummary[] {
  if (options?.restore && !sessions.some((session) => session.path === options.restore!.path)) {
    return orderSessionsForDisplay([...sessions, options.restore])
  }
  if (options?.removeFromList) {
    return sessions.filter((session) => session.path !== path)
  }
  return sessions
}

function resolveActiveRestoreOrClearPatch(
  state: DeletableSessionSlice,
  path: string,
  isRollback: boolean,
  restoreActive: DeletedActiveSessionSnapshot | null | undefined
): Partial<DeletableSessionSlice> | null {
  if (restoreActive && state.activeSessionPath === null) return restoreActive
  if (!isRollback && state.activeSessionPath === path) {
    return { ...CLEARED_ACTIVE_SESSION_PATCH, activeSessionRuntimeState: idleSessionRuntimeState() }
  }
  return null
}

export function buildFinishSessionDeletionPatch(
  state: DeletableSessionSlice,
  path: string,
  options: FinishSessionDeletionOptions | undefined,
  onEvictKey: (key: string) => void
): Partial<DeletableSessionSlice> | null {
  const trackedKeys = deletingSessionKeysByPath.get(path)
  deletingSessionKeysByPath.delete(path)
  const isRollback = Boolean(options?.restore || options?.restoreActive)
  const evictedKeys = isRollback ? null : evictDeletedSessionKeys(path, trackedKeys, onEvictKey)
  const nextDeleting = computeNextDeletingMap(state.deletingSessionsByPath, path)
  const nextSessions = computeNextSessionsAfterDeletion(state.sessions, path, options)
  const nextDraftInputs = pruneDraftInputsForKeys(state.draftInputs, evictedKeys)
  const activePatch = resolveActiveRestoreOrClearPatch(
    state,
    path,
    isRollback,
    options?.restoreActive
  )
  const hasListOrDraftChange =
    nextDeleting !== state.deletingSessionsByPath ||
    nextSessions !== state.sessions ||
    nextDraftInputs !== state.draftInputs
  if (!hasListOrDraftChange && !activePatch) return null
  return {
    deletingSessionsByPath: nextDeleting,
    ...(nextSessions !== state.sessions ? { sessions: nextSessions } : {}),
    ...(nextDraftInputs !== state.draftInputs ? { draftInputs: nextDraftInputs } : {}),
    ...(activePatch ?? {})
  }
}
