import type { AgentRunCancelActor } from '../../shared/agentRunNotice'
import { PLAN_EXECUTION_V2_PROTOCOL_MINOR, type JsonValue } from '../../shared/kernel-protocol'
import { LEGACY_PLAN_SPEC_VERSION, type PlanRunState } from '../../shared/planRunTypes'
import type { KernelAgentRunCoordinator } from '../agent-runs/coordinator'
import type { KernelPlanCoordinator } from '../plans/coordinator'
import { makeProtocolError, planActionProtocolError, type PlanActionKind } from '../protocol/errors'
import type { KernelCallContext, KernelMethodHandlers } from '../protocol'

type WorkerCall = (method: string, params: unknown) => Promise<unknown>

type Options = {
  callWorker: WorkerCall
  plans: KernelPlanCoordinator
  agentRuns: KernelAgentRunCoordinator
  requireLoadedSession(sessionId: string): unknown
}

function sessionId(value: string | undefined): string {
  if (!value) throw makeProtocolError('INVALID_PARAMS', 'The request requires a sessionId.')
  return value
}

function isLegacyPeer(context: KernelCallContext): boolean {
  return (
    context.protocolMinor !== undefined && context.protocolMinor < PLAN_EXECUTION_V2_PROTOCOL_MINOR
  )
}

function assertLegacyPlanVersion(run: PlanRunState | null): void {
  if (run && run.spec.version !== LEGACY_PLAN_SPEC_VERSION) {
    throw makeProtocolError(
      'VERSION_UNSUPPORTED',
      'V2 plan execution requires a newer kernel protocol.'
    )
  }
}

async function withPlanActionError<T>(action: PlanActionKind, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    throw planActionProtocolError(error, action) ?? error
  }
}

/**
 * Plan states carry optional fields as `undefined` (for example `pause` after a stop), which
 * the frame encoder rejects. A JSON round trip drops them the same way the plan store does.
 */
export function json(value: unknown): JsonValue {
  return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as JsonValue)
}

function wirePlanRun(run: PlanRunState | null): PlanRunState | null {
  if (!run?.approvedReplacement) return run
  const visible = { ...run }
  delete visible.approvedReplacement
  return visible
}

function createAgentRunHandlers(
  agentRuns: KernelAgentRunCoordinator,
  loaded: (value: string | undefined) => string
): KernelMethodHandlers {
  return {
    async 'agentRuns.start'(params, _context, request) {
      return agentRuns.start(
        loaded(request.sessionId),
        params as {
          requestId: string
          agent?: string
          planStep?: true
          task: string
          researchQuestion?: string
        }
      )
    },
    async 'agentRuns.list'(_params, _context, request) {
      return agentRuns.list(loaded(request.sessionId))
    },
    async 'agentRuns.wait'(params, _context, request) {
      const input = params as { runId: string; timeoutMs?: number }
      return agentRuns.wait(loaded(request.sessionId), input.runId, input.timeoutMs)
    },
    async 'agentRuns.steer'(params, _context, request) {
      const input = params as { runId: string; message: string }
      return agentRuns.steer(loaded(request.sessionId), input.runId, input.message)
    },
    async 'agentRuns.stop'(params, _context, request) {
      const input = params as {
        runId: string
        cancelActor?: AgentRunCancelActor
        cancelReason?: string
      }
      const cause = input.cancelActor
        ? {
            actor: input.cancelActor,
            ...(input.cancelReason ? { reason: input.cancelReason } : {})
          }
        : undefined
      return agentRuns.stop(loaded(request.sessionId), input.runId, cause)
    }
  }
}

function createSessionPlanHandlers(
  options: Options,
  loaded: (value: string | undefined) => string
): KernelMethodHandlers {
  return {
    async 'session.plan.enter'(params, _context, request) {
      const id = loaded(request.sessionId)
      const input = params as { execute?: boolean }
      return withPlanActionError('enterPlan', async () =>
        json(
          await options.callWorker('session.plan.enter', {
            sessionId: id,
            ...(input.execute === true ? { execute: true } : {})
          })
        )
      )
    },
    async 'session.plan.cancel'(params, _context, request) {
      const id = loaded(request.sessionId)
      const input = params as { replanRequestId?: string }
      const cancelled = await options.callWorker('session.plan.cancel', {
        sessionId: id,
        ...(input.replanRequestId ? { replanRequestId: input.replanRequestId } : {})
      })
      return { cancelled: cancelled === true }
    }
  }
}

/** Additive K3-1 handlers kept out of the already-large worker composition root. */
export function createPlanAgentHandlers(options: Options): KernelMethodHandlers {
  const loaded = (value: string | undefined): string => {
    const id = sessionId(value)
    options.requireLoadedSession(id)
    return id
  }
  return {
    ...createSessionPlanHandlers(options, loaded),
    async 'planRuns.list'(_params, context, request) {
      const runs = await options.plans.list(loaded(request.sessionId))
      return json(
        (isLegacyPeer(context)
          ? runs.filter((run) => run.spec.version === LEGACY_PLAN_SPEC_VERSION)
          : runs
        ).map(wirePlanRun)
      )
    },
    async 'planRuns.get'(params, context, request) {
      const run = await options.plans.get(
        loaded(request.sessionId),
        (params as { runId: string }).runId
      )
      if (isLegacyPeer(context)) assertLegacyPlanVersion(run)
      return json(wirePlanRun(run))
    },
    async 'planRuns.retryStep'(params, _context, request) {
      const input = params as { runId: string; stepId: string; guidance?: string }
      return withPlanActionError('retryStep', async () =>
        json(
          await options.plans.retryStep(
            loaded(request.sessionId),
            input.runId,
            input.stepId,
            input.guidance
          )
        )
      )
    },
    async 'planRuns.skipStep'(params, _context, request) {
      const input = params as { runId: string; stepId: string }
      return withPlanActionError('skipStep', async () =>
        json(await options.plans.skipStep(loaded(request.sessionId), input.runId, input.stepId))
      )
    },
    async 'planRuns.replan'(params, _context, request) {
      return withPlanActionError('replan', async () =>
        json(
          await options.plans.replan(loaded(request.sessionId), (params as { runId: string }).runId)
        )
      )
    },
    async 'planRuns.stop'(params, context, request) {
      const id = loaded(request.sessionId)
      const { runId } = params as { runId: string }
      if (isLegacyPeer(context)) assertLegacyPlanVersion(await options.plans.get(id, runId))
      const stop = async (): Promise<JsonValue> =>
        json(await options.plans.stop(id, runId, { actor: 'user' }))
      return withPlanActionError('stop', stop)
    },
    ...createAgentRunHandlers(options.agentRuns, loaded)
  }
}
