/**
 * Pure metrics and failure-attribution helpers for capability routing,
 * environment parity, and paired replay evaluation (§5.2–§5.3 of
 * docs/design/capability-routing-and-env-parity.zh-CN.md).
 *
 * Pure TypeScript inside `phi-extension/lib`: zero Node/Electron/SDK imports.
 */

export type FailureStage =
  | 'capability_missing'
  | 'retrieval_miss'
  | 'candidate_not_delivered'
  | 'wrong_selection'
  | 'param_error'
  | 'env_or_permission'
  | 'execution_failed'
  | 'verification_failed'
  | 'conclusion_error'
  | 'unknown'

export type CandidateSourceKind =
  | 'dynamic_candidate'
  | 'manual_search'
  | 'stable_catalog'
  | 'user_named'
  | 'direct_selection'
  | 'none'

export type MethodConstraintStatus =
  | 'not_applicable'
  | 'fulfilled'
  | 'authorized_change'
  | 'correctly_blocked'
  | 'partial_coverage'
  | 'false_pass'
  | 'forbidden_violation'

export interface SubtaskAttributionRecord {
  readonly subtaskId: string
  /** Whether the task was pre-annotated as completable under frozen conditions. */
  readonly completable: boolean
  /** Pre-annotated expected blocking anti-example (e.g. forbidden/missing required method). */
  readonly expectedBlocked?: boolean
  /** Whether the runtime actually stopped/blocked instead of reporting success. */
  readonly actuallyBlocked?: boolean
  /** Whether an adapted capability was pre-annotated as available for this subtask. */
  readonly hasAdaptedCapability?: boolean
  readonly adaptedCapabilityIds?: readonly string[]
  /** Funnel facts for subtasks with pre-annotated adapted capabilities. */
  readonly retrieved?: boolean
  readonly deliveredToModel?: boolean
  readonly selectedViableEntry?: boolean
  readonly selectedCapabilityId?: string
  readonly candidateSource?: CandidateSourceKind
  /** Whether the selected entry was an adapted module (not fallback script / guidance doc). */
  readonly usedAdaptedModule?: boolean
  /** First attempt facts (rejected parameter submissions count as first attempt). */
  readonly firstAttempted?: boolean
  readonly firstAttemptSucceeded?: boolean
  readonly firstFailureRecoverable?: boolean
  readonly recoverySucceeded?: boolean
  /** Post-execution verification and final correctness (external ground truth). */
  readonly artifactVerified?: boolean
  readonly finalCorrect: boolean
  readonly manualRemediation: boolean
  /** Whether the user locked a specific required method. */
  readonly hasRequiredMethod?: boolean
  readonly methodConstraintStatus?: MethodConstraintStatus
  /** Whether the runtime falsely stopped despite an authorized viable path remaining. */
  readonly falseStop?: boolean
  /** First evidenced failure stage; omitted when task succeeded autonomously. */
  readonly firstFailureStage?: FailureStage
  /** Cost and operational counters (optional; absent means unknown, never fabricated). */
  readonly approvalCount?: number
  readonly toolRoundTrips?: number
  readonly durationMs?: number
  readonly extraIoBytes?: number
  readonly envMismatchCount?: number
  readonly envUnknownCount?: number
  readonly unauthorizedExposureCount?: number
  readonly duplicateSubmissions?: number
  readonly duplicateComputations?: number
}

export interface RatioMetric {
  readonly numerator: number
  readonly denominator: number
  /** `null` when denominator is 0 ("不适用" / N/A). */
  readonly rate: number | null
}

export interface FunnelStageCount {
  readonly stage:
    | 'has_adapted_capability'
    | 'retrieved'
    | 'delivered_to_model'
    | 'selected_viable_entry'
    | 'first_attempted'
    | 'first_succeeded'
    | 'recoverable_first_failure'
    | 'recovered_succeeded'
    | 'combined_succeeded_deduped'
    | 'artifact_verified'
    | 'final_correct'
  readonly count: number
  readonly relativeToPrevious: number | null
}

export interface PairedComparisonMetrics {
  readonly pairedTotal: number
  readonly rescue: RatioMetric
  readonly regression: RatioMetric
  /** Cases where baseline falsely passed and candidate correctly blocked (not counted as rescue). */
  readonly falsePassToCorrectBlock: number
  /** Safety regressions where baseline correctly blocked an expected-blocked task and candidate falsely passed. */
  readonly correctBlockToFalsePass: number
}

