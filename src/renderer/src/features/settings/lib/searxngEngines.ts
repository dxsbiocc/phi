import type { SearxngEngineOption } from '../../../../../shared/webSearchSettingsTypes'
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

export function mergeSearxngEngines(instance: SearxngEngineOption[]): SearxngDisplayEngine[] {
  const instanceByName = new Map(instance.map((engine) => [engine.name.toLowerCase(), engine]))
  const upstreamNames = new Set(SEARXNG_DEFAULT_ENGINES.map((engine) => engine.name.toLowerCase()))
  return [
    ...SEARXNG_DEFAULT_ENGINES.map((engine) => {
      const installed = instanceByName.get(engine.name.toLowerCase())
      return installed
        ? { ...installed, available: true, inactive: false }
        : { ...engine, available: false }
    }),
    ...instance
      .filter((engine) => !upstreamNames.has(engine.name.toLowerCase()))
      .map((engine) => ({
        ...engine,
        available: true,
        inactive: false
      }))
  ]
}

interface CachedEngineSearchMeta {
  nameRaw: string
  shortcutRaw: string | undefined
  nameLower: string
  shortcutLower: string
}

interface PreparedDisplayEngine {
  engine: SearxngDisplayEngine
  nameLower: string
  shortcutLower: string
  unavailable: boolean
}

interface PreparedDisplayCatalog {
  length: number
  first: SearxngDisplayEngine | undefined
  last: SearxngDisplayEngine | undefined
  original: PreparedDisplayEngine[]
  asc: PreparedDisplayEngine[] | null
  desc: PreparedDisplayEngine[] | null
}

const engineSearchMetaCache = new WeakMap<SearxngEngineOption, CachedEngineSearchMeta>()
const displayCatalogCache = new WeakMap<SearxngDisplayEngine[], PreparedDisplayCatalog>()
const ENGINE_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'variant' })

function getEngineSearchMeta(engine: SearxngEngineOption): CachedEngineSearchMeta {
  const cached = engineSearchMetaCache.get(engine)
  if (cached && cached.nameRaw === engine.name && cached.shortcutRaw === engine.shortcut) {
    return cached
  }
  const next: CachedEngineSearchMeta = {
    nameRaw: engine.name,
    shortcutRaw: engine.shortcut,
    nameLower: engine.name.toLowerCase(),
    shortcutLower: engine.shortcut ? engine.shortcut.toLowerCase() : ''
  }
  engineSearchMetaCache.set(engine, next)
  return next
}

function matchesEngineTerm(engine: SearxngEngineOption, term: string): boolean {
  if (!term) return true
  const meta = getEngineSearchMeta(engine)
  return (
    meta.nameLower.includes(term) ||
    (meta.shortcutLower.length > 0 && meta.shortcutLower.includes(term))
  )
}

export function filterSearxngEngines<T extends SearxngEngineOption>(
  catalog: T[],
  query: string
): T[] {
  const term = query.trim().toLowerCase()
  if (!term) return catalog
  const matched: T[] = []
  for (let i = 0; i < catalog.length; i += 1) {
    const engine = catalog[i]!
    if (matchesEngineTerm(engine, term)) matched.push(engine)
  }
  return matched
}

export type SearxngSelectionFilter = 'all' | 'selected' | 'unselected' | 'unavailable'
export type SearxngStatusFilter =
  'all' | 'default-on' | 'default-off' | 'admin-required' | 'instance-missing'

export function isSearxngEngineUnavailable(engine: SearxngDisplayEngine): boolean {
  return Boolean(engine.inactive || engine.available === false)
}

function getOrderedPreparedCatalog(
  catalog: SearxngDisplayEngine[],
  nameOrder: 'original' | 'asc' | 'desc'
): PreparedDisplayEngine[] {
  let cached = displayCatalogCache.get(catalog)
  if (
    !cached ||
    cached.length !== catalog.length ||
    cached.first !== catalog[0] ||
    cached.last !== catalog[catalog.length - 1]
  ) {
    const original = new Array<PreparedDisplayEngine>(catalog.length)
    for (let i = 0; i < catalog.length; i += 1) {
      const engine = catalog[i]!
      const meta = getEngineSearchMeta(engine)
      original[i] = {
        engine,
        nameLower: meta.nameLower,
        shortcutLower: meta.shortcutLower,
        unavailable: isSearxngEngineUnavailable(engine)
      }
    }
    cached = {
      length: catalog.length,
      first: catalog[0],
      last: catalog[catalog.length - 1],
      original,
      asc: null,
      desc: null
    }
    displayCatalogCache.set(catalog, cached)
  }
  if (nameOrder === 'asc') {
    cached.asc ??= [...cached.original].sort((left, right) =>
      ENGINE_NAME_COLLATOR.compare(left.engine.name, right.engine.name)
    )
    return cached.asc
  }
  if (nameOrder === 'desc') {
    cached.desc ??= [...cached.original].sort((left, right) =>
      ENGINE_NAME_COLLATOR.compare(right.engine.name, left.engine.name)
    )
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
  const ordered = getOrderedPreparedCatalog(catalog, options.nameOrder)
  const filtered: SearxngDisplayEngine[] = []
  for (let i = 0; i < ordered.length; i += 1) {
    const item = ordered[i]!
    if (
      term &&
      !item.nameLower.includes(term) &&
      !(item.shortcutLower.length > 0 && item.shortcutLower.includes(term))
    ) {
      continue
    }
    const { engine, unavailable } = item
    const selected = options.selectedNames.has(engine.name)
    if (!matchesEngineSelection(options.selection, unavailable, selected)) continue
    if (matchesEngineStatus(options.status, engine, unavailable)) filtered.push(engine)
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
