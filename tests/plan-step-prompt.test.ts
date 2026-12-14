import assert from 'node:assert/strict'
import test from 'node:test'

import { AGENT_REPORT_PROTOCOL } from '../src/main/agent/agents/report'
import { buildStepPrompt } from '../src/main/agent/plan/execution/step-prompt'
import { truncateUtf8 } from '../src/main/agent/plan/model/utf8-truncate'
import {
  PLAN_MAX_STEP_INSTRUCTIONS_LENGTH,
  PLAN_STEP_PROMPT_MAX_BYTES,
  type PlanRunState,
  type PlanStep,
  type PlanStepState
} from '../src/shared/planRunTypes'

const NOW = '2026-10-23T00:00:00.000Z'

function planStep(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: `Step ${id}`,
    instructions: `Instructions for ${id}`,
    acceptance: `Acceptance for ${id}`,
    dependsOn: [],
    ...overrides
  }
}

function runState(
  planSteps: PlanStep[],
  stepStates: Record<string, Partial<PlanStepState>> = {}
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
    spec: { version: 2, goal: 'Ship the deterministic executor', steps: planSteps },
    status: 'running',
    steps,
    replans: 0,
    createdAt: NOW,
    updatedAt: NOW
  }
}

function section(prompt: string, start: string, end: string): string {
  const startAt = prompt.indexOf(start)
  const endAt = prompt.indexOf(end, startAt + start.length)
  assert.notEqual(startAt, -1)
  assert.notEqual(endAt, -1)
  return prompt.slice(startAt + start.length, endAt)
}

test('builds the required prompt sections in order and appends the shared protocol', () => {
  const steps = [
    planStep('research'),
    planStep('implement', {
      title: 'Implement it',
      instructions: 'Change only the requested files.',
      acceptance: 'Focused tests pass.',
      dependsOn: ['research'],
      writes: ['src']
    })
  ]
  const state = runState(steps, {
    research: {
      status: 'done',
      attempts: 1,
      report: { status: 'completed', text: 'Found the relevant boundary.', missingInputs: [] }
    }
  })
  const prompt = buildStepPrompt(state, 'implement')
  const headings = [
    '## Overall goal',
    '## Plan overview',
    '## Current step: implement: Implement it',
    '## Upstream reports',
    '## Required final report protocol'
  ]

  assert.deepEqual(
    headings.map((heading) => prompt.indexOf(heading)),
    [...headings.map((heading) => prompt.indexOf(heading))].sort((a, b) => a - b)
  )
  assert.match(prompt, /\[pending\] implement: Implement it/)
  assert.match(prompt, /Change only the requested files\./)
  assert.match(prompt, /Focused tests pass\./)
  assert.match(prompt, /Status: completed/)
  assert.match(prompt, /Missing inputs: none/)
  assert.match(prompt, /Found the relevant boundary\./)
  assert.ok(prompt.includes(AGENT_REPORT_PROTOCOL))
  assert.match(
    prompt.slice(prompt.indexOf(AGENT_REPORT_PROTOCOL)),
    /report "completed" only when you verified every acceptance criterion above/
  )
})

test('uses fixed role boundaries rather than per-step permission combinations', () => {
  const inspect = planStep('inspect', { agent: 'PlanInspect' })
  const audit = planStep('audit', { agent: 'ScientificAudit' })
  const normal = planStep('normal')
  const state = runState([inspect, audit, normal])
  const inspectPrompt = buildStepPrompt(state, inspect.id)
  assert.match(inspectPrompt, /fixed read-only role tools/)
  assert.match(inspectPrompt, /Do not modify files, run scripts or wrappers, or install tools/)
  assert.match(inspectPrompt, /report "blocked"/)

  const auditPrompt = buildStepPrompt(state, audit.id)
  assert.match(auditPrompt, /project workspace strictly read-only/)
  assert.match(auditPrompt, /\$PHI_AUDIT_SCRATCH_DIR/)
  assert.doesNotMatch(auditPrompt, /Do not modify files, run scripts or wrappers, or install tools/)
  assert.match(auditPrompt, /report "blocked"/)

  const normalPrompt = buildStepPrompt(state, normal.id)
  assert.match(normalPrompt, /normal project and operation approval policy/)
  assert.doesNotMatch(normalPrompt, /approved: read|fixed read-only role tools/)
})

