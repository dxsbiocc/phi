import assert from 'node:assert/strict'
import test from 'node:test'

import { createPlanStepsExtension } from '../src/main/agent/engine/phi-extension/extensions/plan-steps'
import { ensureScientificAuditPlanStep } from '../src/main/agent/plan/model/plan-audit-step'
import { createPlanRunState } from '../src/main/agent/plan/model/plan-run-state'
import { validatePlanSpec } from '../src/main/agent/plan/model/plan-spec'
import { KERNEL_HOST_CAPABILITY_REGISTRY } from '../src/shared/kernel-protocol/host-capabilities'
import { planRunStateSchema } from '../src/shared/kernel-protocol/methods'

test('kernel-protocol planReview.request and planRunStateSchema accept full scientific plans, audit steps, round metadata, and replanImpact', () => {
  const validated = validatePlanSpec({
    version: 1,
    goal: 'Quantify GSE151309 FASTQs and test H1 hepatocyte module dynamics',
    literatureReview: {
      needed: true,
      rationale: 'Verify prior hepatocyte regeneration programs',
      scope: 'Mouse PHx hepatocyte scRNA-seq',
      databases: ['PubMed'],
      synthesis: 'Metabolic suppression and cell-cycle reactivation peak at 24–48h.',
      references: ['PMID:33208941'],
      verificationStatus: 'verified'
    },
    hypotheses: [
      {
        id: 'h1',
        statement:
          'Metabolic modules fall at 24–48h and recover by 96h while developmental scores rise.',
        selected: true,
        statisticalUnit: 'donor',
        mechanism: 'Transient dedifferentiation during liver regeneration',
        rationale: 'Observed in prior PHx time-course cohorts',
        prediction: 'Donor-level metabolic module score decreases > 0.5 SD at 24h',
        testCriteria: 'Paired donor linear mixed model FDR < 0.05',
        falsificationCriteria: 'No donor-level metabolic drop at 24–48h',
        confounders: ['batch', 'sequencing_depth'],
        origin: 'user_edited',
        parentHypothesisId: 'h1-r1'
      }
    ],
    auditDecision: {
      rationale: 'Gate after hepatocyte quantification before downstream scoring',
      afterStepIds: ['quantify']
    },
    campaignId: 'camp-phx-1',
    roundIndex: 2,
    parentRunId: 'prun_round_1',
    steps: [
      {
        id: 'quantify',
        title: 'Quantify FASTQs with STARsolo',
        access: 'write',
        dependsOn: [],
        writes: ['results/counts.h5ad'],
        checks: [{ kind: 'non_empty_file', path: 'results/counts.h5ad' }],
        hypothesisIds: ['h1'],
        instructions: 'Run STARsolo wrapper on GSE151309 FASTQs.',
        acceptance: 'results/counts.h5ad is non-empty and passes QC.'
      },
      {
        id: 'score-modules',
        title: 'Score metabolic and developmental modules',
        access: 'write',
        dependsOn: ['quantify'],
        writes: ['results/module_scores.tsv'],
        inputContracts: [
          {
            path: 'results/counts.h5ad',
            expectedReferenceAssembly: 'mm10',
            requiredMatrixSemantics: ['raw_counts'],
            requireDonorMapping: true
          }
        ],
        checks: [
          {
            kind: 'table_schema',
            path: 'results/module_scores.tsv',
            format: 'tsv',
            minDataRows: 10,
            requiredColumns: ['donor', 'timepoint', 'metabolic_score']
          }
        ],
        hypothesisIds: ['h1'],
        instructions: 'Compute module scores in managed Python notebook.',
        acceptance: 'results/module_scores.tsv has donor, timepoint, and metabolic_score columns.'
      }
    ]
  })
  assert.equal(validated.ok, true, validated.ok ? '' : validated.errors.join('\n'))
  if (!validated.ok) return

  const audited = ensureScientificAuditPlanStep(
    validated.spec,
    new Set(['PlanStep', 'ScientificAudit'])
  )
  assert.equal(
    audited.steps.some((step) => step.agent === 'ScientificAudit'),
    true
  )

  const reviewCapability = KERNEL_HOST_CAPABILITY_REGISTRY['planReview.request']
  const parsedReview = reviewCapability.params.safeParse({
    runtimeSessionId: 'rt-1',
    title: 'Quantify GSE151309 FASTQs',
    planContent: '# Plan\n...',
    planFilePath: 'local://PLAN.md',
    steps: audited,
    replanRequestId: 'replan-1',
    replanImpact: {
      affectedRunningSteps: [
        { id: 'score-modules', title: 'Score metabolic and developmental modules' }
      ],
      preservedRunningSteps: [{ id: 'quantify', title: 'Quantify FASTQs with STARsolo' }]
    }
  })
  assert.equal(parsedReview.success, true, parsedReview.success ? '' : parsedReview.error.message)

  const runState = createPlanRunState({
    id: 'prun_round_2',
    sessionId: 'sess-1',
    spec: audited,
    now: '2026-12-03T00:00:00.000Z'
  })
  const parsedRunState = planRunStateSchema.safeParse(runState)
  assert.equal(
    parsedRunState.success,
    true,
    parsedRunState.success ? '' : parsedRunState.error.message
  )
})

test('propose_plan_steps uses provider-safe schema (enum version, strict=false, round/lineage fields)', () => {
  let captured: { strict?: boolean; parameters?: Record<string, unknown> } | undefined
  const factory = createPlanStepsExtension({
    planExecuteModeActive: () => true,
    proposePlanSteps: async () => ({ content: [{ type: 'text', text: 'ok' }] })
  } as never)
  factory({
    registerTool: (def: { strict?: boolean; parameters?: Record<string, unknown> }) => {
      captured = def
    }
  } as never)

  assert.ok(captured)
  assert.equal(captured.strict, false)
  const props = (captured.parameters?.properties ?? {}) as Record<string, Record<string, unknown>>
  assert.deepEqual(props.version.enum, [1])
  assert.equal('const' in props.version, false)
  assert.ok(props.campaignId)
  assert.ok(props.roundIndex)
  assert.ok(props.parentRunId)
  const hypProps = ((props.hypotheses.items as Record<string, unknown>).properties ?? {}) as Record<
    string,
    unknown
  >
  assert.ok(hypProps.origin)
  assert.ok(hypProps.parentHypothesisId)
})
