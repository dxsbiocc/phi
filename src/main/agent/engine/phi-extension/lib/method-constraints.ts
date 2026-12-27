/**
 * Method constraint resolution, plan-review diffing, completion & skip/fallback
 * verification, and protocol capability negotiation (§3.1, §3.4, §3.5, §5.1 of
 * docs/design/capability-routing-and-env-parity.zh-CN.md).
 *
 * Pure TypeScript module inside `phi-extension/lib`.
 */

import type {
  PlanCapabilityRef,
  PlanMethodIntent,
  PlanMethodRef,
  PlanSpec,
  PlanStep
} from '../../../../../shared/planRunTypes'
import {
  capabilityRefsMatch,
  formatCapabilityRefLabel,
  isMcpServerWildcard,
  mcpRefFullWireSlug
} from './capability-semver'
import type { ExecutionEvidenceRecord, FailureCategory } from './execution-evidence'

export { capabilityRefsMatch }

export const METHOD_CONSTRAINTS_PROTOCOL_CAPABILITY = 'methodConstraintsV1'

export interface ConstraintConflictRecord {
  readonly kind:
    | 'forbidden_vs_required'
    | 'forbidden_overrides_preferred'
    | 'missing_required_method'
    | 'downgraded_required_to_preferred'
    | 'missing_required_inputs'
    | 'forbidden_route_selected'
    | 'guidance_skill_as_route'
    | 'ambiguous_same_name_source'
  readonly intentId?: string
  readonly stepId?: string
  readonly message: string
  readonly blocking: boolean
}

export interface PlanConstraintReviewResult {
  readonly ok: boolean
  readonly blockingConflicts: readonly ConstraintConflictRecord[]
  readonly advisoryConflicts: readonly ConstraintConflictRecord[]
}

function isCapabilityTarget(
  target: PlanCapabilityRef | PlanMethodRef
): target is PlanCapabilityRef {
  return target.kind !== 'methodology'
}

function capabilityLookupKey(ref: PlanCapabilityRef): string {
  if (ref.kind === 'mcp') {
    return isMcpServerWildcard(ref) ? 'kind:mcp' : `mcp:${mcpRefFullWireSlug(ref)}`
  }
  return ref.id ? `${ref.kind}:${ref.id}` : `kind:${ref.kind}`
}

function hasExactCapabilityLookupKey(ref: PlanCapabilityRef): boolean {
  return ref.kind === 'mcp' ? !isMcpServerWildcard(ref) : Boolean(ref.id)
}

const intentScopeSetCache = new WeakMap<PlanMethodIntent, ReadonlySet<string> | null>()

function getIntentStepSet(intent: PlanMethodIntent): ReadonlySet<string> | undefined {
  const cached = intentScopeSetCache.get(intent)
  if (cached !== undefined) return cached ?? undefined
  const stepIds = intent.scope?.stepIds
  const built = stepIds && stepIds.length > 0 ? new Set(stepIds) : null
  intentScopeSetCache.set(intent, built)
  return built ?? undefined
}

function stepSetsOverlap(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined
): boolean {
  if (!a || !b) return true
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  for (const id of smaller) {
    if (larger.has(id)) return true
  }
  return false
}

function checkForbiddenIntentConflicts(
  forbiddenIntents: readonly PlanMethodIntent[],
  requiredIntents: readonly PlanMethodIntent[],
  preferredIntents: readonly PlanMethodIntent[],
  blockingConflicts: ConstraintConflictRecord[],
  advisoryConflicts: ConstraintConflictRecord[]
): void {
  for (const forb of forbiddenIntents) {
    if (!isCapabilityTarget(forb.target)) continue
    const forbSet = getIntentStepSet(forb)
    const forbLabel = forb.target.id ?? forb.target.tool
    for (const req of requiredIntents) {
      if (
        isCapabilityTarget(req.target) &&
        stepSetsOverlap(forbSet, getIntentStepSet(req)) &&
        capabilityRefsMatch(forb.target, req.target, 'broad')
      ) {
        blockingConflicts.push({
          kind: 'forbidden_vs_required',
          intentId: req.id,
          message: `Conflict: capability "${forbLabel}" is both required (${req.id}) and forbidden (${forb.id}). Pause for user clarification.`,
          blocking: true
        })
      }
    }
    for (const pref of preferredIntents) {
      if (
        isCapabilityTarget(pref.target) &&
        stepSetsOverlap(forbSet, getIntentStepSet(pref)) &&
        capabilityRefsMatch(forb.target, pref.target, 'broad')
      ) {
        advisoryConflicts.push({
          kind: 'forbidden_overrides_preferred',
          intentId: pref.id,
          message: `Forbidden intent (${forb.id}) overrides preferred intent (${pref.id}) for "${forbLabel}".`,
          blocking: false
        })
      }
    }
  }
}

