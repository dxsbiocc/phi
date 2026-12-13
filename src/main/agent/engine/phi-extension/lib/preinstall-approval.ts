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
  const deps = [...(item.dependsOn ?? [])].sort().join(',')
  return stableHash(
    [
      String(planRevision),
      item.source,
      item.packageId,
      item.version,
      item.targetHost,
      item.scope,
      item.envLockDigest,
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
  const byId = new Map<string, PreInstallItem>()
  for (const item of allItems) {
    if (!byId.has(item.packageId)) byId.set(item.packageId, item)
  }

  // Expand dependency closure for selected subset
  const closureIds = new Set<string>()
  const queue = [...selectedPackageIds]
  while (queue.length > 0) {
    const id = queue.shift()!
    if (closureIds.has(id)) continue
    const item = byId.get(id)
    if (!item) continue
    closureIds.add(id)
    for (const dep of item.dependsOn ?? []) {
      if (!closureIds.has(dep) && byId.has(dep)) queue.push(dep)
    }
  }

  const dedupedKeys = new Set<string>()
  const approvedFingerprints: Record<string, string> = {}
  const approvedItemKeys: string[] = []
  const singleApprovalFallbackIds: string[] = []

  for (const id of closureIds) {
    const item = byId.get(id)
    if (!item) continue
    if (item.dynamicDependencies) {
      singleApprovalFallbackIds.push(item.packageId)
      continue
    }
    const key = preInstallDedupeKey(item)
    if (dedupedKeys.has(key)) continue
    dedupedKeys.add(key)
    approvedItemKeys.push(key)
    approvedFingerprints[key] = computePreInstallFingerprint(planRevision, item)
  }

  const blockedRequiredIds = allItems
    .filter((item) => item.requiredByPlan && !closureIds.has(item.packageId))
    .map((item) => item.packageId)

  return {
    planRevision,
    approvedFingerprints,
    approvedItemKeys,
    singleApprovalFallbackIds,
    blockedRequiredIds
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

  for (const item of liveItems) {
    const key = preInstallDedupeKey(item)
    const approvedFp = batch.approvedFingerprints[key]
    if (!approvedFp) {
      invalidatedDrift.push({
        item,
        reason: 'Item was not included in the approved pre-install batch.'
      })
      continue
    }
    const currentFp = computePreInstallFingerprint(currentPlanRevision, item)
    if (currentFp !== approvedFp) {
      invalidatedDrift.push({
        item,
        reason:
          'Approval invalidated because planRevision, targetHost, version, envLockDigest, or dependency closure changed.'
      })
      continue
    }
    if (progress?.completedFingerprints.has(currentFp)) {
      reusedCompleted.push(item)
      continue
    }
    toInstall.push(item)
  }

  return { toInstall, reusedCompleted, invalidatedDrift }
}
