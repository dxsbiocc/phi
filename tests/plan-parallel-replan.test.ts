import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { parseAgentReport, type AgentReport } from '../src/main/agent/agents/report'
import {
  agentRunCompletions,
  type AgentRunCompletion
} from '../src/main/agent/plan/execution/agent-run-completions'
import {
  createPlanExecutor,
  type PlanExecutor
} from '../src/main/agent/plan/execution/plan-executor'
import type {
  StepOutcome,
  StepRunner,
  StepRunnerStartInput
} from '../src/main/agent/plan/execution/step-runner'
import {
  PlanRunTransitionError,
  analyzeReplanParallelImpact,
  createPlanRunState,
  reducePlanRun
} from '../src/main/agent/plan/model/plan-run-state'
import { createPlanRunService } from '../src/main/agent/plan/plan-run-service'
import { replanPrompt } from '../src/main/agent/plan/replan-prompt'
import { KernelPlanCoordinator } from '../src/kernel/plans/coordinator'
import type { KernelProtocolCore } from '../src/kernel/protocol'
import type { JsonValue } from '../src/shared/kernel-protocol'
import type { PlanRunState, PlanSpec, PlanStep } from '../src/shared/planRunTypes'

const BASE_TIME = '2026-10-23T00:00:00.000Z'
const at = (seconds: number): string =>
  new Date(Date.parse(BASE_TIME) + seconds * 1_000).toISOString()

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function step(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: `Step ${id}`,
    instructions: `Do ${id}`,
    acceptance: `Verify ${id}`,
    dependsOn: [],
    agent: 'PlanInspect',
    ...overrides
  }
}

function spec(steps: PlanStep[], goal = 'Parallel plan goal'): PlanSpec {
  return { version: 2, goal, steps }
}

function completed(text = 'done'): AgentReport {
  return parseAgentReport(
    `<phi_agent_result>{"status":"completed","missingInputs":[]}</phi_agent_result>\n${text}`
  )
}

interface FakeRun {
  runId: string
  input: StepRunnerStartInput
  result: Deferred<StepOutcome>
}

class FakeRunner implements StepRunner {
  readonly runs: FakeRun[] = []
  readonly stopped: Array<{ sessionId: string; runId: string }> = []
  stopError?: Error

  async start(input: StepRunnerStartInput): Promise<{ runId: string; done: Promise<StepOutcome> }> {
    const result = deferred<StepOutcome>()
    const run = { runId: `agent-${this.runs.length + 1}`, input, result }
    this.runs.push(run)
    return { runId: run.runId, done: result.promise }
  }

  stop(sessionId: string, runId: string): void {
    this.stopped.push({ sessionId, runId })
    if (this.stopError) throw this.stopError
  }
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (check()) return
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  assert.fail('condition was not reached')
}

function makeExecutor(runner: FakeRunner, maxConcurrent = 4): PlanExecutor {
  let tick = 0
  let id = 0
  return createPlanExecutor({
    runner,
    store: { write: () => undefined },
    events: { emit: () => undefined },
    clock: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
    ids: () => `plan-${++id}`,
    maxConcurrent
  })
}

function pausedWithParallelRunningState(): PlanRunState {
  const initialSpec = spec([
    step('done-step'),
    step('failed-step'),
    step('keep-running'),
    step('remove-running'),
    step('modify-running'),
    step('pending-step')
  ])
  let state = createPlanRunState({
    id: 'run-1',
    sessionId: 'session-1',
    spec: initialSpec,
    now: BASE_TIME
  })
  state = reducePlanRun(state, {
    type: 'step_launched',
    stepId: 'done-step',
    agentRunId: 'agent-done',
    at: at(1)
  })
  state = reducePlanRun(state, {
    type: 'step_succeeded',
    stepId: 'done-step',
    report: { status: 'completed', text: 'finished', missingInputs: [] },
    at: at(2)
  })
  for (const id of ['keep-running', 'remove-running', 'modify-running']) {
    state = reducePlanRun(state, {
      type: 'step_launched',
      stepId: id,
      agentRunId: `agent-${id}`,
      at: at(3)
    })
  }
  state = reducePlanRun(state, {
    type: 'step_launched',
    stepId: 'failed-step',
    agentRunId: 'agent-fail-1',
    at: at(4)
  })
  state = reducePlanRun(state, {
    type: 'step_needs_input',
    stepId: 'failed-step',
    report: { status: 'blocked', text: 'Need input', missingInputs: ['token'] },
    at: at(5)
  })
  return state
}