function isGuidanceOnlyRoute(
  cap: PlanCapabilityRef,
  guidanceOnlySkillIds: ReadonlySet<string> | undefined
): boolean {
  if (!guidanceOnlySkillIds || cap.kind !== 'skill' || !cap.id) return false
  return cap.source
    ? guidanceOnlySkillIds.has(`${cap.source}:${cap.id}`) || guidanceOnlySkillIds.has(cap.id)
    : guidanceOnlySkillIds.has(cap.id)
}

function isAmbiguousRoute(
  cap: PlanCapabilityRef,
  ambiguousCapabilityIds: ReadonlySet<string> | undefined
): boolean {
  if (!ambiguousCapabilityIds || !cap.id || cap.source) return false
  return ambiguousCapabilityIds.has(`${cap.kind}:${cap.id}`) || ambiguousCapabilityIds.has(cap.id)
}

interface IndexedPlanSteps {
  readonly byId: ReadonlyMap<string, PlanStep>
  readonly routedByKey: ReadonlyMap<string, readonly PlanStep[]>
  readonly routedByKind: ReadonlyMap<string, readonly PlanStep[]>
}

function validateAndIndexPlanSteps(
  steps: readonly PlanStep[],
  forbiddenCapabilities: readonly PlanMethodIntent[],
  skippedSteps: ReadonlySet<string> | undefined,
  guidanceOnlySkillIds: ReadonlySet<string> | undefined,
  ambiguousCapabilityIds: ReadonlySet<string> | undefined,
  blockingConflicts: ConstraintConflictRecord[]
): IndexedPlanSteps {
  const byId = new Map<string, PlanStep>()
  const routedByKey = new Map<string, PlanStep[]>()
  const routedByKind = new Map<string, PlanStep[]>()

  for (const step of steps) {
    byId.set(step.id, step)
    if (!step.route) continue
    const cap = step.route.capability
    const key = capabilityLookupKey(cap)
    const keyBucket = routedByKey.get(key)
    if (keyBucket) keyBucket.push(step)
    else routedByKey.set(key, [step])

    const kindBucket = routedByKind.get(cap.kind)
    if (kindBucket) kindBucket.push(step)
    else routedByKind.set(cap.kind, [step])

    const isHistorical = skippedSteps?.has(step.id) === true
    if (!isHistorical && isGuidanceOnlyRoute(cap, guidanceOnlySkillIds)) {
      blockingConflicts.push({
        kind: 'guidance_skill_as_route',
        stepId: step.id,
        message: `Step "${step.id}" uses pure Markdown guidance skill "${cap.id}" as an executable route; list it in guidanceSkills instead.`,
        blocking: true
      })
    }
    if (!isHistorical && isAmbiguousRoute(cap, ambiguousCapabilityIds)) {
      blockingConflicts.push({
        kind: 'ambiguous_same_name_source',
        stepId: step.id,
        message: `Step "${step.id}" references ambiguous capability "${cap.id}" without source disambiguation.`,
        blocking: true
      })
    }
    for (const forb of forbiddenCapabilities) {
      const forbSet = getIntentStepSet(forb)
      if (forbSet && !forbSet.has(step.id)) continue
      if (capabilityRefsMatch(forb.target as PlanCapabilityRef, cap, 'broad')) {
        blockingConflicts.push({
          kind: 'forbidden_route_selected',
          intentId: forb.id,
          stepId: step.id,
          message: `Step "${step.id}" selects forbidden capability "${cap.id ?? cap.tool}".`,
          blocking: true
        })
      }
    }
  }

  return { byId, routedByKey, routedByKind }
}

