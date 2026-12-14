import type { AgentRunCancelCause } from '../../agents/registry'
import type { AgentReport } from '../../agents/report'

export type StepOutcome =
  | { ok: true; report: AgentReport }
  | { ok: false; error: string; cancelled?: true; unconfirmed?: true }

export interface StepRunHandle {
  runId: string
  /** Settles with a report or error; adapters should not reject, but the executor is defensive. */
  done: Promise<StepOutcome>
  /** Uses the runtime that actually launched this child, even if the session rebinds. */
  requestStop?(cause?: AgentRunCancelCause): Promise<void>
  observe?(): StepRunHandle
}

export interface StepRunnerStartInput {
  sessionId: string
  agent?: string
  task: string
  planRunId?: string
  stepId?: string
  researchQuestion?: string
  requestId?: string
  signal: AbortSignal
}

export interface StepRunner {
  start(input: StepRunnerStartInput): Promise<StepRunHandle>
  stop(sessionId: string, runId: string, cause?: AgentRunCancelCause): Promise<void> | void
  /** Reattach completion observation without starting or stopping work. */
  observe?(sessionId: string, runId: string): StepRunHandle
}
