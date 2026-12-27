/**
 * Shared 32-bit ASCII character bitmask + exact 2-character UTF-16 Bigram and
 * 3-character ASCII Trigram Inverted Index for sub-millisecond O(k) catalog,
 * library, command, file-tree, table, and invocation filtering across both
 * main-process stores and renderer views.
 */
const EMPTY_POSTING = new Int32Array(0)

export function computeAsciiSearchMask(lowerText: string): number {
  let mask = 0
  for (let i = 0; i < lowerText.length; i += 1) {
    const code = lowerText.charCodeAt(i)
    if (code >= 97 && code <= 122) {
      mask |= 1 << (code - 97)
    } else if (code >= 48 && code <= 57) {
      mask |= 1 << (26 + ((code - 48) % 5))
    } else if (code === 45 || code === 95 || code === 47 || code === 46 || code === 58) {
      mask |= 1 << 31
    }
  }
  return mask
}

export interface BigramPostingCorpus<T> {
  readonly items: readonly T[]
  readonly haystacks: readonly string[]
  readonly asciiMasks: Int32Array
  readonly charPostings: ReadonlyMap<number, Int32Array>
  readonly bigramPostings: ReadonlyMap<number, Int32Array>
  readonly trigramPostings: ReadonlyMap<number, Int32Array>
}

function pushUniqueDocIdx(buckets: Map<number, number[]>, key: number, docIdx: number): void {
  const list = buckets.get(key)
  if (!list) {
    buckets.set(key, [docIdx])
  } else if (list[list.length - 1] !== docIdx) {
    list.push(docIdx)
  }
}

function pushStampedAsciiChar(
  charBuckets: Map<number, number[]>,
  asciiCharStamp: Int32Array,
  code: number,
  docIdx: number
): void {
  if (asciiCharStamp[code] === docIdx) return
  asciiCharStamp[code] = docIdx
  const list = charBuckets.get(code)
  if (!list) charBuckets.set(code, [docIdx])
  else list.push(docIdx)
}

function indexSingleHaystack(
  haystack: string,
  docIdx: number,
  asciiCharStamp: Int32Array,
  charBuckets: Map<number, number[]>,
  bigramBuckets: Map<number, number[]>,
  trigramBuckets: Map<number, number[]>
): void {
  let prev2 = -1
  let prev1 = -1
  for (let i = 0; i < haystack.length; i += 1) {
    const code = haystack.charCodeAt(i)
    if (code === 10 || code === 13) {
      prev2 = -1
      prev1 = -1
      continue
    }
    if (code < 128) pushStampedAsciiChar(charBuckets, asciiCharStamp, code, docIdx)
    else pushUniqueDocIdx(charBuckets, code, docIdx)

    if (prev1 !== -1) {
      pushUniqueDocIdx(bigramBuckets, ((prev1 & 0xffff) << 16) | (code & 0xffff), docIdx)
      if (prev2 !== -1 && (prev2 | prev1 | code) < 128) {
        pushUniqueDocIdx(trigramBuckets, (prev2 << 14) | (prev1 << 7) | code, docIdx)
      }
    }
    prev2 = prev1
    prev1 = code
  }
}

function freezeBucketsToTypedMap(buckets: Map<number, number[]>): Map<number, Int32Array> {
  const out = new Map<number, Int32Array>()
  for (const [key, list] of buckets) out.set(key, Int32Array.from(list))
  return out
}

export function buildBigramPostingCorpus<T>(
  items: readonly T[],
  buildLowerHaystack: (item: T, index: number) => string
): BigramPostingCorpus<T> {
  const count = items.length
  const haystacks = new Array<string>(count)
  const asciiMasks = new Int32Array(count)
  const charBuckets = new Map<number, number[]>()
  const bigramBuckets = new Map<number, number[]>()
  const trigramBuckets = new Map<number, number[]>()
  const asciiCharStamp = new Int32Array(128).fill(-1)

  for (let idx = 0; idx < count; idx += 1) {
    const haystack = buildLowerHaystack(items[idx]!, idx)
    haystacks[idx] = haystack
    asciiMasks[idx] = computeAsciiSearchMask(haystack)
    indexSingleHaystack(haystack, idx, asciiCharStamp, charBuckets, bigramBuckets, trigramBuckets)
  }

  return {
    items,
    haystacks,
    asciiMasks,
    charPostings: freezeBucketsToTypedMap(charBuckets),
    bigramPostings: freezeBucketsToTypedMap(bigramBuckets),
    trigramPostings: freezeBucketsToTypedMap(trigramBuckets)
  }
}

function intersectSortedPostings(first: Int32Array, second: Int32Array): Int32Array {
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
  return out === 0 ? EMPTY_POSTING : out === maxOut ? buf : buf.subarray(0, out)
}

interface NarrowestTracker {
  narrowest: Int32Array | null
  narrowestKey: number
  secondNarrowest: Int32Array | null
}

