import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import {
  isPlanStepCapabilityCombination,
  planStepAccessFromCapabilities,
  resolvePlanStepCapabilities,
  type PlanSpec,
  type PlanStep,
  type PlanStepCapability
} from '../src/shared/planRunTypes'
import { planStepSchema } from '../src/shared/kernel-protocol/plan-schemas'
import { createPlanStepsExtension } from '../src/main/agent/engine/phi-extension/extensions/plan-steps'
import { ensureScientificAuditPlanStep } from '../src/main/agent/plan/model/plan-audit-step'
import { validatePlanSpec } from '../src/main/agent/plan/model/plan-spec'
import {
  unavailablePlanStepTools,
  planStepDeclaredToolbox
} from '../src/main/agent/plan/model/plan-step-agent'
import { parsePhiAgent } from '../src/main/agent/agents/definition'

function step(overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id: 'qc',
    title: 'Inspect input',
    instructions: 'Read the input.',
    acceptance: 'Report the input schema.',
    dependsOn: [],
    access: 'read',
    ...overrides
  }
}

function spec(candidate: PlanStep): PlanSpec {
  return { version: 1 as const, goal: 'Inspect numerical data', steps: [candidate] }
}

test('the four valid capability combinations evolve the binary access projection without changing legacy values', () => {
  const combinations: PlanStepCapability[][] = [
    ['read'],
    ['read', 'compute'],
    ['read', 'write'],
    ['read', 'compute', 'write']
  ]
  for (const capabilities of combinations) {
    const access = planStepAccessFromCapabilities(capabilities)
    const candidate = step({ capabilities: [...capabilities].reverse(), access })
    assert.ok(isPlanStepCapabilityCombination(candidate.capabilities, candidate.access))
    assert.ok(planStepSchema.safeParse(candidate).success)
    const result = validatePlanSpec(spec(candidate))
    assert.ok(result.ok, JSON.stringify(result))
    assert.deepEqual(result.spec.steps[0]?.capabilities, capabilities)
    assert.deepEqual(resolvePlanStepCapabilities(candidate), capabilities)
  }
  const legacy = validatePlanSpec(spec(step()))
  assert.ok(legacy.ok)
  assert.equal(legacy.spec.steps[0]?.capabilities, undefined)
  assert.deepEqual(resolvePlanStepCapabilities(step()), ['read', 'compute'])
  assert.deepEqual(resolvePlanStepCapabilities(step({ access: 'write' })), [
    'read',
    'compute',
    'write'
  ])
})

test('explicit invalid combinations are rejected by both the planner and the kernel protocol, including on recovery', () => {
  const cases = [
    { capabilities: [] },
    { capabilities: ['compute'] },
    { capabilities: ['write'], access: 'write' },
    { capabilities: ['read', 'read'] },
    { capabilities: ['read', 'run'] },
    { capabilities: ['read', 'write'], access: 'read' },
    { capabilities: ['read'], access: 'write' }
  ]
  for (const fields of cases) {
    const candidate = { ...step(), ...fields }
    assert.equal(planStepSchema.safeParse(candidate).success, false, JSON.stringify(candidate))
    assert.equal(validatePlanSpec({ ...spec(step()), steps: [candidate] }).ok, false)
    assert.equal(
      validatePlanSpec({ ...spec(step()), steps: [candidate] }, undefined, {
        skipCapabilityRequirements: true
      }).ok,
      false
    )
  }
})

test('rejects the original read-only Python + file output contradiction even in an otherwise legacy plan', () => {
  const candidate = step({
    instructions: 'Run Python to compute row count and write results/qc_summary.json.',
    acceptance: 'results/qc_summary.json must exist on disk.'
  })
  const result = validatePlanSpec(spec(candidate))
  assert.equal(result.ok, false)
  if (result.ok) return
  const diagnostics = result.errors.join('\n')
  assert.match(diagnostics, /\.instructions.*custom execution.*compute \+ write/)
  assert.match(diagnostics, /\.instructions.*workspace file changes.*write capability/)
  assert.ok(validatePlanSpec(spec(candidate), undefined, { skipCapabilityRequirements: true }).ok)
  assert.ok(
    validatePlanSpec(spec(candidate), undefined, { skipCapabilityRequirementsForStepIds: ['qc'] })
      .ok
  )
})

