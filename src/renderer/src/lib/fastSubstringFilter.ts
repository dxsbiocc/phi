/**
 * Shared 32-bit ASCII character bitmask + exact 2-character Bigram Inverted Index
 * for sub-millisecond O(k) catalog, command, file-tree, and invocation filtering.
 *
 * Unlike a 32-bit Bloom filter (which saturates >98% on 150+ char descriptions),
 * exact 32-bit UTF-16 bigram postings (`(c0 << 16) | c1 -> Int32Array`) prune
 * non-matching items in O(1) and preserve input sort order without re-sorting.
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

  const asciiCharStamp = new Int32Array(128).fill(-1)

  for (let idx = 0; idx < count; idx += 1) {
    const haystack = buildLowerHaystack(items[idx], idx)
    haystacks[idx] = haystack
    asciiMasks[idx] = computeAsciiSearchMask(haystack)

    let prev = -1

    for (let i = 0; i < haystack.length; i += 1) {
      const code = haystack.charCodeAt(i)
      if (code === 10 || code === 13) {
        prev = -1
        continue
      }
      if (code < 128) {
        if (asciiCharStamp[code] !== idx) {
          asciiCharStamp[code] = idx
          let list = charBuckets.get(code)
          if (!list) {
            list = [idx]
            charBuckets.set(code, list)
          } else {
            list.push(idx)
          }
        }
      } else {
        let list = charBuckets.get(code)
        if (!list) {
          list = [idx]
          charBuckets.set(code, list)
        } else if (list[list.length - 1] !== idx) {
          list.push(idx)
        }
      }
      if (prev !== -1) {
        const bg = ((prev & 0xffff) << 16) | (code & 0xffff)
        let list = bigramBuckets.get(bg)
        if (!list) {
          list = [idx]
          bigramBuckets.set(bg, list)
        } else if (list[list.length - 1] !== idx) {
          list.push(idx)
        }
      }
      prev = code
    }
  }

  const charPostings = new Map<number, Int32Array>()
  for (const [ch, list] of charBuckets) charPostings.set(ch, Int32Array.from(list))

  const bigramPostings = new Map<number, Int32Array>()
  for (const [bg, list] of bigramBuckets) bigramPostings.set(bg, Int32Array.from(list))

  return {
    items,
    haystacks,
    asciiMasks,
    charPostings,
    bigramPostings
  }
}

function intersectSortedPostings(first: Int32Array, second: Int32Array): Int32Array {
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
  return out === 0 ? EMPTY_POSTING : out === maxOut ? buf : buf.subarray(0, out)
}

export function selectNarrowestPosting<T>(
  corpus: BigramPostingCorpus<T>,
  lowerNeedle: string
): Int32Array | null {
  const len = lowerNeedle.length
  if (len === 0) return null
  if (len === 1) {
    return corpus.charPostings.get(lowerNeedle.charCodeAt(0)) ?? EMPTY_POSTING
  }

  let narrowest: Int32Array | null = null
  let narrowestBg = -1
  let secondNarrowest: Int32Array | null = null
  let prev = -1

  for (let i = 0; i < len; i += 1) {
    const code = lowerNeedle.charCodeAt(i)
    if (code === 10 || code === 13) {
      prev = -1
      continue
    }
    if (prev !== -1) {
      const bg = ((prev & 0xffff) << 16) | (code & 0xffff)
      if (bg !== narrowestBg) {
        const list = corpus.bigramPostings.get(bg)
        if (!list) return EMPTY_POSTING
        if (!narrowest || list.length < narrowest.length) {
          secondNarrowest = narrowest
          narrowest = list
          narrowestBg = bg
          if (narrowest.length <= 1) return narrowest
        } else if (!secondNarrowest || list.length < secondNarrowest.length) {
          secondNarrowest = list
        }
      }
    }
    prev = code
  }

  if (narrowest) {
    if (narrowest.length > 16 && secondNarrowest && secondNarrowest.length < corpus.items.length) {
      return intersectSortedPostings(narrowest, secondNarrowest)
    }
    return narrowest
  }
  return corpus.charPostings.get(lowerNeedle.charCodeAt(0)) ?? EMPTY_POSTING
}

export function queryBigramPostingIndices<T>(
  corpus: BigramPostingCorpus<T>,
  lowerNeedle: string
): readonly number[] {
  const { items, haystacks, asciiMasks } = corpus
  if (items.length === 0 || !lowerNeedle) return []

  const candidates = selectNarrowestPosting(corpus, lowerNeedle)
  if (!candidates || candidates.length === 0) return []

  const needleMask = computeAsciiSearchMask(lowerNeedle)
  const matched: number[] = []
  for (let k = 0; k < candidates.length; k += 1) {
    const idx = candidates[k]
    if ((asciiMasks[idx] & needleMask) !== needleMask) continue
    if (haystacks[idx].includes(lowerNeedle)) {
      matched.push(idx)
    }
  }
  return matched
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

  if (!lowerNeedle) {
    if (!predicate) {
      return hasLimit ? items.slice(0, limit) : [...items]
    }
    const filtered: T[] = []
    for (let i = 0; i < items.length; i += 1) {
      if (predicate(items[i])) {
        filtered.push(items[i])
        if (hasLimit && filtered.length >= limit) break
      }
    }
    return filtered
  }

  const candidates = selectNarrowestPosting(corpus, lowerNeedle)
  if (!candidates || candidates.length === 0) return []

  const needleMask = computeAsciiSearchMask(lowerNeedle)
  const matched: T[] = []
  for (let k = 0; k < candidates.length; k += 1) {
    const idx = candidates[k]
    if ((asciiMasks[idx] & needleMask) !== needleMask) continue
    const item = items[idx]
    if (predicate && !predicate(item)) continue
    if (haystacks[idx].includes(lowerNeedle)) {
      matched.push(item)
      if (hasLimit && matched.length >= limit) break
    }
  }
  return matched
}
