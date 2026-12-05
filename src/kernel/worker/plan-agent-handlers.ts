import type { PlanStepCapability } from '../../shared/planRunTypes'
import type { JsonValue } from '../../shared/kernel-protocol'
import type { KernelAgentRunCoordinator } from '../agent-runs/coordinator'
import type { KernelPlanCoordinator } from '../plans/coordinator'
import { makeProtocolError, planActionProtocolError, type PlanActionKind } from '../protocol/errors'
import type { KernelMethodHandlers } from '../protocol'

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
          access?: 'read' | 'write'
          capabilities?: PlanStepCapability[]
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
      return agentRuns.stop(loaded(request.sessionId), (params as { runId: string }).runId)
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
    },
    async 'planRuns.list'(_params, _context, request) {
      return json(await options.plans.list(loaded(request.sessionId)))
    },
    async 'planRuns.get'(params, _context, request) {
      return json(
        await options.plans.get(loaded(request.sessionId), (params as { runId: string }).runId)
      )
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
    async 'planRuns.stop'(params, _context, request) {
      return withPlanActionError('stop', async () =>
        json(
          await options.plans.stop(loaded(request.sessionId), (params as { runId: string }).runId)
        )
      )
    },
    ...createAgentRunHandlers(options.agentRuns, loaded)
  }
}