test('read, bounded computation, editing and custom execution have distinct plan requirements', () => {
  const cases: Array<{ fields: Partial<PlanStep>; ok: boolean }> = [
    {
      fields: { capabilities: ['read'], instructions: 'Use inspect_dataset to count rows.' },
      ok: false
    },
    {
      fields: {
        capabilities: ['read', 'compute'],
        instructions: 'Use inspect_dataset to count rows.'
      },
      ok: true
    },
    {
      fields: {
        access: 'write',
        capabilities: ['read', 'write'],
        instructions: 'Save results/qc.md.',
        writes: ['results/qc.md']
      },
      ok: true
    },
    {
      fields: {
        access: 'write',
        capabilities: ['read', 'write'],
        instructions: 'Run Python to compute row counts.'
      },
      ok: false
    },
    { fields: { capabilities: ['read', 'compute'], instructions: 'Run Rscript qc.R.' }, ok: false },
    {
      fields: {
        capabilities: ['read', 'compute'],
        instructions: 'Run R to calculate summary statistics.'
      },
      ok: false
    },
    {
      fields: { capabilities: ['read', 'compute'], instructions: 'Launch the analysis wrapper.' },
      ok: false
    },
    {
      fields: { capabilities: ['read'], instructions: 'Write `results/QC summary.json`.' },
      ok: false
    },
    {
      fields: { capabilities: ['read'], acceptance: 'results/qc.summary.json must be saved.' },
      ok: false
    },
    {
      fields: {
        capabilities: ['read', 'compute'],
        instructions: '统计矩阵列和。',
        acceptance: '将结果写入results/qc.tsv。'
      },
      ok: false
    },
    { fields: { capabilities: ['read'], instructions: '执行Python脚本。' }, ok: false },
    {
      fields: {
        capabilities: ['read'],
        instructions: 'Verify the existing results/qc.tsv. Do not write files or run Python.',
        acceptance: 'results/qc.tsv exists on disk.',
        checks: [{ kind: 'file_exists', path: 'results/qc.tsv' }]
      },
      ok: true
    },
    {
      fields: {
        capabilities: ['read', 'compute'],
        instructions: 'Generate a summary of the existing counts.tsv and return it in chat.'
      },
      ok: true
    },
    {
      fields: {
        capabilities: ['read'],
        instructions: 'Read the report generated using Python and verify its schema.'
      },
      ok: true
    },
    { fields: { capabilities: ['read'], writes: ['results/qc.json'] }, ok: false },
    {
      fields: {
        access: 'write',
        capabilities: ['read', 'compute', 'write'],
        instructions: 'Run Python to calculate the library sizes and write results/qc.tsv.',
        writes: ['results/qc.tsv']
      },
      ok: true
    }
  ]
  for (const item of cases) {
    const result = validatePlanSpec(spec(step(item.fields)))
    assert.equal(result.ok, item.ok, JSON.stringify({ item, result }))
  }
})

test('ScientificAudit is generated as bounded read+compute and cannot be approved with write', () => {
  const plan = ensureScientificAuditPlanStep({
    ...spec(step({ access: 'write', capabilities: ['read', 'write'] })),
    hypotheses: [{ id: 'h1', statement: 'Evaluate output correctness', selected: true }]
  })
  const audit = plan.steps.find((candidate) => candidate.agent === 'ScientificAudit')
  assert.ok(audit)
  assert.deepEqual(audit.capabilities, ['read', 'compute'])
  assert.equal(audit.access, 'read')
  assert.ok(validatePlanSpec(plan).ok)
  assert.equal(
    validatePlanSpec(
      spec(step({ agent: 'ScientificAudit', access: 'write', capabilities: ['read', 'write'] }))
    ).ok,
    false
  )
})

