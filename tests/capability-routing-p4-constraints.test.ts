import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ExecutionEvidenceStore,
  METHOD_CONSTRAINTS_PROTOCOL_CAPABILITY,
  evaluateMethodFallbackEligibility,
  negotiateMethodConstraintProtocol,
  reviewPlanAgainstMethodIntents,
  verifyMethodConstraintsForCompletion
} from '../src/main/agent/engine/phi-extension'
import {
  validateHistoricalPlanSpec,
  validatePlanSpec
} from '../src/main/agent/plan/model/plan-spec'
import { planSpecSchema } from '../src/shared/kernel-protocol/plan-schemas'
import type { PlanMethodIntent, PlanSpec } from '../src/shared/planRunTypes'

test('P4 §3.5 & §5.4: V2 step.route, guidanceSkills, and methodIntents round-trip losslessly through validatePlanSpec and strict planSpecSchema', () => {
  const spec: PlanSpec = {
    version: 2,
    goal: 'Audit tables A and B using zz-table-audit',
    methodIntents: [
      {
        id: 'intent-req-1',
        mode: 'required',
        target: { kind: 'wrapper', source: 'project', id: 'local/modules/zz-table-audit' },
        scope: { stepIds: ['audit-ab'], inputPaths: ['data/a.tsv', 'data/b.tsv'] },
        source: 'user',
        sourceRef: 'msg-1'
      },
      {
        id: 'intent-forb-1',
        mode: 'forbidden',
        target: { kind: 'wrapper', id: 'local/modules/legacy-qc' },
        source: 'user',
        sourceRef: 'msg-1'
      }
    ],
    steps: [
      {
        id: 'audit-ab',
        title: 'Run table audit on A and B',
        instructions: 'Run zz-table-audit on data/a.tsv and data/b.tsv',
        acceptance: 'Both tables audited',
        dependsOn: [],
        route: {
          capability: { kind: 'wrapper', source: 'project', id: 'local/modules/zz-table-audit' },
          selection: 'required'
        },
        guidanceSkills: ['table-qc-guide']
      }
    ]
  }

  const validated = validatePlanSpec(spec)
  assert.equal(validated.ok, true)
  if (!validated.ok) return
  assert.deepEqual(validated.spec.steps[0]?.route, spec.steps[0]?.route)
  assert.deepEqual(validated.spec.steps[0]?.guidanceSkills, ['table-qc-guide'])
  assert.deepEqual(validated.spec.methodIntents, spec.methodIntents)

  // Strict Kernel Zod schema accepts the validated spec with zero dropped fields
  const parsed = planSpecSchema.safeParse(validated.spec)
  assert.equal(parsed.success, true)

  // `forbidden` is rejected as step.route.selection by both validator and strict schema
  const illegalRoute = {
    ...spec,
    steps: [
      {
        ...spec.steps[0]!,
        route: {
          capability: { kind: 'wrapper', id: 'local/modules/legacy-qc' },
          selection: 'forbidden'
        }
      }
    ]
  }
  assert.equal(validatePlanSpec(illegalRoute).ok, false)
  assert.equal(planSpecSchema.safeParse(illegalRoute).success, false)

  // Legacy V2 without route/methodIntents stays valid; V1 stays historical-only
  const legacyV2: PlanSpec = {
    version: 2,
    goal: 'Simple check',
    steps: [
      {
        id: 's1',
        title: 'Inspect',
        instructions: 'Inspect files',
        acceptance: 'Done',
        dependsOn: []
      }
    ]
  }
  assert.equal(validatePlanSpec(legacyV2).ok, true)
  assert.equal(planSpecSchema.safeParse(legacyV2).success, true)
  assert.equal(
    validateHistoricalPlanSpec({
      version: 1,
      goal: 'Old V1',
      steps: [
        {
          id: 's1',
          title: 'Old',
          instructions: 'Old',
          acceptance: 'Done',
          dependsOn: [],
          access: 'read'
        }
      ]
    }).ok,
    true
  )
})

