import { clearCachedA2UIDrafts, deleteCachedA2UIDraft } from '../features/chat/lib/a2uiDraftCache'
import { sessionDraftKey } from '../lib/sessionDrafts'
import type {
  AgentEventSummary,
  AgentUserInteractionRequest,
  SessionRuntimeState,
  ToolApprovalRequest
} from '../types'

type PendingRequestLifecycleCallbacks = {
  onReleaseSessionKey: (key: string) => void
  onNotifySessionListeners: (key?: string) => void
}

let lifecycleCallbacks: PendingRequestLifecycleCallbacks = {
  onReleaseSessionKey: () => undefined,
  onNotifySessionListeners: () => undefined
}

export function bindPendingRequestLifecycleCallbacks(
  callbacks: PendingRequestLifecycleCallbacks
): void {
  lifecycleCallbacks = callbacks
}

export function sessionStateKey(input: {
  phiSessionId?: string | null
  path: string | null
  cwd: string
  sessionGeneration: number
}): string {
  return sessionDraftKey(input)
}

export function sessionStateKeyFromAgentEvent(event: AgentEventSummary): string | null {
  if (typeof event.phiSessionId === 'string') {
    return sessionStateKey({
      phiSessionId: event.phiSessionId,
      path: typeof event.sessionPath === 'string' ? event.sessionPath : null,
      cwd: typeof event.cwd === 'string' ? event.cwd : '',
      sessionGeneration: typeof event.sessionGeneration === 'number' ? event.sessionGeneration : 0
    })
  }
  if (typeof event.sessionGeneration !== 'number' || typeof event.cwd !== 'string') {
    return null
  }
  return sessionStateKey({
    path: typeof event.sessionPath === 'string' ? event.sessionPath : null,
    cwd: event.cwd,
    sessionGeneration: event.sessionGeneration
  })
}

export function sessionStateKeyFromToolApproval(
  request: ToolApprovalRequest,
  fallbackGeneration: number
): string | null {
  if (typeof request.sessionId === 'string') {
    return sessionStateKey({
      phiSessionId: request.sessionId,
      path: typeof request.sessionPath === 'string' ? request.sessionPath : null,
      cwd: typeof request.cwd === 'string' ? request.cwd : '',
      sessionGeneration:
        typeof request.sessionGeneration === 'number'
          ? request.sessionGeneration
          : fallbackGeneration
    })
  }
  if (typeof request.cwd !== 'string') return null
  return sessionStateKey({
    path: typeof request.sessionPath === 'string' ? request.sessionPath : null,
    cwd: request.cwd,
    sessionGeneration:
      typeof request.sessionGeneration === 'number' ? request.sessionGeneration : fallbackGeneration
  })
}

export function sessionStateKeyFromAgentUserInteraction(
  request: AgentUserInteractionRequest,
  fallbackGeneration: number
): string | null {
  if (typeof request.sessionId === 'string') {
    return sessionStateKey({
      phiSessionId: request.sessionId,
      path: typeof request.sessionPath === 'string' ? request.sessionPath : null,
      cwd: typeof request.cwd === 'string' ? request.cwd : '',
      sessionGeneration:
        typeof request.sessionGeneration === 'number'
          ? request.sessionGeneration
          : fallbackGeneration
    })
  }
  if (typeof request.cwd !== 'string') return null
  return sessionStateKey({
    path: typeof request.sessionPath === 'string' ? request.sessionPath : null,
    cwd: request.cwd,
    sessionGeneration:
      typeof request.sessionGeneration === 'number' ? request.sessionGeneration : fallbackGeneration
  })
}

export const pendingApprovalsBySession = new Map<string, ToolApprovalRequest>()
/** Requests waiting behind the one on screen: parallel tool calls can each ask at once. */
export const queuedApprovalsBySession = new Map<string, ToolApprovalRequest[]>()

export function addPendingApproval(key: string, request: ToolApprovalRequest): ToolApprovalRequest {
  const shown = pendingApprovalsBySession.get(key)
  if (!shown) {
    pendingApprovalsBySession.set(key, request)
    return request
  }
  const queued = queuedApprovalsBySession.get(key) ?? []
  if (
    shown.requestId !== request.requestId &&
    !queued.some((item) => item.requestId === request.requestId)
  ) {
    queuedApprovalsBySession.set(key, [...queued, request])
  }
  return shown
}

export function removePendingApproval(requestId: string): void {
  for (const [key, queued] of queuedApprovalsBySession) {
    const rest = queued.filter((item) => item.requestId !== requestId)
    if (rest.length) queuedApprovalsBySession.set(key, rest)
    else queuedApprovalsBySession.delete(key)
  }
  for (const [key, shown] of pendingApprovalsBySession) {
    if (shown.requestId !== requestId) continue
    const [next, ...rest] = queuedApprovalsBySession.get(key) ?? []
    if (next) pendingApprovalsBySession.set(key, next)
    else {
      pendingApprovalsBySession.delete(key)
      lifecycleCallbacks.onReleaseSessionKey(key)
    }
    if (rest.length) queuedApprovalsBySession.set(key, rest)
    else queuedApprovalsBySession.delete(key)
  }
}

export function clearPendingApprovals(): void {
  for (const key of pendingApprovalsBySession.keys()) lifecycleCallbacks.onReleaseSessionKey(key)
  pendingApprovalsBySession.clear()
  queuedApprovalsBySession.clear()
}

