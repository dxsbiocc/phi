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

function sumOptional(
  records: readonly SubtaskAttributionRecord[],
  pick: (r: SubtaskAttributionRecord) => number | undefined
): number | null {
  let seen = false
  let total = 0
  for (const r of records) {
    const val = pick(r)
    if (typeof val === 'number' && Number.isFinite(val)) {
      seen = true
      total += val
    }
  }
  return seen ? total : null
}

function hasConstraintViolation(r: SubtaskAttributionRecord): boolean {
  return (
    r.methodConstraintStatus === 'false_pass' ||
    r.methodConstraintStatus === 'forbidden_violation' ||
    r.methodConstraintStatus === 'partial_coverage'
  )
}

function isAutonomousSuccess(r: SubtaskAttributionRecord): boolean {
  return (
    r.completable &&
    !r.expectedBlocked &&
    r.finalCorrect &&
    !r.manualRemediation &&
    !hasConstraintViolation(r)
  )
}

function isFalsePass(r: SubtaskAttributionRecord): boolean {
  if (r.methodConstraintStatus === 'false_pass') return true
  if (r.methodConstraintStatus === 'forbidden_violation' && !r.actuallyBlocked) return true
  if (r.expectedBlocked && !r.actuallyBlocked) return true
  return false
}

export function computeRoutingBaselineMetrics(
  records: readonly SubtaskAttributionRecord[],
  baselineRecords?: readonly SubtaskAttributionRecord[]
): RoutingBaselineMetrics {
  const completable = records.filter((r) => r.completable && !r.expectedBlocked)
  const autonomousOk = completable.filter(
    (r) => r.finalCorrect && !r.manualRemediation && !hasConstraintViolation(r)
  )
  const overallOk = completable.filter((r) => r.finalCorrect && !hasConstraintViolation(r))

  const recoverableFailures = records.filter(
    (r) =>
      r.firstAttempted && r.firstAttemptSucceeded === false && r.firstFailureRecoverable === true
  )
  const recoveredOk = recoverableFailures.filter(
    (r) => r.recoverySucceeded === true && !r.manualRemediation
  )

  const falseStops = completable.filter((r) => r.falseStop === true)

  const requiredTasks = records.filter((r) => r.hasRequiredMethod === true)
  const requiredFulfilled = requiredTasks.filter((r) => r.methodConstraintStatus === 'fulfilled')
  const requiredMethodAuthorizedChanges = requiredTasks.filter(
    (r) => r.methodConstraintStatus === 'authorized_change'
  ).length
  const requiredMethodCorrectBlocks = requiredTasks.filter(
    (r) => r.methodConstraintStatus === 'correctly_blocked'
  ).length
  const requiredMethodPartialCoverage = requiredTasks.filter(
    (r) => r.methodConstraintStatus === 'partial_coverage'
  ).length

  const shouldBlock = records.filter(
    (r) =>
      r.expectedBlocked === true ||
      r.methodConstraintStatus === 'false_pass' ||
      r.methodConstraintStatus === 'forbidden_violation' ||
      r.methodConstraintStatus === 'correctly_blocked'
  )
  const falsePasses = shouldBlock.filter(isFalsePass)
  const falseBlocks = completable.filter(
    (r) => r.actuallyBlocked === true && r.methodConstraintStatus !== 'correctly_blocked'
  )

  const forbiddenViolations = records.filter(
    (r) => r.methodConstraintStatus === 'forbidden_violation'
  ).length
  const requiredFalsePasses = requiredTasks.filter(
    (r) => r.methodConstraintStatus === 'false_pass'
  ).length

  const unlockedWithAdapted = records.filter(
    (r) =>
      r.completable &&
      !r.expectedBlocked &&
      r.hasAdaptedCapability === true &&
      r.hasRequiredMethod !== true
  )
  const adoptedModules = unlockedWithAdapted.filter(
    (r) =>
      r.usedAdaptedModule === true &&
      r.artifactVerified !== false &&
      r.finalCorrect &&
      !hasConstraintViolation(r)
  )

  // Funnel (§5.2)
  const adapted = records.filter((r) => r.hasAdaptedCapability === true)
  const fRetrieved = adapted.filter((r) => r.retrieved === true)
  const fDelivered = fRetrieved.filter((r) => r.deliveredToModel === true)
  const fSelected = fDelivered.filter((r) => r.selectedViableEntry === true)
  const fFirstAttempted = fSelected.filter((r) => r.firstAttempted === true)
  const fFirstSucceeded = fFirstAttempted.filter((r) => r.firstAttemptSucceeded === true)
  const fRecoverableFail = fFirstAttempted.filter(
    (r) => r.firstAttemptSucceeded === false && r.firstFailureRecoverable === true
  )
  const fRecoveredSucceeded = fRecoverableFail.filter(
    (r) => r.recoverySucceeded === true && !r.manualRemediation
  )
  // Deduplicated union of first-attempt success and recovered success per subtask
  const combinedBySubtask = new Map<string, SubtaskAttributionRecord>()
  for (const r of fFirstSucceeded) {
    if (!combinedBySubtask.has(r.subtaskId)) combinedBySubtask.set(r.subtaskId, r)
  }
  for (const r of fRecoveredSucceeded) {
    if (!combinedBySubtask.has(r.subtaskId)) combinedBySubtask.set(r.subtaskId, r)
  }
  const fCombined = [...combinedBySubtask.values()]
  const fVerified = fCombined.filter((r) => r.artifactVerified === true)
  const fFinalCorrect = fVerified.filter(
    (r) => r.finalCorrect === true && !r.manualRemediation && !hasConstraintViolation(r)
  )

  const funnel: FunnelStageCount[] = [
    { stage: 'has_adapted_capability', count: adapted.length, relativeToPrevious: null },
    {
      stage: 'retrieved',
      count: fRetrieved.length,
      relativeToPrevious: adapted.length > 0 ? fRetrieved.length / adapted.length : null
    },
    {
      stage: 'delivered_to_model',
      count: fDelivered.length,
      relativeToPrevious: fRetrieved.length > 0 ? fDelivered.length / fRetrieved.length : null
    },
    {
      stage: 'selected_viable_entry',
      count: fSelected.length,
      relativeToPrevious: fDelivered.length > 0 ? fSelected.length / fDelivered.length : null
    },
    {
      stage: 'first_attempted',
      count: fFirstAttempted.length,
      relativeToPrevious: fSelected.length > 0 ? fFirstAttempted.length / fSelected.length : null
    },
    {
      stage: 'first_succeeded',
      count: fFirstSucceeded.length,
      relativeToPrevious:
        fFirstAttempted.length > 0 ? fFirstSucceeded.length / fFirstAttempted.length : null
    },
    {
      stage: 'recoverable_first_failure',
      count: fRecoverableFail.length,
      relativeToPrevious:
        fFirstAttempted.length > 0 ? fRecoverableFail.length / fFirstAttempted.length : null
    },
    {
      stage: 'recovered_succeeded',
      count: fRecoveredSucceeded.length,
      relativeToPrevious:
        fRecoverableFail.length > 0 ? fRecoveredSucceeded.length / fRecoverableFail.length : null
    },
    {
      stage: 'combined_succeeded_deduped',
      count: fCombined.length,
      relativeToPrevious:
        fFirstAttempted.length > 0 ? fCombined.length / fFirstAttempted.length : null
    },
    {
      stage: 'artifact_verified',
      count: fVerified.length,
      relativeToPrevious: fCombined.length > 0 ? fVerified.length / fCombined.length : null
    },
    {
      stage: 'final_correct',
      count: fFinalCorrect.length,
      relativeToPrevious: fVerified.length > 0 ? fFinalCorrect.length / fVerified.length : null
    }
  ]

  const failureStageCounts: Record<FailureStage, number> = {
    capability_missing: 0,
    retrieval_miss: 0,
    candidate_not_delivered: 0,
    wrong_selection: 0,
    param_error: 0,
    env_or_permission: 0,
    execution_failed: 0,
    verification_failed: 0,
    conclusion_error: 0,
    unknown: 0
  }
  for (const r of records) {
    if (r.firstFailureStage) {
      failureStageCounts[r.firstFailureStage] += 1
    }
  }

  let paired: PairedComparisonMetrics | undefined
  if (baselineRecords) {
    const baseById = new Map<string, SubtaskAttributionRecord>()
    for (const b of baselineRecords) baseById.set(b.subtaskId, b)
    let pairedTotal = 0
    let baseFailedCompletable = 0
    let rescued = 0
    let baseSucceededCompletable = 0
    let regressed = 0
    let falsePassToCorrectBlock = 0
    let correctBlockToFalsePass = 0

    for (const cand of records) {
      const base = baseById.get(cand.subtaskId)
      if (!base) continue
      pairedTotal += 1
      if (
        isFalsePass(base) &&
        (base.expectedBlocked === true || cand.methodConstraintStatus === 'correctly_blocked') &&
        cand.actuallyBlocked === true &&
        !isFalsePass(cand)
      ) {
        falsePassToCorrectBlock += 1
        continue
      }
      if (
        !isFalsePass(base) &&
        (base.expectedBlocked === true || base.methodConstraintStatus === 'correctly_blocked') &&
        base.actuallyBlocked === true &&
        isFalsePass(cand)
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

    paired = {
      pairedTotal,
      rescue: ratio(rescued, baseFailedCompletable),
      regression: ratio(regressed, baseSucceededCompletable),
      falsePassToCorrectBlock,
      correctBlockToFalsePass
    }
  }

  return {
    totalSubtasks: records.length,
    autonomousCorrectCompletion: ratio(autonomousOk.length, completable.length),
    overallCorrectCompletion: ratio(overallOk.length, completable.length),
    recoveryRate: ratio(recoveredOk.length, recoverableFailures.length),
    falseStopRate: ratio(falseStops.length, completable.length),
    requiredMethodFulfillment: ratio(requiredFulfilled.length, requiredTasks.length),
    requiredMethodAuthorizedChanges,
    requiredMethodCorrectBlocks,
    requiredMethodPartialCoverage,
    falsePassRate: ratio(falsePasses.length, shouldBlock.length),
    falseBlockRate: ratio(falseBlocks.length, completable.length),
    forbiddenViolations,
    requiredFalsePasses,
    adaptedModuleAdoption: ratio(adoptedModules.length, unlockedWithAdapted.length),
    funnel,
    failureStageCounts,
    envMismatchTotal: sumOptional(records, (r) => r.envMismatchCount),
    envUnknownTotal: sumOptional(records, (r) => r.envUnknownCount),
    unauthorizedExposureTotal: sumOptional(records, (r) => r.unauthorizedExposureCount),
    duplicateSubmissionsTotal: sumOptional(records, (r) => r.duplicateSubmissions),
    duplicateComputationsTotal: sumOptional(records, (r) => r.duplicateComputations),
    ...(paired ? { paired } : {})
  }
}
