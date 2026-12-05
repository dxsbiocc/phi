import assert from 'node:assert/strict'
import test from 'node:test'
import { kernelMethodResultSchemas } from '../src/shared/kernel-protocol/methods'

import type {
  PlanRunState,
  PlanSpec,
  PlanStep,
  PlanStepReportSummary
} from '../src/shared/planRunTypes'
import {
  PlanRunTransitionError,
  analyzeReplanParallelImpact,
  createPlanRunState,
  reducePlanRun,
  validatePlanRunState
} from '../src/main/agent/plan/model/plan-run-state'

const start = '2026-10-23T00:00:00.000Z'
const at = (seconds: number): string => new Date(Date.parse(start) + seconds * 1_000).toISOString()

function step(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: id,
    instructions: `do ${id}`,
    acceptance: `verify ${id}`,
    dependsOn: [],
    access: 'read',
    capabilities: overrides.access === 'write' ? ['read', 'compute', 'write'] : ['read', 'compute'],
    ...overrides
  }
}

function spec(steps: PlanStep[] = [step('a'), step('b', { dependsOn: ['a'] })]): PlanSpec {
  return { version: 1, goal: 'goal', steps }
}

function state(steps?: PlanStep[]): PlanRunState {
  return createPlanRunState({ id: 'run-1', sessionId: 'session-1', spec: spec(steps), now: start })
}

function report(
  status: PlanStepReportSummary['status'] = 'completed',
  missingInputs: string[] = []
): PlanStepReportSummary {
  return { status, text: `${status} report`, missingInputs }
}

function launch(current: PlanRunState, stepId: string, seconds: number): PlanRunState {
  return reducePlanRun(current, {
    type: 'step_launched',
    stepId,
    agentRunId: `agent-${stepId}-${seconds}`,
    at: at(seconds)
  })
}

function fail(current: PlanRunState, stepId: string, seconds: number): PlanRunState {
  return reducePlanRun(current, { type: 'step_failed', stepId, error: 'boom', at: at(seconds) })
}

function expectCode(action: () => unknown, code: PlanRunTransitionError['code']): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof PlanRunTransitionError)
    assert.equal(error.code, code)
    return true
  })
}

test('creates a cloned running state with pending steps', () => {
  const input = spec()
  const created = createPlanRunState({
    id: 'run-1',
    sessionId: 'session-1',
    spec: input,
    now: start
  })
  assert.equal(created.status, 'running')
  assert.equal(created.replans, 0)
  assert.deepEqual(created.steps, {
    a: { status: 'pending', attempts: 0 },
    b: { status: 'pending', attempts: 0 }
  })
  assert.notEqual(created.spec, input)
  assert.notEqual(created.spec.steps[0], input.steps[0])
})

test('launches and completes steps immutably, then seals the run', () => {
  const initial = state([step('a')])
  const running = launch(initial, 'a', 1)
  assert.equal(initial.steps.a.status, 'pending')
  assert.deepEqual(running.steps.a, {
    status: 'running',
    attempts: 1,
    agentRunId: 'agent-a-1',
    startedAt: at(1)
  })
  const completed = reducePlanRun(running, {
    type: 'step_succeeded',
    stepId: 'a',
    report: report(),
    at: at(2)
  })
  assert.equal(completed.status, 'completed')
  assert.equal(completed.steps.a.status, 'done')
  assert.equal(running.steps.a.status, 'running')
  expectCode(() => reducePlanRun(completed, { type: 'stop', at: at(3) }), 'RUN_FINISHED')
})

test('step_interrupted interrupts a running step without consuming an attempt', () => {
  const running = launch(state([step('a')]), 'a', 1)
  const interrupted = reducePlanRun(running, {
    type: 'step_interrupted',
    stepId: 'a',
    at: at(2)
  })
  assert.equal(interrupted.steps.a.status, 'interrupted')
  assert.equal(interrupted.steps.a.finishedAt, at(2))
  assert.equal(interrupted.steps.a.attempts, 1)
  assert.deepEqual(interrupted.pause, { reason: 'interrupted', stepId: 'a' })
  expectCode(
    () => reducePlanRun(state(), { type: 'step_interrupted', stepId: 'a', at: at(2) }),
    'INVALID_STEP_TRANSITION'
  )
})

