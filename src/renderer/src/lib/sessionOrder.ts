import type { SessionSummary } from '../types'

const PINNED_SESSIONS_STORAGE_PREFIX = 'phi.pinnedSessions.'
const pinnedListenersByScope = new Map<string, Set<() => void>>()
const EMPTY_PINNED_KEYS: readonly string[] = Object.freeze([])
const pinnedSnapshotCache = new Map<string, { raw: string | null; keys: readonly string[] }>()

function pinnedStorageKey(scopeKey: string): string {
  return `${PINNED_SESSIONS_STORAGE_PREFIX}${scopeKey}`
}

function normalizeKeyList(keys: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const item of keys) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue
    seen.add(item)
    normalized.push(item)
  }
  return normalized
}

function notifyPinnedListeners(scopeKey: string): void {
  const listeners = pinnedListenersByScope.get(scopeKey)
  if (!listeners) return
  for (const listener of listeners) {
    listener()
  }
}

export function sessionActivityTime(session: SessionSummary): number {
  for (const value of [session.lastActivityAt, session.modified, session.created]) {
    const timestamp = value ? Date.parse(value) : NaN
    if (Number.isFinite(timestamp)) return timestamp
  }
  return 0
}

export function orderSessionsForDisplay<T extends SessionSummary>(sessions: readonly T[]): T[] {
  return [...sessions].sort((left, right) => {
    const activityDifference = sessionActivityTime(right) - sessionActivityTime(left)
    if (activityDifference !== 0) return activityDifference
    return left.path.localeCompare(right.path)
  })
}

export function sessionPinKey(session: Pick<SessionSummary, 'phiSessionId' | 'path'>): string {
  return session.phiSessionId || session.path
}

export function readPinnedSessionKeys(scopeKey: string): string[] {
  return [...getPinnedSessionKeysSnapshot(scopeKey)]
}

export function getPinnedSessionKeysSnapshot(scopeKey: string): readonly string[] {
  if (typeof window === 'undefined' || !window.localStorage) return EMPTY_PINNED_KEYS
  try {
    const raw = window.localStorage.getItem(pinnedStorageKey(scopeKey))
    const cached = pinnedSnapshotCache.get(scopeKey)
    if (cached && cached.raw === raw) return cached.keys
    const parsed = raw ? JSON.parse(raw) : null
    const keys = Array.isArray(parsed) ? Object.freeze(normalizeKeyList(parsed)) : EMPTY_PINNED_KEYS
    pinnedSnapshotCache.set(scopeKey, { raw, keys })
    return keys
  } catch {
    return EMPTY_PINNED_KEYS
  }
}

export function getEmptyPinnedSessionKeysSnapshot(): readonly string[] {
  return EMPTY_PINNED_KEYS
}

export function writePinnedSessionKeys(scopeKey: string, keys: readonly string[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  const normalized = normalizeKeyList(keys)
  const storageKey = pinnedStorageKey(scopeKey)
  try {
    if (normalized.length === 0) {
      window.localStorage.removeItem(storageKey)
    } else {
      window.localStorage.setItem(storageKey, JSON.stringify(normalized))
    }
  } catch {
    return
  }
  notifyPinnedListeners(scopeKey)
}

export function subscribePinnedSessionKeys(scopeKey: string, listener: () => void): () => void {
  let listeners = pinnedListenersByScope.get(scopeKey)
  if (!listeners) {
    listeners = new Set()
    pinnedListenersByScope.set(scopeKey, listeners)
  }
  listeners.add(listener)

  const storageKey = pinnedStorageKey(scopeKey)
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key === storageKey) {
      listener()
    }
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage)
  }

  return () => {
    listeners?.delete(listener)
    if (listeners && listeners.size === 0) {
      pinnedListenersByScope.delete(scopeKey)
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorage)
    }
  }
}

export function togglePinnedSessionKey(pinnedKeys: readonly string[], key: string): string[] {
  const normalized = normalizeKeyList(pinnedKeys)
  if (!key) return normalized
  if (normalized.includes(key)) {
    return normalized.filter((item) => item !== key)
  }
  return [key, ...normalized]
}

export function reorderPinnedSessionKeys(
  pinnedKeys: readonly string[],
  activeKey: string,
  overKey: string
): string[] {
  const normalized = normalizeKeyList(pinnedKeys)
  if (activeKey === overKey) return normalized
  const fromIndex = normalized.indexOf(activeKey)
  const toIndex = normalized.indexOf(overKey)
  if (fromIndex < 0 || toIndex < 0) return normalized
  const next = [...normalized]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved)
  return next
}

export function prunePinnedSessionKeys(
  pinnedKeys: readonly string[],
  sessions: readonly Pick<SessionSummary, 'phiSessionId' | 'path'>[]
): string[] {
  const canonicalByAlias = new Map<string, string>()
  for (const session of sessions) {
    const canonical = sessionPinKey(session)
    canonicalByAlias.set(canonical, canonical)
    canonicalByAlias.set(session.path, canonical)
  }

  const pruned: string[] = []
  const seen = new Set<string>()
  for (const key of pinnedKeys) {
    const canonical = canonicalByAlias.get(key)
    if (!canonical || seen.has(canonical)) continue
    seen.add(canonical)
    pruned.push(canonical)
  }
  return pruned
}

export function partitionSessionsByPinned<T extends SessionSummary>(
  sessions: readonly T[],
  pinnedKeys: readonly string[]
): { pinned: T[]; unpinned: T[] } {
  if (pinnedKeys.length === 0) {
    return { pinned: [], unpinned: orderSessionsForDisplay(sessions) }
  }

  const rankByKey = new Map<string, number>()
  pinnedKeys.forEach((key, index) => {
    if (!rankByKey.has(key)) rankByKey.set(key, index)
  })

  const pinnedEntries: Array<{ rank: number; session: T }> = []
  const unpinned: T[] = []

  for (const session of sessions) {
    const primaryRank = rankByKey.get(sessionPinKey(session))
    const fallbackRank = primaryRank === undefined ? rankByKey.get(session.path) : undefined
    const rank = primaryRank ?? fallbackRank
    if (rank !== undefined) {
      pinnedEntries.push({ rank, session })
    } else {
      unpinned.push(session)
    }
  }

  pinnedEntries.sort((left, right) => {
    if (left.rank !== right.rank) return left.rank - right.rank
    return left.session.path.localeCompare(right.session.path)
  })

  return {
    pinned: pinnedEntries.map((entry) => entry.session),
    unpinned: orderSessionsForDisplay(unpinned)
  }
}