test('analyzeReplanParallelImpact classifies preserved vs affected running steps', () => {
  const state = pausedWithParallelRunningState()
  const nextSpec = spec([
    step('done-step'),
    step('failed-step'),
    step('keep-running'),
    step('modify-running', { instructions: 'Revised instructions' }),
    step('new-step', { dependsOn: ['keep-running'] })
  ])

  const impact = analyzeReplanParallelImpact(state, nextSpec)
  assert.deepEqual(impact, {
    preservedRunningSteps: [{ id: 'keep-running', title: 'Step keep-running' }],
    lockedStepIds: ['done-step', 'failed-step'],
    affectedRunningSteps: [
      { id: 'remove-running', title: 'Step remove-running' },
      { id: 'modify-running', title: 'Step modify-running' }
    ]
  })
})

test('reducePlanRun preserves verbatim running steps and resets modified running steps', () => {
  const state = pausedWithParallelRunningState()
  const nextSpec = spec([
    step('done-step'),
    step('failed-step'),
    step('keep-running'),
    step('modify-running', { instructions: 'Revised instructions' }),
    step('new-step', { dependsOn: ['keep-running'] })
  ])

  const replaced = reducePlanRun(state, {
    type: 'replace_remaining_steps',
    spec: nextSpec,
    at: at(10)
  })
  assert.equal(replaced.status, 'running')
  assert.equal(replaced.replans, 1)
  assert.equal(replaced.steps['done-step']?.status, 'done')
  assert.equal(replaced.steps['failed-step']?.status, 'skipped')
  assert.deepEqual(replaced.steps['keep-running'], state.steps['keep-running'])
  assert.equal(replaced.steps['remove-running'], undefined)
  assert.deepEqual(replaced.steps['modify-running'], { status: 'pending', attempts: 0 })
  assert.deepEqual(replaced.steps['new-step'], { status: 'pending', attempts: 0 })
})

test('validateReplacement protects non-running started steps and rejects launching or unknown steps', () => {
  const state = pausedWithParallelRunningState()
  assert.throws(
    () =>
      reducePlanRun(state, {
        type: 'replace_remaining_steps',
        spec: spec([step('done-step', { title: 'Altered' }), step('failed-step')]),
        at: at(10)
      }),
    (error: unknown) =>
      error instanceof PlanRunTransitionError &&
      error.code === 'INVALID_REPLACEMENT' &&
      /cannot modify started step "done-step"/u.test(error.message)
  )

  let launchingState = createPlanRunState({
    id: 'run-2',
    sessionId: 'session-1',
    spec: spec([step('a'), step('b')]),
    now: BASE_TIME
  })
  launchingState = reducePlanRun(launchingState, {
    type: 'step_launch_requested',
    stepId: 'a',
    requestId: 'req-a',
    at: at(1)
  })
  launchingState = reducePlanRun(launchingState, { type: 'pause', at: at(2) })
  assert.throws(
    () =>
      reducePlanRun(launchingState, {
        type: 'replace_remaining_steps',
        spec: launchingState.spec,
        at: at(3)
      }),
    (error: unknown) =>
      error instanceof PlanRunTransitionError && error.code === 'INVALID_REPLACEMENT'
  )

  const unknownState = reducePlanRun(launchingState, {
    type: 'step_launch_unknown',
    stepId: 'a',
    requestId: 'req-a',
    at: at(3)
  })
  assert.throws(
    () =>
      reducePlanRun(unknownState, {
        type: 'replace_remaining_steps',
        spec: unknownState.spec,
        at: at(4)
      }),
    /An unknown remote launch must be reconciled before replanning\./u
  )
})

test('executor dry-runs validation before stopping any live parallel step', async () => {
  const runner = new FakeRunner()
  const executor = makeExecutor(runner)
  await executor.start(spec([step('fail'), step('keep'), step('drop')]), 'session-1')
  assert.equal(runner.runs.length, 3)

  runner.runs[0]!.result.resolve({
    ok: true,
    report: { status: 'blocked', text: 'blocked', missingInputs: ['key'], structured: true }
  })
  await waitFor(() => executor.get('plan-1')?.status === 'paused')

  const invalidSpec = spec([step('fail', { title: 'Modified failed step' }), step('keep')])
  await assert.rejects(
    executor.replaceRemainingSteps('plan-1', invalidSpec),
    /cannot modify started step "fail"/u
  )
  assert.deepEqual(runner.stopped, [])
  assert.equal(runner.runs[1]!.input.signal.aborted, false)
  assert.equal(runner.runs[2]!.input.signal.aborted, false)
})

