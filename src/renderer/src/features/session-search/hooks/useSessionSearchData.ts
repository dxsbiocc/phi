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
  open?: boolean
  sessions: SessionSummary[]
  projects: Project[]
  activeProjectId: string | null
  activeCwd: string
  mode: SearchDomainMode
  innerQuery: string
  scope: SearchScope
  canOpenWorkspaceFile: boolean
  onFetchProjectSessions: (
    workingDirectory: string,
    projectId?: string
  ) => Promise<SessionSummary[]>
}

export function useSessionSearchData({
  open = true,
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

  const [sessionHits, setSessionHits] = useState<SessionSearchHit[]>([])
  const [hasNativeResult, setHasNativeResult] = useState(false)
  const [fileHits, setFileHits] = useState<WorkspaceFileSearchHit[]>([])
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
    if (!open || !hasNativeSearch || !getStatus || indexStatus?.state !== 'indexing') return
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
  }, [hasNativeSearch, indexStatus?.state, open, rendererApi])

  // Native main-process SQLite FTS5 + metadata search.
  useEffect(() => {
    const searchSessions = rendererApi?.searchSessions
    if (!open || !hasNativeSearch || !searchSessions) return
    if (mode === 'commands' || mode === 'files') return
    const requestId = ++requestCounterRef.current
    const trimmed = innerQuery.trim()
    const timer = window.setTimeout(
      () => {
        void searchSessions({
          query: innerQuery,
          scope,
          currentProjectId: activeProjectId,
          limit: trimmed ? MAX_SEARCH_RESULTS : MAX_RECENT_RESULTS,
          requestId
        })
          .then((response) => {
            if (requestCounterRef.current !== requestId) return
            setSessionHits(response.hits)
            setHasNativeResult(true)
            setIndexStatus(response.indexStatus)
            setUnavailableProjects(response.unavailableProjectCount)
          })
          .catch(() => {
            if (requestCounterRef.current !== requestId) return
            setUnavailableProjects((count) => Math.max(1, count))
          })
      },
      trimmed.length >= 2 ? FULLTEXT_DEBOUNCE_MS : 0
    )
    return () => window.clearTimeout(timer)
  }, [
    activeProjectId,
    hasNativeSearch,
    indexReadyTick,
    innerQuery,
    mode,
    open,
    projectSessionRefreshSequence,
    rendererApi,
    scope
  ])

  // Workspace file search provider.
  useEffect(() => {
    const searchWorkspaceFiles = rendererApi?.searchWorkspaceFiles
    if (!open || !hasWorkspaceFileSearch || !searchWorkspaceFiles) return
    if (mode !== 'files' && !(mode === 'unified' && innerQuery.trim().length >= 2)) return
    const requestId = ++fileRequestCounterRef.current
    const timer = window.setTimeout(() => {
      void searchWorkspaceFiles({
        query: innerQuery,
        workingDirectory: activeCwd,
        limit: mode === 'files' ? 20 : 5,
        requestId
      })
        .then((response) => {
          if (fileRequestCounterRef.current !== requestId) return
          setFileHits(response.hits)
        })
        .catch(() => {
          if (fileRequestCounterRef.current !== requestId) return
          setFileHits([])
        })
    }, FULLTEXT_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [activeCwd, hasWorkspaceFileSearch, innerQuery, mode, open, rendererApi])

  const visibleFileHits = useMemo<WorkspaceFileSearchHit[]>(() => {
    if (!hasWorkspaceFileSearch) return []
    if (mode !== 'files' && !(mode === 'unified' && innerQuery.trim().length >= 2)) return []
    return fileHits
  }, [fileHits, hasWorkspaceFileSearch, innerQuery, mode])

  const effectiveSessionHits = useMemo<SessionSearchHit[]>(() => {
    if (mode === 'commands' || mode === 'files') return []
    // Before the first native IPC response returns, render the in-memory recent
    // sessions immediately so the dialog opens at its final height with zero jump.
    if (hasNativeSearch && hasNativeResult) return sessionHits
    const localResults = buildSessionSearchResults(
      sessions,
      projects,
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
    fallbackSnapshot.sessionsByProjectId,
    hasNativeResult,
    hasNativeSearch,
    innerQuery,
    mode,
    projects,
    sessionHits,
    sessions
  ])

  return {
    sessionHits: effectiveSessionHits,
    fileHits: visibleFileHits,
    indexStatus,
    hasPendingFallback: !hasNativeSearch && fallbackSnapshot.pending > 0,
    hasUnavailableProjects: unavailableProjects > 0 || fallbackSnapshot.failed > 0
  }
}
