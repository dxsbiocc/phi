import { isRecord } from '../../../../shared/guards'
import type {
  PlanReplanParallelImpact,
  PlanReplanParallelStepRef,
  PlanRunPause,
  PlanRunState,
  PlanSpec,
  PlanStep,
  PlanStepState
} from '../../../../shared/planRunTypes'
import { isScientificAuditStep } from './plan-audit-step'
import { validatePlanSpec } from './plan-spec'

export function replacementReady(state: PlanRunState): boolean {
  return (
    Boolean(state.approvedReplacement) &&
    Object.values(state.steps).every(
      (step) =>
        step.status !== 'running' && step.status !== 'launching' && step.status !== 'unknown'
    )
  )
}

export function knownUnsettledChild(step: PlanStepState | undefined): boolean {
  return !!step?.agentRunId && (step.status === 'running' || step.status === 'unknown')
}

export function readPlanRunOperationFields(
  value: Record<string, unknown>,
  pause: PlanRunPause | undefined,
  steps: Record<string, PlanStepState>
): Pick<PlanRunState, 'stopRequested' | 'approvedReplacement'> | null {
  if (value.stopRequested !== undefined) {
    return value.stopRequested === true &&
      value.approvedReplacement === undefined &&
      pause?.reason === 'unknown' &&
      Object.values(steps).some(knownUnsettledChild)
      ? { stopRequested: true }
      : null
  }
  const approvedReplacement = parseApprovedReplacement(value.approvedReplacement, steps)
  if (approvedReplacement === null || (approvedReplacement && !pause)) return null
  return approvedReplacement ? { approvedReplacement } : {}
}

function parseApprovedReplacement(
  value: unknown,
  steps: Record<string, PlanStepState>
): PlanRunState['approvedReplacement'] | null {
  if (value === undefined) return undefined
  if (!isRecord(value) || !Array.isArray(value.affectedStepIds)) return null
  const spec = validatePlanSpec(value.spec)
  if (!spec.ok) return null
  const ids = value.affectedStepIds
  if (ids.length > Object.keys(steps).length || new Set(ids).size !== ids.length) return null
  if (!ids.every((id): id is string => typeof id === 'string' && Boolean(steps[id]?.agentRunId)))
    return null
  return { spec: spec.spec, affectedStepIds: ids }
}

function comparableStep(step: PlanStep): unknown[] {
  return [
    step.id,
    step.title,
    step.instructions,
    step.acceptance,
    step.dependsOn,
    step.writes,
    step.checks,
    step.inputContracts,
    step.hypothesisIds,
    step.agent,
    step.route,
    step.guidanceSkills
  ]
}
export function sameStep(left: PlanStep, right: PlanStep): boolean {
  return JSON.stringify(comparableStep(left)) === JSON.stringify(comparableStep(right))
}

export function modifiedLockedStep(
  state: PlanRunState,
  replacement: PlanSpec
): PlanStep | undefined {
  const replacements = new Map(replacement.steps.map((step) => [step.id, step]))
  const affected = new Set(state.approvedReplacement?.affectedStepIds)
  return state.spec.steps.find((step) => {
    const current = state.steps[step.id]
    if (current?.status === 'running' || affected.has(step.id)) return false
    if (current?.attempts === 0 && current.status === 'pending') return false
    const candidate = replacements.get(step.id)
    return !candidate || !sameStep(step, candidate)
  })
}
export function analyzeReplanParallelImpact(
  state: PlanRunState,
  nextSpec: PlanSpec
): PlanReplanParallelImpact {
  const replacements = new Map(nextSpec.steps.map((step) => [step.id, step]))
  const affectedRunningSteps: PlanReplanParallelStepRef[] = []
  const preservedRunningSteps: PlanReplanParallelStepRef[] = []
  const lockedStepIds: string[] = []
  const incompleteAuditStepIds: string[] = []
  for (const step of state.spec.steps) {
    const current = state.steps[step.id]
    const candidate = replacements.get(step.id)
    if (current?.status === 'running') {
      const ref: PlanReplanParallelStepRef = { id: step.id, title: step.title }
      if (candidate && sameStep(step, candidate)) preservedRunningSteps.push(ref)
      else affectedRunningSteps.push(ref)
      continue
    }
    // Unchanged started steps remain locked during an approved replan.
    if (
      !current ||
      (current.attempts === 0 && current.status === 'pending') ||
      !candidate ||
      !sameStep(step, candidate)
    )
      continue
    lockedStepIds.push(step.id)
    if (isScientificAuditStep(step) && current.status !== 'done')
      incompleteAuditStepIds.push(step.id)
  }
  const hasMethodIntentDiffContext =
    (state.spec.methodIntents?.length ?? 0) > 0 || (nextSpec.methodIntents?.length ?? 0) > 0
  return {
    affectedRunningSteps,
    preservedRunningSteps,
    ...(lockedStepIds.length ? { lockedStepIds } : {}),
    ...(incompleteAuditStepIds.length ? { incompleteAuditStepIds } : {}),
    ...(hasMethodIntentDiffContext
      ? { previousMethodIntents: [...(state.spec.methodIntents ?? [])] }
      : {})
  }
}
