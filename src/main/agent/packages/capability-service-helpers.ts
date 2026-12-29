import { createHash, randomUUID } from 'node:crypto'

import semver from 'semver'

import { errorMessage } from '../../../shared/errorCodes'
import { isEnabled, setEnabled } from '../enablement'
import { stableJson } from '../engine/phi-extension/lib/capability-text-utils'
import {
  resolveExecutionProfile,
  type ExecutionProfile
} from '../engine/phi-extension/lib/execution-profile'
import type { PhiHostRequestContext } from '../engine/types'
import {
  isInjectedMcpServer,
  isMcpConnectorUserDisabled,
  readDisabledMcpServerNames,
  setMcpConnectorEnabled
} from '../mcp-connectors'
import { readMcpConfig, setMcpPackageConfigEnabled } from '../mcp/package-config'
import { setPluginEnabled } from '../plugins/loader'
import { isRemoteProjectAnchorPath } from '../remote-project-anchor'
import type { TypedUnifiedSelectionItem } from './capability-index-search'
import type { CapabilityIndexEntry } from './capability-index-store'
import { collectPreferredRegistryEntries, isOfficialSource } from './capability-search-selection'
import {
  fitCandidatesToTextBudget,
  scoreDirectDetailTarget,
  type CapabilitySearchSessionState
} from './capability-search-state'
import type {
  CapabilityApprovalPackage,
  CapabilityCandidate,
  CapabilityFamilyOverview,
  CapabilityInstallResult,
  CapabilityPrepare,
  CapabilitySearchResult,
  CapabilityServiceDependencies,
  LocalInstalledCapability
} from './capability-service-types'
import { prepareContentPackageInstall } from './content-source'
import type {
  InstalledPackage,
  InstallerOptions,
  InstallPlan,
  LocalRegistry,
  PackageRequest,
  RegistryPackageEntry
} from './installer-types'
import { isRecord } from './installer-utils'
import { deduplicateLocalCapabilities } from './local-installed-capabilities'
import type { PackageType } from './manifest'
import type { LoadedKnownRegistries } from './registries'
import { extractWrapperMeta } from './wrapper-typed-search'

const PACKAGE_TYPES = ['wrapper', 'skill', 'plugin', 'mcp'] as const
const MAX_CANDIDATES = 256
const CANDIDATE_LIFETIME_MS = 30 * 60_000
const silentLogger = { info: (): void => undefined, warn: (): void => undefined }

export interface RememberedCandidate {
  sessionId: string
  createdAt: number
  registry?: LocalRegistry
  entry?: RegistryPackageEntry
  deferred?: { type: PackageType; id: string; version?: string }
  suite?: string
  prepare?: CapabilityPrepare
}

export interface CandidateMemoryStore {
  prune(): void
  rememberRegistry(
    sessionId: string,
    registry: LocalRegistry,
    entry: RegistryPackageEntry,
    installed: InstalledPackage[],
    prepare?: CapabilityPrepare,
    suite?: string,
    installedByKey?: ReadonlyMap<string, InstalledPackage>
  ): CapabilityCandidate
  rememberDeferredIndex(
    sessionId: string,
    entry: CapabilityIndexEntry,
    installedByKey: ReadonlyMap<string, InstalledPackage>,
    suite?: string
  ): CapabilityCandidate
  rememberLocal(
    sessionId: string,
    localEntry: LocalInstalledCapability,
    cwd?: string
  ): CapabilityCandidate
  consumeRemembered(sessionId: string, candidateId: string): RememberedCandidate | undefined
  resolveLocalInstall(
    sessionId: string,
    candidateId: string,
    context: PhiHostRequestContext,
    runLocal: (type?: PackageType) => Promise<readonly LocalInstalledCapability[]>,
    assertCurrent: (ctx: PhiHostRequestContext) => void
  ): Promise<CapabilityInstallResult>
  resolveRegistryInstall(
    candidate: RememberedCandidate | undefined,
    fallbackOfficial: { type: PackageType; id: string } | undefined,
    context: PhiHostRequestContext,
    assertCurrent: (ctx: PhiHostRequestContext) => void
  ): Promise<
    | {
        registry: LocalRegistry
        entry: RegistryPackageEntry
        suite?: string
        prepare?: CapabilityPrepare
      }
    | undefined
  >
}

