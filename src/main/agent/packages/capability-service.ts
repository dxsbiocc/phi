import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import semver from 'semver'

import { isEnabled, setEnabled } from '../enablement'
import {
  getDefaultCapabilityDiagnostics,
  nowHighResMs,
  recordCapabilityDiagnostic
} from '../engine/phi-extension/lib/capability-diagnostics'
import type { PhiHostRequestContext } from '../engine/types'
import { isMcpConnectorUserDisabled, setMcpConnectorEnabled } from '../mcp-connectors'
import { setMcpPackageConfigEnabled } from '../mcp/package-config'
import { setPluginEnabled } from '../plugins/loader'
import { resetWrapperCompositionCatalogCache } from '../wrappers/composition/discovery'
import { invalidateCapabilityIndex } from './capability-index-store'
import {
  createCapabilitySearchSessionState,
  extractWrapperMeta,
  fitCandidatesToTextBudget,
  parseCapabilitySearchInput,
  selectTypedWrapperEntries,
  type TypedUnifiedSelectionItem
} from './wrapper-typed-search'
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
  approvalDecision,
  cancelled,
  isAuthOnlyMcpInstall,
  planFingerprint,
  relevantPackageKeys
} from './capability-service-helpers'
import { prepareContentPackageInstall } from './content-source'
import { listInstalledPackages } from './installed'
import type {
  InstalledPackage,
  InstallerOptions,
  InstallPlan,
  LocalRegistry,
  PackageRequest,
  RegistryPackageEntry
} from './installer-types'
import { isRecord } from './installer-utils'
import {
  deduplicateLocalCapabilities,
  localCapabilitiesFingerprint
} from './local-installed-capabilities'
import { installPackages } from './lifecycle'
import type { PackageType } from './manifest'
import { runPackageMutation } from './mutation-queue'
import { planInstallMany } from './planning'
import { resolveWrapperSuiteEntries } from './wrapper-suite-resolution'
import type {
  CapabilityApprovalPackage,
  CapabilityApprovalRequest,
  CapabilityCandidate,
  CapabilityInstallResult,
  CapabilityPrepare,
  CapabilitySearchResult,
  CapabilityServiceDependencies,
  CapabilityService,
  LocalInstalledCapability,
  RememberExternalCapabilitiesParams
} from './capability-service-types'
import { errorMessage } from '../../../shared/errorCodes'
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
  CapabilityServiceDependencies,
  CapabilityService,
  LocalInstalledCapability,
  RememberExternalCapabilitiesParams
} from './capability-service-types'

const PACKAGE_TYPES = ['wrapper', 'skill', 'plugin', 'mcp'] as const
const MAX_CANDIDATES = 256
const CANDIDATE_LIFETIME_MS = 30 * 60_000
const DEFAULT_OFFICIAL_SEARCH_TIMEOUT_MS = 2_000
const silentLogger = { info: (): void => undefined, warn: (): void => undefined }

type OfficialSearchResult = Awaited<
  ReturnType<NonNullable<CapabilityServiceDependencies['searchOfficial']>>
>

interface CachedSearchIndex<T extends CapabilityMatchEntry> {
  fingerprint: string
  index: CapabilitySearchIndex<T>
}

interface RememberedCandidate {
  sessionId: string
  createdAt: number
  registry: LocalRegistry
  entry: RegistryPackageEntry
  suite?: string
  prepare?: CapabilityPrepare
}

interface RememberedLocalCandidate {
  sessionId: string
  createdAt: number
  type: PackageType
  id: string
  enabled: boolean
}

