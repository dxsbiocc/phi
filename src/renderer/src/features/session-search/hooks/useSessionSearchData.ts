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
const DEFAULT_SNAPSHOT_FRESH_MS = 10_000
const EMPTY_SESSION_HITS: SessionSearchHit[] = []
const EMPTY_FILE_HITS: WorkspaceFileSearchHit[] = []

interface CachedDefaultSearchSnapshot {
  projectId: string | null
  refreshSeq: number
  hits: SessionSearchHit[]
  indexStatus: SearchIndexStatus | null
  unavailableProjectCount: number
  fetchedAt: number
}

let cachedDefaultSearchSnapshot: CachedDefaultSearchSnapshot | null = null
let warmInFlightKey: string | null = null

/**
 * Pre-warms the default empty-query SQLite recent-sessions snapshot on hover or
 * idle so the first open of SessionSearchPanel renders final hits on Frame 0
 * with 0ms IPC wait and 0 mid-animation height jumps.
 */
export function warmSessionSearchDefaultSnapshot(activeProjectId?: string | null): void {
  const rendererApi = getRendererApi()
  const searchSessions = rendererApi?.searchSessions
  if (typeof searchSessions !== 'function') return
  const storeState = useSessionStore.getState()
  const resolvedProjectId =
    activeProjectId !== undefined ? activeProjectId : storeState.activeProjectId
  const refreshSeq = storeState.projectSessionRefreshSequence
  if (
    cachedDefaultSearchSnapshot &&
    cachedDefaultSearchSnapshot.projectId === resolvedProjectId &&
    cachedDefaultSearchSnapshot.refreshSeq === refreshSeq &&
    Date.now() - cachedDefaultSearchSnapshot.fetchedAt < DEFAULT_SNAPSHOT_FRESH_MS
  ) {
    return
  }
  const key = `${resolvedProjectId ?? ''}:${refreshSeq}`
  if (warmInFlightKey === key) return
  warmInFlightKey = key
  void searchSessions({
    query: '',
    scope: 'all',
    currentProjectId: resolvedProjectId,
    limit: MAX_RECENT_RESULTS,
    requestId: 0
  })
    .then((response) => {
      if (useSessionStore.getState().projectSessionRefreshSequence !== refreshSeq) return
      cachedDefaultSearchSnapshot = {
        projectId: resolvedProjectId,
        refreshSeq,
        hits: response.hits,
        indexStatus: response.indexStatus,
        unavailableProjectCount: response.unavailableProjectCount,
        fetchedAt: Date.now()
      }
    })
    .catch(() => {
      // Best-effort warmup; live open will retry cleanly.
    })
    .finally(() => {
      if (warmInFlightKey === key) warmInFlightKey = null
    })
}

function isPrefixCompatibleQuery(prevRaw: string, nextRaw: string): boolean {
  const prevQuery = prevRaw.trim()
  const nextQuery = nextRaw.trim()
  if (prevQuery === nextQuery) return true
  if (!prevQuery || !nextQuery) return false
  return nextQuery.startsWith(prevQuery) || prevQuery.startsWith(nextQuery)
}

interface UseSessionSearchDataOptions {
  open?: boolean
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

  const isProjectsOnly = mode === 'unified' && scope === 'projects'
  const sessionSearchDisabled = mode === 'commands' || mode === 'files' || isProjectsOnly
  const nativeSessionScope: SearchScope = scope === 'projects' ? 'all' : scope
  const isDefaultQuery =
    !innerQuery.trim() && nativeSessionScope === 'all' && !sessionSearchDisabled

  const warmMatch =
    hasNativeSearch &&
    isDefaultQuery &&
    cachedDefaultSearchSnapshot?.refreshSeq === projectSessionRefreshSequence &&
    cachedDefaultSearchSnapshot.projectId === activeProjectId
      ? cachedDefaultSearchSnapshot
      : null

