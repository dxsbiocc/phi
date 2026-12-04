import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import type { PhiAgentDefinition } from '../src/main/agent/agents/definition'
import { buildAgentLeaderPrompt } from '../src/main/agent/agents/leader-prompt'
import { buildPhiMainSystemPrompt } from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'
import { rpcWorkModePrompt } from '../src/main/agent/engine/phi-extension/lib/rpc-plan-prompt'
import { buildStepPrompt } from '../src/main/agent/plan/execution/step-prompt'
import {
  assessPlanAuditRisk,
  compileScientificAuditPlanStep,
  ensureScientificAuditPlanStep,
  isScientificAuditStep,
  SCIENTIFIC_AUDIT_AGENT_NAME,
  SCIENTIFIC_AUDIT_STEP_ID_BASE
} from '../src/main/agent/plan/model/plan-audit-step'
import { summarizeRunHypothesesForTimeline } from '../src/main/agent/plan/model/plan-round-chain'
import {
  createPlanRunState,
  reducePlanRun,
  validatePlanRunState
} from '../src/main/agent/plan/model/plan-run-state'
import { validatePlanSpec } from '../src/main/agent/plan/model/plan-spec'
import { planRunTimelineSnapshot } from '../src/main/agent/plan/plan-run-service'
import { compilePlanProvenanceReport } from '../src/main/agent/plan/provenance-report'
import { computeSyncPlanRunAuditSummary } from '../src/main/agent/verification/scientific-audit-packet'
import { PlanReviewSteps } from '../src/renderer/src/features/plan/components/PlanReviewSteps'
import { PlanStepRow } from '../src/renderer/src/features/plan/components/PlanStepRow'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import {
  PLAN_DEFAULT_STEP_AGENT,
  PLAN_MAX_STEPS,
  type PlanRunTimelineSnapshot,
  type PlanSpec,
  type PlanStep
} from '../src/shared/planRunTypes'

function makeStep(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: `Step ${id}`,
    instructions: `Execute ${id}`,
    acceptance: `Verify ${id}`,
    dependsOn: [],
    access: 'read',
    ...overrides
  }
}

function makeLinearResearchPlan(): PlanSpec {
  return {
    version: 1,
    goal: 'Evaluate interferon-response hypotheses',
    hypotheses: [
      {
        id: 'h-isg',
        statement: 'ISG15 is upregulated in donor-paired treated samples.',
        selected: true
      },
      {
        id: 'h-batch',
        statement: 'Observed variance is driven by sequencing batch.',
        selected: false
      },
      {
        id: 'h-cytokine',
        statement: 'CXCL10 tracks the same donor-level response.',
        selected: true
      }
    ],
    steps: [
      makeStep('step-a', { access: 'write', writes: ['results/qc.tsv'] }),
      makeStep('step-b', {
        dependsOn: ['step-a'],
        access: 'write',
        writes: ['results/de.tsv'],
        hypothesisIds: ['h-isg', 'h-cytokine']
      })
    ]
  }
}

function makeBottleneckResearchPlan(): PlanSpec {
  return {
    version: 1,
    goal: 'Build normalized cohort and run downstream modeling and plotting',
    hypotheses: [
      {
        id: 'h-isg',
        statement: 'ISG15 is upregulated in donor-paired treated samples.',
        statisticalUnit: 'donor',
        selected: true
      },
      {
        id: 'h-batch',
        statement: 'Observed variance is driven by sequencing batch.',
        selected: false
      }
    ],
    steps: [
      makeStep('prep', { access: 'write', writes: ['results/norm.tsv'] }),
      makeStep('model', {
        dependsOn: ['prep'],
        access: 'write',
        writes: ['results/model.tsv'],
        hypothesisIds: ['h-isg']
      }),
      makeStep('plot', {
        dependsOn: ['prep'],
        access: 'write',
        writes: ['results/plot.png'],
        hypothesisIds: ['h-isg']
      }),
      makeStep('independent', { access: 'read' })
    ]
  }
}