/** The model can select only opaque candidates produced by a trusted registry search. */
export function createCapabilityService(deps: CapabilityServiceDependencies): CapabilityService {
  const remembered = new Map<string, RememberedCandidate>()
  const rememberedLocal = new Map<string, RememberedLocalCandidate>()
  const searchState = createCapabilitySearchSessionState(() => 'v6')
  const registryIndexCache = new Map<string, CachedSearchIndex<IndexedRegistryEntry>>()
  const localIndexCache = new Map<string, CachedSearchIndex<LocalInstalledCapability>>()
  const registrySnapshots = new WeakMap<
    LocalRegistry,
    { snapshot: LocalRegistry; entryByKey: Map<string, RegistryPackageEntry> }
  >()
  const listInstalled =
    deps.listInstalled ?? (() => listInstalledPackages({ agentDir: deps.agentDir }))
  const planningOptions = { agentDir: deps.agentDir, appVersion: deps.appVersion }
  const diagnostics = deps.diagnostics ?? getDefaultCapabilityDiagnostics()
  const officialTimeoutMs = Math.max(
    1,
    deps.officialSearchTimeoutMs ?? DEFAULT_OFFICIAL_SEARCH_TIMEOUT_MS
  )

  function getRegistrySnapshot(registry: LocalRegistry): {
    snapshot: LocalRegistry
    entryByKey: Map<string, RegistryPackageEntry>
  } {
    let cached = registrySnapshots.get(registry)
    if (!cached) {
      const snapshot = structuredClone(registry)
      const entryByKey = new Map<string, RegistryPackageEntry>()
      for (const item of snapshot.packages) {
        entryByKey.set(`${item.type}:${item.id}:${item.version}`, item)
      }
      cached = { snapshot, entryByKey }
      registrySnapshots.set(registry, cached)
    }
    return cached
  }

  function remember(
    sessionId: string,
    registry: LocalRegistry,
    entry: RegistryPackageEntry,
    installed: InstalledPackage[],
    prepare?: CapabilityPrepare,
    suite?: string,
    installedByKey?: ReadonlyMap<string, InstalledPackage>
  ): CapabilityCandidate {
    pruneCandidates()
    while (remembered.size >= MAX_CANDIDATES) remembered.delete(remembered.keys().next().value!)
    const candidateId = randomUUID()
    const { snapshot, entryByKey } = getRegistrySnapshot(registry)
    const fixedEntry =
      entryByKey.get(`${entry.type}:${entry.id}:${entry.version}`) ?? structuredClone(entry)
    remembered.set(candidateId, {
      sessionId,
      createdAt: Date.now(),
      registry: snapshot,
      entry: fixedEntry,
      ...(suite ? { suite } : {}),
      ...(prepare ? { prepare } : {})
    })
    const current = installedByKey
      ? installedByKey.get(`${entry.type}:${entry.id}`)
      : installed.find((item) => item.type === entry.type && item.id === entry.id)
    return {
      candidateId,
      type: entry.type,
      id: entry.id,
      version: entry.version,
      title: entry.title,
      summary: entry.summary,
      source: sourceLabel(registry),
      trust: registry.trust,
      installed: current !== undefined,
      enabled: current !== undefined && packageEnabled(current, deps.agentDir),
      size: entry.size
    }
  }

  function localCandidateKey(sessionId: string, candidateId: string): string {
    return `${sessionId}\0${candidateId}`
  }

  function rememberLocal(
    sessionId: string,
    localEntry: LocalInstalledCapability
  ): CapabilityCandidate {
    pruneCandidates()
    const candidateId = `local:${localEntry.type}:${localEntry.id}`
    const key = localCandidateKey(sessionId, candidateId)
    rememberedLocal.delete(key)
    while (rememberedLocal.size >= MAX_CANDIDATES) {
      rememberedLocal.delete(rememberedLocal.keys().next().value!)
    }
    rememberedLocal.set(key, {
      sessionId,
      createdAt: Date.now(),
      type: localEntry.type,
      id: localEntry.id,
      enabled: localEntry.enabled
    })
    return {
      candidateId,
      type: localEntry.type,
      id: localEntry.id,
      version: 'local',
      title: localEntry.title,
      summary: localEntry.summary,
      source: localEntry.source ?? 'local',
      trust: 'imported',
      installed: true,
      enabled: localEntry.enabled,
      size: 0,
      ...(localEntry.tools && localEntry.tools.length > 0 ? { tools: [...localEntry.tools] } : {}),
      nextAction: localEntry.enabled ? 'ready' : 'enable'
    }
  }

  function pruneCandidates(): void {
    const now = Date.now()
    for (const [id, candidate] of remembered) {
      if (now - candidate.createdAt > CANDIDATE_LIFETIME_MS) remembered.delete(id)
    }
    for (const [key, candidate] of rememberedLocal) {
      if (now - candidate.createdAt > CANDIDATE_LIFETIME_MS) rememberedLocal.delete(key)
    }
  }

  function runOfficialSearch(
    input: ReturnType<typeof searchInput>,
    context: PhiHostRequestContext
  ): Promise<{ result: OfficialSearchResult; timedOut: boolean }> {
    if (!deps.searchOfficial) {
      return Promise.resolve({ result: { matches: [], available: false }, timedOut: false })
    }
    const controller = new AbortController()
    const onParentAbort = (): void => controller.abort(context.signal?.reason)
    if (context.signal?.aborted) {
      controller.abort(context.signal.reason)
    } else {
      context.signal?.addEventListener('abort', onParentAbort, { once: true })
    }
    let searchPromise: Promise<OfficialSearchResult>
    try {
      searchPromise = deps.searchOfficial(input.query, input.type, controller.signal)
    } catch (error) {
      context.signal?.removeEventListener('abort', onParentAbort)
      return Promise.resolve({
        result: {
          matches: [],
          available: false,
          notice: `官网目录暂不可用：${errorMessage(error)}`
        },
        timedOut: false
      })
    }
    searchPromise.catch(() => undefined)

    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort(new Error('official search timeout'))
        reject(new Error('official search timeout'))
      }, officialTimeoutMs)
      timer.unref?.()
    })

    return Promise.race([searchPromise, timeoutPromise])
      .then((result) => ({ result, timedOut: false }))
      .catch((error): { result: OfficialSearchResult; timedOut: boolean } => {
        if (context.signal?.aborted) {
          throw error
        }
        if (timedOut) {
          return {
            result: {
              matches: [],
              available: false,
              notice: '官网目录响应超时，已展示本地与缓存目录结果'
            },
            timedOut: true
          }
        }
        return {
          result: {
            matches: [],
            available: false,
            notice: `官网目录暂不可用：${errorMessage(error)}`
          },
          timedOut: false
        }
      })
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer)
        context.signal?.removeEventListener('abort', onParentAbort)
      })
  }

  async function runLocalCapabilities(
    input: Pick<ReturnType<typeof searchInput>, 'runtimeSessionId' | 'type'>,
    context: PhiHostRequestContext
  ): Promise<readonly LocalInstalledCapability[]> {
    if (!deps.listLocalInstalledCapabilities) return []
    try {
      const items = await deps.listLocalInstalledCapabilities(
        {
          ...(input.type !== undefined ? { type: input.type } : {}),
          runtimeSessionId: input.runtimeSessionId
        },
        context
      )
      return Array.isArray(items) ? items : []
    } catch {
      return []
    }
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
    cache.set(cacheKey, { fingerprint, index })
    return index
  }

  async function search(
    params: unknown,
    context: PhiHostRequestContext
  ): Promise<CapabilitySearchResult> {
    const input = searchInput(params)
    assertCurrent(context)
    if (input.mode === 'detail') {
      const detail = searchState.getDetail(input.runtimeSessionId, input.detailRef!)
      if (!detail) throw new Error('未找到对应的能力详情，请先通过 capability_search 获取候选名称后再查 detail')
      return { candidates: [], errors: [], officialAvailable: true, canFindExternal: false, detail }
    }
    if (input.mode === 'cursor') {
      const page = searchState.consumeCursor(input.runtimeSessionId, input.cursor!)
      if (!page) throw new Error('分页游标已失效或不存在，请重新发起 capability_search')
      return { candidates: page.candidates, errors: [], officialAvailable: true, canFindExternal: false, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }
    }
    if (deps.executionProfile?.wrapperSupported === false && input.type === 'wrapper') {
      return { candidates: [], errors: [], officialAvailable: true, canFindExternal: false, notice: '当前为 Windows 原生环境，不支持 Nextflow Wrapper；请启用 WSL2 或连接 Linux SSH 主机。' }
    }
    const startedAt = nowHighResMs()
    const [officialOutcome, loaded, localCapabilities] = await Promise.all([
      runOfficialSearch(input, context), deps.loadRegistries(input.type), runLocalCapabilities(input, context)
    ])
    const official = officialOutcome.result
    assertCurrent(context)
    const installed = listInstalled()
    const installedByKey = new Map(installed.map((item) => [`${item.type}:${item.id}`, item]))
    const cacheKey = input.type ?? '*'
    const preferred = collectPreferredRegistryEntries(loaded.registries, input.type)
    const localByKey = deduplicateLocalCapabilities(localCapabilities, input.type)
    if (deps.executionProfile?.wrapperSupported === false) {
      for (const [k, v] of preferred) if (v.entry.type === 'wrapper') preferred.delete(k)
      for (const [k, v] of localByKey) if (v.type === 'wrapper') localByKey.delete(k)
    }
    const regIndex = getCachedIndex(
      registryIndexCache, cacheKey, registryGenerationFingerprint(loaded.registries, preferred),
      () => [...preferred.values()].map(({ registry, entry }) => ({ ...entry, registry, entry }))
    )
    const localList = [...localByKey.values()]
    const localIndex =
      localList.length > 0
        ? getCachedIndex(
            localIndexCache,
            cacheKey,
            localCapabilitiesFingerprint(localList),
            () => localList
          )
        : undefined
    const typedOutcome =
      input.type === 'wrapper' && process.env.PHI_TYPED_WRAPPER_SEARCH !== '0'
        ? selectTypedWrapperEntries({ preferred, localByKey, regIndex, localIndex, officialMatches: official.matches, input })
        : undefined
    const selected: TypedUnifiedSelectionItem[] = (
      typedOutcome?.selected ??
      selectUnifiedEntries({ preferred, localByKey, regIndex, localIndex, query: input.query, limit: input.limit + 20, officialMatches: official.matches })
    ).slice(0, Math.max(input.limit * 3, typedOutcome?.familyOverview ? 120 : 24))
    const allCandidates = await Promise.all(
      selected.map(async ({ registry, entry, suite, local, wrapperKind, familyId, stageNote }) => {
        let built: CapabilityCandidate
        if (registry && entry) {
          const base = remember(input.runtimeSessionId, registry, entry, installed, undefined, suite, installedByKey)
          const shadowed = local
            ? {
                ...base,
                title: local.title.trim().length > 0 && (local.type !== 'mcp' || !local.fallbackSummary || local.title !== local.id) ? local.title : base.title,
                summary: !local.fallbackSummary && local.summary.trim().length > 0 ? local.summary : base.summary,
                installed: true,
                enabled: local.enabled,
                ...(local.tools && local.tools.length > 0 ? { tools: [...local.tools] } : {})
              }
            : base
          if (entry.type !== 'mcp' || !deps.inspectMcpAuth) {
            built = { ...shadowed, nextAction: computeNextAction(shadowed) }
          } else {
            const current = installed.find((item) => item.type === entry.type && item.id === entry.id)
            const auth = await deps.inspectMcpAuth({ registry, entry, installed: current }, context.signal).catch(() => undefined)
            const candidate = auth ? { ...shadowed, ...auth } : shadowed
            built = { ...candidate, nextAction: computeNextAction(candidate) }
          }
        } else {
          built = rememberLocal(input.runtimeSessionId, local!)
        }
        const wMeta = built.type === 'wrapper' && !wrapperKind ? extractWrapperMeta({ id: built.id, title: built.title, tools: built.tools }) : undefined
        const resolvedKind = wrapperKind ?? wMeta?.wrapperKind
        const resolvedFamily = familyId ?? wMeta?.familyId
        const enriched: CapabilityCandidate = {
          ...built,
          ...(resolvedKind ? { wrapperKind: resolvedKind } : {}),
          ...(resolvedFamily ? { familyId: resolvedFamily } : {}),
          ...(stageNote ? { stageNote } : {})
        }
        return { ...enriched, detailRef: searchState.rememberDetail(input.runtimeSessionId, enriched) }
      })
    )
    const candidates = fitCandidatesToTextBudget(allCandidates.slice(0, input.limit))
    const remainingCandidates = allCandidates.slice(candidates.length)
    const nextCursor = remainingCandidates.length > 0 ? searchState.createCursor(input.runtimeSessionId, remainingCandidates, input.limit) : undefined
    assertCurrent(context)
    const localHitCount = selected.filter((item) => item.local !== undefined).length
    const catalogHitCount = selected.filter(
      (item) => item.registry !== undefined && item.entry !== undefined
    ).length
    const totalMs = Math.max(0, nowHighResMs() - startedAt)
    recordCapabilityDiagnostic(
      {
        kind: 'capability_search',
        queryLen: input.query.length,
        type: input.type ?? 'all',
        totalMs,
        localHitCount,
        catalogHitCount,
        officialTimedOut: officialOutcome.timedOut,
        usedBm25Index: regIndex.docCount > 0 || (localIndex?.docCount ?? 0) > 0
      },
      diagnostics
    )
    const errors = [...loaded.errors, ...(loaded.stateError ? [loaded.stateError] : [])]
    return {
      candidates,
      errors,
      officialAvailable: official.available,
      canFindExternal:
        candidates.length === 0 &&
        loaded.registries.some(isOfficialSource) &&
        !errors.some((error) => /Phi Packages|Phi 官网|official|官方/i.test(error)),
      ...(official.notice ? { notice: official.notice } : {}),
      ...(typedOutcome?.familyOverview ? { familyOverview: typedOutcome.familyOverview } : {}),
      ...(typedOutcome?.didYouMeanFamily ? { didYouMeanFamily: typedOutcome.didYouMeanFamily } : {}),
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
        const candidate = remember(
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
    pruneCandidates()
    if (input.candidateId.startsWith('local:')) {
      const rememberedEntry = rememberedLocal.get(
        localCandidateKey(input.runtimeSessionId, input.candidateId)
      )
      let resolvedLocal: { type: PackageType; id: string; enabled: boolean } | undefined =
        rememberedEntry && rememberedEntry.sessionId === input.runtimeSessionId
          ? {
              type: rememberedEntry.type,
              id: rememberedEntry.id,
              enabled: rememberedEntry.enabled
            }
          : undefined
      if (!resolvedLocal) {
        const parsed = parseLocalCandidateId(input.candidateId)
        if (parsed && deps.listLocalInstalledCapabilities) {
          const localCaps = await runLocalCapabilities(
            { runtimeSessionId: input.runtimeSessionId, type: parsed.type },
            context
          )
          if (context.signal?.aborted) return cancelled()
          assertCurrent(context)
          const deduped = deduplicateLocalCapabilities(localCaps, parsed.type)
          const matched = deduped.get(`${parsed.type}:${parsed.id}`)
          if (matched) {
            resolvedLocal = {
              type: matched.type,
              id: matched.id,
              enabled: matched.enabled
            }
          }
        }
      }
      if (!resolvedLocal) {
        throw new Error('安装候选无效或已过期；请在当前会话重新搜索')
      }
      if (resolvedLocal.enabled) {
        return {
          ok: true,
          installed: false,
          status: 'already_ready',
          message: `本地能力 ${resolvedLocal.type}:${resolvedLocal.id} 已就绪，无需重复安装，请直接按其原生协议使用。`
        }
      }
      return {
        ok: false,
        installed: false,
        status: 'manual_enable_required',
        message: `本地能力 ${resolvedLocal.type}:${resolvedLocal.id} 当前处于禁用状态，无法通过远程目录下载；请在 Phi 能力/连接器设置中手动启用后再使用。`
      }
    }
    let candidate = remembered.get(input.candidateId)
    if (candidate && candidate.sessionId === input.runtimeSessionId) {
      remembered.delete(input.candidateId)
    } else {
      candidate = undefined
      const parsedOfficial = parseOfficialCandidateId(input.candidateId)
      if (parsedOfficial) {
        const loaded = await deps.loadRegistries(parsedOfficial.type)
        if (context.signal?.aborted) return cancelled()
        assertCurrent(context)
        const officialRegistries = loaded.registries.filter(isOfficialSource)
        const preferred = collectPreferredRegistryEntries(officialRegistries, parsedOfficial.type)
        const matched = preferred.get(`${parsedOfficial.type}:${parsedOfficial.id}`)
        if (matched) {
          const snapshot = structuredClone(matched.registry)
          const fixedEntry = snapshot.packages.find(
            (item) =>
              item.type === matched.entry.type &&
              item.id === matched.entry.id &&
              item.version === matched.entry.version
          )
          if (fixedEntry) {
            candidate = {
              sessionId: input.runtimeSessionId,
              createdAt: Date.now(),
              registry: snapshot,
              entry: fixedEntry
            }
          }
        }
      }
    }
    if (!candidate) {
      throw new Error('安装候选无效或已过期；请在当前会话重新搜索')
    }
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
    const request = requests[0]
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
      let installSucceeded = false
      try {
        const callerOptions = await deps.installerOptions?.(context)
        const options: InstallerOptions = {
          ...callerOptions,
          ...planningOptions,
          beforeCommit: () => {
            assertCurrent(context)
            callerOptions?.beforeCommit?.()
            assertCurrent(context)
          }
        }
        if (context.signal?.aborted) return cancelled()
        assertCurrent(context)
        let prepared = candidate.registry
        if (plan.packages.length > 0) {
          const prepare = candidate.prepare ?? deps.prepare ?? prepareApprovedContent
          const plannedKeys = new Set(plan.packages.map((entry) => `${entry.type}:${entry.id}`))
          const requestsToPrepare = requests.filter(
            (req, index) => index === 0 || plannedKeys.has(`${req.type}:${req.id}`)
          )
          try {
            for (const req of requestsToPrepare) {
              prepared = await prepare(prepared, req, options, context.signal)
            }
          } catch (error) {
            if (context.signal?.aborted) return cancelled()
            throw error
          }
        }
        if (context.signal?.aborted) return cancelled()
        assertCurrent(context)
        const currentPlan = checkPlan(prepared)
        const beforeInstall = listInstalled()
        if (currentPlan.packages.length > 0) {
          try {
            await (deps.installPackages ?? installPackages)(currentPlan, options)
          } catch (error) {
            if (context.signal?.aborted) return cancelled()
            throw error
          }
        }
        if (context.signal?.aborted) return cancelled()
        assertCurrent(context)
        const installed = listInstalled()
        for (const item of installed) {
          const isRoot = requests.some((req) => req.type === item.type && req.id === item.id)
          const isNew = !beforeInstall.some(
            (previous) => previous.type === item.type && previous.id === item.id
          )
          if (isRoot || isNew) enablePackage(item, options)
        }
        if (installed.some((item) => item.type === 'wrapper')) resetWrapperCompositionCatalogCache()
        invalidateCapabilityIndex(deps.agentDir)
        const packages = listInstalled()
        const result: Extract<CapabilityInstallResult, { ok: true; installed: true }> = {
          ok: true,
          installed: true,
          root: currentPlan.root,
          packages,
          usage: packages
            .filter(
              (item) =>
                requests.some((req) => req.type === item.type && req.id === item.id) ||
                currentPlan.packages.some(
                  (entry) => entry.type === item.type && entry.id === item.id
                )
            )
            .map((item) => ({
              type: item.type,
              id: item.id,
              path: item.type === 'skill' ? join(item.dir, 'SKILL.md') : item.dir
            }))
        }
        assertCurrent(context)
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

async function prepareApprovedContent(
  registry: LocalRegistry,
  request: PackageRequest,
  options: InstallerOptions,
  signal?: AbortSignal
): Promise<LocalRegistry> {
  return prepareContentPackageInstall(registry, request, {
    agentDir: options.agentDir,
    appVersion: options.appVersion,
    fetch: (input, init) =>
      fetch(input, {
        ...init,
        signal: signal
          ? AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])])
          : init?.signal
      })
  })
}

