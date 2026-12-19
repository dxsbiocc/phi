import { randomUUID } from 'node:crypto'

import type { AgentRunCancelCause } from '../agents/registry'
import type {
  PlanReplanParallelImpact,
  PlanRunFinishedEvent,
  PlanRunReplanRequest,
  PlanRunState,
  PlanSpec
} from '../../../shared/planRunTypes'
import { PLAN_MAX_REPLANS, PLAN_SPEC_VERSION } from '../../../shared/planRunTypes'
import type { ScientificAuditPacket } from '../../../shared/scientificAuditTypes'
import { agentRunCompletions, type AgentRunCompletion } from './execution/agent-run-completions'
import { completionOutcome, createEngineStepRunner } from './execution/engine-step-runner'
import {
  createPlanExecutor,
  type PlanExecutor,
  type PlanExecutorEvent
} from './execution/plan-executor'
import { assertTargetKernelSupportsPlanConstraints } from './execution/plan-executor-verification'
import {
  evaluateWorkspacePlanStaleness,
  evaluateWorkspaceStepCompatibility,
  stepReportRequiresWorkspaceCrossCheck,
  verifyWorkspacePlanStepChecks,
  type ResolvedPlanWorkspace
} from './execution/workspace-step-verifier'
import {
  createDerivedRerunPlanSpec,
  requiredEvidenceStepIds,
  type PlanStalenessReport
} from '../scientific-context/staleness'
import { analyzeReplanParallelImpact, reducePlanRun } from './model/plan-run-state'
import { resolvePlanRoundMetadata } from './model/plan-round-chain'
import { validatePlanSpec, type PlanSpecValidationResult } from './model/plan-spec'
import type {
  ApprovedPlanStartGuard,
  PlanRunService,
  PlanRunServiceDependencies,
  PlanRunServiceStore
} from './plan-run-service-contract'
import {
  deliveryReplaySnapshotEvent,
  planRunTimelineSnapshot,
  snapshotEvent
} from './plan-run-timeline-snapshot'
import { replanPrompt } from './replan-prompt'
import { createPlanRunEvidenceRecorder } from './plan-run-evidence'
import { PlanRunExecutionEvidenceBridge } from './plan-run-execution-evidence'
import { compilePlanProvenanceReport, type PlanProvenanceReportBundle } from './provenance-report'
import {
  ExecutionEvidenceStore,
  type ExecutionEvidenceRecord,
  type ToolExecutionReceipt
} from '../engine/phi-extension/lib/execution-evidence'
import { compileScientificAuditPacket } from '../verification/scientific-audit-packet'
import { createDefaultPlanRunStore } from './persistence/plan-run-store'
import type { AuthorizedConstraintChange } from '../engine/phi-extension/lib/method-constraints'

export type {
  ApprovedPlanStartGuard,
  PlanRunService,
  PlanRunServiceDependencies,
  PlanRunServiceStore
} from './plan-run-service-contract'
export { planRunTimelineSnapshot }

interface PendingReplan {
  requestId: string
  runId: string
  runtimeSessionId: string
  entered: boolean
  applying: boolean
  cancelling: boolean
}

function canReplanState(state: PlanRunState): boolean {
  return (
    state.spec.version === PLAN_SPEC_VERSION &&
    state.status === 'paused' &&
    !state.stopRequested &&
    !state.approvedReplacement &&
    !Object.values(state.steps).some(
      (step) => step.status === 'launching' || step.status === 'unknown'
    )
  )
}

const defaultStore: PlanRunServiceStore = createDefaultPlanRunStore()

const RUNTIME_UNAVAILABLE_MESSAGE =
  'The conversation runtime is not running; open the conversation to continue the plan.'

function stateFingerprint(state: PlanRunState): string {
  return JSON.stringify([
    state.status,
    state.stopRequested,
    Boolean(state.approvedReplacement),
    state.replans,
    state.spec.steps.map((step) => [step.id, state.steps[step.id]?.status, step.agent])
  ])
}

function emitTimeline<StoredEvent extends Record<string, unknown>>(
  deps: PlanRunServiceDependencies<StoredEvent>,
  type: string,
  state: PlanRunState,
  deliveryReplay = false
): void {
  const event = deliveryReplay
    ? deliveryReplaySnapshotEvent(type, state)
    : snapshotEvent(type, state)
  const stored = deps.timeline.append(state.sessionId, event)
  deps.timeline.broadcast(state.sessionId, stored, state)
}

function reportServiceError<StoredEvent extends Record<string, unknown>>(
  deps: PlanRunServiceDependencies<StoredEvent>,
  runId: string,
  source: string,
  error: unknown
): void {
  try {
    deps.logError(error, { runId, source })
  } catch {
    // Logging is best-effort and must not stop deterministic plan execution.
  }
}