test('P4 §3.1 & §5.1: plan review detects downgrade, missing inputs, guidance skill as route, ambiguous source, and forbidden conflicts', () => {
  const intents: PlanMethodIntent[] = [
    {
      id: 'req-x',
      mode: 'required',
      target: { kind: 'wrapper', source: 'project', id: 'local/modules/x' },
      scope: { inputPaths: ['a.tsv', 'b.tsv'] },
      source: 'user',
      sourceRef: 'msg-1'
    },
    {
      id: 'pref-y',
      mode: 'preferred',
      target: { kind: 'wrapper', id: 'local/modules/y' },
      source: 'user',
      sourceRef: 'msg-1'
    },
    {
      id: 'forb-y',
      mode: 'forbidden',
      target: { kind: 'wrapper', id: 'local/modules/y' },
      source: 'user',
      sourceRef: 'msg-1'
    }
  ]

  const badSpec: PlanSpec = {
    version: 2,
    goal: 'Downgraded and incomplete proposal',
    steps: [
      {
        id: 's1',
        title: 'Run X',
        instructions: 'Run X on a.tsv',
        acceptance: 'Done',
        dependsOn: [],
        route: {
          capability: { kind: 'wrapper', source: 'project', id: 'local/modules/x' },
          selection: 'preferred' // downgraded!
        }
      },
      {
        id: 's2',
        title: 'Guidance skill as route',
        instructions: 'Use markdown skill',
        acceptance: 'Done',
        dependsOn: [],
        route: {
          capability: { kind: 'skill', id: 'pure-md-guide' },
          selection: 'preferred'
        }
      },
      {
        id: 's3',
        title: 'Ambiguous same-name capability',
        instructions: 'Use dup',
        acceptance: 'Done',
        dependsOn: [],
        route: {
          capability: { kind: 'wrapper', id: 'dup-tool' },
          selection: 'preferred'
        }
      }
    ]
  }

  const review = reviewPlanAgainstMethodIntents({
    spec: badSpec,
    intents,
    guidanceOnlySkillIds: new Set(['pure-md-guide']),
    ambiguousCapabilityIds: new Set(['dup-tool']),
    stepInputCoverage: { s1: ['a.tsv'] } // missing b.tsv!
  })
  assert.equal(review.ok, false)
  const kinds = new Set(review.blockingConflicts.map((c) => c.kind))
  assert.ok(kinds.has('downgraded_required_to_preferred'))
  assert.ok(kinds.has('missing_required_inputs'))
  assert.ok(kinds.has('guidance_skill_as_route'))
  assert.ok(kinds.has('ambiguous_same_name_source'))
  assert.ok(
    review.advisoryConflicts.some((c) => c.kind === 'forbidden_overrides_preferred'),
    'forbidden must override preferred with advisory rationale'
  )
})