test('an interrupted run still passes the kernel planRuns.list result schema', () => {
  const running = launch(state([step('a')]), 'a', 1)
  const interrupted = reducePlanRun(running, { type: 'step_interrupted', stepId: 'a', at: at(2) })
  assert.ok(interrupted.steps.a.lastSeenAt)
  const parsed = kernelMethodResultSchemas['planRuns.list'].safeParse([interrupted])
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
})

test('automatically retries once, pauses after a second failure, and accepts manual retry', () => {
  const firstFailure = fail(launch(state(), 'a', 1), 'a', 2)
  assert.equal(firstFailure.status, 'running')
  assert.equal(firstFailure.steps.a.status, 'pending')
  assert.equal(firstFailure.steps.a.attempts, 1)

  const secondFailure = fail(launch(firstFailure, 'a', 3), 'a', 4)
  assert.equal(secondFailure.status, 'paused')
  assert.deepEqual(secondFailure.pause, { reason: 'step_failed', stepId: 'a' })
  assert.equal(secondFailure.steps.a.status, 'failed')
  expectCode(
    () => reducePlanRun(secondFailure, { type: 'resume', at: at(5) }),
    'INVALID_RUN_STATUS'
  )

  const retried = reducePlanRun(secondFailure, { type: 'retry_step', stepId: 'a', at: at(6) })
  assert.equal(retried.status, 'running')
  assert.equal(retried.steps.a.status, 'pending')
  assert.equal(retried.steps.a.attempts, 2)
  assert.equal(retried.steps.a.error, undefined)
})

test('missing inputs pause immediately without automatic retry', () => {
  const paused = reducePlanRun(launch(state(), 'a', 1), {
    type: 'step_needs_input',
    stepId: 'a',
    report: report('blocked', ['dataset']),
    at: at(2)
  })
  assert.equal(paused.steps.a.attempts, 1)
  assert.equal(paused.steps.a.status, 'failed')
  assert.deepEqual(paused.pause, { reason: 'needs_input', stepId: 'a' })
})

test('pause, resume, skip, retry, and stop enforce transitions', () => {
  const paused = reducePlanRun(state(), { type: 'pause', at: at(1) })
  assert.equal(reducePlanRun(paused, { type: 'resume', at: at(2) }).status, 'running')
  expectCode(
    () => reducePlanRun(paused, { type: 'retry_step', stepId: 'a', at: at(2) }),
    'INVALID_STEP_TRANSITION'
  )
  const running = launch(state(), 'a', 1)
  expectCode(
    () => reducePlanRun(running, { type: 'skip_step', stepId: 'a', at: at(2) }),
    'INVALID_STEP_TRANSITION'
  )
  const stopped = reducePlanRun(running, { type: 'stop', at: at(2) })
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.steps.a.status, 'cancelled')
  assert.equal(stopped.steps.b.status, 'pending')
})

test('skip satisfies completion and resolves a failure pause', () => {
  let current = fail(launch(state([step('a')]), 'a', 1), 'a', 2)
  current = fail(launch(current, 'a', 3), 'a', 4)
  const skipped = reducePlanRun(current, { type: 'skip_step', stepId: 'a', at: at(5) })
  assert.equal(skipped.steps.a.status, 'skipped')
  assert.equal(skipped.status, 'completed')
  assert.equal(skipped.pause, undefined)
})

test('step_interrupted can settle a launching step without consuming its attempt', () => {
  const launching = reducePlanRun(state([step('a')]), {
    type: 'step_launch_requested',
    stepId: 'a',
    requestId: 'request-a',
    at: at(1)
  })
  assert.equal(launching.steps.a.status, 'launching')
  assert.equal(launching.steps.a.attempts, 1)

  const interrupted = reducePlanRun(launching, {
    type: 'step_interrupted',
    stepId: 'a',
    at: at(2)
  })
  assert.equal(interrupted.steps.a.status, 'interrupted')
  assert.equal(interrupted.steps.a.attempts, 1)
  assert.equal(interrupted.steps.a.requestId, 'request-a')
  assert.deepEqual(interrupted.pause, { reason: 'interrupted', stepId: 'a' })
})