test('new model proposals require explicit independent capability fields and document the bounded computation contract', () => {
  let tool: { parameters?: unknown } | undefined
  const factory = createPlanStepsExtension({
    planExecuteModeActive: () => true,
    proposePlanSteps: async () => ({ content: [] })
  } as never)
  factory({
    registerTool(value: { parameters?: unknown }) {
      tool = value
    }
  } as never)
  assert.ok(tool)
  const parameters = tool.parameters as {
    properties: { steps: { items: { required: string[]; properties: Record<string, unknown> } } }
  }
  assert.ok(parameters.properties.steps.items.required.includes('capabilities'))
  assert.match(
    JSON.stringify(parameters.properties.steps.items.properties.capabilities),
    /inspect_dataset/
  )
})

test('new and changed proposals require capabilities, but immutable historical steps can be retained', () => {
  const legacy = spec(step())
  assert.ok(validatePlanSpec(legacy, undefined, { skipCapabilityRequirements: true }).ok)
  const strict = validatePlanSpec(legacy, undefined, { requireCapabilities: true })
  assert.equal(strict.ok, false)
  if (!strict.ok) assert.match(strict.errors.join(' '), /explicitly declare capabilities/)
  assert.ok(
    validatePlanSpec(legacy, undefined, {
      requireCapabilities: true,
      skipCapabilityRequirementsForStepIds: ['qc']
    }).ok
  )
  const changed = { ...legacy, steps: [...legacy.steps, step({ id: 'new' })] }
  const result = validatePlanSpec(changed, undefined, {
    requireCapabilities: true,
    skipCapabilityRequirementsForStepIds: ['qc']
  })
  assert.equal(result.ok, false)
  if (!result.ok)
    assert.match(result.errors.join(' '), /step "new" must explicitly declare capabilities/)
  assert.equal(
    validatePlanSpec(spec(step({ capabilities: ['compute'] })), undefined, {
      requireCapabilities: true,
      skipCapabilityRequirementsForStepIds: ['qc']
    }).ok,
    false
  )
})

test('historical whole-root write metadata remains recoverable; new or changed root aliases are invalid', () => {
  const legacy = spec(step({ access: 'write', writes: ['./'] }))
  const recovered = validatePlanSpec(legacy, undefined, { skipCapabilityRequirements: true })
  assert.ok(recovered.ok)
  assert.deepEqual(recovered.spec.steps[0]?.writes, ['.'])
  assert.ok(
    validatePlanSpec(recovered.spec, undefined, {
      requireCapabilities: true,
      skipCapabilityRequirementsForStepIds: ['qc']
    }).ok
  )
  const changed = spec(step({ access: 'write', capabilities: ['read', 'write'], writes: ['.'] }))
  assert.equal(validatePlanSpec(changed, undefined, { requireCapabilities: true }).ok, false)
})

const builtinDefinitions = ['General', 'Wrapper', 'PlanStep', 'ScientificAudit'].map((name) => {
  const path = fileURLToPath(new URL(`../resources/agents/${name}.md`, import.meta.url))
  return parsePhiAgent(path, readFileSync(path, 'utf8'), 'phi')
})

