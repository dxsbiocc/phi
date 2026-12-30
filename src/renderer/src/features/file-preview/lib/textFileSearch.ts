export type TextFileMatch = { from: number; to: number }
export const TEXT_SEARCH_MATCH_LIMIT = 10_000

const REGEXP_SPECIAL_CHARS_RE = /[.*+?^${}()|[\]\\]/g

const BLOCK_INDEX_MIN_TEXT_LENGTH = 32_768
const BLOCK_SIZE = 4096
const MAX_INDEXED_NEEDLE_PREFIX = 64
const BLOCK_OVERLAP = MAX_INDEXED_NEEDLE_PREFIX - 1
const ASCII_CHAR_COUNT = 128
const ASCII_BIGRAM_COUNT = ASCII_CHAR_COUNT * ASCII_CHAR_COUNT
const EMPTY_BLOCKS = new Int32Array(0)

export function escapeLiteralSearchQuery(query: string): string {
  return query.replace(REGEXP_SPECIAL_CHARS_RE, '\\$&')
}

export function createLiteralSearchRegExp(query: string, caseSensitive = false): RegExp {
  return new RegExp(escapeLiteralSearchQuery(query), caseSensitive ? 'gu' : 'giu')
}

function isAsciiText(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) return false
  }
  return true
}

function isWellFormedUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return false
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

interface FoldSafetyFlags {
  /**
   * True when `text.toLowerCase()` preserves 1-to-1 UTF-16 code-unit length
   * (no `U+0130` `İ`) and contains no character whose `RegExp(..., 'giu')`
   * Simple Case Folding maps to ASCII while `.toLowerCase()` does not (`U+017F` `ſ`).
   */
  readonly asciiQuerySafe: boolean
  /**
   * True when `value` is well-formed UTF-16 and every code point's `.toLowerCase()`
   * equivalence class matches `RegExp(..., 'giu')` Simple Case Folding 1-to-1.
   */
  readonly unicodeQuerySafe: boolean
}

const ASCII_SAFE_ALL_FLAGS: FoldSafetyFlags = { asciiQuerySafe: true, unicodeQuerySafe: true }
const UNSAFE_ALL_FLAGS: FoldSafetyFlags = { asciiQuerySafe: false, unicodeQuerySafe: false }

function isCrossBucketBmpCode(code: number): boolean {
  if (code === 0x00b5 || code === 0x0131 || code === 0x2126) return true
  if (code >= 0x0345 && code <= 0x052f) return true
  if (code >= 0x1c80 && code <= 0x1c8f) return true
  return (code >= 0x1e60 && code <= 0x1e9f) || (code >= 0x1f00 && code <= 0x1fff)
}

function analyzeFoldSafety(value: string): FoldSafetyFlags {
  let unicodeQuerySafe = true

  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x7f) continue
    if (code === 0x0130 || code === 0x017f) return UNSAFE_ALL_FLAGS
    if (!unicodeQuerySafe) continue

    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff || code === 0xd837) {
        unicodeQuerySafe = false
      } else {
        i += 1
      }
    } else if ((code >= 0xdc00 && code <= 0xdfff) || isCrossBucketBmpCode(code)) {
      unicodeQuerySafe = false
    }
  }

  return unicodeQuerySafe ? ASCII_SAFE_ALL_FLAGS : { asciiQuerySafe: true, unicodeQuerySafe: false }
}

interface BlockBigramIndex {
  readonly blockCount: number
  readonly asciiCharBlocks: ReadonlyArray<Int32Array | undefined>
  readonly unicodeCharBlocks: ReadonlyMap<number, Int32Array>
  readonly asciiBigramBlocks: ReadonlyArray<Int32Array | undefined>
  readonly unicodeBigramBlocks: ReadonlyMap<number, Int32Array>
}

function pushIndexedBucket(
  buckets: Array<number[] | undefined>,
  lastSeen: Int32Array,
  key: number,
  block: number
): void {
  if (lastSeen[key] === block) return
  lastSeen[key] = block
  const existing = buckets[key]
  if (existing) existing.push(block)
  else buckets[key] = [block]
}

function pushMapBucket(buckets: Map<number, number[]>, key: number, block: number): void {
  const existing = buckets.get(key)
  if (!existing) buckets.set(key, [block])
  else if (existing[existing.length - 1] !== block) existing.push(block)
}