export function createCandidateMemoryStore(
  deps: CapabilityServiceDependencies
): CandidateMemoryStore {
  const remembered = new Map<string, RememberedCandidate>()
  const rememberedLocal = new Map<
    string,
    { sessionId: string; createdAt: number; type: PackageType; id: string; enabled: boolean }
  >()
  const registrySnapshots = new WeakMap<
    LocalRegistry,
    { snapshot: LocalRegistry; entryByKey: Map<string, RegistryPackageEntry> }
  >()

  function prune(): void {
    const now = Date.now()
    for (const [id, candidate] of remembered) {
      if (now - candidate.createdAt > CANDIDATE_LIFETIME_MS) remembered.delete(id)
    }
    for (const [key, candidate] of rememberedLocal) {
      if (now - candidate.createdAt > CANDIDATE_LIFETIME_MS) rememberedLocal.delete(key)
    }
  }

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

  function copyCandidateRoutingFields(entry: {
    tools?: readonly string[]
    wrapperKind?: CapabilityCandidate['wrapperKind']
    familyId?: string
    stage?: string
    useWhen?: readonly string[]
    avoidWhen?: readonly string[]
    inputs?: readonly string[]
    outputs?: readonly string[]
    requiredSteps?: readonly string[]
    optionalSteps?: readonly string[]
    platforms?: readonly string[]
    executionLocality?: string
  }): Partial<CapabilityCandidate> {
    const out: Record<string, unknown> = {}
    for (const key of ['wrapperKind', 'familyId', 'stage', 'executionLocality'] as const) {
      if (entry[key]) out[key] = entry[key]
    }
    for (const key of [
      'tools',
      'useWhen',
      'avoidWhen',
      'inputs',
      'outputs',
      'requiredSteps',
      'optionalSteps',
      'platforms'
    ] as const) {
      const arr = entry[key]
      if (arr && arr.length > 0) out[key] = [...arr]
    }
    return out as Partial<CapabilityCandidate>
  }

  const localKey = (sessionId: string, candidateId: string): string =>
    `${sessionId}\0${candidateId}`

  return {
    prune,
    rememberRegistry(sessionId, registry, entry, installed, prepare, suite, installedByKey) {
      prune()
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
        size: entry.size,
        ...copyCandidateRoutingFields(entry)
      }
    },
    rememberDeferredIndex(sessionId, entry, installedByKey, suite) {
      prune()
      while (remembered.size >= MAX_CANDIDATES) remembered.delete(remembered.keys().next().value!)
      const candidateId = randomUUID()
      remembered.set(candidateId, {
        sessionId,
        createdAt: Date.now(),
        deferred: {
          type: entry.type,
          id: entry.id,
          ...(entry.version ? { version: entry.version } : {})
        },
        ...(suite ? { suite } : {})
      })
      const current = installedByKey.get(`${entry.type}:${entry.id}`)
      const trust = entry.trust ?? 'official'
      const source =
        entry.source === 'official_package' ? 'Phi Packages' : entry.source || 'Phi Packages'
      return {
        candidateId,
        type: entry.type,
        id: entry.id,
        version: entry.version ?? current?.version ?? '1.0.0',
        title: entry.name,
        summary: entry.summary,
        source,
        trust,
        installed: current !== undefined || entry.installed === true,
        enabled:
          current !== undefined ? packageEnabled(current, deps.agentDir) : entry.installed === true,
        size: entry.size ?? 0,
        ...copyCandidateRoutingFields(entry)
      }
    },
    rememberLocal(sessionId, localEntry, cwd) {
      prune()
      const liveLocal = refreshLocalLiveEnabled(localEntry, deps, cwd)
      const candidateId = `local:${liveLocal.type}:${liveLocal.id}`
      const key = localKey(sessionId, candidateId)
      rememberedLocal.delete(key)
      while (rememberedLocal.size >= MAX_CANDIDATES) {
        rememberedLocal.delete(rememberedLocal.keys().next().value!)
      }
      rememberedLocal.set(key, {
        sessionId,
        createdAt: Date.now(),
        type: liveLocal.type,
        id: liveLocal.id,
        enabled: liveLocal.enabled
      })
      return {
        candidateId,
        type: liveLocal.type,
        id: liveLocal.id,
        version: 'local',
        title: liveLocal.title,
        summary: liveLocal.summary,
        source: liveLocal.source ?? 'local',
        trust: 'imported',
        installed: true,
        enabled: liveLocal.enabled,
        size: 0,
        ...(liveLocal.tools && liveLocal.tools.length > 0 ? { tools: [...liveLocal.tools] } : {}),
        nextAction: liveLocal.enabled ? 'ready' : 'enable'
      }
    },
    consumeRemembered(sessionId, candidateId) {
      const raw = remembered.get(candidateId)
      if (raw && raw.sessionId === sessionId) {
        remembered.delete(candidateId)
        return raw
      }
      return undefined
    },
    async resolveLocalInstall(sessionId, candidateId, context, runLocal, assertCurrent) {
      const rememberedEntry = rememberedLocal.get(localKey(sessionId, candidateId))
      let resolvedLocal: { type: PackageType; id: string; enabled: boolean } | undefined =
        rememberedEntry && rememberedEntry.sessionId === sessionId
          ? { type: rememberedEntry.type, id: rememberedEntry.id, enabled: rememberedEntry.enabled }
          : undefined
      if (!resolvedLocal) {
        const parsed = parseLocalCandidateId(candidateId)
        if (parsed && deps.listLocalInstalledCapabilities) {
          const localCaps = await runLocal(parsed.type)
          if (context.signal?.aborted) return cancelled()
          assertCurrent(context)
          const matched = deduplicateLocalCapabilities(localCaps, parsed.type).get(
            `${parsed.type}:${parsed.id}`
          )
          if (matched) {
            resolvedLocal = { type: matched.type, id: matched.id, enabled: matched.enabled }
          }
        }
      }
      if (!resolvedLocal) throw new Error('安装候选无效或已过期；请在当前会话重新搜索')
      if (resolvedLocal.enabled) {
        return {
          ok: true,
          installed: false,
          status: 'already_ready',
          root: {
            type: resolvedLocal.type,
            id: resolvedLocal.id
          },
          message: `本地能力 ${resolvedLocal.type}:${resolvedLocal.id} 已就绪，无需重复安装，请直接按其原生协议使用。`
        }
      }
      return {
        ok: false,
        installed: false,
        status: 'manual_enable_required',
        message: `本地能力 ${resolvedLocal.type}:${resolvedLocal.id} 当前处于禁用状态，无法通过远程目录下载；请在 Phi 能力/连接器设置中手动启用后再使用。`
      }
    },
    async resolveRegistryInstall(candidate, fallbackOfficial, context, assertCurrent) {
      if (candidate?.registry && candidate.entry) {
        return {
          registry: candidate.registry,
          entry: candidate.entry,
          ...(candidate.suite ? { suite: candidate.suite } : {}),
          ...(candidate.prepare ? { prepare: candidate.prepare } : {})
        }
      }
      const target = candidate?.deferred ?? fallbackOfficial
      if (!target) return undefined
      const loaded = await deps.loadRegistries(target.type)
      if (context.signal?.aborted) return undefined
      assertCurrent(context)
      const registries = fallbackOfficial
        ? loaded.registries.filter(isOfficialSource)
        : loaded.registries
      const desiredVersion = candidate?.deferred?.version
      let matched:
        { registry: (typeof registries)[number]; entry: RegistryPackageEntry } | undefined
      if (desiredVersion) {
        for (const reg of registries) {
          const exact = reg.packages.find(
            (item) =>
              item.type === target.type && item.id === target.id && item.version === desiredVersion
          )
          if (exact) {
            matched = { registry: reg, entry: exact }
            break
          }
        }
      }
      if (!matched) {
        const preferred = collectPreferredRegistryEntries(registries, target.type)
        matched = preferred.get(`${target.type}:${target.id}`)
      }
      if (!matched) return undefined
      const snapshot = structuredClone(matched.registry)
      const fixedEntry = snapshot.packages.find(
        (item) =>
          item.type === matched.entry.type &&
          item.id === matched.entry.id &&
          item.version === matched.entry.version
      )
      if (!fixedEntry) return undefined
      return {
        registry: snapshot,
        entry: fixedEntry,
        ...(candidate?.suite ? { suite: candidate.suite } : {}),
        ...(candidate?.prepare ? { prepare: candidate.prepare } : {})
      }
    }
  }
}

