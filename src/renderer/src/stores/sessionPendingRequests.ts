import { clearCachedA2UIDrafts, deleteCachedA2UIDraft } from '../features/chat/lib/a2uiDraftCache'
export { deleteCachedA2UIDraft }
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

function sessionStateKeyFromScopedRequest(
  request: {
    sessionId?: string
    sessionPath?: string
    cwd?: string
    sessionGeneration?: number
  },
  fallbackGeneration: number
): string | null {
  const sessionGeneration =
    typeof request.sessionGeneration === 'number' ? request.sessionGeneration : fallbackGeneration
  if (typeof request.sessionId === 'string') {
    return sessionStateKey({
      phiSessionId: request.sessionId,
      path: typeof request.sessionPath === 'string' ? request.sessionPath : null,
      cwd: typeof request.cwd === 'string' ? request.cwd : '',
      sessionGeneration
    })
  }
  if (typeof request.cwd !== 'string') return null
  return sessionStateKey({
    path: typeof request.sessionPath === 'string' ? request.sessionPath : null,
    cwd: request.cwd,
    sessionGeneration
  })
}

export function sessionStateKeyFromToolApproval(
  request: ToolApprovalRequest,
  fallbackGeneration: number
): string | null {
  return sessionStateKeyFromScopedRequest(request, fallbackGeneration)
}

export function sessionStateKeyFromAgentUserInteraction(
  request: AgentUserInteractionRequest,
  fallbackGeneration: number
): string | null {
  return sessionStateKeyFromScopedRequest(request, fallbackGeneration)
}

function enqueueScopedPendingRequest<T extends { requestId: string }>(
  pendingMap: Map<string, T>,
  queuedMap: Map<string, T[]>,
  key: string,
  request: T
): T {
  const shown = pendingMap.get(key)
  if (!shown || shown.requestId === request.requestId) {
    pendingMap.set(key, request)
    lifecycleCallbacks.onNotifySessionListeners(key)
    return request
  }
  const queued = queuedMap.get(key) ?? []
  const existingIdx = queued.findIndex((item) => item.requestId === request.requestId)
  if (existingIdx >= 0) {
    const updated = [...queued]
    updated[existingIdx] = request
    queuedMap.set(key, updated)
  } else {
    queuedMap.set(key, [...queued, request])
  }
  return shown
}

function removeScopedPendingRequest<T extends { requestId: string }>(
  pendingMap: Map<string, T>,
  queuedMap: Map<string, T[]>,
  requestId: string
): string[] {
  const affectedKeys = new Set<string>()
  for (const [key, queued] of queuedMap) {
    const rest = queued.filter((item) => item.requestId !== requestId)
    if (rest.length === queued.length) continue
    affectedKeys.add(key)
    if (rest.length > 0) queuedMap.set(key, rest)
    else queuedMap.delete(key)
  }
  for (const [key, shown] of pendingMap) {
    if (shown.requestId !== requestId) continue
    affectedKeys.add(key)
    const [next, ...rest] = queuedMap.get(key) ?? []
    if (next) pendingMap.set(key, next)
    else {
      pendingMap.delete(key)
      lifecycleCallbacks.onReleaseSessionKey(key)
    }
    if (rest.length > 0) queuedMap.set(key, rest)
    else queuedMap.delete(key)
    lifecycleCallbacks.onNotifySessionListeners(key)
  }
  return [...affectedKeys]
}

function clearScopedPendingRequests<T>(
  pendingMap: Map<string, T>,
  queuedMap: Map<string, T[]>
): string[] {
  const keys = [...new Set<string>([...pendingMap.keys(), ...queuedMap.keys()])]
  pendingMap.clear()
  queuedMap.clear()
  for (const key of keys) lifecycleCallbacks.onReleaseSessionKey(key)
  if (keys.length > 0) lifecycleCallbacks.onNotifySessionListeners()
  return keys
}

export const pendingApprovalsBySession = new Map<string, ToolApprovalRequest>()
/** Requests waiting behind the one on screen: parallel tool calls can each ask at once. */
export const queuedApprovalsBySession = new Map<string, ToolApprovalRequest[]>()

export function addPendingApproval(key: string, request: ToolApprovalRequest): ToolApprovalRequest {
  return enqueueScopedPendingRequest(
    pendingApprovalsBySession,
    queuedApprovalsBySession,
    key,
    request
  )
}

