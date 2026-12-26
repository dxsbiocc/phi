import { getUiLocale } from '../../../lib/i18n'
import {
  resourceCategoryLabel,
  resourceCategorySearchTerms,
  resourceSourceSearchTerms
} from '../../../lib/resourceUi'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import { skillCopy } from './skillCopy'
import type {
  CatalogSkillGroup,
  PackageRegistryEntryView,
  PackageRegistryView
} from '../../../../../shared/packageManagerTypes'
import { CATALOG_DEFAULT_PAGE_SIZE } from '../../../components/catalog/catalogPaging'
import { catalogPackages } from '../../../lib/contentCatalog'
import type { SkillSummary } from '../../../types'
import type {
  PhiSkillCatalogGroup,
  PhiSkillCatalogItem
} from '../../../../../shared/phiWebsiteCatalogTypes'

export type SkillCatalogPackage = PackageRegistryEntryView & {
  registryDir?: string
  registryLabel?: string
}

export type SkillCatalogItem = { kind: 'package'; groupId: string; entry: SkillCatalogPackage }

export interface SkillCatalogGroup {
  id: string
  label: string
  count: number
}

interface PreparedSkillCatalogIndex {
  all: BigramPostingCorpus<SkillCatalogItem>
  byGroup: Map<string, BigramPostingCorpus<SkillCatalogItem>>
}

const packageByIdCache = new WeakMap<
  readonly SkillCatalogPackage[],
  Map<string, SkillCatalogPackage>
>()

const preparedSkillCatalogCache = new WeakMap<
  readonly SkillCatalogItem[],
  Map<string, PreparedSkillCatalogIndex>
>()

function getSkillPackageMap(
  packages: readonly SkillCatalogPackage[]
): Map<string, SkillCatalogPackage> {
  let map = packageByIdCache.get(packages)
  if (!map) {
    map = new Map<string, SkillCatalogPackage>()
    for (let i = 0; i < packages.length; i += 1) {
      const pkg = packages[i]
      if (!map.has(pkg.id)) map.set(pkg.id, pkg)
    }
    packageByIdCache.set(packages, map)
  }
  return map
}

/** Website purpose groups are presentation data: keep their declared order and labels unchanged. */
export function officialSkillCatalogGroups(
  groups: readonly PhiSkillCatalogGroup[]
): SkillCatalogGroup[] {
  return groups.map(({ id, label, count }) => ({ id, label, count }))
}

/** Registry fallback deliberately has no locally inferred purpose groups. */
export function fallbackSkillCatalogGroups(count: number): SkillCatalogGroup[] {
  return [{ id: 'all', label: skillCopy.allSkills, count }]
}

export function resolveSkillCatalogGroupId(
  groups: readonly Pick<SkillCatalogGroup, 'id'>[],
  requested: string
): string {
  return groups.some(({ id }) => id === requested) ? requested : (groups[0]?.id ?? 'all')
}

/** Browse metadata never becomes installation metadata; only an exact registry id match can install. */
export function registryPackageForOfficialSkill(
  item: Pick<PhiSkillCatalogItem, 'id'>,
  packages: readonly SkillCatalogPackage[]
): SkillCatalogPackage | undefined {
  if (packages.length === 0) return undefined
  return getSkillPackageMap(packages).get(item.id)
}

export function knownSkillCatalogPackages(
  registries: readonly (PackageRegistryView | null)[]
): Array<SkillCatalogPackage & { registryDir: string }> {
  return catalogPackages(registries, 'skill').map(({ entry, registry }) => ({
    ...entry,
    registryDir: registry.dir,
    registryLabel: registry.label ?? registry.id
  }))
}

function packageCategory(entry: SkillCatalogPackage): string {
  // Keep the legacy fallback selection ID; translate only its displayed label.
  return entry.groupLabel?.trim() || entry.category?.trim() || '软件包'
}

export function skillCatalogItems(packages: readonly SkillCatalogPackage[]): SkillCatalogItem[] {
  return packages.map((entry): SkillCatalogItem => ({
    kind: 'package',
    groupId: entry.group ? `group:${entry.group}` : `category:${packageCategory(entry)}`,
    entry
  }))
}