function findMatchingStepsForRequiredIntent(
  req: PlanMethodIntent,
  target: PlanCapabilityRef,
  indexedSteps: IndexedPlanSteps
): PlanStep[] {
  const scopedStepIds = req.scope?.stepIds
  if (scopedStepIds && scopedStepIds.length > 0) {
    const out: PlanStep[] = []
    for (const stepId of scopedStepIds) {
      const step = indexedSteps.byId.get(stepId)
      if (step?.route && capabilityRefsMatch(target, step.route.capability, 'strict')) {
        out.push(step)
      }
    }
    return out
  }
  const candidates = hasExactCapabilityLookupKey(target)
    ? (indexedSteps.routedByKey.get(capabilityLookupKey(target)) ?? [])
    : (indexedSteps.routedByKind.get(target.kind) ?? [])
  return candidates.filter(
    (step) => step.route && capabilityRefsMatch(target, step.route.capability, 'strict')
  )
}

function checkRequiredIntentPlanCoverage(
  requiredIntents: readonly PlanMethodIntent[],
  indexedSteps: IndexedPlanSteps,
  stepInputCoverage: Readonly<Record<string, readonly string[]>> | undefined,
  blockingConflicts: ConstraintConflictRecord[]
): void {
  for (const req of requiredIntents) {
    if (!isCapabilityTarget(req.target)) continue
    const targetLabel = req.target.id ?? req.target.tool
    const matchingSteps = findMatchingStepsForRequiredIntent(req, req.target, indexedSteps)
    if (matchingSteps.length === 0) {
      blockingConflicts.push({
        kind: 'missing_required_method',
        intentId: req.id,
        message: `Proposed plan omits required method "${targetLabel}" (${req.id}).`,
        blocking: true
      })
      continue
    }
    const downgradedStep = matchingSteps.find((s) => s.route?.selection !== 'required')
    if (downgradedStep) {
      blockingConflicts.push({
        kind: 'downgraded_required_to_preferred',
        intentId: req.id,
        stepId: downgradedStep.id,
        message: `Proposed plan downgraded required method "${targetLabel}" to preferred.`,
        blocking: true
      })
    }
    const requiredInputs = req.scope?.inputPaths
    if (
      requiredInputs &&
      requiredInputs.length > 0 &&
      stepInputCoverage &&
      matchingSteps.every((s) => Object.hasOwn(stepInputCoverage, s.id))
    ) {
      const covered = new Set<string>()
      for (const s of matchingSteps) {
        for (const p of stepInputCoverage[s.id] ?? []) covered.add(p)
      }
      const missing = requiredInputs.filter((p) => !covered.has(p))
      if (missing.length > 0) {
        blockingConflicts.push({
          kind: 'missing_required_inputs',
          intentId: req.id,
          message: `Required method "${targetLabel}" does not cover inputs: ${missing.join(', ')}.`,
          blocking: true
        })
      }
    }
  }
}

const planReviewResultCache = new WeakMap<
  PlanSpec,
  WeakMap<readonly PlanMethodIntent[], PlanConstraintReviewResult>
>()

/**
 * Compares a proposed V2 `PlanSpec` against original `PlanMethodIntent[]` (§3.1 & §5.1).
 */
