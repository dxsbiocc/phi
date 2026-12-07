import assert from 'node:assert/strict'
import test from 'node:test'

import { AgentRunRegistry, type AgentRunSnapshot } from '../src/main/agent/agents/registry'
import { controlAgentRun } from '../src/main/agent/agents/run-control'
import { AgentCancelledError } from '../src/main/agent/agents/runner'
import {
  SessionRoutingEngine,
  type RoutedSessionDriver
} from '../src/main/agent/engine/session-routing-engine'
import { createAgentRunCompletions } from '../src/main/agent/plan/execution/agent-run-completions'
import { createEngineStepRunner } from '../src/main/agent/plan/execution/engine-step-runner'
import { createPlanExecutor } from '../src/main/agent/plan/execution/plan-executor'
import { createWorkModeActivity } from '../src/main/agent/plan/plan-execution-wiring'
import type { PlanRunState, PlanSpec } from '../src/shared/planRunTypes'
import { legacyEngine, params } from './helpers/kernelSessionFactoryFake'

const planRun: PlanRunState = {
  id: 'plan-1',
  sessionId: 'phi-1',
  spec: { version: 2, goal: 'Ship', steps: [] },
  status: 'running',
  steps: {},
  replans: 0,
  createdAt: '2026-11-07T00:00:00.000Z',
  updatedAt: '2026-11-07T00:00:00.000Z'
}

function driver(runs: unknown[], planActive: boolean): RoutedSessionDriver {
  const state = { cwd: '/project', messages: [] }
  return {
    isLive: true,
    state: () => state,
    prompt: async () => state,
    followUp: async () => state,
    contextUsage: async () => null,
    rename: async () => state,
    abort: async () => state,
    dispose: async () => undefined,
    agentRuns: {
      list: async () => runs as Record<string, unknown>[],
      resourceOwner: () => ({ toolOwner: 'test', allowedSkills: [] }),
      steer: async () => undefined,
      stop: async () => undefined,
      wait: async () => undefined
    },
    planRuns: {
      list: async () => (planActive ? [planRun] : []),
      get: async () => null,
      stop: async () => planRun,
      retryStep: async () => planRun,
      skipStep: async () => planRun,
      requestReplan: async () => ({ requestId: 'request-1', runId: planRun.id, prompt: '' }),
      cancelReplan: async () => true
    }
  }
}

async function activityFor(
  runs: unknown[],
  planActive = false
): Promise<ReturnType<typeof createWorkModeActivity>> {
  const engine = new SessionRoutingEngine(legacyEngine(), () => ({
    create: async () => driver(runs, planActive)
  }))
  await engine.sessions.create({ ...params('runtime-1'), phiSessionId: 'phi-1' })
  return createWorkModeActivity({
    engine,
    sessionKeys: {
      runtimeSessionIdForPhiSession: (phiSessionId, isLive) =>
        phiSessionId === 'phi-1' && isLive('runtime-1') ? 'runtime-1' : undefined
    }
  })
}

for (const origin of ['tool', 'host'] as const) {
  test(`work-mode activity detects unfinished ${origin}-origin background agents`, async () => {
    const activity = await activityFor([
      { agentRunId: `run-${origin}`, state: 'running', background: true, origin }
    ])

    assert.equal(await activity.hasActiveAgentRuns('phi-1'), true)
  })
}

for (const state of ['accepted', 'started', 'queued', 'running'] as const) {
  test(`work-mode activity recognizes ${state} background agents as active`, async () => {
    const activity = await activityFor([
      { agentRunId: `run-${state}`, state, background: true, origin: 'tool' }
    ])

    assert.equal(await activity.hasActiveAgentRuns('phi-1'), true)
  })
}

test('work-mode activity ignores terminal kernel agent runs', async () => {
  const activity = await activityFor([
    { state: 'done', background: true, origin: 'tool' },
    { state: 'error', background: true, origin: 'tool' },
    { state: 'cancelled', background: true, origin: 'tool' },
    { state: 'unknown', background: true, origin: 'tool' }
  ])

  assert.equal(await activity.hasActiveAgentRuns('phi-1'), false)
  assert.equal(await activity.hasActiveAgentRuns('phi-missing'), false)
})

test('work-mode activity reads active plan state from the routed kernel coordinator', async () => {
  assert.equal(await (await activityFor([], true)).hasActivePlanWork('phi-1'), true)
  assert.equal(await (await activityFor([], false)).hasActivePlanWork('phi-1'), false)
})