test('step_launched preserves startedAt from step_launch_requested so duration does not reset', () => {
  const launching = reducePlanRun(state([step('a')]), {
    type: 'step_launch_requested',
    stepId: 'a',
    requestId: 'request-a',
    at: at(1)
  })
  assert.equal(launching.steps.a.status, 'launching')
  assert.equal(launching.steps.a.startedAt, at(1))

  const running = reducePlanRun(launching, {
    type: 'step_launched',
    stepId: 'a',
    agentRunId: 'agent-a-1',
    at: at(5)
  })
  assert.equal(running.steps.a.status, 'running')
  assert.equal(running.steps.a.attempts, 1)
  assert.equal(running.steps.a.startedAt, at(1))
  assert.equal(running.updatedAt, at(5))
})

test('restart recovery interrupts running steps and pauses the run', () => {
  const running = launch(state(), 'a', 1)
  const recovered = reducePlanRun(running, { type: 'recover_after_restart', at: at(2) })
  assert.equal(recovered.status, 'paused')
  assert.equal(recovered.steps.a.status, 'interrupted')
  assert.equal(recovered.steps.b.status, 'pending')
  assert.deepEqual(recovered.pause, { reason: 'interrupted', stepId: 'a' })
  assert.equal(running.steps.a.status, 'running')
})

test('restart recovery stops an interrupted step at the last persisted alive time', () => {
  const running = launch(state([step('a')]), 'a', 1)
  const lastAlive = at(5)
  const reopened = at(12 * 60 * 60)
  const recovered = reducePlanRun(
    { ...running, updatedAt: lastAlive },
    { type: 'recover_after_restart', at: reopened }
  )
  assert.equal(recovered.steps.a.status, 'interrupted')
  assert.equal(recovered.steps.a.finishedAt, lastAlive)
  assert.equal(recovered.steps.a.lastSeenAt, lastAlive)
  assert.equal(recovered.updatedAt, reopened)
  assert.equal(
    Date.parse(recovered.steps.a.finishedAt!) - Date.parse(recovered.steps.a.startedAt!),
    4_000
  )
})

test('restart recovery clamps last alive between the step start and recovery time', () => {
  const running = launch(state([step('a')]), 'a', 10)
  const early = reducePlanRun(
    { ...running, updatedAt: at(5) },
    { type: 'recover_after_restart', at: at(20) }
  )
  assert.equal(early.steps.a.finishedAt, at(10))

  const late = reducePlanRun(
    { ...running, updatedAt: at(500) },
    { type: 'recover_after_restart', at: at(20) }
  )
  assert.equal(late.steps.a.finishedAt, at(20))

  const futureStart = launch(state([step('a')]), 'a', 500)
  const afterStart = reducePlanRun(futureStart, { type: 'recover_after_restart', at: at(20) })
  assert.equal(afterStart.steps.a.finishedAt, at(20))
})

test('quiescent launch release keeps the last alive time, not the release time', () => {
  const launching = reducePlanRun(state([step('a')]), {
    type: 'step_launch_requested',
    stepId: 'a',
    requestId: 'request-1',
    at: at(1)
  })
  const recovered = reducePlanRun(
    { ...launching, updatedAt: at(5) },
    { type: 'recover_after_restart', at: at(1_000) }
  )
  assert.equal(recovered.steps.a.status, 'unknown')
  assert.equal(recovered.steps.a.lastSeenAt, at(5))

  const quiescent = reducePlanRun(recovered, {
    type: 'step_launch_quiescent',
    stepId: 'a',
    requestId: 'request-1',
    at: at(10_000)
  })
  assert.equal(quiescent.steps.a.status, 'interrupted')
  assert.equal(quiescent.steps.a.finishedAt, at(5))
  assert.equal(quiescent.updatedAt, at(10_000))
})