export function reviewPlanAgainstMethodIntents(options: {
  readonly spec: PlanSpec
  readonly intents: readonly PlanMethodIntent[]
  readonly guidanceOnlySkillIds?: ReadonlySet<string>
  readonly ambiguousCapabilityIds?: ReadonlySet<string>
  readonly stepInputCoverage?: Readonly<Record<string, readonly string[]>>
  /** Historical/locked step IDs skipped for environment-dependent checks during replanning. */
  readonly skipStepIds?: readonly string[]
}): PlanConstraintReviewResult {
  const {
    spec,
    intents,
    guidanceOnlySkillIds,
    ambiguousCapabilityIds,
    stepInputCoverage,
    skipStepIds
  } = options
  const cacheable =
    !guidanceOnlySkillIds &&
    !ambiguousCapabilityIds &&
    !stepInputCoverage &&
    (!skipStepIds || skipStepIds.length === 0)
  if (cacheable) {
    const cachedByIntents = planReviewResultCache.get(spec)?.get(intents)
    if (cachedByIntents) return cachedByIntents
  }

  const skippedSteps = skipStepIds && skipStepIds.length > 0 ? new Set(skipStepIds) : undefined
  const blockingConflicts: ConstraintConflictRecord[] = []
  const advisoryConflicts: ConstraintConflictRecord[] = []

  const requiredIntents: PlanMethodIntent[] = []
  const preferredIntents: PlanMethodIntent[] = []
  const forbiddenIntents: PlanMethodIntent[] = []
  const forbiddenCapabilities: PlanMethodIntent[] = []
  for (const intent of intents) {
    if (intent.mode === 'required') requiredIntents.push(intent)
    else if (intent.mode === 'preferred') preferredIntents.push(intent)
    else if (intent.mode === 'forbidden') {
      forbiddenIntents.push(intent)
      if (isCapabilityTarget(intent.target)) forbiddenCapabilities.push(intent)
    }
  }

  checkForbiddenIntentConflicts(
    forbiddenIntents,
    requiredIntents,
    preferredIntents,
    blockingConflicts,
    advisoryConflicts
  )

  const indexedSteps = validateAndIndexPlanSteps(
    spec.steps,
    forbiddenCapabilities,
    skippedSteps,
    guidanceOnlySkillIds,
    ambiguousCapabilityIds,
    blockingConflicts
  )

  checkRequiredIntentPlanCoverage(
    requiredIntents,
    indexedSteps,
    stepInputCoverage,
    blockingConflicts
  )

  const result: PlanConstraintReviewResult = {
    ok: blockingConflicts.length === 0,
    blockingConflicts,
    advisoryConflicts
  }
  if (cacheable) {
    let subMap = planReviewResultCache.get(spec)
    if (!subMap) {
      subMap = new WeakMap()
      planReviewResultCache.set(spec, subMap)
    }
    subMap.set(intents, result)
  }
  return result
}

export interface AuthorizedConstraintChange {
  readonly originalIntentId: string
  readonly approvedReplacementSummary: string
  readonly approvedByUserRef: string
}

export interface CompletionConstraintCheckInput {
  readonly intents: readonly PlanMethodIntent[]
  readonly executions: readonly ExecutionEvidenceRecord[]
  readonly skippedStepIds?: readonly string[]
  readonly authorizedChanges?: readonly AuthorizedConstraintChange[]
}

export interface CompletionConstraintCheckResult {
  readonly canComplete: boolean
  readonly fulfilledIntentIds: readonly string[]
  readonly authorizedChangeIntentIds: readonly string[]
  readonly uncoveredRequiredInputs: readonly {
    readonly intentId: string
    readonly missingInputs: readonly string[]
  }[]
  readonly forbiddenViolations: readonly string[]
  readonly violations: readonly string[]
}

interface CleanCapabilityBucket {
  readonly records: ExecutionEvidenceRecord[]
  readonly coveredInputs: Set<string>
  readonly verifiedArtifacts: Set<string>
}

interface IndexedExecutions {
  readonly allByCapabilityKey: ReadonlyMap<string, readonly ExecutionEvidenceRecord[]>
  readonly allByKind: ReadonlyMap<string, readonly ExecutionEvidenceRecord[]>
  readonly cleanSucceededAll: readonly ExecutionEvidenceRecord[]
  readonly cleanSucceededByStepId: ReadonlyMap<string, readonly ExecutionEvidenceRecord[]>
  readonly cleanBucketByCapabilityKey: ReadonlyMap<string, CleanCapabilityBucket>
  readonly cleanSucceededByKind: ReadonlyMap<string, readonly ExecutionEvidenceRecord[]>
}

