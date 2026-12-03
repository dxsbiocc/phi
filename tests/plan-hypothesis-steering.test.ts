import assert from 'node:assert/strict'
import test from 'node:test'

import { scientificReport } from '../src/main/agent/agents/research-handoff'
import { planRunContinuationPrompt } from '../src/main/agent/agents/run-continue'
import {
  buildCampaignRoundChain,
  resolvePlanRoundMetadata,
  summarizeRunHypothesesForTimeline
} from '../src/main/agent/plan/model/plan-round-chain'
import {
  createPlanRunState,
  reducePlanRun,
  validatePlanRunState
} from '../src/main/agent/plan/model/plan-run-state'
import { validatePlanSpec } from '../src/main/agent/plan/model/plan-spec'
import {
  createPlanRunService,
  planRunTimelineSnapshot
} from '../src/main/agent/plan/plan-run-service'
import { compilePlanProvenanceReport } from '../src/main/agent/plan/provenance-report'
import type { PlanRunState, PlanSpec, PlanStep } from '../src/shared/planRunTypes'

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

test('validatePlanSpec accepts valid round metadata and hypothesis lineage fields', () => {
  const result = validatePlanSpec({
    version: 1,
    goal: 'Follow up on donor-paired IFN mechanism',
    researchQuestion: 'Does JAK/STAT inhibition abolish the donor-paired ISG signature?',
    campaignId: ' camp-ifn-001 ',
    roundIndex: 2,
    parentRunId: ' prun-round-1 ',
    hypotheses: [
      {
        id: 'h1-refined',
        statement: 'JAK1 inhibition eliminates ISG15 induction across all donors',
        selected: true,
        origin: 'agent_proposed',
        parentHypothesisId: ' h1 ',
        falsificationCriteria: 'ISG15 remains > 2-fold upregulated under JAK1 blockade'
      },
      {
        id: 'h2-edited',
        statement: 'Monocyte proportion explains residual variance after JAK1 blockade',
        selected: true,
        origin: 'user_edited',
        parentHypothesisId: 'h2'
      },
      {
        id: 'h3-custom',
        statement: 'Technical batch effect drives baseline ISG15 variance',
        selected: false,
        origin: 'user_custom'
      }
    ],
    steps: [makeStep('s1', { hypothesisIds: ['h1-refined', 'h2-edited'] })]
  })

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.spec.campaignId, 'camp-ifn-001')
  assert.equal(result.spec.roundIndex, 2)
  assert.equal(result.spec.parentRunId, 'prun-round-1')
  assert.equal(result.spec.hypotheses?.[0]?.origin, 'agent_proposed')
  assert.equal(result.spec.hypotheses?.[0]?.parentHypothesisId, 'h1')
  assert.equal(result.spec.hypotheses?.[1]?.origin, 'user_edited')
  assert.equal(result.spec.hypotheses?.[1]?.parentHypothesisId, 'h2')
  assert.equal(result.spec.hypotheses?.[2]?.origin, 'user_custom')
  assert.equal(result.spec.hypotheses?.[2]?.parentHypothesisId, undefined)
})

test('validatePlanSpec rejects invalid round fields and hypothesis lineage fields', () => {
  const result = validatePlanSpec({
    version: 1,
    goal: 'Invalid round metadata test',
    campaignId: 'bad\ncampaign',
    roundIndex: 0,
    parentRunId: 'a'.repeat(129),
    hypotheses: [
      {
        id: 'h1',
        statement: 'Hypothesis with invalid lineage',
        selected: true,
        origin: 'fabricated_origin',
        parentHypothesisId: 'bad\x00parent'
      },
      {
        id: 'h2',
        statement: 'Hypothesis with overly long parent id',
        selected: false,
        origin: 'initial',
        parentHypothesisId: 'p'.repeat(65)
      }
    ],
    steps: [makeStep('s1')]
  })

  assert.equal(result.ok, false)
  if (result.ok) return
  const joined = result.errors.join('\n')
  assert.match(joined, /campaignId must not contain control characters/)
  assert.match(joined, /roundIndex must be an integer between 1 and 99/)
  assert.match(joined, /parentRunId must be at most 128 characters/)
  assert.match(joined, /hypotheses\[0\]\.origin must be one of/)
  assert.match(joined, /hypotheses\[0\]\.parentHypothesisId must not contain control characters/)
  assert.match(joined, /hypotheses\[1\]\.parentHypothesisId must be at most 64 characters/)

  const overMaxRound = validatePlanSpec({
    version: 1,
    goal: 'Round 100 rejected',
    roundIndex: 100,
    steps: [makeStep('s1')]
  })
  assert.equal(overMaxRound.ok, false)
})

