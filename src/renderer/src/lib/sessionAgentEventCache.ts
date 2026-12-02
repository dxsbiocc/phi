import type { AgentEventReducerState } from './agentEventReducer'

/** Maximum idle sessions retained in the in-memory timeline cache. Active, busy, and subscribed sessions are never evicted. */
export const MAX_CACHED_SESSION_AGENT_STATES = 24

/**
 * Inserts or refreshes `key` as most-recently-used in `cache` and evicts the
 * oldest unprotected entries whenever the cache exceeds `maxEntries`.
 */
export function setCachedSessionAgentEventState(
  cache: Map<string, AgentEventReducerState>,
  key: string,
  state: AgentEventReducerState,
  isProtected: (candidateKey: string) => boolean,
  maxEntries = MAX_CACHED_SESSION_AGENT_STATES
): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, state)
  if (cache.size <= maxEntries) return
  for (const candidate of cache.keys()) {
    if (cache.size <= maxEntries) break
    if (candidate === key || isProtected(candidate)) continue
    cache.delete(candidate)
  }
}