function freezeArrayBuckets(
  buckets: ReadonlyArray<number[] | undefined>,
  size: number
): Array<Int32Array | undefined> {
  const out = new Array<Int32Array | undefined>(size)
  for (let i = 0; i < size; i += 1) {
    const list = buckets[i]
    if (list) out[i] = Int32Array.from(list)
  }
  return out
}

function freezeMapBuckets(buckets: ReadonlyMap<number, number[]>): Map<number, Int32Array> {
  const out = new Map<number, Int32Array>()
  for (const [k, list] of buckets) out.set(k, Int32Array.from(list))
  return out
}

function buildBlockBigramIndex(lowerText: string): BlockBigramIndex {
  const len = lowerText.length
  const blockCount = Math.ceil(len / BLOCK_SIZE)

  const asciiCharBuckets = new Array<number[] | undefined>(ASCII_CHAR_COUNT)
  const lastAsciiChar = new Int32Array(ASCII_CHAR_COUNT).fill(-1)
  const unicodeCharBuckets = new Map<number, number[]>()

  const asciiBigramBuckets = new Array<number[] | undefined>(ASCII_BIGRAM_COUNT)
  const lastAsciiBigram = new Int32Array(ASCII_BIGRAM_COUNT).fill(-1)
  const unicodeBigramBuckets = new Map<number, number[]>()

  const addChar = (code: number, b: number): void => {
    if (code < ASCII_CHAR_COUNT) pushIndexedBucket(asciiCharBuckets, lastAsciiChar, code, b)
    else pushMapBucket(unicodeCharBuckets, code, b)
  }

  for (let b = 0; b < blockCount; b += 1) {
    const start = b * BLOCK_SIZE
    const end = Math.min(len, start + BLOCK_SIZE + BLOCK_OVERLAP)
    let prev = lowerText.charCodeAt(start)
    addChar(prev, b)

    for (let i = start + 1; i < end; i += 1) {
      const code = lowerText.charCodeAt(i)
      addChar(code, b)
      if (prev < ASCII_CHAR_COUNT && code < ASCII_CHAR_COUNT) {
        pushIndexedBucket(asciiBigramBuckets, lastAsciiBigram, (prev << 7) | code, b)
      } else {
        pushMapBucket(unicodeBigramBuckets, (prev & 0xffff) * 65536 + (code & 0xffff), b)
      }
      prev = code
    }
  }

  return {
    blockCount,
    asciiCharBlocks: freezeArrayBuckets(asciiCharBuckets, ASCII_CHAR_COUNT),
    unicodeCharBlocks: freezeMapBuckets(unicodeCharBuckets),
    asciiBigramBlocks: freezeArrayBuckets(asciiBigramBuckets, ASCII_BIGRAM_COUNT),
    unicodeBigramBlocks: freezeMapBuckets(unicodeBigramBuckets)
  }
}

function intersectBlockPostings(first: Int32Array, second: Int32Array): Int32Array {
  const maxOut = Math.min(first.length, second.length)
  const buf = new Int32Array(maxOut)
  let out = 0
  let i = 0
  let j = 0
  while (i < first.length && j < second.length) {
    const a = first[i]!
    const b = second[j]!
    if (a === b) {
      buf[out] = a
      out += 1
      i += 1
      j += 1
    } else if (a < b) {
      i += 1
    } else {
      j += 1
    }
  }
  return out === 0 ? EMPTY_BLOCKS : out === maxOut ? buf : buf.subarray(0, out)
}

function lookupCharPosting(index: BlockBigramIndex, ch: number): Int32Array {
  return (
    (ch < ASCII_CHAR_COUNT ? index.asciiCharBlocks[ch] : index.unicodeCharBlocks.get(ch)) ??
    EMPTY_BLOCKS
  )
}

function lookupBigramPosting(
  index: BlockBigramIndex,
  prev: number,
  code: number
): Int32Array | undefined {
  if (prev < ASCII_CHAR_COUNT && code < ASCII_CHAR_COUNT) {
    return index.asciiBigramBlocks[(prev << 7) | code]
  }
  return index.unicodeBigramBlocks.get((prev & 0xffff) * 65536 + (code & 0xffff))
}