for (const stopFailed of [false, true]) {
  test(`approved replan waits for both old readers after ${stopFailed ? 'stop rejection' : 'request-only acknowledgement'}`, async () => {
    const runner = new FakeRunner()
    if (stopFailed) runner.stopError = new Error('Worker disconnected')
    const executor = makeExecutor(runner)
    await executor.start(spec([step('fail'), step('old-a'), step('old-b')]), 'session-1')
    const [failure, first, second] = runner.runs
    failure.result.resolve({
      ok: true,
      report: { status: 'blocked', text: 'blocked', missingInputs: ['key'], structured: true }
    })
    await waitFor(() => executor.get('plan-1')?.status === 'paused')

    let replacementApplied = false
    const replacement = executor
      .replaceRemainingSteps(
        'plan-1',
        spec([step('fail'), step('writer', { agent: 'PlanStep', writes: ['output.txt'] })])
      )
      .then((state) => {
        replacementApplied = true
        return state
      })
    await waitFor(() => runner.stopped.length === 2)
    assert.equal(executor.get('plan-1')?.steps['old-a']?.agentRunId, first.runId)
    assert.equal(executor.get('plan-1')?.steps['old-b']?.agentRunId, second.runId)
    assert.equal(runner.runs.length, 3, 'the approved writer must not launch early')
    await assert.rejects(
      executor.start(spec([step('competing')]), 'session-1'),
      /previous plan|confirm/i
    )
    assert.equal((await executor.start(spec([step('independent')]), 'session-2')).status, 'running')

    first.result.resolve({ ok: false, cancelled: true, error: 'cancelled' })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(replacementApplied, false)
    assert.equal(runner.runs.length, 4, 'one confirmed terminal is not enough')
    second.result.resolve({ ok: true, report: completed('Old result arrived after cancellation') })
    const applied = await replacement
    assert.equal(applied.replans, 1)
    assert.equal(applied.steps['old-a'], undefined)
    assert.equal(applied.steps['old-b'], undefined)
    assert.equal(applied.steps.writer?.status, 'running')
    assert.match(runner.runs.at(-1)!.input.task, /Step writer/u)
  })
}

test('Stop supersedes a replacement whose approval record is still being written', async () => {
  const runner = new FakeRunner()
  const persisting = deferred<void>()
  const persisted = deferred<void>()
  const executor = createPlanExecutor({
    runner,
    store: {
      async write(state) {
        if (!state.approvedReplacement) return
        persisting.resolve()
        await persisted.promise
      }
    },
    events: { emit: () => undefined },
    clock: () => BASE_TIME,
    ids: () => 'plan-1'
  })
  await executor.start(spec([step('fail'), step('old')]), 'session-1')
  runner.runs[0]!.result.resolve({
    ok: true,
    report: { status: 'blocked', text: 'blocked', missingInputs: ['key'], structured: true }
  })
  await waitFor(() => executor.get('plan-1')?.status === 'paused')
  const rejected = assert.rejects(
    executor.replaceRemainingSteps(
      'plan-1',
      spec([step('fail'), step('writer', { agent: 'PlanStep' })])
    ),
    /stop superseded/i
  )
  await persisting.promise
  const stopping = executor.stop('plan-1')
  persisted.resolve()
  await rejected
  assert.equal((await stopping).stopRequested, true)
  assert.equal(runner.runs.length, 2)
  assert.equal(runner.stopped.length, 1)
  runner.runs[1]!.result.resolve({ ok: false, cancelled: true, error: 'cancelled' })
  await waitFor(() => executor.get('plan-1')?.status === 'stopped')
  assert.equal(executor.get('plan-1')?.replans, 0)
  assert.equal(runner.runs.length, 2)
})

