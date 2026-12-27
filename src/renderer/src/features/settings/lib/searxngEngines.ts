import type { SearxngEngineOption } from '../../../../../shared/webSearchSettingsTypes'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  queryBigramPostingIndices,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import { SEARXNG_UPSTREAM_ENGINES } from './searxngUpstreamCatalog'

export type SearxngDisplayEngine = SearxngEngineOption & {
  inactive?: boolean
  available?: boolean
}

// Keep the requested Sogou examples visible first; the full upstream catalog
// follows in its original order and remains searchable.
const sogouNames = new Set(['sogou', 'sogou images', 'sogou videos', 'sogou wechat'])
const orderedUpstream = [
  ...SEARXNG_UPSTREAM_ENGINES.filter(([name]) => sogouNames.has(name)),
  ...SEARXNG_UPSTREAM_ENGINES.filter(([name]) => !sogouNames.has(name))
]

export const SEARXNG_DEFAULT_ENGINES: SearxngDisplayEngine[] = orderedUpstream.map(
  ([name, shortcut, disabled, inactive]) => ({
    name,
    ...(shortcut ? { shortcut } : {}),
    categories: [],
    enabled: !disabled && !inactive,
    inactive
  })
)

const SEARXNG_DEFAULT_LOWER_NAMES: readonly string[] = SEARXNG_DEFAULT_ENGINES.map((engine) =>
  engine.name.toLowerCase()
)
const SEARXNG_UPSTREAM_LOWER_SET: ReadonlySet<string> = new Set(SEARXNG_DEFAULT_LOWER_NAMES)

export function mergeSearxngEngines(instance: SearxngEngineOption[]): SearxngDisplayEngine[] {
  const instanceByName = new Map<string, SearxngEngineOption>()
  const extraInstanceEngines: SearxngDisplayEngine[] = []

  for (let i = 0; i < instance.length; i += 1) {
    const engine = instance[i]!
    const lowerName = engine.name.toLowerCase()
    instanceByName.set(lowerName, engine)
    if (!SEARXNG_UPSTREAM_LOWER_SET.has(lowerName)) {
      extraInstanceEngines.push({
        ...engine,
        available: true,
        inactive: false
      })
    }
  }

  const merged = new Array<SearxngDisplayEngine>(
    SEARXNG_DEFAULT_ENGINES.length + extraInstanceEngines.length
  )
  for (let i = 0; i < SEARXNG_DEFAULT_ENGINES.length; i += 1) {
    const engine = SEARXNG_DEFAULT_ENGINES[i]!
    const installed = instanceByName.get(SEARXNG_DEFAULT_LOWER_NAMES[i]!)
    merged[i] = installed
      ? { ...installed, available: true, inactive: false }
      : { ...engine, available: false }
  }
  for (let i = 0; i < extraInstanceEngines.length; i += 1) {
    merged[SEARXNG_DEFAULT_ENGINES.length + i] = extraInstanceEngines[i]!
  }
  return merged
}

interface CachedEngineSearchMeta {
  readonly nameRaw: string
  readonly shortcutRaw: string | undefined
  readonly haystack: string
}

interface PreparedDisplayEngine {
  readonly engine: SearxngDisplayEngine
  readonly haystack: string
  readonly unavailable: boolean
}

interface OrderedEngineBucket {
  readonly items: readonly PreparedDisplayEngine[]
  corpus: BigramPostingCorpus<PreparedDisplayEngine> | null
}

interface PreparedDisplayCatalog {
  readonly length: number
  readonly first: SearxngDisplayEngine | undefined
  readonly last: SearxngDisplayEngine | undefined
  readonly original: OrderedEngineBucket
  asc: OrderedEngineBucket | null
  desc: OrderedEngineBucket | null
}

interface GenericEngineCorpusEntry {
  readonly length: number
  readonly first: SearxngEngineOption | undefined
  readonly last: SearxngEngineOption | undefined
  readonly corpus: BigramPostingCorpus<SearxngEngineOption>
}

