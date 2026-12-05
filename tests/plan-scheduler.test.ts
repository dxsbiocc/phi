import assert from 'node:assert/strict'
import test from 'node:test'

import { selectLaunchableSteps } from '../src/main/agent/plan/model/plan-scheduler'
import type { PlanRunState, PlanStep, PlanStepState } from '../src/shared/planRunTypes'

const NOW = '2026-10-23T00:00:00.000Z'

function planStep(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: `Step ${id}`,
    instructions: `Run ${id}`,
    acceptance: `${id} is complete`,
    dependsOn: [],
    agent: 'PlanInspect',
    ...overrides
  }
}

function runState(
  planSteps: PlanStep[],
  stepStates: Record<string, Partial<PlanStepState>> = {},
  status: PlanRunState['status'] = 'running'
): PlanRunState {
  const steps = Object.fromEntries(
    planSteps.map((step) => [
      step.id,
      { status: 'pending', attempts: 0, ...stepStates[step.id] } satisfies PlanStepState
    ])
  )
  return {
    id: 'run-1',
    sessionId: 'session-1',
    spec: { version: 2, goal: 'Complete the plan', steps: planSteps },
    status,
    steps,
    replans: 0,
    createdAt: NOW,
    updatedAt: NOW
  }
}

test('returns no work unless the run is running', () => {
  const steps = [planStep('a')]
  assert.deepEqual(selectLaunchableSteps(runState(steps, {}, 'paused')), [])
  assert.deepEqual(selectLaunchableSteps(runState(steps, {}, 'completed')), [])
  assert.deepEqual(selectLaunchableSteps(runState(steps, {}, 'stopped')), [])
})

test('selects dependency-ready steps in plan order and counts active slots', () => {
  const steps = [
    planStep('a'),
    planStep('b', { dependsOn: ['a'] }),
    planStep('c', { dependsOn: ['a'] }),
    planStep('d')
  ]
  const state = runState(steps, {
    a: { status: 'skipped', attempts: 0 },
    d: { status: 'running', attempts: 1 }
  })

  assert.deepEqual(selectLaunchableSteps(state, { maxConcurrent: 2 }), ['b'])
  assert.deepEqual(selectLaunchableSteps(state, { maxConcurrent: 3 }), ['b', 'c'])
})

test('uses the default concurrency limit of three and ignores blocked dependencies', () => {
  const steps = [
    planStep('blocked', { dependsOn: ['upstream'] }),
    planStep('upstream'),
    planStep('a'),
    planStep('b'),
    planStep('c')
  ]
  const state = runState(steps)

  assert.deepEqual(selectLaunchableSteps(state), ['upstream', 'a', 'b'])
  assert.deepEqual(selectLaunchableSteps(state, { maxConcurrent: 0 }), [])
})

test('write-capable steps hold an exclusive barrier, even with distinct claimed outputs', () => {
  const undeclared = planStep('undeclared', { agent: 'PlanStep' })
  const declared = planStep('declared', { agent: 'PlanStep', writes: ['src/declared'] })
  const reader = planStep('reader', { instructions: 'Inspect src/declared' })
  assert.deepEqual(selectLaunchableSteps(runState([undeclared, declared, reader])), ['undeclared'])
  const active = runState([undeclared, declared, reader], {
    undeclared: { status: 'running', attempts: 1 }
  })
  assert.deepEqual(selectLaunchableSteps(active), [])
  assert.deepEqual(
    selectLaunchableSteps(
      runState([undeclared, declared, reader], { undeclared: { status: 'done' } })
    ),
    ['declared']
  )
})

test('a durable writer launch reserves exclusive access until settled', () => {
  const launching = planStep('launching', { agent: 'PlanStep', writes: ['src/a'] })
  const overlap = planStep('overlap', { agent: 'PlanStep', writes: ['src/a/nested'] })
  const reader = planStep('reader', { agent: 'PlanInspect' })
  const state = runState([launching, overlap, reader], {
    launching: { status: 'launching', attempts: 1, requestId: 'request-1' }
  })
  assert.deepEqual(selectLaunchableSteps(state, { maxConcurrent: 1 }), [])
  assert.deepEqual(selectLaunchableSteps(state, { maxConcurrent: 3 }), [])
})