test('an already unknown step keeps the time it was last seen across recovery', () => {
  const launching = reducePlanRun(state([step('a')]), {
    type: 'step_launch_requested',
    stepId: 'a',
    requestId: 'request-1',
    at: at(1)
  })
  const unknown = reducePlanRun(launching, {
    type: 'step_launch_unknown',
    stepId: 'a',
    requestId: 'request-1',
    at: at(5)
  })
  assert.equal(unknown.steps.a.lastSeenAt, at(5))

  const recovered = reducePlanRun(unknown, {
    type: 'recover_after_restart',
    at: at(1_000)
  })
  assert.equal(recovered.steps.a.lastSeenAt, at(5))
  const quiescent = reducePlanRun(recovered, {
    type: 'step_launch_quiescent',
    stepId: 'a',
    requestId: 'request-1',
    at: at(10_000)
  })
  assert.equal(quiescent.steps.a.finishedAt, at(5))
})

test('restart recovery stays paused until every interrupted step is retried', () => {
  const initial = state([step('a'), step('b')])
  const running = launch(launch(initial, 'a', 1), 'b', 2)
  const recovered = reducePlanRun(running, { type: 'recover_after_restart', at: at(3) })
  assert.deepEqual(recovered.pause, { reason: 'interrupted', stepId: 'a' })

  const retriedA = reducePlanRun(recovered, { type: 'retry_step', stepId: 'a', at: at(4) })
  assert.equal(retriedA.status, 'paused')
  assert.deepEqual(retriedA.pause, { reason: 'interrupted', stepId: 'b' })
  const retriedB = reducePlanRun(retriedA, { type: 'retry_step', stepId: 'b', at: at(5) })
  assert.equal(retriedB.status, 'running')
  assert.equal(retriedB.pause, undefined)
})

test('a step failure supersedes a user pause and resolving it resumes the run', () => {
  let current = fail(launch(state([step('a')]), 'a', 1), 'a', 2)
  current = launch(current, 'a', 3)
  current = reducePlanRun(current, { type: 'pause', at: at(4) })
  current = fail(current, 'a', 5)
  assert.deepEqual(current.pause, { reason: 'step_failed', stepId: 'a' })

  current = reducePlanRun(current, { type: 'retry_step', stepId: 'a', at: at(6) })
  assert.equal(current.status, 'running')
  assert.equal(current.pause, undefined)
})

test('replacement protects started steps, initializes new steps, and enforces the replan cap', () => {
  let current = fail(launch(state(), 'a', 1), 'a', 2)
  current = fail(launch(current, 'a', 3), 'a', 4)
  const changedStarted = spec([step('a', { title: 'changed' }), step('c')])
  expectCode(
    () =>
      reducePlanRun(current, { type: 'replace_remaining_steps', spec: changedStarted, at: at(5) }),
    'INVALID_REPLACEMENT'
  )
  const replacement = spec([step('a'), step('c', { dependsOn: ['a'] })])
  current = reducePlanRun(current, {
    type: 'replace_remaining_steps',
    spec: replacement,
    at: at(5)
  })
  assert.equal(current.steps.a.status, 'skipped')
  assert.deepEqual(current.steps.c, { status: 'pending', attempts: 0 })
  assert.equal(current.status, 'running')
  assert.equal(current.replans, 1)

  current = reducePlanRun(current, { type: 'pause', at: at(6) })
  current = reducePlanRun(current, {
    type: 'replace_remaining_steps',
    spec: spec([step('a'), step('d', { dependsOn: ['a'] })]),
    at: at(7)
  })
  assert.equal(current.replans, 2)
  assert.deepEqual(current.steps.d, { status: 'pending', attempts: 0 })
  expectCode(
    () =>
      reducePlanRun(current, {
        type: 'replace_remaining_steps',
        spec: current.spec,
        at: at(8)
      }),
    'REPLAN_LIMIT_REACHED'
  )
})

test('replacement validates the entire graph and preserves the goal', () => {
  const paused = reducePlanRun(state(), { type: 'pause', at: at(1) })
  const cyclic = spec([step('a', { dependsOn: ['b'] }), step('b', { dependsOn: ['a'] })])
  expectCode(
    () => reducePlanRun(paused, { type: 'replace_remaining_steps', spec: cyclic, at: at(2) }),
    'INVALID_REPLACEMENT'
  )
  expectCode(
    () =>
      reducePlanRun(paused, {
        type: 'replace_remaining_steps',
        spec: { ...spec(), goal: 'different' },
        at: at(2)
      }),
    'INVALID_REPLACEMENT'
  )
})

