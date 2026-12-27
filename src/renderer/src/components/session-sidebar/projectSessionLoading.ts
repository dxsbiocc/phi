import type { SessionSummary } from '../../types'
import {
  recordProjectSessionsCacheHit,
  recordProjectSessionsFetchStart
} from '../../lib/rendererPerfDiagnostics'

type ProjectSessionLoad = {
  refreshKey: number
  promise: Promise<SessionSummary[]>
  resolvedSessions?: SessionSummary[]
  evictedPaths: Set<string>
}

type ProjectSessionEvictionListener = (sessionPath: string) => void

const projectSessionLoads = new Map<string, ProjectSessionLoad>()
const projectSessionEvictionListeners = new Map<string, Set<ProjectSessionEvictionListener>>()

export function shouldPrefetchProjectSessions(
  expanded: boolean,
  hasSearchSessions: boolean,
  isRemoteProject = false
): boolean {
  if (hasSearchSessions) return false
  if (isRemoteProject && !expanded) return false
  return true
}

export function loadProjectSessionsCached(
  projectId: string,
  refreshKey: number,
  load: () => Promise<SessionSummary[]>
): Promise<SessionSummary[]> {
  const cached = projectSessionLoads.get(projectId)
  if (cached?.refreshKey === refreshKey) {
    recordProjectSessionsCacheHit()
    return cached.promise
  }

  const finishFetch = recordProjectSessionsFetchStart()
  const entry: ProjectSessionLoad = {
    refreshKey,
    promise: Promise.resolve([]),
    evictedPaths: new Set<string>()
  }
  const promise = load()
    .then((result) => {
      finishFetch()
      const filtered =
        entry.evictedPaths.size === 0
          ? result
          : result.filter((session) => !entry.evictedPaths.has(session.path))
      entry.resolvedSessions = filtered
      return filtered
    })
    .catch((error) => {
      finishFetch()
      if (projectSessionLoads.get(projectId) === entry) {
        projectSessionLoads.delete(projectId)
      }
      throw error
    })
  entry.promise = promise
  projectSessionLoads.set(projectId, entry)
  return promise
}

export function subscribeProjectSessionEviction(
  projectId: string,
  listener: ProjectSessionEvictionListener
): () => void {
  let listeners = projectSessionEvictionListeners.get(projectId)
  if (!listeners) {
    listeners = new Set()
    projectSessionEvictionListeners.set(projectId, listeners)
  }
  listeners.add(listener)
  return () => {
    listeners?.delete(listener)
    if (
      listeners &&
      listeners.size === 0 &&
      projectSessionEvictionListeners.get(projectId) === listeners
    ) {
      projectSessionEvictionListeners.delete(projectId)
    }
  }
}

/**
 * Evicts a confirmed-deleted session directly from the cached project session list
 * and notifies mounted ProjectRow instances synchronously, avoiding both zombie
 * flicker, unhandled rejections on in-flight loads, and redundant IPC refetches.
 */
export function evictProjectSessionFromCache(projectId: string, sessionPath: string): void {
  const cached = projectSessionLoads.get(projectId)
  if (cached) {
    cached.evictedPaths.add(sessionPath)
    if (cached.resolvedSessions) {
      const next = cached.resolvedSessions.filter((session) => session.path !== sessionPath)
      if (next.length !== cached.resolvedSessions.length) {
        cached.resolvedSessions = next
        cached.promise = Promise.resolve(next)
      }
    }
  }
  const listeners = projectSessionEvictionListeners.get(projectId)
  if (listeners) {
    for (const listener of listeners) {
      listener(sessionPath)
    }
  }
}

export function evictProjectFromSessionCache(projectId: string): void {
  projectSessionLoads.delete(projectId)
  projectSessionEvictionListeners.delete(projectId)
}

export function resetProjectSessionLoadCacheForTesting(): void {
  projectSessionLoads.clear()
  projectSessionEvictionListeners.clear()
}