test('resolvePlanRoundMetadata assigns Round 1, inherits campaignId and increments roundIndex, and leaves non-research plans untouched', () => {
  const plainSpec: PlanSpec = {
    version: 1,
    goal: 'Format utility script',
    steps: [makeStep('s1')]
  }
  assert.deepEqual(resolvePlanRoundMetadata(plainSpec, 'run-plain'), {})

  const round1Spec: PlanSpec = {
    version: 1,
    goal: 'Initial hypothesis screen',
    hypotheses: [{ id: 'h1', statement: 'Primary mechanism', selected: true, origin: 'initial' }],
    steps: [makeStep('s1', { hypothesisIds: ['h1'] })]
  }
  assert.deepEqual(resolvePlanRoundMetadata(round1Spec, 'run-1'), {
    campaignId: 'run-1',
    roundIndex: 1
  })

  const previousRuns = [{ id: 'run-1', campaignId: 'run-1', roundIndex: 1 }]
  const branchASpec: PlanSpec = {
    version: 1,
    goal: 'Follow-up branch A',
    parentRunId: 'run-1',
    hypotheses: [
      {
        id: 'h1-a',
        statement: 'Pathway branch A',
        selected: true,
        origin: 'agent_proposed',
        parentHypothesisId: 'h1'
      }
    ],
    steps: [makeStep('s1', { hypothesisIds: ['h1-a'] })]
  }
  const branchBSpec: PlanSpec = {
    version: 1,
    goal: 'Follow-up branch B',
    parentRunId: 'run-1',
    hypotheses: [
      {
        id: 'h1-b',
        statement: 'Pathway branch B',
        selected: true,
        origin: 'user_custom'
      }
    ],
    steps: [makeStep('s1', { hypothesisIds: ['h1-b'] })]
  }
  assert.deepEqual(resolvePlanRoundMetadata(branchASpec, 'run-2a', previousRuns), {
    campaignId: 'run-1',
    roundIndex: 2,
    parentRunId: 'run-1'
  })
  assert.deepEqual(resolvePlanRoundMetadata(branchBSpec, 'run-2b', previousRuns), {
    campaignId: 'run-1',
    roundIndex: 2,
    parentRunId: 'run-1'
  })

  const round3Spec: PlanSpec = {
    version: 1,
    goal: 'Third round off branch A',
    parentRunId: 'run-2a',
    steps: [makeStep('s1')]
  }
  assert.deepEqual(
    resolvePlanRoundMetadata(round3Spec, 'run-3', [
      ...previousRuns,
      { id: 'run-2a', campaignId: 'run-1', roundIndex: 2 }
    ]),
    {
      campaignId: 'run-1',
      roundIndex: 3,
      parentRunId: 'run-2a'
    }
  )
})

