import { resourceCategorySearchTerms, resourceSourceSearchTerms } from '../../../lib/resourceUi'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import type {
  PackageRegistryEntryView,
  PackageTrust,
  PackageUpdateView
} from '../../../../../shared/packageManagerTypes'
import type { PhiPluginDisplayItem } from '../hooks/usePhiPlugins'
import { isSemanticUpgrade, phiPluginDisplayTitle, phiPluginDistributionLabel } from './phiPlugins'

export type PhiPluginCatalogEntry = PackageRegistryEntryView & {
  registryPath: string
  registryLabel?: string
  trust: PackageTrust
}

export type PhiPluginCatalogAction = 'install' | 'update' | 'installed'

export type PhiPluginCatalogItem = Pick<
  PhiPluginDisplayItem,
  'id' | 'title' | 'summary' | 'version' | 'icon' | 'trust'
> & {
  category: string
  source?: string
  entry?: PhiPluginCatalogEntry
}

interface PreparedPhiPluginCatalogIndex {
  all: BigramPostingCorpus<PhiPluginCatalogItem>
  byCategory: Map<string, BigramPostingCorpus<PhiPluginCatalogItem>>
}

const preparedPluginCatalogCache = new WeakMap<
  readonly PhiPluginCatalogItem[],
  PreparedPhiPluginCatalogIndex
>()

const pluginUpdateIdsCache = new WeakMap<readonly PackageUpdateView[], Set<string>>()

function buildPreparedPluginCatalogIndex(
  items: readonly PhiPluginCatalogItem[]
): PreparedPhiPluginCatalogIndex {
  const categoryTermsCache = new Map<string, string>()
  const sourceTermsCache = new Map<string, string>()
  const haystacksByItem = new WeakMap<PhiPluginCatalogItem, string>()
  const categoryBuckets = new Map<string, PhiPluginCatalogItem[]>()

  const buildHaystack = (item: PhiPluginCatalogItem): string => {
    const existing = haystacksByItem.get(item)
    if (existing !== undefined) return existing
    let catTerms = categoryTermsCache.get(item.category)
    if (catTerms === undefined) {
      catTerms = resourceCategorySearchTerms(item.category).join('\n').toLowerCase()
      categoryTermsCache.set(item.category, catTerms)
    }
    const sourceKey = item.source ?? ''
    let srcTerms = sourceTermsCache.get(sourceKey)
    if (srcTerms === undefined) {
      srcTerms = resourceSourceSearchTerms(sourceKey).join('\n').toLowerCase()
      sourceTermsCache.set(sourceKey, srcTerms)
    }
    const haystack =
      `${item.title}\n${item.id}\n${item.version}\n${item.summary}\n${catTerms}\n${srcTerms}`.toLowerCase()
    haystacksByItem.set(item, haystack)
    return haystack
  }

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    let list = categoryBuckets.get(item.category)
    if (!list) {
      list = []
      categoryBuckets.set(item.category, list)
    }
    list.push(item)
  }

  const all = buildBigramPostingCorpus(items, buildHaystack)
  const byCategory = new Map<string, BigramPostingCorpus<PhiPluginCatalogItem>>()
  for (const [category, list] of categoryBuckets) {
    byCategory.set(category, buildBigramPostingCorpus(list, buildHaystack))
  }

  return { all, byCategory }
}

function getPreparedPluginCatalogIndex(
  items: readonly PhiPluginCatalogItem[]
): PreparedPhiPluginCatalogIndex {
  let cached = preparedPluginCatalogCache.get(items)
  if (!cached || cached.all.items.length !== items.length) {
    cached = buildPreparedPluginCatalogIndex(items)
    preparedPluginCatalogCache.set(items, cached)
  }
  return cached
}

function getPluginUpdateIds(updates: readonly PackageUpdateView[]): Set<string> {
  let cached = pluginUpdateIdsCache.get(updates)
  if (!cached) {
    cached = new Set<string>()
    for (let i = 0; i < updates.length; i += 1) {
      if (updates[i].type === 'plugin') cached.add(updates[i].id)
    }
    pluginUpdateIdsCache.set(updates, cached)
  }
  return cached
}

export function buildPhiPluginCatalog(
  plugins: readonly PhiPluginDisplayItem[],
  entries: readonly PhiPluginCatalogEntry[]
): PhiPluginCatalogItem[] {
  const installed = new Map<string, PhiPluginDisplayItem>()
  for (const plugin of plugins) {
    const current = installed.get(plugin.id)
    if (!current || isSemanticUpgrade(current.version, plugin.version)) {
      installed.set(plugin.id, plugin)
    }
  }
  const available = new Map<string, PhiPluginCatalogEntry>()
  for (const entry of entries) {
    const current = available.get(entry.id)
    if (!current || isSemanticUpgrade(current.version, entry.version)) {
      available.set(entry.id, entry)
    }
  }
  const items: PhiPluginCatalogItem[] = [...available.values()].map((entry) => ({
    id: entry.id,
    title: phiPluginDisplayTitle(entry),
    summary: entry.summary,
    version: entry.version,
    icon: entry.icon ?? installed.get(entry.id)?.icon,
    trust: entry.trust,
    category: entry.category?.trim() || '其他',
    source: entry.registryLabel,
    entry
  }))
  for (const plugin of installed.values()) {
    if (available.has(plugin.id)) continue
    items.push({
      id: plugin.id,
      title: phiPluginDisplayTitle(plugin),
      summary: plugin.summary,
      version: plugin.version,
      icon: plugin.icon,
      trust: plugin.trust,
      category: '其他',
      source: phiPluginDistributionLabel(plugin.distribution)
    })
  }
  return items
}

export function filterPhiPluginCatalog(
  items: readonly PhiPluginCatalogItem[],
  category: string,
  query: string
): PhiPluginCatalogItem[] {
  if (items.length === 0) return []
  const index = getPreparedPluginCatalogIndex(items)
  const normalizedQuery = query.trim().toLowerCase()

  if (category !== 'all') {
    const bucket = index.byCategory.get(category)
    return bucket ? queryBigramPostingCorpus(bucket, normalizedQuery) : []
  }
  return queryBigramPostingCorpus(index.all, normalizedQuery)
}

export function phiPluginCatalogAction(
  entry: PhiPluginCatalogEntry,
  installedIds: ReadonlySet<string>,
  updates: readonly PackageUpdateView[]
): PhiPluginCatalogAction {
  if (updates.length > 0 && getPluginUpdateIds(updates).has(entry.id)) return 'update'
  return installedIds.has(entry.id) ? 'installed' : 'install'
}
