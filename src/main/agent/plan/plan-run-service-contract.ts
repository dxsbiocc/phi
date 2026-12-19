import type { AgentRunCancelActor } from '../../../shared/agentRunNotice'
import type { AgentRunCancelCause } from '../agents/registry'
import type { AgentRunCompletion, AgentRunCompletions } from './execution/agent-run-completions'
import type { PlanExecutorClock, PlanExecutorIds } from './execution/plan-executor'
import type { RemotePlanWorkspaceTarget } from './execution/workspace-step-verifier'
import type { PlanSpecValidationResult } from './model/plan-spec'
import type { PlanProvenanceReportBundle } from './provenance-report'
import type {
  ExecutionEvidenceRecord,
  ExecutionEvidenceStore,
  SubtaskRecoveryBudgetSnapshot,
  ToolExecutionReceipt
} from '../engine/phi-extension/lib/execution-evidence'
import type { AuthorizedConstraintChange } from '../engine/phi-extension/lib/method-constraints'
import type { PlanStalenessReport, StepEvidenceFingerprint } from '../scientific-context/staleness'
import type { ScientificAuditPacket } from '../../../shared/scientificAuditTypes'
import type {
  PlanReplanParallelImpact,
  PlanRunFinishedEvent,
  PlanRunReplanRequest,
  PlanRunState,
  PlanSpec
} from '../../../shared/planRunTypes'

type Awaitable<T> = T | Promise<T>
type TimelineEvent = Record<string, unknown> & { type: string; runId: string }

export interface PlanRunServiceStore {
  write(state: PlanRunState): Awaitable<void>
  read(sessionId: string, runId: string): PlanRunState | null
  list(sessionId: string): PlanRunState[]
  listUnfinished(sessionId: string): PlanRunState[]
  writeEvidenceFingerprints?(
    sessionId: string,
    runId: string,
    fingerprints: Record<string, StepEvidenceFingerprint>
  ): Awaitable<void>
  readEvidenceFingerprints?(
    sessionId: string,
    runId: string
  ): Record<string, StepEvidenceFingerprint> | null
  writeExecutionEvidence?(
    sessionId: string,
    runId: string,
    records: readonly ExecutionEvidenceRecord[]
  ): Awaitable<void>
  readExecutionEvidence?(sessionId: string, runId: string): ExecutionEvidenceRecord[] | null
  writeRecoveryBudgets?(
    sessionId: string,
    runId: string,
    snapshot: SubtaskRecoveryBudgetSnapshot
  ): Awaitable<void>
  readRecoveryBudgets?(sessionId: string, runId: string): SubtaskRecoveryBudgetSnapshot | null
  writeAuthorizedConstraintChanges?(
    sessionId: string,
    runId: string,
    changes: readonly AuthorizedConstraintChange[]
  ): Awaitable<void>
  readAuthorizedConstraintChanges?(
    sessionId: string,
    runId: string
  ): AuthorizedConstraintChange[] | null
}

export interface PlanRunServiceDependencies<StoredEvent extends Record<string, unknown>> {
  engine: {
    agentRuns: {
      start(params: {
        sessionId: string
        agent?: string
        planStep: true
        planRunId?: string
        stepId?: string
        task: string
        requestId?: string
      }): Promise<{ runId: string }>
      stop(params: {
        sessionId: string
        runId: string
        cancelActor?: AgentRunCancelActor
        cancelReason?: string
      }): Promise<unknown>
    }
  }
  resolveRuntimeSessionId(phiSessionId: string): string | null
  resolveProjectRoot?(phiSessionId: string): string | null | undefined
  resolveRemoteWorkspace?(phiSessionId: string): RemotePlanWorkspaceTarget | null | undefined
  readStepLessons?(phiSessionId: string): Awaitable<readonly string[]>
  enableCrossStepContextChecks?: boolean
  requiresDurableLaunch?(phiSessionId: string): boolean
  enterReplanMode?(runtimeSessionId: string, requestId: string): Promise<unknown>
  exitReplanMode?(runtimeSessionId: string, requestId: string, stopDraft?: true): Promise<boolean>
  timeline: {
    append(sessionId: string, event: TimelineEvent): StoredEvent
    broadcast(sessionId: string, event: StoredEvent, state: PlanRunState): void
  }
  continueConversation(sessionId: string, event: PlanRunFinishedEvent): void
  logError(error: unknown, metadata: { runId: string; source: string }): void
  completions?: AgentRunCompletions
  store?: PlanRunServiceStore
  clock?: PlanExecutorClock | (() => string)
  ids?: PlanExecutorIds | (() => string)
  maxConcurrent?: number
  evidenceStore?: ExecutionEvidenceStore
  /** Optional target Kernel capability set for §3.5 V2 method-constraint protocol negotiation. */
  readTargetKernelCapabilities?(phiSessionId: string): ReadonlySet<string> | undefined
}

export interface ApprovedPlanStartGuard {
  expectedRuntimeSessionId: string
  assertCurrent(): void
  signal?: AbortSignal
}

