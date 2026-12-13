/**
 * Pre-install approval fingerprint binding, subset dependency closure
 * recomputation, and partial-failure resume state (§3.6 & §5.1 of
 * docs/design/capability-routing-and-env-parity.zh-CN.md).
 *
 * Pure TypeScript module inside `phi-extension/lib`.
 */

export interface PreInstallItem {
  readonly packageId: string
  readonly version: string
  readonly source: string
  readonly trustLevel: 'official' | 'verified' | 'community' | 'local'
  readonly targetHost: string
  readonly scope: 'project' | 'user' | 'run'
  readonly envLockDigest: string
  readonly dependsOn?: readonly string[]
  readonly requiredByPlan?: boolean
  /** Dynamic dependencies that cannot be stably resolved ahead of time fall back to single-item approval. */
  readonly dynamicDependencies?: boolean
}

export interface ApprovedPreInstallBatch {
  readonly planRevision: number
  readonly approvedFingerprints: Readonly<Record<string, string>>
  readonly approvedItemKeys: readonly string[]
  readonly singleApprovalFallbackIds: readonly string[]
  readonly blockedRequiredIds: readonly string[]
}

export interface PreInstallProgressState {
  readonly completedFingerprints: ReadonlySet<string>
  readonly failedItems: Readonly<Record<string, string>>
}