const searchInput = parseCapabilitySearchInput

function installInput(params: unknown): {
  runtimeSessionId: string
  candidateId: string
  reason: string
} {
  if (
    !isRecord(params) ||
    Object.keys(params).some(
      (key) =>
        !['runtimeSessionId', 'candidateId', 'reason', 'toolCallId', 'requestId'].includes(key)
    ) ||
    !validSession(params.runtimeSessionId) ||
    typeof params.candidateId !== 'string' ||
    typeof params.reason !== 'string' ||
    !params.reason.trim() ||
    params.reason.length > 2000
  ) {
    throw new Error('安装参数无效；只能使用搜索返回的候选标识并说明原因')
  }
  return {
    runtimeSessionId: params.runtimeSessionId,
    candidateId: params.candidateId,
    reason: params.reason.trim()
  }
}

function validSession(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
}

function parseLocalCandidateId(candidateId: string): { type: PackageType; id: string } | undefined {
  if (!candidateId.startsWith('local:')) return undefined
  const rest = candidateId.slice('local:'.length)
  const sep = rest.indexOf(':')
  if (sep <= 0 || sep === rest.length - 1) return undefined
  const type = rest.slice(0, sep)
  const id = rest.slice(sep + 1)
  if (!PACKAGE_TYPES.includes(type as PackageType) || !id) return undefined
  return { type: type as PackageType, id }
}

