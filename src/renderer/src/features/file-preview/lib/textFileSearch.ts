export type TextFileMatch = { from: number; to: number }
export const TEXT_SEARCH_MATCH_LIMIT = 10_000

const REGEXP_SPECIAL_CHARS_RE = /[.*+?^${}()|[\]\\]/g

/**
 * Checks that every UTF-16 code unit in `value` folds 1-to-1 under ECMAScript
 * `RegExp(..., 'giu')` Simple Case Folding and `String.prototype.toLowerCase()`
 * (excludes `U+017F` `ſ`, `U+212A` `K`, `U+0130` `İ`, `ß`/`ẞ`, ligatures, and surrogates).
 */
function isSafeFastFoldText(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x7f) continue
    if (
      (code >= 0x2000 && code <= 0x206f) ||
      (code >= 0x2500 && code <= 0x257f) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      continue
    }
    return false
  }
  return true
}

const BLOCK_INDEX_MIN_TEXT_LENGTH = 32_768
const BLOCK_SIZE = 4096
const MAX_INDEXED_NEEDLE_PREFIX = 64
const BLOCK_OVERLAP = MAX_INDEXED_NEEDLE_PREFIX - 1
const EMPTY_BLOCKS = new Int32Array(0)

export function escapeLiteralSearchQuery(query: string): string {
  return query.replace(REGEXP_SPECIAL_CHARS_RE, '\\$&')
}