function considerCandidatePosting(
  tracker: NarrowestTracker,
  key: number,
  posting: Int32Array | undefined
): boolean {
  if (key === tracker.narrowestKey) return true
  if (!posting) {
    tracker.narrowest = EMPTY_POSTING
    return false
  }
  if (!tracker.narrowest || posting.length < tracker.narrowest.length) {
    tracker.secondNarrowest = tracker.narrowest
    tracker.narrowest = posting
    tracker.narrowestKey = key
    return posting.length > 1
  }
  if (!tracker.secondNarrowest || posting.length < tracker.secondNarrowest.length) {
    tracker.secondNarrowest = posting
  }
  return true
}

export function selectNarrowestPosting<T>(
  corpus: BigramPostingCorpus<T>,
  lowerNeedle: string
): Int32Array | null {
  const len = lowerNeedle.length
  if (len === 0) return null
  if (len === 1) return corpus.charPostings.get(lowerNeedle.charCodeAt(0)) ?? EMPTY_POSTING

  const tracker: NarrowestTracker = { narrowest: null, narrowestKey: -1, secondNarrowest: null }
  let prev2 = -1
  let prev1 = -1

  for (let i = 0; i < len; i += 1) {
    const code = lowerNeedle.charCodeAt(i)
    if (code === 10 || code === 13) {
      prev2 = -1
      prev1 = -1
      continue
    }
    if (prev1 !== -1) {
      const useTrigram = prev2 !== -1 && (prev2 | prev1 | code) < 128
      const keepScanning = useTrigram
        ? considerCandidatePosting(
            tracker,
            (prev2 << 14) | (prev1 << 7) | code | 0x40000000,
            corpus.trigramPostings.get((prev2 << 14) | (prev1 << 7) | code)
          )
        : considerCandidatePosting(
            tracker,
            ((prev1 & 0xffff) << 16) | (code & 0xffff),
            corpus.bigramPostings.get(((prev1 & 0xffff) << 16) | (code & 0xffff))
          )
      if (!keepScanning) return tracker.narrowest
    }
    prev2 = prev1
    prev1 = code
  }

  const { narrowest, secondNarrowest } = tracker
  if (!narrowest) return corpus.charPostings.get(lowerNeedle.charCodeAt(0)) ?? EMPTY_POSTING
  if (
    narrowest.length > 16 &&
    secondNarrowest &&
    secondNarrowest.length * 2 <= corpus.items.length
  ) {
    return intersectSortedPostings(narrowest, secondNarrowest)
  }
  return narrowest
}

export function queryBigramPostingIndices<T>(
  corpus: BigramPostingCorpus<T>,
  lowerNeedle: string
): ArrayLike<number> {
  const { items, haystacks, asciiMasks } = corpus
  if (items.length === 0 || !lowerNeedle) return EMPTY_POSTING

  const candidates = selectNarrowestPosting(corpus, lowerNeedle)
  if (!candidates || candidates.length === 0) return EMPTY_POSTING

  const needleMask = computeAsciiSearchMask(lowerNeedle)
  const buf = new Int32Array(candidates.length)
  let out = 0
  for (let k = 0; k < candidates.length; k += 1) {
    const idx = candidates[k]!
    if ((asciiMasks[idx]! & needleMask) === needleMask && haystacks[idx]!.includes(lowerNeedle)) {
      buf[out] = idx
      out += 1
    }
  }
  return out === 0 ? EMPTY_POSTING : out === candidates.length ? buf : buf.subarray(0, out)
}

function filterAllItems<T>(
  items: readonly T[],
  predicate?: (item: T) => boolean,
  limit?: number
): T[] {
  const hasLimit = typeof limit === 'number'
  if (!predicate) return hasLimit ? items.slice(0, limit) : [...items]
  const filtered: T[] = []
  for (let i = 0; i < items.length; i += 1) {
    if (!predicate(items[i]!)) continue
    filtered.push(items[i]!)
    if (hasLimit && filtered.length >= limit) break
  }
  return filtered
}

export function queryBigramPostingCorpus<T>(
  corpus: BigramPostingCorpus<T>,
  lowerNeedle: string,
  predicate?: (item: T) => boolean,
  limit?: number
): T[] {
  const { items, haystacks, asciiMasks } = corpus
  const hasLimit = typeof limit === 'number'
  if (items.length === 0 || (hasLimit && limit <= 0)) return []
  if (!lowerNeedle) return filterAllItems(items, predicate, limit)

  const candidates = selectNarrowestPosting(corpus, lowerNeedle)
  if (!candidates || candidates.length === 0) return []

  const needleMask = computeAsciiSearchMask(lowerNeedle)
  const matched: T[] = []
  for (let k = 0; k < candidates.length; k += 1) {
    const idx = candidates[k]!
    if ((asciiMasks[idx]! & needleMask) !== needleMask) continue
    const item = items[idx]!
    if (predicate && !predicate(item)) continue
    if (haystacks[idx]!.includes(lowerNeedle)) {
      matched.push(item)
      if (hasLimit && matched.length >= limit) break
    }
  }
  return matched
}
