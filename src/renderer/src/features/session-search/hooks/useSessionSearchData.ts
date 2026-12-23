import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  SearchIndexStatus,
  SearchScope,
  SessionSearchHit,
  WorkspaceFileSearchHit
} from '../../../../../shared/searchTypes'
import { getRendererApi } from '../../../lib/rendererApi'
import { sessionTitle } from '../../../lib/sessionSidebarShared'
import { useSessionStore } from '../../../stores/sessionStore'
import type { Project, SessionSummary } from '../../../types'
import type { SearchDomainMode } from '../components/SearchResultRows'
import { loadProjectSessionsForSearch } from '../lib/projectSessionSearch'
import { buildSessionSearchResults } from '../lib/sessionSearchResults'

const MAX_RECENT_RESULTS = 12
const MAX_SEARCH_RESULTS = 50
const FULLTEXT_DEBOUNCE_MS = 90
const INDEX_STATUS_POLL_MS = 500

interface UseSessionSearchDataOptions {
  sessions: SessionSummary[]
  projects: Project[]
  activeProjectId: string | null
  activeCwd: string
  mode: SearchDomainMode
  innerQuery: string
  scope: SearchScope | 'projects'
  canOpenWorkspaceFile: boolean
  onFetchProjectSessions: (
    workingDirectory: string,
    projectId?: string
  ) => Promise<SessionSummary[]>
}