test('all-read research plan is classified as skip and incurs zero audit overhead', () => {
  const readOnlyResearch: PlanSpec = {
    version: 1,
    goal: 'Inspect sample sheet and count matrix headers',
    researchQuestion: 'What cohorts and columns are present in the input files?',
    steps: [
      makeStep('inspect-meta', { access: 'read' }),
      makeStep('inspect-counts', { access: 'read' })
    ]
  }

  const risk = assessPlanAuditRisk(readOnlyResearch)
  assert.equal(risk.tier, 'skip')
  assert.equal(risk.highRisk, false)
  assert.deepEqual(risk.targetStepIds, [])

  const result = ensureScientificAuditPlanStep(readOnlyResearch)
  assert.equal(result, readOnlyResearch)
  assert.equal(result.steps.length, 2)
})

test('high-risk research plan appends final read+compute audit depending on all direct reports', () => {
  const input = makeLinearResearchPlan()
  const risk = assessPlanAuditRisk(input)
  assert.equal(risk.tier, 'final')
  assert.equal(risk.highRisk, true)
  assert.deepEqual(risk.targetStepIds, ['step-a', 'step-b'])

  const result = ensureScientificAuditPlanStep(input)
  assert.equal(result.steps.length, 3)
  const auditStep = result.steps[2]!
  assert.equal(auditStep.id, SCIENTIFIC_AUDIT_STEP_ID_BASE)
  assert.equal(auditStep.agent, SCIENTIFIC_AUDIT_AGENT_NAME)
  assert.equal(auditStep.access, 'read')
  assert.deepEqual(auditStep.capabilities, ['read', 'compute'])
  assert.equal(isScientificAuditStep(auditStep), true)
  assert.equal(isScientificAuditStep(result.steps[0]!), false)
  assert.deepEqual(auditStep.dependsOn, ['step-a', 'step-b'])
  assert.deepEqual(auditStep.hypothesisIds, ['h-isg', 'h-cytokine'])
  assert.match(auditStep.instructions, /\.phi-context\.json/)
  assert.match(auditStep.instructions, /pseudoreplication/i)
  assert.match(auditStep.acceptance, /Critical \/ Major \/ Minor \/ Verified/)

  const validated = validatePlanSpec(result)
  assert.equal(validated.ok, true)
})

test('read+compute scientific claims cannot skip audit; write permissions do not determine scientific risk', () => {
  const input = makeBottleneckResearchPlan()
  const readCompute = {
    ...input,
    auditDecision: {
      skip: true,
      afterStepIds: ['prep'],
      rationale: 'Attempted premature checkpoint'
    },
    steps: input.steps.map((step): PlanStep => {
      const readStep: PlanStep = { ...step, access: 'read', capabilities: ['read', 'compute'] }
      delete readStep.writes
      return readStep
    })
  }
  const risk = assessPlanAuditRisk(readCompute)
  assert.equal(risk.tier, 'final')
  assert.equal(risk.highRisk, true)
  assert.deepEqual(risk.targetStepIds, ['prep', 'model', 'plot', 'independent'])
  assert.deepEqual(assessPlanAuditRisk(input), risk)

  const result = ensureScientificAuditPlanStep(readCompute)
  assert.equal(result.steps.length, 5)
  assert.equal(result.steps.filter(isScientificAuditStep).length, 1)
  assert.equal(result.auditDecision?.skip, false)
  assert.equal(result.auditDecision?.afterStepIds, undefined)
  const byId = new Map(result.steps.map((step) => [step.id, step]))
  const auditStep = byId.get(SCIENTIFIC_AUDIT_STEP_ID_BASE)
  assert.ok(auditStep)
  assert.deepEqual(auditStep.capabilities, ['read', 'compute'])
  assert.deepEqual(auditStep.dependsOn, ['prep', 'model', 'plot', 'independent'])
  assert.deepEqual(byId.get('model')?.dependsOn, ['prep'])
  assert.deepEqual(byId.get('plot')?.dependsOn, ['prep'])
  assert.deepEqual(byId.get('independent')?.dependsOn, [])
  assert.equal(validatePlanSpec(result).ok, true)
})