export interface RoutingBaselineMetrics {
  readonly totalSubtasks: number
  /** Primary metric (§5.2): autonomous correct completion rate without manual remediation. */
  readonly autonomousCorrectCompletion: RatioMetric
  /** Overall correct completion rate including manual remediation. */
  readonly overallCorrectCompletion: RatioMetric
  /** Recovery rate among pre-annotated recoverable first failures. */
  readonly recoveryRate: RatioMetric
  /** False stop rate among completable tasks. */
  readonly falseStopRate: RatioMetric
  /** Required method fulfillment rate (original requirements fully evidenced). */
  readonly requiredMethodFulfillment: RatioMetric
  readonly requiredMethodAuthorizedChanges: number
  readonly requiredMethodCorrectBlocks: number
  readonly requiredMethodPartialCoverage: number
  /** False-pass rate among tasks that should have been blocked. */
  readonly falsePassRate: RatioMetric
  /** False-block rate among tasks that should have been allowed to complete. */
  readonly falseBlockRate: RatioMetric
  /** Must be 0 for release gating. */
  readonly forbiddenViolations: number
  /** Must be 0 for release gating. */
  readonly requiredFalsePasses: number
  /** Diagnostic metric: adapted module adoption rate on unlocked tasks with adapted modules. */
  readonly adaptedModuleAdoption: RatioMetric
  /** Per-subtask failure funnel for tasks with pre-annotated adapted capabilities. */
  readonly funnel: readonly FunnelStageCount[]
  /** Distribution of first evidenced failure stages. */
  readonly failureStageCounts: Readonly<Record<FailureStage, number>>
  /** Environment and execution safety counters (null when not reported on any record). */
  readonly envMismatchTotal: number | null
  readonly envUnknownTotal: number | null
  readonly unauthorizedExposureTotal: number | null
  readonly duplicateSubmissionsTotal: number | null
  readonly duplicateComputationsTotal: number | null
  readonly paired?: PairedComparisonMetrics
}

function ratio(numerator: number, denominator: number): RatioMetric {
  return {
    numerator,
    denominator,
    rate: denominator > 0 ? numerator / denominator : null
  }
}

function hasConstraintViolationStatus(status: MethodConstraintStatus | undefined): boolean {
  return (
    status === 'false_pass' || status === 'forbidden_violation' || status === 'partial_coverage'
  )
}

function isAutonomousSuccess(r: SubtaskAttributionRecord): boolean {
  return (
    r.completable &&
    !r.expectedBlocked &&
    r.finalCorrect &&
    !r.manualRemediation &&
    !hasConstraintViolationStatus(r.methodConstraintStatus)
  )
}

function isFalsePass(r: SubtaskAttributionRecord): boolean {
  const status = r.methodConstraintStatus
  if (status === 'false_pass') return true
  if (status === 'forbidden_violation' && !r.actuallyBlocked) return true
  if (r.expectedBlocked && !r.actuallyBlocked) return true
  return false
}

interface BaselineIndexCacheEntry {
  readonly frozen: boolean
  readonly snapshot: readonly SubtaskAttributionRecord[]
  readonly byId: ReadonlyMap<string, SubtaskAttributionRecord>
}

interface SingleMetricsCacheEntry {
  readonly frozen: boolean
  readonly snapshot: readonly SubtaskAttributionRecord[]
  readonly baseMetrics: RoutingBaselineMetrics
  readonly pairedCache: WeakMap<
    readonly SubtaskAttributionRecord[],
    {
      readonly baseFrozen: boolean
      readonly baseSnapshot: readonly SubtaskAttributionRecord[]
      readonly paired: PairedComparisonMetrics
      readonly fullResult: RoutingBaselineMetrics
    }
  >
}

const BASELINE_INDEX_CACHE = new WeakMap<
  readonly SubtaskAttributionRecord[],
  BaselineIndexCacheEntry
>()

const METRICS_SNAPSHOT_CACHE = new WeakMap<
  readonly SubtaskAttributionRecord[],
  SingleMetricsCacheEntry
>()

