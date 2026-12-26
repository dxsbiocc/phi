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
  PlanSpec
} from '../../../../../shared/planRunTypes'
import type { ExecutionEvidenceRecord, FailureCategory } from './execution-evidence'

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

function parseSemverTuple(raw: string): [number, number, number] | undefined {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/u.exec(raw.trim())
  if (!m) return undefined
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)]
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0]
  if (a[1] !== b[1]) return a[1] - b[1]
  return a[2] - b[2]
}

function singleConstraintMatches(
  clause: string,
  actualTuple: [number, number, number],
  actualRaw: string
): boolean {
  const c = clause.trim()
  if (!c) return true
  if (c === actualRaw) return true
  const opMatch = /^(>=|<=|>|<|==|=|\^|~)\s*(.+)$/u.exec(c)
  if (!opMatch) {
    const expTuple = parseSemverTuple(c)
    return expTuple ? compareSemver(actualTuple, expTuple) === 0 : false
  }
  const op = opMatch[1]!
  const expTuple = parseSemverTuple(opMatch[2]!)
  if (!expTuple) return false
  const cmp = compareSemver(actualTuple, expTuple)
  if (op === '>=') return cmp >= 0
  if (op === '>') return cmp > 0
  if (op === '<=') return cmp <= 0
  if (op === '<') return cmp < 0
  if (op === '=' || op === '==') return cmp === 0
  if (op === '^') {
    if (cmp < 0) return false
    if (expTuple[0] > 0) return actualTuple[0] === expTuple[0]
    if (expTuple[1] > 0) return actualTuple[0] === 0 && actualTuple[1] === expTuple[1]
    return actualTuple[0] === 0 && actualTuple[1] === 0 && actualTuple[2] === expTuple[2]
  }
  if (op === '~')
    return cmp >= 0 && actualTuple[0] === expTuple[0] && actualTuple[1] === expTuple[1]
  return false
}

function versionConstraintMatches(
  expectedConstraint: string,
  actualVersion: string | undefined
): boolean {
  if (!actualVersion || !actualVersion.trim()) return false
  const c = expectedConstraint.trim()
  const v = actualVersion.trim()
  if (c === v) return true
  const actualTuple = parseSemverTuple(v)
  if (!actualTuple) return false
  // Support whitespace/comma-separated compound ranges like ">=1.0.0 <2.0.0" or ">=1.0, <2.0"
  const clauses = c
    .replace(/(>=|<=|>|<|==|=|\^|~)\s+/gu, '$1')
    .split(/[\s,]+/u)
    .filter(Boolean)
  if (clauses.length === 0) return false
  return clauses.every((clause) => singleConstraintMatches(clause, actualTuple, v))
}

function formatCapabilityRefLabel(target: PlanCapabilityRef): string {
  if (target.kind === 'mcp') {
    const tool = target.tool?.trim() ?? ''
    if (tool && tool !== '*') return `${target.server}/${tool}`
    return target.server || 'mcp'
  }
  return target.id ?? ''
}

