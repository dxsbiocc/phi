import type {
  PlanRunState,
  PlanSpec,
  PlanStep,
  PlanStepPreflightResult,
  PlanStepReportSummary,
  PlanStepVerificationResult
} from '../../../../shared/planRunTypes'
import type { AgentRunCancelCause } from '../../agents/registry'
import type {
  AuthorizedConstraintChange,
  ExecutionEvidenceRecord
} from '../../engine/phi-extension'
import type { StepOutcome, StepRunner } from './step-runner'

export type Awaitable<T> = T | Promise<T>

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
  /** Optional execution evidence reader for P3/P4 method-constraint verification before `step_succeeded`. */
  readStepExecutionEvidence?(input: {
    sessionId: string
    runId: string
    stepId: string
  }): Awaitable<readonly ExecutionEvidenceRecord[]>
  /** Optional user-authorized constraint changes for this run. */
  readAuthorizedConstraintChanges?(input: {
    sessionId: string
    runId: string
  }): Awaitable<readonly AuthorizedConstraintChange[]>
  /** Optional cross-step scientific compatibility check run before `runner.start()` (R14). */
  preflightStep?(input: {
    sessionId: string
    runId: string
    step: PlanStep
    state: PlanRunState
  }): Awaitable<PlanStepPreflightResult>
  /** Optional bounded procedural lessons from project memory `learned.md` injected into PlanStep prompts. */
  readStepLessons?(sessionId: string): Awaitable<readonly string[]>
  /** Optional target Kernel capability set for §3.5 V2 method-constraint protocol negotiation. */
  readTargetKernelCapabilities?(sessionId: string): ReadonlySet<string> | undefined
}

export interface PlanExecutor {
  start(spec: PlanSpec, sessionId: string, assertCurrent?: () => void): Promise<PlanRunState>
  pause(runId: string): Promise<PlanRunState>
  resume(runId: string): Promise<PlanRunState>
  stop(runId: string, cause?: AgentRunCancelCause): Promise<PlanRunState>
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
  /** Pauses plans for cancellation and keeps durable child ownership until confirmed terminal. */
  interruptRunningSteps(sessionId: string, cause?: AgentRunCancelCause): Promise<void>
  /** Records that an unknown launch provably has no live child, making it interrupted. */
  confirmLaunchQuiescent(runId: string, stepId: string, requestId: string): Promise<PlanRunState>
  reconcileRequestedStop(
    runId: string,
    settled: (requestId: string, agentRunId: string) => boolean
  ): Promise<void>
  reconcileApprovedReplacement(
    runId: string,
    outcome: (requestId: string, agentRunId: string) => StepOutcome | undefined
  ): Promise<void>
  get(runId: string): PlanRunState | undefined
}