test('createPlanRunService auto-inherits campaignId and increments roundIndex across multi-round runs', async () => {
  const stored = new Map<string, PlanRunState>()
  let nextId = 0
  const ids = ['run-r1', 'run-r2a', 'run-r2b']
  const service = createPlanRunService({
    engine: {
      agentRuns: {
        start: async () => ({ runId: `agent-${nextId}` }),
        stop: async () => undefined
      }
    },
    completions: {
      expect: async () => new Promise(() => undefined),
      deliver: () => false,
      abandonSession: () => undefined
    },
    resolveRuntimeSessionId: () => 'runtime-1',
    store: {
      write: (state) => {
        stored.set(state.id, state)
      },
      read: (_sessionId, runId) => stored.get(runId) ?? null,
      list: () => [...stored.values()],
      listUnfinished: () => []
    },
    timeline: { append: (_sessionId, event) => event, broadcast: () => undefined },
    continueConversation: () => undefined,
    logError: (error) => assert.fail(String(error)),
    clock: () => '2026-12-03T00:00:00.000Z',
    ids: () => ids[nextId++]!
  })

  const round1 = await service.startFromApprovedPlan('phi-1', {
    version: 1,
    goal: 'Round 1 cohort test',
    hypotheses: [{ id: 'h1', statement: 'H1 initial', selected: true, origin: 'initial' }],
    steps: [makeStep('s1', { hypothesisIds: ['h1'] })]
  })
  assert.equal(round1.campaignId, 'run-r1')
  assert.equal(round1.roundIndex, 1)
  assert.equal(round1.parentRunId, undefined)

  const round2a = await service.startFromApprovedPlan('phi-1', {
    version: 1,
    goal: 'Round 2 branch A',
    parentRunId: round1.id,
    hypotheses: [
      {
        id: 'h1-a',
        statement: 'H1 branch A',
        selected: true,
        origin: 'agent_proposed',
        parentHypothesisId: 'h1'
      }
    ],
    steps: [makeStep('s1', { hypothesisIds: ['h1-a'] })]
  })
  assert.equal(round2a.campaignId, 'run-r1')
  assert.equal(round2a.roundIndex, 2)
  assert.equal(round2a.parentRunId, 'run-r1')

  const round2b = await service.startFromApprovedPlan('phi-1', {
    version: 1,
    goal: 'Round 2 branch B',
    parentRunId: round1.id,
    hypotheses: [
      {
        id: 'h1-b',
        statement: 'H1 branch B',
        selected: true,
        origin: 'user_custom'
      }
    ],
    steps: [makeStep('s1', { hypothesisIds: ['h1-b'] })]
  })
  assert.equal(round2b.campaignId, 'run-r1')
  assert.equal(round2b.roundIndex, 2)
  assert.equal(round2b.parentRunId, 'run-r1')

  const roundTripped = validatePlanRunState(JSON.parse(JSON.stringify(round2a)))
  assert.ok(roundTripped)
  assert.equal(roundTripped.campaignId, 'run-r1')
  assert.equal(roundTripped.roundIndex, 2)
  assert.equal(roundTripped.parentRunId, 'run-r1')
  assert.equal(roundTripped.spec.hypotheses?.[0]?.origin, 'agent_proposed')
  assert.equal(roundTripped.spec.hypotheses?.[0]?.parentHypothesisId, 'h1')

  const corrupted = validatePlanRunState({
    ...JSON.parse(JSON.stringify(round2a)),
    roundIndex: 0
  })
  assert.equal(corrupted, null)
})

test('planRunTimelineSnapshot attaches round metadata, verdicts, lineage, and bounded relative evidencePaths', () => {
  const plainState = createPlanRunState({
    id: 'plain-1',
    sessionId: 'sess-1',
    spec: { version: 1, goal: 'Plain task', steps: [makeStep('s1')] },
    now: '2026-12-03T00:00:00.000Z'
  })
  const plainSnapshot = planRunTimelineSnapshot(plainState)
  assert.equal(plainSnapshot.campaignId, undefined)
  assert.equal(plainSnapshot.roundIndex, undefined)
  assert.equal(plainSnapshot.parentRunId, undefined)
  assert.equal(plainSnapshot.hypotheses, undefined)
  assert.equal(summarizeRunHypothesesForTimeline(plainState), undefined)

  const spec: PlanSpec = {
    version: 1,
    goal: 'Test refined mechanism in round 2',
    researchQuestion: 'Which pathway mediates treatment response?',
    campaignId: 'camp-1',
    roundIndex: 2,
    parentRunId: 'run-1',
    hypotheses: [
      {
        id: 'h1',
        statement: 'JAK1 drives ISG induction',
        selected: true,
        origin: 'agent_proposed',
        parentHypothesisId: 'h0',
        falsificationCriteria: 'ISG15 padj >= 0.05'
      },
      {
        id: 'h2',
        statement: 'Monocyte composition confounds bulk DE',
        selected: true,
        origin: 'user_edited',
        parentHypothesisId: 'h0-alt'
      },
      {
        id: 'h3',
        statement: 'Unselected exploratory hypothesis',
        selected: false,
        origin: 'user_custom'
      }
    ],
    steps: [
      makeStep('s1', {
        access: 'write',
        writes: ['results/a.tsv', 'results/b.tsv'],
        hypothesisIds: ['h1', 'h2']
      })
    ]
  }

  let state = createPlanRunState({
    id: 'run-2',
    sessionId: 'sess-1',
    spec,
    now: '2026-12-03T00:00:00.000Z'
  })
  state = reducePlanRun(state, {
    type: 'step_launched',
    stepId: 's1',
    agentRunId: 'agent-1',
    at: '2026-12-03T00:00:01.000Z'
  })
  const handoff = scientificReport(spec.researchQuestion!, 'completed', {
    research: {
      subquestion: 'Evaluate JAK1 and composition models',
      answer: 'H1 is supported; H2 is refuted after deconvolution adjustment.',
      interpretation: 'JAK1 remains significant.',
      rationale: 'Completed donor-paired model.',
      evidence: [
        'results/c.tsv',
        'results/d.tsv',
        'https://example.org/ignored',
        'wrun_11111111-2222-3333-4444-555555555555'
      ],
      hypothesisVerdicts: [
        { hypothesisId: 'h1', verdict: 'supported' },
        { hypothesisId: 'h2', verdict: 'refuted' }
      ],
      keyMetrics: [
        { name: 'ISG15_log2FC', value: 2.8, sourcePath: 'results/e.tsv', column: 'log2FC' }
      ]
    }
  })
  state = reducePlanRun(state, {
    type: 'step_succeeded',
    stepId: 's1',
    report: { status: 'completed', text: handoff.text, missingInputs: [] },
    at: '2026-12-03T00:01:00.000Z'
  })

  const snapshot = planRunTimelineSnapshot(state)
  assert.equal(snapshot.campaignId, 'camp-1')
  assert.equal(snapshot.roundIndex, 2)
  assert.equal(snapshot.parentRunId, 'run-1')
  assert.equal(snapshot.researchQuestion, spec.researchQuestion)
  assert.equal(snapshot.hypotheses?.length, 3)

  const h1 = snapshot.hypotheses?.find((item) => item.id === 'h1')
  assert.deepEqual(h1, {
    id: 'h1',
    statement: 'JAK1 drives ISG induction',
    selected: true,
    origin: 'agent_proposed',
    parentHypothesisId: 'h0',
    falsificationCriteria: 'ISG15 padj >= 0.05',
    verdict: 'supported',
    evidencePaths: ['results/a.tsv', 'results/b.tsv', 'results/c.tsv', 'results/d.tsv']
  })

  const h2 = snapshot.hypotheses?.find((item) => item.id === 'h2')
  assert.equal(h2?.verdict, 'refuted')
  assert.equal(h2?.origin, 'user_edited')
  assert.equal(h2?.parentHypothesisId, 'h0-alt')
  assert.equal(h2?.evidencePaths?.length, 4)

  const h3 = snapshot.hypotheses?.find((item) => item.id === 'h3')
  assert.equal(h3?.verdict, 'untested')
  assert.equal(h3?.origin, 'user_custom')
  assert.equal(h3?.evidencePaths, undefined)
})

