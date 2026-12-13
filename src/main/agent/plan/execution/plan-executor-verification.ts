import type {
  PlanCapabilityRef,
  PlanMethodIntent,
  PlanRunState,
  PlanStep,
  PlanStepReportSummary
} from '../../../../shared/planRunTypes'
import {
  capabilityRefsMatch,
  verifyMethodConstraintsForCompletion,
  type ExecutionEvidenceRecord
} from '../../engine/phi-extension'
import type { PlanRunEvent } from '../model/plan-run-state'
import type { PlanExecutorDependencies } from './plan-executor-contract'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function hasCoveringSpecRequiredIntent(
  specIntents: readonly PlanMethodIntent[],
  step: PlanStep
): boolean {
  if (step.route?.selection !== 'required') return false
  return specIntents.some((intent) => {
    if (intent.mode !== 'required' || intent.target.kind === 'methodology') return false
    const scoped = intent.scope?.stepIds
    if (scoped && scoped.length > 0 && !scoped.includes(step.id)) return false
    return capabilityRefsMatch(intent.target as PlanCapabilityRef, step.route!.capability, 'strict')
  })
}

export function collectStepMethodIntents(state: PlanRunState, step: PlanStep): PlanMethodIntent[] {
  const specIntents = state.spec.methodIntents ?? []
  const fromSpec = specIntents.filter((intent) => {
    const scopedSteps = intent.scope?.stepIds
    if (scopedSteps && scopedSteps.length > 0) return scopedSteps.includes(step.id)
    if (intent.mode === 'forbidden') return true
    return state.spec.steps.length === 1
  })
  if (step.route?.selection !== 'required' || hasCoveringSpecRequiredIntent(specIntents, step)) {
    return fromSpec
  }
  return [
    ...fromSpec,
    {
      id: `step-route:${step.id}`,
      mode: 'required' as const,
      target: step.route.capability,
      scope: { stepIds: [step.id] },
      source: 'approved_plan' as const,
      sourceRef: `step:${step.id}`
    }
  ]
}

export function collectRunMethodIntents(state: PlanRunState): PlanMethodIntent[] {
  const specIntents = state.spec.methodIntents ?? []
  const synthetic = state.spec.steps.flatMap((step): PlanMethodIntent[] => {
    if (step.route?.selection !== 'required' || hasCoveringSpecRequiredIntent(specIntents, step)) {
      return []
    }
    return [
      {
        id: `step-route:${step.id}`,
        mode: 'required',
        target: step.route.capability,
        scope: { stepIds: [step.id] },
        source: 'approved_plan',
        sourceRef: `step:${step.id}`
      }
    ]
  })
  return [...specIntents, ...synthetic]
}

export async function verifySkipStepAllowedByMethodConstraints(input: {
  deps: Pick<PlanExecutorDependencies, 'readAuthorizedConstraintChanges'>
  runId: string
  state: PlanRunState
  stepId: string
}): Promise<{ allowed: boolean; reason?: string }> {
  const { deps, runId, state, stepId } = input
  const step = state.spec.steps.find((s) => s.id === stepId)
  if (!step) return { allowed: true }
  const requiredForStep = collectStepMethodIntents(state, step).filter(
    (intent) =>
      intent.mode === 'required' &&
      (!intent.scope?.stepIds ||
        intent.scope.stepIds.length === 0 ||
        intent.scope.stepIds.includes(stepId))
  )
  if (requiredForStep.length === 0) return { allowed: true }
  const authorizedChanges = deps.readAuthorizedConstraintChanges
    ? await deps.readAuthorizedConstraintChanges({
        sessionId: state.sessionId,
        runId
      })
    : []
  const authorizedIds = new Set(authorizedChanges.map((c) => c.originalIntentId))
  const unauthorized = requiredForStep.filter((intent) => !authorizedIds.has(intent.id))
  if (unauthorized.length === 0) return { allowed: true }
  return {
    allowed: false,
    reason: `Cannot skip step "${stepId}" without explicit user authorization: required method intent(s) ${unauthorized.map((i) => i.id).join(', ')} would be waived.`
  }
}