test('legacy alias path variants never yield unsafe concurrency', () => {
  const steps = [
    planStep('base', { agent: 'PlanStep', writes: ['src//a'] }),
    planStep('alias', { agent: 'PlanStep', writes: ['./src/a/'] }),
    planStep('near-name', { agent: 'PlanStep', writes: ['src/ab'] }),
    planStep('reader', { instructions: 'Read src/a' })
  ]

  assert.deepEqual(selectLaunchableSteps(runState(steps), { maxConcurrent: 4 }), ['base'])
  const running = runState(steps, { base: { status: 'running', attempts: 1 } })
  assert.deepEqual(selectLaunchableSteps(running, { maxConcurrent: 4 }), [])
})

test('ready writer cannot be bypassed by later readers, but blocked writer is ignored', () => {
  const steps = [
    planStep('r1', { agent: 'PlanInspect' }),
    planStep('r2', { agent: 'PlanInspect' }),
    planStep('writer', { agent: 'PlanStep', writes: ['src'] }),
    planStep('later')
  ]
  assert.deepEqual(selectLaunchableSteps(runState(steps), { maxConcurrent: 5 }), ['r1', 'r2'])
  assert.deepEqual(
    selectLaunchableSteps(runState(steps, { r1: { status: 'running' }, r2: { status: 'done' } })),
    []
  )
  assert.deepEqual(
    selectLaunchableSteps(runState(steps, { r1: { status: 'done' }, r2: { status: 'done' } })),
    ['writer']
  )
  assert.deepEqual(
    selectLaunchableSteps(
      runState([planStep('writer', { agent: 'PlanStep', dependsOn: ['r1'] }), steps[0], steps[3]])
    ),
    ['r1', 'later']
  )
})

test('a launching reader also blocks a ready writer, and read-only steps share free slots', () => {
  const reader = planStep('reader', { agent: 'PlanInspect' })
  const other = planStep('other')
  const writer = planStep('writer', { agent: 'PlanStep' })
  assert.deepEqual(
    selectLaunchableSteps(runState([reader, writer, other], { reader: { status: 'launching' } }), {
      maxConcurrent: 3
    }),
    []
  )
  assert.deepEqual(
    selectLaunchableSteps(runState([reader, other], { reader: { status: 'launching' } })),
    ['other']
  )
})

test('an unresolved durable launch prevents additional dispatch even with stale running status', () => {
  const state = runState([planStep('unknown'), planStep('reader')], {
    unknown: { status: 'unknown' }
  })
  assert.deepEqual(selectLaunchableSteps(state), [])
})

test('does not mutate the run state while scheduling', () => {
  const state = runState([
    planStep('a', { agent: 'PlanStep', writes: ['src/a'] }),
    planStep('b', { agent: 'PlanStep', writes: ['src/b'] })
  ])
  const before = structuredClone(state)

  assert.deepEqual(selectLaunchableSteps(state), ['a'])
  assert.deepEqual(state, before)
})

test('only the fixed system reader roles share a plan; default and custom roles are exclusive', () => {
  const inspector = planStep('inspect')
  const audit = planStep('audit', { agent: 'ScientificAudit' })
  assert.deepEqual(selectLaunchableSteps(runState([inspector, audit, planStep('third')])), [
    'inspect',
    'audit',
    'third'
  ])
  for (const agent of [undefined, 'CustomReader', 'PlanStep']) {
    const candidate = planStep('ordinary', { agent })
    assert.deepEqual(selectLaunchableSteps(runState([candidate, inspector, audit])), ['ordinary'])
    assert.deepEqual(
      selectLaunchableSteps(
        runState([candidate, inspector, audit], {
          ordinary: { status: 'running' }
        })
      ),
      []
    )
  }
})

test('old plan records never supply launchable work even when all steps are pending', () => {
  const state = runState([planStep('old')])
  state.spec.version = 1
  state.spec.steps[0] = { ...state.spec.steps[0]!, access: 'read' }
  assert.deepEqual(selectLaunchableSteps(state), [])
})