const executionsIndexCache = new WeakMap<readonly ExecutionEvidenceRecord[], IndexedExecutions>()
const completionResultCache = new WeakMap<
  readonly PlanMethodIntent[],
  WeakMap<readonly ExecutionEvidenceRecord[], CompletionConstraintCheckResult>
>()

function isCleanSucceededExecution(e: ExecutionEvidenceRecord): boolean {
  if (!e.terminalReceived || e.status !== 'succeeded' || e.schemaValid === false) return false
  for (let i = 0; i < e.artifacts.length; i += 1) {
    const art = e.artifacts[i]!
    if (art.verified === false || art.overwrittenOrUnattributed) return false
  }
  return true
}

function pushBucket<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const existing = map.get(key)
  if (existing) existing.push(value)
  else map.set(key, [value])
}

function addExecutionToCleanBucket(
  buckets: Map<string, CleanCapabilityBucket>,
  key: string,
  exec: ExecutionEvidenceRecord
): void {
  let bucket = buckets.get(key)
  if (!bucket) {
    bucket = {
      records: [],
      coveredInputs: new Set<string>(),
      verifiedArtifacts: new Set<string>()
    }
    buckets.set(key, bucket)
  }
  bucket.records.push(exec)
  for (let i = 0; i < exec.actualInputs.length; i += 1) {
    bucket.coveredInputs.add(exec.actualInputs[i]!.canonicalPath)
  }
  for (let i = 0; i < exec.artifacts.length; i += 1) {
    const art = exec.artifacts[i]!
    if (art.verified !== false && !art.overwrittenOrUnattributed) {
      bucket.verifiedArtifacts.add(art.path)
    }
  }
}

function getIndexedExecutions(executions: readonly ExecutionEvidenceRecord[]): IndexedExecutions {
  const cached = executionsIndexCache.get(executions)
  if (cached) return cached

  const allByCapabilityKey = new Map<string, ExecutionEvidenceRecord[]>()
  const allByKind = new Map<string, ExecutionEvidenceRecord[]>()
  const cleanSucceededAll: ExecutionEvidenceRecord[] = []
  const cleanSucceededByStepId = new Map<string, ExecutionEvidenceRecord[]>()
  const cleanBucketByCapabilityKey = new Map<string, CleanCapabilityBucket>()
  const cleanSucceededByKind = new Map<string, ExecutionEvidenceRecord[]>()

  for (const exec of executions) {
    const cap = exec.capability as PlanCapabilityRef | undefined
    const capKey = cap ? capabilityLookupKey(cap) : undefined
    if (cap && capKey) {
      pushBucket(allByCapabilityKey, capKey, exec)
      pushBucket(allByKind, cap.kind, exec)
    }
    if (!isCleanSucceededExecution(exec)) continue
    cleanSucceededAll.push(exec)
    if (exec.stepId !== undefined) {
      pushBucket(cleanSucceededByStepId, exec.stepId, exec)
    }
    if (cap && capKey) {
      addExecutionToCleanBucket(cleanBucketByCapabilityKey, capKey, exec)
      pushBucket(cleanSucceededByKind, cap.kind, exec)
    }
  }

  const built: IndexedExecutions = {
    allByCapabilityKey,
    allByKind,
    cleanSucceededAll,
    cleanSucceededByStepId,
    cleanBucketByCapabilityKey,
    cleanSucceededByKind
  }
  executionsIndexCache.set(executions, built)
  return built
}

function checkMissingFromSet(
  requiredItems: readonly string[] | undefined,
  availableSet: ReadonlySet<string>
): string[] | undefined {
  if (!requiredItems || requiredItems.length === 0) return undefined
  let missing: string[] | undefined
  for (let i = 0; i < requiredItems.length; i += 1) {
    const item = requiredItems[i]!
    if (!availableSet.has(item)) {
      if (!missing) missing = []
      missing.push(item)
    }
  }
  return missing
}

