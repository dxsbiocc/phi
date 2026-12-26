import type { RenderGroup } from './chatRenderGroups'
import {
  createChatVirtualWindowIndex,
  type ChatVirtualItem,
  type ChatVirtualViewport,
  type ChatVirtualWindow
} from './chatVirtualization'
import { queryVirtualWindow, type VirtualWindowIndex } from './virtualWindow'
import type { ChatItem, ChatMessage } from '../types'

export const MAX_RETAINED_VIRTUAL_ROW_HEIGHTS = 2000
export const BOTTOM_STICKINESS_THRESHOLD_PX = 48
export const USER_RESIZE_AUTO_SCROLL_SUPPRESSION_MS = 700
export const EMPTY_ROW_HEIGHTS: Record<string, number> = {}
export const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

export function resolveChatVirtualWindow<T extends ChatVirtualItem>(
  items: T[],
  heights: Readonly<Record<string, number>>,
  viewport: ChatVirtualViewport,
  isStuckToBottom: boolean
): ChatVirtualWindow<T> {
  return resolveIndexedChatVirtualWindow(
    createChatVirtualWindowIndex(items, heights),
    viewport,
    isStuckToBottom
  )
}

export function resolveIndexedChatVirtualWindow<T extends ChatVirtualItem>(
  index: VirtualWindowIndex<T>,
  viewport: ChatVirtualViewport,
  isStuckToBottom: boolean
): ChatVirtualWindow<T> {
  const raw = queryVirtualWindow(index, viewport)
  if (!isStuckToBottom || raw.endIndex >= index.items.length) return raw
  return queryVirtualWindow(index, {
    scrollTop: raw.totalHeight,
    viewportHeight: viewport.viewportHeight
  })
}

export type ScrollContainerMetrics = {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
}

export function distanceFromMessagesBottom(element: ScrollContainerMetrics): number {
  return element.scrollHeight - element.scrollTop - element.clientHeight
}

export function isNearMessagesBottom(element: ScrollContainerMetrics): boolean {
  return distanceFromMessagesBottom(element) <= BOTTOM_STICKINESS_THRESHOLD_PX
}

export function messagesCanScroll(element: ScrollContainerMetrics): boolean {
  return element.scrollHeight - element.clientHeight > BOTTOM_STICKINESS_THRESHOLD_PX
}

export function scrollMessagesElementToBottom(
  element: HTMLDivElement,
  behavior: ScrollBehavior = 'auto'
): void {
  if (typeof element.scrollTo === 'function') {
    element.scrollTo({ top: element.scrollHeight, behavior })
    return
  }
  element.scrollTop = element.scrollHeight
}

export type UserTurnState = 'normal' | 'failed'

export type MessageScrollMarker = {
  firstId: string | null
  lastId: string | null
  lastRole: ChatItem['role'] | null
  length: number
}

export function reuseEqualMap<K, V>(previous: Map<K, V> | null, next: Map<K, V>): Map<K, V>
export function reuseEqualMap<K, V>(
  previous: ReadonlyMap<K, V> | null,
  next: ReadonlyMap<K, V>
): ReadonlyMap<K, V>
export function reuseEqualMap<K, V>(
  previous: ReadonlyMap<K, V> | null,
  next: ReadonlyMap<K, V>
): ReadonlyMap<K, V> {
  if (!previous) return next
  if (previous === next) return previous
  if (previous.size !== next.size) return next
  for (const [key, value] of next) {
    if (!previous.has(key) || !Object.is(previous.get(key), value)) {
      return next
    }
  }
  return previous
}

export function pruneVirtualRowHeights(
  heights: Record<string, number>,
  validKeys: Pick<ReadonlySet<string>, 'has'>,
  maxEntries = MAX_RETAINED_VIRTUAL_ROW_HEIGHTS
): Record<string, number> {
  const keys = Object.keys(heights)
  if (keys.length === 0) return heights
  const cap =
    Number.isFinite(maxEntries) && maxEntries >= 0
      ? Math.floor(maxEntries)
      : Number.POSITIVE_INFINITY
  const validExistingKeys: string[] = []
  let hasStaleKey = false
  for (const key of keys) {
    if (validKeys.has(key)) {
      validExistingKeys.push(key)
    } else {
      hasStaleKey = true
    }
  }
  if (!hasStaleKey && validExistingKeys.length <= cap) {
    return heights
  }
  const retainedKeys =
    validExistingKeys.length > cap
      ? validExistingKeys.slice(validExistingKeys.length - cap)
      : validExistingKeys
  const pruned: Record<string, number> = {}
  for (const key of retainedKeys) {
    pruned[key] = heights[key]
  }
  return pruned
}

export function mergeVirtualRowHeights(
  base: Record<string, number>,
  pending: Readonly<Record<string, number>>,
  validKeys: Pick<ReadonlySet<string>, 'has'>,
  maxEntries = MAX_RETAINED_VIRTUAL_ROW_HEIGHTS
): Record<string, number> {
  const prunedBase = pruneVirtualRowHeights(base, validKeys, maxEntries)
  const pendingKeys = Object.keys(pending)
  let changed = prunedBase !== base
  for (const key of pendingKeys) {
    if (!validKeys.has(key)) continue
    if (prunedBase[key] !== pending[key]) {
      changed = true
      break
    }
  }
  if (!changed) return base
  const merged: Record<string, number> = { ...prunedBase }
  for (const key of pendingKeys) {
    if (validKeys.has(key)) {
      merged[key] = pending[key]
    }
  }
  // `prunedBase` already excluded stale keys and `pending` only added valid keys,
  // so a second full prune pass is only needed when the total key count exceeds `cap`.
  const cap =
    Number.isFinite(maxEntries) && maxEntries >= 0
      ? Math.floor(maxEntries)
      : Number.POSITIVE_INFINITY
  const mergedKeys = Object.keys(merged)
  if (mergedKeys.length <= cap) return merged
  const capped: Record<string, number> = {}
  for (let i = mergedKeys.length - cap; i < mergedKeys.length; i += 1) {
    const key = mergedKeys[i]
    capped[key] = merged[key]
  }
  return capped
}

