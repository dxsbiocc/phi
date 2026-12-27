import { useCallback, useEffect, useMemo, useState } from 'react'

import { registerProjectSessions } from '../../lib/projectSessionRefresh'
import { EMPTY_DELETING_SESSIONS, useSessionStore } from '../../stores/sessionStore'
import type { Project, SessionSummary } from '../../types'
import {
  loadProjectSessionsCached,
  shouldPrefetchProjectSessions,
  subscribeProjectSessionEviction
} from './projectSessionLoading'

export const EMPTY_PROJECT_SESSIONS: readonly SessionSummary[] = []

/**
 * Structural equality check for sidebar session lists so background refresh ticks
 * that return identical summaries preserve array identity and avoid cascading
 * ProjectRow re-renders across collapsed projects.
 */
export function areProjectSessionListsEqual(
  prev: readonly SessionSummary[] | null,
  next: readonly SessionSummary[]
): boolean {
  if (!prev || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]
    const b = next[i]
    if (
      a.path !== b.path ||
      a.id !== b.id ||
      a.name !== b.name ||
      a.modified !== b.modified ||
      a.lastActivityAt !== b.lastActivityAt ||
      a.status !== b.status ||
      a.unreadKind !== b.unreadKind ||
      a.messageCount !== b.messageCount ||
      a.firstMessage !== b.firstMessage ||
      a.currentRunId !== b.currentRunId ||
      a.queuePosition !== b.queuePosition
    ) {
      return false
    }
  }
  return true
}

export interface UseProjectRowSessionsOptions {
  project: Project
  expanded: boolean
  refreshKey: number
  searchSessions?: readonly SessionSummary[]
  onFetchSessions: (workingDirectory: string, projectId?: string) => Promise<SessionSummary[]>
}

export interface UseProjectRowSessionsResult {
  effectiveRefreshKey: number
  sessionsReady: boolean
  loadFailed: boolean
  rawProjectSessions: readonly SessionSummary[]
  deletingSessionsByPath: ReadonlyMap<string, 'local' | 'remote'>
  projectSessionCount: number
  handleRetryLoad: () => void
}

export function useProjectRowSessions({
  project,
  expanded,
  refreshKey,
  searchSessions,
  onFetchSessions
}: UseProjectRowSessionsOptions): UseProjectRowSessionsResult {
  const storeRefreshKey = useSessionStore(
    (state) =>
      state.projectSessionRefreshKey + (state.projectSessionRefreshVersions[project.id] ?? 0)
  )
  const effectiveRefreshKey = refreshKey + storeRefreshKey
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null)
  const knownSessions = searchSessions ?? sessions ?? EMPTY_PROJECT_SESSIONS
  const deletingSessionsByPath = useSessionStore((state) => {
    if (state.deletingSessionsByPath.size === 0) return EMPTY_DELETING_SESSIONS
    for (let i = 0; i < knownSessions.length; i += 1) {
      if (state.deletingSessionsByPath.has(knownSessions[i].path)) {
        return state.deletingSessionsByPath
      }
    }
    return EMPTY_DELETING_SESSIONS
  })
  // A failed read is not an empty project; keep it distinct so it can be retried.
  const [loadFailed, setLoadFailed] = useState(false)
  const [retryNonce, setRetryNonce] = useState(0)

  const sessionsReady = searchSessions !== undefined || sessions !== null
  const rawProjectSessions = searchSessions ?? sessions ?? EMPTY_PROJECT_SESSIONS
  const projectSessionCount = useMemo(() => {
    if (deletingSessionsByPath.size === 0) return rawProjectSessions.length
    let count = 0
    for (let i = 0; i < rawProjectSessions.length; i += 1) {
      if (deletingSessionsByPath.get(rawProjectSessions[i].path) !== 'local') count += 1
    }
    return count
  }, [deletingSessionsByPath, rawProjectSessions])

  const handleRetryLoad = useCallback((): void => {
    setRetryNonce((value) => value + 1)
  }, [])

  useEffect(() => {
    if (
      !shouldPrefetchProjectSessions(
        expanded,
        searchSessions !== undefined,
        project.location?.kind === 'ssh'
      )
    ) {
      return
    }
    let cancelled = false
    void loadProjectSessionsCached(project.id, effectiveRefreshKey, () =>
      onFetchSessions(project.workingDirectory, project.id)
    ).then(
      (nextSessions) => {
        if (cancelled) return
        registerProjectSessions(project.id, nextSessions)
        setLoadFailed((prev) => (prev ? false : prev))
        setSessions((prev) =>
          areProjectSessionListsEqual(prev, nextSessions) ? prev : nextSessions
        )
      },
      () => {
        if (cancelled) return
        setLoadFailed(true)
        setSessions((prev) => (prev && prev.length === 0 ? prev : []))
      }
    )
    return () => {
      cancelled = true
    }
  }, [
    effectiveRefreshKey,
    expanded,
    onFetchSessions,
    project.id,
    project.workingDirectory,
    retryNonce,
    searchSessions
  ])

  useEffect(
    () =>
      subscribeProjectSessionEviction(project.id, (removedPath) => {
        setSessions((previous) => {
          if (!previous) return previous
          const next = previous.filter((session) => session.path !== removedPath)
          return next.length === previous.length ? previous : next
        })
      }),
    [project.id]
  )

  return {
    effectiveRefreshKey,
    sessionsReady,
    loadFailed,
    rawProjectSessions,
    deletingSessionsByPath,
    projectSessionCount,
    handleRetryLoad
  }
}