const engineSearchMetaCache = new WeakMap<SearxngEngineOption, CachedEngineSearchMeta>()
const genericEngineCorpusCache = new WeakMap<
  readonly SearxngEngineOption[],
  GenericEngineCorpusEntry
>()
const displayCatalogCache = new WeakMap<SearxngDisplayEngine[], PreparedDisplayCatalog>()
const ENGINE_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'variant' })

function getEngineSearchMeta(engine: SearxngEngineOption): CachedEngineSearchMeta {
  const cached = engineSearchMetaCache.get(engine)
  if (cached && cached.nameRaw === engine.name && cached.shortcutRaw === engine.shortcut) {
    return cached
  }
  const nameLower = engine.name.toLowerCase()
  const shortcutLower = engine.shortcut ? engine.shortcut.toLowerCase() : ''
  const next: CachedEngineSearchMeta = {
    nameRaw: engine.name,
    shortcutRaw: engine.shortcut,
    haystack: shortcutLower ? `${nameLower}\n${shortcutLower}` : nameLower
  }
  engineSearchMetaCache.set(engine, next)
  return next
}

export function filterSearxngEngines<T extends SearxngEngineOption>(
  catalog: T[],
  query: string
): T[] {
  const term = query.trim().toLowerCase()
  if (!term) return catalog
  if (catalog.length === 0) return []

  let cached = genericEngineCorpusCache.get(catalog)
  if (
    !cached ||
    cached.length !== catalog.length ||
    cached.first !== catalog[0] ||
    cached.last !== catalog[catalog.length - 1]
  ) {
    cached = {
      length: catalog.length,
      first: catalog[0],
      last: catalog[catalog.length - 1],
      corpus: buildBigramPostingCorpus(catalog, (engine) => getEngineSearchMeta(engine).haystack)
    }
    genericEngineCorpusCache.set(catalog, cached)
  }

  return queryBigramPostingCorpus(cached.corpus, term) as T[]
}

export type SearxngSelectionFilter = 'all' | 'selected' | 'unselected' | 'unavailable'
export type SearxngStatusFilter =
  'all' | 'default-on' | 'default-off' | 'admin-required' | 'instance-missing'

export function isSearxngEngineUnavailable(engine: SearxngDisplayEngine): boolean {
  return Boolean(engine.inactive || engine.available === false)
}

function getOrderedEngineBucket(
  catalog: SearxngDisplayEngine[],
  nameOrder: 'original' | 'asc' | 'desc'
): OrderedEngineBucket {
  let cached = displayCatalogCache.get(catalog)
  if (
    !cached ||
    cached.length !== catalog.length ||
    cached.first !== catalog[0] ||
    cached.last !== catalog[catalog.length - 1]
  ) {
    const originalItems = new Array<PreparedDisplayEngine>(catalog.length)
    for (let i = 0; i < catalog.length; i += 1) {
      const engine = catalog[i]!
      const meta = getEngineSearchMeta(engine)
      originalItems[i] = {
        engine,
        haystack: meta.haystack,
        unavailable: isSearxngEngineUnavailable(engine)
      }
    }
    cached = {
      length: catalog.length,
      first: catalog[0],
      last: catalog[catalog.length - 1],
      original: { items: originalItems, corpus: null },
      asc: null,
      desc: null
    }
    displayCatalogCache.set(catalog, cached)
  }
  if (nameOrder === 'asc') {
    cached.asc ??= {
      items: [...cached.original.items].sort((left, right) =>
        ENGINE_NAME_COLLATOR.compare(left.engine.name, right.engine.name)
      ),
      corpus: null
    }
    return cached.asc
  }
  if (nameOrder === 'desc') {
    cached.desc ??= {
      items: [...cached.original.items].sort((left, right) =>
        ENGINE_NAME_COLLATOR.compare(right.engine.name, left.engine.name)
      ),
      corpus: null
    }
    return cached.desc
  }
  return cached.original
}

