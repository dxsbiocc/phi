import type { SessionSummary } from '../../../types'
import { filterSessionSummaries, normalizeSessionQuery } from './sessionFilter'

export type SessionSearchResult = {
  session: SessionSummary
  projectName: string | null
}

type SearchProject = { id: string; name: string }

function activityTime(session: SessionSummary): number {
  const parsed = Date.parse(session.lastActivityAt ?? session.modified ?? session.created)
  return Number.isFinite(parsed) ? parsed : 0
}

export function buildSessionSearchResults(
  ordinarySessions: readonly SessionSummary[],
  projects: readonly SearchProject[],
  projectSessions: Readonly<Record<string, SessionSummary[]>>,
  query: string,
  limit: number
): SessionSearchResult[] {
  const normalizedQuery = normalizeSessionQuery(query)
  const results: Array<SessionSearchResult & { time: number }> = []
  const seenPaths = new Set<string>()

  const append = (session: SessionSummary, projectName: string | null): void => {
    if (seenPaths.has(session.path)) return
    seenPaths.add(session.path)
    results.push({ session, projectName, time: activityTime(session) })
  }

  for (const session of filterSessionSummaries(ordinarySessions, normalizedQuery)) {
    append(session, null)
  }
  for (const project of projects) {
    const sessions = projectSessions[project.id] ?? []
    const matchedSessions = normalizeSessionQuery(project.name).includes(normalizedQuery)
      ? sessions
      : filterSessionSummaries(sessions, normalizedQuery)
    for (const session of matchedSessions) {
      append(session, project.name)
    }
  }

  results.sort((a, b) => b.time - a.time)
  return results.slice(0, limit).map(({ session, projectName }) => ({ session, projectName }))
}
