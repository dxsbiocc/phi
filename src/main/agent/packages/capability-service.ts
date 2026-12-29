import { join } from 'node:path'

import {
  getDefaultCapabilityDiagnostics,
  nowHighResMs,
  recordCapabilityDiagnostic
} from '../engine/phi-extension/lib/capability-diagnostics'
import { isCapabilityCompatibleWithProfile } from '../engine/phi-extension/lib/execution-profile'
import type { PhiHostRequestContext } from '../engine/types'
import { resetWrapperCompositionCatalogCache } from '../wrappers/composition/discovery'
import { isRecord } from '../../../shared/guards'
import {
  findDirectDetailInCapabilityIndexView,
  getCapabilityIndexSearchView,
  selectEntriesFromCapabilityIndexView,
  selectTypedWrapperEntries,
  type TypedUnifiedSelectionItem
} from './capability-index-search'
import {
  hasDiskOfficialCapabilityCatalog,
  loadOrBuildCapabilityIndex,
  refreshCapabilityIndexInstalledSegment,
  type WrapperKind
} from './capability-index-store'
import {
  createCapabilitySearchIndex,
  type CapabilityMatchEntry,
  type CapabilitySearchIndex
} from './capability-matcher'
import {
  collectPreferredRegistryEntries,
  isOfficialSource,
  registryGenerationFingerprint,
  selectExternalEntries,
  selectUnifiedEntries,
  type IndexedRegistryEntry
} from './capability-search-selection'
import {
  createCapabilitySearchSessionState,
  parseCapDetailRef,
  parseCapabilitySearchInput,
  sanitizeDetailRefGeneration
} from './capability-search-state'
import {
  approvalDecision,
  approvalPackages,
  cancelled,
  computeNextAction,
  createCandidateMemoryStore,
  enablePackage,
  executeOfficialSearchWithTimeout,
  findDirectDetailInRegistries,
  gateCandidatesForRole,
  installInput,
  isAuthOnlyMcpInstall,
  isUncacheableLocalCapabilities,
  packageEnabled,
  paginateGatedSearchCandidates,
  parseOfficialCandidateId,
  planFingerprint,
  prepareApprovedContent,
  relevantPackageKeys,
  sanitizeDetailForRole,
  sourceLabel,
  toResolvedExecutionProfile
} from './capability-service-helpers'
import { createCandidateMaterializer } from './capability-service-materialize'
import type {
  CapabilityApprovalRequest,
  CapabilityInstallResult,
  CapabilitySearchResult,
  CapabilityService,
  CapabilityServiceDependencies,
  LocalInstalledCapability,
  RememberExternalCapabilitiesParams
} from './capability-service-types'
import { listInstalledPackages } from './installed'
import type {
  InstalledPackage,
  InstallerOptions,
  InstallPlan,
  LocalRegistry,
  PackageRequest
} from './installer-types'
import { installPackages } from './lifecycle'
import {
  deduplicateLocalCapabilities,
  localCapabilitiesFingerprint
} from './local-installed-capabilities'
import { runPackageMutation } from './mutation-queue'
import { planInstallMany } from './planning'
import { resolveWrapperSuiteEntries } from './wrapper-suite-resolution'
import { extractWrapperMeta } from './wrapper-typed-search'

export type {
  CapabilityApprovalPackage,
  CapabilityApprovalRequest,
  CapabilityAuthKind,
  CapabilityAuthReceipt,
  CapabilityCandidate,
  CapabilityInstallResult,
  CapabilityNextAction,
  CapabilityPrepare,
  CapabilitySearchResult,
  CapabilityService,
  CapabilityServiceDependencies,
  LocalInstalledCapability,
  RememberExternalCapabilitiesParams
} from './capability-service-types'

const DEFAULT_OFFICIAL_SEARCH_TIMEOUT_MS = 2_000

interface CachedSearchIndex<T extends CapabilityMatchEntry> {
  fingerprint: string
  index: CapabilitySearchIndex<T>
}