test('replacement compares started step fields independent of object property order', () => {
  const reordered: PlanStep = {
    access: 'read',
    dependsOn: [],
    acceptance: 'verify a',
    instructions: 'do a',
    title: 'a',
    id: 'a'
  }
  let current = fail(launch(state([reordered]), 'a', 1), 'a', 2)
  current = fail(launch(current, 'a', 3), 'a', 4)
  const replaced = reducePlanRun(current, {
    type: 'replace_remaining_steps',
    spec: spec([step('a'), step('new')]),
    at: at(5)
  })
  assert.equal(replaced.steps.a.status, 'skipped')
  assert.deepEqual(replaced.steps.new, { status: 'pending', attempts: 0 })
})

test('replacement skips every retained failed or interrupted step', () => {
  let current = state([step('a'), step('b')])
  current = fail(launch(current, 'a', 1), 'a', 2)
  current = launch(current, 'a', 3)
  current = launch(current, 'b', 4)
  current = fail(current, 'a', 5)
  current = reducePlanRun(current, { type: 'recover_after_restart', at: at(6) })
  const replaced = reducePlanRun(current, {
    type: 'replace_remaining_steps',
    spec: spec([step('a'), step('b'), step('c', { dependsOn: ['a', 'b'] })]),
    at: at(7)
  })
  assert.equal(replaced.steps.a.status, 'skipped')
  assert.equal(replaced.steps.b.status, 'skipped')
  assert.equal(replaced.status, 'running')
})

test('report summaries are capped at 8 KiB without splitting UTF-8', () => {
  const completed = reducePlanRun(launch(state([step('a')]), 'a', 1), {
    type: 'step_succeeded',
    stepId: 'a',
    report: { status: 'completed', text: '界'.repeat(3_000), missingInputs: [] },
    at: at(2)
  })
  const text = completed.steps.a.report?.text ?? ''
  assert.ok(Buffer.byteLength(text, 'utf8') <= 8 * 1_024)
  assert.doesNotMatch(text, /�/)
})

test('validates persisted states strictly and returns detached data', () => {
  const input = state()
  const valid = validatePlanRunState(JSON.parse(JSON.stringify(input)) as unknown)
  assert.deepEqual(valid, input)
  assert.notEqual(valid, input)
  assert.notEqual(valid?.steps, input.steps)
  assert.equal(validatePlanRunState({ ...input, status: 'unknown' }), null)
  assert.equal(validatePlanRunState({ ...input, replans: 3 }), null)
  assert.equal(
    validatePlanRunState({ ...input, steps: { ...input.steps, extra: input.steps.a } }),
    null
  )
  assert.equal(validatePlanRunState({ ...input, createdAt: 'not-a-date' }), null)
  assert.equal(validatePlanRunState({ ...input, status: 'paused' }), null)
})

test('unknown remote launch remains blocked until matching request is confirmed quiescent', () => {
  const initial = state([step('a'), step('b')])
  const launching = reducePlanRun(initial, {
    type: 'step_launch_requested',
    stepId: 'a',
    requestId: 'request-1',
    at: at(1)
  })
  assert.equal(launching.steps.a.attempts, 1)
  assert.equal(launching.steps.a.status, 'launching')
  const recovered = reducePlanRun(launching, { type: 'recover_after_restart', at: at(2) })
  assert.equal(recovered.steps.a.status, 'unknown')
  assert.equal(recovered.pause?.reason, 'unknown')
  assert.throws(
    () => reducePlanRun(recovered, { type: 'skip_step', stepId: 'a', at: at(3) }),
    /unknown/
  )
  assert.throws(
    () =>
      reducePlanRun(recovered, {
        type: 'replace_remaining_steps',
        spec: initial.spec,
        at: at(3)
      }),
    /unknown remote launch/
  )
  assert.throws(
    () =>
      reducePlanRun(recovered, {
        type: 'step_launch_quiescent',
        stepId: 'a',
        requestId: 'other',
        at: at(3)
      }),
    /does not match/
  )
  const quiescent = reducePlanRun(recovered, {
    type: 'step_launch_quiescent',
    stepId: 'a',
    requestId: 'request-1',
    at: at(4)
  })
  assert.equal(quiescent.steps.a.status, 'interrupted')
  const retried = reducePlanRun(quiescent, { type: 'retry_step', stepId: 'a', at: at(5) })
  assert.equal(retried.steps.a.status, 'pending')
})

