import { randomUUID } from 'node:crypto'
import type { AgentRunCancelCause } from '../../agents/registry'
import { hostBlockedReport, PlanHostBlockedError } from '../../agents/plan-host-block'
import {
  PLAN_SPEC_VERSION,
  type PlanMethodIntent,
  type PlanRunState,
  type PlanSpec,
  type PlanStep,
  type PlanStepPreflightResult,
  type PlanStepReportSummary
} from '../../../../shared/planRunTypes'
import { verifyMethodConstraintsForCompletion } from '../../engine/phi-extension'
import {
  analyzeReplanParallelImpact,
  createPlanRunState,
  reducePlanRun,
  type PlanRunEvent
} from '../model/plan-run-state'
import { validatePlanSpec } from '../model/plan-spec'
import { replacementReady } from '../model/approved-replacement'
import { planStepAgent } from '../model/plan-step-agent'
import { selectLaunchableSteps } from '../model/plan-scheduler'
import { buildStepPrompt } from './step-prompt'
import type { StepOutcome, StepRunHandle } from './step-runner'
import {
  clockNow,
  errorText,
  eventForOutcome,
  nextRunId,
  reportSummary,
  requireState as requirePlanState
} from './plan-executor-helpers'

import type { Awaitable, PlanExecutor, PlanExecutorDependencies } from './plan-executor-contract'

export type {
  PlanExecutor,
  PlanExecutorClock,
  PlanExecutorDependencies,
  PlanExecutorEvent,
  PlanExecutorEvents,
  PlanExecutorIds,
  PlanExecutorStore
} from './plan-executor-contract'

interface ActiveStep {
  agentRunId: string
  controller?: AbortController
  handle: StepRunHandle
}

interface ReplacementAdmission {
  state: PlanRunState
  waiting?: PromiseWithResolvers<PlanRunState>
  targets: { stepId: string; agentRunId: string; active: ActiveStep | undefined }[]
}

interface Runtime {
  states: Map<string, PlanRunState>
  queues: Map<string, Promise<void>>
  active: Map<string, Map<string, ActiveStep>>
}

function requireState(runtime: Runtime, runId: string): PlanRunState {
  return requirePlanState(runtime.states, runId)
}

class PlanExecutorImplementation implements PlanExecutor {
  private readonly runtime: Runtime = { states: new Map(), queues: new Map(), active: new Map() }
  private readonly suspendedSessions = new Set<string>()
  private readonly interruptingSessions = new Map<string, number>()
  private readonly sessionInterruptCauses = new Map<string, AgentRunCancelCause>()
  private readonly persistedTerminalRuns = new Set<string>()
  private readonly stopRequests = new Map<string, Promise<PlanRunState>>()
  private readonly stopCauses = new Map<string, AgentRunCancelCause>()
  private readonly replacements = new Map<string, PromiseWithResolvers<PlanRunState>>()
  private readonly replacementAdmissions = new Set<string>()

  constructor(private readonly deps: PlanExecutorDependencies) {}

