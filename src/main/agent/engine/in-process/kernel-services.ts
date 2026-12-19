import type {
  PlanReplanParallelImpact,
  PlanRunState,
  PlanSpec
} from '../../../../shared/planRunTypes'
import type { AgentRunAdmission, AgentRunListener, AgentRunSnapshot } from '../../agents/registry'
import type { PlanSpecValidationResult } from '../../plan/model/plan-spec'
import type {
  ExecutionEvidenceRecord,
  ToolExecutionReceipt
} from '../phi-extension/lib/execution-evidence'

/**
 * Electron-free ownership hooks supplied only by the unified kernel adapter.
 * The legacy desktop worker omits them and keeps its existing host services.
 */
export interface KernelAgentRunRuntime {
  admission(sessionId: string): AgentRunAdmission
  listener(
    sessionId: string,
    options?: { awaitFinishBarriers?: (runId: string) => Promise<void> }
  ): AgentRunListener
}

export interface KernelPlanRuntime {
  approved(sessionId: string, spec: PlanSpec, replanRequestId?: string): Promise<PlanRunState>
  cancelled(sessionId: string, replanRequestId?: string): void
  hasActiveWork?(sessionId: string): boolean
  hasUnfinishedPlan?(sessionId: string): boolean
  getUnfinishedPlanSummary?(sessionId: string): string | undefined
  get?(sessionId: string, runId: string): Promise<PlanRunState | null>
  validateReplanProposal?(
    sessionId: string,
    replanRequestId: string,
    spec: PlanSpec
  ): Promise<PlanSpecValidationResult>
  retryStep?(
    sessionId: string,
    runId: string,
    stepId: string,
    guidance?: string,
    source?: 'user' | 'agent'
  ): Promise<PlanRunState>
  previewReplanImpact?(
    sessionId: string,
    replanRequestId: string,
    spec: PlanSpec
  ): Promise<PlanReplanParallelImpact | null>
  /** Ingests a live child-step tool execution receipt into the kernel plan service (§3.3). */
  recordToolReceipt?(sessionId: string, receipt: ToolExecutionReceipt): void
  /** Looks up an existing execution record by wrapperRunId for cross-attempt async correlation. */
  findExecutionByWrapperRunId?(
    sessionId: string,
    planRunId: string,
    wrapperRunId: string
  ): ExecutionEvidenceRecord | undefined
  /** Returns active forbidden method intents scoped to a PlanStep child session (§3.1). */
  getStepForbiddenIntents?(
    sessionId: string,
    planRunId: string,
    stepId: string
  ): readonly import('../../../../shared/planRunTypes').PlanMethodIntent[]
}

export interface KernelRuntimeServices {
  agentRuns?: KernelAgentRunRuntime
  plans?: KernelPlanRuntime
}

export type KernelAgentRunRuntimeSnapshot = AgentRunSnapshot