  const [nativeResult, setNativeResult] = useState<{
    query: string
    scope: SearchScope
    projectId: string | null
    refreshSeq: number
    hits: SessionSearchHit[]
    indexStatus: SearchIndexStatus | null
    unavailableProjects: number
  } | null>(() =>
    warmMatch
      ? {
          query: innerQuery,
          scope: nativeSessionScope,
          projectId: activeProjectId,
          refreshSeq: projectSessionRefreshSequence,
          hits: warmMatch.hits,
          indexStatus: warmMatch.indexStatus,
          unavailableProjects: warmMatch.unavailableProjectCount
        }
      : null
  )
  const [fileResult, setFileResult] = useState<{
    cwd: string
    query: string
    hits: WorkspaceFileSearchHit[]
  }>({ cwd: '', query: '', hits: EMPTY_FILE_HITS })
  const [polledIndexStatus, setPolledIndexStatus] = useState<SearchIndexStatus | null>(null)
  const [indexReadyTick, setIndexReadyTick] = useState(0)
  const [searchErrorTick, setSearchErrorTick] = useState(0)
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

  const activeNativeMatch =
    nativeResult &&
    nativeResult.query === innerQuery &&
    nativeResult.scope === nativeSessionScope &&
    nativeResult.projectId === activeProjectId &&
    nativeResult.refreshSeq === projectSessionRefreshSequence
      ? nativeResult
      : null

  const effectiveIndexStatus =
    polledIndexStatus ??
    activeNativeMatch?.indexStatus ??
    nativeResult?.indexStatus ??
    warmMatch?.indexStatus ??
    null

  // Fallback path only when native search IPC is absent (isolated tests).
  useEffect(() => {
    if (!open || hasNativeSearch) return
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
  }, [hasNativeSearch, onFetchProjectSessions, open, projectSessionRefreshSequence, projects])

