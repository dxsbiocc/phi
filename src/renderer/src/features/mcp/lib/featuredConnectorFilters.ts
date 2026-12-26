import { getUiLocale } from '../../../lib/i18n'
import { resourceCategorySearchTerms } from '../../../lib/resourceUi'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import { connectorSignInSearchTerms } from './connectorCopy'
import type { FeaturedMcpConnector } from '../../../../../shared/mcpConnectorCatalog'

export type ConnectorSignInFilter = 'all' | '无需登录' | '需要登录' | '需要 API key'
export type ConnectorInstallFilter = 'all' | 'added' | 'not-added'
export type ConnectorSort = 'default' | 'name' | 'added'

interface PreparedConnectorsIndex {
  defaultCorpus: BigramPostingCorpus<FeaturedMcpConnector>
  nameSortedCorpus: BigramPostingCorpus<FeaturedMcpConnector>
  byCategoryDefault: Map<string, BigramPostingCorpus<FeaturedMcpConnector>>
  byCategoryNameSorted: Map<string, BigramPostingCorpus<FeaturedMcpConnector>>
}

const preparedConnectorsCache = new WeakMap<
  readonly FeaturedMcpConnector[],
  Map<string, PreparedConnectorsIndex>
>()

function buildPreparedConnectorsIndex(
  connectors: readonly FeaturedMcpConnector[],
  locale: string
): PreparedConnectorsIndex {
  const categoryTermsCache = new Map<string, string>()
  const signInTermsCache = new Map<string, string>()
  const haystacksByConnector = new WeakMap<FeaturedMcpConnector, string>()

  const buildHaystack = (connector: FeaturedMcpConnector): string => {
    const existing = haystacksByConnector.get(connector)
    if (existing !== undefined) return existing
    let catTerms = categoryTermsCache.get(connector.category)
    if (catTerms === undefined) {
      catTerms = resourceCategorySearchTerms(connector.category).join('\n').toLowerCase()
      categoryTermsCache.set(connector.category, catTerms)
    }
    let signTerms = signInTermsCache.get(connector.signIn)
    if (signTerms === undefined) {
      signTerms = connectorSignInSearchTerms(connector.signIn).join('\n').toLowerCase()
      signInTermsCache.set(connector.signIn, signTerms)
    }
    const haystack =
      `${connector.name ?? ''}\n${connector.description ?? ''}\n${connector.overview ?? ''}\n${connector.publisher ?? ''}\n${catTerms}\n${signTerms}`.toLowerCase()
    haystacksByConnector.set(connector, haystack)
    return haystack
  }

  const defaultBuckets = new Map<string, FeaturedMcpConnector[]>()
  for (let i = 0; i < connectors.length; i += 1) {
    const connector = connectors[i]
    let list = defaultBuckets.get(connector.category)
    if (!list) {
      list = []
      defaultBuckets.set(connector.category, list)
    }
    list.push(connector)
  }

  const collator = new Intl.Collator(locale)
  const nameSortedList = [...connectors].sort((left, right) =>
    collator.compare(left.name, right.name)
  )
  const nameSortedBuckets = new Map<string, FeaturedMcpConnector[]>()
  for (let i = 0; i < nameSortedList.length; i += 1) {
    const connector = nameSortedList[i]
    let list = nameSortedBuckets.get(connector.category)
    if (!list) {
      list = []
      nameSortedBuckets.set(connector.category, list)
    }
    list.push(connector)
  }

  const defaultCorpus = buildBigramPostingCorpus(connectors, buildHaystack)
  const nameSortedCorpus = buildBigramPostingCorpus(nameSortedList, buildHaystack)

  const byCategoryDefault = new Map<string, BigramPostingCorpus<FeaturedMcpConnector>>()
  for (const [category, list] of defaultBuckets) {
    byCategoryDefault.set(category, buildBigramPostingCorpus(list, buildHaystack))
  }

  const byCategoryNameSorted = new Map<string, BigramPostingCorpus<FeaturedMcpConnector>>()
  for (const [category, list] of nameSortedBuckets) {
    byCategoryNameSorted.set(category, buildBigramPostingCorpus(list, buildHaystack))
  }

  return {
    defaultCorpus,
    nameSortedCorpus,
    byCategoryDefault,
    byCategoryNameSorted
  }
}

function getPreparedConnectorsIndex(
  connectors: readonly FeaturedMcpConnector[],
  locale: string
): PreparedConnectorsIndex {
  let byLocale = preparedConnectorsCache.get(connectors)
  if (!byLocale) {
    byLocale = new Map<string, PreparedConnectorsIndex>()
    preparedConnectorsCache.set(connectors, byLocale)
  }
  let index = byLocale.get(locale)
  if (!index || index.defaultCorpus.items.length !== connectors.length) {
    index = buildPreparedConnectorsIndex(connectors, locale)
    byLocale.set(locale, index)
  }
  return index
}

export function filterFeaturedConnectors(
  connectors: readonly FeaturedMcpConnector[],
  options: {
    category: string
    query: string
    signIn: ConnectorSignInFilter
    install: ConnectorInstallFilter
    sort: ConnectorSort
    isInstalled: (connector: FeaturedMcpConnector) => boolean
  }
): FeaturedMcpConnector[] {
  if (connectors.length === 0) return []
  const locale = getUiLocale()
  const index = getPreparedConnectorsIndex(connectors, locale)
  const query = options.query.trim().toLowerCase()

  const targetCorpus =
    query.length === 0
      ? options.sort === 'name'
        ? index.byCategoryNameSorted.get(options.category)
        : index.byCategoryDefault.get(options.category)
      : options.sort === 'name'
        ? index.nameSortedCorpus
        : index.defaultCorpus

  if (!targetCorpus) return []

  const hasPredicate = options.signIn !== 'all' || options.install !== 'all'
  const predicate = hasPredicate
    ? (connector: FeaturedMcpConnector): boolean => {
        if (options.signIn !== 'all' && connector.signIn !== options.signIn) return false
        if (options.install !== 'all') {
          const installed = options.isInstalled(connector)
          if (options.install === 'added' && !installed) return false
          if (options.install === 'not-added' && installed) return false
        }
        return true
      }
    : undefined

  const matched = queryBigramPostingCorpus(targetCorpus, query, predicate)
  if (options.sort !== 'added' || matched.length <= 1) return matched

  const installedMatches: FeaturedMcpConnector[] = []
  const uninstalledMatches: FeaturedMcpConnector[] = []
  for (let i = 0; i < matched.length; i += 1) {
    const connector = matched[i]
    if (options.isInstalled(connector)) installedMatches.push(connector)
    else uninstalledMatches.push(connector)
  }
  return installedMatches.length === 0
    ? uninstalledMatches
    : uninstalledMatches.length === 0
      ? installedMatches
      : [...installedMatches, ...uninstalledMatches]
}
