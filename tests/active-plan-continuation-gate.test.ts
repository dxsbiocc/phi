import assert from 'node:assert/strict'
import test from 'node:test'

import type { AgentRunFinishedEvent } from '../src/shared/agentRunNotice'
import type { ShellJobFinishedEvent } from '../src/shared/backgroundJobTypes'
import type { JsonValue, KernelEventFrame } from '../src/shared/kernel-protocol'
import type {
  PlanRunFinishedEvent,
  PlanRunState,
  PlanRunTimelineSnapshot,
  ResearchPlanPausedEvent
} from '../src/shared/planRunTypes'
import type { WrapperRunFinishedEvent } from '../src/shared/wrapperRunNotice'
import { createActivePlanContinuationGate } from '../src/main/agent/plan/active-plan-continuation-gate'
import { projectKernelEvent } from '../src/main/agent/engine/kernel-event-projection'
import type { SessionBinding } from '../src/main/agent/engine/kernel-session-support'
import type { PhiAgentEvent } from '../src/main/agent/engine/types'

function agentRunFinishedEvent(agentRunId = 'run_1'): AgentRunFinishedEvent {
  return {
    type: 'agent_run_finished',
    agentRunId,
    agent: 'Wrapper',
    state: 'done',
    task: 'Pre-plan background wrapper task',
    elapsedSeconds: 12,
    report: 'Finished pre-plan work'
  }
}

function wrapperRunFinishedEvent(wrapperRunId = 'wrap_1'): WrapperRunFinishedEvent {
  return {
    type: 'wrapper_run_finished',
    wrapperRunId,
    wrapperId: 'demo/wrapper',
    state: 'completed',
    outDir: '/tmp/out',
    elapsedSeconds: 30
  }
}

function shellJobFinishedEvent(jobId = 'job_1'): ShellJobFinishedEvent {
  return {
    type: 'shell_job_finished',
    shellJob: {
      agentSessionId: 'kernel-session-1',
      jobId,
      sessionId: 'phi-1',
      sessionPath: 'phi-session:phi-1',
      sessionTitle: 'Session 1',
      command: 'echo hi',
      state: 'completed',
      startedAt: '2026-12-02T00:00:00.000Z',
      completedAt: '2026-12-02T00:00:05.000Z',
      exitCode: 0
    }
  }
}

function planRunState(
  id: string,
  status: PlanRunState['status'],
  sessionId = 'kernel-session-1'
): PlanRunState {
  return {
    id,
    sessionId,
    spec: { version: 1, goal: 'Run approved plan', steps: [] },
    status,
    steps: {},
    replans: 0,
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:01.000Z'
  }
}

function planRunFinishedEvent(
  runId = 'plan-1',
  status: PlanRunState['status'] = 'completed'
): PlanRunFinishedEvent {
  return {
    type: 'plan_run_finished',
    runId,
    state: planRunState(runId, status)
  }
}

function researchPlanPausedEvent(runId = 'plan-1'): ResearchPlanPausedEvent {
  return {
    type: 'research_plan_paused',
    runId,
    stepId: 'step-1',
    attempt: 1,
    reason: 'needs_input',
    originalQuestion: 'Which donor map applies?'
  }
}

function timelineSnapshot(
  id: string,
  status: PlanRunTimelineSnapshot['status'],
  stepStatuses: Array<PlanRunTimelineSnapshot['steps'][number]['status']> = ['running']
): PlanRunTimelineSnapshot {
  return {
    id,
    status,
    replans: 0,
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:01.000Z',
    goal: 'Run approved plan',
    steps: stepStatuses.map((stepStatus, index) => ({
      id: `step-${index + 1}`,
      title: `Step ${index + 1}`,
      access: 'write',
      dependsOn: [],
      status: stepStatus,
      attempts: 1,
      missingInputs: []
    }))
  }
}

