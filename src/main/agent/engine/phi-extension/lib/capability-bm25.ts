/**
 * Pure, dependency-free BM25F inverted index for task-scoped capability retrieval.
 *
 * Uses Robertson–Sparck Jones IDF and BM25 document-length normalization (k1=1.2,
 * b=0.75) over structured capability fields (`id`, `title`/`aliases`, `summary`/`tags`)
 * so high-frequency corpus terms are automatically down-weighted by corpus statistics
 * instead of brittle hand-tuned score bonuses.
 */

import type { CatalogCapabilityEntry } from './capability-discovery-types'

const BM25_K1 = 1.2
const BM25_B = 0.75
const BM25_SCALE = 10

const WEIGHT_ID = 3
const WEIGHT_TITLE_OR_ALIAS = 2
const WEIGHT_SUMMARY_OR_TAG = 1

export interface CatalogBm25Index {
  readonly docCount: number
  readonly avgDocLength: number
  readonly docLengths: readonly number[]
  /** token -> (docIdx -> weighted term frequency across fields) */
  readonly postings: ReadonlyMap<string, ReadonlyMap<number, number>>
}

const indexCache = new WeakMap<readonly CatalogCapabilityEntry[], CatalogBm25Index>()

function addFieldTokens(
  text: string | undefined,
  weight: number,
  fieldTf: Map<string, number>
): number {
  if (!text) return 0
  const lower = text.toLowerCase()
  let added = 0

  for (const match of lower.matchAll(/[a-z0-9][a-z0-9_./-]{1,}/gu)) {
    const token = match[0]
    fieldTf.set(token, (fieldTf.get(token) ?? 0) + weight)
    if (/[/_.-]/u.test(token)) {
      const segs = token.split(/[/_.-]+/u).filter((seg) => seg.length >= 2 && seg !== token)
      for (const seg of segs) {
        fieldTf.set(seg, (fieldTf.get(seg) ?? 0) + weight)
      }
      // Count semantic length once per compound token (by its subsegments, not full + all subsegments).
      added += weight * Math.max(1, segs.length)
    } else {
      added += weight
    }
  }

  for (const match of lower.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const phrase = match[0]
    fieldTf.set(phrase, (fieldTf.get(phrase) ?? 0) + weight)
    const bigramCount = Math.max(0, phrase.length - 1)
    for (let i = 0; i < bigramCount; i += 1) {
      const bigram = phrase.slice(i, i + 2)
      if (bigram !== phrase) {
        fieldTf.set(bigram, (fieldTf.get(bigram) ?? 0) + weight)
      }
    }
    added += weight * Math.max(1, bigramCount)
  }

  return added
}

export function buildCatalogBm25Index(
  entries: readonly CatalogCapabilityEntry[],
  cacheKey?: readonly CatalogCapabilityEntry[]
): CatalogBm25Index {
  const key = cacheKey ?? entries
  const cached = indexCache.get(key)
  if (cached && cached.docCount === entries.length) return cached

  const postings = new Map<string, Map<number, number>>()
  const docLengths: number[] = []
  let totalLength = 0

  for (let docIdx = 0; docIdx < entries.length; docIdx += 1) {
    const entry = entries[docIdx]!
    const fieldTf = new Map<string, number>()
    let docLen = 0
    docLen += addFieldTokens(entry.ref.id, WEIGHT_ID, fieldTf)
    docLen += addFieldTokens(entry.title, WEIGHT_TITLE_OR_ALIAS, fieldTf)
    for (const alias of entry.aliases ?? []) {
      docLen += addFieldTokens(alias, WEIGHT_TITLE_OR_ALIAS, fieldTf)
    }
    docLen += addFieldTokens(entry.summary, WEIGHT_SUMMARY_OR_TAG, fieldTf)
    for (const tag of entry.tags ?? []) {
      docLen += addFieldTokens(tag, WEIGHT_SUMMARY_OR_TAG, fieldTf)
    }

    docLengths.push(docLen)
    totalLength += docLen

    for (const [token, tf] of fieldTf.entries()) {
      let posting = postings.get(token)
      if (!posting) {
        posting = new Map<number, number>()
        postings.set(token, posting)
      }
      posting.set(docIdx, tf)
    }
  }

  const index: CatalogBm25Index = {
    docCount: entries.length,
    avgDocLength: entries.length > 0 ? Math.max(1, totalLength / entries.length) : 1,
    docLengths,
    postings
  }
  indexCache.set(key, index)
  return index
}

export function bm25TermScore(index: CatalogBm25Index, docIdx: number, term: string): number {
  const posting = index.postings.get(term)
  if (!posting) return 0
  const tf = posting.get(docIdx) ?? 0
  if (tf <= 0) return 0
  const df = posting.size
  const rawIdf = Math.log(1 + (index.docCount - df + 0.5) / (df + 0.5))
  const idf = df === 1 ? Math.max(Math.LN2, rawIdf) : rawIdf
  const dl = index.docLengths[docIdx] ?? 1
  const tfNorm =
    (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / index.avgDocLength))
  return idf * tfNorm * BM25_SCALE
}

const dedupedCatalogCache = new WeakMap<
  readonly CatalogCapabilityEntry[],
  {
    length: number
    deduped: Map<string, CatalogCapabilityEntry>
    uniqueCatalog: readonly CatalogCapabilityEntry[]
  }
>()

export function getDedupedCatalog(
  catalog: readonly CatalogCapabilityEntry[],
  canonicalKeyFn: (ref: CatalogCapabilityEntry['ref']) => string
): {
  deduped: Map<string, CatalogCapabilityEntry>
  uniqueCatalog: readonly CatalogCapabilityEntry[]
} {
  const cached = dedupedCatalogCache.get(catalog)
  if (cached && cached.length === catalog.length) return cached
  const deduped = new Map<string, CatalogCapabilityEntry>()
  for (const entry of catalog) {
    const key = canonicalKeyFn(entry.ref)
    if (!deduped.has(key)) deduped.set(key, entry)
  }
  const result = { length: catalog.length, deduped, uniqueCatalog: [...deduped.values()] }
  dedupedCatalogCache.set(catalog, result)
  return result
}

export function selectBm25CandidateDocIdxs(
  index: CatalogBm25Index,
  directTokens: readonly string[],
  synonymGroups: readonly (readonly string[])[]
): Set<number> {
  const hitSet = new Set<number>()
  const collect = (tok: string): void => {
    const posting = index.postings.get(tok)
    if (posting) for (const idx of posting.keys()) hitSet.add(idx)
  }
  for (const tok of directTokens) collect(tok)
  for (const group of synonymGroups) for (const tok of group) collect(tok)
  return hitSet
}
