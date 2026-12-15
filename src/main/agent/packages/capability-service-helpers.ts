import { createHash } from 'node:crypto'

import type {
  CapabilityApprovalPackage,
  CapabilityInstallResult,
  CapabilityServiceDependencies
} from './capability-service-types'
import type {
  InstalledPackage,
  InstallPlan,
  LocalRegistry,
  RegistryPackageEntry
} from './installer-types'
import { isRecord } from './installer-utils'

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