test('archival V1 records cannot be formatted for executable dispatch', () => {
  const state = runState([planStep('old')])
  state.spec.version = 1
  state.spec.steps[0] = { ...state.spec.steps[0]!, access: 'read' }
  assert.throws(() => buildStepPrompt(state, 'old'), /Legacy plan cannot launch steps/)
})

test('research plan steps and ScientificAudit use only the research handoff requirement', () => {
  const step = planStep('inspect', { agent: 'PlanInspect' })
  const audit = planStep('audit', {
    agent: 'ScientificAudit',
    dependsOn: [step.id]
  })
  const state = runState([step, audit])
  state.spec.researchQuestion = 'Does the data support the reported result?'
  for (const id of [step.id, audit.id]) {
    const prompt = buildStepPrompt(state, id, {
      learnedLessons: ['Example historical note not relevant to an independent audit.']
    })
    assert.match(prompt, /MUST start with a valid <phi_agent_result> JSON block/)
    assert.match(prompt, /required "research" handoff object/)
    assert.equal(prompt.includes(AGENT_REPORT_PROTOCOL), false)
    assert.match(prompt, /report "blocked"/)
    if (id === audit.id) assert.doesNotMatch(prompt, /Project procedural lessons/)
  }
})

test('includes only direct dependency reports while keeping every step in the overview', () => {
  const steps = [
    planStep('a'),
    planStep('b', { dependsOn: ['a'] }),
    planStep('c', { dependsOn: ['b'] })
  ]
  const report = (text: string): PlanStepState['report'] => ({
    status: 'completed',
    text,
    missingInputs: []
  })
  const state = runState(steps, {
    a: { status: 'done', attempts: 1, report: report('report-a') },
    b: { status: 'done', attempts: 1, report: report('report-b') }
  })
  const prompt = buildStepPrompt(state, 'c')

  assert.match(prompt, /\[done\] a: Step a/)
  assert.match(prompt, /### b: Step b/)
  assert.doesNotMatch(prompt, /### a: Step a/)
  assert.doesNotMatch(prompt, /report-a/)
})

test('states when a dependency has no report and when a step has no dependencies', () => {
  const upstream = planStep('upstream')
  const downstream = planStep('downstream', { dependsOn: ['upstream'] })
  const state = runState([upstream, downstream], {
    upstream: { status: 'skipped', attempts: 0 }
  })

  assert.match(buildStepPrompt(state, 'downstream'), /No report was recorded/)
  assert.match(buildStepPrompt(state, 'upstream'), /## Upstream reports\n\nNone\./)
})

test('truncates upstream reports to 4 KiB without splitting UTF-8 characters', () => {
  const upstream = planStep('upstream')
  const downstream = planStep('downstream', { dependsOn: ['upstream'] })
  const state = runState([upstream, downstream], {
    upstream: {
      status: 'done',
      attempts: 1,
      report: { status: 'completed', text: '汉'.repeat(2_000), missingInputs: [] }
    }
  })
  const prompt = buildStepPrompt(state, 'downstream')
  const summary = section(prompt, 'Report summary:\n', '\n\n## Required final report protocol')

  assert.ok(Buffer.byteLength(summary, 'utf8') <= 4 * 1024)
  assert.match(summary, /\[truncated to 4 KiB\]$/)
  assert.doesNotMatch(summary, /�/)
  assert.match(summary, /^汉+\n/)
})

test('does not mark a report at the byte limit as truncated', () => {
  const upstream = planStep('upstream')
  const downstream = planStep('downstream', { dependsOn: ['upstream'] })
  const state = runState([upstream, downstream], {
    upstream: {
      status: 'done',
      attempts: 1,
      report: { status: 'completed', text: 'x'.repeat(4 * 1024), missingInputs: ['token'] }
    }
  })
  const prompt = buildStepPrompt(state, 'downstream')

  assert.match(prompt, /Missing inputs: token/)
  assert.doesNotMatch(prompt, /\[truncated to 4 KiB\]/)
})

test('caps a 20-step fan-in prompt by UTF-8 bytes while retaining every upstream title', () => {
  const upstream = Array.from({ length: 19 }, (_, index) =>
    planStep(`upstream-${index + 1}`, { title: `上游步骤 ${index + 1}` })
  )
  const final = planStep('final', {
    title: '最终步骤',
    instructions: '界'.repeat(PLAN_MAX_STEP_INSTRUCTIONS_LENGTH),
    dependsOn: upstream.map((step) => step.id)
  })
  const state = runState([...upstream, final])
  for (const step of upstream) {
    state.steps[step.id] = {
      status: 'done',
      attempts: 1,
      report: { status: 'completed', text: '汉'.repeat(8 * 1024), missingInputs: [] }
    }
  }

  const prompt = buildStepPrompt(state, final.id)

  assert.ok(Buffer.byteLength(prompt, 'utf8') <= PLAN_STEP_PROMPT_MAX_BYTES)
  assert.doesNotMatch(prompt, /�/)
  for (const step of upstream) assert.match(prompt, new RegExp(`### ${step.id}: ${step.title}`))
})

test('omits report bodies when the average remaining share is below 512 bytes', () => {
  const upstream = Array.from({ length: 19 }, (_, index) => planStep(`source-${index + 1}`))
  const final = planStep('final', { dependsOn: upstream.map((step) => step.id) })
  const state = runState([...upstream, final])
  // Without reserving all 19 omission markers first, the apparent share is
  // above 512 bytes and this case incorrectly keeps the report bodies.
  state.spec.goal = 'g'.repeat(16_500)
  for (const step of upstream) {
    state.steps[step.id] = {
      status: 'done',
      attempts: 1,
      report: { status: 'completed', text: 'report'.repeat(1_000), missingInputs: ['token'] }
    }
  }

  const prompt = buildStepPrompt(state, final.id)

  assert.ok(Buffer.byteLength(prompt, 'utf8') <= PLAN_STEP_PROMPT_MAX_BYTES)
  assert.match(prompt, /Missing inputs: token/)
  assert.equal(
    prompt.match(/\[report omitted: prompt budget exhausted\]/g)?.length,
    upstream.length
  )
})

test('rejects a prompt whose non-report content alone exceeds the byte budget', () => {
  const state = runState([planStep('only')])
  state.spec.goal = '界'.repeat(PLAN_STEP_PROMPT_MAX_BYTES)

  assert.throws(() => buildStepPrompt(state, 'only'), /before upstream report bodies/)
})

test('drops optional historical context to preserve the prompt budget for a step without dependencies', () => {
  const state = runState([planStep('only')])
  const baseBytes = Buffer.byteLength(buildStepPrompt(state, 'only'), 'utf8')
  state.spec.goal += 'g'.repeat(PLAN_STEP_PROMPT_MAX_BYTES - baseBytes - 16)
  const prompt = buildStepPrompt(state, 'only', {
    learnedLessons: ['Optional memory must not prevent plan launch.']
  })
  assert.ok(Buffer.byteLength(prompt, 'utf8') <= PLAN_STEP_PROMPT_MAX_BYTES)
  assert.doesNotMatch(prompt, /Project procedural lessons/)
  assert.match(prompt, /## Required final report protocol/)
})

test('rejects an unknown step id', () => {
  assert.throws(() => buildStepPrompt(runState([planStep('known')]), 'missing'), {
    message: 'Unknown plan step: missing'
  })
})

test('truncateUtf8 respects ASCII, Chinese, and emoji byte boundaries', () => {
  assert.equal(truncateUtf8('abcd', 4), 'abcd')
  assert.equal(truncateUtf8('abcd', 3), 'abc')
  assert.equal(truncateUtf8('中文', 6), '中文')
  assert.equal(truncateUtf8('中文', 5), '中')
  assert.equal(truncateUtf8('A😀B', 6), 'A😀B')
  assert.equal(truncateUtf8('A😀B', 4), 'A')
  assert.doesNotMatch(truncateUtf8('中😀', 5), /�/)
})