  // Poll indexing progress while background initial indexing is active; refresh query once ready.
  useEffect(() => {
    const getStatus = rendererApi?.getSearchIndexStatus
    if (!open || !hasNativeSearch || !getStatus || effectiveIndexStatus?.state !== 'indexing')
      return
    let active = true
    const pollStatus = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void getStatus()
        .then((nextStatus) => {
          if (!active) return
          setPolledIndexStatus(nextStatus)
          if (nextStatus.state !== 'indexing') {
            setIndexReadyTick((tick) => tick + 1)
          }
        })
        .catch(() => {
          // Non-fatal.
        })
    }
    const timer = window.setInterval(pollStatus, INDEX_STATUS_POLL_MS)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', pollStatus)
    }
    return () => {
      active = false
      window.clearInterval(timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', pollStatus)
      }
    }
  }, [effectiveIndexStatus?.state, hasNativeSearch, open, rendererApi])

  // Native main-process SQLite FTS5 + metadata search.
  useEffect(() => {
    const searchSessions = rendererApi?.searchSessions
    if (!open || !hasNativeSearch || !searchSessions) return
    if (sessionSearchDisabled) {
      // Cancel any in-flight session IPC so late responses cannot mutate state while in projects/files/commands mode.
      requestCounterRef.current += 1
      wasSessionSearchDisabledRef.current = true
      return
    }
    const trimmed = innerQuery.trim()
    const defaultQuery = !trimmed && nativeSessionScope === 'all'
    const returningFromDisabled = wasSessionSearchDisabledRef.current
    wasSessionSearchDisabledRef.current = false

    if (
      defaultQuery &&
      !returningFromDisabled &&
      indexReadyTick === 0 &&
      cachedDefaultSearchSnapshot &&
      cachedDefaultSearchSnapshot.projectId === activeProjectId &&
      cachedDefaultSearchSnapshot.refreshSeq === projectSessionRefreshSequence &&
      Date.now() - cachedDefaultSearchSnapshot.fetchedAt < DEFAULT_SNAPSHOT_FRESH_MS
    ) {
      lastQueriedTextRef.current = innerQuery
      return
    }

    const requestId = ++requestCounterRef.current
    const queryUnchanged = lastQueriedTextRef.current === innerQuery
    const delayMs =
      trimmed.length >= 2 && !queryUnchanged && !returningFromDisabled ? FULLTEXT_DEBOUNCE_MS : 0
    lastQueriedTextRef.current = innerQuery

    const executeSearch = (): void => {
      void searchSessions({
        query: innerQuery,
        scope: nativeSessionScope,
        currentProjectId: activeProjectId,
        limit: trimmed ? MAX_SEARCH_RESULTS : MAX_RECENT_RESULTS,
        requestId
      })
        .then((response) => {
          if (defaultQuery) {
            cachedDefaultSearchSnapshot = {
              projectId: activeProjectId,
              refreshSeq: projectSessionRefreshSequence,
              hits: response.hits,
              indexStatus: response.indexStatus,
              unavailableProjectCount: response.unavailableProjectCount,
              fetchedAt: Date.now()
            }
          }
          if (requestCounterRef.current !== requestId) return
          setPolledIndexStatus(null)
          setSearchErrorTick(0)
          setNativeResult({
            query: innerQuery,
            scope: nativeSessionScope,
            projectId: activeProjectId,
            refreshSeq: projectSessionRefreshSequence,
            hits: response.hits,
            indexStatus: response.indexStatus,
            unavailableProjects: response.unavailableProjectCount
          })
        })
        .catch(() => {
          if (requestCounterRef.current !== requestId) return
          setSearchErrorTick((count) => count + 1)
        })
    }

    if (delayMs === 0) {
      executeSearch()
      return
    }
    const timer = window.setTimeout(executeSearch, delayMs)
    return () => window.clearTimeout(timer)
  }, [
    activeProjectId,
    hasNativeSearch,
    indexReadyTick,
    innerQuery,
    nativeSessionScope,
    open,
    projectSessionRefreshSequence,
    rendererApi,
    sessionSearchDisabled
  ])

  const isFileSearchEnabled =
    open &&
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
    const executeFileSearch = (): void => {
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
          setFileResult({ cwd: activeCwd, query: innerQuery, hits: EMPTY_FILE_HITS })
        })
    }
    if (delayMs === 0) {
      executeFileSearch()
      return
    }
    const timer = window.setTimeout(executeFileSearch, delayMs)
    return () => window.clearTimeout(timer)
  }, [activeCwd, innerQuery, isFileSearchEnabled, mode, rendererApi])

  const visibleFileHits = useMemo<WorkspaceFileSearchHit[]>(() => {
    if (!isFileSearchEnabled || fileResult.cwd !== activeCwd) return EMPTY_FILE_HITS
    if (!isPrefixCompatibleQuery(fileResult.query, innerQuery)) return EMPTY_FILE_HITS
    return fileResult.hits
  }, [activeCwd, fileResult, innerQuery, isFileSearchEnabled])

  const effectiveSessionHits = useMemo<SessionSearchHit[]>(() => {
    if (!open || sessionSearchDisabled) return EMPTY_SESSION_HITS
    if (hasNativeSearch) {
      if (activeNativeMatch) return activeNativeMatch.hits
      if (warmMatch) return warmMatch.hits
      if (
        nativeResult &&
        nativeResult.scope === nativeSessionScope &&
        nativeResult.projectId === activeProjectId &&
        isPrefixCompatibleQuery(nativeResult.query, innerQuery)
      ) {
        return nativeResult.hits
      }
      if (!isDefaultQuery || nativeResult !== null) {
        return EMPTY_SESSION_HITS
      }
    }
    // Fallback path (or initial Frame-0 open before first native IPC snapshot resolves).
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
    activeNativeMatch,
    activeProjectId,
    fallbackSnapshot.sessionsByProjectId,
    hasNativeSearch,
    innerQuery,
    isDefaultQuery,
    nativeResult,
    nativeSessionScope,
    open,
    projects,
    sessionSearchDisabled,
    sessions,
    warmMatch
  ])

  const unavailableProjects =
    searchErrorTick > 0
      ? 1
      : (activeNativeMatch?.unavailableProjects ??
        nativeResult?.unavailableProjects ??
        warmMatch?.unavailableProjectCount ??
        0)

  return {
    sessionHits: effectiveSessionHits,
    fileHits: visibleFileHits,
    indexStatus: effectiveIndexStatus,
    hasPendingFallback: !isProjectsOnly && !hasNativeSearch && fallbackSnapshot.pending > 0,
    hasUnavailableProjects:
      !isProjectsOnly && (unavailableProjects > 0 || fallbackSnapshot.failed > 0)
  }
}