test('SessionRoutingEngine forwards explicit cancelActor/cancelReason to routed driver agentRuns.stop', async () => {
  const stopCalls: Array<{ runId: string; options: unknown }> = []
  const baseDriver = driver([], false)
  const routedDriver: RoutedSessionDriver = {
    ...baseDriver,
    agentRuns: {
      ...baseDriver.agentRuns!,
      stop: async (runId, options) => {
        stopCalls.push({ runId, options })
        return { ok: true }
      }
    }
  }
  const engine = new SessionRoutingEngine(legacyEngine(), () => ({
    create: async () => routedDriver
  }))
  await engine.sessions.create({ ...params('runtime-1'), phiSessionId: 'phi-1' })

  await engine.agentRuns.stop({ sessionId: 'runtime-1', runId: 'run_1' })
  await engine.agentRuns.stop({
    sessionId: 'runtime-1',
    runId: 'run_2',
    cancelActor: 'user',
    cancelReason: 'clicked stop'
  })

  assert.deepEqual(stopCalls, [
    { runId: 'run_1', options: undefined },
    { runId: 'run_2', options: { cancelActor: 'user', cancelReason: 'clicked stop' } }
  ])
})

test('interruptRunningSteps + stopAll preserves session_abort and session_dispose without fabricating user', async () => {
  for (const actor of ['session_abort', 'session_dispose'] as const) {
    const registry = new AgentRunRegistry()
    const completions = createAgentRunCompletions()
    const finished = new Map<string, AgentRunSnapshot>()
    let releaseInFlightLaunch!: () => void
    const inFlightLaunchGate = new Promise<void>((resolve) => {
      releaseInFlightLaunch = resolve
    })
    let launchCount = 0

    registry.subscribe({
      onFinish: (snap) => {
        finished.set(snap.id, snap)
        completions.deliver('runtime-1', snap)
      }
    })

    const runner = createEngineStepRunner({
      completions,
      resolveRuntimeSessionId: () => 'runtime-1',
      engine: {
        agentRuns: {
          start: async (startParams) => {
            launchCount += 1
            if (launchCount === 2) await inFlightLaunchGate
            const handle = registry.launch({
              agent: startParams.agent ?? 'PlanStep',
              planStep: true,
              origin: 'host',
              background: true,
              task: startParams.task,
              runner: async ({ signal }) =>
                await new Promise((_, reject) => {
                  signal?.addEventListener(
                    'abort',
                    () => reject(new AgentCancelledError('PlanStep')),
                    { once: true }
                  )
                })
            })
            return { runId: handle.id }
          },
          stop: async (stopParams) => controlAgentRun(registry, 'stop', stopParams)
        }
      }
    })

    const executor = createPlanExecutor({
      runner,
      store: { write: () => undefined },
      events: { emit: () => undefined },
      clock: () => '2026-12-06T00:00:00.000Z',
      ids: () => `plan-${actor}`,
      maxConcurrent: 2
    })

    const spec: PlanSpec = {
      version: 2,
      goal: 'Run two parallel steps',
      steps: [
        {
          id: 'step-a',
          title: 'Step A',
          instructions: 'Run A',
          acceptance: 'Step A finishes',
          dependsOn: [],
          agent: 'PlanInspect'
        },
        {
          id: 'step-b',
          title: 'Step B',
          instructions: 'Run B',
          acceptance: 'Step B finishes',
          dependsOn: [],
          agent: 'PlanInspect'
        }
      ]
    }

    const startPromise = executor.start(spec, 'phi-1')
    // Wait until step-a is running and step-b is blocked in-flight inside runner.start.
    await new Promise((resolve) => setTimeout(resolve, 15))
    const interrupting = executor.interruptRunningSteps('phi-1', { actor })
    // Release the in-flight launch so PlanExecutor finishes scheduling and processes interruption.
    releaseInFlightLaunch()
    await Promise.all([startPromise, interrupting])
    // Stop already-running children via stopAll, matching kernel worker session.abort/closeAll.
    registry.stopAll({ actor })
    await new Promise((resolve) => setTimeout(resolve, 15))

    assert.equal(finished.size, 2)
    for (const snap of finished.values()) {
      assert.equal(snap.state, 'cancelled')
      assert.equal(snap.cancelActor, actor)
    }
  }
})