export function skillCatalogGroups(
  items: readonly SkillCatalogItem[],
  definitions: readonly CatalogSkillGroup[] = []
): SkillCatalogGroup[] {
  const categories = new Map<string, SkillCatalogGroup>()
  const order = new Map<string, number>()
  for (const item of items) {
    if (item.entry.groupOrder !== undefined) order.set(item.groupId, item.entry.groupOrder)
    const current = categories.get(item.groupId)
    if (current) current.count += 1
    else
      categories.set(item.groupId, {
        id: item.groupId,
        label: resourceCategoryLabel(packageCategory(item.entry)),
        count: 1
      })
  }
  const declared = definitions
    .filter((group) => group.id !== 'all')
    .map((group) => {
      const id = `group:${group.id}`
      const count = categories.get(id)?.count ?? 0
      categories.delete(id)
      return { id, label: resourceCategoryLabel(group.label), count }
    })
  return [
    {
      id: 'all',
      label: resourceCategoryLabel(
        definitions.find((group) => group.id === 'all')?.label ?? skillCopy.allSkills
      ),
      count: items.length
    },
    ...declared,
    ...[...categories.values()].sort(
      (left, right) =>
        (order.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
          (order.get(right.id) ?? Number.MAX_SAFE_INTEGER) ||
        left.label.localeCompare(right.label, getUiLocale())
    )
  ]
}

function buildPreparedSkillCatalogIndex(
  items: readonly SkillCatalogItem[],
  locale: string
): PreparedSkillCatalogIndex {
  const fallbackSource = skillCopy.packagesGroup
  const categoryTermsCache = new Map<string, string>()
  const sourceTermsCache = new Map<string, string>()
  const haystacksByItem = new WeakMap<SkillCatalogItem, string>()
  const groupBuckets = new Map<string, SkillCatalogItem[]>()

  const buildHaystack = (item: SkillCatalogItem): string => {
    const existing = haystacksByItem.get(item)
    if (existing !== undefined) return existing
    const category = packageCategory(item.entry)
    let catTerms = categoryTermsCache.get(category)
    if (catTerms === undefined) {
      catTerms = resourceCategorySearchTerms(category).join('\n').toLocaleLowerCase(locale)
      categoryTermsCache.set(category, catTerms)
    }
    const sourceKey = item.entry.registryLabel ?? fallbackSource
    let srcTerms = sourceTermsCache.get(sourceKey)
    if (srcTerms === undefined) {
      srcTerms = resourceSourceSearchTerms(sourceKey).join('\n').toLocaleLowerCase(locale)
      sourceTermsCache.set(sourceKey, srcTerms)
    }
    const haystack =
      `${item.entry.id}\n${item.entry.title ?? ''}\n${item.entry.summary ?? ''}\n${item.entry.group ?? ''}\n${catTerms}\n${srcTerms}`.toLocaleLowerCase(
        locale
      )
    haystacksByItem.set(item, haystack)
    return haystack
  }

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    let list = groupBuckets.get(item.groupId)
    if (!list) {
      list = []
      groupBuckets.set(item.groupId, list)
    }
    list.push(item)
  }

  const all = buildBigramPostingCorpus(items, buildHaystack)
  const byGroup = new Map<string, BigramPostingCorpus<SkillCatalogItem>>()
  for (const [groupId, list] of groupBuckets) {
    byGroup.set(groupId, buildBigramPostingCorpus(list, buildHaystack))
  }

  return { all, byGroup }
}

function getPreparedSkillCatalogIndex(
  items: readonly SkillCatalogItem[],
  locale: string
): PreparedSkillCatalogIndex {
  let byLocale = preparedSkillCatalogCache.get(items)
  if (!byLocale) {
    byLocale = new Map<string, PreparedSkillCatalogIndex>()
    preparedSkillCatalogCache.set(items, byLocale)
  }
  let index = byLocale.get(locale)
  if (!index || index.all.items.length !== items.length) {
    index = buildPreparedSkillCatalogIndex(items, locale)
    byLocale.set(locale, index)
  }
  return index
}

export function filterSkillCatalogItems(
  items: readonly SkillCatalogItem[],
  groupId: string,
  query: string
): SkillCatalogItem[] {
  if (items.length === 0) return []
  const locale = getUiLocale()
  const index = getPreparedSkillCatalogIndex(items, locale)
  const needle = query.trim().toLocaleLowerCase(locale)

  if (groupId !== 'all') {
    const bucket = index.byGroup.get(groupId)
    return bucket ? queryBigramPostingCorpus(bucket, needle) : []
  }
  return queryBigramPostingCorpus(index.all, needle)
}

export interface SkillCatalogBrowserState {
  groupId: string
  query: string
  page: number
  rowsPerPage: number
}

export type SkillCatalogBrowserAction =
  | { type: 'group'; groupId: string }
  | { type: 'query'; query: string }
  | {
      type: 'reconcile'
      groupIds: readonly string[]
      fallbackGroupId?: string
      ready: boolean
      page: number
    }
  | { type: 'page'; page: number }
  | { type: 'page-size'; rowsPerPage: number }
  | { type: 'close' }

export const initialSkillCatalogBrowserState: SkillCatalogBrowserState = {
  groupId: 'all',
  query: '',
  page: 0,
  rowsPerPage: CATALOG_DEFAULT_PAGE_SIZE
}

export function skillCatalogBrowserReducer(
  state: SkillCatalogBrowserState,
  action: SkillCatalogBrowserAction
): SkillCatalogBrowserState {
  switch (action.type) {
    case 'group':
      return { ...state, groupId: action.groupId, page: 0 }
    case 'query':
      return { ...state, query: action.query, page: 0 }
    case 'reconcile':
      if (!action.ready) return state
      if (!action.groupIds.includes(state.groupId))
        return { ...state, groupId: action.fallbackGroupId ?? 'all', page: 0 }
      return state.page === action.page ? state : { ...state, page: action.page }
    case 'page':
      return { ...state, page: action.page }
    case 'page-size':
      return { ...state, rowsPerPage: action.rowsPerPage, page: 0 }
    case 'close':
      return initialSkillCatalogBrowserState
  }
}

/**
 * Which catalog packages are installed. The skill list can lag behind an install or removal, so
 * the ones changed in this session decide first: installed ones count, removed ones do not.
 */
export function installedSkillPackageIds(
  skills: readonly SkillSummary[],
  installedDuringSession: ReadonlySet<string>,
  removedDuringSession: ReadonlySet<string>
): Set<string> {
  const ids = new Set(installedDuringSession)
  for (const skill of skills) {
    if (skill.sourceCategory === 'installed-package') ids.add(skill.sourceId ?? skill.name)
  }
  for (const id of removedDuringSession) ids.delete(id)
  return ids
}
