import { sessionDraftKey } from './sessionDrafts'
import type {
  AgentEventSummary,
  AgentUserInteractionRequest,
  SessionSummary,
  ToolApprovalRequest
} from '../types'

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

let activeSessionRefresh: Promise<void> | null = null
let trailingSessionRefresh: Promise<void> | null = null

/**
 * One full snapshot read at a time. Requests made during it share a trailing
 * read, rather than racing older results or missing a mutation during the read.
 */
export function enqueueSessionRefresh(read: () => Promise<void>): Promise<void> {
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

export function sameSessionSummary(left: SessionSummary, right: SessionSummary): boolean {
  if (left === right) return true
  let leftCount = 0
  for (const key in left) {
    if (!Object.hasOwn(left, key)) continue
    leftCount += 1
    if (
      !Object.hasOwn(right, key) ||
      !Object.is(left[key as keyof SessionSummary], right[key as keyof SessionSummary])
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

export function sameSessionIdentity(
  left: { path: string | null; phiSessionId?: string | null },
  right: { path: string | null; phiSessionId?: string | null }
): boolean {
  return left.phiSessionId && right.phiSessionId
    ? left.phiSessionId === right.phiSessionId
    : left.path !== null && left.path === right.path
}
