import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeFrame } from '../src/shared/kernel-protocol/codec'
import { createPlanAgentHandlers } from '../src/kernel/worker/plan-agent-handlers'
import type { KernelAgentRunCoordinator } from '../src/kernel/agent-runs/coordinator'
import type { KernelPlanCoordinator } from '../src/kernel/plans/coordinator'

test('a stopped plan state with undefined optional fields encodes as a response frame', async () => {
  const stopped = {
    id: 'run-1',
    sessionId: 'kernel-1',
    status: 'stopped',
    pause: undefined,
    steps: { s1: { status: 'cancelled', attempts: 1, error: undefined } },
    replans: 0
  }
  const planStopCalls: Array<{ sessionId: string; runId: string; cause: unknown }> = []
  const handlers = createPlanAgentHandlers({
    callWorker: async () => undefined,
    plans: {
      stop: async (sessionId: string, runId: string, cause?: unknown) => {
        planStopCalls.push({ sessionId, runId, cause })
        return stopped
      }
    } as unknown as KernelPlanCoordinator,
    agentRuns: {} as never,
    requireLoadedSession: () => undefined
  })
  const result = await handlers['planRuns.stop']!(
    { runId: 'run-1' },
    {} as never,
    {
      sessionId: 'kernel-1'
    } as never
  )
  assert.deepEqual(result, {
    id: 'run-1',
    sessionId: 'kernel-1',
    status: 'stopped',
    steps: { s1: { status: 'cancelled', attempts: 1 } },
    replans: 0
  })
  assert.deepEqual(planStopCalls, [
    { sessionId: 'kernel-1', runId: 'run-1', cause: { actor: 'user' } }
  ])
  assert.doesNotThrow(() => encodeFrame({ kind: 'response', id: 'r1', ok: true, result } as never))
})

test('agentRuns.stop handler forwards explicit cancelActor/cancelReason and omits cause when absent', async () => {
  const stopCalls: Array<{ sessionId: string; runId: string; cause: unknown }> = []
  const handlers = createPlanAgentHandlers({
    callWorker: async () => undefined,
    plans: {} as unknown as KernelPlanCoordinator,
    agentRuns: {
      stop: async (sessionId: string, runId: string, cause?: unknown) => {
        stopCalls.push({ sessionId, runId, cause })
        return { ok: true }
      }
    } as unknown as KernelAgentRunCoordinator,
    requireLoadedSession: () => undefined
  })

  await handlers['agentRuns.stop']!(
    { runId: 'run_1' },
    {} as never,
    { sessionId: 'kernel-1' } as never
  )
  await handlers['agentRuns.stop']!(
    { runId: 'run_2', cancelActor: 'user' },
    {} as never,
    { sessionId: 'kernel-1' } as never
  )
  await handlers['agentRuns.stop']!(
    { runId: 'run_3', cancelActor: 'session_abort', cancelReason: 'session stopped' },
    {} as never,
    { sessionId: 'kernel-1' } as never
  )

  assert.deepEqual(stopCalls, [
    { sessionId: 'kernel-1', runId: 'run_1', cause: undefined },
    { sessionId: 'kernel-1', runId: 'run_2', cause: { actor: 'user' } },
    {
      sessionId: 'kernel-1',
      runId: 'run_3',
      cause: { actor: 'session_abort', reason: 'session stopped' }
    }
  ])
})
