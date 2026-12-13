/**
 * Fingerprint-bound pre-install batch execution runner (§3.6 & §5.1 of
 * docs/design/capability-routing-and-env-parity.zh-CN.md).
 *
 * Opt-in / disabled by default until §5.3 paired replay proves net gain.
 * Enforces strict pre-execution fingerprint verification, topological dependency
 * ordering, cascade skip on failed dependencies, skips already-completed items
 * on retry, and records partial-failure progress without re-running completed items.
 */

import {
  computePreInstallFingerprint,
  preInstallDedupeKey,
  verifyPreInstallExecutionBatch,
  type ApprovedPreInstallBatch,
  type PreInstallItem,
  type PreInstallProgressState
} from '../engine/phi-extension/lib/preinstall-approval'

export interface PreInstallBatchExecutionInput {
  readonly batch: ApprovedPreInstallBatch
  readonly currentPlanRevision: number
  readonly liveItems: readonly PreInstallItem[]
  readonly progress?: PreInstallProgressState
  readonly signal?: AbortSignal
}

export interface PreInstallBatchExecutionResult {
  readonly ok: boolean
  readonly disabled?: true
  readonly installedKeys: readonly string[]
  readonly reusedKeys: readonly string[]
  readonly invalidatedDrift: readonly { readonly packageId: string; readonly reason: string }[]
  readonly progress: PreInstallProgressState
}

function depTupleKey(packageId: string, targetHost: string, scope: string): string {
  return `${packageId}\0${targetHost}\0${scope}`
}

function sortTopologically(items: readonly PreInstallItem[]): {
  readonly ordered: PreInstallItem[]
  readonly cyclicItems: PreInstallItem[]
} {
  const byTuple = new Map<string, PreInstallItem[]>()
  for (const item of items) {
    const tuple = depTupleKey(item.packageId, item.targetHost, item.scope)
    let list = byTuple.get(tuple)
    if (!list) {
      list = []
      byTuple.set(tuple, list)
    }
    list.push(item)
  }

  const visited = new Set<string>()
  const visiting = new Set<string>()
  const cyclicKeys = new Set<string>()
  const cyclicItems: PreInstallItem[] = []
  const ordered: PreInstallItem[] = []

  const visit = (item: PreInstallItem): void => {
    const key = preInstallDedupeKey(item)
    if (visited.has(key)) return
    if (visiting.has(key)) {
      if (!cyclicKeys.has(key)) {
        cyclicKeys.add(key)
        cyclicItems.push(item)
      }
      return
    }
    visiting.add(key)
    for (const depId of item.dependsOn ?? []) {
      const deps = byTuple.get(depTupleKey(depId, item.targetHost, item.scope))
      if (deps) {
        for (const dep of deps) visit(dep)
      }
    }
    visiting.delete(key)
    visited.add(key)
    ordered.push(item)
  }

  for (const item of items) visit(item)
  return { ordered, cyclicItems }
}

export async function runApprovedPreInstallBatch(
  input: PreInstallBatchExecutionInput,
  options: {
    readonly enabled?: boolean
    readonly installItem: (item: PreInstallItem, signal?: AbortSignal) => Promise<void>
  }
): Promise<PreInstallBatchExecutionResult> {
  const completedFingerprints = new Set<string>(input.progress?.completedFingerprints ?? [])
  const failedItems: Record<string, string> = { ...(input.progress?.failedItems ?? {}) }

  if (options.enabled !== true) {
    return {
      ok: false,
      disabled: true,
      installedKeys: [],
      reusedKeys: [],
      invalidatedDrift: [],
      progress: { completedFingerprints, failedItems }
    }
  }

  if (input.batch.blockedRequiredIds.length > 0) {
    return {
      ok: false,
      installedKeys: [],
      reusedKeys: [],
      invalidatedDrift: input.batch.blockedRequiredIds.map((packageId) => ({
        packageId,
        reason: 'required_package_deselected'
      })),
      progress: { completedFingerprints, failedItems }
    }
  }

  const verified = verifyPreInstallExecutionBatch({
    batch: input.batch,
    currentPlanRevision: input.currentPlanRevision,
    liveItems: input.liveItems,
    progress: input.progress
  })

  if (verified.invalidatedDrift.length > 0) {
    return {
      ok: false,
      installedKeys: [],
      reusedKeys: verified.reusedCompleted.map(preInstallDedupeKey),
      invalidatedDrift: verified.invalidatedDrift.map(({ item, reason }) => ({
        packageId: item.packageId,
        reason
      })),
      progress: { completedFingerprints, failedItems }
    }
  }

  const packageIdCounts = new Map<string, number>()
  for (const approvedKey of Object.keys(input.batch.approvedFingerprints)) {
    const pkgId = approvedKey.split('|')[1]
    if (pkgId) packageIdCounts.set(pkgId, (packageIdCounts.get(pkgId) ?? 0) + 1)
  }

  const installedKeys: string[] = []
  const reusedKeys: string[] = []
  for (const reused of verified.reusedCompleted) {
    const key = preInstallDedupeKey(reused)
    reusedKeys.push(key)
    delete failedItems[key]
    if ((packageIdCounts.get(reused.packageId) ?? 0) <= 1) {
      delete failedItems[reused.packageId]
    }
  }

  const { ordered: orderedToInstall, cyclicItems } = sortTopologically(verified.toInstall)
  if (cyclicItems.length > 0) {
    return {
      ok: false,
      installedKeys: [],
      reusedKeys,
      invalidatedDrift: cyclicItems.map((item) => ({
        packageId: item.packageId,
        reason: 'cyclic_dependency'
      })),
      progress: { completedFingerprints, failedItems }
    }
  }
  const failedTuples = new Set<string>()
  let batchFailedCount = 0

  for (const item of orderedToInstall) {
    const key = preInstallDedupeKey(item)
    const tuple = depTupleKey(item.packageId, item.targetHost, item.scope)
    if (input.signal?.aborted) {
      failedItems[key] = 'cancelled'
      failedTuples.add(tuple)
      return {
        ok: false,
        installedKeys,
        reusedKeys,
        invalidatedDrift: [],
        progress: { completedFingerprints, failedItems }
      }
    }
    const failedDep = (item.dependsOn ?? []).find((depId) =>
      failedTuples.has(depTupleKey(depId, item.targetHost, item.scope))
    )
    if (failedDep) {
      failedItems[key] = `dependency_failed:${failedDep}`
      failedTuples.add(tuple)
      batchFailedCount += 1
      continue
    }
    const fp = computePreInstallFingerprint(input.currentPlanRevision, item)
    try {
      await options.installItem(item, input.signal)
      completedFingerprints.add(fp)
      delete failedItems[key]
      if ((packageIdCounts.get(item.packageId) ?? 0) <= 1) {
        delete failedItems[item.packageId]
      }
      installedKeys.push(key)
    } catch (error) {
      failedItems[key] = error instanceof Error ? error.message : String(error)
      failedTuples.add(tuple)
      batchFailedCount += 1
    }
  }

  return {
    ok: batchFailedCount === 0,
    installedKeys,
    reusedKeys,
    invalidatedDrift: [],
    progress: { completedFingerprints, failedItems }
  }
}
