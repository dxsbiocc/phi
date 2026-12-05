import { randomUUID } from 'node:crypto'
import type { AgentReport } from '../../agents/report'
import { hostBlockedReport, PlanHostBlockedError } from '../../agents/plan-host-block'
import {
  PLAN_MAX_REPORT_SUMMARY_BYTES,
  PLAN_SPEC_VERSION,
  type PlanReplanParallelStepRef,
  type PlanRunState,
  type PlanSpec,
  type PlanStep,
  type PlanStepPreflightResult,
  type PlanStepReportSummary,
  type PlanStepVerificationResult
} from '../../../../shared/planRunTypes'
import {
  analyzeReplanParallelImpact,
  createPlanRunState,
  reducePlanRun,
  type PlanRunEvent
} from '../model/plan-run-state'
import { validatePlanSpec } from '../model/plan-spec'
import { planStepAgent } from '../model/plan-step-agent'
import { selectLaunchableSteps } from '../model/plan-scheduler'
import { truncateUtf8 } from '../model/utf8-truncate'
import { buildStepPrompt } from './step-prompt'
import type { StepOutcome, StepRunHandle, StepRunner } from './step-runner'

type Awaitable<T> = T | Promise<T>

export type PlanExecutorEvent =
  | { type: 'state_changed'; state: PlanRunState }
  | { type: 'run_finished'; state: PlanRunState }
  | { type: 'executor_error'; runId: string; error: string }

export interface PlanExecutorStore {
  write(state: PlanRunState): Awaitable<void>
  /** When durable reads are available, terminal states need not remain in memory. */
  read?(sessionId: string, runId: string): PlanRunState | null
}

export interface PlanExecutorEvents {
  emit(event: PlanExecutorEvent): Awaitable<void>
}

export interface PlanExecutorClock {
  now(): string
}

export interface PlanExecutorIds {
  runId(): string
}

export interface PlanExecutorDependencies {
  runner: StepRunner
  store: PlanExecutorStore
  events: PlanExecutorEvents
  clock: PlanExecutorClock | (() => string)
  ids: PlanExecutorIds | (() => string)
  maxConcurrent?: number
  /** Remote sessions require a durable request identity before dispatch. */
  requiresDurableLaunch?(phiSessionId: string): boolean
  /** Optional read-only objective post-step verifier run before accepting `step_succeeded` (R12). */
  verifyStep?(input: {
    sessionId: string
    runId: string
    step: PlanStep
    report: PlanStepReportSummary
  }): Awaitable<PlanStepVerificationResult>
  /** Optional cross-step scientific compatibility check run before `runner.start()` (R14). */
  preflightStep?(input: {
    sessionId: string
    runId: string
    step: PlanStep
    state: PlanRunState
  }): Awaitable<PlanStepPreflightResult>
  /** Optional bounded procedural lessons from project memory `learned.md` injected into PlanStep prompts. */
  readStepLessons?(sessionId: string): Awaitable<readonly string[]>
}

export interface PlanExecutor {
  start(spec: PlanSpec, sessionId: string, assertCurrent?: () => void): Promise<PlanRunState>
  pause(runId: string): Promise<PlanRunState>
  resume(runId: string): Promise<PlanRunState>
  stop(runId: string): Promise<PlanRunState>
  retryStep(
    runId: string,
    stepId: string,
    guidance?: string,
    source?: 'user' | 'agent'
  ): Promise<PlanRunState>
  skipStep(runId: string, stepId: string): Promise<PlanRunState>
  replaceRemainingSteps(runId: string, spec: PlanSpec): Promise<PlanRunState>
  recover(state: PlanRunState): Promise<PlanRunState>
  /** Stops launches for a session whose runtime is shutting down. */
  suspendSession(sessionId: string): Promise<void>
  /**
   * Marks the session's running and launching steps interrupted without counting an attempt,
   * pauses their runs, and ignores the cancellation completions that follow.
   */
  interruptRunningSteps(sessionId: string): Promise<void>
  /** Records that an unknown launch provably has no live child, making it interrupted. */
  confirmLaunchQuiescent(runId: string, stepId: string, requestId: string): Promise<PlanRunState>
  reconcileRequestedStop(
    runId: string,
    settled: (requestId: string, agentRunId: string) => boolean
  ): Promise<void>
  get(runId: string): PlanRunState | undefined
}

