import { join } from 'node:path'
import type {
  SearchIndexStatus,
  SearchMessageRole,
  SearchScope,
  SearchSessionsRequest,
  SearchSessionsResponse,
  SessionSearchHit
} from '../../../shared/searchTypes'
import { getPhiAgentDir } from '../runtime-paths'
import {
  buildContextSnippet,
  computeHighlightRanges,
  normalizeSearchText,
  parseSearchQuery,
  scoreFieldMatch,
  type ParsedSearchQuery
} from './query-parser'
import { SearchDatabase, type IndexedSessionRow, type MessageFtsMatchRow } from './search-db'
import { SearchIndexer, type ProjectLookupEntry } from './search-indexer'

const DEFAULT_RECENT_LIMIT = 12
const DEFAULT_SEARCH_LIMIT = 50
const MAX_LIMIT = 100
const RECENCY_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000

const ROLE_WEIGHT: Record<SearchMessageRole, number> = {
  user: 2.0,
  assistant: 1.2,
  tool: 0.6
}

export interface SearchServiceOptions {
  getAgentDir?: () => string
  dbPath?: string
  listProjects: () => readonly ProjectLookupEntry[]
  debounceMs?: number
}

export interface SearchService {
  querySessions(request: SearchSessionsRequest): SearchSessionsResponse
  getStatus(): SearchIndexStatus
  notifySessionChanged(sessionId: string): void
  notifySessionDeleted(sessionId: string): void
  startBackgroundReconcile(delayMs?: number): void
  syncNow(): void
  close(): void
}

function recencyBoost(isoTimestamp: string, nowMs: number): number {
  const parsed = Date.parse(isoTimestamp)
  if (!Number.isFinite(parsed)) return 0
  return 1.5 / (1 + Math.max(0, nowMs - parsed) / RECENCY_HALF_LIFE_MS)
}

function displayTitle(row: IndexedSessionRow): string {
  const title = row.title.trim()
  if (title) return title
  const first = row.firstMessage.trim()
  return first ? first.slice(0, 120) : row.sessionId
}

function resolveLiveProjectName(
  row: IndexedSessionRow,
  projectNameById: Map<string, string>
): string | null {
  return row.projectId ? (projectNameById.get(row.projectId) ?? row.projectName) : row.projectName
}

function filterCandidates(
  allSessions: readonly IndexedSessionRow[],
  projectNameById: Map<string, string>,
  scope: SearchScope,
  currentProjectId: string | null | undefined,
  projectFilter: string | null
): IndexedSessionRow[] {
  return allSessions.filter((row) => {
    if (scope === 'current_project' && currentProjectId && row.projectId !== currentProjectId) {
      return false
    }
    if (projectFilter) {
      const liveProjectName = resolveLiveProjectName(row, projectNameById) ?? ''
      if (!normalizeSearchText(liveProjectName).includes(projectFilter)) return false
    }
    return true
  })
}

interface ScoredSessionHit extends SessionSearchHit {
  lastActivityMs: number
}

function parseTimestampMs(isoTimestamp: string): number {
  const parsed = Date.parse(isoTimestamp)
  return Number.isFinite(parsed) ? parsed : 0
}

function recencyBoostFromMs(timestampMs: number, nowMs: number): number {
  if (timestampMs <= 0) return 0
  return 1.5 / (1 + Math.max(0, nowMs - timestampMs) / RECENCY_HALF_LIFE_MS)
}

function scoreMetadataCandidates(
  candidates: readonly IndexedSessionRow[],
  projectNameById: Map<string, string>,
  parsed: ParsedSearchQuery,
  scope: SearchScope,
  nowMs: number
): Map<string, ScoredSessionHit> {
  const hitsBySessionId = new Map<string, ScoredSessionHit>()
  if (parsed.roleFilter) return hitsBySessionId
  const isTitleOnly = scope === 'title_only' || parsed.titleOnly

  for (const row of candidates) {
    const liveProjectName = resolveLiveProjectName(row, projectNameById)
    const title = displayTitle(row)
    const titleScore = scoreFieldMatch(title, parsed) * 4.0
    const projectScore =
      !isTitleOnly && liveProjectName ? scoreFieldMatch(liveProjectName, parsed) * 2.5 : 0
    const firstMsgScore = !isTitleOnly ? scoreFieldMatch(row.firstMessage, parsed) * 1.5 : 0
    const crossFieldScore =
      !isTitleOnly && titleScore === 0 && projectScore === 0 && liveProjectName
        ? scoreFieldMatch(`${title} ${liveProjectName}`.trim(), parsed) * 2.2
        : 0

    const metaScore = Math.max(titleScore, projectScore, firstMsgScore, crossFieldScore)
    if (metaScore <= 0) continue

    const lastActivityMs = parseTimestampMs(row.lastActivityAt)
    hitsBySessionId.set(row.sessionId, {
      sessionPath: row.sessionPath,
      sessionId: row.sessionId,
      title,
      titleHighlights: [],
      projectId: row.projectId,
      projectName: liveProjectName,
      projectNameHighlights: [],
      lastActivityAt: row.lastActivityAt,
      lastActivityMs,
      status: row.status,
      score: metaScore + recencyBoostFromMs(lastActivityMs, nowMs)
    })
  }
  return hitsBySessionId
}