export type OfficialSearchResult = Awaited<
  ReturnType<NonNullable<CapabilityServiceDependencies['searchOfficial']>>
>

export function relevantPackageKeys(
  plan: InstallPlan,
  packages: readonly CapabilityApprovalPackage[]
): Set<string> {
  const keys = new Set<string>([`${plan.root.type}:${plan.root.id}`])
  for (const entry of plan.packages) keys.add(`${entry.type}:${entry.id}`)
  for (const entry of packages) keys.add(`${entry.type}:${entry.id}`)
  return keys
}

export function planFingerprint(
  plan: InstallPlan,
  installed: InstalledPackage[],
  relevantKeys: ReadonlySet<string>
): string {
  const keys = new Set(relevantKeys)
  keys.add(`${plan.root.type}:${plan.root.id}`)
  for (const entry of plan.packages) keys.add(`${entry.type}:${entry.id}`)
  return createHash('sha256')
    .update(
      stableJson({
        root: plan.root,
        packages: plan.packages.map((entry) => ({ ...entry, sourceRegistry: undefined })),
        installed: installed
          .filter((item) => keys.has(`${item.type}:${item.id}`))
          .map((item) => ({
            type: item.type,
            id: item.id,
            version: item.version,
            sha256: item.sha256,
            enabled: item.enabled
          }))
          .sort((left, right) =>
            `${left.type}:${left.id}`.localeCompare(`${right.type}:${right.id}`)
          )
      })
    )
    .digest('hex')
}

