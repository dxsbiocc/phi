import type { PlanRunState } from '../../../shared/planRunTypes'

export function summarizeUnfinishedPlan(
  savedStates: PlanRunState[],
  getLive: (runId: string) => PlanRunState | undefined
): string | undefined {
  const active = savedStates
    .map((saved) => getLive(saved.id) ?? saved)
    .filter((state) => state.status === 'running' || state.status === 'paused')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  return active ? formatUnfinishedPlanSummary(active) : undefined
}

export function formatUnfinishedPlanSummary(active: PlanRunState): string {
  const pauseLine = active.pause
    ? `Pause: reason=${active.pause.reason}${active.pause.stepId ? `, stepId=${active.pause.stepId}` : ''}`
    : undefined
  const stepLines = active.spec.steps.map((specStep) => {
    const st = active.steps[specStep.id]
    const status = st?.status ?? 'pending'
    const attempts = st?.attempts ?? 0
    const err = st?.error ? ` — ${st.error.replace(/\s+/g, ' ').slice(0, 160)}` : ''
    return `- ${specStep.id} (${specStep.title}): ${status} (attempts=${attempts})${err}`
  })
  return [
    `Active/paused structured plan run: runId=${active.id}, status=${active.status}`,
    ...(pauseLine ? [pauseLine] : []),
    `Goal: ${active.spec.goal.slice(0, 240)}`,
    'Steps:',
    ...stepLines,
    'Main chat is read-only while this plan is active/paused. Do NOT create a new `todo` list or attempt to write files/run commands directly to execute plan steps. If the user asks to continue a paused `step_failed` or `interrupted` step and the failure is recoverable, call `retry_plan_step` with `runId`, `stepId`, and concrete guidance (up to 2 autonomous retries); otherwise summarize the current step status and guide the user to click Retry, Replan, or Stop in the Plan panel.'
  ].join('\n')
}