function groupMessageMatches(
  matches: readonly MessageFtsMatchRow[],
  candidateById: Map<string, IndexedSessionRow>
): Map<string, { best: MessageFtsMatchRow; bestScore: number; count: number }> {
  const grouped = new Map<
    string,
    { best: MessageFtsMatchRow; bestScore: number; seenEventIds: Set<string> }
  >()

  for (const msg of matches) {
    if (!candidateById.has(msg.sessionId)) continue
    const bm25Magnitude = Math.max(0.2, Math.min(10, Math.abs(msg.rank) || 1.0))
    const msgScore = ROLE_WEIGHT[msg.role] * bm25Magnitude
    const existing = grouped.get(msg.sessionId)
    if (!existing) {
      grouped.set(msg.sessionId, {
        best: msg,
        bestScore: msgScore,
        seenEventIds: new Set([msg.eventId])
      })
      continue
    }
    if (existing.seenEventIds.has(msg.eventId)) continue
    existing.seenEventIds.add(msg.eventId)
    if (msgScore > existing.bestScore) {
      existing.best = msg
      existing.bestScore = msgScore
    }
  }

  const out = new Map<string, { best: MessageFtsMatchRow; bestScore: number; count: number }>()
  for (const [sessionId, entry] of grouped) {
    out.set(sessionId, {
      best: entry.best,
      bestScore: entry.bestScore,
      count: entry.seenEventIds.size
    })
  }
  return out
}

function mergeFullTextMatches(
  db: SearchDatabase,
  hitsBySessionId: Map<string, ScoredSessionHit>,
  candidates: readonly IndexedSessionRow[],
  projectNameById: Map<string, string>,
  parsed: ParsedSearchQuery,
  scope: SearchScope,
  currentProjectId: string | null | undefined,
  nowMs: number
): void {
  if (scope === 'title_only' || parsed.titleOnly || candidates.length === 0) return

  const candidateById = new Map(candidates.map((row) => [row.sessionId, row]))
  const useProjectSubquery = scope === 'current_project' && Boolean(currentProjectId)
  const restrictedIds =
    !useProjectSubquery && parsed.projectFilter ? [...candidateById.keys()] : null

  let messageMatches: MessageFtsMatchRow[] = []
  try {
    messageMatches = db.searchMessages(parsed.terms, parsed.phrases, {
      roleFilter: parsed.roleFilter,
      projectId: useProjectSubquery ? currentProjectId : null,
      allowedSessionIds: restrictedIds,
      limit: 300
    })
  } catch {
    return
  }

  for (const [sessionId, group] of groupMessageMatches(messageMatches, candidateById)) {
    const row = candidateById.get(sessionId)
    if (!row) continue
    const snippetData = buildContextSnippet(group.best.content, parsed.terms, parsed.phrases, 140)
    const snippet = {
      eventId: group.best.eventId,
      role: group.best.role,
      text: snippetData.text,
      highlights: snippetData.highlights,
      createdAt: group.best.createdAt,
      extraMatchCount: Math.max(0, group.count - 1)
    }

    const existingHit = hitsBySessionId.get(sessionId)
    if (existingHit) {
      existingHit.score += group.bestScore * 0.65
      existingHit.snippet = snippet
      continue
    }

    const liveProjectName = resolveLiveProjectName(row, projectNameById)
    const title = displayTitle(row)
    const lastActivityMs = parseTimestampMs(row.lastActivityAt)
    hitsBySessionId.set(sessionId, {
      sessionPath: row.sessionPath,
      sessionId: row.sessionId,
      title,
      titleHighlights: [],
      projectId: row.projectId,
      projectName: liveProjectName,
      projectNameHighlights: [],
      lastActivityAt: row.lastActivityAt,
      lastActivityMs,
      status: row.status,
      score: group.bestScore + recencyBoostFromMs(lastActivityMs, nowMs),
      snippet
    })
  }
}