function restoreScopedPendingRequestFront<T extends { requestId: string }>(
  pendingMap: Map<string, T>,
  queuedMap: Map<string, T[]>,
  key: string,
  request: T
): void {
  const current = pendingMap.get(key)
  if (current && current.requestId !== request.requestId) {
    const queued = (queuedMap.get(key) ?? []).filter(
      (item) => item.requestId !== current.requestId && item.requestId !== request.requestId
    )
    queuedMap.set(key, [current, ...queued])
  } else {
    const queued = queuedMap.get(key)
    if (queued) {
      const rest = queued.filter((item) => item.requestId !== request.requestId)
      if (rest.length > 0) queuedMap.set(key, rest)
      else queuedMap.delete(key)
    }
  }
  pendingMap.set(key, request)
  lifecycleCallbacks.onNotifySessionListeners(key)
}

export function removePendingApproval(requestId: string): string[] {
  return removeScopedPendingRequest(pendingApprovalsBySession, queuedApprovalsBySession, requestId)
}

export function restorePendingApprovalFront(key: string, request: ToolApprovalRequest): void {
  restoreScopedPendingRequestFront(
    pendingApprovalsBySession,
    queuedApprovalsBySession,
    key,
    request
  )
}

export function clearPendingApprovals(): string[] {
  return clearScopedPendingRequests(pendingApprovalsBySession, queuedApprovalsBySession)
}

export const pendingUserInteractionsBySession = new Map<string, AgentUserInteractionRequest>()
/** Interaction requests waiting behind the one on screen for the same session. */
export const queuedUserInteractionsBySession = new Map<string, AgentUserInteractionRequest[]>()

export function addPendingUserInteraction(
  key: string,
  request: AgentUserInteractionRequest
): AgentUserInteractionRequest {
  return enqueueScopedPendingRequest(
    pendingUserInteractionsBySession,
    queuedUserInteractionsBySession,
    key,
    request
  )
}

export function removePendingUserInteraction(
  requestId: string,
  options?: { preserveDraft?: boolean }
): string[] {
  if (!options?.preserveDraft) {
    deleteCachedA2UIDraft(requestId)
  }
  return removeScopedPendingRequest(
    pendingUserInteractionsBySession,
    queuedUserInteractionsBySession,
    requestId
  )
}

export function restorePendingUserInteractionFront(
  key: string,
  request: AgentUserInteractionRequest
): void {
  restoreScopedPendingRequestFront(
    pendingUserInteractionsBySession,
    queuedUserInteractionsBySession,
    key,
    request
  )
}

function findScopedRequestById<T extends { requestId: string }>(
  pendingMap: ReadonlyMap<string, T>,
  queuedMap: ReadonlyMap<string, readonly T[]>,
  requestId: string
): T | undefined {
  for (const req of pendingMap.values()) {
    if (req.requestId === requestId) return req
  }
  for (const list of queuedMap.values()) {
    const found = list.find((item) => item.requestId === requestId)
    if (found) return found
  }
  return undefined
}

export function findPendingApprovalById(requestId: string): ToolApprovalRequest | undefined {
  return findScopedRequestById(pendingApprovalsBySession, queuedApprovalsBySession, requestId)
}

export function findPendingUserInteractionById(
  requestId: string
): AgentUserInteractionRequest | undefined {
  return findScopedRequestById(
    pendingUserInteractionsBySession,
    queuedUserInteractionsBySession,
    requestId
  )
}

export function resolveAnsweredRequestProjectId(
  matchedReq: { sessionId?: string; sessionPath?: string } | undefined,
  affectedKeys: readonly string[],
  active: { stateKey: string | null; projectId: string | null },
  lookupProjectId: (input: {
    phiSessionId?: string | null
    sessionPath?: string | null
  }) => string | null
): string | null {
  if (matchedReq) {
    const resolved = lookupProjectId({
      phiSessionId: matchedReq.sessionId,
      sessionPath: matchedReq.sessionPath
    })
    if (resolved) return resolved
  }
  const touchesActive =
    !matchedReq || (active.stateKey !== null && affectedKeys.includes(active.stateKey))
  return touchesActive ? active.projectId : null
}

export function clearPendingUserInteractions(): string[] {
  clearCachedA2UIDrafts()
  return clearScopedPendingRequests(
    pendingUserInteractionsBySession,
    queuedUserInteractionsBySession
  )
}

