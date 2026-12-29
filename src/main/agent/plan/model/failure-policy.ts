import { isRecord } from '../../../../shared/guards'
import {
  PLAN_MAX_FAILURE_HISTORY,
  PLAN_MAX_REPORT_SUMMARY_BYTES,
  PLAN_STEP_REPORT_STATUSES,
  type PlanStepPreviousAttempt,
  type PlanStepReportStatus,
  type PlanStepReportSummary,
  type PlanStepState
} from '../../../../shared/planRunTypes'
import { truncateUtf8 } from './utf8-truncate'

export type PlanFailureDecision = 'retry' | 'step_failed' | 'needs_input'

export interface PlanFailureInput {
  attempts: number
  report?: PlanStepReportSummary
  error?: string
}

export function decideFailurePolicy(input: PlanFailureInput): PlanFailureDecision {
  if (input.report?.missingInputs.length) return 'needs_input'
  // Deterministic capability or input absence cannot succeed on an identical blind retry;
  // pause immediately so the main agent or user can intervene with guidance or replan.
  if (input.report?.status === 'blocked' || input.report?.status === 'not_found') {
    return 'step_failed'
  }
  return input.attempts < 2 ? 'retry' : 'step_failed'
}

export function normalizePlanStepReport(report: PlanStepReportSummary): PlanStepReportSummary {
  return {
    status: report.status,
    text: truncateUtf8(report.text, PLAN_MAX_REPORT_SUMMARY_BYTES),
    missingInputs: [...report.missingInputs]
  }
}

export function validatePlanStepReport(value: unknown): PlanStepReportSummary | null {
  if (!isRecord(value) || !PLAN_STEP_REPORT_STATUSES.includes(value.status as PlanStepReportStatus))
    return null
  if (typeof value.text !== 'string') return null
  if (new TextEncoder().encode(value.text).length > PLAN_MAX_REPORT_SUMMARY_BYTES) return null
  if (!Array.isArray(value.missingInputs)) return null
  if (!value.missingInputs.every((item) => typeof item === 'string')) return null
  return {
    status: value.status as PlanStepReportStatus,
    text: value.text,
    missingInputs: [...value.missingInputs]
  }
}

export function appendFailureHistory(
  existing: readonly PlanStepPreviousAttempt[] | undefined,
  entry: PlanStepPreviousAttempt | undefined
): PlanStepPreviousAttempt[] | undefined {
  if (!entry) return existing?.length ? [...existing] : undefined
  const base = existing ? [...existing] : []
  const last = base.at(-1)
  if (last && last.attempt === entry.attempt) {
    base[base.length - 1] = {
      ...last,
      ...entry,
      ...((entry.report ?? last.report) ? { report: entry.report ?? last.report } : {}),
      ...((entry.error ?? last.error) ? { error: entry.error ?? last.error } : {}),
      ...((entry.guidance ?? last.guidance) ? { guidance: entry.guidance ?? last.guidance } : {})
    }
  } else {
    base.push(entry)
  }
  return base.slice(-PLAN_MAX_FAILURE_HISTORY)
}

export function resolvePlanStepFailure(input: {
  current: PlanStepState
  report?: PlanStepReportSummary
  error?: string
  at: string
  needsInput: boolean
}): PlanStepState {
  const report = input.report ? normalizePlanStepReport(input.report) : undefined
  const decision = input.needsInput
    ? 'needs_input'
    : decideFailurePolicy({
        attempts: input.current.attempts,
        ...(report ? { report } : {}),
        ...(input.error ? { error: input.error } : {})
      })
  const failureEntry: PlanStepPreviousAttempt | undefined =
    report || input.error
      ? {
          attempt: input.current.attempts,
          ...(report ? { report } : {}),
          ...(input.error ? { error: input.error } : {})
        }
      : undefined
  const failureHistory = appendFailureHistory(input.current.failureHistory, failureEntry)
  if (decision === 'retry') {
    return {
      status: 'pending',
      attempts: input.current.attempts,
      ...(report ? { report } : {}),
      ...(input.error ? { error: input.error } : {}),
      ...(failureEntry ? { previousAttempt: failureEntry } : {}),
      ...(failureHistory ? { failureHistory } : {}),
      ...(input.current.agentRetries ? { agentRetries: input.current.agentRetries } : {})
    }
  }
  return {
    ...input.current,
    status: 'failed',
    ...(report ? { report } : {}),
    ...(input.error ? { error: input.error } : {}),
    ...(failureEntry ? { previousAttempt: failureEntry } : {}),
    ...(failureHistory ? { failureHistory } : {}),
    finishedAt: input.at
  }
}