function parseOfficialCandidateId(
  candidateId: string
): { type: PackageType; id: string } | undefined {
  if (!candidateId.startsWith('official:')) return undefined
  const rest = candidateId.slice('official:'.length)
  const sep = rest.indexOf(':')
  if (sep <= 0 || sep === rest.length - 1) return undefined
  const type = rest.slice(0, sep)
  const id = rest.slice(sep + 1)
  if (!PACKAGE_TYPES.includes(type as PackageType) || !id) return undefined
  return { type: type as PackageType, id }
}

function computeNextAction(
  candidate: Pick<CapabilityCandidate, 'installed' | 'enabled' | 'authRequired' | 'authenticated'>
): NonNullable<CapabilityCandidate['nextAction']> {
  if (!candidate.installed) return 'install'
  if (!candidate.enabled) return 'enable'
  if (candidate.authRequired && candidate.authenticated === false) return 'authenticate'
  return 'ready'
}

function sourceLabel(registry: LocalRegistry): string {
  return (
    registry.label ??
    (registry.trust === 'official'
      ? 'Phi Packages'
      : registry.source?.kind === 'github'
        ? registry.source.repo
        : registry.source?.kind === 'team'
          ? `来自 ${registry.source.teamName} 团队`
          : registry.id)
  )
}