export function createSearchService(options: SearchServiceOptions): SearchService {
  const getAgentDir = options.getAgentDir ?? getPhiAgentDir
  const dbPath = options.dbPath ?? join(getAgentDir(), 'cache', 'search-index.sqlite')
  const db = new SearchDatabase(dbPath)
  const indexer = new SearchIndexer({
    db,
    getAgentDir,
    listProjects: options.listProjects,
    debounceMs: options.debounceMs
  })

  let hydratedOnce = false

  function ensureHydrated(): void {
    indexer.flushPending()
    if (hydratedOnce) return
    hydratedOnce = true
    try {
      if (db.listIndexedSessionIds().length === 0) {
        // Non-blocking fast metadata hydration + async full-text background reconcile.
        indexer.hydrateMetadataFast()
      } else {
        indexer.scheduleBackgroundReconcile(0)
      }
    } catch {
      // Non-fatal; degrade gracefully.
    }
  }

  return {
    querySessions(request: SearchSessionsRequest): SearchSessionsResponse {
      ensureHydrated()

      const requestId = typeof request.requestId === 'number' ? request.requestId : 0
      const scope = request.scope ?? 'all'
      const parsed = parseSearchQuery(request.query ?? '')
      const defaultLimit = parsed.hasContentCriteria ? DEFAULT_SEARCH_LIMIT : DEFAULT_RECENT_LIMIT
      const limit = Math.max(1, Math.min(request.limit ?? defaultLimit, MAX_LIMIT))
      const nowMs = Date.now()

      const projectNameById = new Map(options.listProjects().map((p) => [p.id, p.name]))
      const candidates = filterCandidates(
        db.listAllSessions(),
        projectNameById,
        scope,
        request.currentProjectId,
        parsed.projectFilter
      )

      if (!parsed.hasContentCriteria) {
        const hits: SessionSearchHit[] = candidates.slice(0, limit).map((row) => ({
          sessionPath: row.sessionPath,
          sessionId: row.sessionId,
          title: displayTitle(row),
          titleHighlights: [],
          projectId: row.projectId,
          projectName: resolveLiveProjectName(row, projectNameById),
          projectNameHighlights: [],
          lastActivityAt: row.lastActivityAt,
          status: row.status,
          score: recencyBoost(row.lastActivityAt, nowMs)
        }))
        return {
          requestId,
          hits,
          totalMatched: candidates.length,
          indexStatus: indexer.getStatus(),
          unavailableProjectCount: 0
        }
      }

      const hitsBySessionId = scoreMetadataCandidates(
        candidates,
        projectNameById,
        parsed,
        scope,
        nowMs
      )
      mergeFullTextMatches(
        db,
        hitsBySessionId,
        candidates,
        projectNameById,
        parsed,
        scope,
        request.currentProjectId,
        nowMs
      )

      const sortedHits = [...hitsBySessionId.values()].sort(
        (a, b) => b.score - a.score || b.lastActivityMs - a.lastActivityMs
      )
      const isTitleOnly = scope === 'title_only' || parsed.titleOnly
      const topHits: SessionSearchHit[] = sortedHits.slice(0, limit).map((hit) => ({
        sessionPath: hit.sessionPath,
        sessionId: hit.sessionId,
        title: hit.title,
        titleHighlights: computeHighlightRanges(hit.title, parsed.terms, parsed.phrases),
        projectId: hit.projectId,
        projectName: hit.projectName,
        projectNameHighlights:
          !isTitleOnly && hit.projectName
            ? computeHighlightRanges(hit.projectName, parsed.terms, parsed.phrases)
            : [],
        lastActivityAt: hit.lastActivityAt,
        status: hit.status,
        score: hit.score,
        ...(hit.snippet ? { snippet: hit.snippet } : {})
      }))

      return {
        requestId,
        hits: topHits,
        totalMatched: sortedHits.length,
        indexStatus: indexer.getStatus(),
        unavailableProjectCount: 0
      }
    },

    getStatus: () => indexer.getStatus(),
    notifySessionChanged: (sessionId) => indexer.markSessionDirty(sessionId),
    notifySessionDeleted: (sessionId) => indexer.markSessionDeleted(sessionId),
    startBackgroundReconcile: (delayMs = 500) => indexer.scheduleBackgroundReconcile(delayMs),
    syncNow: () => {
      hydratedOnce = true
      indexer.reconcileAllSync()
    },
    close: () => {
      indexer.close()
      db.close()
    }
  }
}
