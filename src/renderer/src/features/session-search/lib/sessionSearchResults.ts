import type { SessionSummary } from '../../../types'
import { getCachedSessionSearchMeta, normalizeSessionQuery } from './sessionFilter'

type SessionSearchResult = {
  session: SessionSummary
  projectName: string | null
}

type SearchProject = { id: string; name: string }

interface PreparedCorpusItem {
  session: SessionSummary
  projectName: string | null
  projectNorm: string
  nameNorm: string
  firstMessageNorm: string
  activityMs: number
  seq: number
}

interface PreparedSessionCorpus {
  ordinaryLen: number
  ordinaryFirst: SessionSummary | undefined
  ordinaryLast: SessionSummary | undefined
  projectsRef: readonly SearchProject[]
  projectsLen: number
  projectSessionsRef: Readonly<Record<string, SessionSummary[]>>
  sortedItems: PreparedCorpusItem[]
  insertionItems: PreparedCorpusItem[] | null
}

const projectNameNormCache = new WeakMap<SearchProject, { raw: string; norm: string }>()
const preparedCorpusCache = new WeakMap<readonly SessionSummary[], PreparedSessionCorpus>()

function normalizedProjectName(project: SearchProject): string {
  const cached = projectNameNormCache.get(project)
  if (cached && cached.raw === project.name) return cached.norm
  const norm = normalizeSessionQuery(project.name)
  projectNameNormCache.set(project, { raw: project.name, norm })
  return norm
}

function buildPreparedCorpus(
  ordinarySessions: readonly SessionSummary[],
  projects: readonly SearchProject[],
  projectSessions: Readonly<Record<string, SessionSummary[]>>
): PreparedSessionCorpus {
  const items: PreparedCorpusItem[] = []
  const seenPaths = new Set<string>()
  let hasDuplicatePaths = false
  let seq = 0

  for (let i = 0; i < ordinarySessions.length; i += 1) {
    const session = ordinarySessions[i]!
    if (seenPaths.has(session.path)) hasDuplicatePaths = true
    else seenPaths.add(session.path)
    const meta = getCachedSessionSearchMeta(session)
    items.push({
      session,
      projectName: null,
      projectNorm: '',
      nameNorm: meta.nameNorm,
      firstMessageNorm: meta.firstMessageNorm,
      activityMs: meta.activityMs,
      seq: seq++
    })
  }

  for (let p = 0; p < projects.length; p += 1) {
    const project = projects[p]!
    const sessions = projectSessions[project.id]
    if (!sessions || sessions.length === 0) continue
    const pNorm = normalizedProjectName(project)
    for (let i = 0; i < sessions.length; i += 1) {
      const session = sessions[i]!
      if (seenPaths.has(session.path)) hasDuplicatePaths = true
      else seenPaths.add(session.path)
      const meta = getCachedSessionSearchMeta(session)
      items.push({
        session,
        projectName: project.name,
        projectNorm: pNorm,
        nameNorm: meta.nameNorm,
        firstMessageNorm: meta.firstMessageNorm,
        activityMs: meta.activityMs,
        seq: seq++
      })
    }
  }

  const insertionItems = hasDuplicatePaths ? items.slice() : null
  items.sort((a, b) => b.activityMs - a.activityMs || a.seq - b.seq)

  return {
    ordinaryLen: ordinarySessions.length,
    ordinaryFirst: ordinarySessions[0],
    ordinaryLast: ordinarySessions[ordinarySessions.length - 1],
    projectsRef: projects,
    projectsLen: projects.length,
    projectSessionsRef: projectSessions,
    sortedItems: items,
    insertionItems
  }
}

function getPreparedCorpus(
  ordinarySessions: readonly SessionSummary[],
  projects: readonly SearchProject[],
  projectSessions: Readonly<Record<string, SessionSummary[]>>
): PreparedSessionCorpus {
  const cached = preparedCorpusCache.get(ordinarySessions)
  if (
    cached &&
    cached.ordinaryLen === ordinarySessions.length &&
    cached.ordinaryFirst === ordinarySessions[0] &&
    cached.ordinaryLast === ordinarySessions[ordinarySessions.length - 1] &&
    cached.projectsRef === projects &&
    cached.projectsLen === projects.length &&
    cached.projectSessionsRef === projectSessions
  ) {
    return cached
  }
  const built = buildPreparedCorpus(ordinarySessions, projects, projectSessions)
  preparedCorpusCache.set(ordinarySessions, built)
  return built
}

function itemMatchesQuery(item: PreparedCorpusItem, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true
  return (
    (item.projectNorm.length > 0 && item.projectNorm.includes(normalizedQuery)) ||
    (item.nameNorm.length > 0 && item.nameNorm.includes(normalizedQuery)) ||
    (item.firstMessageNorm.length > 0 && item.firstMessageNorm.includes(normalizedQuery))
  )
}

export function buildSessionSearchResults(
  ordinarySessions: readonly SessionSummary[],
  projects: readonly SearchProject[],
  projectSessions: Readonly<Record<string, SessionSummary[]>>,
  query: string,
  limit: number
): SessionSearchResult[] {
  if (limit <= 0) return []
  const normalizedQuery = normalizeSessionQuery(query)
  const corpus = getPreparedCorpus(ordinarySessions, projects, projectSessions)

  if (!corpus.insertionItems) {
    const output: SessionSearchResult[] = []
    const sorted = corpus.sortedItems
    for (let i = 0; i < sorted.length; i += 1) {
      const item = sorted[i]!
      if (!itemMatchesQuery(item, normalizedQuery)) continue
      output.push({ session: item.session, projectName: item.projectName })
      if (output.length >= limit) break
    }
    return output
  }

  const seenPaths = new Set<string>()
  const matched: PreparedCorpusItem[] = []
  for (let i = 0; i < corpus.insertionItems.length; i += 1) {
    const item = corpus.insertionItems[i]!
    if (seenPaths.has(item.session.path)) continue
    if (itemMatchesQuery(item, normalizedQuery)) {
      seenPaths.add(item.session.path)
      matched.push(item)
    }
  }
  matched.sort((a, b) => b.activityMs - a.activityMs || a.seq - b.seq)
  const count = Math.min(limit, matched.length)
  const output = new Array<SessionSearchResult>(count)
  for (let i = 0; i < count; i += 1) {
    const item = matched[i]!
    output[i] = { session: item.session, projectName: item.projectName }
  }
  return output
}
