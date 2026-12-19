import {
  isActionablePlanPause,
  type PlanReplanParallelImpact,
  type PlanRunReplanRequest,
  type PlanRunState,
  type PlanSpec
} from '../../shared/planRunTypes'
import { KERNEL_EVENT_PLAN_RUN_UPDATED, type JsonValue } from '../../shared/kernel-protocol'
import type { AgentRunCancelCause } from '../../main/agent/agents/registry'
import type { KernelPlanRuntime } from '../../main/agent/engine/in-process/kernel-services'
import type { AgentRunCompletion } from '../../main/agent/plan/execution/agent-run-completions'
import { createPlanRunService, type PlanRunService } from '../../main/agent/plan/plan-run-service'
import {
  createDefaultPlanRunStore,
  listPlanRuns,
  readPlanRun,
  readPlanRunAuthorizedConstraintChanges,
  readPlanRunExecutionEvidence,
  readPlanRunRecoveryBudgets,
  writePlanRun,
  writePlanRunAuthorizedConstraintChanges,
  writePlanRunExecutionEvidence,
  writePlanRunRecoveryBudgets
} from '../../main/agent/plan/persistence/plan-run-store'
import type { AuthorizedConstraintChange } from '../../main/agent/engine/phi-extension/lib/method-constraints'
import type { WrapperReconcileStatus } from '../../main/agent/plan/plan-run-execution-evidence'
import {
  ExecutionEvidenceStore,
  type ExecutionEvidenceRecord,
  type ToolExecutionReceipt
} from '../../main/agent/engine/phi-extension/lib/execution-evidence'
import { readMigration } from '../sessions/migration'
import { kernelSessionMigrationPaths } from '../sessions/paths'
import type { KernelProtocolCore } from '../protocol'

type WorkerCall = (method: string, params: unknown) => Promise<unknown>

export class KernelPlanCoordinator implements KernelPlanRuntime {
  private readonly loaded = new Set<string>()
  private readonly service: PlanRunService
  private core?: KernelProtocolCore

  constructor(
    private readonly agentDir: string,
    private readonly callWorker: WorkerCall,
    private readonly diagnostic: (message: string) => void,
    /** True when the agent-run journal proves a launch request has no live child. */
    private readonly launchSettled: (sessionId: string, requestId: string) => boolean = () => false,
    private readonly resolveProjectRoot?: (sessionId: string) => string | null | undefined,
    private readonly readStepLessons?: (sessionId: string) => Promise<readonly string[]>,
    private readonly childSettled: (
      sessionId: string,
      requestId: string,
      runId: string
    ) => boolean = () => false,
    private readonly childCompletion: (
      sessionId: string,
      requestId: string,
      runId: string
    ) => AgentRunCompletion | undefined = () => undefined,
    private readonly queryWrapperJobStatus?: (
      sessionId: string,
      wrapperRunId: string
    ) => Promise<WrapperReconcileStatus | undefined>
  ) {
    const store = createDefaultPlanRunStore(this.agentDir)
    const evidenceStore = new ExecutionEvidenceStore()
    this.service = createPlanRunService({
      engine: {
        agentRuns: {
          start: (params) =>
            this.callWorker('agentRun.start', params) as Promise<{ runId: string }>,
          stop: (params) => this.callWorker('agentRun.stop', params)
        }
      },
      resolveRuntimeSessionId: (sessionId) => (this.loaded.has(sessionId) ? sessionId : null),
      ...(this.resolveProjectRoot ? { resolveProjectRoot: this.resolveProjectRoot } : {}),
      ...(this.readStepLessons ? { readStepLessons: this.readStepLessons } : {}),
      requiresDurableLaunch: () => true,
      enterReplanMode: (sessionId, replanRequestId) =>
        this.callWorker('session.plan.enter', {
          sessionId,
          execute: true,
          replanRequestId
        }),
      exitReplanMode: async (sessionId, replanRequestId, stopDraft) =>
        (await this.callWorker('session.plan.cancel', {
          sessionId,
          replanRequestId,
          ...(stopDraft ? { stopDraft } : {})
        })) === true,
      timeline: {
        append: (_sessionId, event) => event,
        broadcast: (sessionId, event, finishedState) => {
          if (event.type !== 'plan_run_updated' && event.type !== 'plan_run_finished') return
          this.core?.emitEvent(
            KERNEL_EVENT_PLAN_RUN_UPDATED,
            {
              event: event.type,
              state: event.state as unknown as JsonValue,
              ...(event.deliveryReplay === true ? { deliveryReplay: true } : {}),
              // Only the desktop projection receives the evidence needed for a completion or actionable pause.
              ...(finishedState &&
              (event.type === 'plan_run_finished' || isActionablePlanPause(finishedState))
                ? // Stored run state can hold undefined optionals the frame encoder rejects.
                  { fullState: JSON.parse(JSON.stringify(finishedState)) as JsonValue }
                : {})
            },
            { sessionId }
          )
        }
      },
      // The desktop host starts the automatic continuation after it persists the finish
      // event, so that follow-up turn goes through the normal prompt-run persistence path.
      continueConversation: () => undefined,
      logError: (error, metadata) => {
        this.diagnostic(`Plan ${metadata.runId} ${metadata.source} failed: ${String(error)}`)
      },
      store,
      evidenceStore,
      readTargetKernelCapabilities: () => new Set(['methodConstraintsV1'])
    })
  }