interface ActiveStep {
  agentRunId: string
  controller?: AbortController
  handle: StepRunHandle
}

interface Runtime {
  states: Map<string, PlanRunState>
  queues: Map<string, Promise<void>>
  active: Map<string, Map<string, ActiveStep>>
}

function clockNow(clock: PlanExecutorDependencies['clock']): string {
  return typeof clock === 'function' ? clock() : clock.now()
}

function nextRunId(ids: PlanExecutorDependencies['ids']): string {
  return typeof ids === 'function' ? ids() : ids.runId()
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function reportSummary(report: AgentReport): PlanStepReportSummary {
  return {
    status: report.status,
    text: truncateUtf8(report.text, PLAN_MAX_REPORT_SUMMARY_BYTES),
    missingInputs: [...report.missingInputs]
  }
}

function eventForOutcome(stepId: string, outcome: StepOutcome, at: string): PlanRunEvent {
  // Cancellation is not a failed attempt: pause for the user instead of retrying it.
  if (!outcome.ok && outcome.cancelled) return { type: 'step_interrupted', stepId, at }
  if (!outcome.ok) return { type: 'step_failed', stepId, error: outcome.error, at }
  const report = reportSummary(outcome.report)
  if (report.missingInputs.length) return { type: 'step_needs_input', stepId, report, at }
  if (report.status === 'completed') return { type: 'step_succeeded', stepId, report, at }
  return { type: 'step_failed', stepId, report, at }
}

function requireState(runtime: Runtime, runId: string): PlanRunState {
  const state = runtime.states.get(runId)
  if (!state) throw new Error(`Plan run not found: ${runId}`)
  return state
}

class PlanExecutorImplementation implements PlanExecutor {
  private readonly runtime: Runtime = { states: new Map(), queues: new Map(), active: new Map() }
  private readonly suspendedSessions = new Set<string>()
  private readonly interruptingSessions = new Set<string>()
  private readonly persistedTerminalRuns = new Set<string>()
  private readonly stopRequests = new Map<string, Promise<PlanRunState>>()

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
    if (!step || !this.deps.verifyStep) return { type: 'step_succeeded', stepId, report, at }
    try {
      const verdict = await this.deps.verifyStep({
        sessionId: state.sessionId,
        runId,
        step,
        report
      })
      if (verdict.ok) return { type: 'step_succeeded', stepId, report, at }
      return {
        type: 'step_failed',
        stepId,
        report,
        error: `Post-step verification failed: ${verdict.failures.join('; ')}`,
        at
      }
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
      return !state.stopRequested && step.status === 'running' && step.requestId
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
        if (rejected && this.stopRequests.has(runId)) return state
        if (this.needsChildConfirmation(state, stepId, outcome))
          return this.settleUnconfirmedChild(state, stepId, active, outcome, rejected)
        this.runtime.active.get(runId)?.delete(stepId)
        if (!this.canSettleStepStatus(state, stepId, outcome)) return state
        const at = clockNow(this.deps.clock)
        if (this.suspendedSessions.has(state.sessionId)) {
          return this.apply(runId, { type: 'step_interrupted', stepId, at }, false)
        }
        const baseEvent = eventForOutcome(stepId, outcome, at)
        const event =
          baseEvent.type === 'step_succeeded' && this.deps.verifyStep
            ? await this.verifySucceededStep(runId, state, stepId, baseEvent.report, at)
            : baseEvent
        return this.apply(runId, event)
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
      await Promise.resolve(this.deps.runner.stop(state.sessionId, handle.runId)).catch(
        () => undefined
      )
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
    return this.enqueue(runId, () => this.apply(runId, event))
  }

  private assertNoUnconfirmedStop(sessionId: string): void {
    for (const state of this.runtime.states.values()) {
      if (state.sessionId !== sessionId || !['running', 'paused'].includes(state.status)) continue
      if (state.stopRequested || this.stopRequests.has(state.id)) {
        throw new Error('Wait for the previous plan to stop before starting a new plan.')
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

  stop(runId: string): Promise<PlanRunState> {
    const pending = this.stopRequests.get(runId)
    if (pending) return pending
    const request = this.requestStop(runId).finally(() => this.stopRequests.delete(runId))
    this.stopRequests.set(runId, request)
    return request
  }

  private async requestStop(runId: string): Promise<PlanRunState> {
    const { state, children } = await this.enqueue(runId, async () => {
      const state = requireState(this.runtime, runId)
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
      if (state.status === 'completed' || state.status === 'stopped') return { state, children: [] }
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
      return { state: next, children }
    })
    // Hold no executor lock while the worker processes cancellation. A child can
    // confirm its exit even when the stop RPC fails or its response is delayed.
    const requests = await Promise.allSettled(
      children.map(async ({ agentRunId, active }) => {
        if (active?.handle.requestStop) return active.handle.requestStop()
        active?.controller?.abort()
        await this.deps.runner.stop(state.sessionId, agentRunId)
      })
    )
    for (const result of requests) {
      if (result.status === 'rejected') await this.emitExecutorError(runId, result.reason)
    }
    return this.runtime.states.get(runId) ?? this.deps.store.read?.(state.sessionId, runId) ?? state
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
    this.runtime.states.set(state.id, state)
    this.runtime.active.set(state.id, new Map())
    return this.enqueue(state.id, () =>
      this.apply(state.id, { type: 'recover_after_restart', at: clockNow(this.deps.clock) })
    )
  }

  async suspendSession(sessionId: string): Promise<void> {
    this.suspendedSessions.add(sessionId)
  }

  async interruptRunningSteps(sessionId: string): Promise<void> {
    // Block scheduling immediately, including a schedule pass already in progress.
    this.interruptingSessions.add(sessionId)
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
              state.status === 'stopped' ||
              state.status === 'completed'
            )
              return
            for (const stepId of Object.keys(state.steps)) {
              const step = this.runtime.states.get(runId)?.steps[stepId]
              if (!step || (step.status !== 'running' && step.status !== 'launching')) continue
              await this.apply(
                runId,
                { type: 'step_interrupted', stepId, at: clockNow(this.deps.clock) },
                false
              )
              // The cancelled child completion must not settle an interrupted step.
              this.runtime.active.get(runId)?.delete(stepId)
            }
          })
        )
      )
    } finally {
      this.interruptingSessions.delete(sessionId)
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

  pause(runId: string): Promise<PlanRunState> {
    return this.transition(runId, { type: 'pause', at: clockNow(this.deps.clock) })
  }

  resume(runId: string): Promise<PlanRunState> {
    return this.transition(runId, { type: 'resume', at: clockNow(this.deps.clock) })
  }

  retryStep(
    runId: string,
    stepId: string,
    guidance?: string,
    source?: 'user' | 'agent'
  ): Promise<PlanRunState> {
    return this.transition(runId, {
      type: 'retry_step',
      stepId,
      ...(guidance ? { guidance } : {}),
      ...(source ? { source } : {}),
      at: clockNow(this.deps.clock)
    })
  }

  skipStep(runId: string, stepId: string): Promise<PlanRunState> {
    return this.transition(runId, { type: 'skip_step', stepId, at: clockNow(this.deps.clock) })
  }

  private async stopAffectedSteps(
    runId: string,
    sessionId: string,
    affected: PlanReplanParallelStepRef[]
  ): Promise<void> {
    const runActive = this.runtime.active.get(runId)
    for (const { id: stepId } of affected) {
      const active = runActive?.get(stepId)
      if (!active) continue
      active.controller?.abort()
      try {
        await Promise.resolve(this.deps.runner.stop(sessionId, active.agentRunId))
      } catch {
        // Best-effort stop before applying the approved replacement.
      }
      runActive?.delete(stepId)
    }
  }

  replaceRemainingSteps(runId: string, spec: PlanSpec): Promise<PlanRunState> {
    return this.enqueue(runId, async () => {
      const current = requireState(this.runtime, runId)
      const at = clockNow(this.deps.clock)
      const preview = reducePlanRun(current, { type: 'replace_remaining_steps', spec, at })
      const impact = analyzeReplanParallelImpact(current, preview.spec)
      await this.stopAffectedSteps(runId, current.sessionId, impact.affectedRunningSteps)
      return this.apply(runId, { type: 'replace_remaining_steps', spec, at })
    })
  }

  get(runId: string): PlanRunState | undefined {
    return this.runtime.states.get(runId)
  }
}

export function createPlanExecutor(deps: PlanExecutorDependencies): PlanExecutor {
  return new PlanExecutorImplementation(deps)
}