test('executor preserves unaffected running steps and stops only removed or modified ones', async () => {
  const runner = new FakeRunner()
  const executor = makeExecutor(runner)
  await executor.start(spec([step('fail'), step('keep'), step('drop'), step('edit')]), 'session-1')
  assert.equal(runner.runs.length, 4)

  const [failRun, keepRun, dropRun, editRun] = runner.runs
  failRun!.result.resolve({
    ok: true,
    report: { status: 'blocked', text: 'blocked', missingInputs: ['key'], structured: true }
  })
  await waitFor(() => executor.get('plan-1')?.status === 'paused')

  const nextSpec = spec([
    step('fail'),
    step('keep'),
    step('edit', { instructions: 'Updated edit instructions' }),
    step('after-keep', { dependsOn: ['keep'] })
  ])
  const replacing = executor.replaceRemainingSteps('plan-1', nextSpec)
  await waitFor(() => runner.stopped.length === 2)
  assert.equal(runner.runs.length, 4)
  dropRun!.result.resolve({ ok: false, cancelled: true, error: 'aborted' })
  editRun!.result.resolve({ ok: false, error: 'stale failure' })
  await waitFor(() => executor.get('plan-1')?.steps.edit?.status === 'cancelled')
  assert.equal(runner.runs.length, 4, 'the unaffected reader must also finish')
  keepRun!.result.resolve({ ok: true, report: completed('keep ok') })
  const replaced = await replacing
  assert.equal(replaced.status, 'running')
  assert.equal(replaced.steps.keep?.status, 'done')
  assert.match(replaced.steps.keep?.report?.text ?? '', /keep ok/u)
  assert.equal(replaced.steps.keep?.agentRunId, keepRun!.runId)
  assert.equal(replaced.steps.drop, undefined)
  assert.equal(replaced.steps.edit?.status, 'running')
  assert.notEqual(replaced.steps.edit?.agentRunId, editRun!.runId)
  assert.equal(keepRun!.input.signal.aborted, false)
  assert.equal(dropRun!.input.signal.aborted, true)
  assert.equal(editRun!.input.signal.aborted, true)
  assert.deepEqual(runner.stopped, [
    { sessionId: 'session-1', runId: dropRun!.runId },
    { sessionId: 'session-1', runId: editRun!.runId }
  ])

  const relaunchedEditRun = runner.runs[4]!
  assert.match(relaunchedEditRun.input.task, /Updated edit instructions/u)

  // The discarded old failure did not affect the new edited step.
  assert.equal(executor.get('plan-1')?.status, 'running')
  assert.equal(executor.get('plan-1')?.steps.edit?.status, 'running')

  const afterKeepRun = runner.runs[5]!
  assert.match(afterKeepRun.input.task, /Step after-keep/u)

  relaunchedEditRun.result.resolve({ ok: true, report: completed('edit ok') })
  afterKeepRun.result.resolve({ ok: true, report: completed('after keep ok') })
  await waitFor(() => executor.get('plan-1')?.status === 'completed')
})

test('executor respects a running step that finished before replan approval', async () => {
  const runner = new FakeRunner()
  const executor = makeExecutor(runner)
  await executor.start(spec([step('fail'), step('racer')]), 'session-1')
  const [failRun, racerRun] = runner.runs
  failRun!.result.resolve({
    ok: true,
    report: { status: 'blocked', text: 'blocked', missingInputs: ['key'], structured: true }
  })
  await waitFor(() => executor.get('plan-1')?.status === 'paused')

  racerRun!.result.resolve({ ok: true, report: completed('finished while reviewing') })
  await waitFor(() => executor.get('plan-1')?.steps.racer?.status === 'done')

  await assert.rejects(
    executor.replaceRemainingSteps(
      'plan-1',
      spec([step('fail'), step('racer', { instructions: 'changed' })])
    ),
    /cannot modify started step "racer"/u
  )
  assert.deepEqual(runner.stopped, [])

  const preserved = await executor.replaceRemainingSteps(
    'plan-1',
    spec([step('fail'), step('racer'), step('next', { dependsOn: ['racer'] })])
  )
  assert.equal(preserved.steps.racer?.status, 'done')
  assert.equal(preserved.steps.next?.status, 'running')
  assert.deepEqual(runner.stopped, [])
})

