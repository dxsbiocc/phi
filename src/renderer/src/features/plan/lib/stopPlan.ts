import type { PlanRunsController } from '../hooks/usePlanRuns'

/** The kernel cancels the exact replan and retains ownership of its Plan children. */
export function stopPlan(controller: PlanRunsController): Promise<void> {
  return controller.stop()
}