export function useSessionSearchData({
  sessions,
  projects,
  activeProjectId,
  activeCwd,
  mode,
  innerQuery,
  scope,
  canOpenWorkspaceFile,
  onFetchProjectSessions
}: UseSessionSearchDataOptions): {
  sessionHits: SessionSearchHit[]
  fileHits: WorkspaceFileSearchHit[]
  indexStatus: SearchIndexStatus | null
  hasPendingFallback: boolean
  hasUnavailableProjects: boolean
} {
  const projectSessionRefreshSequence = useSessionStore(
    (state) => state.projectSessionRefreshSequence
  )
  const rendererApi = getRendererApi()
  const hasNativeSearch = typeof rendererApi?.searchSessions === 'function'

  const activeProject = useMemo(
    () => (activeProjectId ? projects.find((p) => p.id === activeProjectId) : undefined),
    [activeProjectId, projects]
  )
  const isRemoteProject = activeProject?.location?.kind === 'ssh'
  const hasWorkspaceFileSearch =
    typeof rendererApi?.searchWorkspaceFiles === 'function' &&
    Boolean(activeCwd) &&
    !isRemoteProject &&
    canOpenWorkspaceFile

  const isProjectsOnly = mode === 'unified' && scope === 'projects'
  const sessionSearchDisabled = mode === 'commands' || mode === 'files' || isProjectsOnly
  const nativeSessionScope: SearchScope = scope === 'projects' ? 'all' : scope

  const [sessionResult, setSessionResult] = useState<{
    query: string
    scope: SearchScope
    projectId: string | null
    hits: SessionSearchHit[]
  }>({ query: '', scope: 'all', projectId: null, hits: [] })
  const [fileResult, setFileResult] = useState<{
    cwd: string
    query: string
    hits: WorkspaceFileSearchHit[]
  }>({ cwd: '', query: '', hits: [] })
  const [indexStatus, setIndexStatus] = useState<SearchIndexStatus | null>(null)
  const [indexReadyTick, setIndexReadyTick] = useState(0)
  const [unavailableProjects, setUnavailableProjects] = useState(0)
  const [fallbackSnapshot, setFallbackSnapshot] = useState<{
    sessionsByProjectId: Record<string, SessionSummary[]>
    pending: number
    failed: number
  }>({
    sessionsByProjectId: {},
    pending: hasNativeSearch ? 0 : projects.length,
    failed: 0
  })

  const requestCounterRef = useRef(0)
  const fileRequestCounterRef = useRef(0)
  const lastQueriedTextRef = useRef<string | null>(null)
  const wasSessionSearchDisabledRef = useRef(false)

  // Fallback path only when native search IPC is absent (isolated tests).
  useEffect(() => {
    if (hasNativeSearch) return
    let active = true
    void loadProjectSessionsForSearch(
      projects,
      onFetchProjectSessions,
      (projectId, result) => {
        setFallbackSnapshot((previous) => ({
          sessionsByProjectId:
            'sessions' in result
              ? { ...previous.sessionsByProjectId, [projectId]: result.sessions }
              : previous.sessionsByProjectId,
          pending: Math.max(0, previous.pending - 1),
          failed: previous.failed + ('failed' in result ? 1 : 0)
        }))
      },
      () => active
    )
    return () => {
      active = false
    }
  }, [hasNativeSearch, projects, onFetchProjectSessions, projectSessionRefreshSequence])

  // Poll indexing progress while background initial indexing is active; refresh query once ready.
  useEffect(() => {
    const getStatus = rendererApi?.getSearchIndexStatus
    if (!hasNativeSearch || !getStatus || indexStatus?.state !== 'indexing') return
    let active = true
    const timer = window.setInterval(() => {
      void getStatus()
        .then((nextStatus) => {
          if (!active) return
          setIndexStatus(nextStatus)
          if (nextStatus.state !== 'indexing') {
            setIndexReadyTick((tick) => tick + 1)
          }
        })
        .catch(() => {
          // Non-fatal.
        })
    }, INDEX_STATUS_POLL_MS)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [hasNativeSearch, indexStatus?.state, rendererApi])

  // Native main-process SQLite FTS5 + metadata search.
  useEffect(() => {
    const searchSessions = rendererApi?.searchSessions
    if (!hasNativeSearch || !searchSessions) return
    if (sessionSearchDisabled) {
      // Cancel any in-flight session IPC so late responses cannot mutate state while in projects/files/commands mode.
      requestCounterRef.current += 1
      wasSessionSearchDisabledRef.current = true
      return
    }
    const requestId = ++requestCounterRef.current
    const trimmed = innerQuery.trim()
    const returningFromDisabled = wasSessionSearchDisabledRef.current
    wasSessionSearchDisabledRef.current = false
    const queryUnchanged = lastQueriedTextRef.current === innerQuery
    const delayMs =
      trimmed.length >= 2 && !queryUnchanged && !returningFromDisabled ? FULLTEXT_DEBOUNCE_MS : 0
    lastQueriedTextRef.current = innerQuery
    const timer = window.setTimeout(() => {
      void searchSessions({
        query: innerQuery,
        scope: nativeSessionScope,
        currentProjectId: activeProjectId,
        limit: trimmed ? MAX_SEARCH_RESULTS : MAX_RECENT_RESULTS,
        requestId
      })
        .then((response) => {
          if (requestCounterRef.current !== requestId) return
          setSessionResult({
            query: innerQuery,
            scope: nativeSessionScope,
            projectId: activeProjectId,
            hits: response.hits
          })
          setIndexStatus(response.indexStatus)
          setUnavailableProjects(response.unavailableProjectCount)
        })
        .catch(() => {
          if (requestCounterRef.current !== requestId) return
          setUnavailableProjects((count) => Math.max(1, count))
        })
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [
    activeProjectId,
    hasNativeSearch,
    indexReadyTick,
    innerQuery,
    nativeSessionScope,
    projectSessionRefreshSequence,
    rendererApi,
    sessionSearchDisabled
  ])

  const isFileSearchEnabled =
    hasWorkspaceFileSearch &&
    !isProjectsOnly &&
    (mode === 'files' ||
      (mode === 'unified' && scope !== 'title_only' && innerQuery.trim().length >= 2))

  // Workspace file search provider.
  useEffect(() => {
    const searchWorkspaceFiles = rendererApi?.searchWorkspaceFiles
    if (!isFileSearchEnabled || !searchWorkspaceFiles) {
      fileRequestCounterRef.current += 1
      return
    }
    const requestId = ++fileRequestCounterRef.current
    const trimmed = innerQuery.trim()
    const delayMs = mode === 'files' && !trimmed ? 0 : FULLTEXT_DEBOUNCE_MS
    const timer = window.setTimeout(() => {
      void searchWorkspaceFiles({
        query: innerQuery,
        workingDirectory: activeCwd,
        limit: mode === 'files' ? 20 : 5,
        requestId
      })
        .then((response) => {
          if (fileRequestCounterRef.current !== requestId) return
          setFileResult({ cwd: activeCwd, query: innerQuery, hits: response.hits })
        })
        .catch(() => {
          if (fileRequestCounterRef.current !== requestId) return
          setFileResult({ cwd: activeCwd, query: innerQuery, hits: [] })
        })
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [activeCwd, innerQuery, isFileSearchEnabled, mode, rendererApi])

  const visibleFileHits = useMemo<WorkspaceFileSearchHit[]>(() => {
    if (!isFileSearchEnabled || fileResult.cwd !== activeCwd) return []
    const prevQuery = fileResult.query.trim()
    const nextQuery = innerQuery.trim()
    if (
      prevQuery !== nextQuery &&
      (!prevQuery ||
        !nextQuery ||
        (!nextQuery.startsWith(prevQuery) && !prevQuery.startsWith(nextQuery)))
    ) {
      return []
    }
    return fileResult.hits
  }, [activeCwd, fileResult, innerQuery, isFileSearchEnabled])

  const effectiveSessionHits = useMemo<SessionSearchHit[]>(() => {
    if (sessionSearchDisabled) return []
    if (hasNativeSearch) {
      if (
        sessionResult.scope !== nativeSessionScope ||
        sessionResult.projectId !== activeProjectId
      ) {
        return []
      }
      const prevQuery = sessionResult.query.trim()
      const nextQuery = innerQuery.trim()
      if (
        prevQuery !== nextQuery &&
        (!prevQuery ||
          !nextQuery ||
          (!nextQuery.startsWith(prevQuery) && !prevQuery.startsWith(nextQuery)))
      ) {
        return []
      }
      return sessionResult.hits
    }
    const scopedSessions = nativeSessionScope === 'current_project' ? [] : sessions
    const scopedProjects =
      nativeSessionScope === 'current_project'
        ? projects.filter((project) => project.id === activeProjectId)
        : projects
    const localResults = buildSessionSearchResults(
      scopedSessions,
      scopedProjects,
      fallbackSnapshot.sessionsByProjectId,
      innerQuery,
      innerQuery.trim() ? MAX_SEARCH_RESULTS : MAX_RECENT_RESULTS
    )
    return localResults.map(({ session, projectName }) => ({
      sessionPath: session.path,
      sessionId: session.phiSessionId ?? session.id,
      title: sessionTitle(session),
      titleHighlights: [],
      projectId: null,
      projectName,
      projectNameHighlights: [],
      lastActivityAt: session.lastActivityAt ?? session.modified ?? session.created,
      status: session.status,
      score: 1
    }))
  }, [
    activeProjectId,
    fallbackSnapshot.sessionsByProjectId,
    hasNativeSearch,
    innerQuery,
    nativeSessionScope,
    projects,
    sessionResult,
    sessionSearchDisabled,
    sessions
  ])

  return {
    sessionHits: effectiveSessionHits,
    fileHits: visibleFileHits,
    indexStatus,
    hasPendingFallback: !isProjectsOnly && !hasNativeSearch && fallbackSnapshot.pending > 0,
    hasUnavailableProjects:
      !isProjectsOnly && (unavailableProjects > 0 || fallbackSnapshot.failed > 0)
  }
}
