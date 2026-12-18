import { agentEventTranscript, type AgentEventReducerState } from './agentEventReducer'
import type { ChatItem } from '../types'

/** Total entry target; active, busy, observed and other live sessions may exceed it. */
export const MAX_CACHED_SESSION_AGENT_STATES = 24
/** Budget for estimated idle timeline bytes only, not for active/live working sets. */
export const MAX_IDLE_CACHED_SESSION_AGENT_BYTES = 32 * 1024 * 1024

/**
 * The reducer snapshot is authoritative only after loading stored history or creating
 * a known-empty transcript. An idle eviction followed by a background event can
 * create a partial timeline; a non-empty cache is not evidence of completeness.
 */
export class SessionAgentEventCache extends Map<string, AgentEventReducerState> {
  private readonly completeHistoryKeys = new Set<string>()

  constructor() {
    super()
  }

  hasCompleteHistory(key: string): boolean {
    return this.completeHistoryKeys.has(key)
  }

  markHistoryComplete(key: string): void {
    if (this.has(key)) this.completeHistoryKeys.add(key)
  }

  override set(key: string, state: AgentEventReducerState): this {
    this.completeHistoryKeys.delete(key)
    return super.set(key, state)
  }

  override delete(key: string): boolean {
    this.completeHistoryKeys.delete(key)
    return super.delete(key)
  }

  override clear(): void {
    this.completeHistoryKeys.clear()
    super.clear()
  }
}

const backgroundWorkByState = new WeakMap<AgentEventReducerState, boolean>()
const foregroundWorkByState = new WeakMap<AgentEventReducerState, boolean>()
const estimatedBytesByState = new WeakMap<AgentEventReducerState, number>()
// Content-only updates share an immutable prefix. Cache its independent facts,
// not the derived full compatibility array from any one tail snapshot.
const backgroundWorkByHistory = new WeakMap<readonly ChatItem[], boolean>()
const foregroundWorkByHistory = new WeakMap<readonly ChatItem[], boolean>()
const estimatedBytesByHistory = new WeakMap<readonly ChatItem[], number>()

function hasPendingBackgroundRows(items: readonly ChatItem[]): boolean {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (
      (item.role === 'agent_execution' && item.status === 'running') ||
      (item.role === 'warning' &&
        (item.shellJob?.state === 'queued' || item.shellJob?.state === 'running'))
    ) {
      return true
    }
  }
  return false
}

function historyHasPendingBackgroundRows(history: readonly ChatItem[]): boolean {
  const cached = backgroundWorkByHistory.get(history)
  if (cached !== undefined) return cached
  const live = hasPendingBackgroundRows(history)
  backgroundWorkByHistory.set(history, live)
  return live
}

function hasRunningForegroundRows(items: readonly ChatItem[]): boolean {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (
      (item.role === 'tool' && item.status === 'running') ||
      (item.role === 'wrapper_plan' && item.status === 'running')
    ) {
      return true
    }
  }
  return false
}

function historyHasRunningForegroundRows(history: readonly ChatItem[]): boolean {
  const cached = foregroundWorkByHistory.get(history)
  if (cached !== undefined) return cached
  const running = hasRunningForegroundRows(history)
  foregroundWorkByHistory.set(history, running)
  return running
}

/** A child agent or shell job can outlive its parent chat's foreground run. */
export function sessionAgentEventStateHasLiveWork(
  state: AgentEventReducerState,
  includeStreamingBlocks = true
): boolean {
  if (includeStreamingBlocks && (state.textBlockIds.size > 0 || state.thinkingBlockIds.size > 0)) {
    return true
  }
  const cached = backgroundWorkByState.get(state)
  if (cached !== undefined) return cached
  const source = agentEventTranscript(state)
  const live = Array.isArray(source)
    ? hasPendingBackgroundRows(source)
    : hasPendingBackgroundRows(source.tail) || historyHasPendingBackgroundRows(source.history)
  backgroundWorkByState.set(state, live)
  return live
}

/** Ordinary tool calls, wrapper plans, and streaming blocks belong to the foreground run. */
export function sessionAgentEventStateHasForegroundWork(
  state: AgentEventReducerState,
  includeStreamingBlocks = true
): boolean {
  if (includeStreamingBlocks && (state.textBlockIds.size > 0 || state.thinkingBlockIds.size > 0)) {
    return true
  }
  const cached = foregroundWorkByState.get(state)
  if (cached !== undefined) return cached
  const source = agentEventTranscript(state)
  const running = Array.isArray(source)
    ? hasRunningForegroundRows(source)
    : hasRunningForegroundRows(source.tail) || historyHasRunningForegroundRows(source.history)
  foregroundWorkByState.set(state, running)
  return running
}