function stableHash(input: string): string {
  // Deterministic 64-bit FNV-1a hex digest (pure TS, zero Node crypto dependency)
  let h1 = 0x811c9dc5
  let h2 = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c ^ (i & 0xff)
    h2 = Math.imul(h2, 0x01000193)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export function preInstallDedupeKey(item: PreInstallItem): string {
  return `${item.source}|${item.packageId}|${item.version}|${item.targetHost}|${item.scope}`
}

/**
 * Binds an installation item's approval fingerprint to
 * `{ planRevision, source, packageId, version, targetHost, scope, envLockDigest, dependsOn }` (§3.6).
 */
export function computePreInstallFingerprint(
  planRevision: number,
  item: PreInstallItem
): string {
  const deps = [...new Set(item.dependsOn ?? [])].sort().join(',')
  return stableHash(
    [
      String(planRevision),
      item.source,
      item.trustLevel,
      item.packageId,
      item.version,
      item.targetHost,
      item.scope,
      item.envLockDigest,
      item.dynamicDependencies ? 'dyn1' : 'dyn0',
      deps
    ].join('\0')
  )
}

/**
 * Recomputes the exact deduplicated dependency closure for a user-selected subset
 * of pre-install items, separates dynamic-dependency items into single-item
 * approval fallback, and flags any deselected required items (§3.6 & §5.1).
 */
export function buildApprovedPreInstallBatch(options: {
  readonly planRevision: number
  readonly allItems: readonly PreInstallItem[]
  readonly selectedPackageIds: readonly string[]
}): ApprovedPreInstallBatch {
  const { planRevision, allItems, selectedPackageIds } = options
  const byKey = new Map<string, PreInstallItem>()
  const byPackageId = new Map<string, PreInstallItem[]>()
  for (const item of allItems) {
    const key = preInstallDedupeKey(item)
    if (!byKey.has(key)) {
      byKey.set(key, item)
      const list = byPackageId.get(item.packageId) ?? []
      list.push(item)
      byPackageId.set(item.packageId, list)
    }
  }

  // Expand dependency closure keyed by full dedupeKey so multi-host / multi-scope /
  // multi-source items sharing a packageId are never dropped.
  const closureKeys = new Set<string>()
  const queue: PreInstallItem[] = []
  const selectedSet = new Set(selectedPackageIds)
  for (const item of byKey.values()) {
    if (selectedSet.has(item.packageId) || selectedSet.has(preInstallDedupeKey(item))) {
      queue.push(item)
    }
  }

  while (queue.length > 0) {
    const item = queue.shift()!
    const key = preInstallDedupeKey(item)
    if (closureKeys.has(key)) continue
    closureKeys.add(key)
    for (const depId of item.dependsOn ?? []) {
      const candidates = byPackageId.get(depId) ?? []
      const sameHostScope = candidates.filter(
        (c) => c.targetHost === item.targetHost && c.scope === item.scope
      )
      const resolved = sameHostScope.length > 0 ? sameHostScope : candidates
      for (const dep of resolved) {
        if (!closureKeys.has(preInstallDedupeKey(dep))) queue.push(dep)
      }
    }
  }

  const approvedFingerprints: Record<string, string> = {}
  const approvedItemKeys: string[] = []
  const singleApprovalFallbackIds: string[] = []
  const fallbackPackageIds = new Set<string>()

  for (const key of closureKeys) {
    const item = byKey.get(key)
    if (!item) continue
    if (item.dynamicDependencies) {
      if (!fallbackPackageIds.has(item.packageId)) {
        fallbackPackageIds.add(item.packageId)
        singleApprovalFallbackIds.push(item.packageId)
      }
      continue
    }
    approvedItemKeys.push(key)
    approvedFingerprints[key] = computePreInstallFingerprint(planRevision, item)
  }

  const approvedKeySet = new Set(approvedItemKeys)
  const blockedRequiredSet = new Set<string>()
  for (const item of byKey.values()) {
    if (item.requiredByPlan && !approvedKeySet.has(preInstallDedupeKey(item))) {
      blockedRequiredSet.add(item.packageId)
    }
  }

  return {
    planRevision,
    approvedFingerprints,
    approvedItemKeys,
    singleApprovalFallbackIds,
    blockedRequiredIds: [...blockedRequiredSet]
  }
}

export interface PreInstallExecutionPlan {
  readonly toInstall: readonly PreInstallItem[]
  readonly reusedCompleted: readonly PreInstallItem[]
  readonly invalidatedDrift: readonly { readonly item: PreInstallItem; readonly reason: string }[]
}

/**
 * Verifies live pre-install items against an approved batch before execution
 * and skips already-completed items whose fingerprints still match (§3.6 & §5.1).
 */
export function verifyPreInstallExecutionBatch(options: {
  readonly batch: ApprovedPreInstallBatch
  readonly currentPlanRevision: number
  readonly liveItems: readonly PreInstallItem[]
  readonly progress?: PreInstallProgressState
}): PreInstallExecutionPlan {
  const { batch, currentPlanRevision, liveItems, progress } = options
  const toInstall: PreInstallItem[] = []
  const reusedCompleted: PreInstallItem[] = []
  const invalidatedDrift: Array<{ item: PreInstallItem; reason: string }> = []
  const seenKeys = new Set<string>()
  const dedupedLive: PreInstallItem[] = []

  for (const item of liveItems) {
    const key = preInstallDedupeKey(item)
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    dedupedLive.push(item)
  }

  const fallbackSet = new Set(batch.singleApprovalFallbackIds)
  const invalidatedPkgIds = new Set<string>()
  const preliminaryValid: Array<{ item: PreInstallItem; currentFp: string }> = []

  for (const item of dedupedLive) {
    if (item.dynamicDependencies) {
      invalidatedPkgIds.add(item.packageId)
      invalidatedDrift.push({
        item,
        reason: 'Item has dynamic dependencies and requires single-item approval.'
      })
      continue
    }
    const key = preInstallDedupeKey(item)
    const approvedFp = batch.approvedFingerprints[key]
    if (!approvedFp) {
      invalidatedPkgIds.add(item.packageId)
      invalidatedDrift.push({
        item,
        reason: 'Item was not included in the approved pre-install batch.'
      })
      continue
    }
    const currentFp = computePreInstallFingerprint(currentPlanRevision, item)
    if (currentFp !== approvedFp) {
      invalidatedPkgIds.add(item.packageId)
      invalidatedDrift.push({
        item,
        reason:
          'Approval invalidated because planRevision, targetHost, version, envLockDigest, or dependency closure changed.'
      })
      continue
    }
    preliminaryValid.push({ item, currentFp })
  }

  // Propagate transitive dependency invalidation / fallback to dependents
  let changed = true
  const invalidEntries = new Set<PreInstallItem>()
  while (changed) {
    changed = false
    for (const entry of preliminaryValid) {
      if (invalidEntries.has(entry.item)) continue
      const brokenDep = (entry.item.dependsOn ?? []).find(
        (dep) => invalidatedPkgIds.has(dep) || fallbackSet.has(dep)
      )
      if (brokenDep) {
        invalidEntries.add(entry.item)
        invalidatedPkgIds.add(entry.item.packageId)
        invalidatedDrift.push({
          item: entry.item,
          reason: `Dependency "${brokenDep}" was invalidated or requires single-item approval.`
        })
        changed = true
      }
    }
  }

  for (const { item, currentFp } of preliminaryValid) {
    if (invalidEntries.has(item)) continue
    if (progress?.completedFingerprints.has(currentFp)) {
      reusedCompleted.push(item)
      continue
    }
    toInstall.push(item)
  }

  return { toInstall, reusedCompleted, invalidatedDrift }
}