  bind(core: KernelProtocolCore): void {
    this.core = core
  }

  recordToolReceipt(sessionId: string, receipt: ToolExecutionReceipt): void {
    this.service.recordToolReceipt?.(receipt, sessionId)
  }

  findExecutionByWrapperRunId(
    sessionId: string,
    planRunId: string,
    wrapperRunId: string
  ): ExecutionEvidenceRecord | undefined {
    return this.service.findExecutionByWrapperRunId?.(sessionId, planRunId, wrapperRunId)
  }

  reconcilePendingWrappers(
    sessionId: string,
    planRunId: string,
    lookup: Parameters<NonNullable<PlanRunService['reconcilePendingWrappers']>>[2]
  ): Promise<number> {
    return (
      this.service.reconcilePendingWrappers?.(sessionId, planRunId, lookup) ?? Promise.resolve(0)
    )
  }

  recordAuthorizedConstraintChange(
    sessionId: string,
    planRunId: string,
    change: AuthorizedConstraintChange
  ): void {
    this.service.recordAuthorizedConstraintChange?.(sessionId, planRunId, change)
  }

  readAuthorizedConstraintChanges(
    sessionId: string,
    planRunId: string
  ): readonly AuthorizedConstraintChange[] {
    return this.service.readAuthorizedConstraintChanges?.(sessionId, planRunId) ?? []
  }

  private async reconcileSessionPendingWrappers(sessionId: string): Promise<void> {
    if (!this.queryWrapperJobStatus) return
    const runs = await this.service.list(sessionId).catch(() => [])
    for (const run of runs) {
      if (run.status !== 'running' && run.status !== 'paused') continue
      await this.reconcilePendingWrappers(sessionId, run.id, (wrapperRunId) =>
        this.queryWrapperJobStatus!(sessionId, wrapperRunId)
      ).catch((error) => {
        this.diagnostic(`Plan ${run.id} wrapper reconcile failed: ${String(error)}`)
      })
    }
  }

  async openSession(sessionId: string): Promise<void> {
    await this.importAdoptedRuns(sessionId)
    this.loaded.add(sessionId)
    await this.service.recoverSession(sessionId)
    await this.reconcileSessionPendingWrappers(sessionId)
    // Agent-run receipts open first and settle every request the previous kernel left
    // open, so an unknown plan launch whose request is settled cannot still be running.
    await this.service.releaseSettledLaunches(
      sessionId,
      (requestId) => this.launchSettled(sessionId, requestId),
      (requestId, runId) => this.childSettled(sessionId, requestId, runId),
      (requestId, runId) => this.childCompletion(sessionId, requestId, runId)
    )
    await this.replayRecoverableEvents(sessionId)
  }

  replayResearchPauses(sessionId: string): Promise<void> {
    return this.service.replayResearchPauses(sessionId)
  }

  async replayRecoverableEvents(sessionId: string): Promise<void> {
    await this.reconcileSessionPendingWrappers(sessionId)
    // A genuine session.open/rebind may have lost an earlier event before
    // desktop binding. Always allow receipt recovery; the desktop dedupes it.
    await this.service.replayRecoverableEvents(sessionId, true)
  }

  closeSession(sessionId: string): void {
    this.loaded.delete(sessionId)
    this.service.evictSession?.(sessionId)
  }

  async suspendSession(sessionId: string): Promise<void> {
    await this.service.suspendSession(sessionId)
  }

  async interruptRunningSteps(sessionId: string, cause?: AgentRunCancelCause): Promise<void> {
    await this.service.interruptRunningSteps(sessionId, cause)
  }

