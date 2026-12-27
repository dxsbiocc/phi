import { useEffect, useMemo, useRef, useState } from 'react'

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

function mergeFetchedProjectSessions(
  previous: CachedProjectSessionsState,
  projects: readonly Project[],
  targets: ReadonlyArray<{ project: Project; perProjectRefreshKey: number }>,
  results: ReadonlyArray<PromiseSettledResult<{ sessions: SessionSummary[] }>>,
  loadedKeys: Record<string, number>
): CachedProjectSessionsState {
  const nextById: Record<string, readonly SessionSummary[]> = {}
  const nextFailed: Record<string, true> = {}
  for (const project of projects) {
    if (previous.sessionsByProjectId[project.id]) {
      nextById[project.id] = previous.sessionsByProjectId[project.id]
    }
    if (previous.failedProjectIds[project.id]) {
      nextFailed[project.id] = true
    }
  }
  targets.forEach(({ project, perProjectRefreshKey }, index) => {
    const outcome = results[index]
    if (outcome?.status === 'fulfilled') {
      loadedKeys[project.id] = perProjectRefreshKey
      nextById[project.id] = outcome.value.sessions
      delete nextFailed[project.id]
    } else {
      nextFailed[project.id] = true
    }
  })
  return {
    sessionsByProjectId: nextById,
    failedProjectIds: nextFailed,
    hydratedOnce: true
  }
}

function useProjectSessionEvictionSync(
  projects: readonly Project[],
  setCacheState: React.Dispatch<React.SetStateAction<CachedProjectSessionsState>>
): void {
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
  }, [projects, setCacheState])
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
  const loadedKeyByProjectRef = useRef<Record<string, number>>({})
  const fetchFnRef = useRef(onFetchProjectSessions)

  useEffect(() => {
    if (projects.length === 0) return
    const fetchChanged = fetchFnRef.current !== onFetchProjectSessions
    fetchFnRef.current = onFetchProjectSessions
    const currentProjectIds = new Set(projects.map((project) => project.id))
    for (const cachedId of Object.keys(loadedKeyByProjectRef.current)) {
      if (!currentProjectIds.has(cachedId)) delete loadedKeyByProjectRef.current[cachedId]
    }
    const baseKey = projectSessionRefreshKey + storeGlobalRefreshKey
    const targets = projects.flatMap((project) => {
      const perProjectRefreshKey = baseKey + (storeRefreshVersions[project.id] ?? 0)
      const upToDate =
        !fetchChanged &&
        loadedKeyByProjectRef.current[project.id] === perProjectRefreshKey &&
        cacheState.hydratedOnce &&
        !cacheState.failedProjectIds[project.id]
      return upToDate ? [] : [{ project, perProjectRefreshKey }]
    })
    if (targets.length === 0) return

    let active = true
    void Promise.allSettled(
      targets.map(async ({ project, perProjectRefreshKey }) => {
        const sessions = await loadProjectSessionsCached(project.id, perProjectRefreshKey, () =>
          onFetchProjectSessions(project)
        )
        registerProjectSessions(project.id, sessions)
        return { sessions }
      })
    ).then((results) => {
      if (!active) return
      setCacheState((previous) =>
        mergeFetchedProjectSessions(
          previous,
          projects,
          targets,
          results,
          loadedKeyByProjectRef.current
        )
      )
    })
    return () => {
      active = false
    }
  }, [
    cacheState.failedProjectIds,
    cacheState.hydratedOnce,
    onFetchProjectSessions,
    projectScopeKey,
    projectSessionRefreshKey,
    projects,
    storeGlobalRefreshKey,
    storeRefreshVersions
  ])

  useProjectSessionEvictionSync(projects, setCacheState)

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