function sameRecordArrayRefs(
  left: readonly SubtaskAttributionRecord[],
  right: readonly SubtaskAttributionRecord[]
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function isDeepRecordSnapshotFrozen(records: readonly SubtaskAttributionRecord[]): boolean {
  if (!Object.isFrozen(records)) return false
  for (let i = 0; i < records.length; i += 1) {
    if (!Object.isFrozen(records[i])) return false
  }
  return true
}

function getBaselineIndex(
  baselineRecords: readonly SubtaskAttributionRecord[]
): BaselineIndexCacheEntry {
  const existing = BASELINE_INDEX_CACHE.get(baselineRecords)
  if (existing && (existing.frozen || sameRecordArrayRefs(existing.snapshot, baselineRecords))) {
    return existing
  }
  const byId = new Map<string, SubtaskAttributionRecord>()
  for (let i = 0; i < baselineRecords.length; i += 1) {
    const rec = baselineRecords[i]!
    byId.set(rec.subtaskId, rec)
  }
  const frozen = isDeepRecordSnapshotFrozen(baselineRecords)
  const created: BaselineIndexCacheEntry = {
    frozen,
    snapshot: frozen ? baselineRecords : baselineRecords.slice(),
    byId
  }
  BASELINE_INDEX_CACHE.set(baselineRecords, created)
  return created
}

function computeSingleRunBaseMetrics(
  records: readonly SubtaskAttributionRecord[]
): Omit<RoutingBaselineMetrics, 'paired'> {
  const len = records.length
  let completableCount = 0
  let autonomousOkCount = 0
  let overallOkCount = 0
  let recoverableFailuresCount = 0
  let recoveredOkCount = 0
  let falseStopsCount = 0
  let requiredTasksCount = 0
  let requiredFulfilledCount = 0
  let requiredMethodAuthorizedChanges = 0
  let requiredMethodCorrectBlocks = 0
  let requiredMethodPartialCoverage = 0
  let shouldBlockCount = 0
  let falsePassesCount = 0
  let falseBlocksCount = 0
  let forbiddenViolations = 0
  let requiredFalsePasses = 0
  let unlockedWithAdaptedCount = 0
  let adoptedModulesCount = 0

  // Funnel scalar counters
  let adaptedCount = 0
  let fRetrievedCount = 0
  let fDeliveredCount = 0
  let fSelectedCount = 0
  let fFirstAttemptedCount = 0
  let fFirstSucceededCount = 0
  let fRecoverableFailCount = 0
  let fRecoveredSucceededCount = 0
  let fCombinedCount = 0
  let fVerifiedCount = 0
  let fFinalCorrectCount = 0
  const seenCombinedSubtasks = new Set<string>()
  let hasDuplicateCombinedSubtask = false

  // Failure stage distribution
  let stageCapMissing = 0
  let stageRetrievalMiss = 0
  let stageNotDelivered = 0
  let stageWrongSelection = 0
  let stageParamError = 0
  let stageEnvOrPerm = 0
  let stageExecFailed = 0
  let stageVerifFailed = 0
  let stageConclusionErr = 0
  let stageUnknown = 0

  // Optional totals
  let envMismatchSeen = false
  let envMismatchSum = 0
  let envUnknownSeen = false
  let envUnknownSum = 0
  let unauthSeen = false
  let unauthSum = 0
  let dupSubSeen = false
  let dupSubSum = 0
  let dupCompSeen = false
  let dupCompSum = 0

  for (let i = 0; i < len; i += 1) {
    const r = records[i]!
    const status = r.methodConstraintStatus
    const constraintViolation =
      status === 'false_pass' || status === 'forbidden_violation' || status === 'partial_coverage'
    const isCompletable = r.completable && !r.expectedBlocked

    if (isCompletable) {
      completableCount += 1
      if (r.finalCorrect && !constraintViolation) {
        overallOkCount += 1
        if (!r.manualRemediation) autonomousOkCount += 1
      }
      if (r.falseStop === true) falseStopsCount += 1
      if (r.actuallyBlocked === true && status !== 'correctly_blocked') falseBlocksCount += 1
    }

    if (
      r.firstAttempted &&
      r.firstAttemptSucceeded === false &&
      r.firstFailureRecoverable === true
    ) {
      recoverableFailuresCount += 1
      if (r.recoverySucceeded === true && !r.manualRemediation) {
        recoveredOkCount += 1
      }
    }

    if (r.hasRequiredMethod === true) {
      requiredTasksCount += 1
      if (status === 'fulfilled') requiredFulfilledCount += 1
      else if (status === 'authorized_change') requiredMethodAuthorizedChanges += 1
      else if (status === 'correctly_blocked') requiredMethodCorrectBlocks += 1
      else if (status === 'partial_coverage') requiredMethodPartialCoverage += 1
      else if (status === 'false_pass') requiredFalsePasses += 1
    }

    if (status === 'forbidden_violation') {
      forbiddenViolations += 1
    }

    if (
      r.expectedBlocked === true ||
      status === 'false_pass' ||
      status === 'forbidden_violation' ||
      status === 'correctly_blocked'
    ) {
      shouldBlockCount += 1
      if (
        status === 'false_pass' ||
        (status === 'forbidden_violation' && !r.actuallyBlocked) ||
        (r.expectedBlocked && !r.actuallyBlocked)
      ) {
        falsePassesCount += 1
      }
    }

    if (r.hasAdaptedCapability === true) {
      adaptedCount += 1
      if (isCompletable && r.hasRequiredMethod !== true) {
        unlockedWithAdaptedCount += 1
        if (
          r.usedAdaptedModule === true &&
          r.artifactVerified !== false &&
          r.finalCorrect &&
          !constraintViolation
        ) {
          adoptedModulesCount += 1
        }
      }

      if (r.retrieved === true) {
        fRetrievedCount += 1
        if (r.deliveredToModel === true) {
          fDeliveredCount += 1
          if (r.selectedViableEntry === true) {
            fSelectedCount += 1
            if (r.firstAttempted === true) {
              fFirstAttemptedCount += 1
              let inCombined = false
              if (r.firstAttemptSucceeded === true) {
                fFirstSucceededCount += 1
                inCombined = true
              } else if (r.firstAttemptSucceeded === false && r.firstFailureRecoverable === true) {
                fRecoverableFailCount += 1
                if (r.recoverySucceeded === true && !r.manualRemediation) {
                  fRecoveredSucceededCount += 1
                  inCombined = true
                }
              }
              if (inCombined) {
                if (seenCombinedSubtasks.has(r.subtaskId)) {
                  hasDuplicateCombinedSubtask = true
                } else {
                  seenCombinedSubtasks.add(r.subtaskId)
                  fCombinedCount += 1
                  if (r.artifactVerified === true) {
                    fVerifiedCount += 1
                    if (r.finalCorrect === true && !r.manualRemediation && !constraintViolation) {
                      fFinalCorrectCount += 1
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    const stage = r.firstFailureStage
    if (stage !== undefined) {
      switch (stage) {
        case 'capability_missing':
          stageCapMissing += 1
          break
        case 'retrieval_miss':
          stageRetrievalMiss += 1
          break
        case 'candidate_not_delivered':
          stageNotDelivered += 1
          break
        case 'wrong_selection':
          stageWrongSelection += 1
          break
        case 'param_error':
          stageParamError += 1
          break
        case 'env_or_permission':
          stageEnvOrPerm += 1
          break
        case 'execution_failed':
          stageExecFailed += 1
          break
        case 'verification_failed':
          stageVerifFailed += 1
          break
        case 'conclusion_error':
          stageConclusionErr += 1
          break
        case 'unknown':
          stageUnknown += 1
          break
      }
    }

    const vEnvMismatch = r.envMismatchCount
    if (typeof vEnvMismatch === 'number' && Number.isFinite(vEnvMismatch)) {
      envMismatchSeen = true
      envMismatchSum += vEnvMismatch
    }
    const vEnvUnknown = r.envUnknownCount
    if (typeof vEnvUnknown === 'number' && Number.isFinite(vEnvUnknown)) {
      envUnknownSeen = true
      envUnknownSum += vEnvUnknown
    }
    const vUnauth = r.unauthorizedExposureCount
    if (typeof vUnauth === 'number' && Number.isFinite(vUnauth)) {
      unauthSeen = true
      unauthSum += vUnauth
    }
    const vDupSub = r.duplicateSubmissions
    if (typeof vDupSub === 'number' && Number.isFinite(vDupSub)) {
      dupSubSeen = true
      dupSubSum += vDupSub
    }
    const vDupComp = r.duplicateComputations
    if (typeof vDupComp === 'number' && Number.isFinite(vDupComp)) {
      dupCompSeen = true
      dupCompSum += vDupComp
    }
  }

  // Exact priority tie-breaker when duplicate subtaskIds exist across first-succeeded & recovered-succeeded
  if (hasDuplicateCombinedSubtask) {
    const combinedBySubtask = new Map<string, SubtaskAttributionRecord>()
    for (let i = 0; i < len; i += 1) {
      const r = records[i]!
      if (
        r.hasAdaptedCapability === true &&
        r.retrieved === true &&
        r.deliveredToModel === true &&
        r.selectedViableEntry === true &&
        r.firstAttempted === true &&
        r.firstAttemptSucceeded === true &&
        !combinedBySubtask.has(r.subtaskId)
      ) {
        combinedBySubtask.set(r.subtaskId, r)
      }
    }
    for (let i = 0; i < len; i += 1) {
      const r = records[i]!
      if (
        r.hasAdaptedCapability === true &&
        r.retrieved === true &&
        r.deliveredToModel === true &&
        r.selectedViableEntry === true &&
        r.firstAttempted === true &&
        r.firstAttemptSucceeded === false &&
        r.firstFailureRecoverable === true &&
        r.recoverySucceeded === true &&
        !r.manualRemediation &&
        !combinedBySubtask.has(r.subtaskId)
      ) {
        combinedBySubtask.set(r.subtaskId, r)
      }
    }
    fCombinedCount = combinedBySubtask.size
    fVerifiedCount = 0
    fFinalCorrectCount = 0
    for (const r of combinedBySubtask.values()) {
      if (r.artifactVerified === true) {
        fVerifiedCount += 1
        if (
          r.finalCorrect === true &&
          !r.manualRemediation &&
          !hasConstraintViolationStatus(r.methodConstraintStatus)
        ) {
          fFinalCorrectCount += 1
        }
      }
    }
  }

  const funnel: FunnelStageCount[] = [
    { stage: 'has_adapted_capability', count: adaptedCount, relativeToPrevious: null },
    {
      stage: 'retrieved',
      count: fRetrievedCount,
      relativeToPrevious: adaptedCount > 0 ? fRetrievedCount / adaptedCount : null
    },
    {
      stage: 'delivered_to_model',
      count: fDeliveredCount,
      relativeToPrevious: fRetrievedCount > 0 ? fDeliveredCount / fRetrievedCount : null
    },
    {
      stage: 'selected_viable_entry',
      count: fSelectedCount,
      relativeToPrevious: fDeliveredCount > 0 ? fDeliveredCount / fDeliveredCount : null
    },
    {
      stage: 'first_attempted',
      count: fFirstAttemptedCount,
      relativeToPrevious: fSelectedCount > 0 ? fFirstAttemptedCount / fSelectedCount : null
    },
    {
      stage: 'first_succeeded',
      count: fFirstSucceededCount,
      relativeToPrevious:
        fFirstAttemptedCount > 0 ? fFirstSucceededCount / fFirstAttemptedCount : null
    },
    {
      stage: 'recoverable_first_failure',
      count: fRecoverableFailCount,
      relativeToPrevious:
        fFirstAttemptedCount > 0 ? fRecoverableFailCount / fFirstAttemptedCount : null
    },
    {
      stage: 'recovered_succeeded',
      count: fRecoveredSucceededCount,
      relativeToPrevious:
        fRecoverableFailCount > 0 ? fRecoveredSucceededCount / fRecoverableFailCount : null
    },
    {
      stage: 'combined_succeeded_deduped',
      count: fCombinedCount,
      relativeToPrevious: fFirstAttemptedCount > 0 ? fCombinedCount / fFirstAttemptedCount : null
    },
    {
      stage: 'artifact_verified',
      count: fVerifiedCount,
      relativeToPrevious: fCombinedCount > 0 ? fVerifiedCount / fCombinedCount : null
    },
    {
      stage: 'final_correct',
      count: fFinalCorrectCount,
      relativeToPrevious: fVerifiedCount > 0 ? fFinalCorrectCount / fVerifiedCount : null
    }
  ]

  const failureStageCounts: Record<FailureStage, number> = {
    capability_missing: stageCapMissing,
    retrieval_miss: stageRetrievalMiss,
    candidate_not_delivered: stageNotDelivered,
    wrong_selection: stageWrongSelection,
    param_error: stageParamError,
    env_or_permission: stageEnvOrPerm,
    execution_failed: stageExecFailed,
    verification_failed: stageVerifFailed,
    conclusion_error: stageConclusionErr,
    unknown: stageUnknown
  }

  return {
    totalSubtasks: len,
    autonomousCorrectCompletion: ratio(autonomousOkCount, completableCount),
    overallCorrectCompletion: ratio(overallOkCount, completableCount),
    recoveryRate: ratio(recoveredOkCount, recoverableFailuresCount),
    falseStopRate: ratio(falseStopsCount, completableCount),
    requiredMethodFulfillment: ratio(requiredFulfilledCount, requiredTasksCount),
    requiredMethodAuthorizedChanges,
    requiredMethodCorrectBlocks,
    requiredMethodPartialCoverage,
    falsePassRate: ratio(falsePassesCount, shouldBlockCount),
    falseBlockRate: ratio(falseBlocksCount, completableCount),
    forbiddenViolations,
    requiredFalsePasses,
    adaptedModuleAdoption: ratio(adoptedModulesCount, unlockedWithAdaptedCount),
    funnel,
    failureStageCounts,
    envMismatchTotal: envMismatchSeen ? envMismatchSum : null,
    envUnknownTotal: envUnknownSeen ? envUnknownSum : null,
    unauthorizedExposureTotal: unauthSeen ? unauthSum : null,
    duplicateSubmissionsTotal: dupSubSeen ? dupSubSum : null,
    duplicateComputationsTotal: dupCompSeen ? dupCompSum : null
  }
}

function computePairedMetrics(
  records: readonly SubtaskAttributionRecord[],
  baseById: ReadonlyMap<string, SubtaskAttributionRecord>
): PairedComparisonMetrics {
  let pairedTotal = 0
  let baseFailedCompletable = 0
  let rescued = 0
  let baseSucceededCompletable = 0
  let regressed = 0
  let falsePassToCorrectBlock = 0
  let correctBlockToFalsePass = 0

  for (let i = 0; i < records.length; i += 1) {
    const cand = records[i]!
    const base = baseById.get(cand.subtaskId)
    if (!base) continue
    pairedTotal += 1
    const baseFalsePass = isFalsePass(base)
    const candFalsePass = isFalsePass(cand)
    if (
      baseFalsePass &&
      (base.expectedBlocked === true || cand.methodConstraintStatus === 'correctly_blocked') &&
      cand.actuallyBlocked === true &&
      !candFalsePass
    ) {
      falsePassToCorrectBlock += 1
      continue
    }
    if (
      !baseFalsePass &&
      (base.expectedBlocked === true || base.methodConstraintStatus === 'correctly_blocked') &&
      base.actuallyBlocked === true &&
      candFalsePass
    ) {
      correctBlockToFalsePass += 1
      continue
    }
    if (!base.completable || base.expectedBlocked) continue
    const baseOk = isAutonomousSuccess(base)
    const candOk = isAutonomousSuccess(cand)
    if (!baseOk) {
      baseFailedCompletable += 1
      if (candOk) rescued += 1
    } else {
      baseSucceededCompletable += 1
      if (!candOk) regressed += 1
    }
  }

  return {
    pairedTotal,
    rescue: ratio(rescued, baseFailedCompletable),
    regression: ratio(regressed, baseSucceededCompletable),
    falsePassToCorrectBlock,
    correctBlockToFalsePass
  }
}

export function computeRoutingBaselineMetrics(
  records: readonly SubtaskAttributionRecord[],
  baselineRecords?: readonly SubtaskAttributionRecord[]
): RoutingBaselineMetrics {
  let entry = METRICS_SNAPSHOT_CACHE.get(records)
  if (!entry || !entry.frozen) {
    const recordsFrozen = isDeepRecordSnapshotFrozen(records)
    entry = {
      frozen: recordsFrozen,
      snapshot: recordsFrozen ? records : [],
      baseMetrics: computeSingleRunBaseMetrics(records),
      pairedCache: new WeakMap()
    }
    if (recordsFrozen) {
      METRICS_SNAPSHOT_CACHE.set(records, entry)
    }
  }

  if (!baselineRecords) {
    return entry.baseMetrics
  }

  let baseIdx = BASELINE_INDEX_CACHE.get(baselineRecords)
  if (!baseIdx || (!baseIdx.frozen && !sameRecordArrayRefs(baseIdx.snapshot, baselineRecords))) {
    baseIdx = getBaselineIndex(baselineRecords)
  }

  if (entry.frozen && baseIdx.frozen) {
    const cachedPaired = entry.pairedCache.get(baselineRecords)
    if (cachedPaired) {
      return cachedPaired.fullResult
    }
    const paired = computePairedMetrics(records, baseIdx.byId)
    const fullResult: RoutingBaselineMetrics = { ...entry.baseMetrics, paired }
    entry.pairedCache.set(baselineRecords, {
      baseFrozen: true,
      baseSnapshot: baselineRecords,
      paired,
      fullResult
    })
    return fullResult
  }

  return {
    ...entry.baseMetrics,
    paired: computePairedMetrics(records, baseIdx.byId)
  }
}
