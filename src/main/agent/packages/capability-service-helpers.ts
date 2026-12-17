import { createHash } from 'node:crypto'

import semver from 'semver'

import { isEnabled, setEnabled } from '../enablement'
import { isMcpConnectorUserDisabled, setMcpConnectorEnabled } from '../mcp-connectors'
import { setMcpPackageConfigEnabled } from '../mcp/package-config'
import { setPluginEnabled } from '../plugins/loader'
import type {
  CapabilityApprovalPackage,
  CapabilityCandidate,
  CapabilityInstallResult,
  CapabilityServiceDependencies
} from './capability-service-types'
import type {
  InstalledPackage,
  InstallerOptions,
  InstallPlan,
  LocalRegistry,
  RegistryPackageEntry
} from './installer-types'
import { isRecord } from './installer-utils'
import type { PackageType } from './manifest'

const PACKAGE_TYPES = ['wrapper', 'skill', 'plugin', 'mcp'] as const
const silentLogger = { info: (): void => undefined, warn: (): void => undefined }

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

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    isRecord(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]])
        )
      : item
  )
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

export function parseLocalCandidateId(
  candidateId: string
): { type: PackageType; id: string } | undefined {
  if (!candidateId.startsWith('local:')) return undefined
  const rest = candidateId.slice('local:'.length)
  const sep = rest.indexOf(':')
  if (sep <= 0 || sep === rest.length - 1) return undefined
  const type = rest.slice(0, sep)
  const id = rest.slice(sep + 1)
  if (!PACKAGE_TYPES.includes(type as PackageType) || !id) return undefined
  return { type: type as PackageType, id }
}

export function parseOfficialCandidateId(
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
  return (
    item.enabled !== false &&
    isEnabled(
      { key: `${item.type}:${item.id}`, source: 'installed-package' },
      { agentDir, logger: silentLogger }
    )
  )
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