test('service allows replanning with parallel running steps, exposes previewReplanImpact and hasUnfinishedPlan', async () => {
  const states = new Map<string, PlanRunState>()
  const waiters = new Map<string, (value: AgentRunCompletion) => void>()
  const stopped: string[] = []
  let seq = 0

  const service = createPlanRunService({
    engine: {
      agentRuns: {
        start: async () => ({ runId: `agent-${++seq}` }),
        stop: async ({ runId }) => {
          stopped.push(runId)
        }
      }
    },
    completions: {
      expect: (_runtimeSessionId, runId) =>
        new Promise((resolve) => {
          waiters.set(runId, resolve)
        }),
      deliver: () => false,
      abandonSession: () => undefined
    },
    resolveRuntimeSessionId: () => 'runtime-1',
    enterReplanMode: async () => undefined,
    exitReplanMode: async () => true,
    store: {
      write: (state) => {
        states.set(state.id, state)
      },
      read: (_sessionId, runId) => states.get(runId) ?? null,
      list: () => [...states.values()],
      listUnfinished: () =>
        [...states.values()].filter((s) => s.status === 'running' || s.status === 'paused')
    },
    timeline: { append: (_sessionId, event) => event, broadcast: () => undefined },
    continueConversation: () => undefined,
    logError: (error) => assert.fail(String(error)),
    clock: () => BASE_TIME,
    ids: () => 'plan-svc'
  })

  assert.equal(service.hasUnfinishedPlan('phi-1'), false)
  await service.startFromApprovedPlan('phi-1', spec([step('fail'), step('keep'), step('drop')]))
  assert.equal(service.hasUnfinishedPlan('phi-1'), true)

  waiters.get('agent-1')!({
    id: 'agent-1',
    state: 'done',
    report:
      '<phi_agent_result>{"status":"blocked","missingInputs":["dataset"]}</phi_agent_result>\nNeed dataset'
  })
  await waitFor(() => states.get('plan-svc')?.status === 'paused')
  assert.equal(service.hasUnfinishedPlan('phi-1'), true)

  const request = await service.requestReplan('phi-1', 'plan-svc')
  assert.match(request.prompt, /keep, drop/u)
  assert.match(request.prompt, /keep it verbatim/u)
  assert.match(request.prompt, /confirm before stopping/u)

  const proposed = spec([step('fail'), step('keep'), step('replacement')])
  const validation = await service.validateReplanProposal('phi-1', request.requestId, proposed)
  assert.equal(validation.ok, true)

  const impact = await service.previewReplanImpact('phi-1', request.requestId, proposed)
  assert.deepEqual(impact, {
    preservedRunningSteps: [{ id: 'keep', title: 'Step keep' }],
    lockedStepIds: ['fail'],
    affectedRunningSteps: [{ id: 'drop', title: 'Step drop' }]
  })
  assert.equal(await service.previewReplanImpact('phi-1', 'wrong-id', proposed), null)

  const applying = service.applyApprovedReplan('phi-1', 'runtime-1', request.requestId, proposed)
  await waitFor(() => stopped.includes('agent-3'))
  waiters.get('agent-3')!({ id: 'agent-3', state: 'cancelled' })
  waiters.get('agent-2')!({ id: 'agent-2', state: 'done', report: 'Retained reader result' })
  const applied = await applying
  assert.equal(applied.steps.keep?.status, 'done')
  assert.equal(applied.steps.drop, undefined)
  assert.equal(applied.steps.replacement?.status, 'running')
  assert.deepEqual([...new Set(stopped)], ['agent-3'])

  const stoppedRun = await service.stop('phi-1', 'plan-svc')
  assert.equal(stoppedRun.status, 'paused')
  waiters.get(applied.steps.replacement!.agentRunId!)!({
    id: applied.steps.replacement!.agentRunId!,
    state: 'cancelled'
  })
  await waitFor(() => states.get('plan-svc')?.status === 'stopped')
  assert.equal(service.hasUnfinishedPlan('phi-1'), false)
})

test('service blocks requestReplan when a step is launching or unknown and previewReplanImpact returns null without running steps', async () => {
  let launching = createPlanRunState({
    id: 'plan-launch',
    sessionId: 'phi-1',
    spec: spec([step('a')]),
    now: BASE_TIME
  })
  launching = reducePlanRun(launching, {
    type: 'step_launch_requested',
    stepId: 'a',
    requestId: 'req-1',
    at: at(1)
  })
  launching = reducePlanRun(launching, { type: 'pause', at: at(2) })

  let pausedOnly = createPlanRunState({
    id: 'plan-paused',
    sessionId: 'phi-1',
    spec: spec([step('a'), step('b')]),
    now: BASE_TIME
  })
  pausedOnly = reducePlanRun(pausedOnly, { type: 'pause', at: at(1) })

  const states = new Map<string, PlanRunState>([
    ['plan-launch', launching],
    ['plan-paused', pausedOnly]
  ])
  const service = createPlanRunService({
    engine: {
      agentRuns: {
        start: async () => ({ runId: 'agent-1' }),
        stop: async () => undefined
      }
    },
    resolveRuntimeSessionId: () => 'runtime-1',
    enterReplanMode: async () => undefined,
    exitReplanMode: async () => true,
    store: {
      write: (state) => {
        states.set(state.id, state)
      },
      read: (_sessionId, runId) => states.get(runId) ?? null,
      list: () => [...states.values()],
      listUnfinished: () => [...states.values()]
    },
    timeline: { append: (_sessionId, event) => event, broadcast: () => undefined },
    continueConversation: () => undefined,
    logError: (error) => assert.fail(String(error)),
    clock: () => at(5)
  })

  await assert.rejects(
    service.requestReplan('phi-1', 'plan-launch'),
    /The plan must be fully paused before replanning\./u
  )

  const request = await service.requestReplan('phi-1', 'plan-paused')
  assert.doesNotMatch(request.prompt, /Parallel step\(s\) currently still running/u)
  assert.equal(await service.previewReplanImpact('phi-1', request.requestId, pausedOnly.spec), null)
})