test('gate blocks non-plan continuations while a plan is running or paused and allows plan events', () => {
  const gate = createActivePlanContinuationGate()
  const sessionId = 'phi-session-1'

  assert.equal(gate.hasUnfinishedPlan(sessionId), false)
  assert.equal(gate.shouldBlockAutomaticContinuation(sessionId, agentRunFinishedEvent()), false)
  assert.equal(gate.shouldBlockAutomaticContinuation(sessionId, wrapperRunFinishedEvent()), false)
  assert.equal(gate.shouldBlockAutomaticContinuation(sessionId, shellJobFinishedEvent()), false)

  // Plan starts running.
  gate.recordPlanUpdate(sessionId, {
    id: 'run_2',
    status: 'running',
    steps: [{ status: 'running' }]
  })
  assert.equal(gate.hasUnfinishedPlan(sessionId), true)
  assert.equal(
    gate.shouldBlockAutomaticContinuation(sessionId, agentRunFinishedEvent('run_1')),
    true
  )
  assert.equal(gate.shouldBlockAutomaticContinuation(sessionId, wrapperRunFinishedEvent()), true)
  assert.equal(gate.shouldBlockAutomaticContinuation(sessionId, shellJobFinishedEvent()), true)
  assert.equal(
    gate.shouldBlockAutomaticContinuation(sessionId, planRunFinishedEvent('run_2')),
    false
  )
  assert.equal(
    gate.shouldBlockAutomaticContinuation(sessionId, researchPlanPausedEvent('run_2')),
    false
  )

  // Plan transitions to paused waiting for user input: still unfinished.
  gate.recordPlanUpdate(sessionId, { id: 'run_2', status: 'paused', steps: [{ status: 'failed' }] })
  assert.equal(gate.hasUnfinishedPlan(sessionId), true)
  assert.equal(
    gate.shouldBlockAutomaticContinuation(sessionId, agentRunFinishedEvent('run_1')),
    true
  )
  assert.equal(gate.shouldBlockAutomaticContinuation(sessionId, wrapperRunFinishedEvent()), true)
  assert.equal(gate.shouldBlockAutomaticContinuation(sessionId, shellJobFinishedEvent()), true)
  assert.equal(
    gate.shouldBlockAutomaticContinuation(sessionId, researchPlanPausedEvent('run_2')),
    false
  )

  // Plan completes via snapshot update: non-plan continuations are unblocked.
  gate.recordPlanUpdate(sessionId, {
    id: 'run_2',
    status: 'completed',
    steps: [{ status: 'done' }]
  })
  assert.equal(gate.hasUnfinishedPlan(sessionId), false)
  assert.equal(
    gate.shouldBlockAutomaticContinuation(sessionId, agentRunFinishedEvent('run_1')),
    false
  )
})

test('gate handles stopped plans, recordPlanFinished, multiple plans, and session isolation', () => {
  const gate = createActivePlanContinuationGate()

  gate.recordPlanUpdate('phi-a', { id: 'run_2', status: 'running' })
  gate.recordPlanUpdate('phi-a', { id: 'run_3', status: 'running' })
  gate.recordPlanUpdate('phi-b', { id: 'run_9', status: 'paused' })

  assert.equal(gate.hasUnfinishedPlan('phi-a'), true)
  assert.equal(gate.hasUnfinishedPlan('phi-b'), true)
  assert.equal(gate.hasUnfinishedPlan('phi-c'), false)

  // Stopping one plan while another is still running keeps session blocked.
  gate.recordPlanUpdate('phi-a', { id: 'run_2', status: 'stopped' })
  assert.equal(gate.hasUnfinishedPlan('phi-a'), true)
  assert.equal(gate.shouldBlockAutomaticContinuation('phi-a', agentRunFinishedEvent()), true)

  // Finishing the remaining plan unblocks phi-a without affecting phi-b.
  gate.recordPlanFinished('phi-a', 'run_3')
  assert.equal(gate.hasUnfinishedPlan('phi-a'), false)
  assert.equal(gate.shouldBlockAutomaticContinuation('phi-a', agentRunFinishedEvent()), false)
  assert.equal(gate.hasUnfinishedPlan('phi-b'), true)

  // clearSession drops tracking for phi-b only.
  gate.clearSession('phi-b')
  assert.equal(gate.hasUnfinishedPlan('phi-b'), false)
  assert.equal(gate.shouldBlockAutomaticContinuation('phi-b', wrapperRunFinishedEvent()), false)

  // Idempotent cleanup on unknown/already-cleared sessions never throws.
  gate.recordPlanFinished('phi-missing', 'run_x')
  gate.clearSession('phi-missing')
})