export const pendingUserInteractionsBySession = new Map<string, AgentUserInteractionRequest>()
/** Interaction requests waiting behind the one on screen for the same session. */
export const queuedUserInteractionsBySession = new Map<string, AgentUserInteractionRequest[]>()

export function addPendingUserInteraction(
  key: string,
  request: AgentUserInteractionRequest
): AgentUserInteractionRequest {
  const shown = pendingUserInteractionsBySession.get(key)
  if (!shown || shown.requestId === request.requestId) {
    pendingUserInteractionsBySession.set(key, request)
    lifecycleCallbacks.onNotifySessionListeners(key)
    return request
  }
  const queued = queuedUserInteractionsBySession.get(key) ?? []
  if (!queued.some((item) => item.requestId === request.requestId)) {
    queuedUserInteractionsBySession.set(key, [...queued, request])
  }
  return shown
}

export function removePendingUserInteraction(requestId: string): void {
  deleteCachedA2UIDraft(requestId)
  for (const [key, queued] of queuedUserInteractionsBySession) {
    const rest = queued.filter((item) => item.requestId !== requestId)
    if (rest.length) queuedUserInteractionsBySession.set(key, rest)
    else queuedUserInteractionsBySession.delete(key)
  }
  for (const [key, shown] of pendingUserInteractionsBySession) {
    if (shown.requestId !== requestId) continue
    const [next, ...rest] = queuedUserInteractionsBySession.get(key) ?? []
    if (next) pendingUserInteractionsBySession.set(key, next)
    else {
      pendingUserInteractionsBySession.delete(key)
      lifecycleCallbacks.onReleaseSessionKey(key)
    }
    if (rest.length) queuedUserInteractionsBySession.set(key, rest)
    else queuedUserInteractionsBySession.delete(key)
    lifecycleCallbacks.onNotifySessionListeners(key)
  }
}

export function clearPendingUserInteractions(): void {
  clearCachedA2UIDrafts()
  for (const key of pendingUserInteractionsBySession.keys()) {
    lifecycleCallbacks.onReleaseSessionKey(key)
  }
  pendingUserInteractionsBySession.clear()
  queuedUserInteractionsBySession.clear()
  lifecycleCallbacks.onNotifySessionListeners()
}

export function hasPendingOrQueuedSessionRequest(key: string): boolean {
  return (
    pendingApprovalsBySession.has(key) ||
    queuedApprovalsBySession.has(key) ||
    pendingUserInteractionsBySession.has(key) ||
    queuedUserInteractionsBySession.has(key)
  )
}

function mergePendingRequestQueue<T extends { requestId: string }>(
  pendingMap: Map<string, T>,
  queuedMap: Map<string, T[]>,
  previousKey: string,
  nextKey: string
): boolean {
  const prevShown = pendingMap.get(previousKey)
  const prevQueued = queuedMap.get(previousKey) ?? []
  if (!prevShown && prevQueued.length === 0) return false
  const nextShown = pendingMap.get(nextKey)
  const nextQueued = queuedMap.get(nextKey) ?? []
  const combined = [
    ...(prevShown ? [prevShown] : []),
    ...prevQueued,
    ...(nextShown ? [nextShown] : []),
    ...nextQueued
  ]
  const seen = new Set<string>()
  const deduped: T[] = []
  for (const item of combined) {
    if (seen.has(item.requestId)) continue
    seen.add(item.requestId)
    deduped.push(item)
  }
  pendingMap.delete(previousKey)
  queuedMap.delete(previousKey)
  const [head, ...tail] = deduped
  if (head) pendingMap.set(nextKey, head)
  if (tail.length > 0) queuedMap.set(nextKey, tail)
  else queuedMap.delete(nextKey)
  return true
}

export function carryPendingSessionRequests(previousStateKey: string, nextStateKey: string): void {
  if (!previousStateKey || !nextStateKey || previousStateKey === nextStateKey) return
  const movedApprovals = mergePendingRequestQueue(
    pendingApprovalsBySession,
    queuedApprovalsBySession,
    previousStateKey,
    nextStateKey
  )
  const movedInteractions = mergePendingRequestQueue(
    pendingUserInteractionsBySession,
    queuedUserInteractionsBySession,
    previousStateKey,
    nextStateKey
  )
  if (!movedApprovals && !movedInteractions) return
  lifecycleCallbacks.onReleaseSessionKey(previousStateKey)
  lifecycleCallbacks.onNotifySessionListeners(previousStateKey)
  lifecycleCallbacks.onNotifySessionListeners(nextStateKey)
}

export function reconcileRuntimeStateWithPendingRequests(
  key: string,
  nextState: SessionRuntimeState,
  lastEventType?: string
): SessionRuntimeState {
  const canReconcile =
    nextState.status === 'running' ||
    (lastEventType === 'approval_cancelled' && nextState.status === 'idle')
  if (!canReconcile) return nextState
  if (pendingApprovalsBySession.has(key)) {
    return { ...nextState, status: 'needs_approval', unreadKind: 'approval' }
  }
  if (pendingUserInteractionsBySession.has(key)) {
    return { ...nextState, status: 'needs_input', unreadKind: 'input' }
  }
  return nextState
}