test('replanPrompt switches guidance based on whether running parallel steps exist', () => {
  const withRunning = pausedWithParallelRunningState()
  const runningText = replanPrompt(withRunning)
  assert.match(runningText, /keep-running, remove-running, modify-running/u)
  assert.match(runningText, /keep it verbatim/u)
  assert.match(runningText, /confirm before stopping them/u)

  const withoutRunning = reducePlanRun(
    createPlanRunState({
      id: 'run-paused',
      sessionId: 'session-1',
      spec: spec([step('a'), step('b')]),
      now: BASE_TIME
    }),
    { type: 'pause', at: at(1) }
  )
  const quietText = replanPrompt(withoutRunning)
  assert.match(quietText, /Only pending, never-started steps may change/u)
  assert.doesNotMatch(quietText, /Parallel step\(s\) currently still running/u)
})

test('KernelPlanCoordinator exposes hasUnfinishedPlan, previewReplanImpact, and broadcasts fullState for actionable non-research pauses', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-parallel-replan-coord-'))
  const sessionId = 'coord-session'
  const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = []
  let seq = 0
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async (method) => {
      if (method === 'agentRun.start') return { runId: `child-${++seq}` }
      if (method === 'agentRun.stop') return { ok: true }
      if (method === 'session.plan.enter') return { enabled: true }
      if (method === 'session.plan.cancel') return true
      throw new Error(`Unexpected worker method: ${method}`)
    },
    () => undefined
  )
  coordinator.bind({
    emitEvent: (type: string, payload: JsonValue) => {
      broadcasts.push({ type, payload: payload as unknown as Record<string, unknown> })
      return undefined
    }
  } as unknown as KernelProtocolCore)

  try {
    await coordinator.openSession(sessionId)
    assert.equal(coordinator.hasUnfinishedPlan(sessionId), false)

    const started = await coordinator.approved(sessionId, spec([step('a'), step('b')]))
    assert.equal(coordinator.hasUnfinishedPlan(sessionId), true)
    assert.equal(
      broadcasts.some((entry) => 'fullState' in entry.payload),
      false
    )

    agentRunCompletions.deliver(sessionId, {
      id: 'child-1',
      state: 'done',
      report:
        '<phi_agent_result>{"status":"blocked","missingInputs":["metadata.csv"]}</phi_agent_result>\nNeed metadata.csv'
    })
    await waitFor(() =>
      broadcasts.some(
        (entry) =>
          'fullState' in entry.payload &&
          (entry.payload.fullState as PlanRunState).pause?.reason === 'needs_input'
      )
    )
    assert.equal(coordinator.hasUnfinishedPlan(sessionId), true)

    const request = await coordinator.replan(sessionId, started.id)
    const impact = await coordinator.previewReplanImpact(
      sessionId,
      request.requestId,
      spec([step('a'), step('c')])
    )
    assert.deepEqual(impact, {
      preservedRunningSteps: [],
      lockedStepIds: ['a'],
      affectedRunningSteps: [{ id: 'b', title: 'Step b' }]
    })

    await coordinator.stop(sessionId, started.id)
    agentRunCompletions.deliver(sessionId, { id: 'child-2', state: 'cancelled' })
    await waitFor(() => !coordinator.hasUnfinishedPlan(sessionId))
    assert.equal(coordinator.hasUnfinishedPlan(sessionId), false)
  } finally {
    agentRunCompletions.abandonSession(sessionId, 'test cleanup')
    rmSync(agentDir, { recursive: true, force: true })
  }
})