test('UNKNOWN blocks recovery actions on every other plan step', () => {
  let current = state([step('remote'), step('failed'), step('pending')])
  current = fail(launch(current, 'failed', 1), 'failed', 2)
  current = launch(current, 'failed', 3)
  current = reducePlanRun(current, {
    type: 'step_launch_requested',
    stepId: 'remote',
    requestId: 'request-remote',
    at: at(4)
  })
  current = fail(current, 'failed', 5)
  const unknown = reducePlanRun(current, { type: 'recover_after_restart', at: at(6) })
  assert.equal(unknown.steps.remote.status, 'unknown')
  assert.equal(unknown.steps.failed.status, 'failed')
  assert.equal(unknown.pause?.reason, 'unknown')
  for (const event of [
    { type: 'retry_step', stepId: 'failed', at: at(7) },
    { type: 'skip_step', stepId: 'failed', at: at(7) },
    { type: 'skip_step', stepId: 'pending', at: at(7) }
  ] as const) {
    expectCode(() => reducePlanRun(unknown, event), 'INVALID_STEP_TRANSITION')
  }
  const reconciled = reducePlanRun(unknown, {
    type: 'step_launch_quiescent',
    stepId: 'remote',
    requestId: 'request-remote',
    at: at(8)
  })
  const retried = reducePlanRun(reconciled, { type: 'retry_step', stepId: 'failed', at: at(9) })
  assert.equal(retried.steps.failed.status, 'pending')
})

test('persisted ambiguous launch requires a request ID', () => {
  const initial = state([step('a')])
  const launching = reducePlanRun(initial, {
    type: 'step_launch_requested',
    stepId: 'a',
    requestId: 'request-1',
    at: at(1)
  })
  assert.deepEqual(validatePlanRunState(launching), JSON.parse(JSON.stringify(launching)))
  assert.equal(
    validatePlanRunState({
      ...launching,
      steps: {
        a: { ...launching.steps.a, requestId: undefined }
      }
    }),
    null
  )
  const unknown = reducePlanRun(launching, { type: 'recover_after_restart', at: at(2) })
  assert.deepEqual(validatePlanRunState(unknown), JSON.parse(JSON.stringify(unknown)))
  assert.equal(
    validatePlanRunState({
      ...unknown,
      steps: {
        a: { ...unknown.steps.a, requestId: '' }
      }
    }),
    null
  )
})

test('plan recovery preserves the approved question and a replan cannot remove or redirect it', () => {
  const researchQuestion = 'Which genes passed the agreed threshold?'
  const approved = { ...spec([step('a'), step('b')]), researchQuestion }
  const run = createPlanRunState({ id: 'run', sessionId: 'session', spec: approved, now: start })
  const parsed = kernelMethodResultSchemas['planRuns.get'].parse(JSON.parse(JSON.stringify(run)))
  assert.deepEqual(validatePlanRunState(parsed)?.spec, approved)
  const paused = reducePlanRun(run, { type: 'pause', at: at(1) })
  for (const changed of [undefined, 'Should we explore another pathway?']) {
    expectCode(
      () =>
        reducePlanRun(paused, {
          type: 'replace_remaining_steps',
          spec: { ...approved, researchQuestion: changed },
          at: at(2)
        }),
      'INVALID_REPLACEMENT'
    )
  }
  assert.equal(
    reducePlanRun(paused, { type: 'replace_remaining_steps', spec: approved, at: at(2) }).spec
      .researchQuestion,
    researchQuestion
  )
})