test('P4 §3.4 & §5.1: completion gate blocks partial input coverage, script-only bypass, skip_step waiver, and forbidden execution; authorized change passes', () => {
  const intents: PlanMethodIntent[] = [
    {
      id: 'req-x',
      mode: 'required',
      target: { kind: 'wrapper', source: 'project', id: 'local/modules/x' },
      scope: { stepIds: ['s1'], inputPaths: ['/proj/a.tsv', '/proj/b.tsv'] },
      source: 'user',
      sourceRef: 'msg-1'
    },
    {
      id: 'forb-z',
      mode: 'forbidden',
      target: { kind: 'wrapper', id: 'local/modules/z' },
      source: 'user',
      sourceRef: 'msg-1'
    }
  ]

  // 1. Only ran script (not required wrapper X) -> blocked even with no file checks
  const storeScript = new ExecutionEvidenceStore()
  storeScript.ingestReceipt({
    eventId: 'e1',
    executionId: 'ex-script',
    seq: 1,
    kind: 'terminal',
    timestamp: '2026-12-13T00:00:00Z',
    capability: { kind: 'script', id: 'custom.py' },
    status: 'succeeded'
  })
  assert.equal(
    verifyMethodConstraintsForCompletion({ intents, executions: storeScript.listExecutions() })
      .canComplete,
    false
  )

  // 2. Ran X only on a.tsv (missing b.tsv) -> blocked with uncoveredRequiredInputs
  const storePartial = new ExecutionEvidenceStore()
  storePartial.ingestReceipt({
    eventId: 'e2',
    executionId: 'ex-a-only',
    stepId: 's1',
    seq: 1,
    kind: 'terminal',
    timestamp: '2026-12-13T00:00:00Z',
    capability: { kind: 'wrapper', source: 'project', id: 'local/modules/x' },
    status: 'succeeded',
    actualInputs: [{ host: 'local', canonicalPath: '/proj/a.tsv', contentDigest: 'da' }]
  })
  const partialRes = verifyMethodConstraintsForCompletion({
    intents,
    executions: storePartial.listExecutions()
  })
  assert.equal(partialRes.canComplete, false)
  assert.deepEqual(partialRes.uncoveredRequiredInputs, [
    { intentId: 'req-x', missingInputs: ['/proj/b.tsv'] }
  ])

  // 3. Plain skip_step on s1 cannot waive required intent
  assert.equal(
    verifyMethodConstraintsForCompletion({
      intents,
      executions: [],
      skippedStepIds: ['s1']
    }).canComplete,
    false
  )

  // 4. Explicit user authorized change allows completion and records authorizedChangeIntentIds
  const authorizedRes = verifyMethodConstraintsForCompletion({
    intents,
    executions: storeScript.listExecutions(),
    authorizedChanges: [
      {
        originalIntentId: 'req-x',
        approvedReplacementSummary: 'User approved Python script replacement',
        approvedByUserRef: 'approval-99'
      }
    ]
  })
  assert.equal(authorizedRes.canComplete, true)
  assert.deepEqual(authorizedRes.authorizedChangeIntentIds, ['req-x'])

  // 5. Executing forbidden capability Z blocks completion even if X covered A and B
  storePartial.ingestReceipt({
    eventId: 'e3',
    executionId: 'ex-b',
    stepId: 's1',
    seq: 1,
    kind: 'terminal',
    timestamp: '2026-12-13T00:01:00Z',
    capability: { kind: 'wrapper', source: 'project', id: 'local/modules/x' },
    status: 'succeeded',
    actualInputs: [{ host: 'local', canonicalPath: '/proj/b.tsv', contentDigest: 'db' }]
  })
  storePartial.ingestReceipt({
    eventId: 'e4',
    executionId: 'ex-forb',
    seq: 1,
    kind: 'terminal',
    timestamp: '2026-12-13T00:02:00Z',
    capability: { kind: 'wrapper', id: 'local/modules/z' },
    status: 'succeeded'
  })
  const forbRes = verifyMethodConstraintsForCompletion({
    intents,
    executions: storePartial.listExecutions()
  })
  assert.equal(forbRes.canComplete, false)
  assert.equal(forbRes.forbiddenViolations.length, 1)
})

test('P4 §3.4 & §3.5: fallback eligibility and Kernel protocol capability negotiation', () => {
  // JSON valid + param_error -> NEVER auto-fallback
  assert.equal(
    evaluateMethodFallbackEligibility({
      selection: 'preferred',
      failureCategory: 'param_error',
      schemaValid: true
    }).allowFallback,
    false
  )
  // User cancel or unknown -> NEVER auto-fallback
  assert.equal(
    evaluateMethodFallbackEligibility({
      selection: 'preferred',
      failureCategory: 'user_denied_or_cancelled'
    }).allowFallback,
    false
  )
  assert.equal(
    evaluateMethodFallbackEligibility({
      selection: 'preferred',
      failureCategory: 'unknown'
    }).allowFallback,
    false
  )
  // Preferred + confirmed service incompatibility -> allowed
  assert.equal(
    evaluateMethodFallbackEligibility({
      selection: 'preferred',
      failureCategory: 'transient_service',
      confirmedServiceOrDataIncompatibility: true
    }).allowFallback,
    true
  )
  // Required -> NEVER auto-fallback even with confirmed incompatibility
  assert.equal(
    evaluateMethodFallbackEligibility({
      selection: 'required',
      failureCategory: 'transient_service',
      confirmedServiceOrDataIncompatibility: true
    }).allowFallback,
    false
  )

  // Protocol negotiation: old Kernel refuses plans with route/methodIntents
  const constrainedSpec: PlanSpec = {
    version: 2,
    goal: 'Constrained',
    steps: [
      {
        id: 's1',
        title: 'S1',
        instructions: 'Run',
        acceptance: 'Done',
        dependsOn: [],
        route: { capability: { kind: 'wrapper', id: 'local/modules/x' }, selection: 'required' }
      }
    ]
  }
  assert.equal(negotiateMethodConstraintProtocol(constrainedSpec, new Set()).ok, false)
  assert.equal(
    negotiateMethodConstraintProtocol(
      constrainedSpec,
      new Set([METHOD_CONSTRAINTS_PROTOCOL_CAPABILITY])
    ).ok,
    true
  )
})
