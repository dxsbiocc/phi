import type { ChatItem } from '../types'

/**
 * Shared immutable field & block-ID helpers across live streaming reducers,
 * message reconciliation, error projection, and persisted timeline restoration.
 */
export function createdAtField(createdAt?: string): { createdAt: string } | Record<string, never> {
  return typeof createdAt === 'string' ? { createdAt } : {}
}

export function completedAtField(
  completedAt?: string
): { completedAt: string } | Record<string, never> {
  return typeof completedAt === 'string' ? { completedAt } : {}
}

export function runIdField(runId?: unknown): { runId: string } | Record<string, never> {
  return typeof runId === 'string' && runId ? { runId } : {}
}

export function durationBetweenIso(startedAt?: string, completedAt?: string): number | undefined {
  if (!startedAt || !completedAt) return undefined
  const start = Date.parse(startedAt)
  const end = Date.parse(completedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined
  return Math.max(0, end - start)
}

export function createBlockId(prefix: string, contentIndex: number, nextId: number): string {
  return `${prefix}-${nextId}-${contentIndex}`
}

export function findMessageIndexReverse(messages: readonly ChatItem[], id: string): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].id === id) return i
  }
  return -1
}

interface FirstIndexCacheEntry {
  readonly byId: Map<string, number>
  indexedLength: number
}

const firstMessageIndexCache = new WeakMap<readonly ChatItem[], FirstIndexCacheEntry>()

/**
 * O(1) amortized strict first-match lookup by ChatItem.id.
 * Preserves Array.prototype.findIndex semantics when duplicate IDs exist in history,
 * while incrementally indexing any appended tail items on the same array reference.
 */
export function findMessageIndexFirst(messages: readonly ChatItem[], id: string): number {
  let entry = firstMessageIndexCache.get(messages)
  if (!entry || entry.indexedLength > messages.length) {
    entry = { byId: new Map(), indexedLength: 0 }
    firstMessageIndexCache.set(messages, entry)
  }
  const { byId } = entry
  if (entry.indexedLength < messages.length) {
    for (let i = entry.indexedLength; i < messages.length; i += 1) {
      const itemId = messages[i].id
      if (!byId.has(itemId)) byId.set(itemId, i)
    }
    entry.indexedLength = messages.length
  }
  const cached = byId.get(id)
  if (cached !== undefined && cached < messages.length && messages[cached].id === id) {
    return cached
  }
  // Fallback if an earlier slot's id was mutated in place
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i].id === id) return i
  }
  return -1
}
