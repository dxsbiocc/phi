import { BM25_B, BM25_K1, bm25Idf } from '../engine/phi-extension/lib/bm25-core'

export interface CompactBm25Posting {
  readonly df: number
  readonly docIds: Int32Array
  /** Precomputed exact `idf * tfNorm` BM25 contribution for each `docIds[k]`. */
  readonly scores: Float32Array
}

export interface SearchIndexScratch {
  readonly seenStamp: Int32Array
  readonly bm25Accum: Float64Array
  readonly candidateBuf: Int32Array
  stamp: number
}

const searchScratchByIndex = new WeakMap<object, SearchIndexScratch>()

export function initSearchIndexScratch(indexKey: object, docCount: number): void {
  searchScratchByIndex.set(indexKey, {
    seenStamp: new Int32Array(docCount),
    bm25Accum: new Float64Array(docCount),
    candidateBuf: new Int32Array(docCount),
    stamp: 0
  })
}

export function acquireSearchIndexScratch(indexKey: object, docCount: number): SearchIndexScratch {
  let scratch = searchScratchByIndex.get(indexKey)
  if (!scratch || scratch.seenStamp.length < docCount) {
    scratch = {
      seenStamp: new Int32Array(docCount),
      bm25Accum: new Float64Array(docCount),
      candidateBuf: new Int32Array(docCount),
      stamp: 0
    }
    searchScratchByIndex.set(indexKey, scratch)
  }
  scratch.stamp = (scratch.stamp + 1) | 0
  if (scratch.stamp <= 0) {
    scratch.seenStamp.fill(0)
    scratch.stamp = 1
  }
  return scratch
}

export function buildCompactPostings(
  postings: ReadonlyMap<string, ReadonlyMap<number, number>>,
  docCount: number,
  avgDocLength: number,
  docLengths: readonly number[]
): Map<string, CompactBm25Posting> {
  const compact = new Map<string, CompactBm25Posting>()
  const safeAvgDl = Math.max(1, avgDocLength)
  const k1Plus1 = BM25_K1 + 1
  const k1Base = BM25_K1 * (1 - BM25_B)
  const k1Slope = (BM25_K1 * BM25_B) / safeAvgDl

  for (const [term, docMap] of postings) {
    const df = docMap.size
    if (df === 0) continue
    const idf = bm25Idf(docCount, df, 0)
    const docIds = new Int32Array(df)
    const scores = new Float32Array(df)
    let k = 0
    for (const [docIdx, tf] of docMap) {
      docIds[k] = docIdx
      const dl = docLengths[docIdx] ?? 1
      scores[k] = idf * ((tf * k1Plus1) / (tf + k1Base + k1Slope * dl))
      k += 1
    }
    compact.set(term, { df, docIds, scores })
  }
  return compact
}

function gatherSortedCompactPostings(
  compactPostings: ReadonlyMap<string, CompactBm25Posting>,
  terms: ReadonlySet<string>
): CompactBm25Posting[] {
  const out: CompactBm25Posting[] = []
  for (const term of terms) {
    const posting = compactPostings.get(term)
    if (posting && posting.df > 0) out.push(posting)
  }
  if (out.length > 1) out.sort((a, b) => a.df - b.df)
  return out
}

function admitOrAccumulatePosting(
  posting: CompactBm25Posting,
  weight: number,
  canAdmit: boolean,
  scratch: SearchIndexScratch,
  candCount: number
): number {
  const { seenStamp, bm25Accum, candidateBuf, stamp } = scratch
  const { docIds, scores, df } = posting
  let count = candCount
  if (canAdmit) {
    for (let k = 0; k < df; k += 1) {
      const docIdx = docIds[k]!
      const contrib = weight * scores[k]!
      if (seenStamp[docIdx] !== stamp) {
        seenStamp[docIdx] = stamp
        bm25Accum[docIdx] = contrib
        candidateBuf[count] = docIdx
        count += 1
      } else {
        bm25Accum[docIdx]! += contrib
      }
    }
    return count
  }
  if (count > 0) {
    for (let k = 0; k < df; k += 1) {
      const docIdx = docIds[k]!
      if (seenStamp[docIdx] === stamp) {
        bm25Accum[docIdx]! += weight * scores[k]!
      }
    }
  }
  return count
}

function applyPostingGroupToScratch(options: {
  readonly postings: readonly CompactBm25Posting[]
  readonly weight: number
  readonly allowAdmission: boolean
  readonly saturationTarget: number
  readonly scratch: SearchIndexScratch
  readonly initialCount: number
}): number {
  const { postings, weight, allowAdmission, saturationTarget, scratch } = options
  let count = options.initialCount
  for (let i = 0; i < postings.length; i += 1) {
    const posting = postings[i]!
    const canAdmit = allowAdmission && !(posting.df > 160 && count >= saturationTarget)
    count = admitOrAccumulatePosting(posting, weight, canAdmit, scratch, count)
  }
  return count
}

function addPrefixPostingCandidates(
  posting: CompactBm25Posting,
  scratch: SearchIndexScratch,
  initialCount: number
): number {
  const { seenStamp, bm25Accum, candidateBuf, stamp } = scratch
  const { docIds, df } = posting
  let count = initialCount
  for (let k = 0; k < df; k += 1) {
    const docIdx = docIds[k]!
    if (seenStamp[docIdx] !== stamp) {
      seenStamp[docIdx] = stamp
      bm25Accum[docIdx] = 0
      candidateBuf[count] = docIdx
      count += 1
    }
  }
  return count
}

function collectPrefixFallbackCandidates(
  compactPostings: ReadonlyMap<string, CompactBm25Posting>,
  asciiTokens: readonly string[],
  scratch: SearchIndexScratch
): number {
  let count = 0
  for (let t = 0; t < asciiTokens.length; t += 1) {
    const token = asciiTokens[t]!
    if (token.length < 4) continue
    for (let len = 3; len < token.length; len += 1) {
      const nextCode = token.charCodeAt(len)
      const isDelimOrDigit =
        nextCode === 45 || nextCode === 95 || nextCode === 43 || (nextCode >= 48 && nextCode <= 57)
      if (!isDelimOrDigit) continue
      const posting = compactPostings.get(token.slice(0, len))
      if (posting) count = addPrefixPostingCandidates(posting, scratch, count)
    }
  }
  return count
}

export function accumulateCompactBm25Candidates(options: {
  readonly compactPostings: ReadonlyMap<string, CompactBm25Posting>
  readonly directTerms: ReadonlySet<string>
  readonly synonymTerms: ReadonlySet<string>
  readonly asciiTokens: readonly string[]
  readonly saturationTarget: number
  readonly scratch: SearchIndexScratch
}): number {
  const { compactPostings, directTerms, synonymTerms, asciiTokens, saturationTarget, scratch } =
    options
  const directPostings = gatherSortedCompactPostings(compactPostings, directTerms)
  let candCount = applyPostingGroupToScratch({
    postings: directPostings,
    weight: 1,
    allowAdmission: true,
    saturationTarget,
    scratch,
    initialCount: 0
  })
  const synonymPostings = gatherSortedCompactPostings(compactPostings, synonymTerms)
  candCount = applyPostingGroupToScratch({
    postings: synonymPostings,
    weight: 0.2,
    allowAdmission: candCount < saturationTarget,
    saturationTarget,
    scratch,
    initialCount: candCount
  })
  if (candCount === 0) {
    candCount = collectPrefixFallbackCandidates(compactPostings, asciiTokens, scratch)
  }
  return candCount
}
