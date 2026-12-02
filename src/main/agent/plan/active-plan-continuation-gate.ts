import type { PlanRunStatus, PlanStepStatus } from '../../../shared/planRunTypes'
import type { ContinuationEvent } from '../agents/run-continue'

export interface ActivePlanContinuationSnapshot {
  readonly id: string
  readonly status: PlanRunStatus
  readonly steps?: readonly { readonly status: PlanStepStatus }[]
}

export interface ActivePlanContinuationGate {
  recordPlanUpdate(phiSessionId: string, snapshot: ActivePlanContinuationSnapshot): void
  recordPlanFinished(phiSessionId: string, runId: string): void
  clearSession(phiSessionId: string): void
  hasUnfinishedPlan(phiSessionId: string): boolean
  shouldBlockAutomaticContinuation(phiSessionId: string, event: ContinuationEvent): boolean
}

function isFinishedPlanStatus(status: PlanRunStatus): boolean {
  return status === 'completed' || status === 'stopped'
}

export function createActivePlanContinuationGate(): ActivePlanContinuationGate {
  const activePlansBySession = new Map<string, Map<string, PlanRunStatus>>()

  function removeRun(phiSessionId: string, runId: string): void {
    const active = activePlansBySession.get(phiSessionId)
    if (!active) return
    active.delete(runId)
    if (active.size === 0) activePlansBySession.delete(phiSessionId)
  }

  function hasUnfinishedPlan(phiSessionId: string): boolean {
    return (activePlansBySession.get(phiSessionId)?.size ?? 0) > 0
  }

  return {
    recordPlanUpdate(phiSessionId, snapshot) {
      if (!phiSessionId || !snapshot.id) return
      if (isFinishedPlanStatus(snapshot.status)) {
        removeRun(phiSessionId, snapshot.id)
        return
      }
      let active = activePlansBySession.get(phiSessionId)
      if (!active) {
        active = new Map<string, PlanRunStatus>()
        activePlansBySession.set(phiSessionId, active)
      }
      active.set(snapshot.id, snapshot.status)
    },
    recordPlanFinished(phiSessionId, runId) {
      if (!phiSessionId || !runId) return
      removeRun(phiSessionId, runId)
    },
    clearSession(phiSessionId) {
      if (!phiSessionId) return
      activePlansBySession.delete(phiSessionId)
    },
    hasUnfinishedPlan,
    shouldBlockAutomaticContinuation(phiSessionId, event) {
      return (
        hasUnfinishedPlan(phiSessionId) &&
        event.type !== 'plan_run_finished' &&
        event.type !== 'research_plan_paused'
      )
    }
  }
}
