/**
 * Unified Pre-Indexed Search & Detail View over `CapabilityIndexStore` (plus
 * shared pre-indexed wrapper catalog helper for fallback `LocalRegistry` search).
 *
 * All views are memoized by snapshot/index reference via `WeakMap`, sharing
 * `indexGeneration` with L0/L1 prompt projection and delivering sub-2ms hot search.
 */

import {
  isCapabilityCompatibleWithProfile,
  resolveExecutionProfile
} from '../engine/phi-extension/lib/execution-profile'
import type {
  CapabilityIndexEntry,
  CapabilityIndexSnapshot,
  WrapperKind
} from './capability-index-store'
import {
  createCapabilitySearchIndex,
  searchCapabilityIndex,
  warmCapabilitySearchIndex,
  type CapabilityMatchEntry,
  type CapabilitySearchIndex
} from './capability-matcher'
import type { IndexedRegistryEntry, UnifiedSelectionItem } from './capability-search-selection'
import {
  scoreDirectDetailTarget,
  type ParsedCapabilitySearchInput
} from './capability-search-state'
import type { CapabilityFamilyOverview, LocalInstalledCapability } from './capability-service-types'
import type { LocalRegistry, RegistryPackageEntry } from './installer-types'
import type { PackageType } from './manifest'
import {
  analyzeWrapperQuery,
  extractWrapperMeta,
  precomputeWrapperFlags,
  rankTypedWrappers,
  type PrecomputedWrapperFlags,
  type TypedWrapperItem,
  type WrapperTypedSearchParams
} from './wrapper-typed-search'

export interface TypedUnifiedSelectionItem extends UnifiedSelectionItem {
  wrapperKind?: WrapperKind
  familyId?: string
  indexEntry?: CapabilityIndexEntry
}

export interface PreindexedWrapperEntry<TCore> {
  readonly key: string
  readonly core: TCore
  readonly id: string
  readonly title: string
  readonly summary: string
  readonly tools: readonly string[]
  readonly wrapperKind: WrapperKind
  readonly familyId?: string
  readonly operation?: string
  readonly requiredSteps?: readonly string[]
  readonly includedTools?: readonly string[]
  readonly outputs?: readonly string[]
  readonly flags: PrecomputedWrapperFlags
}

export interface PreindexedWrapperCatalog<TCore> {
  readonly entries: readonly PreindexedWrapperEntry<TCore>[]
  readonly byKey: ReadonlyMap<string, PreindexedWrapperEntry<TCore>>
  readonly byFamily: ReadonlyMap<string, readonly PreindexedWrapperEntry<TCore>[]>
  readonly byKind: ReadonlyMap<WrapperKind, readonly PreindexedWrapperEntry<TCore>[]>
  readonly knownFamilies: ReadonlySet<string>
}

export function buildPreindexedWrapperCatalog<TCore>(
  items: Iterable<{
    key: string
    core: TCore
    id: string
    title: string
    summary: string
    category?: string
    wrapperKind?: WrapperKind
    familyId?: string
    operation?: string
    tools?: readonly string[]
    requiredSteps?: readonly string[]
    includedTools?: readonly string[]
    inputs?: readonly string[]
    outputs?: readonly string[]
  }>
): PreindexedWrapperCatalog<TCore> {
  const entries: PreindexedWrapperEntry<TCore>[] = []
  const byKey = new Map<string, PreindexedWrapperEntry<TCore>>()
  const byFamily = new Map<string, PreindexedWrapperEntry<TCore>[]>()
  const byKind = new Map<WrapperKind, PreindexedWrapperEntry<TCore>[]>([
    ['module', []],
    ['subworkflow', []],
    ['workflow', []]
  ])
  const knownFamilies = new Set<string>()

  for (const raw of items) {
    const tools = raw.tools ?? []
    const meta = extractWrapperMeta({
      id: raw.id,
      title: raw.title,
      category: raw.category,
      tools,
      wrapperKind: raw.wrapperKind
    })
    if (!meta.wrapperKind) {
      // Fail-closed (§3.2): unknown or conflicting wrapperKind is excluded from active recommendations.
      continue
    }
    const familyId = raw.familyId ?? meta.familyId
    const operation = raw.operation ?? meta.operation
    const flags = precomputeWrapperFlags({
      id: raw.id,
      title: raw.title,
      summary: raw.summary,
      wrapperKind: meta.wrapperKind,
      familyId,
      operation,
      tools,
      requiredSteps: raw.requiredSteps,
      includedTools: raw.includedTools,
      inputs: raw.inputs,
      outputs: raw.outputs
    })
    const entry: PreindexedWrapperEntry<TCore> = {
      key: raw.key,
      core: raw.core,
      id: raw.id,
      title: raw.title,
      summary: raw.summary,
      tools,
      wrapperKind: meta.wrapperKind,
      ...(familyId ? { familyId } : {}),
      ...(operation ? { operation } : {}),
      ...(raw.requiredSteps ? { requiredSteps: raw.requiredSteps } : {}),
      ...(raw.includedTools ? { includedTools: raw.includedTools } : {}),
      ...(raw.outputs ? { outputs: raw.outputs } : {}),
      flags
    }
    entries.push(entry)
    byKey.set(raw.key, entry)
    byKind.get(meta.wrapperKind)!.push(entry)
    if (meta.wrapperKind === 'module' && flags.familyLower) {
      knownFamilies.add(flags.familyLower)
      let famList = byFamily.get(flags.familyLower)
      if (!famList) {
        famList = []
        byFamily.set(flags.familyLower, famList)
      }
      famList.push(entry)
    }
  }

  return { entries, byKey, byFamily, byKind, knownFamilies }
}