test('buildCampaignRoundChain groups multi-round campaigns and assigns A/B branch labels to sibling forks', () => {
  const chains = buildCampaignRoundChain([
    {
      id: 'plain-run',
      goal: 'Unrelated non-research run',
      status: 'completed',
      createdAt: '2026-12-03T00:00:00.000Z'
    },
    {
      id: 'single-round',
      goal: 'Single round research run without follow-up',
      status: 'completed',
      campaignId: 'single-round',
      roundIndex: 1,
      createdAt: '2026-12-03T00:01:00.000Z'
    },
    {
      id: 'r2-b',
      goal: 'Branch B hypothesis',
      status: 'running',
      campaignId: 'camp-alpha',
      roundIndex: 2,
      parentRunId: 'r1',
      createdAt: '2026-12-03T00:04:00.000Z'
    },
    {
      id: 'r1',
      goal: 'Round 1 screen',
      status: 'completed',
      campaignId: 'camp-alpha',
      roundIndex: 1,
      createdAt: '2026-12-03T00:02:00.000Z'
    },
    {
      id: 'r2-a',
      goal: 'Branch A hypothesis',
      status: 'completed',
      campaignId: 'camp-alpha',
      roundIndex: 2,
      parentRunId: 'r1',
      createdAt: '2026-12-03T00:03:00.000Z'
    },
    {
      id: 'r3-a',
      goal: 'Linear follow-up on Branch A',
      status: 'completed',
      campaignId: 'camp-alpha',
      roundIndex: 3,
      parentRunId: 'r2-a',
      createdAt: '2026-12-03T00:05:00.000Z'
    },
    {
      id: 'beta-1',
      goal: 'Beta round 1',
      status: 'completed',
      campaignId: 'camp-beta',
      roundIndex: 1,
      createdAt: '2026-12-03T00:10:00.000Z'
    },
    {
      id: 'beta-2',
      goal: 'Beta round 2',
      status: 'completed',
      campaignId: 'camp-beta',
      roundIndex: 2,
      parentRunId: 'beta-1',
      createdAt: '2026-12-03T00:11:00.000Z'
    }
  ])

  assert.equal(chains.length, 2)
  assert.equal(chains[0]?.campaignId, 'camp-alpha')
  assert.deepEqual(chains[0]?.rounds, [
    { runId: 'r1', roundIndex: 1, goal: 'Round 1 screen', status: 'completed' },
    {
      runId: 'r2-a',
      roundIndex: 2,
      parentRunId: 'r1',
      goal: 'Branch A hypothesis',
      status: 'completed',
      branchLabel: 'A'
    },
    {
      runId: 'r2-b',
      roundIndex: 2,
      parentRunId: 'r1',
      goal: 'Branch B hypothesis',
      status: 'running',
      branchLabel: 'B'
    },
    {
      runId: 'r3-a',
      roundIndex: 3,
      parentRunId: 'r2-a',
      goal: 'Linear follow-up on Branch A',
      status: 'completed'
    }
  ])

  assert.equal(chains[1]?.campaignId, 'camp-beta')
  assert.deepEqual(chains[1]?.rounds, [
    { runId: 'beta-1', roundIndex: 1, goal: 'Beta round 1', status: 'completed' },
    {
      runId: 'beta-2',
      roundIndex: 2,
      parentRunId: 'beta-1',
      goal: 'Beta round 2',
      status: 'completed'
    }
  ])
})