function planExecutorEvents<StoredEvent extends Record<string, unknown>>(
  deps: PlanRunServiceDependencies<StoredEvent>,
  store: PlanRunServiceStore
): { emit(event: PlanExecutorEvent): Promise<void>; prime(state: PlanRunState): void } {
  const fingerprints = new Map<string, string>()
  const evidence = createPlanRunEvidenceRecorder(
    store,
    (sessionId) => resolveSessionWorkspace(deps, sessionId),
    (runId, error) => reportServiceError(deps, runId, 'evidence_fingerprint', error)
  )
  return {
    prime(state) {
      fingerprints.set(state.id, stateFingerprint(state))
      evidence.prime(state)
    },
    async emit(event) {
      if (event.type === 'executor_error') {
        reportServiceError(deps, event.runId, 'executor', event.error)
        return
      }
      if (event.type === 'state_changed') {
        await evidence.record(event.state)
        if (event.state.status === 'stopped') await evidence.finish(event.state)
        const fingerprint = stateFingerprint(event.state)
        if (fingerprints.get(event.state.id) === fingerprint) return
        fingerprints.set(event.state.id, fingerprint)
        try {
          emitTimeline(deps, 'plan_run_updated', event.state)
          // A stopped run ends here: the executor reports run_finished only for completed
          // runs. Record the ending, but the user stopped it, so the agent is not woken.
          if (event.state.status === 'stopped') {
            emitTimeline(deps, 'plan_run_finished', event.state)
          }
        } catch (error) {
          reportServiceError(deps, event.state.id, 'timeline_update', error)
        } finally {
          if (event.state.status === 'stopped') fingerprints.delete(event.state.id)
        }
        return
      }
      await evidence.finish(event.state)
      fingerprints.delete(event.state.id)
      const finished: PlanRunFinishedEvent = {
        type: 'plan_run_finished',
        runId: event.state.id,
        state: event.state
      }
      try {
        emitTimeline(deps, finished.type, event.state)
      } catch (error) {
        reportServiceError(deps, event.state.id, 'timeline_finish', error)
      }
      try {
        deps.continueConversation(event.state.sessionId, finished)
      } catch (error) {
        reportServiceError(deps, event.state.id, 'continuation', error)
      }
    }
  }
}

class PlanRunServiceImplementation<
  StoredEvent extends Record<string, unknown>