export function createLiteralSearchRegExp(query: string, caseSensitive = false): RegExp {
  return new RegExp(escapeLiteralSearchQuery(query), caseSensitive ? 'gu' : 'giu')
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

interface BlockBigramIndex {
  readonly blockCount: number
  readonly charBlocks: ReadonlyMap<number, Int32Array>
  readonly bigramBlocks: ReadonlyMap<number, Int32Array>
}

function buildBlockBigramIndex(lowerText: string): BlockBigramIndex {
  const len = lowerText.length
  const blockCount = Math.ceil(len / BLOCK_SIZE)
  const charBuckets = new Map<number, number[]>()
  const bigramBuckets = new Map<number, number[]>()

  for (let b = 0; b < blockCount; b += 1) {
    const start = b * BLOCK_SIZE
    const end = Math.min(len, start + BLOCK_SIZE + BLOCK_OVERLAP)
    let prev = lowerText.charCodeAt(start)
    let firstCharList = charBuckets.get(prev)
    if (!firstCharList) {
      firstCharList = [b]
      charBuckets.set(prev, firstCharList)
    } else if (firstCharList[firstCharList.length - 1] !== b) {
      firstCharList.push(b)
    }

    for (let i = start + 1; i < end; i += 1) {
      const code = lowerText.charCodeAt(i)
      let cList = charBuckets.get(code)
      if (!cList) {
        cList = [b]
        charBuckets.set(code, cList)
      } else if (cList[cList.length - 1] !== b) {
        cList.push(b)
      }

      const bg = ((prev & 0xffff) << 16) | (code & 0xffff)
      let bList = bigramBuckets.get(bg)
      if (!bList) {
        bList = [b]
        bigramBuckets.set(bg, bList)
      } else if (bList[bList.length - 1] !== b) {
        bList.push(b)
      }
      prev = code
    }
  }

  const charBlocks = new Map<number, Int32Array>()
  for (const [ch, list] of charBuckets) charBlocks.set(ch, Int32Array.from(list))

  const bigramBlocks = new Map<number, Int32Array>()
  for (const [bg, list] of bigramBuckets) bigramBlocks.set(bg, Int32Array.from(list))

  return { blockCount, charBlocks, bigramBlocks }
}

function intersectBlockPostings(first: Int32Array, second: Int32Array): Int32Array {
  const maxOut = Math.min(first.length, second.length)
  const buf = new Int32Array(maxOut)
  let out = 0
  let i = 0
  let j = 0
  while (i < first.length && j < second.length) {
    const a = first[i]
    const b = second[j]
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

function selectCandidateBlocks(index: BlockBigramIndex, lowerNeedle: string): Int32Array {
  const len = lowerNeedle.length
  if (len === 0) return EMPTY_BLOCKS
  if (len === 1) {
    return index.charBlocks.get(lowerNeedle.charCodeAt(0)) ?? EMPTY_BLOCKS
  }

  const prefixLen = Math.min(len, MAX_INDEXED_NEEDLE_PREFIX)
  let narrowest: Int32Array | null = null
  let narrowestBg = -1
  let secondNarrowest: Int32Array | null = null
  let prev = lowerNeedle.charCodeAt(0)

  for (let i = 1; i < prefixLen; i += 1) {
    const code = lowerNeedle.charCodeAt(i)
    const bg = ((prev & 0xffff) << 16) | (code & 0xffff)
    prev = code
    if (bg === narrowestBg) continue
    const posting = index.bigramBlocks.get(bg)
    if (!posting) return EMPTY_BLOCKS
    if (!narrowest || posting.length < narrowest.length) {
      secondNarrowest = narrowest
      narrowest = posting
      narrowestBg = bg
      if (narrowest.length <= 1) return narrowest
    } else if (!secondNarrowest || posting.length < secondNarrowest.length) {
      secondNarrowest = posting
    }
  }

  if (!narrowest) return EMPTY_BLOCKS
  if (narrowest.length > 4 && secondNarrowest && secondNarrowest.length < index.blockCount) {
    return intersectBlockPostings(narrowest, secondNarrowest)
  }
  return narrowest
}

type PreparedSearchText = {
  readonly source: string
  readonly safeFastFold: boolean
  lowerText: string | null
  queryCount: number
  blockIndex: BlockBigramIndex | null
}

const MAX_CACHEABLE_TEXT_LENGTH = 16_000_000
const MAX_PREPARED_TEXT_CACHE_ENTRIES = 2
const preparedTextCache: PreparedSearchText[] = []

function getPreparedSearchText(text: string): PreparedSearchText {
  for (let i = 0; i < preparedTextCache.length; i += 1) {
    const entry = preparedTextCache[i]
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
    safeFastFold: isSafeFastFoldText(text),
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
  // When >50% of blocks match a high-frequency token, linear SIMD indexOf avoids slice overhead.
  if (candidateBlocks.length * 2 > index.blockCount) {
    return scanNonOverlappingSubstring(haystack, needle)
  }

  const matches: TextFileMatch[] = []
  const step = needle.length
  const maxStart = haystack.length - step
  let cursor = 0

  for (let k = 0; k < candidateBlocks.length; k += 1) {
    const b = candidateBlocks[k]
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

export function findTextFileMatches(
  text: string,
  query: string,
  caseSensitive = false
): {
  matches: TextFileMatch[]
  limited: boolean
} {
  if (!query || query.length > text.length) return { matches: [], limited: false }

  const queryWellFormed = isWellFormedUtf16(query)
  const querySafeFold = isSafeFastFoldText(query)

  if ((caseSensitive && queryWellFormed) || (!caseSensitive && querySafeFold)) {
    if (text.length >= BLOCK_INDEX_MIN_TEXT_LENGTH && querySafeFold) {
      const prepared = getPreparedSearchText(text)
      if (prepared.safeFastFold) {
        prepared.queryCount += 1
        const lowerNeedle = query.toLowerCase()
        if (prepared.queryCount >= 2 || !caseSensitive) {
          const lowerText = (prepared.lowerText ??= text.toLowerCase())
          if (prepared.queryCount >= 2) {
            const blockIndex = (prepared.blockIndex ??= buildBlockBigramIndex(lowerText))
            return scanBlockIndexedSubstring(
              blockIndex,
              caseSensitive ? text : lowerText,
              caseSensitive ? query : lowerNeedle,
              lowerNeedle
            )
          }
          return scanNonOverlappingSubstring(
            caseSensitive ? text : lowerText,
            caseSensitive ? query : lowerNeedle
          )
        }
        return scanNonOverlappingSubstring(text, query)
      }
    }

    if (caseSensitive) {
      return scanNonOverlappingSubstring(text, query)
    }
    const prepared = getPreparedSearchText(text)
    if (prepared.safeFastFold) {
      const lowerText = (prepared.lowerText ??= text.toLowerCase())
      return scanNonOverlappingSubstring(lowerText, query.toLowerCase())
    }
  }

  const pattern = createLiteralSearchRegExp(query, caseSensitive)
  const matches: TextFileMatch[] = []
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (matches.length === TEXT_SEARCH_MATCH_LIMIT) return { matches, limited: true }
    matches.push({ from: match.index, to: match.index + match[0].length })
  }
  return { matches, limited: false }
}

export function nextTextFileMatch(count: number, current: number, direction: 1 | -1): number {
  if (!count) return -1
  if (current < 0 || current >= count) return direction === 1 ? 0 : count - 1
  return (current + direction + count) % count
}