function packageEnabled(item: InstalledPackage, agentDir: string): boolean {
  if (item.type === 'mcp' && isMcpConnectorUserDisabled(item.id, agentDir)) return false
  return (
    item.enabled !== false &&
    isEnabled(
      { key: `${item.type}:${item.id}`, source: 'installed-package' },
      { agentDir, logger: silentLogger }
    )
  )
}

function enablePackage(item: InstalledPackage, options: InstallerOptions): void {
  if (item.type === 'plugin') {
    const result = setPluginEnabled(item.id, true, options)
    if (!result.ok) throw new Error(result.errors.map((problem) => problem.message).join('; '))
  } else {
    setEnabled(`${item.type}:${item.id}`, true, {
      agentDir: options.agentDir,
      logger: silentLogger
    })
    if (item.type === 'mcp') {
      setMcpConnectorEnabled(item.id, true, undefined, options.agentDir)
      setMcpPackageConfigEnabled(item.id, true, options.agentDir)
    }
  }
}

function approvalPackages(
  plan: InstallPlan,
  roots: readonly RegistryPackageEntry[],
  installed: InstalledPackage[]
): CapabilityApprovalPackage[] {
  const selected = new Map(plan.packages.map((entry) => [`${entry.type}:${entry.id}`, entry]))
  const result = new Map<string, CapabilityApprovalPackage>()
  function visit(entry: RegistryPackageEntry): void {
    const key = `${entry.type}:${entry.id}`
    if (result.has(key)) return
    const already = installed.find(
      (item) => item.type === entry.type && item.id === entry.id && item.version === entry.version
    )
    result.set(key, {
      type: entry.type,
      id: entry.id,
      version: entry.version,
      title: entry.title,
      source: already?.registry ?? sourceLabel(plan.registry),
      trust: already?.trust ?? plan.registry.trust,
      size: already ? 0 : entry.size,
      alreadyInstalled: Boolean(already)
    })
    for (const dependency of entry.dependsOn) {
      const planned = selected.get(`${dependency.type}:${dependency.id}`)
      const present = installed.find(
        (item) =>
          item.type === dependency.type &&
          item.id === dependency.id &&
          semver.satisfies(item.version, dependency.version)
      )
      const child =
        planned ??
        plan.registry.packages.find(
          (item) =>
            item.type === dependency.type &&
            item.id === dependency.id &&
            item.version === present?.version
        )
      if (child) visit(child)
      else if (present)
        result.set(`${present.type}:${present.id}`, {
          type: present.type,
          id: present.id,
          version: present.version,
          title: present.title,
          source: present.registry,
          trust: present.trust,
          size: 0,
          alreadyInstalled: true
        })
    }
  }
  for (const root of roots) visit(root)
  return [...result.values()]
}
