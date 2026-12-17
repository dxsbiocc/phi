/**
 * Shared pure BM25 inverted-index primitives & CJK bigram utilities.
 *
 * Used by both L1 discovery (`capability-bm25.ts`) and active search
 * (`capability-matcher.ts`) so both entries share a single BM25 core
 * with zero Node/Electron dependencies.
 */

export const BM25_K1 = 1.2
export const BM25_B = 0.75

export interface Bm25InvertedIndex {
  readonly docCount: number
  readonly avgDocLength: number
  readonly docLengths: readonly number[]
  /** token -> (docIdx -> weighted term frequency across fields) */
  readonly postings: ReadonlyMap<string, ReadonlyMap<number, number>>
}

export function cjkBigrams(run: string): string[] {
  const grams: string[] = []
  for (let i = 0; i <= run.length - 2; i += 1) {
    grams.push(run.slice(i, i + 2))
  }
  return grams
}

export function bm25Idf(docCount: number, df: number, minSingletonIdf = 0): number {
  const raw = Math.log(1 + (docCount - df + 0.5) / (df + 0.5))
  return df === 1 && minSingletonIdf > 0 ? Math.max(minSingletonIdf, raw) : raw
}

export function bm25TermFrequencyScore(
  index: Bm25InvertedIndex,
  docIdx: number,
  term: string,
  minSingletonIdf = 0
): number {
  const posting = index.postings.get(term)
  if (!posting) return 0
  const tf = posting.get(docIdx) ?? 0
  if (tf <= 0) return 0
  const idf = bm25Idf(index.docCount, posting.size, minSingletonIdf)
  const dl = index.docLengths[docIdx] ?? 1
  const tfNorm =
    (tf * (BM25_K1 + 1)) /
    (tf + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / Math.max(1, index.avgDocLength)))
  return idf * tfNorm
}
