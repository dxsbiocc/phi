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

type ProjectPathCandidate = Pick<Project, 'id' | 'workingDirectory' | 'location'>

type ProjectPathIndex = {
  byPath: Map<string, string[]>
  sshProjectIds: Set<string>
}

const REMOTE_PROJECT_ANCHOR_SEGMENT = '/remote-project-anchors/'
const projectPathIndexCache = new WeakMap<readonly ProjectPathCandidate[], ProjectPathIndex>()

function addProjectPathMapping(
  byPath: Map<string, string[]>,
  rawPath: string | null | undefined,
  projectId: string
): void {
  const normalized = normalizeProjectPath(rawPath)
  if (!normalized) return
  const existing = byPath.get(normalized)
  if (!existing) {
    byPath.set(normalized, [projectId])
    return
  }
  if (!existing.includes(projectId)) existing.push(projectId)
}

function getProjectPathIndex(projects: readonly ProjectPathCandidate[]): ProjectPathIndex {
  const cached = projectPathIndexCache.get(projects)
  if (cached) return cached
  const byPath = new Map<string, string[]>()
  const sshProjectIds = new Set<string>()
  for (const project of projects) {
    addProjectPathMapping(byPath, project.workingDirectory, project.id)
    if (project.location?.kind === 'local') {
      addProjectPathMapping(byPath, project.location.path, project.id)
      addProjectPathMapping(byPath, project.location.realPath, project.id)
    } else if (project.location?.kind === 'ssh') {
      sshProjectIds.add(project.id)
      addProjectPathMapping(byPath, project.location.remoteRoot, project.id)
      addProjectPathMapping(byPath, project.location.canonicalRoot, project.id)
    }
  }
  const index: ProjectPathIndex = { byPath, sshProjectIds }
  projectPathIndexCache.set(projects, index)
  return index
}

export function resolveProjectIdsForSession(
  target: SessionProjectLookupInput,
  projects: readonly ProjectPathCandidate[]
): string[] {
  if (typeof target.projectId === 'string' && target.projectId.length > 0) {
    return [target.projectId]
  }

  const indexed = lookupProjectIdForSession(target)
  if (indexed) return [indexed]

  if (projects.length === 0) return []
  const cwd = normalizeProjectPath(target.cwd)
  if (!cwd) return []

  const { byPath, sshProjectIds } = getProjectPathIndex(projects)
  const directMatches = byPath.get(cwd)

  let anchorProjectId: string | null = null
  if (sshProjectIds.size > 0) {
    const markerIndex = cwd.lastIndexOf(REMOTE_PROJECT_ANCHOR_SEGMENT)
    if (markerIndex >= 0) {
      const candidateId = cwd.slice(markerIndex + REMOTE_PROJECT_ANCHOR_SEGMENT.length)
      if (candidateId.length > 0 && sshProjectIds.has(candidateId)) {
        anchorProjectId = candidateId
      }
    }
  }

  if (!directMatches && !anchorProjectId) return []
  if (!anchorProjectId) return directMatches!.slice()
  if (!directMatches) return [anchorProjectId]
  return directMatches.includes(anchorProjectId)
    ? directMatches.slice()
    : [...directMatches, anchorProjectId]
}

export function resetSessionProjectIndexForTesting(): void {
  projectIdByPhiSessionId.clear()
  projectIdBySessionPath.clear()
}
