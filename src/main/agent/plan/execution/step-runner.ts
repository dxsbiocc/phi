import type { AgentReport } from '../../agents/report'
import type { PlanStepCapability } from '../../../../shared/planRunTypes'

export type StepOutcome =
  { ok: true; report: AgentReport } | { ok: false; error: string; cancelled?: true }

export interface StepRunHandle {
  runId: string
  /** Settles with a report or error; adapters should not reject, but the executor is defensive. */
  done: Promise<StepOutcome>
}

export interface StepRunnerStartInput {
  sessionId: string
  agent?: string
  access?: 'read' | 'write'
  capabilities?: PlanStepCapability[]
  task: string
  researchQuestion?: string
  requestId?: string
  signal: AbortSignal
}

export interface StepRunner {
  start(input: StepRunnerStartInput): Promise<StepRunHandle>
  stop(sessionId: string, runId: string): Promise<void> | void
}
