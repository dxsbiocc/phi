import type { ResourceIconRef } from '../../../../../shared/resourceIconTypes'
import type {
  InstalledPackageView,
  PackageRegistryEntryView,
  PackageRegistryView
} from '../../../../../shared/packageManagerTypes'
import { isLegacyPackageRegistry } from '../../../../../shared/packageSourceIds'
import type { WrapperCompositionCatalogItem } from '../../../../../shared/wrapperCompositionManifestTypes'
import { isManagedWrapper, wrapperFamilyName, wrapperPackageKey } from './wrapperFamily'
import { parseWrapperCompositionId, wrapperTierCategory } from './wrapperView'
import {
  resourceCategoryLabel,
  resourceCategorySearchTerms,
  resourceSourceSearchTerms,
  resourceUi
} from '../../../lib/resourceUi'
import { wrapperCopy } from './wrapperCopy'
import type { CatalogBrowseGroup } from '../../../components/catalog/CatalogBrowseLayout'
import { catalogPackages } from '../../../lib/contentCatalog'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'

export interface WrapperCatalogChoice {
  id: string
  title: string
  summary: string
  metadata: string
  category: string
  version?: string
  cached?: WrapperCompositionCatalogItem
  registryEntry?: PackageRegistryEntryView
  registryPath?: string
  installed: boolean
  selected: boolean
  enabled: boolean
}

interface PreparedWrapperCatalogIndex {
  all: BigramPostingCorpus<WrapperCatalogChoice>
  byGroup: Map<string, BigramPostingCorpus<WrapperCatalogChoice>>
}

const preparedWrapperCatalogCache = new WeakMap<
  readonly WrapperCatalogChoice[],
  PreparedWrapperCatalogIndex
>()

function buildPreparedWrapperCatalogIndex(
  choices: readonly WrapperCatalogChoice[]
): PreparedWrapperCatalogIndex {
  const categoryTermsCache = new Map<string, string>()
  const sourceTermsCache = new Map<string, string>()
  const haystacksByChoice = new WeakMap<WrapperCatalogChoice, string>()
  const groupBuckets = new Map<string, WrapperCatalogChoice[]>()

  const buildHaystack = (entry: WrapperCatalogChoice): string => {
    const existing = haystacksByChoice.get(entry)
    if (existing !== undefined) return existing
    let catTerms = categoryTermsCache.get(entry.category)
    if (catTerms === undefined) {
      catTerms = resourceCategorySearchTerms(entry.category).join('\n').toLowerCase()
      categoryTermsCache.set(entry.category, catTerms)
    }
    let srcTerms = sourceTermsCache.get(entry.metadata)
    if (srcTerms === undefined) {
      srcTerms = resourceSourceSearchTerms(entry.metadata).join('\n').toLowerCase()
      sourceTermsCache.set(entry.metadata, srcTerms)
    }
    const haystack =
      `${entry.id}\n${entry.title}\n${entry.summary}\n${entry.metadata}\n${entry.category}\n${entry.version ?? ''}\n${srcTerms}\n${catTerms}`.toLowerCase()
    haystacksByChoice.set(entry, haystack)
    return haystack
  }

  for (let i = 0; i < choices.length; i += 1) {
    const entry = choices[i]
    const groupKey = `category:${entry.category}`
    let list = groupBuckets.get(groupKey)
    if (!list) {
      list = []
      groupBuckets.set(groupKey, list)
    }
    list.push(entry)
  }

  const all = buildBigramPostingCorpus(choices, buildHaystack)
  const byGroup = new Map<string, BigramPostingCorpus<WrapperCatalogChoice>>()
  for (const [groupKey, list] of groupBuckets) {
    byGroup.set(groupKey, buildBigramPostingCorpus(list, buildHaystack))
  }

  return { all, byGroup }
}

function getPreparedWrapperCatalogIndex(
  choices: readonly WrapperCatalogChoice[]
): PreparedWrapperCatalogIndex {
  let cached = preparedWrapperCatalogCache.get(choices)
  if (!cached || cached.all.items.length !== choices.length) {
    cached = buildPreparedWrapperCatalogIndex(choices)
    preparedWrapperCatalogCache.set(choices, cached)
  }
  return cached
}

