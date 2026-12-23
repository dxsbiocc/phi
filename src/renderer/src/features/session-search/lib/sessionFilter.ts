import type { SessionSummary } from '../../../types'

export function normalizeSessionQuery(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase()
}

export function matchesSessionQuery(session: SessionSummary, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true
  if (
    typeof session.name === 'string' &&
    normalizeSessionQuery(session.name).includes(normalizedQuery)
  ) {
    return true
  }
  return (
    typeof session.firstMessage === 'string' &&
    normalizeSessionQuery(session.firstMessage).includes(normalizedQuery)
  )
}

export function filterSessionSummaries(
  sessions: readonly SessionSummary[],
  normalizedQuery: string
): SessionSummary[] {
  return normalizedQuery
    ? sessions.filter((session) => matchesSessionQuery(session, normalizedQuery))
    : [...sessions]
}