function matchesEngineSelection(
  selection: SearxngSelectionFilter,
  unavailable: boolean,
  selected: boolean
): boolean {
  if (selection === 'all') return true
  if (selection === 'unavailable') return unavailable
  return !unavailable && (selection === 'selected' ? selected : !selected)
}

function matchesEngineStatus(
  status: SearxngStatusFilter,
  engine: SearxngDisplayEngine,
  unavailable: boolean
): boolean {
  switch (status) {
    case 'all':
      return true
    case 'default-on':
      return !unavailable && engine.enabled
    case 'default-off':
      return !unavailable && !engine.enabled
    case 'admin-required':
      return Boolean(engine.inactive)
    case 'instance-missing':
      return engine.available === false
  }
}

export function listSearxngEnginePage(
  catalog: SearxngDisplayEngine[],
  options: {
    query: string
    selection: SearxngSelectionFilter
    status: SearxngStatusFilter
    selectedNames: Set<string>
    page: number
    rowsPerPage: number
    nameOrder: 'original' | 'asc' | 'desc'
  }
): { rows: SearxngDisplayEngine[]; total: number; page: number } {
  const term = options.query.trim().toLowerCase()
  const bucket = getOrderedEngineBucket(catalog, options.nameOrder)
  const { items } = bucket
  const filtered: SearxngDisplayEngine[] = []

  if (!term) {
    const noFacetFilters = options.selection === 'all' && options.status === 'all'
    if (noFacetFilters) {
      const total = items.length
      const rowsPerPage = Math.max(1, options.rowsPerPage)
      const page = Math.min(
        Math.max(0, options.page),
        Math.max(0, Math.ceil(total / rowsPerPage) - 1)
      )
      const start = page * rowsPerPage
      const end = Math.min(total, start + rowsPerPage)
      const rows = new Array<SearxngDisplayEngine>(Math.max(0, end - start))
      for (let i = start; i < end; i += 1) {
        rows[i - start] = items[i]!.engine
      }
      return { rows, total, page }
    }

    for (let i = 0; i < items.length; i += 1) {
      const { engine, unavailable } = items[i]!
      const selected = options.selectedNames.has(engine.name)
      if (!matchesEngineSelection(options.selection, unavailable, selected)) continue
      if (matchesEngineStatus(options.status, engine, unavailable)) filtered.push(engine)
    }
  } else {
    bucket.corpus ??= buildBigramPostingCorpus(items, (item) => item.haystack)
    const hitIndices = queryBigramPostingIndices(bucket.corpus, term)
    for (let k = 0; k < hitIndices.length; k += 1) {
      const { engine, unavailable } = items[hitIndices[k]!]!
      const selected = options.selectedNames.has(engine.name)
      if (!matchesEngineSelection(options.selection, unavailable, selected)) continue
      if (matchesEngineStatus(options.status, engine, unavailable)) filtered.push(engine)
    }
  }

  const rowsPerPage = Math.max(1, options.rowsPerPage)
  const page = Math.min(
    Math.max(0, options.page),
    Math.max(0, Math.ceil(filtered.length / rowsPerPage) - 1)
  )
  return {
    rows: filtered.slice(page * rowsPerPage, (page + 1) * rowsPerPage),
    total: filtered.length,
    page
  }
}

export function toggleSearxngEngine(
  selected: string[],
  defaultEnabled: string[],
  name: string
): string | null {
  const effective = selected.length ? selected : defaultEnabled
  const next = effective.includes(name)
    ? effective.filter((item) => item !== name)
    : [...effective, name]
  if (!next.length) return null
  if (next.length === defaultEnabled.length) {
    const nextSet = new Set(next)
    if (defaultEnabled.every((item) => nextSet.has(item))) return ''
  }
  return next.join(',')
}