/** One choice per package: several wrappers supplied by it share the same switch. */
export function wrapperCatalogChoices(
  catalog: readonly WrapperCompositionCatalogItem[],
  registries: readonly PackageRegistryView[],
  installedPackages: readonly InstalledPackageView[] = []
): WrapperCatalogChoice[] {
  const choices = new Map<string, WrapperCatalogChoice>()
  const installed = new Map(
    installedPackages.filter((entry) => entry.type === 'wrapper').map((entry) => [entry.id, entry])
  )
  for (const entry of catalog) {
    const id = wrapperPackageKey(entry)
    if (choices.has(id)) continue
    const { provider, tier, name } = parseWrapperCompositionId(entry.id)
    choices.set(id, {
      id,
      title: isManagedWrapper(entry) ? wrapperFamilyName(id) : name || entry.name,
      summary: entry.summary,
      metadata: provider,
      category: provider === 'custom' ? '自定义' : wrapperTierCategory(tier) || '其他',
      version: installed.get(id)?.version,
      cached: entry,
      installed: entry.packageSelected !== false,
      selected: entry.packageSelected !== false,
      enabled: entry.packageEnabled !== false
    })
  }
  for (const { entry, registry } of catalogPackages(registries, 'wrapper')) {
    const category = entry.category?.trim()
    const cached = choices.get(entry.id)
    if (cached) {
      if (category) cached.category = wrapperTierCategory(category)
      cached.registryEntry = entry
      cached.registryPath = registry.dir
      if (!cached.installed) {
        cached.title = wrapperFamilyName(entry.id)
        cached.summary = entry.summary
        cached.metadata = registry.label ?? registry.id
        cached.version = entry.version
      }
      continue
    }
    const existing = installed.get(entry.id)
    const selected = Boolean(existing && !isLegacyPackageRegistry(existing.registry))
    choices.set(entry.id, {
      id: entry.id,
      title: wrapperFamilyName(entry.id),
      summary: entry.summary,
      metadata: registry.label ?? registry.id,
      version: selected ? existing?.version : entry.version,
      category: category
        ? wrapperTierCategory(category)
        : wrapperTierCategory(parseWrapperCompositionId(entry.id).tier) || '其他',
      registryEntry: entry,
      registryPath: registry.dir,
      installed: selected,
      selected,
      enabled: selected && existing?.enabled !== false
    })
  }
  return [...choices.values()].sort((left, right) => left.title.localeCompare(right.title))
}

/** Only a catalog install puts the package on disk; a leftover legacy payload is replaced. */
export function wrapperChoiceNeedsRegistryInstall(choice: WrapperCatalogChoice): boolean {
  return !choice.installed
}

/** The catalog's own logo wins; the installed copy's icon (possibly a generated one) is next. */
export function wrapperChoiceIcon(choice: WrapperCatalogChoice): ResourceIconRef | undefined {
  return choice.registryEntry?.icon ?? choice.cached?.icon
}

export interface WrapperChoiceAction {
  label: typeof resourceUi.install | typeof wrapperCopy.add | typeof resourceUi.uninstall
  /** `add` brings the package into use, `remove` takes a chosen package out again. */
  kind: 'add' | 'remove'
}

/** One action per choice: a chosen package offers removal, anything else offers adding. */
export function wrapperChoiceAction(choice: WrapperCatalogChoice): WrapperChoiceAction {
  if (choice.selected) return { label: resourceUi.uninstall, kind: 'remove' }
  return { label: choice.installed ? wrapperCopy.add : resourceUi.install, kind: 'add' }
}

export function filterWrapperCatalogChoices(
  choices: readonly WrapperCatalogChoice[],
  query: string,
  groupId = 'all'
): WrapperCatalogChoice[] {
  if (choices.length === 0) return []
  const index = getPreparedWrapperCatalogIndex(choices)
  const normalized = query.trim().toLowerCase()

  if (groupId !== 'all') {
    const bucket = index.byGroup.get(groupId)
    return bucket ? queryBigramPostingCorpus(bucket, normalized) : []
  }
  return queryBigramPostingCorpus(index.all, normalized)
}

export function wrapperCatalogGroups(
  choices: readonly WrapperCatalogChoice[]
): CatalogBrowseGroup[] {
  const counts = new Map<string, number>()
  for (const choice of choices) counts.set(choice.category, (counts.get(choice.category) ?? 0) + 1)
  const order = ['工作流', '子流程', '模块', '自定义', '其他']
  const rank = (label: string): number => {
    const index = order.indexOf(label)
    return index < 0 ? order.length : index
  }
  return [
    { id: 'all', label: wrapperCopy.allWrappers, count: choices.length },
    ...[...counts]
      .sort(([left], [right]) => rank(left) - rank(right) || left.localeCompare(right))
      .map(([label, count]) => ({
        id: `category:${label}`,
        label: resourceCategoryLabel(label),
        count
      }))
  ]
}

/** Registry fallback intentionally stays flat; website grouping is never reconstructed locally. */
export function flatWrapperCatalogGroups(
  choices: readonly WrapperCatalogChoice[]
): CatalogBrowseGroup[] {
  return [{ id: 'all', label: wrapperCopy.allWrappers, count: choices.length }]
}
