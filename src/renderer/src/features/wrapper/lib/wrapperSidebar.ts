import type {
  WrapperCompositionCatalogItem,
  WrapperCompositionManifest
} from '../../../../../shared/wrapperCompositionManifestTypes'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import { getUiLanguage } from '../../../lib/i18n'
import { resourceCategorySearchTerms } from '../../../lib/resourceUi'
import { parseWrapperCompositionId, wrapperTierCategory } from './wrapperView'

/** Installed and chosen packages make up the sidebar; the catalog stays in Discover. */
export function selectedWrappers(
  catalog: readonly WrapperCompositionCatalogItem[]
): WrapperCompositionCatalogItem[] {
  return catalog.filter((entry) => entry.packageSelected !== false)
}

interface CachedWrapperCorpus {
  readonly language: string
  readonly snapshot: readonly WrapperCompositionManifest[]
  readonly corpus: BigramPostingCorpus<WrapperCompositionManifest>
}

const WRAPPER_CORPUS_CACHE = new WeakMap<
  readonly WrapperCompositionManifest[],
  CachedWrapperCorpus
>()

function sameElementRefs<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function buildWrapperHaystack(entry: WrapperCompositionManifest): string {
  const { provider, tier, name } = parseWrapperCompositionId(entry.id)
  const category = wrapperTierCategory(tier)
  return [
    entry.id,
    entry.name,
    entry.summary,
    provider,
    tier,
    name,
    category,
    ...resourceCategorySearchTerms(category)
  ]
    .join('\n')
    .toLowerCase()
}

function getWrapperCorpus<T extends WrapperCompositionManifest>(
  catalog: readonly T[]
): BigramPostingCorpus<T> {
  const language = getUiLanguage()
  const hit = WRAPPER_CORPUS_CACHE.get(catalog)
  if (hit && hit.language === language && sameElementRefs(hit.snapshot, catalog)) {
    return hit.corpus as BigramPostingCorpus<T>
  }
  const corpus = buildBigramPostingCorpus(catalog, buildWrapperHaystack)
  WRAPPER_CORPUS_CACHE.set(catalog, {
    language,
    snapshot: catalog.slice(),
    corpus: corpus as BigramPostingCorpus<WrapperCompositionManifest>
  })
  return corpus
}

export function filterWrappers<T extends WrapperCompositionManifest>(
  catalog: readonly T[],
  query: string
): T[] {
  const normalizedQuery = query.trim().toLowerCase()
  if (!normalizedQuery) return [...catalog]
  return queryBigramPostingCorpus(getWrapperCorpus(catalog), normalizedQuery)
}

export function visibleWrapperTier(
  groups: readonly { tier: string }[],
  expandedTier: string | null,
  query: string
): string | null {
  if (groups.some((group) => group.tier === expandedTier)) return expandedTier
  return query.trim() ? (groups[0]?.tier ?? null) : expandedTier
}
