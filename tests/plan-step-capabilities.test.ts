import assert from 'node:assert/strict'
import test from 'node:test'

import {
  LEGACY_PLAN_SPEC_VERSION,
  PLAN_SPEC_VERSION,
  isSystemReadOnlyPlanAgent,
  type PlanSpec,
  type PlanStep
} from '../src/shared/planRunTypes'
import {
  planSpecSchema,
  planStepSchema,
  planRunStateSchema
} from '../src/shared/kernel-protocol/plan-schemas'
import { createPlanStepsExtension } from '../src/main/agent/engine/phi-extension/extensions/plan-steps'
import {
  validateHistoricalPlanSpec,
  validatePlanSpec
} from '../src/main/agent/plan/model/plan-spec'
import {
  unavailablePlanStepTools,
  planStepDeclaredToolbox
} from '../src/main/agent/plan/model/plan-step-agent'
import { compileScientificAuditPlanStep } from '../src/main/agent/plan/model/plan-audit-step'

function step(overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id: 'qc',
    title: 'Inspect input',
    instructions: 'Read the input.',
    acceptance: 'Report the input schema.',
    dependsOn: [],
    ...overrides
  }
}

function spec(candidate: PlanStep): PlanSpec {
  return { version: PLAN_SPEC_VERSION, goal: 'Inspect numerical data', steps: [candidate] }
}

test('V2 proposal and protocol reject every retired permission field, not silently ignore it', () => {
  for (const fields of [
    { access: 'read' },
    { access: 'write', capabilities: ['read', 'write'] },
    { capabilities: ['read', 'compute'] },
    { access: undefined }
  ]) {
    const candidate = { ...step(), ...fields }
    assert.equal(planStepSchema.safeParse(candidate).success, false)
    assert.equal(planSpecSchema.safeParse({ ...spec(step()), steps: [candidate] }).success, false)
    assert.equal(validatePlanSpec({ ...spec(step()), steps: [candidate] }).ok, false)
  }
})

test('legacy permission metadata remains readable exclusively via the historical contract', () => {
  const legacy = {
    ...spec(step({ access: 'write', capabilities: ['read', 'compute', 'write'], writes: ['.'] })),
    version: LEGACY_PLAN_SPEC_VERSION
  }
  assert.equal(validatePlanSpec(legacy).ok, false)
  assert.equal(planSpecSchema.safeParse(legacy).success, false)
  const historical = validateHistoricalPlanSpec(legacy)
  assert.ok(historical.ok)
  assert.equal(historical.spec.version, LEGACY_PLAN_SPEC_VERSION)
  assert.deepEqual(historical.spec.steps[0]?.capabilities, ['read', 'compute', 'write'])
  assert.deepEqual(historical.spec.steps[0]?.writes, ['.'])
  assert.ok(
    planRunStateSchema.safeParse({
      id: 'archive',
      sessionId: 'session',
      spec: legacy,
      status: 'stopped',
      steps: { qc: { status: 'cancelled', attempts: 0 } },
      replans: 0,
      createdAt: '2026-12-04',
      updatedAt: '2026-12-04'
    }).success
  )
  assert.equal(validateHistoricalPlanSpec({ ...legacy, version: PLAN_SPEC_VERSION }).ok, false)
  assert.equal(compileScientificAuditPlanStep(legacy).ok, false)
})

test('ordinary steps may use known scripts and outputs without inferred permissions', () => {
  const candidate = step({
    instructions: 'Run Python to compute row count and write results/qc_summary.json.',
    acceptance: 'results/qc_summary.json must exist on disk.',
    writes: ['results/qc_summary.json']
  })
  const result = validatePlanSpec(spec(candidate))
  assert.ok(result.ok)
  assert.equal(result.spec.steps[0]?.access, undefined)
  assert.equal(result.spec.steps[0]?.capabilities, undefined)
  assert.ok(planSpecSchema.safeParse(result.spec).success)
})

test('only fixed role steps are read-only, cannot declare writes, and need no permission metadata', () => {
  for (const agent of ['PlanInspect', 'ScientificAudit']) {
    assert.equal(isSystemReadOnlyPlanAgent(agent), true)
    assert.ok(validatePlanSpec(spec(step({ agent }))).ok)
    assert.ok(planStepSchema.safeParse(step({ agent })).success)
    const writing = step({ agent, writes: ['out.tsv'] })
    assert.equal(validatePlanSpec(spec(writing)).ok, false)
    assert.equal(planStepSchema.safeParse(writing).success, false)
  }
  assert.equal(isSystemReadOnlyPlanAgent('General'), false)
  assert.equal(isSystemReadOnlyPlanAgent('PlanStep'), false)
  const compiled = compileScientificAuditPlanStep({
    ...spec(step()),
    auditDecision: { skip: false }
  })
  assert.ok(compiled.ok)
  assert.equal(compiled.spec.steps.at(-1)?.agent, 'ScientificAudit')
  assert.equal(compiled.spec.steps.at(-1)?.access, undefined)
  assert.equal(compiled.spec.steps.at(-1)?.capabilities, undefined)
})

test('tool admission reflects actual role registration, never parses task prose as permission policy', () => {
  const inspector = step({ agent: 'PlanInspect', instructions: 'Read and inspect input.' })
  const restricted = {
    name: 'PlanInspect',
    tools: ['read', 'inspect_dataset', 'write', 'bash', 'env_request', 'skill_run', 'wrapper_run']
  }
  const toolbox = planStepDeclaredToolbox(inspector, restricted, {
    parentEnvironmentBound: true,
    skillToolsAvailable: true
  })
  assert.deepEqual(toolbox, ['read', 'inspect_dataset'])
  assert.deepEqual(unavailablePlanStepTools(spec(inspector), [restricted]), [])
  assert.match(
    unavailablePlanStepTools(spec(inspector), [
      { name: 'PlanInspect', tools: ['bash', 'write'] }
    ]).join(' '),
    /no effective tools/
  )
  assert.match(unavailablePlanStepTools(spec(inspector), []).join(' '), /no loaded tool definition/)
  const ordinary = step({ instructions: 'Run a script and save the summary.' })
  const defaultAgent = { name: 'PlanStep', tools: ['read', 'bash', 'write', 'skill_run'] }
  assert.deepEqual(planStepDeclaredToolbox(ordinary, defaultAgent), ['read', 'bash', 'write'])
  assert.deepEqual(planStepDeclaredToolbox(ordinary, defaultAgent, { skillToolsAvailable: true }), [
    'read',
    'bash',
    'write',
    'skill_run'
  ])
})

test('propose_plan_steps exposes the V2 schema and fixed role guidance', () => {
  let captured: { description: string; parameters: Record<string, unknown> } | undefined
  const factory = createPlanStepsExtension({
    planExecuteModeActive: () => true,
    proposePlanSteps: async () => ({ content: [] })
  } as never)
  factory({
    registerTool: (value: typeof captured) => {
      captured = value
    }
  } as never)
  assert.ok(captured)
  const props = captured.parameters.properties as {
    version: { enum: number[] }
    steps: { items: { properties: Record<string, unknown>; required: string[] } }
  }
  assert.deepEqual(props.version.enum, [PLAN_SPEC_VERSION])
  assert.equal('access' in props.steps.items.properties, false)
  assert.equal('capabilities' in props.steps.items.properties, false)
  assert.deepEqual(props.steps.items.required, [
    'id',
    'title',
    'instructions',
    'acceptance',
    'dependsOn'
  ])
  assert.match(captured.description, /PlanInspect/)
  assert.match(captured.description, /ScientificAudit/)
})
