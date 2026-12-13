import type {
  PlanMethodIntent,
  PlanRunState,
  PlanStep,
  PlanStepReportSummary
} from '../../../../shared/planRunTypes'
import { verifyMethodConstraintsForCompletion } from '../../engine/phi-extension'
import type { PlanRunEvent } from '../model/plan-run-state'
import type { PlanExecutorDependencies } from './plan-executor-contract'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function collectStepMethodIntents(state: PlanRunState, step: PlanStep): PlanMethodIntent[] {
  const fromSpec = (state.spec.methodIntents ?? []).filter((intent) => {
    const scopedSteps = intent.scope?.stepIds
    if (scopedSteps && scopedSteps.length > 0) return scopedSteps.includes(step.id)
    if (intent.mode === 'forbidden') return true
    return state.spec.steps.length === 1
  })
  if (step.route?.selection !== 'required') return fromSpec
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

  // P3/P4: Method constraint verification runs even when step.checks is empty (§3.4).
  const stepIntents = collectStepMethodIntents(state, step)
  if (stepIntents.length > 0 && deps.readStepExecutionEvidence) {
    try {
      const executions = await deps.readStepExecutionEvidence({
        sessionId: state.sessionId,
        runId,
        stepId
      })
      const authorizedChanges = deps.readAuthorizedConstraintChanges
        ? await deps.readAuthorizedConstraintChanges({
            sessionId: state.sessionId,
            runId
          })
        : []
      const constraintVerdict = verifyMethodConstraintsForCompletion({
        intents: stepIntents,
        executions,
        authorizedChanges
      })
      if (!constraintVerdict.canComplete) {
        failures.push(...constraintVerdict.violations)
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
      return {
        type: 'step_failed',
        stepId,
        report,
        error: `Post-step verification error: ${errorText(error)}`,
        at
      }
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