export function clearPendingRequestsForSession(key: string): boolean {
  if (!key) return false
  const shownInteraction = pendingUserInteractionsBySession.get(key)
  if (shownInteraction) deleteCachedA2UIDraft(shownInteraction.requestId)
  for (const item of queuedUserInteractionsBySession.get(key) ?? []) {
    deleteCachedA2UIDraft(item.requestId)
  }
  const removedPendingApproval = pendingApprovalsBySession.delete(key)
  const removedQueuedApproval = queuedApprovalsBySession.delete(key)
  const removedPendingInteraction = pendingUserInteractionsBySession.delete(key)
  const removedQueuedInteraction = queuedUserInteractionsBySession.delete(key)
  const removed =
    removedPendingApproval ||
    removedQueuedApproval ||
    removedPendingInteraction ||
    removedQueuedInteraction
  if (removed) {
    lifecycleCallbacks.onReleaseSessionKey(key)
    lifecycleCallbacks.onNotifySessionListeners(key)
  }
  return removed
}

export function hasPendingOrQueuedSessionRequest(key: string): boolean {
  return (
    pendingApprovalsBySession.has(key) ||
    queuedApprovalsBySession.has(key) ||
    pendingUserInteractionsBySession.has(key) ||
    queuedUserInteractionsBySession.has(key)
  )
}

function extractPhiIdFromSessionPath(path: string): string | null {
  if (path.startsWith('phi-session://')) {
    const id = path.slice('phi-session://'.length)
    return id.length > 0 ? id : null
  }
  if (path.startsWith('phi-session:')) {
    const id = path.slice('phi-session:'.length)
    return id.length > 0 ? id : null
  }
  return null
}

function addMatchingScopedMapKeys<T extends { sessionId?: string; sessionPath?: string }>(
  keys: Set<string>,
  pendingMap: ReadonlyMap<string, T>,
  queuedMap: ReadonlyMap<string, readonly T[]>,
  target: { path: string; phiId: string | null }
): void {
  const matches = (req: T): boolean =>
    req.sessionPath === target.path || (target.phiId !== null && req.sessionId === target.phiId)
  for (const [key, req] of pendingMap) {
    if (matches(req)) keys.add(key)
  }
  for (const [key, list] of queuedMap) {
    if (list.some(matches)) keys.add(key)
  }
}

export function collectSessionStateKeysForDeletion(input: {
  path: string
  phiSessionId?: string | null
  activeStateKey?: string | null
}): string[] {
  const keys = new Set<string>([`path:${input.path}`])
  const parsedPhiId = extractPhiIdFromSessionPath(input.path)
  const phiId = input.phiSessionId || parsedPhiId
  if (phiId) keys.add(`phi:${phiId}`)
  if (parsedPhiId) keys.add(`phi:${parsedPhiId}`)
  if (input.activeStateKey) keys.add(input.activeStateKey)
  const target = { path: input.path, phiId: phiId ?? null }
  addMatchingScopedMapKeys(keys, pendingApprovalsBySession, queuedApprovalsBySession, target)
  addMatchingScopedMapKeys(
    keys,
    pendingUserInteractionsBySession,
    queuedUserInteractionsBySession,
    target
  )
  return [...keys]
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

export function reconcileRuntimeAfterPendingRequestSettled(
  key: string,
  current: SessionRuntimeState | undefined,
  reason: 'responded' | 'cancelled'
): SessionRuntimeState | undefined {
  if (!current || (current.status !== 'needs_approval' && current.status !== 'needs_input')) {
    return current
  }
  if (pendingApprovalsBySession.has(key)) {
    return { ...current, status: 'needs_approval', unreadKind: 'approval' }
  }
  if (pendingUserInteractionsBySession.has(key)) {
    return { ...current, status: 'needs_input', unreadKind: 'input' }
  }
  if (reason === 'responded') {
    return { ...current, status: 'running', unreadKind: null }
  }
  return current
}

export function reconcileSettledPendingRequestKeys(
  affectedKeys: readonly string[],
  reason: 'responded' | 'cancelled',
  runtimeByKey: ReadonlyMap<string, SessionRuntimeState>,
  commitRuntime: (key: string, next: SessionRuntimeState) => void
): void {
  for (const key of affectedKeys) {
    const reconciled = reconcileRuntimeAfterPendingRequestSettled(
      key,
      runtimeByKey.get(key),
      reason
    )
    if (reconciled) commitRuntime(key, reconciled)
  }
}
