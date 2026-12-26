import type { SessionSummary } from '../../../types'

interface CachedSessionSearchMeta {
  nameRaw: string | undefined
  firstMessageRaw: string | undefined
  activityRaw: string | undefined
  nameNorm: string
  firstMessageNorm: string
  activityMs: number
}

const sessionSearchMetaCache = new WeakMap<SessionSummary, CachedSessionSearchMeta>()

export function normalizeSessionQuery(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  // Fast ASCII path avoids costly Unicode NFKC + ICU locale lowercasing when pure ASCII.
  let isAscii = true
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) > 0x7f) {
      isAscii = false
      break
    }
  }
  return isAscii ? trimmed.toLowerCase() : trimmed.normalize('NFKC').toLocaleLowerCase()
}

export function getCachedSessionSearchMeta(session: SessionSummary): CachedSessionSearchMeta {
  const nameRaw = session.name
  const firstMessageRaw = session.firstMessage
  const activityRaw = session.lastActivityAt ?? session.modified ?? session.created
  const cached = sessionSearchMetaCache.get(session)
  if (
    cached &&
    cached.nameRaw === nameRaw &&
    cached.firstMessageRaw === firstMessageRaw &&
    cached.activityRaw === activityRaw
  ) {
    return cached
  }
  const parsed = activityRaw ? Date.parse(activityRaw) : NaN
  const next: CachedSessionSearchMeta = {
    nameRaw,
    firstMessageRaw,
    activityRaw,
    nameNorm: typeof nameRaw === 'string' ? normalizeSessionQuery(nameRaw) : '',
    firstMessageNorm:
      typeof firstMessageRaw === 'string' ? normalizeSessionQuery(firstMessageRaw) : '',
    activityMs: Number.isFinite(parsed) ? parsed : 0
  }
  sessionSearchMetaCache.set(session, next)
  return next
}

export function matchesNormalizedSessionQuery(
  session: SessionSummary,
  normalizedQuery: string
): boolean {
  if (!normalizedQuery) return true
  const meta = getCachedSessionSearchMeta(session)
  return (
    (meta.nameNorm.length > 0 && meta.nameNorm.includes(normalizedQuery)) ||
    (meta.firstMessageNorm.length > 0 && meta.firstMessageNorm.includes(normalizedQuery))
  )
}

export function filterSessionSummaries(
  sessions: readonly SessionSummary[],
  normalizedQuery: string
): SessionSummary[] {
  if (!normalizedQuery) return sessions as SessionSummary[]
  const matched: SessionSummary[] = []
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!
    if (matchesNormalizedSessionQuery(session, normalizedQuery)) {
      matched.push(session)
    }
  }
  return matched
}
