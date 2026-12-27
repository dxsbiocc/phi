import { useEffect, useMemo, useState } from 'react'

import {
  loadProjectSessionsCached,
  subscribeProjectSessionEviction
} from '../../../components/session-sidebar/projectSessionLoading'
import { registerProjectSessions } from '../../../lib/projectSessionRefresh'
import { useSessionStore } from '../../../stores/sessionStore'
import type { Project, SessionSummary } from '../../../types'
import type { HomeRecentWorkItem } from '../lib/homeOverview'

export interface UseHomeProjectWorkOptions {
  projects: readonly Project[]
  projectSessionRefreshKey: number
  onFetchProjectSessions: (project: Project) => Promise<SessionSummary[]>
}

export interface UseHomeProjectWorkResult {
  effectiveRefreshKey: number
  projectWork: HomeRecentWorkItem[]
  projectConversationsLoading: boolean
  projectConversationsIncomplete: boolean
}

interface CachedProjectSessionsState {
  readonly sessionsByProjectId: Readonly<Record<string, readonly SessionSummary[]>>
  readonly failedProjectIds: Readonly<Record<string, true>>
  readonly hydratedOnce: boolean
}

/**
 * Loads per-project sessions for HomeView through the shared `loadProjectSessionsCached`
 * cache keyed by each project's own refresh version, preserving stale-while-revalidate
 * entries during single-project refreshes so HomeView never flashes empty.
 */
export function useHomeProjectWork({
  projects,
  projectSessionRefreshKey,
  onFetchProjectSessions
}: UseHomeProjectWorkOptions): UseHomeProjectWorkResult {
  const storeRefreshSequence = useSessionStore((state) => state.projectSessionRefreshSequence)
  const storeGlobalRefreshKey = useSessionStore((state) => state.projectSessionRefreshKey)
  const storeRefreshVersions = useSessionStore((state) => state.projectSessionRefreshVersions)

  const effectiveRefreshKey = projectSessionRefreshKey + storeRefreshSequence
  const projectScopeKey = useMemo(
    () =>
      `${projectSessionRefreshKey + storeGlobalRefreshKey}|${projects
        .map((project) => `${project.id}:${storeRefreshVersions[project.id] ?? 0}`)
        .join('|')}`,
    [projectSessionRefreshKey, projects, storeGlobalRefreshKey, storeRefreshVersions]
  )

  const [cacheState, setCacheState] = useState<CachedProjectSessionsState>(() => ({
    sessionsByProjectId: {},
    failedProjectIds: {},
    hydratedOnce: false
  }))

  useEffect(() => {
    if (projects.length === 0) return
    let active = true
    void Promise.allSettled(
      projects.map(async (project): Promise<{ projectId: string; sessions: SessionSummary[] }> => {
        const perProjectRefreshKey =
          projectSessionRefreshKey + storeGlobalRefreshKey + (storeRefreshVersions[project.id] ?? 0)
        const projectSessions = await loadProjectSessionsCached(
          project.id,
          perProjectRefreshKey,
          () => onFetchProjectSessions(project)
        )
        registerProjectSessions(project.id, projectSessions)
        return { projectId: project.id, sessions: projectSessions }
      })
    ).then((results) => {
      if (!active) return
      setCacheState((previous) => {
        const nextById: Record<string, readonly SessionSummary[]> = {}
        const nextFailed: Record<string, true> = {}
        projects.forEach((project, index) => {
          const outcome = results[index]
          if (outcome?.status === 'fulfilled') {
            nextById[project.id] = outcome.value.sessions
          } else {
            nextFailed[project.id] = true
            if (previous.sessionsByProjectId[project.id]) {
              nextById[project.id] = previous.sessionsByProjectId[project.id]
            }
          }
        })
        return {
          sessionsByProjectId: nextById,
          failedProjectIds: nextFailed,
          hydratedOnce: true
        }
      })
    })
    return () => {
      active = false
    }
  }, [
    onFetchProjectSessions,
    projectScopeKey,
    projectSessionRefreshKey,
    projects,
    storeGlobalRefreshKey,
    storeRefreshVersions
  ])

  useEffect(() => {
    if (projects.length === 0) return undefined
    const unsubscribes = projects.map((project) =>
      subscribeProjectSessionEviction(project.id, (removedPath) => {
        setCacheState((previous) => {
          const existing = previous.sessionsByProjectId[project.id]
          if (!existing) return previous
          const filtered = existing.filter((session) => session.path !== removedPath)
          if (filtered.length === existing.length) return previous
          return {
            ...previous,
            sessionsByProjectId: {
              ...previous.sessionsByProjectId,
              [project.id]: filtered
            }
          }
        })
      })
    )
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe()
    }
  }, [projects])

  const projectWork = useMemo<HomeRecentWorkItem[]>(
    () =>
      projects.flatMap((project) =>
        (cacheState.sessionsByProjectId[project.id] ?? []).map((session) => ({
          session,
          project
        }))
      ),
    [cacheState.sessionsByProjectId, projects]
  )
  const projectConversationsLoading = projects.length > 0 && !cacheState.hydratedOnce
  const projectConversationsIncomplete = useMemo(
    () => projects.some((project) => Boolean(cacheState.failedProjectIds[project.id])),
    [cacheState.failedProjectIds, projects]
  )

  return {
    effectiveRefreshKey,
    projectWork,
    projectConversationsLoading,
    projectConversationsIncomplete
  }
}