function checkInputsAndDeliverables(
  intentId: string,
  subjectLabel: string,
  deliverableSubjectLabel: string,
  requiredInputs: readonly string[] | undefined,
  requiredDeliverables: readonly string[] | undefined,
  matchingExecs: readonly ExecutionEvidenceRecord[],
  precomputedSets:
    { coveredInputs: ReadonlySet<string>; verifiedArtifacts: ReadonlySet<string> } | undefined,
  uncoveredRequiredInputs: Array<{ intentId: string; missingInputs: string[] }>,
  violations: string[]
): boolean {
  if (requiredInputs && requiredInputs.length > 0) {
    let coveredPaths: ReadonlySet<string>
    if (precomputedSets) {
      coveredPaths = precomputedSets.coveredInputs
    } else {
      const set = new Set<string>()
      for (const exec of matchingExecs) {
        for (const inp of exec.actualInputs) set.add(inp.canonicalPath)
      }
      coveredPaths = set
    }
    const missingInputs = checkMissingFromSet(requiredInputs, coveredPaths)
    if (missingInputs) {
      uncoveredRequiredInputs.push({ intentId, missingInputs })
      violations.push(
        `${subjectLabel} did not cover all required inputs: ${missingInputs.join(', ')}.`
      )
      return false
    }
  }
  if (requiredDeliverables && requiredDeliverables.length > 0) {
    let producedPaths: ReadonlySet<string>
    if (precomputedSets) {
      producedPaths = precomputedSets.verifiedArtifacts
    } else {
      const set = new Set<string>()
      for (const exec of matchingExecs) {
        for (const art of exec.artifacts) {
          if (art.verified !== false && !art.overwrittenOrUnattributed) set.add(art.path)
        }
      }
      producedPaths = set
    }
    const missingDeliverables = checkMissingFromSet(requiredDeliverables, producedPaths)
    if (missingDeliverables) {
      violations.push(
        `${deliverableSubjectLabel} did not produce all required deliverables: ${missingDeliverables.join(', ')}.`
      )
      return false
    }
  }
  return true
}

function collectCleanSucceededInScope(
  scopedSteps: readonly string[] | undefined,
  indexed: IndexedExecutions
): readonly ExecutionEvidenceRecord[] {
  if (!scopedSteps || scopedSteps.length === 0) return indexed.cleanSucceededAll
  if (scopedSteps.length === 1) {
    return indexed.cleanSucceededByStepId.get(scopedSteps[0]!) ?? []
  }
  const out: ExecutionEvidenceRecord[] = []
  for (const sid of scopedSteps) {
    const bucket = indexed.cleanSucceededByStepId.get(sid)
    if (bucket) {
      for (const exec of bucket) out.push(exec)
    }
  }
  return out
}

function verifyCapabilityRequiredIntent(
  intent: PlanMethodIntent,
  target: PlanCapabilityRef,
  indexed: IndexedExecutions,
  uncoveredRequiredInputs: Array<{ intentId: string; missingInputs: string[] }>,
  violations: string[]
): boolean {
  const scopedSet = getIntentStepSet(intent)
  const hasSpecificKey = hasExactCapabilityLookupKey(target)
  const cleanBucket = hasSpecificKey
    ? indexed.cleanBucketByCapabilityKey.get(capabilityLookupKey(target))
    : undefined
  const capCandidates = hasSpecificKey
    ? (cleanBucket?.records ?? [])
    : (indexed.cleanSucceededByKind.get(target.kind) ?? [])

  let matchedCount = 0
  let subsetRecords: ExecutionEvidenceRecord[] | undefined
  for (let i = 0; i < capCandidates.length; i += 1) {
    const exec = capCandidates[i]!
    const inScope = !scopedSet || (exec.stepId !== undefined && scopedSet.has(exec.stepId))
    if (
      inScope &&
      capabilityRefsMatch(
        target,
        exec.capability as PlanCapabilityRef,
        'strict',
        exec.capabilityVersion
      )
    ) {
      matchedCount += 1
      if (subsetRecords) subsetRecords.push(exec)
    } else if (!subsetRecords && cleanBucket) {
      subsetRecords = capCandidates.slice(0, i)
    }
  }

  const capLabel = formatCapabilityRefLabel(target)
  const capDeliverableName = target.id ?? target.tool
  if (matchedCount === 0) {
    violations.push(
      `Required capability "${capLabel}" (${intent.id}) has no confirmed succeeded execution.`
    )
    return false
  }

  const allBucketMatched = cleanBucket !== undefined && subsetRecords === undefined
  const effectiveMatches = allBucketMatched ? cleanBucket.records : (subsetRecords ?? capCandidates)
  return checkInputsAndDeliverables(
    intent.id,
    `Required capability "${capLabel}"`,
    `Required capability "${capDeliverableName}"`,
    intent.scope?.inputPaths,
    intent.scope?.deliverables,
    effectiveMatches,
    allBucketMatched ? cleanBucket : undefined,
    uncoveredRequiredInputs,
    violations
  )
}

