import {
  PLAN_DEFAULT_MAX_CONCURRENT,
  type PlanRunState,
  type PlanStep
} from '../../../../shared/planRunTypes'

export interface PlanSchedulerOptions {
  maxConcurrent?: number
}

function mayWrite(step: PlanStep): boolean {
  // Access is the validated legacy projection. Treat either declaration as
  // mutating defensively if they ever disagree in recovered in-memory state.
  return step.access === 'write' || step.capabilities?.includes('write') === true
}

function dependenciesSatisfied(state: PlanRunState, step: PlanStep): boolean {
  return step.dependsOn.every((id) => {
    const status = state.steps[id]?.status
    return status === 'done' || status === 'skipped'
  })
}

function concurrencyLimit(value: number | undefined): number {
  const requested = value ?? PLAN_DEFAULT_MAX_CONCURRENT
  return Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : 0
}

export function selectLaunchableSteps(
  state: PlanRunState,
  options: PlanSchedulerOptions = {}
): string[] {
  if (state.status !== 'running') return []

  let activeReaders = 0
  for (const step of state.spec.steps) {
    const status = state.steps[step.id]?.status
    // Unknown launches may still be active. Do not schedule work until the
    // durable launch has been reconciled, even if the run status is stale.
    if (status === 'unknown') return []
    if (status !== 'running' && status !== 'launching') continue
    if (mayWrite(step)) return []
    activeReaders += 1
  }

  const available = concurrencyLimit(options.maxConcurrent) - activeReaders
  if (available <= 0) return []

  const selected: string[] = []
  for (const step of state.spec.steps) {
    if (selected.length >= available) break
    if (state.steps[step.id]?.status !== 'pending' || !dependenciesSatisfied(state, step)) continue

    // The model's output path claims do not constrain filesystem access, and
    // we do not have enforced disjoint read/write footprints. A write-capable
    // step therefore needs exclusive access within this plan. Preserve plan
    // order: no later ready readers may jump an earlier ready writer.
    if (mayWrite(step)) {
      if (activeReaders === 0 && selected.length === 0) return [step.id]
      break
    }
    selected.push(step.id)
  }

  return selected
}