export function shallowEqualStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false
  }
  return true
}

export function sameReferenceItems<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false
  }
  return true
}

function sameProcessingGroup(
  a: Extract<RenderGroup, { kind: 'processing-group' }>,
  b: Extract<RenderGroup, { kind: 'processing-group' }>
): boolean {
  return (
    a.failed === b.failed &&
    a.settled === b.settled &&
    a.startedAtMs === b.startedAtMs &&
    a.completedAtMs === b.completedAtMs &&
    a.durationMs === b.durationMs &&
    sameReferenceItems(a.items, b.items)
  )
}

export function sameRenderGroup(a: RenderGroup, b: RenderGroup): boolean {
  if (a === b) return true
  if (a.kind !== b.kind || a.key !== b.key) return false
  if (a.kind === 'single') return a.item === (b as typeof a).item
  if (a.kind === 'tool-group') return sameReferenceItems(a.items, (b as typeof a).items)
  return sameProcessingGroup(a, b as typeof a)
}

function reuseEqualSet(
  previous: ReadonlySet<string>,
  next: ReadonlySet<string>
): ReadonlySet<string> {
  if (previous === next) return previous
  if (previous.size !== next.size) return next
  for (const key of next) {
    if (!previous.has(key)) return next
  }
  return previous
}

export function reuseEqualIdSet(
  previous: ReadonlySet<string>,
  items: readonly { id: string }[]
): ReadonlySet<string> {
  if (previous.size === items.length) {
    let index = 0
    let matchesInOrder = true
    for (const existingId of previous) {
      if (items[index]?.id !== existingId) {
        matchesInOrder = false
        break
      }
      index += 1
    }
    if (matchesInOrder) return previous
  }
  const next = new Set<string>()
  for (const item of items) next.add(item.id)
  return reuseEqualSet(previous, next)
}

export function reuseEqualVisibleIdSet(
  previous: ReadonlySet<string>,
  entries: readonly { item: { id: string } }[]
): ReadonlySet<string> {
  if (previous.size === entries.length) {
    let index = 0
    let matchesInOrder = true
    for (const existingId of previous) {
      if (entries[index]?.item.id !== existingId) {
        matchesInOrder = false
        break
      }
      index += 1
    }
    if (matchesInOrder) return previous
  }
  const next = new Set<string>()
  for (const entry of entries) next.add(entry.item.id)
  return reuseEqualSet(previous, next)
}

export function filterTranscriptMessages(
  messages: ChatItem[],
  isPlanReviewVisible: (item: Extract<ChatItem, { role: 'plan_review' }>) => boolean
): ChatItem[] {
  let visible: ChatItem[] | undefined
  for (let index = 0; index < messages.length; index += 1) {
    const item = messages[index]
    if (
      (item.role === 'agent_execution' && item.hiddenFromTranscript) ||
      (item.role === 'plan_review' && !isPlanReviewVisible(item))
    ) {
      visible ??= messages.slice(0, index)
    } else if (visible) {
      visible.push(item)
    }
  }
  return visible ?? messages
}

export function messageScrollMarker(messages: readonly ChatItem[]): MessageScrollMarker {
  const first = messages[0] ?? null
  const last = messages[messages.length - 1] ?? null
  return {
    firstId: first?.id ?? null,
    lastId: last?.id ?? null,
    lastRole: last?.role ?? null,
    length: messages.length
  }
}

export function reuseEqualScrollMarker(
  previous: MessageScrollMarker,
  next: MessageScrollMarker
): MessageScrollMarker {
  if (
    previous === next ||
    (previous.firstId === next.firstId &&
      previous.lastId === next.lastId &&
      previous.lastRole === next.lastRole &&
      previous.length === next.length)
  ) {
    return previous
  }
  return next
}

export function messageMarkerFollowInput(
  previousMarker: MessageScrollMarker | null,
  currentMarker: MessageScrollMarker,
  stuckToBottom: boolean
): {
  stuckToBottom: boolean
  replacedMessages: boolean
  userSubmittedMessage: boolean
} {
  return {
    stuckToBottom,
    replacedMessages:
      !previousMarker ||
      (previousMarker.length > 0 && previousMarker.firstId !== currentMarker.firstId),
    userSubmittedMessage:
      currentMarker.lastRole === 'user' && currentMarker.lastId !== previousMarker?.lastId
  }
}

export function failedUserMessageStates(messages: readonly ChatItem[]): Map<string, UserTurnState> {
  const states = new Map<string, UserTurnState>()
  let currentUser: (ChatMessage & { role: 'user' }) | null = null
  let currentFailed = false

  const flushCurrentUser = (): void => {
    if (!currentUser) return
    states.set(currentUser.id, currentFailed ? 'failed' : 'normal')
  }

  for (const message of messages) {
    if (message.role === 'user') {
      flushCurrentUser()
      currentUser = message as ChatMessage & { role: 'user' }
      currentFailed = false
      continue
    }

    if (!currentUser) continue
    if (
      (message.role === 'run' && message.event === 'failed') ||
      (message.role === 'error' && message.runId)
    ) {
      currentFailed = true
    }
  }

  flushCurrentUser()
  return states
}