function verifySingleRequiredIntent(
  intent: PlanMethodIntent,
  indexed: IndexedExecutions,
  skippedSet: ReadonlySet<string> | undefined,
  uncoveredRequiredInputs: Array<{ intentId: string; missingInputs: string[] }>,
  violations: string[]
): boolean {
  const scopedSteps = intent.scope?.stepIds
  if (scopedSteps && scopedSteps.length > 0 && skippedSet) {
    for (const sid of scopedSteps) {
      if (skippedSet.has(sid)) {
        violations.push(
          `Required intent "${intent.id}" was skipped without an explicit user-authorized change.`
        )
        return false
      }
    }
  }

  if (!isCapabilityTarget(intent.target)) {
    const succeeded = collectCleanSucceededInScope(scopedSteps, indexed)
    const subjectLabel = `Methodology requirement "${intent.target.name}"`
    if (succeeded.length === 0) {
      violations.push(`${subjectLabel} has no confirmed succeeded execution.`)
      return false
    }
    return checkInputsAndDeliverables(
      intent.id,
      subjectLabel,
      subjectLabel,
      intent.scope?.inputPaths,
      intent.scope?.deliverables,
      succeeded,
      undefined,
      uncoveredRequiredInputs,
      violations
    )
  }

  return verifyCapabilityRequiredIntent(
    intent,
    intent.target,
    indexed,
    uncoveredRequiredInputs,
    violations
  )
}

function checkForbiddenExecutionsForIntent(
  intent: PlanMethodIntent,
  target: PlanCapabilityRef,
  indexed: IndexedExecutions,
  forbiddenViolations: string[],
  violations: string[]
): void {
  const scopedSet = getIntentStepSet(intent)
  const candidates = hasExactCapabilityLookupKey(target)
    ? (indexed.allByCapabilityKey.get(capabilityLookupKey(target)) ?? [])
    : (indexed.allByKind.get(target.kind) ?? [])
  for (let i = 0; i < candidates.length; i += 1) {
    const exec = candidates[i]!
    if (scopedSet && exec.stepId && !scopedSet.has(exec.stepId)) continue
    if (
      capabilityRefsMatch(
        target,
        exec.capability as PlanCapabilityRef,
        'broad',
        exec.capabilityVersion
      )
    ) {
      const msg = `Forbidden capability "${formatCapabilityRefLabel(target)}" was executed in ${exec.executionId}.`
      forbiddenViolations.push(msg)
      violations.push(msg)
    }
  }
}

/**
 * Final completion gate for Plan, Specialist, and Direct/Auto runs (§3.4 & §5.1).
 */
