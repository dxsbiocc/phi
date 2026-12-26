import {
  buildBigramPostingCorpus,
  computeAsciiSearchMask,
  selectNarrowestPosting,
  type BigramPostingCorpus
} from '../../lib/fastSubstringFilter'
import type { ModelOption } from '../../types'

interface CachedModelQueryResult {
  readonly grouped: Array<[string, ModelOption[]]>
  readonly firstProviderId: string | null
}

export interface PreparedModelCatalog {
  readonly corpus: BigramPostingCorpus<ModelOption>
  readonly allGrouped: Array<[string, ModelOption[]]>
  readonly providerIds: readonly string[]
  readonly modelProviderSlot: Int32Array
  readonly queryCache: Map<string, CachedModelQueryResult>
}

const MAX_MODEL_QUERY_CACHE = 32
const EMPTY_GROUPED: Array<[string, ModelOption[]]> = []
const EMPTY_QUERY_RESULT: CachedModelQueryResult = {
  grouped: EMPTY_GROUPED,
  firstProviderId: null
}
const preparedModelCatalogCache = new WeakMap<readonly ModelOption[], PreparedModelCatalog>()

export function getPreparedModelCatalog(models: readonly ModelOption[]): PreparedModelCatalog {
  let cached = preparedModelCatalogCache.get(models)
  if (!cached || cached.corpus.items.length !== models.length) {
    const byProvider = new Map<string, ModelOption[]>()
    const providerIndexById = new Map<string, number>()
    const providerIds: string[] = []
    const modelProviderSlot = new Int32Array(models.length)

    for (let i = 0; i < models.length; i += 1) {
      const option = models[i]
      let slot = providerIndexById.get(option.providerId)
      if (slot === undefined) {
        slot = providerIds.length
        providerIds.push(option.providerId)
        providerIndexById.set(option.providerId, slot)
        byProvider.set(option.providerId, [option])
      } else {
        byProvider.get(option.providerId)!.push(option)
      }
      modelProviderSlot[i] = slot
    }
    const corpus = buildBigramPostingCorpus(models, (option) =>
      `${option.name}\n${option.providerId}\n${option.modelId}`.toLowerCase()
    )
    cached = {
      corpus,
      allGrouped: [...byProvider.entries()],
      providerIds,
      modelProviderSlot,
      queryCache: new Map()
    }
    preparedModelCatalogCache.set(models, cached)
  }
  return cached
}

function resolveModelQuery(
  prepared: PreparedModelCatalog,
  normalizedQuery: string
): CachedModelQueryResult {
  const cached = prepared.queryCache.get(normalizedQuery)
  if (cached !== undefined) return cached

  const { corpus, providerIds, modelProviderSlot } = prepared
  const candidates = selectNarrowestPosting(corpus, normalizedQuery)
  if (!candidates || candidates.length === 0) {
    rememberModelQuery(prepared.queryCache, normalizedQuery, EMPTY_QUERY_RESULT)
    return EMPTY_QUERY_RESULT
  }

  const { items, haystacks, asciiMasks } = corpus
  const needleMask = computeAsciiSearchMask(normalizedQuery)
  let buckets: Array<ModelOption[] | undefined> | null = null
  const groupOrder: number[] = []
  let firstProviderId: string | null = null

  for (let k = 0; k < candidates.length; k += 1) {
    const modelIdx = candidates[k]
    if ((asciiMasks[modelIdx] & needleMask) !== needleMask) continue
    if (!haystacks[modelIdx].includes(normalizedQuery)) continue

    const item = items[modelIdx]
    if (firstProviderId === null) firstProviderId = item.providerId

    buckets ??= new Array<ModelOption[] | undefined>(providerIds.length)
    const slot = modelProviderSlot[modelIdx]
    let bucket = buckets[slot]
    if (!bucket) {
      bucket = []
      buckets[slot] = bucket
      groupOrder.push(slot)
    }
    bucket.push(item)
  }

  if (firstProviderId === null || !buckets) {
    rememberModelQuery(prepared.queryCache, normalizedQuery, EMPTY_QUERY_RESULT)
    return EMPTY_QUERY_RESULT
  }

  const grouped = new Array<[string, ModelOption[]]>(groupOrder.length)
  for (let g = 0; g < groupOrder.length; g += 1) {
    const slot = groupOrder[g]
    grouped[g] = [providerIds[slot], buckets[slot]!]
  }

  const result: CachedModelQueryResult = { grouped, firstProviderId }
  rememberModelQuery(prepared.queryCache, normalizedQuery, result)
  return result
}

function rememberModelQuery(
  cache: Map<string, CachedModelQueryResult>,
  key: string,
  value: CachedModelQueryResult
): void {
  if (cache.size >= MAX_MODEL_QUERY_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

export function groupModelsForQuery(
  models: readonly ModelOption[],
  rawQuery: string
): Array<[string, ModelOption[]]> {
  if (models.length === 0) return EMPTY_GROUPED
  const prepared = getPreparedModelCatalog(models)
  const normalizedQuery = rawQuery.trim().toLowerCase()
  if (!normalizedQuery) return prepared.allGrouped
  return resolveModelQuery(prepared, normalizedQuery).grouped
}

export function firstMatchingModelProviderId(
  models: readonly ModelOption[],
  rawQuery: string,
  defaultProviderId: string | null
): string | null {
  const normalizedQuery = rawQuery.trim().toLowerCase()
  if (!normalizedQuery) return defaultProviderId
  if (models.length === 0) return null
  const prepared = getPreparedModelCatalog(models)
  return resolveModelQuery(prepared, normalizedQuery).firstProviderId
}
