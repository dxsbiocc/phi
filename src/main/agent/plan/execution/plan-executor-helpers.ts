import type { AgentReport } from '../../agents/report'
import {
  PLAN_MAX_REPORT_SUMMARY_BYTES,
  type PlanRunState,
  type PlanStepReportSummary
} from '../../../../shared/planRunTypes'
import type { PlanRunEvent } from '../model/plan-run-state'
import { truncateUtf8 } from '../model/utf8-truncate'
import type { PlanExecutorDependencies } from './plan-executor-contract'
import type { StepOutcome } from './step-runner'

export function clockNow(clock: PlanExecutorDependencies['clock']): string {
  return typeof clock === 'function' ? clock() : clock.now()
}

export function nextRunId(ids: PlanExecutorDependencies['ids']): string {
  return typeof ids === 'function' ? ids() : ids.runId()
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function reportSummary(report: AgentReport): PlanStepReportSummary {
  return {
    status: report.status,
    text: truncateUtf8(report.text, PLAN_MAX_REPORT_SUMMARY_BYTES),
    missingInputs: [...report.missingInputs]
  }
}

export function eventForOutcome(stepId: string, outcome: StepOutcome, at: string): PlanRunEvent {
  // Cancellation is not a failed attempt: pause for the user instead of retrying it.
  if (!outcome.ok && outcome.cancelled) return { type: 'step_interrupted', stepId, at }
  if (!outcome.ok) return { type: 'step_failed', stepId, error: outcome.error, at }
  const report = reportSummary(outcome.report)
  if (report.missingInputs.length) return { type: 'step_needs_input', stepId, report, at }
  if (report.status === 'completed') return { type: 'step_succeeded', stepId, report, at }
  return { type: 'step_failed', stepId, report, at }
}

export function requireState(
  states: ReadonlyMap<string, PlanRunState>,
  runId: string
): PlanRunState {
  const state = states.get(runId)
  if (!state) throw new Error(`Plan run not found: ${runId}`)
  return state
}