export function selectFromPreindexedWrapperCatalog<TCore, TOut>(params: {
  catalog: PreindexedWrapperCatalog<TCore>
  extraLocalWrappers: ReadonlyMap<string, LocalInstalledCapability>
  localOverrides: ReadonlyMap<string, LocalInstalledCapability>
  input: ParsedCapabilitySearchInput
  computeScores: (bm25Query: string) => ReadonlyMap<string, { score: number; suite?: string }>
  toOutputItem: (
    cached: PreindexedWrapperEntry<TCore> | undefined,
    local: LocalInstalledCapability | undefined,
    suite: string | undefined
  ) => TOut
  filterCore?: (core: TCore) => boolean
}): {
  selected: Array<TOut & { wrapperKind: WrapperKind; familyId?: string }>
  familyOverview?: CapabilityFamilyOverview
  didYouMeanFamily?: string
} {
  const { catalog, extraLocalWrappers, localOverrides, input, computeScores, toOutputItem, filterCore } = params

  let knownFamilies: ReadonlySet<string> = catalog.knownFamilies
  const extraEntries: Array<{
    key: string
    local: LocalInstalledCapability
    meta: { wrapperKind: WrapperKind; familyId?: string; operation?: string }
    flags: PrecomputedWrapperFlags
  }> = []
  let extendedFamilies: Set<string> | undefined
  for (const [key, local] of extraLocalWrappers) {
    const tools = local.tools ?? []
    const extracted = extractWrapperMeta({
      id: local.id,
      title: local.title,
      category: local.category,
      tools
    })
    const resolvedKind: WrapperKind | undefined = extracted.unverifiedKind
      ? undefined
      : (extracted.wrapperKind ??
        (local.source === 'local_custom' || local.source === 'local' ? 'module' : undefined))
    if (!resolvedKind) continue
    const meta = { ...extracted, wrapperKind: resolvedKind }
    if (
      meta.wrapperKind === 'module' &&
      meta.familyId &&
      !catalog.knownFamilies.has(meta.familyId.toLowerCase())
    ) {
      extendedFamilies ??= new Set(catalog.knownFamilies)
      extendedFamilies.add(meta.familyId.toLowerCase())
    }
    const flags = precomputeWrapperFlags({
      id: local.id,
      title: local.title,
      summary: local.summary,
      wrapperKind: meta.wrapperKind,
      familyId: meta.familyId,
      operation: meta.operation,
      tools
    })
    extraEntries.push({
      key,
      local,
      meta: {
        wrapperKind: meta.wrapperKind,
        ...(meta.familyId ? { familyId: meta.familyId } : {}),
        ...(meta.operation ? { operation: meta.operation } : {})
      },
      flags
    })
  }
  if (extendedFamilies) knownFamilies = extendedFamilies

  const searchParams: WrapperTypedSearchParams = {
    query: input.query,
    wrapperKind: input.wrapperKind,
    familyId: input.familyId,
    inputs: input.inputs,
    outputs: input.outputs,
    limit: input.limit
  }
  const analyzed = analyzeWrapperQuery(searchParams, knownFamilies)
  const { explicitFamily, detectedFamily, opHints, signals } = analyzed

  const lockedFamily = explicitFamily
  const needsStageSubworkflows =
    signals.wantsBamStatsBundle ||
    (signals.wantsTrim && signals.wantsFastqc) ||
    Boolean(input.outputs && input.outputs.length > 0)
  const needsWorkflows = signals.asksSingleCell || input.wrapperKind === 'workflow'

  const hasNonFamilyQueryTerms = (() => {
    const cleaned = analyzed.positiveQuery
      .toLowerCase()
      .replace(new RegExp(`\\b${(detectedFamily?.matchedToken ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g'), ' ')
      .trim()
    if (/[\u4e00-\u9fff]{2,}/.test(cleaned)) return true
    if (lockedFamily !== undefined && /[a-z0-9]{2,}/.test(cleaned)) return true
    return false
  })()

  const detectedFamilyEntries =
    detectedFamily !== undefined ? catalog.byFamily.get(detectedFamily.familyId) : undefined
  const exactFamilyOpHit =
    detectedFamily !== undefined &&
    detectedFamily.exact &&
    !needsStageSubworkflows &&
    !needsWorkflows &&
    (input.wrapperKind === undefined || input.wrapperKind === 'module') &&
    detectedFamilyEntries !== undefined &&
    detectedFamilyEntries.length > 0 &&
    opHints.length > 0 &&
    detectedFamilyEntries.some((e) => {
      const op = e.flags.opLower
      return (
        (op.length > 0 && opHints.includes(op)) ||
        opHints.some((h) => e.flags.idLower.endsWith(`-${h}`) || e.flags.idLower.endsWith(`/${h}`))
      )
    })

  const canSkipBm25 =
    exactFamilyOpHit ||
    (!hasNonFamilyQueryTerms &&
      (lockedFamily !== undefined ||
        (detectedFamily !== undefined &&
          detectedFamily.exact &&
          !needsStageSubworkflows &&
          !needsWorkflows &&
          (input.wrapperKind === undefined || input.wrapperKind === 'module') &&
          opHints.length === 0 &&
          !signals.wantsSort &&
          !signals.wantsFlagstat &&
          !signals.wantsIdxstats &&
          !signals.wantsStats &&
          !signals.wantsTrim &&
          !signals.wantsFastqc &&
          (input.outputs?.length ?? 0) === 0 &&
          (detectedFamilyEntries?.length ?? 0) > 1)))

  const scoreByKey = canSkipBm25
    ? new Map<string, { score: number; suite?: string }>()
    : computeScores(analyzed.positiveQuery.trim() || input.query)

  const candidateEntries = new Map<string, PreindexedWrapperEntry<TCore>>()
  const addEntry = (e: PreindexedWrapperEntry<TCore> | undefined): void => {
    if (!e) return
    if (input.wrapperKind && e.wrapperKind !== input.wrapperKind) return
    if (filterCore && !filterCore(e.core)) return
    candidateEntries.set(e.key, e)
  }

  if (lockedFamily) {
    for (const e of catalog.byFamily.get(lockedFamily) ?? []) addEntry(e)
  } else {
    for (const key of scoreByKey.keys()) addEntry(catalog.byKey.get(key))
    if (detectedFamily) {
      for (const e of catalog.byFamily.get(detectedFamily.familyId) ?? []) addEntry(e)
    }
    if (needsStageSubworkflows) {
      for (const e of catalog.byKind.get('subworkflow') ?? []) addEntry(e)
    }
    if (needsWorkflows) {
      for (const e of catalog.byKind.get('workflow') ?? []) addEntry(e)
    }
    const qNorm = input.query.trim().toLowerCase()
    addEntry(catalog.byKey.get(`wrapper:${qNorm}`))
  }

  const pool: TypedWrapperItem<TOut>[] = []
  for (const cached of candidateEntries.values()) {
    const local = localOverrides.get(cached.key)
    const hit = scoreByKey.get(cached.key)
    const mergedTools =
      local?.tools && local.tools.length > 0 ? [...local.tools, ...cached.tools] : cached.tools
    pool.push({
      item: toOutputItem(cached, local, hit?.suite),
      id: cached.id,
      title: cached.title,
      summary: cached.summary,
      tools: mergedTools,
      wrapperKind: cached.wrapperKind,
      ...(cached.familyId ? { familyId: cached.familyId } : {}),
      ...(cached.operation ? { operation: cached.operation } : {}),
      ...(cached.requiredSteps ? { requiredSteps: cached.requiredSteps } : {}),
      ...(cached.includedTools ? { includedTools: cached.includedTools } : {}),
      ...(cached.outputs ? { outputs: cached.outputs } : {}),
      flags: cached.flags,
      baseScore: hit?.score ?? 0
    })
  }

  for (const extra of extraEntries) {
    if (input.wrapperKind && extra.meta.wrapperKind !== input.wrapperKind) continue
    if (lockedFamily && extra.flags.familyLower !== lockedFamily) continue
    const hit = scoreByKey.get(extra.key)
    pool.push({
      item: toOutputItem(undefined, extra.local, hit?.suite),
      id: extra.local.id,
      title: extra.local.title,
      summary: extra.local.summary,
      tools: extra.local.tools ?? [],
      wrapperKind: extra.meta.wrapperKind,
      ...(extra.meta.familyId ? { familyId: extra.meta.familyId } : {}),
      ...(extra.meta.operation ? { operation: extra.meta.operation } : {}),
      flags: extra.flags,
      baseScore: hit?.score ?? 0
    })
  }

  const outcome = rankTypedWrappers(pool, searchParams, knownFamilies, analyzed)
  return {
    selected: outcome.ranked.map((r) => ({
      ...r.item,
      wrapperKind: r.wrapperKind,
      ...(r.familyId ? { familyId: r.familyId } : {})
    })),
    ...(outcome.familyOverview ? { familyOverview: outcome.familyOverview } : {}),
    ...(outcome.didYouMeanFamily ? { didYouMeanFamily: outcome.didYouMeanFamily } : {})
  }
}

interface RegistryWrapperCore {
  readonly registry: LocalRegistry
  readonly entry: RegistryPackageEntry
}

const cachedRegistryWrapperCatalogs = new WeakMap<
  CapabilitySearchIndex<IndexedRegistryEntry>,
  PreindexedWrapperCatalog<RegistryWrapperCore>
>()

export function selectTypedWrapperEntries(params: {
  preferred: ReadonlyMap<string, { registry: LocalRegistry; entry: RegistryPackageEntry }>
  localByKey: ReadonlyMap<string, LocalInstalledCapability>
  regIndex: CapabilitySearchIndex<IndexedRegistryEntry>
  localIndex?: CapabilitySearchIndex<LocalInstalledCapability>
  officialMatches: readonly { type: PackageType; id: string; suite?: string }[]
  input: ParsedCapabilitySearchInput
}): {
  selected: TypedUnifiedSelectionItem[]
  familyOverview?: CapabilityFamilyOverview
  didYouMeanFamily?: string
} {
  const { preferred, localByKey, regIndex, localIndex, officialMatches, input } = params
  let catalog = cachedRegistryWrapperCatalogs.get(regIndex)
  if (!catalog) {
    catalog = buildPreindexedWrapperCatalog<RegistryWrapperCore>(
      (function* () {
        for (const [key, { registry, entry }] of preferred) {
          if (entry.type !== 'wrapper') continue
          yield {
            key,
            core: { registry, entry },
            id: entry.id,
            title: entry.title,
            summary: entry.summary,
            category: entry.category,
            wrapperKind: entry.wrapperKind,
            familyId: entry.familyId,
            operation: entry.operation,
            tools: entry.tools,
            requiredSteps: entry.requiredSteps,
            includedTools: entry.includedTools,
            outputs: entry.outputs
          }
        }
      })()
    )
    cachedRegistryWrapperCatalogs.set(regIndex, catalog)
  }

  const resolveLocalMergeKey = (local: LocalInstalledCapability): string => {
    const directKey = `${local.type}:${local.id}`
    if (preferred.has(directKey)) return directKey
    if (local.packageId) {
      const packageKey = `${local.type}:${local.packageId}`
      if (preferred.has(packageKey)) return packageKey
    }
    return directKey
  }

  const localOverrides = new Map<string, LocalInstalledCapability>()
  const extraLocalWrappers = new Map<string, LocalInstalledCapability>()
  for (const local of localByKey.values()) {
    if (local.type !== 'wrapper') continue
    const mergeKey = resolveLocalMergeKey(local)
    const targetMap = catalog.byKey.has(mergeKey) ? localOverrides : extraLocalWrappers
    const prior = targetMap.get(mergeKey)
    if (!prior || (local.precedence ?? 0) > (prior.precedence ?? 0)) {
      targetMap.set(mergeKey, local)
    }
  }

  return selectFromPreindexedWrapperCatalog<RegistryWrapperCore, UnifiedSelectionItem>({
    catalog,
    extraLocalWrappers,
    localOverrides,
    input,
    computeScores: (bm25Query) => {
      const scoreByKey = new Map<string, { score: number; suite?: string }>()
      if (regIndex.docCount > 0) {
        const bm25Cap = Math.max(24, input.limit * 2)
        for (const hit of searchCapabilityIndex(regIndex, bm25Query, bm25Cap)) {
          if (hit.entry.entry.type !== 'wrapper') continue
          scoreByKey.set(`wrapper:${hit.entry.entry.id}`, { score: hit.score })
        }
      }
      for (const match of officialMatches) {
        if (match.type !== 'wrapper') continue
        const key = `wrapper:${match.id}`
        const prev = scoreByKey.get(key)
        scoreByKey.set(key, {
          score: (prev?.score ?? 0) + 35,
          ...(match.suite ? { suite: match.suite } : {})
        })
      }
      if (localIndex && localIndex.docCount > 0) {
        for (const hit of searchCapabilityIndex(localIndex, bm25Query, localIndex.docCount)) {
          if (hit.entry.type !== 'wrapper') continue
          const key = resolveLocalMergeKey(hit.entry)
          const prev = scoreByKey.get(key)
          if (!prev || hit.score > prev.score) {
            scoreByKey.set(key, { score: hit.score, ...(prev?.suite ? { suite: prev.suite } : {}) })
          }
        }
      }
      return scoreByKey
    },
    toOutputItem: (cached, local, suite) => ({
      ...(cached ? { registry: cached.core.registry, entry: cached.core.entry } : {}),
      ...(suite ? { suite } : {}),
      ...(local ? { local } : {})
    })
  })
}

/**
 * Memoized Derived Read-Only Search View over `CapabilityIndexSnapshot` (§3.1).
 * Built once per `snapshot.entries` reference and reused in O(1) on hot turns.
 */
interface IndexedSnapshotDoc extends CapabilityMatchEntry {
  readonly key: string
  readonly indexEntry: CapabilityIndexEntry
}

export interface CapabilityIndexSearchView {
  readonly catalogByKey: ReadonlyMap<string, CapabilityIndexEntry>
  readonly installedByKey: ReadonlyMap<string, CapabilityIndexEntry>
  readonly getBm25: (sliceKey: string) => CapabilitySearchIndex<IndexedSnapshotDoc>
  readonly wrapperCatalog: PreindexedWrapperCatalog<CapabilityIndexEntry>
  readonly hasOfficialCatalog: boolean
}

const snapshotSearchViews = new WeakMap<
  readonly CapabilityIndexEntry[],
  CapabilityIndexSearchView
>()

export function getCapabilityIndexSearchView(
  snapshot: CapabilityIndexSnapshot
): CapabilityIndexSearchView {
  const existing = snapshotSearchViews.get(snapshot.entries)
  if (existing) return existing

  const catalogByKey = new Map<string, CapabilityIndexEntry>()
  const installedByKey = new Map<string, CapabilityIndexEntry>()
  let hasOfficialCatalog = false

  for (const entry of snapshot.entries) {
    const key = `${entry.type}:${entry.id}`
    if (entry.source === 'official_package' || entry.trust === 'official') {
      hasOfficialCatalog = true
    }
    if (entry.installed) {
      installedByKey.set(key, entry)
      if (entry.packageId) installedByKey.set(`${entry.type}:${entry.packageId}`, entry)
    } else {
      if (!catalogByKey.has(key)) catalogByKey.set(key, entry)
    }
  }

  const allDocs: IndexedSnapshotDoc[] = []
  const docsByType = new Map<string, IndexedSnapshotDoc[]>([
    ['plugin', []],
    ['skill', []],
    ['mcp', []],
    ['wrapper', []]
  ])

  const pushDoc = (key: string, entry: CapabilityIndexEntry): void => {
    if (entry.type === 'wrapper') {
      const kind = extractWrapperMeta({
        id: entry.id,
        title: entry.name,
        category: entry.category,
        wrapperKind: entry.wrapperKind
      }).wrapperKind
      // Fail-closed (§3.2): wrappers with unknown/conflicting wrapperKind remain in catalogByKey
      // for direct exact-ID detail lookup, but are excluded from active search recommendations.
      if (!kind) return
    }
    const doc: IndexedSnapshotDoc = {
      key,
      indexEntry: entry,
      id: entry.id,
      type: entry.type,
      title: entry.name,
      summary: entry.summary,
      category: entry.category,
      tags: entry.tags,
      aliases: entry.aliases,
      tools: [...(entry.tools ?? []), ...(entry.includedTools ?? [])]
    }
    allDocs.push(doc)
    docsByType.get(entry.type)?.push(doc)
  }

  for (const [key, entry] of catalogByKey) pushDoc(key, entry)
  const seenInstalledEntries = new Set<CapabilityIndexEntry>()
  for (const [key, entry] of installedByKey) {
    if (seenInstalledEntries.has(entry)) continue
    seenInstalledEntries.add(entry)
    if (catalogByKey.has(key)) continue
    if (entry.packageId && catalogByKey.has(`${entry.type}:${entry.packageId}`)) continue
    pushDoc(key, entry)
  }

  const wrapperDocsByKind = new Map<WrapperKind, IndexedSnapshotDoc[]>([
    ['module', []],
    ['subworkflow', []],
    ['workflow', []]
  ])
  for (const doc of docsByType.get('wrapper') ?? []) {
    const e = doc.indexEntry
    const kind = extractWrapperMeta({
      id: e.id,
      title: e.name,
      category: e.category,
      wrapperKind: e.wrapperKind
    }).wrapperKind
    if (kind) wrapperDocsByKind.get(kind)?.push(doc)
  }

  const sliceDocs = new Map<string, readonly IndexedSnapshotDoc[]>([['*', allDocs]])
  for (const [type, list] of docsByType) sliceDocs.set(type, list)
  for (const [kind, list] of wrapperDocsByKind) sliceDocs.set(`wrapper:${kind}`, list)

  const bm25Cache = new Map<string, CapabilitySearchIndex<IndexedSnapshotDoc>>()
  const getBm25 = (sliceKey: string): CapabilitySearchIndex<IndexedSnapshotDoc> => {
    const hit = bm25Cache.get(sliceKey)
    if (hit) return hit
    const list = sliceDocs.get(sliceKey) ?? allDocs
    const idx = createCapabilitySearchIndex(list)
    warmCapabilitySearchIndex(idx)
    bm25Cache.set(sliceKey, idx)
    return idx
  }

  const wrapperCatalog = buildPreindexedWrapperCatalog<CapabilityIndexEntry>(
    (function* () {
      for (const doc of docsByType.get('wrapper') ?? []) {
        const e = doc.indexEntry
        yield {
          key: doc.key,
          core: e,
          id: e.id,
          title: e.name,
          summary: e.summary,
          category: e.category,
          wrapperKind: e.wrapperKind,
          familyId: e.familyId,
          operation: e.operation,
          tools: e.tools,
          requiredSteps: e.requiredSteps,
          includedTools: e.includedTools,
          inputs: e.inputs,
          outputs: e.outputs
        }
      }
    })()
  )

  const view: CapabilityIndexSearchView = {
    catalogByKey,
    installedByKey,
    getBm25,
    wrapperCatalog,
    hasOfficialCatalog
  }
  snapshotSearchViews.set(snapshot.entries, view)
  return view
}

export function selectEntriesFromCapabilityIndexView(params: {
  view: CapabilityIndexSearchView
  localByKey: ReadonlyMap<string, LocalInstalledCapability>
  localIndex?: CapabilitySearchIndex<LocalInstalledCapability>
  input: ParsedCapabilitySearchInput
  wrapperSupported: boolean
  executionProfile?: {
    readonly platform: string
    readonly hostKind: string
    readonly wrapperSupported: boolean
  }
}): {
  selected: TypedUnifiedSelectionItem[]
  familyOverview?: CapabilityFamilyOverview
  didYouMeanFamily?: string
  usedBm25Index: boolean
} {
  const { view, localByKey, localIndex, input, wrapperSupported, executionProfile } = params
  const resolvedProfile = executionProfile
    ? resolveExecutionProfile({
        platform: executionProfile.platform,
        hostKind:
          executionProfile.hostKind === 'ssh' || executionProfile.hostKind === 'wsl2'
            ? executionProfile.hostKind
            : 'local'
      })
    : undefined
  const isEntryCompatible = (entry: CapabilityIndexEntry): boolean =>
    resolvedProfile ? isCapabilityCompatibleWithProfile(entry, resolvedProfile) : true

  const resolveLocalMergeKey = (local: LocalInstalledCapability): string => {
    const directKey = `${local.type}:${local.id}`
    if (view.catalogByKey.has(directKey) || view.installedByKey.has(directKey)) return directKey
    if (local.packageId) {
      const packageKey = `${local.type}:${local.packageId}`
      if (view.catalogByKey.has(packageKey) || view.installedByKey.has(packageKey)) return packageKey
    }
    return directKey
  }

  if (input.type === 'wrapper' && process.env.PHI_TYPED_WRAPPER_SEARCH !== '0') {
    if (!wrapperSupported) {
      return { selected: [], usedBm25Index: false }
    }
    const localOverrides = new Map<string, LocalInstalledCapability>()
    const extraLocalWrappers = new Map<string, LocalInstalledCapability>()
    for (const local of localByKey.values()) {
      if (local.type !== 'wrapper') continue
      const mergeKey = resolveLocalMergeKey(local)
      const targetMap = view.wrapperCatalog.byKey.has(mergeKey)
        ? localOverrides
        : extraLocalWrappers
      const prior = targetMap.get(mergeKey)
      if (!prior || (local.precedence ?? 0) > (prior.precedence ?? 0)) {
        targetMap.set(mergeKey, local)
      }
    }
    const wrapperBm25 = view.getBm25(input.wrapperKind ? `wrapper:${input.wrapperKind}` : 'wrapper')
    const outcome = selectFromPreindexedWrapperCatalog<
      CapabilityIndexEntry,
      TypedUnifiedSelectionItem
    >({
      catalog: view.wrapperCatalog,
      extraLocalWrappers,
      localOverrides,
      input,
      computeScores: (bm25Query) => {
        const scoreByKey = new Map<string, { score: number; suite?: string }>()
        if (wrapperBm25.docCount > 0) {
          const bm25Cap = Math.max(24, input.limit * 2)
          for (const hit of searchCapabilityIndex(wrapperBm25, bm25Query, bm25Cap)) {
            scoreByKey.set(hit.entry.key, { score: hit.score })
          }
        }
        if (localIndex && localIndex.docCount > 0) {
          for (const hit of searchCapabilityIndex(localIndex, bm25Query, localIndex.docCount)) {
            if (hit.entry.type !== 'wrapper') continue
            const key = resolveLocalMergeKey(hit.entry)
            const prev = scoreByKey.get(key)
            if (!prev || hit.score > prev.score) {
              scoreByKey.set(key, { score: hit.score })
            }
          }
        }
        return scoreByKey
      },
      toOutputItem: (cached, local) => ({
        ...(cached ? { indexEntry: cached.core } : {}),
        ...(local ? { local } : {})
      }),
      ...(executionProfile ? { filterCore: isEntryCompatible } : {})
    })
    return {
      selected: outcome.selected,
      ...(outcome.familyOverview ? { familyOverview: outcome.familyOverview } : {}),
      ...(outcome.didYouMeanFamily ? { didYouMeanFamily: outcome.didYouMeanFamily } : {}),
      usedBm25Index: wrapperBm25.docCount > 0 || (localIndex?.docCount ?? 0) > 0
    }
  }

  const targetBm25 = view.getBm25(input.type ?? '*')
  const localByMergedKey = new Map<string, LocalInstalledCapability>()
  for (const local of localByKey.values()) {
    if (!wrapperSupported && local.type === 'wrapper') continue
    const mergeKey = resolveLocalMergeKey(local)
    const prior = localByMergedKey.get(mergeKey)
    if (!prior || (local.precedence ?? 0) > (prior.precedence ?? 0)) {
      localByMergedKey.set(mergeKey, local)
    }
  }

  const matchesExplicitWrapperFilters = (entry: CapabilityIndexEntry | undefined): boolean => {
    if (!input.wrapperKind && !input.familyId) return true
    if (!entry || entry.type !== 'wrapper') return false
    if (input.wrapperKind) {
      const kind = extractWrapperMeta({
        id: entry.id,
        title: entry.name,
        category: entry.category,
        wrapperKind: entry.wrapperKind
      }).wrapperKind
      if (kind !== input.wrapperKind) return false
    }
    if (input.familyId) {
      const fam = entry.familyId?.toLowerCase()
      if (!fam || fam !== input.familyId.toLowerCase()) return false
    }
    return true
  }

  const indexHits = new Map<string, { entry: CapabilityIndexEntry; score: number }>()
  if (targetBm25.docCount > 0) {
    const bm25Cap = Math.max(24, input.limit * 2)
    for (const hit of searchCapabilityIndex(targetBm25, input.query, bm25Cap)) {
      if (!wrapperSupported && hit.entry.indexEntry.type === 'wrapper') continue
      if (!isEntryCompatible(hit.entry.indexEntry)) continue
      if (!matchesExplicitWrapperFilters(hit.entry.indexEntry)) continue
      indexHits.set(hit.entry.key, { entry: hit.entry.indexEntry, score: hit.score })
    }
  }

  const localHits = new Map<string, { entry: LocalInstalledCapability; score: number }>()
  if (localIndex && localIndex.docCount > 0) {
    for (const hit of searchCapabilityIndex(localIndex, input.query, localIndex.docCount)) {
      if (!wrapperSupported && hit.entry.type === 'wrapper') continue
      const mergeKey = resolveLocalMergeKey(hit.entry)
      const linkedEntry = view.catalogByKey.get(mergeKey) ?? view.installedByKey.get(mergeKey)
      if (linkedEntry && !isEntryCompatible(linkedEntry)) continue
      if (linkedEntry && !matchesExplicitWrapperFilters(linkedEntry)) continue
      const prior = localHits.get(mergeKey)
      if (!prior || hit.score > prior.score) {
        localHits.set(mergeKey, { entry: hit.entry, score: hit.score })
      }
    }
  }

  const matchedKeys = new Set<string>([...indexHits.keys(), ...localHits.keys()])
  const merged = [...matchedKeys]
    .map((key) => {
      const idxHit = indexHits.get(key)
      const indexEntry = idxHit?.entry ?? view.catalogByKey.get(key) ?? view.installedByKey.get(key)
      if (indexEntry && !isEntryCompatible(indexEntry)) return undefined
      if (indexEntry && !matchesExplicitWrapperFilters(indexEntry)) return undefined
      const local = localHits.get(key)?.entry ?? localByMergedKey.get(key)
      const rank =
        indexEntry?.trust === 'official' || indexEntry?.source === 'official_package'
          ? 0
          : indexEntry?.trust === 'builtin'
            ? 1
            : 2
      return {
        ...(indexEntry ? { indexEntry } : {}),
        ...(local ? { local } : {}),
        id: indexEntry?.id ?? local!.id,
        score: Math.max(idxHit?.score ?? 0, localHits.get(key)?.score ?? 0),
        rank
      }
    })
    .filter((item): item is NonNullable<typeof item> => item !== undefined)

  const sortedMerged = merged.sort(
    (a, b) => b.score - a.score || a.rank - b.rank || a.id.localeCompare(b.id, 'en')
  )

  let orderedMerged = sortedMerged
  if (
    input.type === undefined &&
    wrapperSupported &&
    process.env.PHI_TYPED_WRAPPER_SEARCH !== '0'
  ) {
    const wrapperItems: Array<TypedWrapperItem<(typeof sortedMerged)[number]>> = []
    for (const item of sortedMerged) {
      const itemType = item.indexEntry?.type ?? item.local?.type
      if (itemType !== 'wrapper') continue
      const key = `wrapper:${item.id}`
      const cached = view.wrapperCatalog.byKey.get(key)
      const extractedKind = extractWrapperMeta({
        id: item.id,
        title: item.indexEntry?.name ?? item.local?.title ?? item.id,
        category: item.indexEntry?.category ?? item.local?.category,
        wrapperKind: item.indexEntry?.wrapperKind,
        tools: item.indexEntry?.tools ?? item.local?.tools
      })
      const kind = extractedKind.unverifiedKind
        ? undefined
        : (cached?.wrapperKind ??
          extractedKind.wrapperKind ??
          (item.local?.source === 'local_custom' || item.local?.source === 'local'
            ? 'module'
            : undefined))
      if (!kind) continue
      wrapperItems.push({
        item,
        id: item.id,
        title: cached?.title ?? item.indexEntry?.name ?? item.local?.title ?? item.id,
        summary: cached?.summary ?? item.indexEntry?.summary ?? item.local?.summary ?? '',
        tools: cached?.tools ?? item.indexEntry?.tools ?? item.local?.tools ?? [],
        wrapperKind: kind,
        ...(cached?.familyId ?? item.indexEntry?.familyId
          ? { familyId: cached?.familyId ?? item.indexEntry?.familyId }
          : {}),
        ...(cached?.operation ?? item.indexEntry?.operation
          ? { operation: cached?.operation ?? item.indexEntry?.operation }
          : {}),
        ...(cached?.requiredSteps ?? item.indexEntry?.requiredSteps
          ? { requiredSteps: cached?.requiredSteps ?? item.indexEntry?.requiredSteps }
          : {}),
        ...(cached?.includedTools ?? item.indexEntry?.includedTools
          ? { includedTools: cached?.includedTools ?? item.indexEntry?.includedTools }
          : {}),
        ...(item.indexEntry?.inputs ? { inputs: item.indexEntry.inputs } : {}),
        ...(cached?.outputs ?? item.indexEntry?.outputs
          ? { outputs: cached?.outputs ?? item.indexEntry?.outputs }
          : {}),
        ...(cached?.flags ? { flags: cached.flags } : {}),
        baseScore: item.score
      })
    }
    if (wrapperItems.length > 0) {
      const typed = rankTypedWrappers(
        wrapperItems,
        { query: input.query, limit: input.limit + 20 },
        view.wrapperCatalog.knownFamilies
      )
      const rankedWrappers = typed.ranked.map((r) => r.item)
      let wIdx = 0
      const rebuilt: Array<(typeof sortedMerged)[number]> = []
      for (const item of sortedMerged) {
        const itemType = item.indexEntry?.type ?? item.local?.type
        if (itemType === 'wrapper') {
          if (wIdx < rankedWrappers.length) {
            rebuilt.push(rankedWrappers[wIdx]!)
            wIdx += 1
          }
        } else {
          rebuilt.push(item)
        }
      }
      orderedMerged = rebuilt
    }
  }

  const selected: TypedUnifiedSelectionItem[] = orderedMerged
    .slice(0, input.limit + 20)
    .map(({ indexEntry, local }) => ({
      ...(indexEntry ? { indexEntry } : {}),
      ...(local ? { local } : {}),
      ...(indexEntry?.wrapperKind ? { wrapperKind: indexEntry.wrapperKind } : {}),
      ...(indexEntry?.familyId ? { familyId: indexEntry.familyId } : {})
    }))

  return {
    selected,
    usedBm25Index: targetBm25.docCount > 0 || (localIndex?.docCount ?? 0) > 0
  }
}

export function findDirectDetailInCapabilityIndexView(params: {
  view: CapabilityIndexSearchView
  localByKey: ReadonlyMap<string, LocalInstalledCapability>
  rawTarget: string
  wrapperSupported: boolean
  executionProfile?: {
    readonly platform: string
    readonly hostKind: string
    readonly wrapperSupported: boolean
  }
}): TypedUnifiedSelectionItem | undefined {
  const { view, localByKey, rawTarget, wrapperSupported, executionProfile } = params
  const resolvedProfile = executionProfile
    ? resolveExecutionProfile({
        platform: executionProfile.platform,
        hostKind:
          executionProfile.hostKind === 'ssh' || executionProfile.hostKind === 'wsl2'
            ? executionProfile.hostKind
            : 'local'
      })
    : undefined
  const isEntryCompatible = (entry: CapabilityIndexEntry): boolean =>
    resolvedProfile ? isCapabilityCompatibleWithProfile(entry, resolvedProfile) : true
  let bestRank = 0
  let bestItem: TypedUnifiedSelectionItem | undefined
  const seenKeys = new Set<string>()

  const considerIndexMap = (map: ReadonlyMap<string, CapabilityIndexEntry>): void => {
    for (const [key, entry] of map) {
      if (seenKeys.has(key)) continue
      if (!wrapperSupported && entry.type === 'wrapper') continue
      if (!isEntryCompatible(entry)) continue
      seenKeys.add(key)
      const rank = scoreDirectDetailTarget(rawTarget, {
        type: entry.type,
        id: entry.id,
        wrapperKind: entry.wrapperKind,
        source: entry.source
      })
      if (rank > bestRank) {
        bestRank = rank
        const local = localByKey.get(key)
        bestItem = {
          indexEntry: entry,
          ...(local ? { local } : {}),
          ...(entry.wrapperKind ? { wrapperKind: entry.wrapperKind } : {}),
          ...(entry.familyId ? { familyId: entry.familyId } : {})
        }
      }
    }
  }

  considerIndexMap(view.installedByKey)
  considerIndexMap(view.catalogByKey)

  for (const [key, local] of localByKey) {
    if (seenKeys.has(key)) continue
    if (!wrapperSupported && local.type === 'wrapper') continue
    const wMeta =
      local.type === 'wrapper'
        ? extractWrapperMeta({ id: local.id, title: local.title, tools: local.tools })
        : undefined
    const rank = scoreDirectDetailTarget(rawTarget, {
      type: local.type,
      id: local.id,
      wrapperKind: wMeta?.wrapperKind,
      source: local.source
    })
    if (rank > bestRank) {
      bestRank = rank
      bestItem = {
        local,
        ...(wMeta?.wrapperKind ? { wrapperKind: wMeta.wrapperKind } : {}),
        ...(wMeta?.familyId ? { familyId: wMeta.familyId } : {})
      }
    }
  }

  return bestItem
}
