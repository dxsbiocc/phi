import type { AgentRunCancelActor } from '../../../../shared/agentRunNotice'
import type { AgentRunCancelCause } from '../../agents/registry'
import { parseAgentReport, type AgentReport } from '../../agents/report'
import type { AgentRunCompletion, AgentRunCompletions } from './agent-run-completions'
import type { StepOutcome, StepRunHandle, StepRunner, StepRunnerStartInput } from './step-runner'

interface EngineAgentRuns {
  start(params: {
    sessionId: string
    agent?: string
    planStep: true
    planRunId?: string
    stepId?: string
    task: string
    researchQuestion?: string
    requestId?: string
  }): Promise<{ runId: string }>
  stop(params: {
    sessionId: string
    runId: string
    cancelActor?: AgentRunCancelActor
    cancelReason?: string
  }): Promise<unknown>
}

export interface EngineStepRunnerDependencies {
  engine: { agentRuns: EngineAgentRuns }
  completions: Pick<AgentRunCompletions, 'expect'>
  resolveRuntimeSessionId(phiSessionId: string): string | null
}

function completionReport(run: AgentRunCompletion): AgentReport {
  const parsed = parseAgentReport(run.report ?? '')
  return {
    ...parsed,
    ...(run.reportStatus ? { status: run.reportStatus } : {}),
    ...(run.missingInputs ? { missingInputs: [...run.missingInputs] } : {})
  }
}

export function completionOutcome(run: AgentRunCompletion): StepOutcome {
  if (run.state === 'done') return { ok: true, report: completionReport(run) }
  return {
    ok: false,
    error: run.error ?? `Agent run ${run.id} ended with state ${run.state}.`,
    // A cancelled child is an interruption, not a failed attempt. Rebuilding the session
    // can cancel a background plan step without the executor's interrupt bookkeeping.
    ...(run.state === 'cancelled' ? { cancelled: true as const } : {}),
    ...(run.transportAbandoned ? { unconfirmed: true as const } : {})
  }
}

function isFinishedStopError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /already finished|no longer running|Unknown run/i.test(message)
}

class EngineStepRunner implements StepRunner {
  constructor(private readonly deps: EngineStepRunnerDependencies) {}

  private runtimeSessionId(phiSessionId: string): string {
    const runtimeSessionId = this.deps.resolveRuntimeSessionId(phiSessionId)
    if (!runtimeSessionId)
      throw new Error(`No runtime session found for Phi session ${phiSessionId}.`)
    return runtimeSessionId
  }

  private async stopRuntimeRun(
    runtimeSessionId: string,
    runId: string,
    cause?: AgentRunCancelCause
  ): Promise<void> {
    try {
      await this.deps.engine.agentRuns.stop({
        sessionId: runtimeSessionId,
        runId,
        ...(cause
          ? {
              cancelActor: cause.actor,
              ...(cause.reason ? { cancelReason: cause.reason } : {})
            }
          : {})
      })
    } catch (error) {
      if (!isFinishedStopError(error)) throw error
    }
  }

  async start(input: StepRunnerStartInput): Promise<StepRunHandle> {
    const runtimeSessionId = this.runtimeSessionId(input.sessionId)
    const { runId } = await this.deps.engine.agentRuns.start({
      sessionId: runtimeSessionId,
      ...(input.agent ? { agent: input.agent } : {}),
      planStep: true,
      ...(input.planRunId ? { planRunId: input.planRunId } : {}),
      ...(input.stepId ? { stepId: input.stepId } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.researchQuestion ? { researchQuestion: input.researchQuestion } : {}),
      task: input.task
    })
    const stop = (): void => {
      void this.stopRuntimeRun(runtimeSessionId, runId).catch(() => undefined)
    }
    if (input.signal.aborted) stop()
    else input.signal.addEventListener('abort', stop, { once: true })
    const handle = this.observeInRuntime(runtimeSessionId, runId)
    return {
      ...handle,
      done: handle.done.finally(() => input.signal.removeEventListener('abort', stop))
    }
  }

  async stop(phiSessionId: string, runId: string, cause?: AgentRunCancelCause): Promise<void> {
    await this.stopRuntimeRun(this.runtimeSessionId(phiSessionId), runId, cause)
  }

  observe(phiSessionId: string, runId: string): StepRunHandle {
    return this.observeInRuntime(this.runtimeSessionId(phiSessionId), runId)
  }

  private observeInRuntime(runtimeSessionId: string, runId: string): StepRunHandle {
    return {
      runId,
      done: this.deps.completions.expect(runtimeSessionId, runId).then(completionOutcome),
      requestStop: (cause) => this.stopRuntimeRun(runtimeSessionId, runId, cause),
      observe: () => this.observeInRuntime(runtimeSessionId, runId)
    }
  }
}

export function createEngineStepRunner(deps: EngineStepRunnerDependencies): StepRunner {
  return new EngineStepRunner(deps)
}