  private async importAdoptedRuns(sessionId: string): Promise<void> {
    const migration = await readMigration(
      kernelSessionMigrationPaths(this.agentDir, sessionId).migration
    ).catch(() => undefined)
    const sourceSessionId = migration?.source.phiSessionId
    if (!sourceSessionId || sourceSessionId === sessionId) return
    for (const legacy of listPlanRuns(sourceSessionId, this.agentDir)) {
      if (readPlanRun(sessionId, legacy.id, this.agentDir)) continue
      writePlanRun({ ...structuredClone(legacy), sessionId }, this.agentDir)
      if (!readPlanRunExecutionEvidence(sessionId, legacy.id, this.agentDir)) {
        const legacyEvidence = readPlanRunExecutionEvidence(
          sourceSessionId,
          legacy.id,
          this.agentDir
        )
        if (legacyEvidence && legacyEvidence.length > 0) {
          writePlanRunExecutionEvidence(sessionId, legacy.id, legacyEvidence, this.agentDir)
        }
      }
      if (!readPlanRunRecoveryBudgets(sessionId, legacy.id, this.agentDir)) {
        const legacyBudgets = readPlanRunRecoveryBudgets(sourceSessionId, legacy.id, this.agentDir)
        if (legacyBudgets) {
          writePlanRunRecoveryBudgets(sessionId, legacy.id, legacyBudgets, this.agentDir)
        }
      }
      if (!readPlanRunAuthorizedConstraintChanges(sessionId, legacy.id, this.agentDir)) {
        const legacyChanges = readPlanRunAuthorizedConstraintChanges(
          sourceSessionId,
          legacy.id,
          this.agentDir
        )
        if (legacyChanges && legacyChanges.length > 0) {
          writePlanRunAuthorizedConstraintChanges(
            sessionId,
            legacy.id,
            legacyChanges,
            this.agentDir
          )
        }
      }
    }
  }

  approved(sessionId: string, spec: PlanSpec, replanRequestId?: string): Promise<PlanRunState> {
    return replanRequestId
      ? this.service.applyApprovedReplan(sessionId, sessionId, replanRequestId, spec)
      : this.service.startFromApprovedPlan(sessionId, spec, {
          expectedRuntimeSessionId: sessionId,
          assertCurrent: () => {
            if (!this.loaded.has(sessionId)) throw new Error('Plan review is no longer active.')
          }
        })
  }

  cancelled(sessionId: string, replanRequestId?: string): void {
    if (replanRequestId) this.service.cancelReplan(sessionId, replanRequestId)
  }

  list(sessionId: string): Promise<PlanRunState[]> {
    return this.service.list(sessionId)
  }

  hasActiveWork(sessionId: string): boolean {
    return this.service.hasActiveWork(sessionId)
  }

  hasUnfinishedPlan(sessionId: string): boolean {
    return this.service.hasUnfinishedPlan(sessionId)
  }

  getUnfinishedPlanSummary(sessionId: string): string | undefined {
    return this.service.getUnfinishedPlanSummary?.(sessionId)
  }

  validateReplanProposal(
    sessionId: string,
    replanRequestId: string,
    spec: PlanSpec
  ): ReturnType<PlanRunService['validateReplanProposal']> {
    return this.service.validateReplanProposal(sessionId, replanRequestId, spec)
  }

  previewReplanImpact(
    sessionId: string,
    replanRequestId: string,
    spec: PlanSpec
  ): Promise<PlanReplanParallelImpact | null> {
    return this.service.previewReplanImpact(sessionId, replanRequestId, spec)
  }

  get(sessionId: string, runId: string): Promise<PlanRunState | null> {
    return this.service.get(sessionId, runId)
  }

  retryStep(
    sessionId: string,
    runId: string,
    stepId: string,
    guidance?: string,
    source?: 'user' | 'agent'
  ): Promise<PlanRunState> {
    return this.service.retryStep(sessionId, runId, stepId, guidance, source)
  }

  skipStep(sessionId: string, runId: string, stepId: string): Promise<PlanRunState> {
    return this.service.skipStep(sessionId, runId, stepId)
  }

  replan(sessionId: string, runId: string): Promise<PlanRunReplanRequest> {
    return this.service.requestReplan(sessionId, runId)
  }

  stop(sessionId: string, runId: string, cause?: AgentRunCancelCause): Promise<PlanRunState> {
    return this.service.stop(sessionId, runId, cause)
  }

  getStepForbiddenIntents(
    sessionId: string,
    planRunId: string,
    stepId: string
  ): readonly import('../../shared/planRunTypes').PlanMethodIntent[] {
    const state = readPlanRun(sessionId, planRunId, this.agentDir)
    if (!state || state.sessionId !== sessionId) return []
    return (state.spec.methodIntents ?? []).filter(
      (intent) =>
        intent.mode === 'forbidden' &&
        (!intent.scope?.stepIds?.length || intent.scope.stepIds.includes(stepId))
    )
  }
}