export async function verifySucceededPlanStep(input: {
  deps: Pick<
    PlanExecutorDependencies,
    'verifyStep' | 'readStepExecutionEvidence' | 'readAuthorizedConstraintChanges'
  >
  runId: string
  state: PlanRunState
  stepId: string
  report: PlanStepReportSummary
  at: string
}): Promise<PlanRunEvent> {
  const { deps, runId, state, stepId, report, at } = input
  const step = state.spec.steps.find((candidate) => candidate.id === stepId)
  if (!step) return { type: 'step_succeeded', stepId, report, at }
  const failures: string[] = []

  // Determine whether this step is the final non-terminal step in the run so
  // multi-step unscoped required intents are verified before run completion.
  const otherIncompleteSteps = state.spec.steps.filter((s) => {
    if (s.id === stepId) return false
    const st = state.steps[s.id]?.status
    return st !== 'done' && st !== 'skipped'
  })
  const isFinalCompletingStep = otherIncompleteSteps.length === 0

  // P3/P4: Method constraint verification runs even when step.checks is empty (§3.4).
  const stepIntents = collectStepMethodIntents(state, step)
  const runIntents = isFinalCompletingStep ? collectRunMethodIntents(state) : []
  const needsStepVerification = stepIntents.length > 0
  const needsRunVerification = isFinalCompletingStep && runIntents.length > 0

  if ((needsStepVerification || needsRunVerification) && !deps.readStepExecutionEvidence) {
    failures.push(
      'Method constraint verification failed: no execution evidence reader is configured for required/forbidden method intents.'
    )
  } else if (deps.readStepExecutionEvidence && (needsStepVerification || needsRunVerification)) {
    try {
      const authorizedChanges = deps.readAuthorizedConstraintChanges
        ? await deps.readAuthorizedConstraintChanges({
            sessionId: state.sessionId,
            runId
          })
        : []
      const skippedStepIds = Object.entries(state.steps)
        .filter(([, st]) => st.status === 'skipped')
        .map(([id]) => id)

      if (needsStepVerification) {
        const executions = await deps.readStepExecutionEvidence({
          sessionId: state.sessionId,
          runId,
          stepId
        })
        const constraintVerdict = verifyMethodConstraintsForCompletion({
          intents: stepIntents,
          executions,
          skippedStepIds,
          authorizedChanges
        })
        if (!constraintVerdict.canComplete) {
          failures.push(...constraintVerdict.violations)
        }
      }

      if (needsRunVerification && state.spec.steps.length > 1) {
        const allExecutions: ExecutionEvidenceRecord[] = []
        for (const s of state.spec.steps) {
          const ev = await deps.readStepExecutionEvidence({
            sessionId: state.sessionId,
            runId,
            stepId: s.id
          })
          for (const rec of ev) {
            allExecutions.push(rec.stepId ? rec : { ...rec, stepId: s.id })
          }
        }
        const runVerdict = verifyMethodConstraintsForCompletion({
          intents: runIntents,
          executions: allExecutions,
          skippedStepIds,
          authorizedChanges
        })
        if (!runVerdict.canComplete) {
          for (const v of runVerdict.violations) {
            if (!failures.includes(v)) failures.push(v)
          }
        }
      }
    } catch (error) {
      failures.push(`Method constraint verification error: ${errorText(error)}`)
    }
  }

  if (deps.verifyStep) {
    try {
      const verdict = await deps.verifyStep({
        sessionId: state.sessionId,
        runId,
        step,
        report
      })
      if (!verdict.ok) failures.push(...verdict.failures)
    } catch (error) {
      failures.push(`Post-step verification error: ${errorText(error)}`)
    }
  }

  if (failures.length === 0) return { type: 'step_succeeded', stepId, report, at }
  return {
    type: 'step_failed',
    stepId,
    report,
    error: `Post-step verification failed: ${failures.join('; ')}`,
    at
  }
}