function normalizeMcpWireSlug(value: string | undefined): string {
  return (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function mcpRefFullWireSlug(ref: PlanCapabilityRef): string {
  if (typeof ref.id === 'string' && ref.id.trim().startsWith('mcp__')) {
    return normalizeMcpWireSlug(ref.id.trim().slice('mcp__'.length))
  }
  const serverSlug = normalizeMcpWireSlug(ref.server)
  const toolRaw = ref.tool?.trim() ?? ''
  if (!toolRaw || toolRaw === '*') return serverSlug
  const toolSlug = normalizeMcpWireSlug(toolRaw)
  if (!serverSlug) return toolSlug
  if (!toolSlug) return serverSlug
  return `${serverSlug}_${toolSlug}`
}

function mcpCapabilityRefsMatch(expected: PlanCapabilityRef, actual: PlanCapabilityRef): boolean {
  const expectedTool = expected.tool?.trim() ?? ''
  const isServerWildcard = expectedTool === '' || expectedTool === '*'
  if (!isServerWildcard && expected.server === actual.server && expected.tool === actual.tool) {
    return true
  }
  const actualTool = actual.tool?.trim() ?? ''
  const actualIsWildcard = actualTool === '' || actualTool === '*'
  const expectedServerSlug = normalizeMcpWireSlug(expected.server)
  if (isServerWildcard) {
    if (!expectedServerSlug) return false
    if (actualIsWildcard) {
      return expectedServerSlug === normalizeMcpWireSlug(actual.server)
    }
    const actualFull = mcpRefFullWireSlug(actual)
    return actualFull === expectedServerSlug || actualFull.startsWith(`${expectedServerSlug}_`)
  }
  if (actualIsWildcard) return false
  const expectedFull = mcpRefFullWireSlug(expected)
  const actualFull = mcpRefFullWireSlug(actual)
  return expectedFull.length > 0 && expectedFull === actualFull
}

export function capabilityRefsMatch(
  expected: PlanCapabilityRef,
  actual: PlanCapabilityRef | undefined,
  mode: 'strict' | 'broad' = 'strict',
  actualVersion?: string
): boolean {
  if (!actual || expected.kind !== actual.kind) return false
  if (expected.kind === 'mcp') {
    return mcpCapabilityRefsMatch(expected, actual)
  }
  if (expected.id && actual.id !== expected.id) return false
  const effectiveActualVersion = actualVersion ?? actual.versionConstraint
  if (mode === 'strict') {
    if (expected.source && actual.source !== expected.source) return false
    if (expected.packageId && actual.packageId !== expected.packageId) return false
    if (expected.entryFingerprint && actual.entryFingerprint !== expected.entryFingerprint) {
      return false
    }
    if (
      expected.versionConstraint &&
      !versionConstraintMatches(expected.versionConstraint, effectiveActualVersion)
    ) {
      return false
    }
  } else {
    if (expected.source && actual.source && expected.source !== actual.source) return false
    if (expected.packageId && actual.packageId && expected.packageId !== actual.packageId) {
      return false
    }
    if (
      expected.entryFingerprint &&
      actual.entryFingerprint &&
      expected.entryFingerprint !== actual.entryFingerprint
    ) {
      return false
    }
    if (
      expected.versionConstraint &&
      effectiveActualVersion &&
      !versionConstraintMatches(expected.versionConstraint, effectiveActualVersion)
    ) {
      return false
    }
  }
  return true
}

/**
 * Compares a proposed V2 `PlanSpec` against original `PlanMethodIntent[]` (§3.1 & §5.1):
 * - Forbidden overrides preferred (advisory conflict recorded as rationale)
 * - Forbidden vs required on overlapping target blocks proposal until clarified
 * - Missing required method, downgraded required->preferred, omitted required inputs,
 *   forbidden route selection, guidance-only Markdown skill used as executable route,
 *   and ambiguous same-name-different-source proposals all block execution.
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
  const skippedSteps = skipStepIds && skipStepIds.length > 0 ? new Set(skipStepIds) : undefined
  const blockingConflicts: ConstraintConflictRecord[] = []
  const advisoryConflicts: ConstraintConflictRecord[] = []

  const requiredIntents = intents.filter((i) => i.mode === 'required')
  const preferredIntents = intents.filter((i) => i.mode === 'preferred')
  const forbiddenIntents = intents.filter((i) => i.mode === 'forbidden')

  function scopesOverlap(
    a: readonly string[] | undefined,
    b: readonly string[] | undefined
  ): boolean {
    if (!a || a.length === 0 || !b || b.length === 0) return true
    return a.some((id) => b.includes(id))
  }

  // 1. Forbidden vs Required / Preferred conflict resolution (§3.1)
  for (const forb of forbiddenIntents) {
    if (!isCapabilityTarget(forb.target)) continue
    for (const req of requiredIntents) {
      if (
        isCapabilityTarget(req.target) &&
        scopesOverlap(forb.scope?.stepIds, req.scope?.stepIds) &&
        capabilityRefsMatch(forb.target, req.target, 'broad')
      ) {
        blockingConflicts.push({
          kind: 'forbidden_vs_required',
          intentId: req.id,
          message: `Conflict: capability "${forb.target.id ?? forb.target.tool}" is both required (${req.id}) and forbidden (${forb.id}). Pause for user clarification.`,
          blocking: true
        })
      }
    }
    for (const pref of preferredIntents) {
      if (
        isCapabilityTarget(pref.target) &&
        scopesOverlap(forb.scope?.stepIds, pref.scope?.stepIds) &&
        capabilityRefsMatch(forb.target, pref.target, 'broad')
      ) {
        advisoryConflicts.push({
          kind: 'forbidden_overrides_preferred',
          intentId: pref.id,
          message: `Forbidden intent (${forb.id}) overrides preferred intent (${pref.id}) for "${forb.target.id ?? forb.target.tool}".`,
          blocking: false
        })
      }
    }
  }

  // 2. Step-level route validation (guidance-only skills, ambiguity, forbidden routes)
  for (const step of spec.steps) {
    if (!step.route) continue
    const cap = step.route.capability
    const isHistoricalStep = skippedSteps?.has(step.id) === true
    const isGuidanceSkill =
      cap.kind === 'skill' &&
      cap.id &&
      (cap.source
        ? guidanceOnlySkillIds?.has(`${cap.source}:${cap.id}`) || guidanceOnlySkillIds?.has(cap.id)
        : guidanceOnlySkillIds?.has(cap.id))
    if (!isHistoricalStep && isGuidanceSkill) {
      blockingConflicts.push({
        kind: 'guidance_skill_as_route',
        stepId: step.id,
        message: `Step "${step.id}" uses pure Markdown guidance skill "${cap.id}" as an executable route; list it in guidanceSkills instead.`,
        blocking: true
      })
    }
    if (
      !isHistoricalStep &&
      cap.id &&
      !cap.source &&
      (ambiguousCapabilityIds?.has(`${cap.kind}:${cap.id}`) || ambiguousCapabilityIds?.has(cap.id))
    ) {
      blockingConflicts.push({
        kind: 'ambiguous_same_name_source',
        stepId: step.id,
        message: `Step "${step.id}" references ambiguous capability "${cap.id}" without source disambiguation.`,
        blocking: true
      })
    }
    for (const forb of forbiddenIntents) {
      const forbSteps = forb.scope?.stepIds
      if (forbSteps && forbSteps.length > 0 && !forbSteps.includes(step.id)) continue
      if (isCapabilityTarget(forb.target) && capabilityRefsMatch(forb.target, cap, 'broad')) {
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

  // 3. Required intents coverage & non-downgrade check
  for (const req of requiredIntents) {
    if (!isCapabilityTarget(req.target)) continue
    const scopedStepIds = req.scope?.stepIds ?? []
    const candidateSteps =
      scopedStepIds.length > 0 ? spec.steps.filter((s) => scopedStepIds.includes(s.id)) : spec.steps
    const matchingSteps = candidateSteps.filter(
      (s) =>
        s.route &&
        capabilityRefsMatch(req.target as PlanCapabilityRef, s.route.capability, 'strict')
    )
    if (matchingSteps.length === 0) {
      blockingConflicts.push({
        kind: 'missing_required_method',
        intentId: req.id,
        message: `Proposed plan omits required method "${req.target.id ?? req.target.tool}" (${req.id}).`,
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
        message: `Proposed plan downgraded required method "${req.target.id ?? req.target.tool}" to preferred.`,
        blocking: true
      })
    }
    const requiredInputs = req.scope?.inputPaths ?? []
    if (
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
          message: `Required method "${req.target.id ?? req.target.tool}" does not cover inputs: ${missing.join(', ')}.`,
          blocking: true
        })
      }
    }
  }

  return {
    ok: blockingConflicts.length === 0,
    blockingConflicts,
    advisoryConflicts
  }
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

/**
 * Final completion gate for Plan, Specialist, and Direct/Auto runs (§3.4 & §5.1):
 * - Runs even when `step.checks` is empty!
 * - Plain `skip_step` NEVER waives a required intent unless explicitly authorized by user.
 * - Any execution of a forbidden capability blocks completion.
 * - Every required input path in scope must be covered by a confirmed succeeded execution.
 */
export function verifyMethodConstraintsForCompletion(
  input: CompletionConstraintCheckInput
): CompletionConstraintCheckResult {
  const { intents, executions, skippedStepIds = [], authorizedChanges = [] } = input
  const skippedSet = new Set(skippedStepIds)
  const changeByIntent = new Map(authorizedChanges.map((c) => [c.originalIntentId, c]))

  const fulfilledIntentIds: string[] = []
  const authorizedChangeIntentIds: string[] = []
  const uncoveredRequiredInputs: Array<{ intentId: string; missingInputs: string[] }> = []
  const forbiddenViolations: string[] = []
  const violations: string[] = []

  // 1. Check forbidden intents against ALL recorded executions (even failed/cancelled invocations)
  for (const intent of intents.filter((i) => i.mode === 'forbidden')) {
    if (!isCapabilityTarget(intent.target)) continue
    const scopedSteps = intent.scope?.stepIds ?? []
    for (const exec of executions) {
      if (scopedSteps.length > 0 && exec.stepId && !scopedSteps.includes(exec.stepId)) continue
      if (
        exec.capability &&
        capabilityRefsMatch(
          intent.target,
          exec.capability as PlanCapabilityRef,
          'broad',
          exec.capabilityVersion
        )
      ) {
        const msg = `Forbidden capability "${formatCapabilityRefLabel(intent.target)}" was executed in ${exec.executionId}.`
        forbiddenViolations.push(msg)
        violations.push(msg)
      }
    }
  }

  const isCleanSucceededExecution = (e: ExecutionEvidenceRecord): boolean =>
    e.terminalReceived &&
    e.status === 'succeeded' &&
    e.schemaValid !== false &&
    !e.artifacts.some((a) => a.verified === false || a.overwrittenOrUnattributed)

  // 2. Check required intents
  for (const intent of intents.filter((i) => i.mode === 'required')) {
    if (changeByIntent.has(intent.id)) {
      authorizedChangeIntentIds.push(intent.id)
      continue
    }

    // Skipping ANY scoped step without explicit authorization change cannot satisfy required intent
    const scopedSteps = intent.scope?.stepIds ?? []
    if (scopedSteps.length > 0 && scopedSteps.some((sid) => skippedSet.has(sid))) {
      violations.push(
        `Required intent "${intent.id}" was skipped without an explicit user-authorized change.`
      )
      continue
    }

    const inScopeExecutions =
      scopedSteps.length > 0
        ? executions.filter((e) => e.stepId !== undefined && scopedSteps.includes(e.stepId))
        : executions

    if (!isCapabilityTarget(intent.target)) {
      const succeeded = inScopeExecutions.filter(isCleanSucceededExecution)
      if (succeeded.length === 0) {
        violations.push(
          `Methodology requirement "${intent.target.name}" has no confirmed succeeded execution.`
        )
        continue
      }
      const requiredInputs = intent.scope?.inputPaths ?? []
      if (requiredInputs.length > 0) {
        const coveredPaths = new Set<string>()
        for (const exec of succeeded) {
          for (const inp of exec.actualInputs) coveredPaths.add(inp.canonicalPath)
        }
        const missingInputs = requiredInputs.filter((p) => !coveredPaths.has(p))
        if (missingInputs.length > 0) {
          uncoveredRequiredInputs.push({ intentId: intent.id, missingInputs })
          violations.push(
            `Methodology requirement "${intent.target.name}" did not cover all required inputs: ${missingInputs.join(', ')}.`
          )
          continue
        }
      }
      const requiredDeliverables = intent.scope?.deliverables ?? []
      if (requiredDeliverables.length > 0) {
        const producedPaths = new Set<string>()
        for (const exec of succeeded) {
          for (const art of exec.artifacts) {
            if (art.verified !== false && !art.overwrittenOrUnattributed) {
              producedPaths.add(art.path)
            }
          }
        }
        const missingDeliverables = requiredDeliverables.filter((d) => !producedPaths.has(d))
        if (missingDeliverables.length > 0) {
          violations.push(
            `Methodology requirement "${intent.target.name}" did not produce all required deliverables: ${missingDeliverables.join(', ')}.`
          )
          continue
        }
      }
      fulfilledIntentIds.push(intent.id)
      continue
    }

    const matchingSucceeded = inScopeExecutions.filter(
      (e) =>
        isCleanSucceededExecution(e) &&
        e.capability !== undefined &&
        capabilityRefsMatch(
          intent.target as PlanCapabilityRef,
          e.capability as PlanCapabilityRef,
          'strict',
          e.capabilityVersion
        )
    )

    if (matchingSucceeded.length === 0) {
      violations.push(
        `Required capability "${formatCapabilityRefLabel(intent.target)}" (${intent.id}) has no confirmed succeeded execution.`
      )
      continue
    }

    const requiredInputs = intent.scope?.inputPaths ?? []
    if (requiredInputs.length > 0) {
      const coveredPaths = new Set<string>()
      for (const exec of matchingSucceeded) {
        for (const inp of exec.actualInputs) {
          coveredPaths.add(inp.canonicalPath)
        }
      }
      const missingInputs = requiredInputs.filter((p) => !coveredPaths.has(p))
      if (missingInputs.length > 0) {
        uncoveredRequiredInputs.push({ intentId: intent.id, missingInputs })
        violations.push(
          `Required capability "${formatCapabilityRefLabel(intent.target)}" did not cover all required inputs: ${missingInputs.join(', ')}.`
        )
        continue
      }
    }

    const requiredDeliverables = intent.scope?.deliverables ?? []
    if (requiredDeliverables.length > 0) {
      const producedPaths = new Set<string>()
      for (const exec of matchingSucceeded) {
        for (const art of exec.artifacts) {
          if (art.verified !== false && !art.overwrittenOrUnattributed) {
            producedPaths.add(art.path)
          }
        }
      }
      const missingDeliverables = requiredDeliverables.filter((d) => !producedPaths.has(d))
      if (missingDeliverables.length > 0) {
        violations.push(
          `Required capability "${intent.target.id ?? intent.target.tool}" did not produce all required deliverables: ${missingDeliverables.join(', ')}.`
        )
        continue
      }
    }

    fulfilledIntentIds.push(intent.id)
  }

  return {
    canComplete: violations.length === 0,
    fulfilledIntentIds,
    authorizedChangeIntentIds,
    uncoveredRequiredInputs,
    forbiddenViolations,
    violations
  }
}

/**
 * Evaluates whether automatic fallback to an alternative method is permitted (§3.4 & §5.1):
 * - `required` NEVER auto-falls back without explicit user authorization.
 * - `param_error` (even with `schemaValid === true`), `user_denied_or_cancelled`,
 *   and `unknown` NEVER trigger automatic fallback.
 * - `preferred` may fall back ONLY on confirmed static conflict (platform/contract/forbidden)
 *   or verified service/data incompatibility.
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