test('EngineStepRunner signal abort and unattributed stop never attribute cancellation to user', async () => {
  const registry = new AgentRunRegistry()
  const completions = createAgentRunCompletions()
  let settled!: AgentRunSnapshot
  registry.subscribe({
    onFinish: (snap) => {
      settled = snap
      completions.deliver('runtime-1', snap)
    }
  })

  const runner = createEngineStepRunner({
    completions,
    resolveRuntimeSessionId: () => 'runtime-1',
    engine: {
      agentRuns: {
        start: async (startParams) => {
          const handle = registry.launch({
            agent: startParams.agent ?? 'PlanStep',
            planStep: true,
            origin: 'host',
            background: true,
            task: startParams.task,
            runner: async ({ signal }) =>
              await new Promise((_, reject) => {
                signal?.addEventListener(
                  'abort',
                  () => reject(new AgentCancelledError('PlanStep')),
                  { once: true }
                )
              })
          })
          return { runId: handle.id }
        },
        stop: async (stopParams) => controlAgentRun(registry, 'stop', stopParams)
      }
    }
  })

  const ac = new AbortController()
  const handle = await runner.start({
    sessionId: 'phi-1',
    agent: 'PlanStep',
    task: 'Inspect inputs',
    signal: ac.signal
  })
  ac.abort()
  const outcome = await handle.done
  assert.equal(outcome.ok, false)
  assert.equal(settled.state, 'cancelled')
  assert.equal(settled.cancelActor, undefined)
})

test('PlanExecutor.replaceRemainingSteps (replan) cancels affected running steps without attributing to user', async () => {
  const registry = new AgentRunRegistry()
  const completions = createAgentRunCompletions()
  const finished = new Map<string, AgentRunSnapshot>()
  const resolvers = new Map<string, (text: string) => void>()

  registry.subscribe({
    onFinish: (snap) => {
      finished.set(snap.id, snap)
      completions.deliver('runtime-1', snap)
    }
  })

  const runner = createEngineStepRunner({
    completions,
    resolveRuntimeSessionId: () => 'runtime-1',
    engine: {
      agentRuns: {
        start: async (startParams) => {
          const handle = registry.launch({
            agent: startParams.agent ?? 'PlanStep',
            planStep: true,
            origin: 'host',
            background: true,
            task: startParams.task,
            runner: async ({ runId, signal }) =>
              await new Promise((resolve, reject) => {
                if (signal?.aborted) {
                  reject(new AgentCancelledError('PlanStep'))
                  return
                }
                if (runId) {
                  resolvers.set(runId, (text) => resolve({ text, toolCalls: 1 }))
                }
                signal?.addEventListener(
                  'abort',
                  () => {
                    if (runId) resolvers.delete(runId)
                    reject(new AgentCancelledError('PlanStep'))
                  },
                  { once: true }
                )
              })
          })
          return { runId: handle.id }
        },
        stop: async (stopParams) => controlAgentRun(registry, 'stop', stopParams)
      }
    }
  })

  const executor = createPlanExecutor({
    runner,
    store: { write: () => undefined },
    events: { emit: () => undefined },
    clock: () => '2026-12-06T00:00:00.000Z',
    ids: () => 'plan-replan-attr',
    maxConcurrent: 2
  })

  const initial: PlanSpec = {
    version: 2,
    goal: 'Replan test',
    steps: [
      {
        id: 'fail',
        title: 'Step Fail',
        instructions: 'Step Fail',
        acceptance: 'done',
        dependsOn: [],
        agent: 'PlanInspect'
      },
      {
        id: 'old-read',
        title: 'Old Read',
        instructions: 'Old Read',
        acceptance: 'done',
        dependsOn: [],
        agent: 'PlanInspect'
      }
    ]
  }

  await executor.start(initial, 'phi-1')
  await new Promise((resolve) => setTimeout(resolve, 15))
  // Pause the plan so replan is allowed while old-read is still running.
  await executor.pause('plan-replan-attr')

  const failRunId = executor.get('plan-replan-attr')?.steps['fail']?.agentRunId
  const oldReadRunId = executor.get('plan-replan-attr')?.steps['old-read']?.agentRunId
  assert.ok(failRunId)
  assert.ok(oldReadRunId)

  const replacement: PlanSpec = {
    version: 2,
    goal: 'Replan test',
    steps: [
      {
        id: 'fail',
        title: 'Step Fail',
        instructions: 'Step Fail',
        acceptance: 'done',
        dependsOn: [],
        agent: 'PlanInspect'
      },
      {
        id: 'new-step',
        title: 'New Step',
        instructions: 'New Step',
        acceptance: 'done',
        dependsOn: ['fail']
      }
    ]
  }
  const replacing = executor.replaceRemainingSteps('plan-replan-attr', replacement)
  // Resolve the preserved parallel step so replacement completes cleanly.
  resolvers.get(failRunId)?.(
    '<phi_agent_result>{"status":"completed","missingInputs":[]}</phi_agent_result>\ndone'
  )
  await replacing
  const cancelledOldRead = finished.get(oldReadRunId)
  assert.ok(cancelledOldRead)
  assert.equal(cancelledOldRead.state, 'cancelled')
  assert.equal(cancelledOldRead.cancelActor, undefined)
})