export function approvalDecision(
  decision: Promise<boolean>,
  signal?: AbortSignal
): Promise<boolean> {
  if (!signal) return decision
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void decision.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export async function isAuthOnlyMcpInstall(
  plan: InstallPlan,
  existingRoot: InstalledPackage | undefined,
  registry: LocalRegistry,
  entry: RegistryPackageEntry,
  deps: CapabilityServiceDependencies,
  isPackageEnabled: (item: InstalledPackage, agentDir: string) => boolean,
  signal?: AbortSignal
): Promise<boolean> {
  if (
    plan.packages.length > 0 ||
    existingRoot?.type !== 'mcp' ||
    !isPackageEnabled(existingRoot, deps.agentDir) ||
    !deps.inspectMcpAuth
  ) {
    return false
  }
  const info = await deps
    .inspectMcpAuth({ registry, entry, installed: existingRoot }, signal)
    .catch(() => undefined)
  return Boolean(info?.authRequired && info.authenticated === false)
}

export function cancelled(): Extract<CapabilityInstallResult, { ok: false }> {
  return {
    ok: false,
    installed: false,
    status: 'cancelled',
    message: '安装已取消；请继续使用现有功能'
  }
}

function validSession(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
}

export function installInput(params: unknown): {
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

function parsePrefixedCandidateId(
  candidateId: string,
  prefix: 'local:' | 'official:'
): { type: PackageType; id: string } | undefined {
  if (!candidateId.startsWith(prefix)) return undefined
  const rest = candidateId.slice(prefix.length)
  const sep = rest.indexOf(':')
  if (sep <= 0 || sep === rest.length - 1) return undefined
  const type = rest.slice(0, sep)
  const id = rest.slice(sep + 1)
  if (!PACKAGE_TYPES.includes(type as PackageType) || !id) return undefined
  return { type: type as PackageType, id }
}

export function parseLocalCandidateId(
  candidateId: string
): { type: PackageType; id: string } | undefined {
  return parsePrefixedCandidateId(candidateId, 'local:')
}

export function parseOfficialCandidateId(
  candidateId: string
): { type: PackageType; id: string } | undefined {
  return parsePrefixedCandidateId(candidateId, 'official:')
}

export function computeNextAction(
  candidate: Pick<CapabilityCandidate, 'installed' | 'enabled' | 'authRequired' | 'authenticated'>
): NonNullable<CapabilityCandidate['nextAction']> {
  if (!candidate.installed) return 'install'
  if (!candidate.enabled) return 'enable'
  if (candidate.authRequired && candidate.authenticated === false) return 'authenticate'
  return 'ready'
}

export function sourceLabel(registry: LocalRegistry): string {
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

export function packageEnabled(item: InstalledPackage, agentDir: string): boolean {
  if (item.type === 'mcp' && isMcpConnectorUserDisabled(item.id, agentDir)) return false
  const source =
    item.type === 'wrapper' && item.registry === 'bundled-wrappers'
      ? 'bundled'
      : 'installed-package'
  return (
    item.enabled !== false &&
    isEnabled({ key: `${item.type}:${item.id}`, source }, { agentDir, logger: silentLogger })
  )
}

export function installedEnablementFingerprint(
  installed: readonly InstalledPackage[],
  agentDir: string
): string {
  return installed
    .map((item) => `${item.type}:${item.id}:${item.version}:${packageEnabled(item, agentDir) ? 1 : 0}`)
    .sort()
    .join('|')
}

export function enablePackage(item: InstalledPackage, options: InstallerOptions): void {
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

export function approvalPackages(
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

const uncacheableLocalCapabilityLists = new WeakSet<readonly LocalInstalledCapability[]>()

export function markUncacheableLocalCapabilities<T extends readonly LocalInstalledCapability[]>(
  list: T
): T {
  uncacheableLocalCapabilityLists.add(list)
  return list
}

export function isUncacheableLocalCapabilities(list: readonly LocalInstalledCapability[]): boolean {
  return uncacheableLocalCapabilityLists.has(list)
}

function isRemoteProjectSkill(
  local: LocalInstalledCapability,
  agentDir: string,
  cwd?: string
): boolean {
  return Boolean(local.source === 'project' && cwd && isRemoteProjectAnchorPath(cwd, agentDir))
}

function refreshLocalMcpEnabled(
  local: LocalInstalledCapability,
  agentDir: string
): LocalInstalledCapability {
  try {
    const config = readMcpConfig(agentDir)
    const raw = isRecord(config.mcpServers) ? config.mcpServers[local.id] : undefined
    if (!isRecord(raw)) return local
    const disabled = new Set(readDisabledMcpServerNames(agentDir))
    const enabled = isInjectedMcpServer(local.id, raw, disabled.has(local.id))
    return enabled === local.enabled ? local : { ...local, enabled }
  } catch {
    return local
  }
}

export function refreshLocalLiveEnabled(
  local: LocalInstalledCapability,
  deps: Pick<CapabilityServiceDependencies, 'agentDir' | 'cacheLocalByGeneration'>,
  cwd?: string
): LocalInstalledCapability {
  if (!deps.cacheLocalByGeneration) return local
  if (local.type === 'skill' && (local.source === 'project' || local.source === 'user')) {
    if (isRemoteProjectSkill(local, deps.agentDir, cwd)) return local
    try {
      const enabled = isEnabled(
        { key: `skill:${local.id}`, source: local.source },
        { agentDir: deps.agentDir, ...(cwd ? { projectDir: cwd } : {}), logger: silentLogger }
      )
      return enabled === local.enabled ? local : { ...local, enabled }
    } catch {
      return local
    }
  }
  if (local.type === 'mcp' && local.source === 'local') {
    return refreshLocalMcpEnabled(local, deps.agentDir)
  }
  return local
}

export function shadowCandidateWithLocal(
  base: CapabilityCandidate,
  local: LocalInstalledCapability | undefined
): CapabilityCandidate {
  if (!local) return base
  return {
    ...base,
    title:
      local.title.trim().length > 0 &&
      (local.type !== 'mcp' || !local.fallbackSummary || local.title !== local.id)
        ? local.title
        : base.title,
    summary:
      !local.fallbackSummary && local.summary.trim().length > 0 ? local.summary : base.summary,
    installed: true,
    enabled: local.enabled,
    ...(local.tools && local.tools.length > 0 ? { tools: [...local.tools] } : {})
  }
}

export function executeOfficialSearchWithTimeout(
  searchOfficial: CapabilityServiceDependencies['searchOfficial'],
  query: string,
  type: PackageType | undefined,
  officialTimeoutMs: number,
  context: PhiHostRequestContext
): Promise<{ result: OfficialSearchResult; timedOut: boolean }> {
  if (!searchOfficial) {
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
    searchPromise = searchOfficial(query, type, controller.signal)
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
      if (context.signal?.aborted) throw error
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

function buildScoredDetailCandidate(
  rawTarget: string,
  item: {
    type: 'wrapper' | 'mcp' | 'plugin' | 'skill'
    id: string
    title: string
    category?: string
    tools?: readonly string[]
  },
  base: TypedUnifiedSelectionItem
): { rank: number; item: TypedUnifiedSelectionItem } {
  const wMeta =
    item.type === 'wrapper'
      ? extractWrapperMeta({
          id: item.id,
          title: item.title,
          ...(item.category ? { category: item.category } : {}),
          ...(item.tools ? { tools: item.tools } : {})
        })
      : undefined
  const rank = scoreDirectDetailTarget(rawTarget, {
    type: item.type,
    id: item.id,
    wrapperKind: wMeta?.wrapperKind
  })
  return {
    rank,
    item: {
      ...base,
      ...(wMeta?.wrapperKind ? { wrapperKind: wMeta.wrapperKind } : {}),
      ...(wMeta?.familyId ? { familyId: wMeta.familyId } : {})
    }
  }
}

export function findDirectDetailInRegistries(
  loaded: LoadedKnownRegistries,
  localByKey: Map<string, LocalInstalledCapability>,
  rawTarget: string,
  wrapperSupported: boolean
): TypedUnifiedSelectionItem | undefined {
  const preferred = collectPreferredRegistryEntries(loaded.registries)
  if (!wrapperSupported) {
    for (const [k, v] of preferred) if (v.entry.type === 'wrapper') preferred.delete(k)
    for (const [k, v] of localByKey) if (v.type === 'wrapper') localByKey.delete(k)
  }
  let bestRank = 0
  let bestItem: TypedUnifiedSelectionItem | undefined
  const seenKeys = new Set<string>()
  for (const [key, { registry, entry }] of preferred) {
    seenKeys.add(key)
    const local = localByKey.get(key)
    const scored = buildScoredDetailCandidate(rawTarget, entry, {
      registry,
      entry,
      ...(local ? { local } : {})
    })
    if (scored.rank > bestRank) {
      bestRank = scored.rank
      bestItem = scored.item
    }
  }
  for (const [key, local] of localByKey) {
    if (seenKeys.has(key)) continue
    const scored = buildScoredDetailCandidate(rawTarget, local, { local })
    if (scored.rank > bestRank) {
      bestRank = scored.rank
      bestItem = scored.item
    }
  }
  return bestItem
}

export async function prepareApprovedContent(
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

export function toResolvedExecutionProfile(
  profile: CapabilityServiceDependencies['executionProfile']
): ExecutionProfile | undefined {
  if (!profile) return undefined
  return resolveExecutionProfile({
    platform: profile.platform,
    hostKind: profile.hostKind === 'ssh' || profile.hostKind === 'wsl2' ? profile.hostKind : 'local'
  })
}

export function isCandidateActionablyReady(
  candidate: Pick<CapabilityCandidate, 'installed' | 'enabled' | 'nextAction'>
): boolean {
  return (
    candidate.installed === true &&
    candidate.enabled === true &&
    candidate.nextAction !== 'install' &&
    candidate.nextAction !== 'enable' &&
    candidate.nextAction !== 'authenticate'
  )
}

export function gateCandidatesForRole(
  candidates: readonly CapabilityCandidate[],
  canInstall: boolean
): CapabilityCandidate[] {
  return canInstall
    ? [...candidates]
    : candidates.map((c) => (isCandidateActionablyReady(c) ? c : { ...c, candidateId: '' }))
}

export function sanitizeDetailForRole(
  detail: NonNullable<CapabilitySearchResult['detail']>,
  canInstall: boolean
): NonNullable<CapabilitySearchResult['detail']> {
  if (canInstall || isCandidateActionablyReady(detail)) return detail
  const rest = { ...detail }
  const nextAction = rest.nextAction
  delete rest.candidateId
  if (nextAction && nextAction !== 'ready') delete rest.nextAction
  const mentionsInstall =
    typeof detail.invoke === 'string' && detail.invoke.includes('capability_install')
  const invoke = !detail.installed
    ? 'Not installed; installation requires an execution role with capability_install enabled.'
    : !detail.enabled
      ? 'Installed but currently disabled; enabling requires an execution role with capability_install enabled.'
      : nextAction === 'authenticate' || mentionsInstall
        ? 'Installed but not yet authenticated; authentication requires an execution role with capability_install enabled.'
        : detail.invoke
  return { ...rest, invoke }
}

export function paginateGatedSearchCandidates(params: {
  allCandidates: readonly CapabilityCandidate[]
  canInstall: boolean
  limit: number
  runtimeSessionId: string
  searchState: CapabilitySearchSessionState
  familyOverview?: CapabilityFamilyOverview
  errors?: readonly string[]
  notice?: string
  didYouMeanFamily?: string
}): { candidates: CapabilityCandidate[]; nextCursor?: string } {
  const gatedSlice = gateCandidatesForRole(
    params.allCandidates.slice(0, params.limit),
    params.canInstall
  )
  const extraEnvelopeLen =
    (params.errors && params.errors.length > 0 ? JSON.stringify(params.errors).length + 12 : 0) +
    (params.notice ? JSON.stringify(params.notice).length + 12 : 0) +
    (params.didYouMeanFamily ? JSON.stringify(params.didYouMeanFamily).length + 22 : 0)
  const baseReserve = params.familyOverview
    ? JSON.stringify({
        family: params.familyOverview.familyId,
        totalVisible: params.familyOverview.totalVisible,
        operations: params.familyOverview.operations
      }).length + 192
    : 256
  const candidates = fitCandidatesToTextBudget(
    gatedSlice,
    undefined,
    baseReserve + extraEnvelopeLen
  )
  // Store ungated remaining candidates in the cursor so role/mode toggles between pages
  // (e.g. exiting Plan Mode) always enforce live `canInstall` gating on consumption.
  const remaining = params.allCandidates.slice(candidates.length)
  const nextCursor =
    remaining.length > 0
      ? params.searchState.createCursor(params.runtimeSessionId, remaining, params.limit)
      : undefined
  return { candidates, ...(nextCursor ? { nextCursor } : {}) }
}
