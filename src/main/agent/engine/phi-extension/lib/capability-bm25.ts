/**
 * Pure, dependency-free BM25F inverted index for task-scoped capability retrieval.
 *
 * Uses Robertson–Sparck Jones IDF and BM25 document-length normalization (k1=1.2,
 * b=0.75) over structured capability fields (`id`, `title`/`aliases`, `summary`/`tags`)
 * so high-frequency corpus terms are automatically down-weighted by corpus statistics
 * instead of brittle hand-tuned score bonuses.
 */

import { bm25TermFrequencyScore, cjkBigrams, type Bm25InvertedIndex } from './bm25-core'
import type { CatalogCapabilityEntry } from './capability-discovery-types'
import { joinHyphenatedCompoundToken } from './capability-text-utils'

const BM25_SCALE = 10

const WEIGHT_ID = 3
const WEIGHT_TITLE_OR_ALIAS = 2
const WEIGHT_SUMMARY_OR_TAG = 1

export type CatalogBm25Index = Bm25InvertedIndex

const indexCache = new WeakMap<readonly CatalogCapabilityEntry[], CatalogBm25Index>()

function addAsciiCompoundSubtokens(
  token: string,
  weight: number,
  fieldTf: Map<string, number>
): number {
  const rawSegs = token.split(/[/_.-]+/u).filter((seg) => seg.length > 0)
  const joined = joinHyphenatedCompoundToken(token, rawSegs)
  if (joined) {
    fieldTf.set(joined, (fieldTf.get(joined) ?? 0) + weight)
  }
  const segs = rawSegs.filter((seg) => seg.length >= 2 && seg !== token)
  for (const seg of segs) {
    fieldTf.set(seg, (fieldTf.get(seg) ?? 0) + weight)
  }
  return weight * Math.max(1, segs.length)
}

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
    added += /[/_.-]/u.test(token) ? addAsciiCompoundSubtokens(token, weight, fieldTf) : weight
  }

  for (const match of lower.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const phrase = match[0]
    fieldTf.set(phrase, (fieldTf.get(phrase) ?? 0) + weight)
    const grams = cjkBigrams(phrase)
    for (const bigram of grams) {
      if (bigram !== phrase) {
        fieldTf.set(bigram, (fieldTf.get(bigram) ?? 0) + weight)
      }
    }
    added += weight * Math.max(1, grams.length)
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
  return bm25TermFrequencyScore(index, docIdx, term, Math.LN2) * BM25_SCALE
}

const preparedCatalogCache = new WeakMap<
  readonly CatalogCapabilityEntry[],
  {
    length: number
    deduped: Map<string, CatalogCapabilityEntry>
    uniqueCatalog: CatalogCapabilityEntry[]
    canonicalKeys: string[]
  }
>()

export function getPreparedCatalog(
  catalog: readonly CatalogCapabilityEntry[],
  canonicalKeyFn: (ref: CatalogCapabilityEntry['ref']) => string
): {
  deduped: Map<string, CatalogCapabilityEntry>
  uniqueCatalog: CatalogCapabilityEntry[]
  canonicalKeys: string[]
} {
  const cached = preparedCatalogCache.get(catalog)
  if (cached && cached.length === catalog.length) return cached
  const deduped = new Map<string, CatalogCapabilityEntry>()
  const canonicalKeys: string[] = []
  for (const entry of catalog) {
    const key = canonicalKeyFn(entry.ref)
    if (!deduped.has(key)) {
      deduped.set(key, entry)
      canonicalKeys.push(key)
    }
  }
  const prepared = {
    length: catalog.length,
    deduped,
    uniqueCatalog: [...deduped.values()],
    canonicalKeys
  }
  preparedCatalogCache.set(catalog, prepared)
  return prepared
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