export interface PlanRunService {
  startFromApprovedPlan(
    phiSessionId: string,
    spec: PlanSpec,
    guard?: ApprovedPlanStartGuard
  ): Promise<PlanRunState>
  hasActiveWork(phiSessionId: string): boolean
  hasUnfinishedPlan(phiSessionId: string): boolean
  getUnfinishedPlanSummary?(phiSessionId: string): string | undefined
  list(phiSessionId: string): Promise<PlanRunState[]>
  get(phiSessionId: string, runId: string): Promise<PlanRunState | null>
  pause(phiSessionId: string, runId: string): Promise<PlanRunState>
  resume(phiSessionId: string, runId: string): Promise<PlanRunState>
  stop(phiSessionId: string, runId: string, cause?: AgentRunCancelCause): Promise<PlanRunState>
  retryStep(
    phiSessionId: string,
    runId: string,
    stepId: string,
    guidance?: string,
    source?: 'user' | 'agent'
  ): Promise<PlanRunState>
  skipStep(phiSessionId: string, runId: string, stepId: string): Promise<PlanRunState>
  requestReplan(phiSessionId: string, runId: string): Promise<PlanRunReplanRequest>
  cancelRequestedReplan(phiSessionId: string, runId: string, requestId: string): Promise<void>
  pendingReplan(
    phiSessionId: string,
    runtimeSessionId: string
  ): { requestId: string; runId: string } | null
  pendingReplanForRun(
    phiSessionId: string,
    runId: string
  ): { requestId: string; runId: string } | null
  validateReplanProposal(
    phiSessionId: string,
    requestId: string,
    spec: unknown
  ): Promise<PlanSpecValidationResult>
  previewReplanImpact(
    phiSessionId: string,
    requestId: string,
    spec: PlanSpec
  ): Promise<PlanReplanParallelImpact | null>
  applyApprovedReplan(
    phiSessionId: string,
    runtimeSessionId: string,
    requestId: string,
    spec: PlanSpec
  ): Promise<PlanRunState>
  cancelReplan(phiSessionId: string, requestId: string): void
  recoverSession(phiSessionId: string): Promise<PlanRunState[]>
  replayResearchPauses(phiSessionId: string): Promise<void>
  /** Replays only actionable pauses and durable completed plans with declared final files. */
  replayRecoverableEvents(phiSessionId: string, includeCompletedDeliveries: boolean): Promise<void>
  /** Prevents new launches while the session runtime is shutting down. */
  suspendSession(phiSessionId: string): Promise<void>
  /** Pauses running/launching steps while still awaiting terminal confirmation. */
  interruptRunningSteps(phiSessionId: string, cause?: AgentRunCancelCause): Promise<void>
  /** After recovery, releases unknown launches whose request is proven settled. */
  releaseSettledLaunches(
    phiSessionId: string,
    settled: (requestId: string) => boolean,
    childSettled: (requestId: string, agentRunId: string) => boolean,
    childCompletion: (requestId: string, agentRunId: string) => AgentRunCompletion | undefined
  ): Promise<void>
  /** Evaluates upstream input staleness for a historical or active plan run (R15). */
  inspectStaleness(phiSessionId: string, runId: string): Promise<PlanStalenessReport | null>
  /** Builds a linked follow-up PlanSpec for stale steps without mutating historical `done` steps. */
  createDerivedRerunPlan(
    phiSessionId: string,
    runId: string
  ): Promise<{ parentRunId: string; staleness: PlanStalenessReport; spec: PlanSpec } | null>
  /** Compiles a provenance-bound report & Online Methods summary from frozen snapshots and sidecars. */
  compileProvenanceReport(
    phiSessionId: string,
    runId: string,
    options?: { agentDir?: string; phiVersion?: string }
  ): Promise<PlanProvenanceReportBundle | null>
  /** Compiles an L1 deterministic scientific audit packet from persisted state, artifacts, and fingerprints. */
  compileAuditPacket(
    phiSessionId: string,
    runId: string,
    options?: { agentDir?: string; phiVersion?: string }
  ): Promise<ScientificAuditPacket | null>
  /** Ingests a live tool execution receipt into the plan service's evidence store (§3.3). */
  recordToolReceipt?(
    receipt: ToolExecutionReceipt,
    sessionId?: string
  ): { applied: boolean; record: ExecutionEvidenceRecord }
  /** Exposes the live ExecutionEvidenceStore backing plan step verification and provenance. */
  getEvidenceStore?(): ExecutionEvidenceStore
  /** Session-scoped lookup for cross-attempt async wrapper correlation. */
  findExecutionByWrapperRunId?(
    sessionId: string,
    planRunId: string,
    wrapperRunId: string
  ): ExecutionEvidenceRecord | undefined
  /** Reconcile a terminal async Wrapper job state directly into execution evidence (§3.2/§3.4). */
  reconcileWrapperTerminal?(input: {
    sessionId: string
    planRunId: string
    wrapperRunId: string
    executionId?: string
    state: 'completed' | 'succeeded' | 'failed' | 'cancelled' | 'lost'
    producedArtifacts?: readonly import('../engine/phi-extension/lib/execution-evidence').ArtifactEvidenceRecord[]
    error?: string
    timestamp?: string
  }): { reconciled: boolean; record?: ExecutionEvidenceRecord }
  /** Reconcile all pending wrapper executions in a run against a live status reader on reconnect. */
  reconcilePendingWrappers?(
    sessionId: string,
    planRunId: string,
    queryStatus: (wrapperRunId: string) => Promise<
      | {
          state:
            | 'running'
            | 'queued'
            | 'pending'
            | 'completed'
            | 'succeeded'
            | 'failed'
            | 'cancelled'
            | 'lost'
          producedArtifacts?: readonly import('../engine/phi-extension/lib/execution-evidence').ArtifactEvidenceRecord[]
          error?: string
        }
      | undefined
    >
  ): Promise<number>
  /** Record a user-authorized constraint change for a run and persist it (§3.5). */
  recordAuthorizedConstraintChange?(
    sessionId: string,
    planRunId: string,
    change: AuthorizedConstraintChange
  ): void
  /** Read persisted user-authorized constraint changes for a run (§3.5). */
  readAuthorizedConstraintChanges?(
    sessionId: string,
    planRunId: string
  ): readonly AuthorizedConstraintChange[]
  /** Evict in-memory execution evidence and recovery budget state for a closed session. */
  evictSession?(sessionId: string): void
}

export type { TimelineEvent }