function selectCandidateBlocks(index: BlockBigramIndex, lowerNeedle: string): Int32Array {
  const len = lowerNeedle.length
  if (len <= 1)
    return len === 0 ? EMPTY_BLOCKS : lookupCharPosting(index, lowerNeedle.charCodeAt(0))

  const prefixLen = Math.min(len, MAX_INDEXED_NEEDLE_PREFIX)
  let narrowest: Int32Array | null = null
  let narrowestKey = -1
  let secondNarrowest: Int32Array | null = null
  let prev = lowerNeedle.charCodeAt(0)

  for (let i = 1; i < prefixLen; i += 1) {
    const code = lowerNeedle.charCodeAt(i)
    const key = (prev & 0xffff) * 65536 + (code & 0xffff)
    const posting = lookupBigramPosting(index, prev, code)
    prev = code
    if (key === narrowestKey) continue
    if (!posting) return EMPTY_BLOCKS
    if (!narrowest || posting.length < narrowest.length) {
      secondNarrowest = narrowest
      narrowest = posting
      narrowestKey = key
      if (narrowest.length <= 1) return narrowest
    } else if (!secondNarrowest || posting.length < secondNarrowest.length) {
      secondNarrowest = posting
    }
  }

  if (!narrowest) return EMPTY_BLOCKS
  const shouldIntersect =
    narrowest.length > 4 && secondNarrowest !== null && secondNarrowest.length < index.blockCount
  return shouldIntersect ? intersectBlockPostings(narrowest, secondNarrowest!) : narrowest
}

type PreparedSearchText = {
  readonly source: string
  readonly foldSafety: FoldSafetyFlags
  lowerText: string | null
  queryCount: number
  blockIndex: BlockBigramIndex | null
}

const MAX_CACHEABLE_TEXT_LENGTH = 16_000_000
const MAX_PREPARED_TEXT_CACHE_ENTRIES = 4
const preparedTextCache: PreparedSearchText[] = []

function getPreparedSearchText(text: string): PreparedSearchText {
  for (let i = 0; i < preparedTextCache.length; i += 1) {
    const entry = preparedTextCache[i]!
    if (entry.source === text) {
      if (i > 0) {
        preparedTextCache.splice(i, 1)
        preparedTextCache.unshift(entry)
      }
      return entry
    }
  }
  const entry: PreparedSearchText = {
    source: text,
    foldSafety: analyzeFoldSafety(text),
    lowerText: null,
    queryCount: 0,
    blockIndex: null
  }
  if (text.length <= MAX_CACHEABLE_TEXT_LENGTH) {
    if (preparedTextCache.length >= MAX_PREPARED_TEXT_CACHE_ENTRIES) {
      preparedTextCache.pop()
    }
    preparedTextCache.unshift(entry)
  }
  return entry
}

function scanNonOverlappingSubstring(
  haystack: string,
  needle: string
): {
  matches: TextFileMatch[]
  limited: boolean
} {
  const matches: TextFileMatch[] = []
  const step = needle.length
  const maxStart = haystack.length - step
  let cursor = 0
  while (cursor <= maxStart) {
    const idx = haystack.indexOf(needle, cursor)
    if (idx === -1) break
    if (matches.length === TEXT_SEARCH_MATCH_LIMIT) {
      return { matches, limited: true }
    }
    matches.push({ from: idx, to: idx + step })
    cursor = idx + step
  }
  return { matches, limited: false }
}

