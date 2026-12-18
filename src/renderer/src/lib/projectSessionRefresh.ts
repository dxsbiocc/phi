import type { Project, SessionSummary } from '../types'

const projectIdByPhiSessionId = new Map<string, string>()
const projectIdBySessionPath = new Map<string, string>()

export interface SessionProjectLookupInput {
  projectId?: string | null
  phiSessionId?: string | null
  sessionPath?: string | null
  cwd?: string | null
}

/**
 * Records the owning project for a session so future background events and
 * mutations can invalidate only that project's sidebar row instead of fanning
 * out across every project in the workspace.
 */
export function registerSessionProject(
  identity: { phiSessionId?: string | null; sessionPath?: string | null },
  projectId: string | null | undefined
): void {
  if (!projectId) return
  if (typeof identity.phiSessionId === 'string' && identity.phiSessionId.length > 0) {
    projectIdByPhiSessionId.set(identity.phiSessionId, projectId)
  }
  if (typeof identity.sessionPath === 'string' && identity.sessionPath.length > 0) {
    projectIdBySessionPath.set(identity.sessionPath, projectId)
  }
}

export function registerProjectSessions(
  projectId: string,
  sessions: readonly Pick<SessionSummary, 'phiSessionId' | 'path'>[]
): void {
  if (!projectId) return
  for (const session of sessions) {
    registerSessionProject(
      { phiSessionId: session.phiSessionId, sessionPath: session.path },
      projectId
    )
  }
}

export function lookupProjectIdForSession(identity: {
  phiSessionId?: string | null
  sessionPath?: string | null
}): string | null {
  if (typeof identity.phiSessionId === 'string' && identity.phiSessionId.length > 0) {
    const found = projectIdByPhiSessionId.get(identity.phiSessionId)
    if (found) return found
  }
  if (typeof identity.sessionPath === 'string' && identity.sessionPath.length > 0) {
    const found = projectIdBySessionPath.get(identity.sessionPath)
    if (found) return found
  }
  return null
}

export function resolveProjectIdsForSession(
  target: SessionProjectLookupInput,
  projects: readonly Pick<Project, 'id' | 'workingDirectory' | 'location'>[]
): string[] {
  if (typeof target.projectId === 'string' && target.projectId.length > 0) {
    return [target.projectId]
  }

  const indexed = lookupProjectIdForSession(target)
  if (indexed) return [indexed]

  const cwd = typeof target.cwd === 'string' && target.cwd.length > 0 ? target.cwd : null
  if (!cwd) return []

  const matched: string[] = []
  for (const project of projects) {
    if (
      project.workingDirectory === cwd ||
      (project.location?.kind === 'ssh' && project.location.remoteRoot === cwd)
    ) {
      matched.push(project.id)
    }
  }
  return matched
}

export function resetSessionProjectIndexForTesting(): void {
  projectIdByPhiSessionId.clear()
  projectIdBySessionPath.clear()
}
