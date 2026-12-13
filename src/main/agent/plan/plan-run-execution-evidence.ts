/**
 * Session-scoped execution-evidence ingestion, hydration, disk persistence,
 * and winning-attempt filtering for `PlanRunService` (§3.3 / §3.4).
 */

import type { PlanRunState } from '../../../shared/planRunTypes'
import type {
  ExecutionEvidenceRecord,
  ExecutionEvidenceStore,
  ToolExecutionReceipt
} from '../engine/phi-extension/lib/execution-evidence'
import type { PlanRunServiceStore } from './plan-run-service-contract'

export interface PlanRunEvidenceBridgeDeps {
  readonly evidenceStore: ExecutionEvidenceStore
  readonly store: PlanRunServiceStore
  readonly getActiveRun: (runId: string) => PlanRunState | undefined
  readonly logError: (error: unknown, metadata: { runId: string; source: string }) => void
}

export class PlanRunExecutionEvidenceBridge {
  private readonly hydratedRuns = new Set<string>()

  constructor(private readonly deps: PlanRunEvidenceBridgeDeps) {}

  private ownsPlanRun(sessionId: string, planRunId: string): boolean {
    const activeOwner = this.deps.getActiveRun(planRunId)?.sessionId
    return activeOwner
      ? activeOwner === sessionId
      : Boolean(this.deps.store.read(sessionId, planRunId))
  }

  hydrateRun(phiSessionId: string, runId: string): void {
    const key = `${phiSessionId}\0${runId}`
    if (this.hydratedRuns.has(key)) return
    this.hydratedRuns.add(key)
    const persisted = this.deps.store.readExecutionEvidence?.(phiSessionId, runId)
    if (persisted && persisted.length > 0) {
      this.deps.evidenceStore.hydrateRecords(persisted)
    }
  }

  recordToolReceipt(
    receipt: ToolExecutionReceipt,
    sessionId?: string
  ): { applied: boolean; record: ExecutionEvidenceRecord } {
    const planRunId = receipt.planRunId
    let resolvedSessionId = sessionId
    if (planRunId) {
      if (sessionId && !this.ownsPlanRun(sessionId, planRunId)) {
        const existing = this.deps.evidenceStore.getExecution(receipt.executionId)
        return {
          applied: false,
          record: existing ?? {
            executionId: receipt.executionId,
            planRunId,
            status: 'unknown',
            submitted: false,
            terminalReceived: false,
            lastSeq: 0,
            actualInputs: [],
            artifacts: [],
            resultRefs: [],
            processedEventIds: []
          }
        }
      }
      if (!resolvedSessionId) {
        resolvedSessionId = this.deps.getActiveRun(planRunId)?.sessionId
      }
      if (resolvedSessionId) {
        this.hydrateRun(resolvedSessionId, planRunId)
      }
    }
    const result = this.deps.evidenceStore.ingestReceipt(receipt)
    if (
      result.applied &&
      planRunId &&
      resolvedSessionId &&
      this.deps.store.writeExecutionEvidence
    ) {
      const runRecords = this.deps.evidenceStore
        .listExecutions()
        .filter((rec) => rec.planRunId === planRunId)
      try {
        const maybePromise = this.deps.store.writeExecutionEvidence(
          resolvedSessionId,
          planRunId,
          runRecords
        )
        if (maybePromise && typeof (maybePromise as PromiseLike<void>).then === 'function') {
          void (maybePromise as PromiseLike<void>).then(undefined, (err) =>
            this.deps.logError(err, { runId: planRunId, source: 'writeExecutionEvidence' })
          )
        }
      } catch (err) {
        this.deps.logError(err, { runId: planRunId, source: 'writeExecutionEvidence' })
      }
    }
    return result
  }

  findByWrapperRunId(
    sessionId: string,
    planRunId: string,
    wrapperRunId: string
  ): ExecutionEvidenceRecord | undefined {
    if (!this.ownsPlanRun(sessionId, planRunId)) return undefined
    this.hydrateRun(sessionId, planRunId)
    return this.deps.evidenceStore
      .listExecutions()
      .find((rec) => rec.planRunId === planRunId && rec.wrapperRunId === wrapperRunId)
  }

  readStepEvidence(runId: string, stepId: string): ExecutionEvidenceRecord[] {
    const stepAgentRunId = this.deps.getActiveRun(runId)?.steps[stepId]?.agentRunId
    return this.deps.evidenceStore
      .listExecutions()
      .filter(
        (rec) =>
          rec.planRunId === runId &&
          rec.stepId === stepId &&
          (!stepAgentRunId || !rec.agentRunId || rec.agentRunId === stepAgentRunId)
      )
  }

  readProvenanceEvidence(phiSessionId: string, state: PlanRunState): ExecutionEvidenceRecord[] {
    this.hydrateRun(phiSessionId, state.id)
    return this.deps.evidenceStore.listExecutions().filter((rec) => {
      if (rec.planRunId !== state.id) return false
      if (!rec.stepId) return true
      const step = state.steps[rec.stepId]
      if (!step) return false
      const stepAgentRunId = step.agentRunId
      return !stepAgentRunId || !rec.agentRunId || rec.agentRunId === stepAgentRunId
    })
  }
}
