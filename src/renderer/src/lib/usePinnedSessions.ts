import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import type { SessionSummary } from '../types'
import {
  getEmptyPinnedSessionKeysSnapshot,
  getPinnedSessionKeysSnapshot,
  partitionSessionsByPinned,
  prunePinnedSessionKeys,
  readPinnedSessionKeys,
  reorderPinnedSessionKeys,
  sessionPinKey,
  subscribePinnedSessionKeys,
  togglePinnedSessionKey,
  writePinnedSessionKeys
} from './sessionOrder'

function keyListsEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

export function usePinnedSessions<T extends SessionSummary>(
  scopeKey: string,
  sessions: readonly T[],
  options: { allowPrune?: boolean } = {}
): {
  pinnedSessions: T[]
  unpinnedSessions: T[]
  togglePinSession: (session: Pick<SessionSummary, 'phiSessionId' | 'path'>) => void
  reorderPinnedSessions: (activeKey: string, overKey: string) => void
} {
  const { allowPrune = false } = options
  const subscribe = useCallback(
    (listener: () => void) => subscribePinnedSessionKeys(scopeKey, listener),
    [scopeKey]
  )
  const getSnapshot = useCallback(() => getPinnedSessionKeysSnapshot(scopeKey), [scopeKey])
  const pinnedKeys = useSyncExternalStore(subscribe, getSnapshot, getEmptyPinnedSessionKeysSnapshot)

  useEffect(() => {
    if (!allowPrune || pinnedKeys.length === 0) return
    const pruned = prunePinnedSessionKeys(pinnedKeys, sessions)
    if (!keyListsEqual(pinnedKeys, pruned)) {
      writePinnedSessionKeys(scopeKey, pruned)
    }
  }, [allowPrune, pinnedKeys, scopeKey, sessions])

  const { pinned: pinnedSessions, unpinned: unpinnedSessions } = useMemo(
    () => partitionSessionsByPinned(sessions, pinnedKeys),
    [pinnedKeys, sessions]
  )

  const togglePinSession = useCallback(
    (session: Pick<SessionSummary, 'phiSessionId' | 'path'>): void => {
      const current = readPinnedSessionKeys(scopeKey)
      const canonicalKey = sessionPinKey(session)
      const isPinnedByPath =
        canonicalKey !== session.path &&
        current.includes(session.path) &&
        !current.includes(canonicalKey)
      const next = isPinnedByPath
        ? current.filter((key) => key !== session.path)
        : togglePinnedSessionKey(current, canonicalKey)
      writePinnedSessionKeys(scopeKey, next)
    },
    [scopeKey]
  )

  const reorderPinnedSessions = useCallback(
    (activeKey: string, overKey: string): void => {
      const current = readPinnedSessionKeys(scopeKey)
      const presentPinnedKeys = pinnedSessions.map((session) => sessionPinKey(session))
      const baseKeys = presentPinnedKeys.every((key) => current.includes(key))
        ? current
        : presentPinnedKeys
      const next = reorderPinnedSessionKeys(baseKeys, activeKey, overKey)
      if (!keyListsEqual(current, next)) {
        writePinnedSessionKeys(scopeKey, next)
      }
    },
    [pinnedSessions, scopeKey]
  )

  return {
    pinnedSessions,
    unpinnedSessions,
    togglePinSession,
    reorderPinnedSessions
  }
}