export function verifyMethodConstraintsForCompletion(
  input: CompletionConstraintCheckInput
): CompletionConstraintCheckResult {
  const { intents, executions, skippedStepIds = [], authorizedChanges = [] } = input
  const cacheable = skippedStepIds.length === 0 && authorizedChanges.length === 0
  if (cacheable) {
    const hit = completionResultCache.get(intents)?.get(executions)
    if (hit) return hit
  }

  const skippedSet = skippedStepIds.length > 0 ? new Set(skippedStepIds) : undefined
  const changeByIntent =
    authorizedChanges.length > 0
      ? new Map(authorizedChanges.map((c) => [c.originalIntentId, c]))
      : undefined
  const indexed = getIndexedExecutions(executions)

  const fulfilledIntentIds: string[] = []
  const authorizedChangeIntentIds: string[] = []
  const uncoveredRequiredInputs: Array<{ intentId: string; missingInputs: string[] }> = []
  const forbiddenViolations: string[] = []
  const violations: string[] = []

  for (let i = 0; i < intents.length; i += 1) {
    const intent = intents[i]!
    if (intent.mode === 'forbidden') {
      if (isCapabilityTarget(intent.target)) {
        checkForbiddenExecutionsForIntent(
          intent,
          intent.target,
          indexed,
          forbiddenViolations,
          violations
        )
      }
    } else if (intent.mode === 'required') {
      if (changeByIntent?.has(intent.id)) {
        authorizedChangeIntentIds.push(intent.id)
      } else if (
        verifySingleRequiredIntent(intent, indexed, skippedSet, uncoveredRequiredInputs, violations)
      ) {
        fulfilledIntentIds.push(intent.id)
      }
    }
  }

  const result: CompletionConstraintCheckResult = {
    canComplete: violations.length === 0,
    fulfilledIntentIds,
    authorizedChangeIntentIds,
    uncoveredRequiredInputs,
    forbiddenViolations,
    violations
  }
  if (cacheable) {
    let subMap = completionResultCache.get(intents)
    if (!subMap) {
      subMap = new WeakMap()
      completionResultCache.set(intents, subMap)
    }
    subMap.set(executions, result)
  }
  return result
}

/**
 * Evaluates whether automatic fallback to an alternative method is permitted (§3.4 & §5.1).
 */
export function evaluateMethodFallbackEligibility(input: {
  readonly selection: 'required' | 'preferred'
  readonly failureCategory: FailureCategory
  readonly schemaValid?: boolean
  readonly confirmedStaticConflict?: boolean
  readonly confirmedServiceOrDataIncompatibility?: boolean
}): { readonly allowFallback: boolean; readonly reason: string } {
  if (input.selection === 'required') {
    return {
      allowFallback: false,
      reason: 'Required method cannot fall back without explicit user authorization.'
    }
  }
  if (input.failureCategory === 'param_error') {
    return {
      allowFallback: false,
      reason:
        'Parameter/CLI invocation error must be corrected within retry budget, never used to justify fallback.'
    }
  }
  if (input.failureCategory === 'user_denied_or_cancelled' || input.failureCategory === 'unknown') {
    return {
      allowFallback: false,
      reason: `Failure category "${input.failureCategory}" does not permit automatic fallback.`
    }
  }
  if (input.confirmedStaticConflict || input.confirmedServiceOrDataIncompatibility) {
    return {
      allowFallback: true,
      reason:
        'Preferred method fallback allowed due to confirmed static conflict or service/data incompatibility.'
    }
  }
  return {
    allowFallback: false,
    reason:
      'Fallback requires a confirmed static diagnostic or verified service/data incompatibility.'
  }
}

/**
 * Protocol capability negotiation (§3.5 & §5.1):
 * Refuses to silently drop `route` or `methodIntents` when targeting an older
 * Kernel that does not advertise `methodConstraintsV1`.
 */
export function negotiateMethodConstraintProtocol(
  spec: PlanSpec,
  kernelCapabilities: ReadonlySet<string>
): { readonly ok: boolean; readonly error?: string } {
  const hasNewConstraints =
    (spec.methodIntents?.length ?? 0) > 0 ||
    spec.steps.some((step) => step.route !== undefined || (step.guidanceSkills?.length ?? 0) > 0)

  if (!hasNewConstraints) {
    return { ok: true }
  }
  if (kernelCapabilities.has(METHOD_CONSTRAINTS_PROTOCOL_CAPABILITY)) {
    return { ok: true }
  }
  return {
    ok: false,
    error: `Target Kernel does not support "${METHOD_CONSTRAINTS_PROTOCOL_CAPABILITY}"; refusing to execute to avoid silently dropping method constraints or step routes.`
  }
}
