import type { ChatItem } from '../../../types'
import {
  recordTranscriptMaterialization,
  transcriptStructureKey
} from './agentEventContentRevision'

/** An immutable transcript with a shared historical prefix and a separately
 * published active turn. Legacy consumers can request a real array; doing so
 * materializes it once, and never affects another snapshot's tail.
 */
export class SegmentedChatTranscript {
  private materialized: ChatItem[] | undefined

  constructor(
    readonly history: readonly ChatItem[],
    readonly tail: readonly ChatItem[]
  ) {}

  get length(): number {
    return this.history.length + this.tail.length
  }

  materialize(): ChatItem[] {
    if (!this.materialized) {
      this.materialized = [...this.history, ...this.tail]
      recordTranscriptMaterialization(this, this.materialized)
    }
    return this.materialized
  }
}

export type ChatTranscriptSource = ChatItem[] | SegmentedChatTranscript

export function materializeChatTranscript(source: ChatTranscriptSource): ChatItem[] {
  return Array.isArray(source) ? source : source.materialize()
}

const firstIndicesByStructure = new WeakMap<object, Map<string, number>>()
const firstIndicesByPrefix = new WeakMap<readonly ChatItem[], Map<string, number>>()
const MAX_CACHED_TOOL_OUTPUT_INDICES = 64

function rememberFirstIndex(cache: Map<string, number>, id: string, index: number): void {
  if (cache.size >= MAX_CACHED_TOOL_OUTPUT_INDICES && !cache.has(id)) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  cache.set(id, index)
}

function firstIndexInPrefix(history: readonly ChatItem[], id: string): number {
  let cache = firstIndicesByPrefix.get(history)
  if (!cache) {
    cache = new Map()
    firstIndicesByPrefix.set(history, cache)
  }
  const known = cache.get(id)
  if (known !== undefined) return known
  const index = history.findIndex((item) => item.id === id)
  rememberFirstIndex(cache, id, index)
  return index
}

/** A new exact prefix slice can inherit the already answered first-match facts
 * of its flat source. A match beyond its boundary proves absence in the prefix. */
export function carryFirstToolPrefixFacts(source: ChatItem[], history: readonly ChatItem[]): void {
  const known = firstIndicesByStructure.get(transcriptStructureKey(source))
  if (!known) return
  firstIndicesByPrefix.set(
    history,
    new Map([...known].map(([id, index]) => [id, index < history.length ? index : -1]))
  )
}

/** The original tool reducer selects the first matching id (not the last).
 * Resolve that exact same lookup once per immutable structure family, even if
 * ids repeat across turns. An unknown new id may scan the prefix once, just as
 * the existing reducer did on every update. Structural mutations get a new
 * family; bounded per-family facts retain no transcript arrays or objects. */
export function firstToolOutputIndex(source: ChatTranscriptSource, id: string): number {
  const structure = transcriptStructureKey(source)
  let cached = firstIndicesByStructure.get(structure)
  if (!cached) {
    cached = new Map()
    firstIndicesByStructure.set(structure, cached)
  }
  const known = cached.get(id)
  if (known !== undefined) return known
  const first = (items: readonly ChatItem[]): number => items.findIndex((item) => item.id === id)
  let index = Array.isArray(source) ? first(source) : firstIndexInPrefix(source.history, id)
  if (index < 0 && !Array.isArray(source)) {
    const tailIndex = first(source.tail)
    if (tailIndex >= 0) index = source.history.length + tailIndex
  }
  rememberFirstIndex(cached, id, index)
  return index
}

/** Match the immutable source first, then any rows appended by earlier events
 * in this private batch. The caller rejects historical point edits. */
export function firstToolIndexInBatch(
  source: ChatTranscriptSource,
  tailStart: number,
  tail: readonly ChatItem[],
  id: string
): number {
  const original = firstToolOutputIndex(source, id)
  if (original >= 0) return original
  for (let index = source.length - tailStart; index < tail.length; index++) {
    if (tail[index].id === id) return tailStart + index
  }
  return -1
}

/** A content-only projection has already certified this tail's unchanged prefix. */
export function chatTranscriptFrom(source: ChatTranscriptSource, start: number): ChatItem[] {
  return !Array.isArray(source) && start >= source.history.length
    ? source.tail.slice(start - source.history.length)
    : materializeChatTranscript(source).slice(start)
}

export function* chatTranscriptItems(source: ChatTranscriptSource): IterableIterator<ChatItem> {
  if (Array.isArray(source)) {
    yield* source
  } else {
    yield* source.history
    yield* source.tail
  }
}

function* reverseItems(items: readonly ChatItem[]): IterableIterator<ChatItem> {
  for (let index = items.length - 1; index >= 0; index -= 1) yield items[index]
}

export function* reverseChatTranscriptItems(
  source: ChatTranscriptSource
): IterableIterator<ChatItem> {
  if (Array.isArray(source)) {
    yield* reverseItems(source)
  } else {
    yield* reverseItems(source.tail)
    yield* reverseItems(source.history)
  }
}
