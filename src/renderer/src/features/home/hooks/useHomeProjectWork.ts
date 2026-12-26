import { useEffect, useMemo, useState } from 'react'

import { loadProjectSessionsCached } from '../../../components/session-sidebar/projectSessionLoading'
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

/**
 * Loads per-project sessions for HomeView through the shared `loadProjectSessionsCached`
 * cache keyed by each project's own refresh version, eliminating duplicate startup IPC
 * storms and 120-project re-fetches whenever a single project's session updates.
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

  const [projectResult, setProjectResult] = useState<{
    key: string
    work: HomeRecentWorkItem[]
    incomplete: boolean
  } | null>(null)

  const projectResultIsCurrent = projectResult?.key === projectScopeKey
  const projectWork = projectResultIsCurrent ? projectResult.work : []
  const projectConversationsLoading = projects.length > 0 && !projectResultIsCurrent
  const projectConversationsIncomplete = projectResultIsCurrent ? projectResult.incomplete : false

  useEffect(() => {
    let active = true
    void Promise.allSettled(
      projects.map(async (project): Promise<HomeRecentWorkItem[]> => {
        const perProjectRefreshKey =
          projectSessionRefreshKey +
          storeGlobalRefreshKey +
          (storeRefreshVersions[project.id] ?? 0)
        const projectSessions = await loadProjectSessionsCached(
          project.id,
          perProjectRefreshKey,
          () => onFetchProjectSessions(project)
        )
        return projectSessions.map((session) => ({ session, project }))
      })
    ).then((results) => {
      if (!active) return
      setProjectResult({
        key: projectScopeKey,
        work: results.flatMap((result) => (result.status === 'fulfilled' ? result.value : [])),
        incomplete: results.some((result) => result.status === 'rejected')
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

  return {
    effectiveRefreshKey,
    projectWork,
    projectConversationsLoading,
    projectConversationsIncomplete
  }
}
