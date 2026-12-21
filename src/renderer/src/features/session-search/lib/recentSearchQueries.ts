const STORAGE_KEY = 'phi:recent-search-queries:v1'
const MAX_RECENT_QUERIES = 5

export function readRecentSearchQueries(): string[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(0, MAX_RECENT_QUERIES)
  } catch {
    return []
  }
}

export function saveRecentSearchQuery(query: string): string[] {
  const trimmed = query.trim()
  if (!trimmed || trimmed.length < 2) return readRecentSearchQueries()
  const existing = readRecentSearchQueries().filter((item) => item !== trimmed)
  const next = [trimmed, ...existing].slice(0, MAX_RECENT_QUERIES)
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
  return next
}
