import assert from 'node:assert/strict'
import test from 'node:test'

import { projectKernelEvent } from '../src/main/agent/engine/kernel-event-projection'
import type { SessionBinding } from '../src/main/agent/engine/kernel-session-support'
import type { PhiAgentEvent } from '../src/main/agent/engine/types'
import type { JsonValue, KernelEventFrame } from '../src/shared/kernel-protocol'
import type { PlanRunState } from '../src/shared/planRunTypes'

const state: PlanRunState = {
  id: 'plan-1',
  sessionId: 'kernel-session-1',
  spec: { version: 1, goal: 'Finish the kernel plan', steps: [] },
  status: 'running',
  steps: {},
  replans: 0,
  createdAt: '2026-10-28T00:00:00.000Z',
  updatedAt: '2026-10-28T00:00:01.000Z'
}

function projectPlanEvent(event: 'plan_run_updated' | 'plan_run_finished'): PhiAgentEvent {
  const projected: PhiAgentEvent[] = []
  const binding = {
    sink: {
      event: (value: PhiAgentEvent) => {
        projected.push(value)
      }
    }
  } as unknown as SessionBinding
  const payload = { event, state } as unknown as Record<string, JsonValue>
  const frame = {
    kind: 'event',
    seq: 1,
    type: 'planRun.updated',
    sessionId: 'kernel-session-1',
    payload
  } as KernelEventFrame

  projectKernelEvent(binding, frame, payload)
  assert.equal(projected.length, 1)
  return projected[0]
}

test('kernel plan events project to the renderer plan-run event shape', () => {
  assert.deepEqual(projectPlanEvent('plan_run_updated'), {
    type: 'plan_run_updated',
    state
  })
  assert.deepEqual(projectPlanEvent('plan_run_finished'), {
    type: 'plan_run_finished',
    state
  })
})

test('a kernel agent-run finish is left to the agent-run host, so the notice is not shown twice', () => {
  const projected: PhiAgentEvent[] = []
  const binding = {
    activeAgentRuns: 1,
    sink: {
      event: (value: PhiAgentEvent) => {
        projected.push(value)
      }
    }
  } as unknown as SessionBinding
  const payload = { runId: 'run_1', agent: 'General', state: 'done' } as Record<string, JsonValue>
  projectKernelEvent(
    binding,
    {
      kind: 'event',
      seq: 2,
      type: 'agentRun.finished',
      sessionId: 's',
      payload
    } as KernelEventFrame,
    payload
  )
  assert.deepEqual(projected, [])
  assert.equal(binding.activeAgentRuns, 0)
})

test('a finished kernel plan hands the host the full run but forwards only the bounded snapshot', () => {
  const projected: PhiAgentEvent[] = []
  const finished: Array<{ phiSessionId: string; runId: string; status: string }> = []
  const fullState: PlanRunState = {
    ...state,
    status: 'completed',
    steps: {},
    spec: {
      version: 1,
      goal: 'Finish the kernel plan',
      steps: [
        {
          id: 'write',
          title: 'Write the report',
          instructions: 'Write it.',
          acceptance: 'It exists.',
          dependsOn: [],
          access: 'write'
        }
      ]
    }
  }
  const binding = {
    logicalSessionId: 'logical-session-1',
    kernelSessionId: 'kernel-session-1',
    params: { remoteProject: { phiSessionId: 'phi-remote-1' } },
    sink: {
      event: (value: PhiAgentEvent) => {
        projected.push(value)
      }
    }
  } as unknown as SessionBinding
  const payload = {
    event: 'plan_run_finished',
    state,
    fullState
  } as unknown as Record<string, JsonValue>

  projectKernelEvent(
    binding,
    {
      kind: 'event',
      seq: 3,
      type: 'planRun.updated',
      sessionId: 'kernel-session-1',
      payload
    } as KernelEventFrame,
    payload,
    (phiSessionId, event) =>
      finished.push({ phiSessionId, runId: event.runId, status: event.state.status })
  )

  assert.deepEqual(finished, [
    { phiSessionId: 'phi-remote-1', runId: 'plan-1', status: 'completed' }
  ])
  assert.deepEqual(projected, [{ type: 'plan_run_finished', state }])
})

test('completed deliverables are projected only from their own kernel session and replay stays host-only', () => {
  const captured: unknown[] = []
  const projected: PhiAgentEvent[] = []
  const binding = {
    kernelSessionId: 'kernel-session-1',
    logicalSessionId: 'phi-1',
    params: {},
    sink: { event: (value: PhiAgentEvent) => projected.push(value) }
  } as unknown as SessionBinding
  const fullState: PlanRunState = {
    ...state,
    status: 'completed',
    spec: {
      version: 1,
      goal: 'Write the result',
      deliverables: ['results/final.txt'],
      steps: [
        {
          id: 'result',
          title: 'Write result',
          instructions: 'Write final file',
          acceptance: 'File exists',
          dependsOn: [],
          access: 'write'
        }
      ]
    },
    steps: {
      result: {
        status: 'done',
        attempts: 1,
        startedAt: state.createdAt,
        finishedAt: state.updatedAt,
        report: { status: 'completed', text: 'Done', missingInputs: [] }
      }
    }
  }
  const sequence = (candidate: PlanRunState): void => {
    const payload = {
      event: 'plan_run_finished',
      state,
      fullState: candidate,
      deliveryReplay: true
    } as unknown as Record<string, JsonValue>
    projectKernelEvent(
      binding,
      {
        kind: 'event',
        seq: 1,
        type: 'planRun.updated',
        sessionId: 'kernel-session-1',
        payload
      } as KernelEventFrame,
      payload,
      (_id, event) => captured.push(event)
    )
  }
  sequence({ ...fullState, sessionId: 'other-session' })
  assert.equal(captured.length, 0)
  sequence(fullState)
  assert.equal(captured.length, 1)
  assert.equal((captured[0] as { deliveryReplay: boolean }).deliveryReplay, true)
  assert.deepEqual((captured[0] as { state: PlanRunState }).state.spec.deliverables, [
    'results/final.txt'
  ])
  assert.deepEqual(projected, [], 'historical delivery replay is never a second live plan card')
})