function scanBlockIndexedSubstring(
  index: BlockBigramIndex,
  haystack: string,
  needle: string,
  lowerNeedle: string
): {
  matches: TextFileMatch[]
  limited: boolean
} {
  const candidateBlocks = selectCandidateBlocks(index, lowerNeedle)
  if (candidateBlocks.length === 0) {
    return { matches: [], limited: false }
  }
  if (candidateBlocks.length * 2 > index.blockCount) {
    return scanNonOverlappingSubstring(haystack, needle)
  }

  const matches: TextFileMatch[] = []
  const step = needle.length
  const maxStart = haystack.length - step
  let cursor = 0

  for (let k = 0; k < candidateBlocks.length; k += 1) {
    const b = candidateBlocks[k]!
    const blockMaxStart = Math.min(maxStart, (b + 1) * BLOCK_SIZE - 1)
    const searchFrom = Math.max(cursor, b * BLOCK_SIZE)
    if (searchFrom > blockMaxStart) continue

    const window = haystack.slice(searchFrom, blockMaxStart + step)
    let relCursor = 0
    const maxRelStart = window.length - step
    while (relCursor <= maxRelStart) {
      const relIdx = window.indexOf(needle, relCursor)
      if (relIdx === -1) break
      if (matches.length === TEXT_SEARCH_MATCH_LIMIT) {
        return { matches, limited: true }
      }
      const absIdx = searchFrom + relIdx
      matches.push({ from: absIdx, to: absIdx + step })
      cursor = absIdx + step
      relCursor = relIdx + step
    }
  }

  return { matches, limited: false }
}

function canFastFoldInsensitive(
  prepared: PreparedSearchText,
  queryIsAscii: boolean,
  queryFoldSafety: FoldSafetyFlags
): boolean {
  return queryIsAscii
    ? prepared.foldSafety.asciiQuerySafe
    : queryFoldSafety.unicodeQuerySafe && prepared.foldSafety.unicodeQuerySafe
}

function runLargePreparedSearch(
  prepared: PreparedSearchText,
  text: string,
  query: string,
  caseSensitive: boolean
): { matches: TextFileMatch[]; limited: boolean } {
  prepared.queryCount += 1
  if (caseSensitive && prepared.queryCount < 2) {
    return scanNonOverlappingSubstring(text, query)
  }
  const lowerNeedle = query.toLowerCase()
  const lowerText = (prepared.lowerText ??= text.toLowerCase())
  const haystack = caseSensitive ? text : lowerText
  const needle = caseSensitive ? query : lowerNeedle
  if (prepared.queryCount >= 2) {
    const blockIndex = (prepared.blockIndex ??= buildBlockBigramIndex(lowerText))
    return scanBlockIndexedSubstring(blockIndex, haystack, needle, lowerNeedle)
  }
  return scanNonOverlappingSubstring(haystack, needle)
}

function runFallbackRegExpSearch(
  text: string,
  query: string,
  caseSensitive: boolean
): { matches: TextFileMatch[]; limited: boolean } {
  const pattern = createLiteralSearchRegExp(query, caseSensitive)
  const matches: TextFileMatch[] = []
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (matches.length === TEXT_SEARCH_MATCH_LIMIT) return { matches, limited: true }
    matches.push({ from: match.index, to: match.index + match[0].length })
  }
  return { matches, limited: false }
}

export function findTextFileMatches(
  text: string,
  query: string,
  caseSensitive = false
): {
  matches: TextFileMatch[]
  limited: boolean
} {
  if (!query || query.length > text.length) return { matches: [], limited: false }

  const queryIsAscii = isAsciiText(query)
  const queryFoldSafety = queryIsAscii ? ASCII_SAFE_ALL_FLAGS : analyzeFoldSafety(query)
  const queryWellFormed = queryIsAscii || isWellFormedUtf16(query)

  if (text.length >= BLOCK_INDEX_MIN_TEXT_LENGTH) {
    const prepared = getPreparedSearchText(text)
    const eligible = caseSensitive
      ? queryWellFormed && prepared.foldSafety.asciiQuerySafe
      : canFastFoldInsensitive(prepared, queryIsAscii, queryFoldSafety)
    if (eligible) {
      return runLargePreparedSearch(prepared, text, query, caseSensitive)
    }
  }

  if (caseSensitive && queryWellFormed) {
    return scanNonOverlappingSubstring(text, query)
  }

  if (!caseSensitive) {
    const prepared = getPreparedSearchText(text)
    if (canFastFoldInsensitive(prepared, queryIsAscii, queryFoldSafety)) {
      const lowerText = (prepared.lowerText ??= text.toLowerCase())
      return scanNonOverlappingSubstring(lowerText, query.toLowerCase())
    }
  }

  return runFallbackRegExpSearch(text, query, caseSensitive)
}

export function nextTextFileMatch(count: number, current: number, direction: 1 | -1): number {
  if (!count) return -1
  if (current < 0 || current >= count) return direction === 1 ? 0 : count - 1
  return (current + direction + count) % count
}
