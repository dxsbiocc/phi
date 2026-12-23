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

export function unregisterSessionProject(identity: {
  phiSessionId?: string | null
  sessionPath?: string | null
}): void {
  if (typeof identity.phiSessionId === 'string' && identity.phiSessionId.length > 0) {
    projectIdByPhiSessionId.delete(identity.phiSessionId)
  }
  if (typeof identity.sessionPath === 'string' && identity.sessionPath.length > 0) {
    projectIdBySessionPath.delete(identity.sessionPath)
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

function normalizeProjectPath(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const normalized = value
    .trim()
    .replaceAll('\\', '/')
    .replace(/(.+)\/+$/u, '$1')
  return normalized.length > 0 ? normalized : null
}

function matchesRemoteProjectAnchorCwd(normalizedCwd: string, projectId: string): boolean {
  return normalizedCwd.endsWith(`/remote-project-anchors/${projectId}`)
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

  const cwd = normalizeProjectPath(target.cwd)
  if (!cwd) return []

  const matched: string[] = []
  for (const project of projects) {
    const matchesLocal =
      normalizeProjectPath(project.workingDirectory) === cwd ||
      (project.location?.kind === 'local' &&
        (normalizeProjectPath(project.location.path) === cwd ||
          normalizeProjectPath(project.location.realPath) === cwd))
    const matchesRemote =
      project.location?.kind === 'ssh' &&
      (normalizeProjectPath(project.location.remoteRoot) === cwd ||
        normalizeProjectPath(project.location.canonicalRoot) === cwd ||
        matchesRemoteProjectAnchorCwd(cwd, project.id))
    if (matchesLocal || matchesRemote) {
      matched.push(project.id)
    }
  }
  return matched
}

export function resetSessionProjectIndexForTesting(): void {
  projectIdByPhiSessionId.clear()
  projectIdBySessionPath.clear()
}