test('projectKernelEvent forwards parsed plan_run_updated snapshot as optional 4th arg to drive the gate', () => {
  const gate = createActivePlanContinuationGate()
  const projected: PhiAgentEvent[] = []
  const observedSnapshots: Array<PlanRunTimelineSnapshot | undefined> = []
  const binding = {
    logicalSessionId: 'logical-1',
    kernelSessionId: 'kernel-session-1',
    params: { phiSessionId: 'phi-1' },
    sink: {
      event: (value: PhiAgentEvent) => {
        projected.push(value)
      }
    }
  } as unknown as SessionBinding

  const sendUpdate = (snapshot: JsonValue): void => {
    const payload = { event: 'plan_run_updated', state: snapshot } as Record<string, JsonValue>
    const frame = {
      kind: 'event',
      seq: 1,
      type: 'planRun.updated',
      sessionId: 'kernel-session-1',
      payload
    } as KernelEventFrame
    projectKernelEvent(
      binding,
      frame,
      payload,
      (phiSessionId, finished) => {
        gate.recordPlanFinished(phiSessionId, finished.runId)
      },
      (phiSessionId, _runId, _pause, parsedSnapshot) => {
        observedSnapshots.push(parsedSnapshot)
        if (parsedSnapshot) gate.recordPlanUpdate(phiSessionId, parsedSnapshot)
      }
    )
  }

  // Running plan update activates the gate.
  const runningSnap = timelineSnapshot('run_2', 'running', ['running', 'pending'])
  sendUpdate(runningSnap as unknown as JsonValue)
  assert.equal(observedSnapshots.length, 1)
  assert.equal(observedSnapshots[0]?.id, 'run_2')
  assert.equal(observedSnapshots[0]?.status, 'running')
  assert.equal(observedSnapshots[0]?.steps.length, 2)
  assert.equal(gate.hasUnfinishedPlan('phi-1'), true)
  assert.equal(gate.shouldBlockAutomaticContinuation('phi-1', agentRunFinishedEvent('run_1')), true)

  // Malformed status is ignored cleanly without clearing active tracking.
  sendUpdate({ id: 'run_bad', status: 'bogus', steps: [] } as unknown as JsonValue)
  assert.equal(observedSnapshots[1], undefined)
  assert.equal(gate.hasUnfinishedPlan('phi-1'), true)

  // plan_run_finished clears the active plan from the gate.
  const finishedState = planRunState('run_2', 'completed')
  const finishedPayload = {
    event: 'plan_run_finished',
    state: timelineSnapshot('run_2', 'completed', ['done', 'done']),
    fullState: finishedState
  } as unknown as Record<string, JsonValue>
  projectKernelEvent(
    binding,
    {
      kind: 'event',
      seq: 2,
      type: 'planRun.updated',
      sessionId: 'kernel-session-1',
      payload: finishedPayload
    } as KernelEventFrame,
    finishedPayload,
    (phiSessionId, finished) => {
      gate.recordPlanFinished(phiSessionId, finished.runId)
    },
    (phiSessionId, _runId, _pause, parsedSnapshot) => {
      if (parsedSnapshot) gate.recordPlanUpdate(phiSessionId, parsedSnapshot)
    }
  )

  assert.equal(gate.hasUnfinishedPlan('phi-1'), false)
  assert.equal(
    gate.shouldBlockAutomaticContinuation('phi-1', agentRunFinishedEvent('run_1')),
    false
  )
  assert.equal(projected.length, 3)
})

test('projectKernelEvent stays backwards-compatible with 3-argument onResearchPlanUpdate callers', () => {
  const seen: Array<{ phiSessionId: string; runId: string; hasPause: boolean }> = []
  const binding = {
    logicalSessionId: 'logical-1',
    kernelSessionId: 'kernel-session-1',
    params: { phiSessionId: 'phi-legacy' },
    sink: { event: () => undefined }
  } as unknown as SessionBinding
  const payload = {
    event: 'plan_run_updated',
    state: timelineSnapshot('run_legacy', 'running')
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
    undefined,
    (phiSessionId, runId, pause) => {
      seen.push({ phiSessionId, runId, hasPause: Boolean(pause) })
    }
  )

  assert.deepEqual(seen, [{ phiSessionId: 'phi-legacy', runId: 'run_legacy', hasPause: false }])
})