test('explicit scientific input contracts trigger audit even if no researchQuestion or write is present', () => {
  const spec: PlanSpec = {
    version: 1,
    goal: 'Verify existing artifact context',
    steps: [
      makeStep('check', {
        capabilities: ['read', 'compute'],
        inputContracts: [{ path: 'input.tsv', requireSampleMatchWith: 'samples.tsv' }]
      })
    ]
  }
  assert.equal(assessPlanAuditRisk(spec).highRisk, true)
  assert.deepEqual(ensureScientificAuditPlanStep(spec).steps.at(-1)?.dependsOn, ['check'])
})

test('a scientific question alone is high-risk unless it is plainly routine inventory', () => {
  const question: PlanSpec = {
    version: 1,
    goal: 'Evaluate result',
    researchQuestion: 'Which numeric estimates differ across groups?',
    steps: [makeStep('stats', { capabilities: ['read', 'compute'] })],
    auditDecision: { skip: true }
  }
  assert.equal(assessPlanAuditRisk(question).highRisk, true)
  assert.equal(
    ensureScientificAuditPlanStep(question).steps.filter(isScientificAuditStep).length,
    1
  )
  for (const researchQuestion of [
    '列出所有列名',
    '矩阵有多少行列',
    'What are matrix dimensions?',
    'How many rows/columns?'
  ]) {
    const inventory = { ...question, researchQuestion }
    assert.equal(assessPlanAuditRisk(inventory).tier, 'skip')
    assert.equal(ensureScientificAuditPlanStep(inventory), inventory)
  }
  const compound = {
    ...question,
    researchQuestion: 'What columns are present in the files and what association exists?'
  }
  assert.equal(assessPlanAuditRisk(compound).highRisk, true)
})

