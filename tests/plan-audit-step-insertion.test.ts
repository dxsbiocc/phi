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
  ensureScientificAuditPlanStep,
  isScientificAuditStep,
  SCIENTIFIC_AUDIT_AGENT_NAME,
  SCIENTIFIC_AUDIT_STEP_ID_BASE
} from '../src/main/agent/plan/model/plan-audit-step'
import { createPlanRunState, reducePlanRun } from '../src/main/agent/plan/model/plan-run-state'
import { validatePlanSpec } from '../src/main/agent/plan/model/plan-spec'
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

function makeBranchingResearchPlan(): PlanSpec {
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
        hypothesisIds: ['h-isg']
      }),
      makeStep('step-c', {
        dependsOn: ['step-a'],
        access: 'write',
        writes: ['results/cxcl10.tsv'],
        hypothesisIds: ['h-cytokine']
      })
    ]
  }
}

test('ensureScientificAuditPlanStep appends read-only ScientificAudit depending on terminal DAG steps and selected hypotheses', () => {
  const input = makeBranchingResearchPlan()
  const result = ensureScientificAuditPlanStep(input)

  assert.equal(result.steps.length, 4)
  const auditStep = result.steps[3]
  assert.ok(auditStep)
  assert.equal(auditStep.id, SCIENTIFIC_AUDIT_STEP_ID_BASE)
  assert.equal(auditStep.agent, SCIENTIFIC_AUDIT_AGENT_NAME)
  assert.equal(auditStep.access, 'read')
  assert.equal(isScientificAuditStep(auditStep), true)
  assert.equal(isScientificAuditStep(result.steps[0]!), false)
  assert.deepEqual(auditStep.dependsOn, ['step-b', 'step-c'])
  assert.deepEqual(auditStep.hypothesisIds, ['h-isg', 'h-cytokine'])
  assert.match(auditStep.instructions, /\.phi-context\.json/)
  assert.match(auditStep.instructions, /pseudoreplication/i)
  assert.match(auditStep.acceptance, /Critical \/ Major \/ Minor \/ Verified/)

  const validated = validatePlanSpec(result)
  assert.equal(validated.ok, true)
})

test('ensureScientificAuditPlanStep integrates with researchQuestion plans through validatePlanSpec and buildStepPrompt', () => {
  const researchPlan: PlanSpec = {
    version: 1,
    goal: 'Quantify donor-level differential expression',
    researchQuestion: 'Which genes change significantly across donors?',
    steps: [makeStep('qc'), makeStep('de', { access: 'write', writes: ['results/de.tsv'] })]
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

test('ensureScientificAuditPlanStep leaves non-research plans untouched', () => {
  const ordinary: PlanSpec = {
    version: 1,
    goal: 'Refactor utility module',
    steps: [makeStep('read'), makeStep('edit', { dependsOn: ['read'], access: 'write' })]
  }

  const result = ensureScientificAuditPlanStep(ordinary)
  assert.equal(result, ordinary)
  assert.equal(result.steps.length, 2)
})

test('ensureScientificAuditPlanStep never duplicates an existing ScientificAudit step', () => {
  const once = ensureScientificAuditPlanStep(makeBranchingResearchPlan())
  const twice = ensureScientificAuditPlanStep(once)

  assert.equal(twice, once)
  assert.equal(twice.steps.filter(isScientificAuditStep).length, 1)
})

test('ensureScientificAuditPlanStep respects availableAgents and PLAN_MAX_STEPS', () => {
  const plan = makeBranchingResearchPlan()

  const withoutAuditSet = ensureScientificAuditPlanStep(plan, new Set(['PlanStep', 'Wrapper']))
  assert.equal(withoutAuditSet, plan)

  const withoutAuditMap = ensureScientificAuditPlanStep(
    plan,
    new Map<string, unknown>([['PlanStep', {}]])
  )
  assert.equal(withoutAuditMap, plan)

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
    steps: Array.from({ length: PLAN_MAX_STEPS }, (_, idx) => makeStep(`s-${idx + 1}`))
  }
  assert.equal(ensureScientificAuditPlanStep(maxedPlan), maxedPlan)
})

test('ensureScientificAuditPlanStep allocates collision-safe step IDs', () => {
  const planWithCollision: PlanSpec = {
    version: 1,
    goal: 'Research plan with colliding id',
    researchQuestion: 'Does signal hold under permutation?',
    steps: [
      makeStep('scientific-audit', { title: 'Custom prep step' }),
      makeStep('scientific-audit-2', { title: 'Second prep step' })
    ]
  }

  const result = ensureScientificAuditPlanStep(planWithCollision)
  assert.equal(result.steps.length, 3)
  assert.equal(result.steps[2]?.id, 'scientific-audit-3')
  assert.deepEqual(result.steps[2]?.dependsOn, ['scientific-audit', 'scientific-audit-2'])
})

test('buildAgentLeaderPrompt and main/rpc prompts document non-blocking subagent continuation and todo audit insertion', () => {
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
  assert.match(mainPlanPrompt, /agent: "ScientificAudit"/)

  const rpcPrompt =
    rpcWorkModePrompt('plan_execute', ['propose_plan_steps'], ['propose_plan_steps']) ?? ''
  assert.match(rpcPrompt, /ScientificAudit/)
  assert.match(rpcPrompt, /access: "read"/)
})

test('PlanReviewSteps and PlanStepRow show ScientificAudit badge and omit default PlanStep badge', () => {
  const specWithAudit = ensureScientificAuditPlanStep({
    version: 1,
    goal: 'Verify differential expression findings',
    researchQuestion: 'Is ISG15 elevated in treated donors?',
    steps: [
      makeStep('step-default', { title: 'Run DE model', agent: PLAN_DEFAULT_STEP_AGENT }),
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
        access: 'read',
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