test('legacy contradictory plan recovers, but only unchanged historical steps are exempt during replan', () => {
  const old = step('a', {
    instructions: 'Run Python and write results/summary.json.',
    acceptance: 'results/summary.json must exist on disk.'
  })
  delete old.capabilities
  let current = launch(state([old]), 'a', 1)
  current = reducePlanRun(current, {
    type: 'step_failed',
    stepId: 'a',
    report: report('blocked'),
    at: at(2)
  })
  assert.equal(current.status, 'paused')
  assert.ok(validatePlanRunState(current))
  expectCode(
    () =>
      reducePlanRun(current, {
        type: 'retry_step',
        stepId: 'a',
        source: 'agent',
        guidance: 'Try again',
        at: at(3)
      }),
    'INVALID_STEP_TRANSITION'
  )
  expectCode(
    () =>
      reducePlanRun(current, {
        type: 'replace_remaining_steps',
        spec: spec([old, { ...old, id: 'new' }]),
        at: at(3)
      }),
    'INVALID_REPLACEMENT'
  )
  const repaired = reducePlanRun(current, {
    type: 'replace_remaining_steps',
    spec: spec([
      old,
      {
        ...old,
        id: 'new',
        access: 'write',
        capabilities: ['read', 'compute', 'write'],
        writes: ['results/summary.json']
      }
    ]),
    at: at(3)
  })
  assert.equal(repaired.steps.a.status, 'skipped')
  assert.equal(repaired.steps.new.status, 'pending')
})

test('capability changes are detected for running steps; snapshots clone explicit capabilities', () => {
  const original = step('a', { capabilities: ['read', 'compute'] })
  const initial = state([original])
  assert.notEqual(initial.spec.steps[0]?.capabilities, original.capabilities)
  const current = launch(initial, 'a', 1)
  const impact = analyzeReplanParallelImpact(
    current,
    spec([{ ...original, capabilities: ['read'] }])
  )
  assert.deepEqual(
    impact.affectedRunningSteps.map((item) => item.id),
    ['a']
  )
  assert.deepEqual(impact.preservedRunningSteps, [])
  assert.deepEqual(
    analyzeReplanParallelImpact(current, spec([step('a')])).preservedRunningSteps.map(
      (item) => item.id
    ),
    ['a']
  )
})

test('replan locks unchanged started history and requires explicit capabilities on newly changed steps', () => {
  const legacy = step('legacy')
  delete legacy.capabilities
  const initial = state([legacy, step('pending')])
  let current = reducePlanRun(launch(initial, 'legacy', 1), {
    type: 'step_succeeded',
    stepId: 'legacy',
    report: report(),
    at: at(2)
  })
  current = reducePlanRun(current, { type: 'pause', at: at(3) })
  const missing = step('new')
  delete missing.capabilities
  const candidate = spec([legacy, missing])
  assert.deepEqual(analyzeReplanParallelImpact(current, candidate).lockedStepIds, ['legacy'])
  expectCode(
    () => reducePlanRun(current, { type: 'replace_remaining_steps', spec: candidate, at: at(4) }),
    'INVALID_REPLACEMENT'
  )
  const repaired = reducePlanRun(current, {
    type: 'replace_remaining_steps',
    spec: spec([legacy, step('new')]),
    at: at(4)
  })
  assert.equal(repaired.steps.legacy.status, 'done')
  assert.equal(repaired.steps.new.status, 'pending')
})

test('replan marks retained failed audits incomplete without rewriting historical results', () => {
  const ordinary = step('evidence')
  const audit = step('audit', { agent: 'ScientificAudit', dependsOn: ['evidence'] })
  let current = reducePlanRun(launch(state([ordinary, audit]), 'evidence', 1), {
    type: 'step_succeeded',
    stepId: 'evidence',
    report: report(),
    at: at(2)
  })
  current = reducePlanRun(launch(current, 'audit', 3), {
    type: 'step_failed',
    stepId: 'audit',
    report: report('blocked'),
    at: at(4)
  })
  const impact = analyzeReplanParallelImpact(current, spec([ordinary, audit]))
  assert.deepEqual(impact.lockedStepIds, ['evidence', 'audit'])
  assert.deepEqual(impact.incompleteAuditStepIds, ['audit'])
})
