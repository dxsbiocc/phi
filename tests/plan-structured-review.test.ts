import assert from 'node:assert/strict'
import test from 'node:test'
import type { PlanSpec } from '../src/shared/planRunTypes'
import { reviewCompiledPlan } from '../src/main/agent/plan/plan-structured-review'

const base: PlanSpec = {
  version: 2,
  goal: 'Inspect an ordinary table',
  steps: [
    {
      id: 'read',
      title: 'Read data',
      dependsOn: [],
      instructions: 'Review the existing data.',
      acceptance: 'Report the findings.'
    }
  ]
}

test('ordinary structured approval performs one compilation, one review and one admission with exactly the same plan', async () => {
  let compiled = 0,
    reviewed = 0,
    admitted = 0
  const result = await reviewCompiledPlan({
    base,
    compile: async (spec) => {
      compiled++
      return { ok: true, spec, impact: null }
    },
    review: async (candidate) => {
      reviewed++
      assert.deepEqual(candidate.spec, base)
      return { decision: 'approve' }
    },
    settle: async (candidate, choice) => {
      admitted++
      assert.deepEqual(candidate.spec, base)
      assert.equal(choice.decision, 'approve')
      return []
    }
  })
  assert.ok(result.ok)
  assert.deepEqual([compiled, reviewed, admitted], [1, 1, 1])
})

test('derived audit graph is compiled before review and admitted unchanged', async () => {
  const compiled: PlanSpec = {
    ...base,
    steps: [
      ...base.steps,
      {
        id: 'audit',
        title: 'Independent audit',
        agent: 'ScientificAudit',
        dependsOn: ['read'],
        instructions: 'Verify the existing evidence.',
        acceptance: 'Report findings.'
      }
    ]
  }
  let reviewCount = 0
  const result = await reviewCompiledPlan({
    base,
    compile: async () => ({ ok: true, spec: compiled, impact: null }),
    review: async (candidate) => {
      reviewCount++
      assert.deepEqual(candidate.spec, compiled)
      return { decision: 'approve' }
    },
    settle: async (candidate, choice) => {
      assert.equal(choice.decision, 'approve')
      assert.equal(candidate.spec, compiled)
      return []
    }
  })
  assert.ok(result.ok)
  assert.equal(reviewCount, 1)
})

test('invalid capability overrides and admission-time errors never become successful review results', async () => {
  let settled = 0
  const invalidChoice = { decision: 'approve' as const, capabilityOverrides: { read: ['write'] } }
  const invalid = await reviewCompiledPlan({
    base,
    compile: async (spec) => ({ ok: true, spec, impact: null }),
    review: async () => invalidChoice,
    settle: async () => {
      settled++
      return []
    }
  })
  assert.equal(invalid.ok, false)
  assert.equal(settled, 0)
  const expired = await reviewCompiledPlan({
    base,
    compile: async (spec) => ({ ok: true, spec, impact: null }),
    review: async () => ({ decision: 'approve' }),
    settle: async () => ['Plan review expired before admission.']
  })
  assert.deepEqual(expired, { ok: false, errors: ['Plan review expired before admission.'] })
})
