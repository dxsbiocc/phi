import type { PlanRunFinishedEvent, ResearchPlanPausedEvent } from '../../../shared/planRunTypes'
import {
  createPlanRunTimelineStore,
  type PlanRunTimelineStore,
  type PlanRunTimelineStoreDeps
} from './plan-run-timeline-store'

export interface KernelPlanRunCompletionDeps extends PlanRunTimelineStoreDeps {
  continueConversation(phiSessionId: string, event: PlanRunFinishedEvent): void
  /** Host-only file receipts are independent of the following model summary. */
  presentDeliverables?(
    phiSessionId: string,
    event: PlanRunFinishedEvent,
    alreadyPresented: readonly string[]
  ): Promise<string[]>
  onPersistError?(
    error: unknown,
    phiSessionId: string,
    event: PlanRunFinishedEvent | ResearchPlanPausedEvent
  ): void
  onDeliveryError?(error: unknown, phiSessionId: string, event: PlanRunFinishedEvent): void
}

export interface KernelPlanRunCompletion {
  /**
   * Persists the finished plan's transcript card and, only for a genuinely completed run,
   * wakes the conversation. Replayed finish events can recover pending delivery but never wake twice.
   */
  handleFinished(phiSessionId: string, event: PlanRunFinishedEvent): boolean
  /** Claim only immediately before dispatch, so a restart can recover an undelivered queued notice. */
  claimResearchPause(phiSessionId: string, event: ResearchPlanPausedEvent): boolean
  releaseResearchPause(phiSessionId: string, event: ResearchPlanPausedEvent): void
  dismissResearchPause(phiSessionId: string, event: ResearchPlanPausedEvent): void
}

async function deliverFinishedPlan(
  deps: KernelPlanRunCompletionDeps,
  store: PlanRunTimelineStore,
  phiSessionId: string,
  event: PlanRunFinishedEvent,
  receipt: ReturnType<PlanRunTimelineStore['appendFinished']>
): Promise<void> {
  const present = deps.presentDeliverables
  if (!present) return
  const alreadyPresented = receipt.presentedDeliverables
  let delivered = [...alreadyPresented]
  try {
    const newlyPresented = await present(phiSessionId, event, alreadyPresented)
    delivered = [...new Set([...delivered, ...newlyPresented])]
    store.settleDelivery(phiSessionId, event.runId)
  } catch (error) {
    // A partial receipt may already be durable; retry must rebuild the receipt index.
    store.invalidateReceipts(phiSessionId)
    const reportError = deps.onDeliveryError ?? deps.onPersistError
    reportError?.(error, phiSessionId, event)
  }
  if (receipt.recorded && !event.deliveryReplay) {
    deps.continueConversation(phiSessionId, { ...event, presentedDeliverables: delivered })
  }
}

export function createKernelPlanRunCompletion(
  deps: KernelPlanRunCompletionDeps
): KernelPlanRunCompletion {
  const store = createPlanRunTimelineStore(deps)
  const pending = new Set<string>()
  const pendingDeliveries = new Set<string>()
  function claimId(sessionId: string, event: ResearchPlanPausedEvent): string {
    return JSON.stringify([sessionId, event.runId, event.stepId, event.attempt])
  }
  return {
    claimResearchPause(phiSessionId, event) {
      try {
        const id = claimId(phiSessionId, event)
        if (pending.has(id) || store.hasResearchPauseReceipt(phiSessionId, event)) return false
        pending.add(id)
        return true
      } catch (error) {
        deps.onPersistError?.(error, phiSessionId, event)
        return false
      }
    },
    releaseResearchPause(phiSessionId, event) {
      pending.delete(claimId(phiSessionId, event))
    },
    dismissResearchPause(phiSessionId, event) {
      try {
        store.dismissResearchPause(phiSessionId, event)
      } catch (error) {
        deps.onPersistError?.(error, phiSessionId, event)
      }
    },
    handleFinished(phiSessionId, event) {
      const runId = event.runId || event.state.id
      const key = JSON.stringify([phiSessionId, runId])
      if (!runId || pendingDeliveries.has(key)) return false
      let receipt: ReturnType<typeof store.appendFinished>
      try {
        receipt = store.appendFinished(phiSessionId, event)
      } catch (error) {
        deps.onPersistError?.(error, phiSessionId, event)
        return false
      }
      // A user-stopped plan still gets its transcript card, but nothing new to summarize.
      if (event.state.status === 'completed') {
        if (
          deps.presentDeliverables &&
          event.state.spec.deliverables?.length &&
          !receipt.deliverySettled
        ) {
          pendingDeliveries.add(key)
          void deliverFinishedPlan(deps, store, phiSessionId, { ...event, runId }, receipt)
            .catch((error) => deps.onPersistError?.(error, phiSessionId, event))
            .finally(() => pendingDeliveries.delete(key))
        } else if (receipt.recorded && !event.deliveryReplay) {
          deps.continueConversation(phiSessionId, event)
        }
      }
      return receipt.recorded
    }
  }
}