/** The model can select only opaque candidates produced by a trusted registry search. */
export function createCapabilityService(deps: CapabilityServiceDependencies): CapabilityService {
  const candidatesStore = createCandidateMemoryStore(deps)
  let currentIndexGeneration = 'gen0'
  const searchState = createCapabilitySearchSessionState(() => currentIndexGeneration)
  const { materializeCandidate, materializeCandidatesFast } = createCandidateMaterializer({
    deps,
    candidatesStore,
    searchState
  })
  const registryIndexCache = new Map<string, CachedSearchIndex<IndexedRegistryEntry>>()
  const localIndexCache = new Map<string, CachedSearchIndex<LocalInstalledCapability>>()
  const cachedLocalByGen = new Map<string, readonly LocalInstalledCapability[]>()
  const lastRevisionByCwd = new Map<string, string>()
  const sessionIdsByCwd = new Map<string, Set<string>>()

  const listInstalled =
    deps.listInstalled ?? (() => listInstalledPackages({ agentDir: deps.agentDir }))
  const planningOptions = { agentDir: deps.agentDir, appVersion: deps.appVersion }
  const diagnostics = deps.diagnostics ?? getDefaultCapabilityDiagnostics()
  const officialTimeoutMs = Math.max(
    1,
    deps.officialSearchTimeoutMs ?? DEFAULT_OFFICIAL_SEARCH_TIMEOUT_MS
  )

  function trackRevisionChange(
    cwd: string | undefined,
    revision: string,
    sessionId?: string
  ): void {
    if (!revision) return
    const cwdKey = cwd ?? ''
    if (sessionId) {
      let sessions = sessionIdsByCwd.get(cwdKey)
      if (!sessions) {
        if (sessionIdsByCwd.size > 32) sessionIdsByCwd.clear()
        sessions = new Set<string>()
        sessionIdsByCwd.set(cwdKey, sessions)
      }
      sessions.add(sessionId)
    }
    const prev = lastRevisionByCwd.get(cwdKey)
    if (prev !== undefined && prev !== revision) {
      const affected = sessionIdsByCwd.get(cwdKey)
      if (affected && affected.size > 0) for (const sid of affected) searchState.invalidate(sid)
      else if (sessionId) searchState.invalidate(sessionId)
      for (const key of [...cachedLocalByGen.keys()]) {
        if (key.includes(`\0${cwdKey}\0`)) cachedLocalByGen.delete(key)
      }
    }
    if (lastRevisionByCwd.size > 32) lastRevisionByCwd.clear()
    lastRevisionByCwd.set(cwdKey, revision)
  }

  function storeLocalCapabilitiesCache(
    cacheKey: string,
    rawResult: readonly LocalInstalledCapability[],
    normalizedList: readonly LocalInstalledCapability[]
  ): void {
    if (isUncacheableLocalCapabilities(rawResult)) return
    if (cachedLocalByGen.size > 16) cachedLocalByGen.clear()
    cachedLocalByGen.set(cacheKey, normalizedList)
  }

  function filterLocalByType(
    list: readonly LocalInstalledCapability[],
    type?: 'skill' | 'plugin' | 'wrapper' | 'mcp'
  ): readonly LocalInstalledCapability[] {
    return type ? list.filter((i) => i.type === type) : list
  }

  async function fetchUncachedLocalCapabilities(
    input: Pick<ReturnType<typeof searchInput>, 'runtimeSessionId' | 'type'>,
    context: PhiHostRequestContext,
    allTypes: boolean
  ): Promise<{
    raw: readonly LocalInstalledCapability[]
    list: readonly LocalInstalledCapability[]
  }> {
    try {
      const raw = await deps.listLocalInstalledCapabilities!(
        {
          ...(!allTypes && input.type !== undefined ? { type: input.type } : {}),
          runtimeSessionId: input.runtimeSessionId
        },
        context
      )
      const list = Array.isArray(raw) ? raw : []
      return { raw: Array.isArray(raw) ? raw : list, list }
    } catch {
      return { raw: [], list: [] }
    }
  }

  async function runLocalCapabilities(
    input: Pick<ReturnType<typeof searchInput>, 'runtimeSessionId' | 'type'>,
    context: PhiHostRequestContext,
    generationForCache?: string,
    cwd?: string
  ): Promise<readonly LocalInstalledCapability[]> {
    if (!deps.listLocalInstalledCapabilities) return []
    const revision = deps.localCapabilitiesRevision?.(cwd) ?? ''
    trackRevisionChange(cwd, revision, input.runtimeSessionId)
    if (deps.cacheLocalByGeneration && generationForCache) {
      const cacheKey = `${generationForCache}\0${cwd ?? ''}\0${input.runtimeSessionId}\0${revision}`
      const hit = cachedLocalByGen.get(cacheKey)
      if (hit) return filterLocalByType(hit, input.type)
      const fetched = await fetchUncachedLocalCapabilities(input, context, true)
      if (fetched.list.length > 0 || !isUncacheableLocalCapabilities(fetched.raw)) {
        storeLocalCapabilitiesCache(cacheKey, fetched.raw, fetched.list)
      }
      return filterLocalByType(fetched.list, input.type)
    }
    return (await fetchUncachedLocalCapabilities(input, context, false)).list
  }

  function getInstalledLive(): {
    installed: InstalledPackage[]
    installedByKey: Map<string, InstalledPackage>
  } {
    // Always read live installed state so enable/disable toggles (which do not bump indexGeneration)
    // never leave stale `enabled` flags in search results.
    const installed = listInstalled()
    const byKey = new Map(installed.map((item) => [`${item.type}:${item.id}`, item]))
    return { installed, installedByKey: byKey }
  }

  function getCachedIndex<T extends CapabilityMatchEntry>(
    cache: Map<string, CachedSearchIndex<T>>,
    cacheKey: string,
    fingerprint: string,
    buildEntries: () => readonly T[]
  ): CapabilitySearchIndex<T> {
    const cached = cache.get(cacheKey)
    if (cached && cached.fingerprint === fingerprint) return cached.index
    const index = createCapabilitySearchIndex(buildEntries())
    if (cache.size >= 32) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(cacheKey, { fingerprint, index })
    return index
  }

  function effectiveProfile(
    sessionId: string,
    context: PhiHostRequestContext
  ): CapabilityServiceDependencies['executionProfile'] {
    return deps.resolveExecutionProfile?.(sessionId, context) ?? deps.executionProfile
  }

  function profileCanInstall(profile: CapabilityServiceDependencies['executionProfile']): boolean {
    return !profile?.activeTools || profile.activeTools.has('capability_install')
  }

  function shouldUseUnifiedIndex(): boolean {
    return (
      process.env.PHI_UNIFIED_INDEX !== '0' &&
      deps.useUnifiedIndex !== false &&
      hasDiskOfficialCapabilityCatalog(deps.agentDir)
    )
  }

  async function resolveUncachedDetail(
    sessionId: string,
    rawTarget: string,
    context: PhiHostRequestContext
  ): Promise<CapabilitySearchResult['detail']> {
    const profile = effectiveProfile(sessionId, context)
    const wrapperSupported = profile?.wrapperSupported !== false
    const cwd = deps.resolveCwd?.(sessionId, context)

    if (shouldUseUnifiedIndex()) {
      const snapshot = loadOrBuildCapabilityIndex(deps.agentDir, cwd ? { cwd } : {})
      currentIndexGeneration = snapshot.metadata.indexGeneration
      const view = getCapabilityIndexSearchView(snapshot)
      const localCapabilities = await runLocalCapabilities(
        { runtimeSessionId: sessionId },
        context,
        snapshot.metadata.indexGeneration,
        cwd
      )
      assertCurrent(context)
      const bestItem = findDirectDetailInCapabilityIndexView({
        view,
        localByKey: deduplicateLocalCapabilities(localCapabilities),
        rawTarget,
        wrapperSupported,
        executionProfile: profile
      })
      if (!bestItem) return undefined
      const { installed, installedByKey } = getInstalledLive()
      const candidate = await materializeCandidate(sessionId, bestItem, {
        installed,
        installedByKey,
        context,
        cwd
      })
      return searchState.getDetail(sessionId, candidate.detailRef!)
    }

    const [loaded, localCapabilities] = await Promise.all([
      deps.loadRegistries(),
      runLocalCapabilities({ runtimeSessionId: sessionId }, context)
    ])
    assertCurrent(context)
    const bestItem = findDirectDetailInRegistries(
      loaded,
      deduplicateLocalCapabilities(localCapabilities),
      rawTarget,
      wrapperSupported
    )
    if (!bestItem) return undefined
    const installed = listInstalled()
    const installedByKey = new Map(installed.map((item) => [`${item.type}:${item.id}`, item]))
    const candidate = await materializeCandidate(sessionId, bestItem, {
      installed,
      installedByKey,
      context,
      cwd
    })
    return searchState.getDetail(sessionId, candidate.detailRef!)
  }

  async function searchUnifiedIndex(
    input: ReturnType<typeof searchInput>,
    context: PhiHostRequestContext,
    wrapperSupported: boolean,
    executionProfile: CapabilityServiceDependencies['executionProfile'],
    callerCanInstall: boolean
  ): Promise<CapabilitySearchResult> {
    const startedAt = nowHighResMs()
    const cwd = deps.resolveCwd?.(input.runtimeSessionId, context)
    const snapshot = loadOrBuildCapabilityIndex(deps.agentDir, cwd ? { cwd } : {})
    currentIndexGeneration = snapshot.metadata.indexGeneration
    const view = getCapabilityIndexSearchView(snapshot)
    const localCapabilities = deps.listLocalInstalledCapabilities
      ? await runLocalCapabilities(input, context, snapshot.metadata.indexGeneration, cwd)
      : []
    assertCurrent(context)

    const localByKey =
      localCapabilities.length > 0
        ? deduplicateLocalCapabilities(localCapabilities, input.type)
        : new Map<string, LocalInstalledCapability>()
    if (!wrapperSupported && localByKey.size > 0) {
      for (const [k, v] of localByKey) if (v.type === 'wrapper') localByKey.delete(k)
    }
    // Only build a supplemental BM25 index for local capabilities absent from the unified
    // CapabilityIndexStore (e.g. custom user mcp.json entries or injected test mocks);
    // entries already in `view` are indexed once by the store and overlaid via `localByKey`.
    const extraLocalList =
      localByKey.size > 0
        ? [...localByKey.values()].filter(
            (item) =>
              !view.catalogByKey.has(`${item.type}:${item.id}`) &&
              !view.installedByKey.has(`${item.type}:${item.id}`) &&
              !(
                item.packageId &&
                (view.catalogByKey.has(`${item.type}:${item.packageId}`) ||
                  view.installedByKey.has(`${item.type}:${item.packageId}`))
              )
          )
        : []
    const localCacheKey = `${snapshot.metadata.indexGeneration}:${cwd ?? ''}:${input.type ?? '*'}`
    const localIndex =
      extraLocalList.length > 0
        ? getCachedIndex(
            localIndexCache,
            localCacheKey,
            localCapabilitiesFingerprint(extraLocalList),
            () => extraLocalList
          )
        : undefined

    const outcome = selectEntriesFromCapabilityIndexView({
      view,
      localByKey,
      localIndex,
      input,
      wrapperSupported,
      executionProfile
    })
    const maxMaterialize = outcome.familyOverview
      ? Math.min(outcome.selected.length, 200)
      : Math.max(input.limit * 2, 20)
    const selected = outcome.selected.slice(0, maxMaterialize)
    const { installed, installedByKey } = getInstalledLive()
    const allCandidates = await materializeCandidatesFast(input.runtimeSessionId, selected, {
      installed,
      installedByKey,
      context,
      cwd
    })
    const canInstall = callerCanInstall && profileCanInstall(executionProfile)
    const errors =
      snapshot.metadata.status === 'incomplete' && snapshot.metadata.warnings?.length
        ? [...snapshot.metadata.warnings]
        : []
    const { candidates, nextCursor } = paginateGatedSearchCandidates({
      allCandidates,
      canInstall,
      limit: input.limit,
      runtimeSessionId: input.runtimeSessionId,
      searchState,
      familyOverview: outcome.familyOverview,
      errors,
      didYouMeanFamily: outcome.didYouMeanFamily
    })
    assertCurrent(context)

    recordCapabilityDiagnostic(
      {
        kind: 'capability_search',
        queryLen: input.query.length,
        type: input.type ?? 'all',
        totalMs: Math.max(0, nowHighResMs() - startedAt),
        localHitCount: selected.filter((item) => item.local !== undefined).length,
        catalogHitCount: selected.filter((item) => item.indexEntry !== undefined).length,
        officialTimedOut: false,
        usedBm25Index: outcome.usedBm25Index
      },
      diagnostics
    )

    return {
      candidates,
      errors,
      officialAvailable: view.hasOfficialCatalog,
      canFindExternal: canInstall && candidates.length === 0 && view.hasOfficialCatalog,
      ...(outcome.familyOverview ? { familyOverview: outcome.familyOverview } : {}),
      ...(outcome.didYouMeanFamily ? { didYouMeanFamily: outcome.didYouMeanFamily } : {}),
      ...(nextCursor ? { nextCursor } : {})
    }
  }

  async function search(
    params: unknown,
    context: PhiHostRequestContext
  ): Promise<CapabilitySearchResult> {
    const input = searchInput(params)
    // The calling tool reports when its session cannot install (planning, restricted roles).
    const callerCanInstall = !(isRecord(params) && params.canInstall === false)
    assertCurrent(context)
    if (input.mode === 'detail') {
      const profile = effectiveProfile(input.runtimeSessionId, context)
      const resolvedProfile = toResolvedExecutionProfile(profile)
      const wrapperSupported = profile?.wrapperSupported !== false
      const canInstall = callerCanInstall && profileCanInstall(profile)
      const cwd = deps.resolveCwd?.(input.runtimeSessionId, context)
      if (cwd && deps.localCapabilitiesRevision) {
        trackRevisionChange(cwd, deps.localCapabilitiesRevision(cwd), input.runtimeSessionId)
      }
      const cap = parseCapDetailRef(input.detailRef!)
      if (shouldUseUnifiedIndex()) {
        const snapshot = loadOrBuildCapabilityIndex(deps.agentDir, cwd ? { cwd } : {})
        currentIndexGeneration = snapshot.metadata.indexGeneration
        if (cap && cap.generation !== sanitizeDetailRefGeneration(currentIndexGeneration)) {
          throw new Error(
            '能力详情引用已过期（目录已更新），请重新调用 capability_search 获取最新候选后再查 detail'
          )
        }
      }
      const cached = searchState.getDetail(input.runtimeSessionId, input.detailRef!)
      const validCached =
        cached &&
        (wrapperSupported || cached.type !== 'wrapper') &&
        (!resolvedProfile ||
          isCapabilityCompatibleWithProfile(
            {
              type: cached.type,
              ...(cached.platforms ? { platforms: cached.platforms } : {}),
              ...(cached.executionLocality ? { executionLocality: cached.executionLocality } : {})
            },
            resolvedProfile
          ))
          ? cached
          : undefined
      const rawDetail =
        validCached ??
        (await resolveUncachedDetail(input.runtimeSessionId, input.detailRef!, context))
      if (!rawDetail) {
        throw new Error(
          '未找到对应的能力详情，请先通过 capability_search 获取候选名称后再查 detail'
        )
      }
      const detail = sanitizeDetailForRole(rawDetail, canInstall)
      return { candidates: [], errors: [], officialAvailable: true, canFindExternal: false, detail }
    }
    if (input.mode === 'cursor') {
      const profile = effectiveProfile(input.runtimeSessionId, context)
      const canInstall = callerCanInstall && profileCanInstall(profile)
      const cwd = deps.resolveCwd?.(input.runtimeSessionId, context)
      if (cwd && deps.localCapabilitiesRevision) {
        trackRevisionChange(cwd, deps.localCapabilitiesRevision(cwd), input.runtimeSessionId)
      }
      if (shouldUseUnifiedIndex()) {
        currentIndexGeneration = loadOrBuildCapabilityIndex(deps.agentDir, cwd ? { cwd } : {})
          .metadata.indexGeneration
      }
      const page = searchState.consumeCursor(input.runtimeSessionId, input.cursor!)
      if (!page) throw new Error('分页游标已失效或不存在，请重新发起 capability_search')
      return {
        candidates: gateCandidatesForRole(page.candidates, canInstall),
        errors: [],
        officialAvailable: true,
        canFindExternal: false,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {})
      }
    }
    const profile = effectiveProfile(input.runtimeSessionId, context)
    const wrapperSupported = profile?.wrapperSupported !== false
    if (!wrapperSupported && input.type === 'wrapper') {
      return {
        candidates: [],
        errors: [],
        officialAvailable: true,
        canFindExternal: false,
        notice:
          '当前为 Windows 原生环境，不支持 Nextflow Wrapper；请启用 WSL2 或连接 Linux SSH 主机。'
      }
    }

    if (shouldUseUnifiedIndex()) {
      return searchUnifiedIndex(input, context, wrapperSupported, profile, callerCanInstall)
    }

    const startedAt = nowHighResMs()
    const cwd = deps.resolveCwd?.(input.runtimeSessionId, context)
    const [officialOutcome, loaded, localCapabilities] = await Promise.all([
      executeOfficialSearchWithTimeout(
        deps.searchOfficial,
        input.query,
        input.type,
        officialTimeoutMs,
        context
      ),
      deps.loadRegistries(input.type),
      runLocalCapabilities(input, context, undefined, cwd)
    ])
    const official = officialOutcome.result
    assertCurrent(context)
    const installed = listInstalled()
    const installedByKey = new Map(installed.map((item) => [`${item.type}:${item.id}`, item]))
    const cacheKey = input.type ?? '*'
    const preferred = collectPreferredRegistryEntries(loaded.registries, input.type)
    const localByKey = deduplicateLocalCapabilities(localCapabilities, input.type)
    const resolvedProfile = toResolvedExecutionProfile(profile)
    for (const [k, v] of preferred) {
      if (!wrapperSupported && v.entry.type === 'wrapper') {
        preferred.delete(k)
        continue
      }
      if (resolvedProfile && !isCapabilityCompatibleWithProfile(v.entry, resolvedProfile)) {
        preferred.delete(k)
        continue
      }
      if (v.entry.type === 'wrapper') {
        const rawWk = (v.entry as { wrapperKind?: unknown }).wrapperKind
        const meta = extractWrapperMeta({
          id: v.entry.id,
          title: v.entry.title,
          category: v.entry.category,
          ...(rawWk !== undefined ? { wrapperKind: rawWk as WrapperKind } : {})
        })
        const hasDeclaredKindOrCategory =
          (typeof rawWk === 'string' && rawWk.trim().length > 0) ||
          (rawWk !== undefined && typeof rawWk !== 'string') ||
          (typeof v.entry.category === 'string' && v.entry.category.trim().length > 0)
        if (!meta.wrapperKind && hasDeclaredKindOrCategory) {
          preferred.delete(k)
          continue
        }
        if (input.wrapperKind && meta.wrapperKind !== input.wrapperKind) {
          preferred.delete(k)
          continue
        }
        if (input.familyId && meta.familyId?.toLowerCase() !== input.familyId.toLowerCase()) {
          preferred.delete(k)
          continue
        }
      }
    }
    if (!wrapperSupported) {
      for (const [k, v] of localByKey) if (v.type === 'wrapper') localByKey.delete(k)
    }
    const regFp = registryGenerationFingerprint(loaded.registries, preferred)
    currentIndexGeneration = regFp.split(':').at(-1) ?? 'gen0'
    const regIndex = getCachedIndex(registryIndexCache, cacheKey, regFp, () =>
      [...preferred.values()].map(({ registry, entry }) => ({ ...entry, registry, entry }))
    )
    const localList = [...localByKey.values()]
    const localCacheKey = `${cwd ?? ''}:${cacheKey}`
    const localIndex =
      localList.length > 0
        ? getCachedIndex(
            localIndexCache,
            localCacheKey,
            localCapabilitiesFingerprint(localList),
            () => localList
          )
        : undefined
    const typedOutcome =
      input.type === 'wrapper' && process.env.PHI_TYPED_WRAPPER_SEARCH !== '0'
        ? selectTypedWrapperEntries({
            preferred,
            localByKey,
            regIndex,
            localIndex,
            officialMatches: official.matches,
            input
          })
        : undefined
    const selected: TypedUnifiedSelectionItem[] = (
      typedOutcome?.selected ??
      selectUnifiedEntries({
        preferred,
        localByKey,
        regIndex,
        localIndex,
        query: input.query,
        limit: input.limit + 20,
        officialMatches: official.matches
      })
    ).slice(0, Math.max(input.limit * 3, typedOutcome?.familyOverview ? 120 : 24))
    const allCandidates = await Promise.all(
      selected.map((item) =>
        materializeCandidate(input.runtimeSessionId, item, {
          installed,
          installedByKey,
          context,
          cwd
        })
      )
    )
    const canInstall = callerCanInstall && profileCanInstall(profile)
    const errors = [...loaded.errors, ...(loaded.stateError ? [loaded.stateError] : [])]
    const { candidates, nextCursor } = paginateGatedSearchCandidates({
      allCandidates,
      canInstall,
      limit: input.limit,
      runtimeSessionId: input.runtimeSessionId,
      searchState,
      familyOverview: typedOutcome?.familyOverview,
      errors,
      notice: official.notice,
      didYouMeanFamily: typedOutcome?.didYouMeanFamily
    })
    assertCurrent(context)
    recordCapabilityDiagnostic(
      {
        kind: 'capability_search',
        queryLen: input.query.length,
        type: input.type ?? 'all',
        totalMs: Math.max(0, nowHighResMs() - startedAt),
        localHitCount: selected.filter((item) => item.local !== undefined).length,
        catalogHitCount: selected.filter(
          (item) => item.registry !== undefined && item.entry !== undefined
        ).length,
        officialTimedOut: officialOutcome.timedOut,
        usedBm25Index: regIndex.docCount > 0 || (localIndex?.docCount ?? 0) > 0
      },
      diagnostics
    )
    return {
      candidates,
      errors,
      officialAvailable: official.available,
      canFindExternal:
        canInstall &&
        candidates.length === 0 &&
        loaded.registries.some(isOfficialSource) &&
        !errors.some((error) => /Phi Packages|Phi 官网|official|官方/i.test(error)),
      ...(official.notice ? { notice: official.notice } : {}),
      ...(typedOutcome?.familyOverview ? { familyOverview: typedOutcome.familyOverview } : {}),
      ...(typedOutcome?.didYouMeanFamily
        ? { didYouMeanFamily: typedOutcome.didYouMeanFamily }
        : {}),
      ...(nextCursor ? { nextCursor } : {})
    }
  }

  /** Trusted-host bridge for find_skills results; never register this method as a model tool. */
  function rememberExternalCandidates(
    params: RememberExternalCapabilitiesParams,
    context: PhiHostRequestContext
  ): CapabilitySearchResult {
    const input = searchInput({ ...params, type: 'skill' })
    assertCurrent(context)
    const installed = listInstalled()
    return {
      candidates: selectExternalEntries(
        params.registries,
        input.query,
        input.limit,
        input.type
      ).map(({ registry, entry }) => {
        const candidate = candidatesStore.rememberRegistry(
          input.runtimeSessionId,
          registry,
          entry,
          installed,
          params.prepare
        )
        return { ...candidate, nextAction: computeNextAction(candidate) }
      }),
      errors: [],
      officialAvailable: true,
      canFindExternal: false
    }
  }

  async function install(
    params: unknown,
    context: PhiHostRequestContext
  ): Promise<CapabilityInstallResult> {
    const input = installInput(params)
    if (context.signal?.aborted) return cancelled()
    assertCurrent(context)
    candidatesStore.prune()
    if (input.candidateId.startsWith('local:')) {
      return candidatesStore.resolveLocalInstall(
        input.runtimeSessionId,
        input.candidateId,
        context,
        (type) => runLocalCapabilities({ runtimeSessionId: input.runtimeSessionId, type }, context),
        assertCurrent
      )
    }

    const rawRemembered = candidatesStore.consumeRemembered(
      input.runtimeSessionId,
      input.candidateId
    )
    const parsedOfficial = rawRemembered ? undefined : parseOfficialCandidateId(input.candidateId)
    const candidate = await candidatesStore.resolveRegistryInstall(
      rawRemembered,
      parsedOfficial,
      context,
      assertCurrent
    )
    if (context.signal?.aborted) return cancelled()
    if (!candidate) throw new Error('安装候选无效或已过期；请在当前会话重新搜索')

    let authoritativeSuiteIds: readonly string[] | undefined
    if (candidate.entry.type === 'wrapper' && deps.resolveWrapperSuite) {
      authoritativeSuiteIds = await deps
        .resolveWrapperSuite(
          {
            registry: candidate.registry,
            entry: candidate.entry,
            ...(candidate.suite ? { suite: candidate.suite } : {})
          },
          context.signal
        )
        .catch(() => undefined)
      if (context.signal?.aborted) return cancelled()
      assertCurrent(context)
    }
    const targetEntries = resolveWrapperSuiteEntries(
      candidate.registry,
      candidate.entry,
      authoritativeSuiteIds
    )
    const requests: PackageRequest[] = targetEntries.map((entry) => ({
      type: entry.type,
      id: entry.id,
      version: entry.version
    }))
    const request = requests[0]!
    const plan = planInstallMany(candidate.registry, requests, planningOptions)
    const before = listInstalled()
    const approvedPackages = approvalPackages(plan, targetEntries, before)
    const relevantKeys = relevantPackageKeys(plan, approvedPackages)
    const fingerprint = planFingerprint(plan, before, relevantKeys)
    const existingRoot = before.find(
      (item) =>
        item.type === request.type && item.id === request.id && item.version === request.version
    )
    const authOnlyMcp = await isAuthOnlyMcpInstall(
      plan,
      existingRoot,
      candidate.registry,
      candidate.entry,
      deps,
      packageEnabled,
      context.signal
    )
    if (
      plan.packages.length === 0 &&
      existingRoot &&
      packageEnabled(existingRoot, deps.agentDir) &&
      !authOnlyMcp
    ) {
      return {
        ok: true,
        installed: false,
        status: 'already_ready',
        root: {
          type: existingRoot.type,
          id: existingRoot.id,
          version: existingRoot.version
        },
        message: `能力 ${existingRoot.type}:${existingRoot.id} 已安装并启用，无需重复安装，请直接使用。`
      }
    }
    if (!authOnlyMcp) {
      const approval: CapabilityApprovalRequest = {
        runtimeSessionId: input.runtimeSessionId,
        candidateId: input.candidateId,
        root: plan.root,
        action: plan.packages.length === 0 ? 'enable' : 'install',
        reason: input.reason,
        source: existingRoot?.registry ?? sourceLabel(candidate.registry),
        trust: existingRoot?.trust ?? candidate.registry.trust,
        packages: approvedPackages,
        totalSize: plan.totalSize,
        environments: plan.environments
      }
      assertCurrent(context)
      const approved = await approvalDecision(deps.confirm(approval, context), context.signal)
      if (context.signal?.aborted) return cancelled()
      assertCurrent(context)
      if (approved !== true) {
        return {
          ok: false,
          installed: false,
          status: 'denied',
          message: '用户拒绝安装；请继续使用现有功能'
        }
      }
    }
    return runPackageMutation(async () => {
      if (context.signal?.aborted) return cancelled()
      assertCurrent(context)
      const checkPlan = (registry: LocalRegistry): InstallPlan => {
        const current = planInstallMany(registry, requests, planningOptions)
        if (planFingerprint(current, listInstalled(), relevantKeys) !== fingerprint) {
          throw new Error('安装计划已在审批后发生变化；请重新搜索并请求批准')
        }
        return current
      }
      checkPlan(candidate.registry)
      const beforeQueue = listInstalled()
      const packageType = candidate.entry.type
      const installAction: 'install' | 'upgrade' = beforeQueue.some(
        (item) => item.type === packageType && item.id === candidate.entry.id
      )
        ? 'upgrade'
        : 'install'
      const installJob = deps.installJobs
        ? deps.installJobs.begin({
            pluginId: candidate.entry.id,
            packageType,
            title: candidate.entry.title || candidate.entry.id,
            version: candidate.entry.version,
            action: installAction
          })
        : undefined
      if (deps.installJobs && !installJob) {
        throw new Error(`${candidate.entry.title || candidate.entry.id} 正在安装或更新中。`)
      }
      installJob?.step?.('preparing', candidate.entry.archive)
      let installSucceeded = false
      try {
        const callerOptions = await deps.installerOptions?.(context)
        const baseBuild = callerOptions?.build
        const options: InstallerOptions = {
          ...callerOptions,
          ...planningOptions,
          ...(baseBuild
            ? {
                build: (descriptor, buildOpts) => {
                  installJob?.step?.('building_environment', descriptor.ref)
                  return baseBuild(descriptor, buildOpts)
                }
              }
            : {}),
          beforeCommit: () => {
            assertCurrent(context)
            callerOptions?.beforeCommit?.()
            assertCurrent(context)
          }
        }
        if (context.signal?.aborted) return cancelled()
        assertCurrent(context)
        const prepareWithAbort = async (): Promise<LocalRegistry | undefined> => {
          const prepare = candidate.prepare ?? deps.prepare ?? prepareApprovedContent
          const plannedKeys = new Set(plan.packages.map((entry) => `${entry.type}:${entry.id}`))
          const requestsToPrepare = requests.filter(
            (req, index) => index === 0 || plannedKeys.has(`${req.type}:${req.id}`)
          )
          let nextPrepared = candidate.registry
          try {
            for (const req of requestsToPrepare) {
              installJob?.step?.('downloading', `${req.type}:${req.id}`)
              nextPrepared = await prepare(nextPrepared, req, options, context.signal)
            }
            return nextPrepared
          } catch (error) {
            if (context.signal?.aborted) return undefined
            throw error
          }
        }
        let prepared = candidate.registry
        if (plan.packages.length > 0) {
          const maybePrepared = await prepareWithAbort()
          if (!maybePrepared) return cancelled()
          prepared = maybePrepared
        }
        if (context.signal?.aborted) return cancelled()
        assertCurrent(context)
        const currentPlan = checkPlan(prepared)
        const beforeInstall = listInstalled()
        if (currentPlan.packages.length > 0) {
          installJob?.step?.('unpacking', candidate.entry.archive)
          installJob?.step?.('installing')
          const installOk = await (deps.installPackages ?? installPackages)(currentPlan, options)
            .then(() => true)
            .catch((error: unknown) => {
              if (context.signal?.aborted) return false
              throw error
            })
          if (!installOk) return cancelled()
        }
        if (context.signal?.aborted) return cancelled()
        assertCurrent(context)
        const installed = listInstalled()
        const requestKeySet = new Set(requests.map((req) => `${req.type}:${req.id}`))
        const beforeInstallKeySet = new Set(beforeInstall.map((prev) => `${prev.type}:${prev.id}`))
        for (const item of installed) {
          const itemKey = `${item.type}:${item.id}`
          if (requestKeySet.has(itemKey) || !beforeInstallKeySet.has(itemKey)) {
            enablePackage(item, options)
          }
        }
        if (installed.some((item) => item.type === 'wrapper')) resetWrapperCompositionCatalogCache()
        cachedLocalByGen.clear()
        searchState.invalidate()
        refreshCapabilityIndexInstalledSegment(deps.agentDir)
        const packages = listInstalled()
        const plannedKeySet = new Set(
          currentPlan.packages.map((entry) => `${entry.type}:${entry.id}`)
        )
        const result: Extract<CapabilityInstallResult, { ok: true; installed: true }> = {
          ok: true,
          installed: true,
          root: currentPlan.root,
          packages,
          usage: packages
            .filter((item) => {
              const itemKey = `${item.type}:${item.id}`
              return requestKeySet.has(itemKey) || plannedKeySet.has(itemKey)
            })
            .map((item) => ({
              type: item.type,
              id: item.id,
              path: item.type === 'skill' ? join(item.dir, 'SKILL.md') : item.dir
            }))
        }
        assertCurrent(context)
        installJob?.step?.('activating')
        await deps.afterInstall?.(result, context)
        installSucceeded = true
        installJob?.succeed()
        return result
      } finally {
        if (!installSucceeded) {
          installJob?.fail(installAction === 'upgrade' ? 'upgrade-failed' : 'install-failed')
        }
      }
    })
  }

  function assertCurrent(context: PhiHostRequestContext): void {
    context.signal?.throwIfAborted()
    deps.assertCurrent?.(context)
  }

  return { search, install, rememberExternalCandidates }
}

const searchInput = parseCapabilitySearchInput