> implements PlanRunService {
  private readonly recoveredSessions = new Set<string>()
  private readonly recoveries = new Map<string, Promise<PlanRunState[]>>()
  private readonly replanRequests = new Map<string, PendingReplan>()
  private readonly replanAdmissions = new Set<string>()
  private readonly activeMutations = new Map<string, number>()
  private readonly stopAdmissions = new Map<string, number>()

  constructor(
    private readonly executor: PlanExecutor,
    private readonly deps: PlanRunServiceDependencies<StoredEvent>,
    private readonly store: PlanRunServiceStore,
    private readonly primeTimelineState: (state: PlanRunState) => void,
    private readonly evidenceStore: ExecutionEvidenceStore,
    private readonly evidenceBridge: PlanRunExecutionEvidenceBridge
  ) {}

  recordToolReceipt(
    receipt: ToolExecutionReceipt,
    sessionId?: string
  ): { applied: boolean; record: ExecutionEvidenceRecord } {
    return this.evidenceBridge.recordToolReceipt(receipt, sessionId)
  }

  getEvidenceStore(): ExecutionEvidenceStore {
    return this.evidenceStore
  }

  findExecutionByWrapperRunId(
    sessionId: string,
    planRunId: string,
    wrapperRunId: string
  ): ExecutionEvidenceRecord | undefined {
    return this.evidenceBridge.findByWrapperRunId(sessionId, planRunId, wrapperRunId)
  }

  reconcileWrapperTerminal(
    input: Parameters<PlanRunExecutionEvidenceBridge['reconcileWrapperTerminal']>[0]
  ): ReturnType<PlanRunExecutionEvidenceBridge['reconcileWrapperTerminal']> {
    return this.evidenceBridge.reconcileWrapperTerminal(input)
  }

  reconcilePendingWrappers(
    sessionId: string,
    planRunId: string,
    queryStatus: Parameters<PlanRunExecutionEvidenceBridge['reconcilePendingWrappers']>[2]
  ): Promise<number> {
    return this.evidenceBridge.reconcilePendingWrappers(sessionId, planRunId, queryStatus)
  }

  recordAuthorizedConstraintChange(
    sessionId: string,
    planRunId: string,
    change: AuthorizedConstraintChange
  ): void {
    this.evidenceBridge.recordAuthorizedConstraintChange(sessionId, planRunId, change)
  }

  readAuthorizedConstraintChanges(
    sessionId: string,
    planRunId: string
  ): readonly AuthorizedConstraintChange[] {
    return this.evidenceBridge.readAuthorizedConstraintChanges(sessionId, planRunId)
  }

  private async requireActive(phiSessionId: string, runId: string): Promise<PlanRunState> {
    await this.recoverSession(phiSessionId)
    const active = this.executor.get(runId)
    if (active?.sessionId === phiSessionId) return active
    const stored = this.store.read(phiSessionId, runId)
    if (!stored) throw new Error(`Plan run not found: ${runId}`)
    throw new Error(`Plan run is already ${stored.status}: ${runId}`)
  }

  async startFromApprovedPlan(
    phiSessionId: string,
    spec: PlanSpec,
    guard?: ApprovedPlanStartGuard
  ): Promise<PlanRunState> {
    const recovered = await this.recoverSession(phiSessionId)
    if (recovered.some((state) => state.spec.version !== PLAN_SPEC_VERSION)) {
      throw new Error(
        'Stop the legacy plan after reconciling active launches before starting a new plan.'
      )
    }
    const assertCurrent = (): void => {
      if (this.stopAdmissions.has(phiSessionId)) {
        throw new Error('Wait for the previous plan to stop before starting a new plan.')
      }
      if (this.replanRequests.get(phiSessionId)?.applying) {
        throw new Error('Wait for the previous plan children to finish before starting a new plan.')
      }
      if (guard?.signal?.aborted) throw new Error('Plan review is no longer active.')
      guard?.assertCurrent()
      const runtimeSessionId = this.deps.resolveRuntimeSessionId(phiSessionId)
      if (!runtimeSessionId || (guard && runtimeSessionId !== guard.expectedRuntimeSessionId)) {
        throw new Error(RUNTIME_UNAVAILABLE_MESSAGE)
      }
    }
    assertCurrent()
    const resolvedSpec =
      typeof spec.parentRunId === 'string' && spec.parentRunId.trim().length > 0
        ? { ...spec, ...resolvePlanRoundMetadata(spec, '', this.store.list(phiSessionId)) }
        : spec
    return this.executor.start(resolvedSpec, phiSessionId, assertCurrent)
  }

  hasActiveWork(phiSessionId: string): boolean {
    return this.store
      .list(phiSessionId)
      .some(
        (state) =>
          state.status === 'running' ||
          Object.values(state.steps).some(
            (step) =>
              step.status === 'running' || step.status === 'launching' || step.status === 'unknown'
          )
      )
  }

  hasUnfinishedPlan(phiSessionId: string): boolean {
    return this.store
      .list(phiSessionId)
      .some((state) => state.status === 'running' || state.status === 'paused')
  }

  getUnfinishedPlanSummary(phiSessionId: string): string | undefined {
    const active = this.store
      .list(phiSessionId)
      .map((saved) => this.executor.get(saved.id) ?? saved)
      .filter((state) => state.status === 'running' || state.status === 'paused')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
    if (!active) return undefined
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

  async list(phiSessionId: string): Promise<PlanRunState[]> {
    await this.recoverSession(phiSessionId)
    return this.store
      .list(phiSessionId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  async get(phiSessionId: string, runId: string): Promise<PlanRunState | null> {
    await this.recoverSession(phiSessionId)
    const active = this.executor.get(runId)
    return active?.sessionId === phiSessionId ? active : this.store.read(phiSessionId, runId)
  }

  private assertNoReplanMutation(phiSessionId: string, runId: string): void {
    if (
      this.replanAdmissions.has(phiSessionId) ||
      this.replanRequests.get(phiSessionId)?.runId === runId
    ) {
      throw new Error('A replan is in progress for this plan run.')
    }
  }

  private async mutateRun(
    phiSessionId: string,
    runId: string,
    action: () => Promise<PlanRunState>
  ): Promise<PlanRunState> {
    this.assertNoReplanMutation(phiSessionId, runId)
    this.activeMutations.set(phiSessionId, (this.activeMutations.get(phiSessionId) ?? 0) + 1)
    try {
      await this.requireActive(phiSessionId, runId)
      this.assertNoReplanMutation(phiSessionId, runId)
      return await action()
    } finally {
      const remaining = (this.activeMutations.get(phiSessionId) ?? 1) - 1
      if (remaining) this.activeMutations.set(phiSessionId, remaining)
      else this.activeMutations.delete(phiSessionId)
    }
  }

  pause(phiSessionId: string, runId: string): Promise<PlanRunState> {
    return this.mutateRun(phiSessionId, runId, () => this.executor.pause(runId))
  }

  resume(phiSessionId: string, runId: string): Promise<PlanRunState> {
    return this.mutateRun(phiSessionId, runId, () => this.executor.resume(runId))
  }

  async stop(
    phiSessionId: string,
    runId: string,
    cause?: AgentRunCancelCause
  ): Promise<PlanRunState> {
    this.stopAdmissions.set(phiSessionId, (this.stopAdmissions.get(phiSessionId) ?? 0) + 1)
    let admitting = true
    const releaseAdmission = (): void => {
      if (!admitting) return
      admitting = false
      const remaining = (this.stopAdmissions.get(phiSessionId) ?? 1) - 1
      if (remaining) this.stopAdmissions.set(phiSessionId, remaining)
      else this.stopAdmissions.delete(phiSessionId)
    }
    try {
      if (this.executor.get(runId)?.sessionId !== phiSessionId)
        await this.requireActive(phiSessionId, runId)
      const stop = this.executor.stop(runId, cause)
      this.dropReplanForStop(phiSessionId, runId)
      releaseAdmission()
      return await stop
    } finally {
      releaseAdmission()
    }
  }

  /**
   * Stopping a plan ends any replan still being drafted for it. The request is dropped even if
   * the conversation cannot leave replan mode, since a proposal for a stopped run fails anyway.
   */
  private dropReplanForStop(phiSessionId: string, runId: string): void {
    const request = this.replanRequests.get(phiSessionId)
    if (!request || request.runId !== runId) return
    this.replanRequests.delete(phiSessionId)
    if (
      request.entered &&
      this.deps.exitReplanMode &&
      this.deps.resolveRuntimeSessionId(phiSessionId) === request.runtimeSessionId
    ) {
      void this.deps
        .exitReplanMode(request.runtimeSessionId, request.requestId, true)
        .catch(() => false)
    }
  }

  retryStep(
    phiSessionId: string,
    runId: string,
    stepId: string,
    guidance?: string,
    source?: 'user' | 'agent'
  ): Promise<PlanRunState> {
    return this.mutateRun(phiSessionId, runId, async () => {
      let rollback: (() => void) | undefined
      if (source === 'agent') {
        const budget = this.evidenceBridge.evaluateStepAgentRetry(
          this.executor.get(runId),
          runId,
          stepId,
          guidance
        )
        if (!budget.allowed) {
          throw new Error(budget.reason ?? 'Automatic recovery budget exhausted for this step.')
        }
        rollback = budget.rollback
      }
      try {
        return await this.executor.retryStep(runId, stepId, guidance, source)
      } catch (error) {
        rollback?.()
        throw error
      }
    })
  }

  skipStep(phiSessionId: string, runId: string, stepId: string): Promise<PlanRunState> {
    return this.mutateRun(phiSessionId, runId, () => this.executor.skipStep(runId, stepId))
  }

  private async reuseOrClearReplan(
    phiSessionId: string,
    runtimeSessionId: string,
    state: PlanRunState
  ): Promise<PlanRunReplanRequest | null> {
    const existing = this.replanRequests.get(phiSessionId)
    if (!existing) return null
    if (existing.applying) throw new Error('Approved plan replacement is already in progress.')
    if (existing.runtimeSessionId !== runtimeSessionId) {
      // The old runtime no longer owns this Phi session. Its request cannot pass
      // the runtime identity check at approval, so an absent old worker cannot block a new one.
      this.replanRequests.delete(phiSessionId)
    } else if (
      existing.runId === state.id &&
      existing.entered &&
      !existing.applying &&
      !existing.cancelling
    ) {
      return { requestId: existing.requestId, runId: state.id, prompt: replanPrompt(state) }
    } else {
      throw new Error('A replan is already in progress.')
    }
    if (this.replanRequests.has(phiSessionId)) throw new Error('A replan is already in progress.')
    return null
  }

  private async rollbackEnteredReplan(phiSessionId: string, request: PendingReplan): Promise<void> {
    if (this.replanRequests.get(phiSessionId) !== request) return
    if (!request.entered) {
      this.replanRequests.delete(phiSessionId)
      return
    }
    if (!this.deps.exitReplanMode) return
    try {
      if (await this.deps.exitReplanMode(request.runtimeSessionId, request.requestId)) {
        this.replanRequests.delete(phiSessionId)
      }
    } catch {
      // Keep the binding so a later request can retry exact rollback.
    }
  }

  async requestReplan(phiSessionId: string, runId: string): Promise<PlanRunReplanRequest> {
    if (
      this.replanAdmissions.has(phiSessionId) ||
      this.activeMutations.has(phiSessionId) ||
      this.stopAdmissions.has(phiSessionId)
    ) {
      throw new Error('A plan run operation is already in progress.')
    }
    this.replanAdmissions.add(phiSessionId)
    try {
      const state = await this.requireActive(phiSessionId, runId)
      if (state.spec.version !== PLAN_SPEC_VERSION) {
        throw new Error('Legacy plans are read-only. Stop the plan and start a new plan.')
      }
      if (!canReplanState(state)) {
        throw new Error('The plan must be fully paused before replanning.')
      }
      if (state.replans >= PLAN_MAX_REPLANS) throw new Error('Plan replan limit has been reached.')
      const runtimeSessionId = this.deps.resolveRuntimeSessionId(phiSessionId)
      if (!runtimeSessionId) throw new Error(RUNTIME_UNAVAILABLE_MESSAGE)
      if (!this.deps.enterReplanMode) throw new Error('Plan replan mode is unavailable.')
      const reused = await this.reuseOrClearReplan(phiSessionId, runtimeSessionId, state)
      if (reused) return reused
      const current = this.executor.get(runId)
      if (
        !current ||
        current.sessionId !== phiSessionId ||
        !canReplanState(current) ||
        this.stopAdmissions.has(phiSessionId)
      ) {
        throw new Error('The plan must be fully paused before replanning.')
      }
      const request: PendingReplan = {
        requestId: randomUUID(),
        runId,
        runtimeSessionId,
        entered: false,
        applying: false,
        cancelling: false
      }
      this.replanRequests.set(phiSessionId, request)
      try {
        await this.deps.enterReplanMode(runtimeSessionId, request.requestId)
        request.entered = true
        if (this.replanRequests.get(phiSessionId) !== request) {
          await this.deps
            .exitReplanMode?.(runtimeSessionId, request.requestId, true)
            .catch(() => false)
          throw new Error('Plan replan request was cancelled.')
        }
        if (this.deps.resolveRuntimeSessionId(phiSessionId) !== runtimeSessionId) {
          throw new Error(RUNTIME_UNAVAILABLE_MESSAGE)
        }
        return { requestId: request.requestId, runId, prompt: replanPrompt(state) }
      } catch (error) {
        await this.rollbackEnteredReplan(phiSessionId, request)
        throw error
      }
    } finally {
      this.replanAdmissions.delete(phiSessionId)
    }
  }

  pendingReplanForRun(
    phiSessionId: string,
    runId: string
  ): { requestId: string; runId: string } | null {
    const request = this.replanRequests.get(phiSessionId)
    return request?.runId === runId ? { requestId: request.requestId, runId: request.runId } : null
  }

  pendingReplan(
    phiSessionId: string,
    runtimeSessionId: string
  ): { requestId: string; runId: string } | null {
    const request = this.replanRequests.get(phiSessionId)
    return request?.runtimeSessionId === runtimeSessionId && !request.cancelling
      ? { requestId: request.requestId, runId: request.runId }
      : null
  }

  async cancelRequestedReplan(
    phiSessionId: string,
    runId: string,
    requestId: string
  ): Promise<void> {
    const request = this.replanRequests.get(phiSessionId)
    if (!request || request.runId !== runId || request.requestId !== requestId) return
    if (request.applying) throw new Error('Approved plan replacement is already in progress.')
    if (request.cancelling) return
    request.cancelling = true
    try {
      if (this.deps.resolveRuntimeSessionId(phiSessionId) !== request.runtimeSessionId) {
        this.replanRequests.delete(phiSessionId)
        return
      }
      if (!this.deps.exitReplanMode) throw new Error('Plan replan mode cannot be cancelled.')
      const exited = await this.deps.exitReplanMode(request.runtimeSessionId, requestId)
      if (!exited) throw new Error('Plan replan mode is already active in a conversation.')
      if (this.replanRequests.get(phiSessionId) === request)
        this.replanRequests.delete(phiSessionId)
    } finally {
      request.cancelling = false
    }
  }

  async validateReplanProposal(
    phiSessionId: string,
    requestId: string,
    spec: unknown
  ): Promise<PlanSpecValidationResult> {
    const request = this.replanRequests.get(phiSessionId)
    if (!request || request.requestId !== requestId || request.cancelling) {
      return { ok: false, errors: ['Plan replan request is no longer active.'] }
    }
    const result = validatePlanSpec(spec)
    if (!result.ok) return result
    try {
      const state = await this.requireActive(phiSessionId, request.runId)
      const replacement = reducePlanRun(state, {
        type: 'replace_remaining_steps',
        spec: result.spec,
        at: new Date().toISOString()
      })
      assertTargetKernelSupportsPlanConstraints(replacement.spec, phiSessionId, {
        readTargetKernelCapabilities: this.deps.readTargetKernelCapabilities
      })
      return { ok: true, spec: replacement.spec }
    } catch (error) {
      return { ok: false, errors: [error instanceof Error ? error.message : String(error)] }
    }
  }

  async previewReplanImpact(
    phiSessionId: string,
    requestId: string,
    spec: PlanSpec
  ): Promise<PlanReplanParallelImpact | null> {
    const request = this.replanRequests.get(phiSessionId)
    if (!request || request.requestId !== requestId || request.cancelling) return null
    const state = await this.get(phiSessionId, request.runId)
    if (!state) return null
    const impact = analyzeReplanParallelImpact(state, spec)
    if (
      impact.affectedRunningSteps.length === 0 &&
      impact.preservedRunningSteps.length === 0 &&
      !impact.lockedStepIds?.length &&
      !impact.incompleteAuditStepIds?.length &&
      impact.previousMethodIntents === undefined
    ) {
      return null
    }
    return impact
  }

  private async recoverCommittedReplacement(
    phiSessionId: string,
    request: PendingReplan,
    previousReplans: number,
    error: unknown
  ): Promise<PlanRunState> {
    const current = this.executor.get(request.runId) ?? this.store.read(phiSessionId, request.runId)
    if (!current || current.replans === previousReplans) throw error
    // Replacement persisted before becoming active in memory. A later event
    // failure must keep the already approved plan and pause further scheduling.
    this.replanRequests.delete(phiSessionId)
    reportServiceError(this.deps, request.runId, 'replan_persist', error)
    if (current.status !== 'running') return current
    try {
      return await this.executor.pause(request.runId)
    } catch (pauseError) {
      reportServiceError(this.deps, request.runId, 'replan_pause', pauseError)
      return this.executor.get(request.runId) ?? current
    }
  }

  async applyApprovedReplan(
    phiSessionId: string,
    runtimeSessionId: string,
    requestId: string,
    spec: PlanSpec
  ): Promise<PlanRunState> {
    const request = this.replanRequests.get(phiSessionId)
    if (
      !request ||
      request.requestId !== requestId ||
      request.runtimeSessionId !== runtimeSessionId ||
      request.applying ||
      request.cancelling
    ) {
      throw new Error('Plan replan request is no longer active for this conversation.')
    }
    request.applying = true
    try {
      await this.requireActive(phiSessionId, request.runId)
      if (this.deps.resolveRuntimeSessionId(phiSessionId) !== runtimeSessionId) {
        throw new Error(RUNTIME_UNAVAILABLE_MESSAGE)
      }
      const validation = await this.validateReplanProposal(phiSessionId, requestId, spec)
      if (!validation.ok) throw new Error(validation.errors.join(' '))
      if (
        this.replanRequests.get(phiSessionId) !== request ||
        this.deps.resolveRuntimeSessionId(phiSessionId) !== runtimeSessionId
      ) {
        throw new Error('Plan replan request is no longer active for this conversation.')
      }
      const before = this.executor.get(request.runId)
      if (!before || !canReplanState(before)) {
        throw new Error('The plan must be fully paused before replanning.')
      }
      try {
        const replaced = await this.executor.replaceRemainingSteps(request.runId, validation.spec)
        this.replanRequests.delete(phiSessionId)
        return replaced
      } catch (error) {
        return this.recoverCommittedReplacement(phiSessionId, request, before.replans, error)
      }
    } finally {
      request.applying = false
    }
  }

  cancelReplan(phiSessionId: string, requestId: string): void {
    if (this.replanRequests.get(phiSessionId)?.requestId === requestId) {
      this.replanRequests.delete(phiSessionId)
    }
  }

  async recoverSession(phiSessionId: string): Promise<PlanRunState[]> {
    if (this.recoveredSessions.has(phiSessionId)) return this.store.listUnfinished(phiSessionId)
    const pending = this.recoveries.get(phiSessionId)
    if (pending) return pending
    const recovery = this.recover(phiSessionId)
    this.recoveries.set(phiSessionId, recovery)
    try {
      const states = await recovery
      this.recoveredSessions.add(phiSessionId)
      return states
    } finally {
      this.recoveries.delete(phiSessionId)
    }
  }

  replayResearchPauses(phiSessionId: string): Promise<void> {
    return this.replayRecoverableEvents(phiSessionId, false)
  }

  async replayRecoverableEvents(
    phiSessionId: string,
    includeCompletedDeliveries: boolean
  ): Promise<void> {
    // Recovery primes change fingerprints; a waiting question is still actionable even
    // when the step did not change. The desktop tracks actual prompt admission receipts.
    if (!this.recoveredSessions.has(phiSessionId)) await this.recoverSession(phiSessionId)
    const savedStates = includeCompletedDeliveries
      ? this.store.list(phiSessionId)
      : this.store.listUnfinished(phiSessionId)
    for (const saved of savedStates) {
      const state = this.executor.get(saved.id) ?? saved
      if (state.status !== 'completed' && state.status !== 'stopped') {
        emitTimeline(this.deps, 'plan_run_updated', state)
      } else if (
        includeCompletedDeliveries &&
        state.status === 'completed' &&
        state.spec.deliverables?.length
      ) {
        // Only durable explicit declarations are eligible. This is not a new
        // completion and must never cause another model-summary turn.
        try {
          emitTimeline(this.deps, 'plan_run_finished', state, true)
        } catch (error) {
          reportServiceError(this.deps, state.id, 'delivery_replay', error)
        }
      }
    }
  }

  async suspendSession(phiSessionId: string): Promise<void> {
    await this.executor.suspendSession(phiSessionId)
  }

  async interruptRunningSteps(phiSessionId: string, cause?: AgentRunCancelCause): Promise<void> {
    await this.executor.interruptRunningSteps(phiSessionId, cause)
  }

  async releaseSettledLaunches(
    phiSessionId: string,
    settled: (requestId: string) => boolean,
    childSettled: (requestId: string, agentRunId: string) => boolean,
    childCompletion: (requestId: string, agentRunId: string) => AgentRunCompletion | undefined
  ): Promise<void> {
    for (const state of await this.recoverSession(phiSessionId)) {
      if (state.stopRequested) {
        await this.executor.reconcileRequestedStop(state.id, childSettled)
        continue
      }
      if (state.approvedReplacement) {
        await this.executor.reconcileApprovedReplacement(state.id, (requestId, runId) => {
          const completion = childCompletion(requestId, runId)
          return completion ? completionOutcome(completion) : undefined
        })
        continue
      }
      for (const [stepId, step] of Object.entries(state.steps)) {
        if (step.status !== 'unknown' || !step.requestId) continue
        const quiescent =
          state.spec.version === PLAN_SPEC_VERSION && step.agentRunId
            ? childSettled(step.requestId, step.agentRunId)
            : settled(step.requestId)
        if (!quiescent) continue
        await this.executor.confirmLaunchQuiescent(state.id, stepId, step.requestId)
      }
    }
  }

  async inspectStaleness(phiSessionId: string, runId: string): Promise<PlanStalenessReport | null> {
    const state = await this.get(phiSessionId, runId)
    if (!state) return null
    const workspace = resolveSessionWorkspace(this.deps, phiSessionId)
    if (workspace.kind === 'unavailable') return null
    const recorded = this.store.readEvidenceFingerprints?.(phiSessionId, runId) ?? {}
    return evaluateWorkspacePlanStaleness(
      state.spec,
      recorded,
      workspace,
      this.store.writeEvidenceFingerprints ? requiredEvidenceStepIds(state) : undefined
    )
  }

  async createDerivedRerunPlan(
    phiSessionId: string,
    runId: string
  ): Promise<{ parentRunId: string; staleness: PlanStalenessReport; spec: PlanSpec } | null> {
    const state = await this.get(phiSessionId, runId)
    if (!state || state.spec.version !== PLAN_SPEC_VERSION) return null
    const staleness = await this.inspectStaleness(phiSessionId, runId)
    if (!staleness) return null
    const staleIds = Object.keys(staleness.staleSteps)
    if (staleIds.length === 0) return null
    return {
      parentRunId: runId,
      staleness,
      spec: createDerivedRerunPlanSpec(runId, state.spec, staleIds)
    }
  }

  async compileProvenanceReport(
    phiSessionId: string,
    runId: string,
    options?: { agentDir?: string; phiVersion?: string }
  ): Promise<PlanProvenanceReportBundle | null> {
    const state = await this.get(phiSessionId, runId)
    if (!state) return null
    const projectRoot = this.deps.resolveProjectRoot?.(phiSessionId) ?? undefined
    const runEvidence = this.evidenceBridge.readProvenanceEvidence(phiSessionId, state)
    return compilePlanProvenanceReport({
      state,
      ...(projectRoot ? { projectRoot } : {}),
      ...(options?.agentDir ? { agentDir: options.agentDir } : {}),
      ...(options?.phiVersion ? { phiVersion: options.phiVersion } : {}),
      executionEvidence: runEvidence
    })
  }

  async compileAuditPacket(
    phiSessionId: string,
    runId: string,
    options?: { agentDir?: string; phiVersion?: string }
  ): Promise<ScientificAuditPacket | null> {
    const state = await this.get(phiSessionId, runId)
    if (!state) return null
    const runEvidence = this.evidenceBridge.readProvenanceEvidence(phiSessionId, state)
    const projectRoot = this.deps.resolveProjectRoot?.(phiSessionId) ?? undefined
    const fingerprints =
      this.store.readEvidenceFingerprints?.(phiSessionId, runId) ??
      (this.store.writeEvidenceFingerprints ? {} : undefined)
    return compileScientificAuditPacket({
      state,
      ...(projectRoot ? { projectRoot } : {}),
      ...(options?.agentDir ? { agentDir: options.agentDir } : {}),
      ...(options?.phiVersion ? { phiVersion: options.phiVersion } : {}),
      ...(fingerprints ? { fingerprints } : {}),
      executionEvidence: runEvidence
    })
  }

  evictSession(sessionId: string): void {
    this.evidenceBridge.evictSession(sessionId)
  }

  private async recover(phiSessionId: string): Promise<PlanRunState[]> {
    const recovered: PlanRunState[] = []
    for (const state of this.store.listUnfinished(phiSessionId)) {
      this.evidenceBridge.hydrateRun(phiSessionId, state.id)
      const existing = this.executor.get(state.id)
      if (existing) recovered.push(existing)
      else {
        this.primeTimelineState(state)
        recovered.push(await this.executor.recover(state))
      }
    }
    return recovered
  }
}

function resolveSessionWorkspace<StoredEvent extends Record<string, unknown>>(
  deps: PlanRunServiceDependencies<StoredEvent>,
  sessionId: string
): ResolvedPlanWorkspace {
  const remote = deps.resolveRemoteWorkspace?.(sessionId)
  if (remote) return { kind: 'remote', target: remote }
  const root = deps.resolveProjectRoot?.(sessionId)
  if (root) return { kind: 'local', rootDir: root }
  return { kind: 'unavailable' }
}

export function createPlanRunService<StoredEvent extends Record<string, unknown>>(
  deps: PlanRunServiceDependencies<StoredEvent>
): PlanRunService {
  const store = deps.store ?? defaultStore
  const completions = deps.completions ?? agentRunCompletions
  const resolveRuntimeSessionId = (phiSessionId: string): string | null => {
    const current = deps.resolveRuntimeSessionId(phiSessionId)
    if (!current) throw new Error(RUNTIME_UNAVAILABLE_MESSAGE)
    return current
  }
  const events = planExecutorEvents(deps, store)
  const runner = createEngineStepRunner({
    engine: deps.engine,
    completions,
    resolveRuntimeSessionId
  })
  const hasWorkspaceVerifier = Boolean(deps.resolveProjectRoot || deps.resolveRemoteWorkspace)
  const evidenceStore = deps.evidenceStore ?? new ExecutionEvidenceStore()
  const executorRef: { current?: PlanExecutor } = {}
  const evidenceBridge = new PlanRunExecutionEvidenceBridge({
    evidenceStore,
    store,
    getActiveRun: (runId) => executorRef.current?.get(runId),
    logError: deps.logError
  })
  const executor = createPlanExecutor({
    runner,
    store,
    events,
    readStepExecutionEvidence: ({ runId, stepId }) =>
      evidenceBridge.readStepEvidence(runId, stepId),
    readAuthorizedConstraintChanges: ({ sessionId, runId }) =>
      evidenceBridge.readAuthorizedConstraintChanges(sessionId, runId),
    clock: deps.clock ?? (() => new Date().toISOString()),
    ids: deps.ids ?? randomUUID,
    ...(deps.requiresDurableLaunch ? { requiresDurableLaunch: deps.requiresDurableLaunch } : {}),
    ...(deps.readStepLessons ? { readStepLessons: deps.readStepLessons } : {}),
    ...(deps.readTargetKernelCapabilities
      ? { readTargetKernelCapabilities: deps.readTargetKernelCapabilities }
      : {}),
    verifyStep: ({ sessionId, runId, step, report }) => {
      const spec = executor.get(runId)?.spec
      const needsWorkspace =
        Boolean(step.checks?.length) || stepReportRequiresWorkspaceCrossCheck(report.text)
      if (!needsWorkspace) {
        return verifyWorkspacePlanStepChecks(
          step,
          { kind: 'unavailable' },
          { spec, reportText: report.text }
        )
      }
      if (!hasWorkspaceVerifier) {
        return {
          ok: false,
          failures: [`Workspace verifier is not configured; cannot verify checks for "${step.id}".`]
        }
      }
      return verifyWorkspacePlanStepChecks(step, resolveSessionWorkspace(deps, sessionId), {
        spec,
        reportText: report.text
      })
    },
    ...(deps.enableCrossStepContextChecks === false
      ? {}
      : {
          preflightStep: ({ sessionId, step }) => {
            if (!step.inputContracts?.length) return { status: 'compatible' as const }
            if (!hasWorkspaceVerifier) {
              return {
                status: 'needs_input' as const,
                missingInputs: step.inputContracts.map((c) => c.path),
                summary: `Workspace verifier is not configured; cannot verify scientific input contracts before launching "${step.id}".`
              }
            }
            return evaluateWorkspaceStepCompatibility(
              step,
              resolveSessionWorkspace(deps, sessionId)
            )
          }
        }),
    ...(deps.maxConcurrent === undefined ? {} : { maxConcurrent: deps.maxConcurrent })
  })
  executorRef.current = executor
  return new PlanRunServiceImplementation(
    executor,
    deps,
    store,
    events.prime,
    evidenceStore,
    evidenceBridge
  )
}
