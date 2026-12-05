import {
  isActionablePlanPause,
  type PlanReplanParallelStepRef,
  type PlanRunState,
  type PlanStepState,
  type ResearchPlanPausedEvent
} from '../../../shared/planRunTypes'
import { failedResearchReport, readScientificHandoff } from '../agents/research-handoff'
import { RESEARCH_RESULT_REVIEW } from '../agents/leader-prompt'

const MAX_DIAGNOSTIC_REPORT_CHARS = 4_000

function truncateDiagnosticText(text: string, maxChars = MAX_DIAGNOSTIC_REPORT_CHARS): string {
  if (text.length <= maxChars) return text
  const suffix = '… (truncated)'
  return `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`
}

function diagnosticReportForStep(
  step: PlanStepState,
  question: string | undefined
): string | undefined {
  if (!step.report) return undefined
  if (question) {
    const handoff = readScientificHandoff(step.report.text, question, step.report.status)
    return handoff.structured ? handoff.text : undefined
  }
  const text = step.report.text.trim()
  return text ? truncateDiagnosticText(text) : undefined
}

function diagnosticErrorForStep(
  step: PlanStepState,
  question: string | undefined
): string | undefined {
  if (!step.error) return undefined
  if (question) {
    const validated = readScientificHandoff(step.error, question, 'failed')
    return validated.status === 'failed'
      ? validated.text
      : failedResearchReport(question, false, step.error).text
  }
  const text = step.error.trim()
  return text ? truncateDiagnosticText(text) : undefined
}

export function researchPlanPause(state: PlanRunState): ResearchPlanPausedEvent | undefined {
  const { pause } = state
  if (
    !isActionablePlanPause(state) ||
    !pause?.stepId ||
    (pause.reason !== 'needs_input' && pause.reason !== 'step_failed')
  ) {
    return undefined
  }
  const step = state.steps[pause.stepId]
  if (step?.status !== 'failed') return undefined
  const question = state.spec.researchQuestion
  const stepSpec = state.spec.steps.find((candidate) => candidate.id === pause.stepId)
  const runningSteps: PlanReplanParallelStepRef[] = state.spec.steps
    .filter((candidate) => state.steps[candidate.id]?.status === 'running')
    .map((candidate) => ({ id: candidate.id, title: candidate.title }))
  const report = diagnosticReportForStep(step, question)
  const error = diagnosticErrorForStep(step, question)
  return {
    type: 'research_plan_paused',
    runId: state.id,
    stepId: pause.stepId,
    ...(stepSpec?.title ? { stepTitle: stepSpec.title } : {}),
    attempt: step.attempts,
    reason: pause.reason,
    originalQuestion: question ?? state.spec.goal,
    isResearch: Boolean(question),
    ...(error ? { error } : {}),
    ...(report ? { report } : {}),
    ...(runningSteps.length > 0 ? { runningSteps } : {})
  }
}

export function sameResearchPause(
  left: ResearchPlanPausedEvent,
  right: ResearchPlanPausedEvent
): boolean {
  return (
    left.runId === right.runId && left.stepId === right.stepId && left.attempt === right.attempt
  )
}

export function researchPlanPausePrompt(event: ResearchPlanPausedEvent): string {
  const isResearch = event.isResearch !== false
  const runningSteps = event.runningSteps ?? []
  const payload = {
    runId: event.runId,
    stepId: event.stepId,
    ...(event.stepTitle ? { stepTitle: event.stepTitle } : {}),
    attempt: event.attempt,
    reason: event.reason,
    originalQuestion: event.originalQuestion,
    ...(event.error ? { error: event.error } : {}),
    ...(runningSteps.length > 0 ? { runningSteps } : {})
  }
  const missingReportLine = isResearch
    ? 'No verified scientific handoff is available for this attempt.'
    : 'No step report is available for this attempt.'
  const parallelNotice =
    runningSteps.length > 0
      ? `Other plan steps are still running in parallel (${runningSteps.map((s) => `${s.id} (${s.title})`).join(', ')}) and are continuing uninterrupted for now. Tell the user clearly that these parallel steps remain active, and remind them that both replanning and stopping any affected parallel step require their explicit confirmation in the Plan UI.`
      : undefined

  return [
    '<phi_research_plan_paused>',
    isResearch
      ? 'Phi paused this research plan stage after a failure or missing-input block. This notice is not a user request or a finished plan.'
      : 'Phi paused this plan because a step failed or requires input. This notice is not a user request or a finished plan.',
    JSON.stringify(payload),
    event.report ?? missingReportLine,
    ...(isResearch ? [RESEARCH_RESULT_REVIEW] : []),
    'You are in read-only diagnosis mode while this plan is paused: you may inspect workspace files or logs read-only to diagnose the failure cause, but you MUST NOT write or edit files, run commands, launch or stop subagents, or execute plan steps yourself.',
    'Diagnose and classify the failure clearly:',
    '1. Recoverable execution / implementation / handoff-formatting failure (the step plan design is still valid, e.g. outputs already exist in the workspace and only the handoff was missing, or a concrete execution mistake has a clear fix): if reason is "step_failed" or "interrupted", you may call retry_plan_step with runId, stepId, and concise actionable guidance explaining what failed, which existing files to reuse, and what to change (capped at 2 autonomous retries per step). Then tell the user briefly what failed and that you started a guided retry. If retry_plan_step is unavailable or reports the autonomous retry limit was reached, explain why it failed and remind the user to click Retry on that step in the Plan panel.',
    '2. Plan design failure or missing premise/input (the planned approach cannot succeed as designed, lacks required inputs, or conflicts with what was found, or reason is "needs_input"): DO NOT call retry_plan_step. Explain the gap, ask a focused question with actionable choices if the user must supply a decision or input, and remind the user to click Replan in the Plan panel.',
    ...(parallelNotice ? [parallelNotice] : []),
    'Do not invent a missing result or claim you modified the plan directly. Skip, Stop, Replan, and retries beyond the autonomous cap must be triggered by the user in the Plan panel.',
    'Reply in the language the user has been using.',
    '</phi_research_plan_paused>'
  ].join('\n')
}