test('ensureScientificAuditPlanStep integrates with researchQuestion plans through validatePlanSpec and buildStepPrompt', () => {
  const researchPlan: PlanSpec = {
    version: 1,
    goal: 'Quantify donor-level differential expression',
    researchQuestion: 'Which genes change significantly across donors?',
    steps: [
      makeStep('qc', { access: 'write', writes: ['results/qc.tsv'] }),
      makeStep('de', { access: 'write', writes: ['results/de.tsv'] })
    ]
  }

  const withAudit = ensureScientificAuditPlanStep(researchPlan)
  assert.equal(withAudit.steps.length, 3)
  const auditStep = withAudit.steps[2]!
  assert.equal(auditStep.agent, SCIENTIFIC_AUDIT_AGENT_NAME)
  assert.equal(auditStep.access, 'read')
  assert.deepEqual(auditStep.dependsOn, ['qc', 'de'])

  const validated = validatePlanSpec(withAudit)
  assert.equal(validated.ok, true)

  let state = createPlanRunState({
    id: 'run-research-audit',
    sessionId: 'session-1',
    spec: withAudit,
    now: '2026-12-03T00:00:00.000Z'
  })
  for (const upstreamId of ['qc', 'de']) {
    state = reducePlanRun(state, {
      type: 'step_launched',
      stepId: upstreamId,
      agentRunId: `agent-${upstreamId}`,
      at: '2026-12-03T00:00:01.000Z'
    })
    state = reducePlanRun(state, {
      type: 'step_succeeded',
      stepId: upstreamId,
      report: { status: 'completed', text: `Finished ${upstreamId}`, missingInputs: [] },
      at: '2026-12-03T00:00:02.000Z'
    })
  }
  const prompt = buildStepPrompt(state, auditStep.id)
  assert.match(prompt, /### qc: Step qc/)
  assert.match(prompt, /### de: Step de/)
  assert.match(prompt, /Finished de/)
})

test('auditDecision.skip is honored on low-risk plans and overridden on high-risk plans', () => {
  const lowRiskPlan: PlanSpec = {
    version: 1,
    goal: 'Write quick exploratory summary note',
    researchQuestion: 'What files exist in data/?',
    auditDecision: { skip: true, rationale: 'Low-risk inventory note only' },
    steps: [makeStep('note', { access: 'write', writes: ['notes/inventory.md'] })]
  }
  assert.equal(assessPlanAuditRisk(lowRiskPlan).highRisk, false)
  assert.equal(ensureScientificAuditPlanStep(lowRiskPlan), lowRiskPlan)

  const highRiskHypothesesPlan: PlanSpec = {
    ...makeLinearResearchPlan(),
    auditDecision: { skip: true, rationale: 'Attempted skip on hypothesis-testing plan' }
  }
  assert.equal(assessPlanAuditRisk(highRiskHypothesesPlan).highRisk, true)
  const overriddenHyp = ensureScientificAuditPlanStep(highRiskHypothesesPlan)
  assert.equal(overriddenHyp.steps.filter(isScientificAuditStep).length, 1)

  const highRiskChecksPlan: PlanSpec = {
    version: 1,
    goal: 'Generate verified DE table',
    researchQuestion: 'Which genes pass FDR < 0.05?',
    auditDecision: { skip: true, rationale: 'Attempted skip despite objective checks' },
    steps: [
      makeStep('de', {
        access: 'write',
        writes: ['results/de.tsv'],
        checks: [{ kind: 'file_exists', path: 'results/de.tsv' }]
      })
    ]
  }
  assert.equal(assessPlanAuditRisk(highRiskChecksPlan).highRisk, true)
  const overriddenChecks = ensureScientificAuditPlanStep(highRiskChecksPlan)
  assert.equal(overriddenChecks.steps.filter(isScientificAuditStep).length, 1)
})

test('auditDecision.afterStepIds places gate after requested step and rewires downstream dependents', () => {
  const customGatePlan: PlanSpec = {
    version: 1,
    goal: 'Multi-step inventory pipeline with optional audit checkpoint',
    auditDecision: {
      afterStepIds: ['step-a'],
      rationale: 'Check input inventory before formatting'
    },
    steps: [
      makeStep('step-a', { access: 'write', writes: ['results/norm.tsv'] }),
      makeStep('step-b', {
        dependsOn: ['step-a'],
        access: 'write',
        writes: ['results/de.tsv']
      })
    ]
  }

  const withGate = ensureScientificAuditPlanStep(customGatePlan)
  assert.equal(withGate.steps.length, 3)
  const byId = new Map(withGate.steps.map((step) => [step.id, step]))
  assert.deepEqual(byId.get(SCIENTIFIC_AUDIT_STEP_ID_BASE)?.dependsOn, ['step-a'])
  assert.deepEqual(byId.get('step-b')?.dependsOn, [SCIENTIFIC_AUDIT_STEP_ID_BASE])
  assert.equal(validatePlanSpec(withGate).ok, true)
})

test('validatePlanSpec validates and normalizes auditDecision and cloneSpec preserves it', () => {
  const valid = validatePlanSpec({
    version: 1,
    goal: 'Validate auditDecision normalization',
    auditDecision: {
      skip: false,
      rationale: '  Audit after preprocessing  ',
      afterStepIds: ['prep', 'prep']
    },
    steps: [makeStep('prep', { access: 'write' })]
  })
  assert.equal(valid.ok, true)
  if (valid.ok) {
    assert.deepEqual(valid.spec.auditDecision, {
      skip: false,
      rationale: 'Audit after preprocessing',
      afterStepIds: ['prep']
    })
    const state = createPlanRunState({
      id: 'run-clone-audit',
      sessionId: 'sess-1',
      spec: valid.spec,
      now: '2026-12-03T00:00:00.000Z'
    })
    valid.spec.auditDecision?.afterStepIds?.push('mutated')
    assert.deepEqual(state.spec.auditDecision?.afterStepIds, ['prep'])
    assert.ok(validatePlanRunState(JSON.parse(JSON.stringify(state))))
  }

  const badRef = validatePlanSpec({
    version: 1,
    goal: 'Missing step ref',
    auditDecision: { afterStepIds: ['nonexistent'] },
    steps: [makeStep('prep', { access: 'write' })]
  })
  assert.equal(badRef.ok, false)
  if (!badRef.ok) {
    assert.ok(badRef.errors.some((e) => e.includes('auditDecision.afterStepIds')))
  }

  const tooMany = validatePlanSpec({
    version: 1,
    goal: 'Too many afterStepIds',
    auditDecision: { afterStepIds: ['s1', 's2', 's3', 's4', 's5'] },
    steps: ['s1', 's2', 's3', 's4', 's5'].map((id) => makeStep(id, { access: 'write' }))
  })
  assert.equal(tooMany.ok, false)

  const longRationale = validatePlanSpec({
    version: 1,
    goal: 'Too long rationale',
    auditDecision: { rationale: 'x'.repeat(301) },
    steps: [makeStep('s1')]
  })
  assert.equal(longRationale.ok, false)
})

test('ensureScientificAuditPlanStep leaves non-research plans untouched and never duplicates audit steps', () => {
  const ordinary: PlanSpec = {
    version: 1,
    goal: 'Refactor utility module',
    steps: [makeStep('read'), makeStep('edit', { dependsOn: ['read'], access: 'write' })]
  }
  assert.equal(assessPlanAuditRisk(ordinary).tier, 'skip')
  assert.equal(ensureScientificAuditPlanStep(ordinary), ordinary)

  const once = ensureScientificAuditPlanStep(makeBottleneckResearchPlan())
  const twice = ensureScientificAuditPlanStep(once)
  assert.equal(twice, once)
  assert.equal(twice.steps.filter(isScientificAuditStep).length, 1)
})

test('ensureScientificAuditPlanStep respects availableAgents, PLAN_MAX_STEPS, and collision-safe IDs', () => {
  const plan = makeLinearResearchPlan()

  for (const agents of [
    new Set(['PlanStep', 'Wrapper']),
    new Map<string, unknown>([['PlanStep', {}]])
  ]) {
    const unavailable = compileScientificAuditPlanStep(plan, agents)
    assert.equal(unavailable.ok, false)
    if (!unavailable.ok) assert.match(unavailable.errors[0]!, /unavailable/)
  }
  const routine: PlanSpec = { version: 1, goal: 'Read file', steps: [makeStep('read')] }
  assert.deepEqual(compileScientificAuditPlanStep(routine, new Set(['PlanStep'])), {
    ok: true,
    spec: routine
  })
  const withAuditMap = ensureScientificAuditPlanStep(
    plan,
    new Map<string, unknown>([
      ['PlanStep', {}],
      [SCIENTIFIC_AUDIT_AGENT_NAME, {}]
    ])
  )
  assert.equal(withAuditMap.steps.length, plan.steps.length + 1)

  const maxedPlan: PlanSpec = {
    version: 1,
    goal: 'Max-length research plan',
    researchQuestion: 'Are all 20 independent checks clean?',
    steps: Array.from({ length: PLAN_MAX_STEPS }, (_, idx) =>
      makeStep(`s-${idx + 1}`, { access: 'write' })
    )
  }
  const capped = compileScientificAuditPlanStep(maxedPlan)
  assert.equal(capped.ok, false)
  if (!capped.ok) assert.match(capped.errors[0]!, /reserve one independent audit slot/)

  const planWithCollision: PlanSpec = {
    version: 1,
    goal: 'Research plan with colliding id',
    researchQuestion: 'Does signal hold under permutation?',
    steps: [
      makeStep('scientific-audit', { title: 'Custom prep step', access: 'write' }),
      makeStep('scientific-audit-2', { title: 'Second prep step', access: 'write' })
    ]
  }
  const collided = ensureScientificAuditPlanStep(planWithCollision)
  assert.equal(collided.steps.length, 3)
  assert.equal(collided.steps[2]?.id, 'scientific-audit-3')
  assert.deepEqual(collided.steps[2]?.dependsOn, ['scientific-audit', 'scientific-audit-2'])
})

test('manual high-risk audit cannot hide later reports or omit bounded compute', () => {
  const original = makeLinearResearchPlan()
  const early = makeStep('audit', {
    agent: SCIENTIFIC_AUDIT_AGENT_NAME,
    capabilities: ['read', 'compute'],
    dependsOn: ['step-a']
  })
  const incomplete = { ...original, steps: [...original.steps, early] }
  assert.equal(compileScientificAuditPlanStep(incomplete).ok, false)
  const badCaps = {
    ...original,
    steps: [
      ...original.steps,
      {
        ...early,
        capabilities: ['read'] as PlanStep['capabilities'],
        dependsOn: ['step-a', 'step-b']
      }
    ]
  }
  assert.equal(compileScientificAuditPlanStep(badCaps).ok, false)
  const complete = {
    ...original,
    steps: [...original.steps, { ...early, dependsOn: ['step-a', 'step-b'] }]
  }
  assert.deepEqual(compileScientificAuditPlanStep(complete), { ok: true, spec: complete })
  assert.deepEqual(
    compileScientificAuditPlanStep(complete, new Set(['PlanStep']), {
      retainedHistoricalStepIds: ['audit']
    }),
    { ok: true, spec: complete }
  )
  assert.equal(
    compileScientificAuditPlanStep(incomplete, new Set(['PlanStep']), {
      retainedHistoricalStepIds: ['audit']
    }).ok,
    false
  )
  const retained = compileScientificAuditPlanStep(incomplete, undefined, {
    retainedHistoricalStepIds: ['audit']
  })
  assert.equal(retained.ok, true)
  if (retained.ok) {
    assert.equal(
      retained.spec.steps.find((step) => step.id === 'audit'),
      early
    )
    assert.equal(retained.spec.steps.filter(isScientificAuditStep).length, 2)
    assert.deepEqual(retained.spec.steps.at(-1)?.dependsOn, ['step-a', 'step-b', 'audit'])
    assert.equal(validatePlanSpec(retained.spec).ok, true)
  }
  const incompleteHistoricalFinal = compileScientificAuditPlanStep(complete, undefined, {
    retainedHistoricalStepIds: ['audit'],
    incompleteAuditStepIds: ['audit']
  })
  assert.equal(incompleteHistoricalFinal.ok, true)
  if (incompleteHistoricalFinal.ok) {
    assert.equal(incompleteHistoricalFinal.spec.steps.filter(isScientificAuditStep).length, 2)
    assert.deepEqual(incompleteHistoricalFinal.spec.steps.at(-1)?.dependsOn, [
      'step-a',
      'step-b',
      'audit'
    ])
  }
  // A caller cannot treat a new audit as incomplete historical data.
  assert.deepEqual(
    compileScientificAuditPlanStep(complete, undefined, { incompleteAuditStepIds: ['audit'] }),
    { ok: true, spec: complete }
  )
  // An unrelated retained ID is never authority to bypass audit placement.
  assert.equal(
    compileScientificAuditPlanStep(incomplete, undefined, { retainedHistoricalStepIds: ['step-a'] })
      .ok,
    false
  )
})

test('optional multi-target checkpoint does not create a cycle through a target ancestor', () => {
  const spec: PlanSpec = {
    version: 1,
    goal: 'Optional low-risk checkpoint',
    auditDecision: { afterStepIds: ['a', 'c'] },
    steps: [
      makeStep('a'),
      makeStep('b', { dependsOn: ['a'] }),
      makeStep('c', { dependsOn: ['b'] }),
      makeStep('after-a', { dependsOn: ['a'] }),
      makeStep('after-c', { dependsOn: ['c'] })
    ]
  }
  const compiled = ensureScientificAuditPlanStep(spec)
  assert.equal(validatePlanSpec(compiled).ok, true)
  assert.deepEqual(compiled.steps.find((step) => step.id === 'b')?.dependsOn, ['a'])
  assert.deepEqual(compiled.steps.find((step) => step.id === 'after-a')?.dependsOn, [
    SCIENTIFIC_AUDIT_STEP_ID_BASE
  ])
  assert.deepEqual(compiled.steps.find((step) => step.id === 'after-c')?.dependsOn, [
    SCIENTIFIC_AUDIT_STEP_ID_BASE
  ])
})

test('summarizeRunHypothesesForTimeline uses fast O(H) path while running and shares precompiled provenance when completed', () => {
  const spec: PlanSpec = {
    version: 1,
    goal: 'Test hot-path timeline summarization',
    researchQuestion: 'Does marker X increase under treatment?',
    hypotheses: [
      {
        id: 'h1',
        statement: 'Marker X increases',
        selected: true,
        origin: 'initial',
        falsificationCriteria: 'log2FC <= 0'
      }
    ],
    steps: [makeStep('s1', { access: 'write', writes: ['results/x.tsv'], hypothesisIds: ['h1'] })]
  }

  let state = createPlanRunState({
    id: 'run-hotpath',
    sessionId: 'sess-1',
    spec,
    now: '2026-12-03T00:00:00.000Z'
  })
  const runningSummaries = summarizeRunHypothesesForTimeline(state)
  assert.deepEqual(runningSummaries, [
    {
      id: 'h1',
      statement: 'Marker X increases',
      selected: true,
      origin: 'initial',
      falsificationCriteria: 'log2FC <= 0',
      verdict: 'untested'
    }
  ])
  assert.equal(planRunTimelineSnapshot(state).auditSummary, undefined)

  state = reducePlanRun(state, {
    type: 'step_launched',
    stepId: 's1',
    agentRunId: 'agent-1',
    at: '2026-12-03T00:00:01.000Z'
  })
  state = reducePlanRun(state, {
    type: 'step_succeeded',
    stepId: 's1',
    report: { status: 'completed', text: 'Done', missingInputs: [] },
    at: '2026-12-03T00:00:02.000Z'
  })
  assert.equal(state.status, 'completed')

  const precompiled = compilePlanProvenanceReport({ state, includeWrapperStore: false })
  const fromBundleHyp = summarizeRunHypothesesForTimeline(state, precompiled)
  const fromBundleAudit = computeSyncPlanRunAuditSummary(state, precompiled)
  const snapshot = planRunTimelineSnapshot(state)
  assert.deepEqual(snapshot.hypotheses, fromBundleHyp)
  assert.deepEqual(snapshot.auditSummary, fromBundleAudit)
  assert.ok(snapshot.auditSummary)
})

test('buildAgentLeaderPrompt and main/rpc prompts document non-blocking subagent continuation and adaptive audit', () => {
  const auditSpecialist: PhiAgentDefinition = {
    name: SCIENTIFIC_AUDIT_AGENT_NAME,
    description: 'Independent read-only scientific auditor.',
    tools: ['read', 'glob', 'grep', 'find'],
    skills: [],
    visibility: 'entry',
    warnings: [],
    systemPrompt: 'Audit outputs read-only.',
    source: 'phi',
    filePath: '/agents/ScientificAudit.md'
  }
  const leaderPrompt = buildAgentLeaderPrompt([auditSpecialist])
  assert.match(leaderPrompt, /background: true/)
  assert.match(leaderPrompt, /<phi_agent_run_finished>/)
  assert.match(leaderPrompt, /background: false/)
  assert.match(leaderPrompt, /Phi sends you a message with its report/)
  assert.match(leaderPrompt, /todo/i)
  assert.match(leaderPrompt, /ScientificAudit/)

  const mainPlanPrompt = buildPhiMainSystemPrompt([], { workMode: 'plan_execute' }).join('\n')
  assert.match(mainPlanPrompt, /<phi_agent_run_finished>/)
  assert.match(mainPlanPrompt, /todo.*ScientificAudit|ScientificAudit.*todo/i)
  assert.match(mainPlanPrompt, /ScientificAudit/)
  assert.match(mainPlanPrompt, /auditDecision/)

  const rpcPrompt =
    rpcWorkModePrompt('plan_execute', ['propose_plan_steps'], ['propose_plan_steps']) ?? ''
  assert.match(rpcPrompt, /ScientificAudit/)
  assert.match(rpcPrompt, /auditDecision/)
  assert.match(rpcPrompt, /afterStepIds/)
  assert.match(rpcPrompt, /skip: true/)
})

test('PlanReviewSteps and PlanStepRow show ScientificAudit badge and omit default PlanStep badge', () => {
  const specWithAudit = ensureScientificAuditPlanStep({
    version: 1,
    goal: 'Verify differential expression findings',
    researchQuestion: 'Is ISG15 elevated in treated donors?',
    steps: [
      makeStep('step-default', {
        title: 'Run DE model',
        access: 'write',
        agent: PLAN_DEFAULT_STEP_AGENT
      }),
      makeStep('step-unset', { title: 'Summarize QC' })
    ]
  })

  setUiLanguage('en')
  const reviewMarkupEn = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanReviewSteps, { plan: specWithAudit })
    )
  )
  assert.match(reviewMarkupEn, /data-phi-step-agent="ScientificAudit"/)
  assert.match(reviewMarkupEn, /aria-label="Agent: ScientificAudit"/)
  assert.doesNotMatch(reviewMarkupEn, /data-phi-step-agent="PlanStep"/)

  setUiLanguage('zh-CN')
  const reviewMarkupZh = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanReviewSteps, { plan: specWithAudit })
    )
  )
  assert.match(reviewMarkupZh, /aria-label="智能体：ScientificAudit"/)

  const run: PlanRunTimelineSnapshot = {
    id: 'plan-audit-row-1',
    status: 'running',
    replans: 0,
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:05.000Z',
    goal: specWithAudit.goal,
    steps: [
      {
        id: 'step-default',
        title: 'Run DE model',
        access: 'write',
        dependsOn: [],
        agent: PLAN_DEFAULT_STEP_AGENT,
        status: 'done',
        attempts: 1,
        missingInputs: []
      },
      {
        id: SCIENTIFIC_AUDIT_STEP_ID_BASE,
        title: 'Independent scientific audit',
        access: 'read',
        dependsOn: ['step-default'],
        agent: SCIENTIFIC_AUDIT_AGENT_NAME,
        status: 'pending',
        attempts: 0,
        missingInputs: []
      }
    ]
  }

  setUiLanguage('en')
  const defaultRowMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanStepRow, {
        run,
        step: run.steps[0]!,
        index: 0,
        details: null,
        disabled: false,
        cwd: '/workspace',
        loadDetails: async () => null,
        onRetry: () => undefined,
        onSkip: () => undefined,
        onStop: () => undefined
      })
    )
  )
  assert.doesNotMatch(defaultRowMarkup, /data-phi-step-agent=/)

  const auditRowMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanStepRow, {
        run,
        step: run.steps[1]!,
        index: 1,
        details: null,
        disabled: false,
        cwd: '/workspace',
        loadDetails: async () => null,
        onRetry: () => undefined,
        onSkip: () => undefined,
        onStop: () => undefined,
        isLast: true
      })
    )
  )
  assert.match(auditRowMarkup, /data-phi-step-agent="ScientificAudit"/)
  assert.match(auditRowMarkup, /aria-label="Agent: ScientificAudit"/)
  assert.match(auditRowMarkup, />ScientificAudit</)
})