test('session definitions and actual scoped registration reject impossible named-agent operations', () => {
  const inspector = step({
    capabilities: ['read', 'compute'],
    instructions: 'Use inspect_dataset to count rows.'
  })
  assert.deepEqual(unavailablePlanStepTools(spec(inspector), builtinDefinitions), [])
  for (const agent of ['General', 'Wrapper']) {
    const missingInspector = unavailablePlanStepTools(
      spec({ ...inspector, agent }),
      builtinDefinitions
    )
    assert.match(missingInspector.join(' '), /missing inspect_dataset/)
  }
  assert.deepEqual(
    unavailablePlanStepTools(spec({ ...inspector, agent: 'ScientificAudit' }), builtinDefinitions),
    []
  )
  const general = builtinDefinitions.find((definition) => definition.name === 'General')!
  const spoofed = {
    ...general,
    tools: [...general.tools, 'inspect_dataset', 'wrapper_run', 'env_diagnose']
  }
  assert.equal(
    planStepDeclaredToolbox({ ...inspector, agent: 'General' }, spoofed).includes(
      'inspect_dataset'
    ),
    false
  )
  assert.match(
    unavailablePlanStepTools(spec({ ...inspector, agent: 'General' }), [spoofed]).join(' '),
    /inspect_dataset/
  )
  assert.match(
    unavailablePlanStepTools(
      spec(
        step({
          capabilities: ['read'],
          agent: 'General',
          instructions: 'Use env_diagnose to inspect the environment.'
        })
      ),
      [spoofed]
    ).join(' '),
    /env_diagnose/
  )
  const run = step({
    access: 'write',
    capabilities: ['read', 'compute', 'write'],
    instructions: 'Run Python to compute row counts.'
  })
  assert.deepEqual(
    unavailablePlanStepTools(spec({ ...run, agent: 'General' }), builtinDefinitions),
    []
  )
  const wrapper = { ...run, agent: 'Wrapper', instructions: 'Launch the analysis wrapper.' }
  assert.deepEqual(unavailablePlanStepTools(spec(wrapper), builtinDefinitions), [])
  assert.match(
    unavailablePlanStepTools(spec({ ...wrapper, agent: 'General' }), [spoofed]).join(' '),
    /wrapper_run/
  )
  assert.deepEqual(
    unavailablePlanStepTools(
      spec(
        step({
          agent: 'Wrapper',
          capabilities: ['read'],
          instructions: 'Use wrapper_search to inspect available wrappers.'
        })
      ),
      builtinDefinitions
    ),
    []
  )
  assert.match(
    unavailablePlanStepTools(
      spec(step({ agent: 'General', capabilities: ['read', 'compute'] })),
      builtinDefinitions
    ).join(' '),
    /inspect_dataset/
  )
  assert.equal(
    validatePlanSpec(
      spec({
        ...inspector,
        agent: 'ScientificAudit',
        capabilities: ['read'],
        instructions: 'Read existing evidence.'
      })
    ).ok,
    false
  )
  assert.deepEqual(
    unavailablePlanStepTools(spec({ ...inspector, agent: 'RetiredAgent' }), [], {
      skipStepIds: ['qc']
    }),
    []
  )
})

test('admission refuses empty effective read and unconfirmed dynamic skill tools', () => {
  const c = step({ agent: 'Custom', capabilities: ['read'] })
  assert.match(
    unavailablePlanStepTools(spec(c), [{ name: 'Custom', tools: ['bash', 'todo', 'write'] }]).join(
      ' '
    ),
    /effective read\/search tool/
  )
  const s = step({
    access: 'write',
    capabilities: ['read', 'compute', 'write'],
    instructions: 'Use skill_run to compute a result.'
  })
  assert.match(unavailablePlanStepTools(spec(s), builtinDefinitions).join(' '), /skill_run/)
  assert.deepEqual(
    unavailablePlanStepTools(spec(s), builtinDefinitions, { skillToolsAvailable: true }),
    []
  )
  const env = {
    ...s,
    agent: 'General',
    instructions: 'Use env_request to confirm the bound runtime.'
  }
  assert.match(unavailablePlanStepTools(spec(env), builtinDefinitions).join(' '), /env_request/)
  assert.deepEqual(
    unavailablePlanStepTools(spec(env), builtinDefinitions, { parentEnvironmentBound: true }),
    []
  )
})