  private enqueue<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.runtime.queues.get(runId) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(operation)
    const tail = current.then(
      () => undefined,
      () => undefined
    )
    this.runtime.queues.set(runId, tail)
    void tail.then(() => {
      if (this.runtime.queues.get(runId) !== tail) return
      this.runtime.queues.delete(runId)
      const state = this.runtime.states.get(runId)
      if (
        (state?.status === 'completed' || state?.status === 'stopped') &&
        !this.runtime.active.get(runId)?.size
      ) {
        this.runtime.active.delete(runId)
        this.stopCauses.delete(runId)
        if (this.persistedTerminalRuns.delete(runId)) this.runtime.states.delete(runId)
      }
    })
    return current
  }

  private async publish(
    previous: PlanRunState | undefined,
    state: PlanRunState,
    persisted = false
  ): Promise<void> {
    if (!persisted) await this.deps.store.write(state)
    if (this.deps.store.read && (state.status === 'completed' || state.status === 'stopped')) {
      this.persistedTerminalRuns.add(state.id)
    }
    await this.deps.events.emit({ type: 'state_changed', state })
    if (state.status === 'completed' && previous?.status !== 'completed') {
      await this.deps.events.emit({ type: 'run_finished', state })
    }
  }

  private async emitExecutorError(runId: string, error: unknown): Promise<void> {
    try {
      await this.deps.events.emit({ type: 'executor_error', runId, error: errorText(error) })
    } catch {
      // Error reporting is best-effort and must never create another unhandled rejection.
    }
  }

  private async apply(runId: string, event: PlanRunEvent, schedule = true): Promise<PlanRunState> {
    const previous = requireState(this.runtime, runId)
    const state = reducePlanRun(previous, event)
    // An approved replacement must be durable before it becomes runnable in memory.
    // Other transitions retain their existing memory-authoritative recovery behavior.
    const writeBeforeMemory =
      event.type === 'replace_remaining_steps' ||
      event.type === 'replacement_requested' ||
      event.type === 'replacement_child_confirmed' ||
      event.type === 'step_launch_requested' ||
      event.type === 'stop_requested' ||
      event.type === 'step_stop_confirmed'
    if (writeBeforeMemory) await this.deps.store.write(state)
    // For other transitions memory stays authoritative if persistence fails.
    this.runtime.states.set(runId, state)
    await this.publish(previous, state, writeBeforeMemory)
    if (schedule) await this.scheduleRun(runId)
    return requireState(this.runtime, runId)
  }

  private async verifySucceededStep(
    runId: string,
    state: PlanRunState,
    stepId: string,
    report: PlanStepReportSummary,
    at: string
  ): Promise<PlanRunEvent> {
    const step = state.spec.steps.find((candidate) => candidate.id === stepId)
    if (!step) return { type: 'step_succeeded', stepId, report, at }
    const failures: string[] = []

    // P3/P4: Method constraint verification runs even when step.checks is empty (§3.4).
    const stepIntents: PlanMethodIntent[] = [
      ...(state.spec.methodIntents ?? []).filter(
        (intent) =>
          intent.mode === 'forbidden' ||
          !intent.scope?.stepIds?.length ||
          intent.scope.stepIds.includes(stepId)
      ),
      ...(step.route?.selection === 'required'
        ? [
            {
              id: `step-route:${step.id}`,
              mode: 'required' as const,
              target: step.route.capability,
              scope: { stepIds: [step.id] },
              source: 'approved_plan' as const,
              sourceRef: `step:${step.id}`
            }
          ]
        : [])
    ]

    if (stepIntents.length > 0 && this.deps.readStepExecutionEvidence) {
      try {
        const executions = await this.deps.readStepExecutionEvidence({
          sessionId: state.sessionId,
          runId,
          stepId
        })
        const authorizedChanges = this.deps.readAuthorizedConstraintChanges
          ? await this.deps.readAuthorizedConstraintChanges({
              sessionId: state.sessionId,
              runId
            })
          : []
        const constraintVerdict = verifyMethodConstraintsForCompletion({
          intents: stepIntents,
          executions,
          authorizedChanges
        })
        if (!constraintVerdict.canComplete) {
          failures.push(...constraintVerdict.violations)
        }
      } catch (error) {
        failures.push(`Method constraint verification error: ${errorText(error)}`)
      }
    }

    if (this.deps.verifyStep) {
      try {
        const verdict = await this.deps.verifyStep({
          sessionId: state.sessionId,
          runId,
          step,
          report
        })
        if (!verdict.ok) failures.push(...verdict.failures)
      } catch (error) {
        return {
          type: 'step_failed',
          stepId,
          report,
          error: `Post-step verification error: ${errorText(error)}`,
          at
        }
      }
    }

    if (failures.length === 0) return { type: 'step_succeeded', stepId, report, at }
    return {
      type: 'step_failed',
      stepId,
      report,
      error: `Post-step verification failed: ${failures.join('; ')}`,
      at
    }
  }

  private canSettleStepStatus(state: PlanRunState, stepId: string, outcome: StepOutcome): boolean {
    const stepStatus = state.steps[stepId]?.status
    if (state.status === 'stopped' || !stepStatus) return false
    return (
      stepStatus === 'running' ||
      (stepStatus === 'launching' && !outcome.ok && Boolean(outcome.cancelled))
    )
  }

  private async confirmStoppedStep(
    runId: string,
    stepId: string,
    agentRunId: string
  ): Promise<PlanRunState> {
    const next = await this.apply(
      runId,
      { type: 'step_stop_confirmed', stepId, agentRunId, at: clockNow(this.deps.clock) },
      false
    )
    this.runtime.active.get(runId)?.delete(stepId)
    return next
  }

  private async settleUnconfirmedChild(
    state: PlanRunState,
    stepId: string,
    active: ActiveStep,
    outcome: StepOutcome,
    rejected: boolean
  ): Promise<PlanRunState> {
    const step = state.steps[stepId]
    const at = clockNow(this.deps.clock)
    if (!outcome.ok && outcome.unconfirmed) {
      const observed = active.handle.observe?.()
      if (observed) this.watch(state.id, stepId, observed)
      return !state.stopRequested &&
        !state.approvedReplacement &&
        step.status === 'running' &&
        step.requestId
        ? this.apply(
            state.id,
            { type: 'step_launch_unknown', stepId, requestId: step.requestId, at },
            false
          )
        : state
    }
    if (rejected) return state
    if (state.stopRequested) return this.confirmStoppedStep(state.id, stepId, active.agentRunId)
    if (!step.requestId) return state
    const next = await this.apply(
      state.id,
      { type: 'step_launch_quiescent', stepId, requestId: step.requestId, at },
      false
    )
    this.runtime.active.get(state.id)?.delete(stepId)
    return next
  }

  private needsChildConfirmation(
    state: PlanRunState,
    stepId: string,
    outcome: StepOutcome
  ): boolean {
    const step = state.steps[stepId]
    return (
      state.stopRequested === true ||
      step?.status === 'unknown' ||
      (!outcome.ok && outcome.unconfirmed === true && Boolean(step?.requestId))
    )
  }

  private async settleReplacementChild(
    state: PlanRunState,
    stepId: string,
    active: ActiveStep,
    outcome: StepOutcome,
    rejected: boolean
  ): Promise<PlanRunState> {
    if (rejected || (!outcome.ok && outcome.unconfirmed)) {
      return this.settleUnconfirmedChild(state, stepId, active, outcome, rejected)
    }
    const at = clockNow(this.deps.clock)
    const event = state.approvedReplacement?.affectedStepIds.includes(stepId)
      ? { type: 'replacement_child_confirmed' as const, stepId, agentRunId: active.agentRunId, at }
      : await this.outcomeEvent(state, stepId, outcome, at)
    await this.apply(state.id, event, false)
    this.runtime.active.get(state.id)?.delete(stepId)
    return this.finishApprovedReplacement(state.id)
  }

  private outcomeEvent(
    state: PlanRunState,
    stepId: string,
    outcome: StepOutcome,
    at: string
  ): Awaitable<PlanRunEvent> {
    const candidate = eventForOutcome(stepId, outcome, at)
    return candidate.type === 'step_succeeded' &&
      (this.deps.verifyStep || this.deps.readStepExecutionEvidence)
      ? this.verifySucceededStep(state.id, state, stepId, candidate.report, at)
      : candidate
  }

  private awaitingCancellation(state: PlanRunState, stepId: string): boolean {
    return (
      this.stopRequests.has(state.id) ||
      (this.interruptingSessions.has(state.sessionId) && Boolean(state.steps[stepId]?.requestId))
    )
  }

  private settle(
    runId: string,
    stepId: string,
    agentRunId: string,
    outcome: StepOutcome,
    rejected = false
  ): void {
    try {
      void this.enqueue(runId, async () => {
        const active = this.runtime.active.get(runId)?.get(stepId)
        const state = this.runtime.states.get(runId)
        if (!active || active.agentRunId !== agentRunId || !state) return state
        if (rejected && this.awaitingCancellation(state, stepId)) return state
        if (state.approvedReplacement)
          return this.settleReplacementChild(state, stepId, active, outcome, rejected)
        if (this.needsChildConfirmation(state, stepId, outcome))
          return this.settleUnconfirmedChild(state, stepId, active, outcome, rejected)
        this.runtime.active.get(runId)?.delete(stepId)
        if (!this.canSettleStepStatus(state, stepId, outcome)) return state
        const at = clockNow(this.deps.clock)
        if (
          this.interruptingSessions.has(state.sessionId) ||
          this.suspendedSessions.has(state.sessionId)
        ) {
          return this.apply(runId, { type: 'step_interrupted', stepId, at }, false)
        }
        return this.apply(runId, await this.outcomeEvent(state, stepId, outcome, at))
      }).catch((error: unknown) => this.emitExecutorError(runId, error))
    } catch (error) {
      void this.emitExecutorError(runId, error)
    }
  }

  private watch(runId: string, stepId: string, handle: StepRunHandle): void {
    try {
      void handle.done
        .then(
          (outcome) => this.settle(runId, stepId, handle.runId, outcome),
          (error: unknown) =>
            this.settle(
              runId,
              stepId,
              handle.runId,
              error instanceof PlanHostBlockedError
                ? {
                    ok: true,
                    report: hostBlockedReport(
                      this.runtime.states.get(runId)?.spec.researchQuestion,
                      error.message
                    )
                  }
                : { ok: false, error: errorText(error) },
              true
            )
        )
        .catch((error: unknown) => this.emitExecutorError(runId, error))
    } catch (error) {
      void this.emitExecutorError(runId, error)
    }
  }

  private async recordLaunchFailure(runId: string, stepId: string, error: unknown): Promise<void> {
    const state = requireState(this.runtime, runId)
    const attempt = (state.steps[stepId]?.attempts ?? 0) + 1
    const agentRunId = `${runId}:${stepId}:launch-${attempt}`
    await this.apply(
      runId,
      { type: 'step_launched', stepId, agentRunId, at: clockNow(this.deps.clock) },
      false
    )
    await this.apply(
      runId,
      {
        type: 'step_failed',
        stepId,
        ...(error instanceof PlanHostBlockedError
          ? { report: reportSummary(hostBlockedReport(state.spec.researchQuestion, error.message)) }
          : { error: errorText(error) }),
        at: clockNow(this.deps.clock)
      },
      false
    )
  }

  private async runPreflight(
    runId: string,
    stepId: string,
    step: PlanStep,
    state: PlanRunState
  ): Promise<boolean> {
    if (!this.deps.preflightStep) return true
    const at = clockNow(this.deps.clock)
    let verdict: PlanStepPreflightResult
    let verifiedPreflight = true
    try {
      verdict = await this.deps.preflightStep({ sessionId: state.sessionId, runId, step, state })
    } catch (error) {
      verifiedPreflight = false
      verdict = { status: 'incompatible', reasons: [`Preflight check error: ${errorText(error)}`] }
    }
    if (verdict.status === 'needs_input') {
      await this.apply(
        runId,
        {
          type: 'step_preflight_blocked',
          stepId,
          reason: 'needs_input',
          report: {
            status: 'blocked',
            text: verdict.summary,
            missingInputs: verdict.missingInputs
          },
          at
        },
        false
      )
      return false
    }
    if (verdict.status === 'incompatible') {
      await this.apply(
        runId,
        {
          type: 'step_preflight_blocked',
          stepId,
          reason: 'step_failed',
          error: `Cross-step scientific incompatibility: ${verdict.reasons.join('; ')}`,
          ...(verifiedPreflight
            ? {
                report: reportSummary(
                  hostBlockedReport(
                    state.spec.researchQuestion,
                    'The step failed its host pre-execution compatibility checks.'
                  )
                )
              }
            : {}),
          at
        },
        false
      )
      return false
    }
    return true
  }

  private async launch(runId: string, stepId: string): Promise<void> {
    const state = requireState(this.runtime, runId)
    const step = state.spec.steps.find((candidate) => candidate.id === stepId)!
    if (!(await this.runPreflight(runId, stepId, step, state))) return
    if (this.stopRequests.has(runId)) return
    const controller = new AbortController()
    const requestId = this.deps.requiresDurableLaunch?.(state.sessionId) ? randomUUID() : undefined
    if (requestId) {
      // The request identity must reach stable storage before any remote dispatch.
      await this.apply(
        runId,
        {
          type: 'step_launch_requested',
          stepId,
          requestId,
          at: clockNow(this.deps.clock)
        },
        false
      )
    }
    const learnedLessons =
      planStepAgent(step) === 'PlanStep' && this.deps.readStepLessons
        ? await Promise.resolve(this.deps.readStepLessons(state.sessionId)).catch(() => [])
        : undefined
    let handle: StepRunHandle
    try {
      handle = await this.deps.runner.start({
        sessionId: state.sessionId,
        agent: planStepAgent(step),
        ...(requestId ? { requestId } : {}),
        task: buildStepPrompt(
          state,
          stepId,
          learnedLessons && learnedLessons.length > 0 ? { learnedLessons } : undefined
        ),
        ...(state.spec.researchQuestion ? { researchQuestion: state.spec.researchQuestion } : {}),
        signal: controller.signal
      })
    } catch (error) {
      const current = this.runtime.states.get(runId)
      const stepStatus = current?.steps[stepId]?.status
      if (
        !current ||
        current.status !== 'running' ||
        (stepStatus !== 'launching' && stepStatus !== 'pending')
      ) {
        // Interrupted while starting: this failure is not an attempt.
        return
      }
      if (requestId) {
        await this.apply(
          runId,
          {
            type: 'step_launch_unknown',
            stepId,
            requestId,
            at: clockNow(this.deps.clock)
          },
          false
        )
      } else {
        await this.recordLaunchFailure(runId, stepId, error)
      }
      return
    }
    const current = this.runtime.states.get(runId)
    if (
      !current ||
      current.status !== 'running' ||
      (current.steps[stepId]?.status !== 'pending' && current.steps[stepId]?.status !== 'launching')
    ) {
      // The session was interrupted while the launch was in flight; do not leave an orphan.
      const orphanCause =
        current?.stopRequested || current?.status === 'stopped'
          ? this.stopCauses.get(runId)
          : this.sessionInterruptCauses.get(state.sessionId)
      await Promise.resolve(
        this.deps.runner.stop(state.sessionId, handle.runId, orphanCause)
      ).catch(() => undefined)
      return
    }
    this.runtime.active.get(runId)?.set(stepId, { agentRunId: handle.runId, controller, handle })
    this.watch(runId, stepId, handle)
    await this.apply(
      runId,
      { type: 'step_launched', stepId, agentRunId: handle.runId, at: clockNow(this.deps.clock) },
      false
    )
  }

  private async scheduleRun(runId: string): Promise<void> {
    try {
      const state = requireState(this.runtime, runId)
      if (
        this.stopRequests.has(runId) ||
        this.suspendedSessions.has(state.sessionId) ||
        this.interruptingSessions.has(state.sessionId)
      )
        return
      const selected = selectLaunchableSteps(state, { maxConcurrent: this.deps.maxConcurrent })
      for (const stepId of selected) {
        const current = requireState(this.runtime, runId)
        if (
          current.status !== 'running' ||
          this.stopRequests.has(runId) ||
          this.interruptingSessions.has(current.sessionId)
        )
          break
        if (current.steps[stepId]?.status === 'pending') await this.launch(runId, stepId)
      }
      if (selected.length && requireState(this.runtime, runId).status === 'running') {
        await this.scheduleRun(runId)
      }
    } catch (error) {
      await this.emitExecutorError(runId, error)
    }
  }

  private async transition(runId: string, event: PlanRunEvent): Promise<PlanRunState> {
    return this.enqueue(runId, () => {
      if (
        requireState(this.runtime, runId).approvedReplacement &&
        event.type !== 'step_launch_quiescent'
      )
        throw new Error('Wait for the original plan children to finish before replacing the plan.')
      return this.apply(runId, event)
    })
  }

  private assertNoUnconfirmedStop(sessionId: string): void {
    if (this.interruptingSessions.has(sessionId))
      throw new Error('Wait for the previous plan interruption before starting a new plan.')
    for (const state of this.runtime.states.values()) {
      if (state.sessionId !== sessionId || !['running', 'paused'].includes(state.status)) continue
      if (state.stopRequested || this.stopRequests.has(state.id)) {
        throw new Error('Wait for the previous plan to stop before starting a new plan.')
      }
      if (state.approvedReplacement || this.replacementAdmissions.has(state.id)) {
        throw new Error('Wait for the previous plan children to finish before starting a new plan.')
      }
      if (
        state.spec.version === PLAN_SPEC_VERSION &&
        Object.values(state.steps).some((step) => step.status === 'unknown')
      ) {
        throw new Error('Reconcile the previous plan’s unknown child before starting a new plan.')
      }
    }
  }

  async start(
    spec: PlanSpec,
    sessionId: string,
    assertCurrent?: () => void
  ): Promise<PlanRunState> {
    this.assertNoUnconfirmedStop(sessionId)
    // An unfinished legacy plan still owns its execution barrier. It cannot
    // be implicitly replaced with a broader V2 tool contract.
    for (const state of this.runtime.states.values()) {
      if (
        state.sessionId === sessionId &&
        state.spec.version !== PLAN_SPEC_VERSION &&
        (state.status === 'running' || state.status === 'paused')
      ) {
        throw new Error(
          'Stop the legacy plan after reconciling active launches before starting a new plan.'
        )
      }
    }
    const validated = validatePlanSpec(spec)
    if (!validated.ok) throw new Error(`Invalid plan: ${validated.errors.join('; ')}`)
    // Reject an unreadable session identity before recording a runnable plan.
    this.deps.requiresDurableLaunch?.(sessionId)
    const id = nextRunId(this.deps.ids)
    if (this.runtime.states.has(id) || this.deps.store.read?.(sessionId, id)) {
      throw new Error(`Plan run already exists: ${id}`)
    }
    const state = createPlanRunState({
      id,
      sessionId,
      spec: validated.spec,
      now: clockNow(this.deps.clock)
    })
    this.sessionInterruptCauses.delete(sessionId)
    this.runtime.states.set(id, state)
    this.runtime.active.set(id, new Map())
    try {
      return await this.enqueue(id, async () => {
        // The first durable write commits approval. In production this write is
        // synchronous; a later prompt cancellation cannot revoke the committed run.
        assertCurrent?.()
        this.assertNoUnconfirmedStop(sessionId)
        await this.deps.store.write(state)
        try {
          await this.deps.events.emit({ type: 'state_changed', state })
        } catch (error) {
          await this.emitExecutorError(id, error)
        }
        await this.scheduleRun(id)
        return requireState(this.runtime, id)
      })
    } catch (error) {
      this.runtime.states.delete(id)
      this.runtime.active.delete(id)
      this.runtime.queues.delete(id)
      throw error
    }
  }

  stop(runId: string, cause?: AgentRunCancelCause): Promise<PlanRunState> {
    const pending = this.stopRequests.get(runId)
    if (pending) return pending
    const request = this.requestStop(runId, cause).finally(() => this.stopRequests.delete(runId))
    this.stopRequests.set(runId, request)
    this.cancelReplacementWaiter(runId)
    return request
  }

  private async requestStop(runId: string, cause?: AgentRunCancelCause): Promise<PlanRunState> {
    const { state, children, resolvedCause } = await this.enqueue(runId, async () => {
      const state = requireState(this.runtime, runId)
      this.cancelReplacementWaiter(runId)
      if (
        Object.values(state.steps).some(
          (step) =>
            (step.status === 'unknown' &&
              (state.spec.version !== PLAN_SPEC_VERSION || !step.agentRunId)) ||
            step.status === 'launching' ||
            (step.status === 'running' &&
              (state.spec.version !== PLAN_SPEC_VERSION || !step.agentRunId))
        )
      ) {
        throw new Error('An unresolved launch cannot be stopped safely.')
      }
      if (state.status === 'completed' || state.status === 'stopped') {
        return { state, children: [], resolvedCause: cause }
      }
      if (cause && !this.stopCauses.has(runId)) this.stopCauses.set(runId, cause)
      const resolvedCause = this.stopCauses.get(runId) ?? cause
      const next = state.stopRequested
        ? state
        : await this.apply(
            runId,
            {
              type: state.spec.version === PLAN_SPEC_VERSION ? 'stop_requested' : 'stop',
              at: clockNow(this.deps.clock)
            },
            false
          )
      const children = Object.entries(next.steps).flatMap(([stepId, step]) => {
        const agentRunId = step.agentRunId
        return (step.status === 'running' || step.status === 'unknown') && agentRunId
          ? [{ agentRunId, active: this.observeStoppingChild(next, stepId, agentRunId) }]
          : []
      })
      return { state: next, children, resolvedCause }
    })
    // Hold no executor lock while the worker processes cancellation. A child can
    // confirm its exit even when the stop RPC fails or its response is delayed.
    await Promise.all(
      children.map(({ agentRunId, active }) =>
        this.requestChildStop(state, agentRunId, active, resolvedCause)
      )
    )
    return this.runtime.states.get(runId) ?? this.deps.store.read?.(state.sessionId, runId) ?? state
  }

  private cancelReplacementWaiter(runId: string): void {
    this.replacements.get(runId)?.reject(new Error('Plan stop superseded its pending replacement.'))
    this.replacements.delete(runId)
  }

  private async requestChildStop(
    state: PlanRunState,
    agentRunId: string,
    active?: ActiveStep,
    cause?: AgentRunCancelCause
  ): Promise<void> {
    try {
      if (active?.handle.requestStop) await active.handle.requestStop(cause)
      else {
        active?.controller?.abort()
        await this.deps.runner.stop(state.sessionId, agentRunId, cause)
      }
    } catch (error) {
      await this.emitExecutorError(state.id, error)
    }
  }

  private observeStoppingChild(
    state: PlanRunState,
    stepId: string,
    agentRunId: string
  ): ActiveStep | undefined {
    const active = this.runtime.active.get(state.id)
    const existing = active?.get(stepId)
    if (existing) return existing
    try {
      const handle = this.deps.runner.observe?.(state.sessionId, agentRunId)
      if (!handle) return undefined
      const child = { agentRunId, handle }
      active?.set(stepId, child)
      this.watch(state.id, stepId, handle)
      return child
    } catch {
      // The persisted identity remains available for the next reconnect.
      return undefined
    }
  }

  async recover(state: PlanRunState): Promise<PlanRunState> {
    if (this.runtime.states.has(state.id)) throw new Error(`Plan run already exists: ${state.id}`)
    this.suspendedSessions.delete(state.sessionId)
    this.sessionInterruptCauses.delete(state.sessionId)
    this.runtime.states.set(state.id, state)
    this.runtime.active.set(state.id, new Map())
    return this.enqueue(state.id, () =>
      this.apply(state.id, { type: 'recover_after_restart', at: clockNow(this.deps.clock) })
    )
  }

  async suspendSession(sessionId: string): Promise<void> {
    this.suspendedSessions.add(sessionId)
  }

  async interruptRunningSteps(sessionId: string, cause?: AgentRunCancelCause): Promise<void> {
    // Block scheduling immediately, including a schedule pass already in progress.
    this.interruptingSessions.set(sessionId, (this.interruptingSessions.get(sessionId) ?? 0) + 1)
    if (cause) this.sessionInterruptCauses.set(sessionId, cause)
    else this.sessionInterruptCauses.delete(sessionId)
    try {
      const runIds = [...this.runtime.states.values()]
        .filter((state) => state.sessionId === sessionId)
        .map((state) => state.id)
      await Promise.all(
        runIds.map((runId) =>
          this.enqueue(runId, async () => {
            const state = this.runtime.states.get(runId)
            if (
              !state ||
              state.stopRequested ||
              state.approvedReplacement ||
              state.status === 'stopped' ||
              state.status === 'completed'
            )
              return
            for (const stepId of Object.keys(state.steps)) {
              const step = this.runtime.states.get(runId)?.steps[stepId]
              if (!step || (step.status !== 'running' && step.status !== 'launching')) continue
              const at = clockNow(this.deps.clock)
              if (step.requestId) {
                // Aborting the conversation requests child cancellation. Only the
                // original child's terminal event or receipt can release its ownership.
                await this.apply(
                  runId,
                  {
                    type: 'step_launch_unknown',
                    stepId,
                    requestId: step.requestId,
                    at
                  },
                  false
                )
                continue
              }
              await this.apply(runId, { type: 'step_interrupted', stepId, at }, false)
              // The cancelled child completion must not settle an interrupted step.
              this.runtime.active.get(runId)?.delete(stepId)
            }
          })
        )
      )
    } finally {
      const remaining = (this.interruptingSessions.get(sessionId) ?? 1) - 1
      if (remaining) this.interruptingSessions.set(sessionId, remaining)
      else this.interruptingSessions.delete(sessionId)
    }
  }

  confirmLaunchQuiescent(runId: string, stepId: string, requestId: string): Promise<PlanRunState> {
    return this.transition(runId, {
      type: 'step_launch_quiescent',
      stepId,
      requestId,
      at: clockNow(this.deps.clock)
    })
  }

  async reconcileRequestedStop(
    runId: string,
    settled: (requestId: string, agentRunId: string) => boolean
  ): Promise<void> {
    await this.enqueue(runId, async () => {
      const state = this.runtime.states.get(runId)
      if (!state?.stopRequested) return
      for (const [stepId, step] of Object.entries(state.steps)) {
        if ((step.status !== 'running' && step.status !== 'unknown') || !step.agentRunId) continue
        if (step.requestId && settled(step.requestId, step.agentRunId)) {
          await this.confirmStoppedStep(runId, stepId, step.agentRunId)
        } else {
          this.observeStoppingChild(state, stepId, step.agentRunId)
        }
      }
    })
  }

  async reconcileApprovedReplacement(
    runId: string,
    lookup: (requestId: string, agentRunId: string) => StepOutcome | undefined
  ): Promise<void> {
    await this.enqueue(runId, async () => {
      const state = this.runtime.states.get(runId)
      if (!state?.approvedReplacement) return
      for (const [stepId, step] of Object.entries(state.steps)) {
        if (step.status !== 'running' || !step.agentRunId) continue
        const active = this.observeStoppingChild(state, stepId, step.agentRunId)
        const outcome = step.requestId ? lookup(step.requestId, step.agentRunId) : undefined
        if (active && outcome)
          await this.settleReplacementChild(state, stepId, active, outcome, false)
      }
      await this.finishApprovedReplacement(runId)
    })
  }

  pause(runId: string): Promise<PlanRunState> {
    return this.transition(runId, { type: 'pause', at: clockNow(this.deps.clock) })
  }

  resume(runId: string): Promise<PlanRunState> {
    const state = this.runtime.states.get(runId)
    if (state) this.sessionInterruptCauses.delete(state.sessionId)
    return this.transition(runId, { type: 'resume', at: clockNow(this.deps.clock) })
  }

  retryStep(
    runId: string,
    stepId: string,
    guidance?: string,
    source?: 'user' | 'agent'
  ): Promise<PlanRunState> {
    const state = this.runtime.states.get(runId)
    if (state) this.sessionInterruptCauses.delete(state.sessionId)
    return this.transition(runId, {
      type: 'retry_step',
      stepId,
      ...(guidance ? { guidance } : {}),
      ...(source ? { source } : {}),
      at: clockNow(this.deps.clock)
    })
  }

  skipStep(runId: string, stepId: string): Promise<PlanRunState> {
    const state = this.runtime.states.get(runId)
    if (state) this.sessionInterruptCauses.delete(state.sessionId)
    return this.transition(runId, { type: 'skip_step', stepId, at: clockNow(this.deps.clock) })
  }

  private async finishApprovedReplacement(runId: string): Promise<PlanRunState> {
    const state = requireState(this.runtime, runId)
    const replacement = state.approvedReplacement
    if (!replacement || !replacementReady(state) || this.stopRequests.has(runId)) return state
    const waiting = this.replacements.get(runId)
    try {
      const next = await this.apply(runId, {
        type: 'replace_remaining_steps',
        spec: replacement.spec,
        at: clockNow(this.deps.clock)
      })
      waiting?.resolve(next)
      return next
    } catch (error) {
      waiting?.reject(error)
      throw error
    } finally {
      this.replacements.delete(runId)
    }
  }

  async replaceRemainingSteps(runId: string, spec: PlanSpec): Promise<PlanRunState> {
    if (this.replacementAdmissions.has(runId) || this.stopRequests.has(runId))
      throw new Error('This plan has a stop or replacement already in progress.')
    this.replacementAdmissions.add(runId)
    const admitted = this.admitReplacement(runId, spec).finally(() =>
      this.replacementAdmissions.delete(runId)
    )
    const { state, waiting, targets } = await admitted
    if (!waiting) return state
    for (const { stepId, agentRunId, active } of targets) {
      const current = this.runtime.states.get(runId)
      if (this.stopRequests.has(runId) || !current?.approvedReplacement) break
      if (
        current.steps[stepId]?.status !== 'running' ||
        current.steps[stepId]?.agentRunId !== agentRunId
      )
        continue
      void this.requestChildStop(state, agentRunId, active)
    }
    return waiting.promise
  }

  private admitReplacement(runId: string, spec: PlanSpec): Promise<ReplacementAdmission> {
    return this.enqueue(runId, async () => {
      const current = requireState(this.runtime, runId)
      if (this.stopRequests.has(runId) || current.approvedReplacement)
        throw new Error('This plan has a stop or replacement already in progress.')
      this.sessionInterruptCauses.delete(current.sessionId)
      const at = clockNow(this.deps.clock)
      const preview = reducePlanRun(current, { type: 'replace_remaining_steps', spec, at })
      const impact = analyzeReplanParallelImpact(current, preview.spec)
      if (!impact.affectedRunningSteps.length && !impact.preservedRunningSteps.length)
        return {
          state: await this.apply(runId, { type: 'replace_remaining_steps', spec, at }),
          targets: []
        }
      const state = await this.apply(
        runId,
        {
          type: 'replacement_requested',
          spec: preview.spec,
          affectedStepIds: impact.affectedRunningSteps.map(({ id }) => id),
          at
        },
        false
      )
      if (this.stopRequests.has(runId))
        throw new Error('Plan stop superseded its pending replacement.')
      const waiting = Promise.withResolvers<PlanRunState>()
      void waiting.promise.catch(() => undefined)
      this.replacements.set(runId, waiting)
      const targets = impact.affectedRunningSteps.flatMap(({ id: stepId }) => {
        const agentRunId = state.steps[stepId]?.agentRunId
        return agentRunId
          ? [{ stepId, agentRunId, active: this.observeStoppingChild(state, stepId, agentRunId) }]
          : []
      })
      return { state, waiting, targets }
    })
  }

  get(runId: string): PlanRunState | undefined {
    return this.runtime.states.get(runId)
  }
}

export function createPlanExecutor(deps: PlanExecutorDependencies): PlanExecutor {
  return new PlanExecutorImplementation(deps)
}