test('compilePlanProvenanceReport preserves origin, parentHypothesisId, and round metadata in markdown, and continuation prompt includes steering note', () => {
  const spec: PlanSpec = {
    version: 1,
    goal: 'Round 2 sensitivity validation',
    researchQuestion: 'Does controlling donor eliminate the batch artifact?',
    campaignId: 'camp-donor-1',
    roundIndex: 2,
    parentRunId: 'run-donor-1',
    hypotheses: [
      {
        id: 'h1-r2',
        statement: 'Donor-paired linear mixed model removes batch inflation',
        selected: true,
        origin: 'user_edited',
        parentHypothesisId: 'h1-r1',
        statisticalUnit: 'donor',
        falsificationCriteria: 'Genomic inflation lambda > 1.2'
      }
    ],
    steps: [makeStep('s1', { hypothesisIds: ['h1-r2'] })]
  }
  let state = createPlanRunState({
    id: 'run-donor-2',
    sessionId: 'sess-1',
    spec,
    now: '2026-12-03T00:00:00.000Z'
  })
  state = reducePlanRun(state, {
    type: 'step_launched',
    stepId: 's1',
    agentRunId: 'agent-1',
    at: '2026-12-03T00:00:01.000Z'
  })
  const reportText = scientificReport(spec.researchQuestion!, 'completed', {
    research: {
      subquestion: 'Check donor mixed model inflation',
      answer: 'Lambda dropped to 1.02.',
      interpretation: 'Supports H1-R2.',
      rationale: 'Done.',
      evidence: ['results/lmm.tsv'],
      hypothesisVerdicts: [{ hypothesisId: 'h1-r2', verdict: 'supported' }]
    }
  }).text
  state = reducePlanRun(state, {
    type: 'step_succeeded',
    stepId: 's1',
    report: { status: 'completed', text: reportText, missingInputs: [] },
    at: '2026-12-03T00:01:00.000Z'
  })

  const bundle = compilePlanProvenanceReport({ state, includeWrapperStore: false })
  assert.equal(bundle.campaignId, 'camp-donor-1')
  assert.equal(bundle.roundIndex, 2)
  assert.equal(bundle.parentRunId, 'run-donor-1')
  assert.equal(bundle.hypotheses[0]?.origin, 'user_edited')
  assert.equal(bundle.hypotheses[0]?.parentHypothesisId, 'h1-r1')
  assert.match(bundle.markdown, /\*\*Campaign ID\*\*: `camp-donor-1`/)
  assert.match(bundle.markdown, /\*\*Round\*\*: `2`/)
  assert.match(bundle.markdown, /\*\*Parent Run ID\*\*: `run-donor-1`/)
  assert.match(bundle.markdown, /origin=`user_edited`/)
  assert.match(bundle.markdown, /parent=`h1-r1`/)

  const steeringPrompt = planRunContinuationPrompt([
    { type: 'plan_run_finished', runId: state.id, state }
  ])
  assert.match(steeringPrompt, /campaignId/)
  assert.match(steeringPrompt, /parentRunId/)
  assert.match(steeringPrompt, /roundIndex/)
  assert.match(steeringPrompt, /parentHypothesisId/)

  const plainState = createPlanRunState({
    id: 'run-plain',
    sessionId: 'sess-1',
    spec: { version: 1, goal: 'Plain task', steps: [makeStep('s1')] },
    now: '2026-12-03T00:00:00.000Z'
  })
  const plainPrompt = planRunContinuationPrompt([
    { type: 'plan_run_finished', runId: plainState.id, state: plainState }
  ])
  assert.doesNotMatch(plainPrompt, /parentHypothesisId/)
})