/**
 * A bounded approximation, not a measurement of the JS heap: assume UTF-16
 * strings, 8-byte slots, and conservative collection/object overheads. Count
 * nested image data, tool metadata and agent steps, including shared objects only
 * once within a snapshot. No JSON serialization or large temporary strings.
 *
 * Only unprotected snapshots are weighed, once per immutable reducer state. The
 * traversal stops when the budget is exceeded, even for oversized histories.
 */
function estimateGraphBytes(root: unknown, messagesOverride?: readonly ChatItem[]): number {
  const limit = MAX_IDLE_CACHED_SESSION_AGENT_BYTES
  const seen = new WeakSet<object>()
  let bytes = 0
  function visitValues(values: Iterable<unknown>, depth: number): void {
    for (const value of values) {
      if (bytes > limit) break
      visit(value, depth + 1)
    }
  }
  function visitObject(value: Record<string, unknown>, depth: number): void {
    bytes += 64
    for (const key in value) {
      if (bytes > limit) break
      if (!Object.hasOwn(value, key)) continue
      bytes += 32 + key.length * 2
      // Reading the compatibility getter would allocate the whole segmented
      // history, even when that snapshot is about to be evicted.
      visit(
        value === root && key === 'messages' && messagesOverride !== undefined
          ? messagesOverride
          : value[key],
        depth + 1
      )
    }
  }
  function visit(value: unknown, depth: number): void {
    if (bytes > limit) return
    if (typeof value === 'string') {
      bytes += 24 + value.length * 2
      return
    }
    if (!value || typeof value !== 'object' || seen.has(value)) return
    if (depth > 64) {
      // Unknown/deep graphs are not admitted to the idle cache.
      bytes = limit + 1
      return
    }
    seen.add(value)
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      bytes += 64 + value.byteLength
    } else if (Array.isArray(value)) {
      bytes += 32 + value.length * 8
      visitValues(value, depth)
    } else if (value instanceof Map || value instanceof Set) {
      bytes += 64 + value.size * 48
      visitValues(value, depth)
    } else {
      visitObject(value as Record<string, unknown>, depth)
    }
  }
  visit(root, 0)
  return Math.min(bytes, limit + 1)
}

export function estimateSessionAgentEventStateBytes(state: AgentEventReducerState): number {
  const cached = estimatedBytesByState.get(state)
  if (cached !== undefined) return cached
  const source = agentEventTranscript(state)
  let result: number
  if (Array.isArray(source)) {
    result = estimateGraphBytes(state)
  } else {
    let history = estimatedBytesByHistory.get(source.history)
    if (history === undefined) {
      history = estimateGraphBytes(source.history)
      estimatedBytesByHistory.set(source.history, history)
    }
    const limit = MAX_IDLE_CACHED_SESSION_AGENT_BYTES
    // Reserve the optional materialized array's slots even before a consumer
    // requests it, so the cached estimate remains conservative afterwards.
    // Independently counting shared nested objects across prefix/tail is also
    // conservative; it cannot admit an obviously oversized idle snapshot.
    result = Math.min(limit + 1, history + 64 + 32 + source.length * 8)
    if (result <= limit)
      result = Math.min(limit + 1, result + estimateGraphBytes(state, source.tail))
  }
  estimatedBytesByState.set(state, result)
  return result
}

export function pruneCachedSessionAgentEventStates(
  cache: Map<string, AgentEventReducerState>,
  isProtected: (candidateKey: string) => boolean,
  maxEntries = MAX_CACHED_SESSION_AGENT_STATES
): void {
  let idleBytes = 0
  const idle: Array<{ key: string; bytes: number }> = []
  for (const [candidate, state] of cache) {
    if (isProtected(candidate)) continue
    const bytes = estimateSessionAgentEventStateBytes(state)
    // One oversized idle transcript should not evict every smaller transcript
    // before being evicted itself.
    if (bytes > MAX_IDLE_CACHED_SESSION_AGENT_BYTES) {
      cache.delete(candidate)
      continue
    }
    idle.push({ key: candidate, bytes })
    idleBytes += bytes
  }
  for (const { key, bytes } of idle) {
    if (cache.size <= maxEntries && idleBytes <= MAX_IDLE_CACHED_SESSION_AGENT_BYTES) break
    cache.delete(key)
    idleBytes -= bytes
  }
}

/** Refresh recency and keep the idle working set within its count and estimated-byte targets. */
export function setCachedSessionAgentEventState(
  cache: Map<string, AgentEventReducerState>,
  key: string,
  state: AgentEventReducerState,
  isProtected: (candidateKey: string) => boolean,
  maxEntries = MAX_CACHED_SESSION_AGENT_STATES
): void {
  const existed = cache.delete(key)
  cache.set(key, state)
  // Updating a protected transcript cannot grow the idle byte budget; avoid
  // measuring any timeline or walking the cache on the usual streaming path.
  if ((existed || cache.size <= maxEntries) && isProtected(key)) return
  pruneCachedSessionAgentEventStates(cache, isProtected, maxEntries)
}
