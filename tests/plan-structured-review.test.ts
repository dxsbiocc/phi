import assert from 'node:assert/strict'
import test from 'node:test'
import type { PlanSpec } from '../src/shared/planRunTypes'
import { reviewCompiledPlan } from '../src/main/agent/plan/plan-structured-review'

const base: PlanSpec = {
  version: 1,
  goal: 'Inspect an ordinary table',
  steps: [
    {
      id: 'read',
      title: 'Read data',
      access: 'read',
      capabilities: ['read'],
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
    replan: false,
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

test('recompilation can never admit a changed graph before a fresh user review', async () => {
  let reviewed = 0
  let admitted: PlanSpec | undefined
  const result = await reviewCompiledPlan({
    base,
    replan: false,
    compile: async (spec) => {
      // Simulate a capability-sensitive derived graph. The compiler—not the user—
      // supplied this extra audit, so the edited first snapshot did not include it.
      const next: PlanSpec =
        spec.steps[0]?.access === 'write'
          ? {
              ...spec,
              steps: [
                ...spec.steps,
                {
                  id: 'audit',
                  title: 'Independent audit',
                  agent: 'ScientificAudit',
                  access: 'read',
                  capabilities: ['read', 'compute'],
                  dependsOn: ['read'],
                  instructions: 'Verify the existing evidence.',
                  acceptance: 'Report findings.'
                }
              ]
            }
          : spec
      return { ok: true, spec: next, impact: null }
    },
    review: async (candidate) => {
      reviewed++
      assert.equal(admitted, undefined, 'must not admit before confirming the final graph')
      if (reviewed === 1) {
        assert.equal(candidate.spec.steps.length, 1)
        return { decision: 'approve', capabilityOverrides: { read: ['read', 'write'] } }
      }
      assert.deepEqual(
        candidate.spec.steps.map((step) => step.id),
        ['read', 'audit']
      )
      assert.deepEqual(candidate.spec.steps[0]?.capabilities, ['read', 'write'])
      return { decision: 'approve' }
    },
    settle: async (candidate, choice) => {
      assert.equal(choice.decision, 'approve')
      admitted = candidate.spec
      return []
    }
  })
  assert.ok(result.ok)
  assert.equal(reviewed, 2)
  assert.deepEqual(admitted, result.spec)
})

test('invalid capability overrides and admission-time errors never become successful review results', async () => {
  let settled = 0
  const invalid = await reviewCompiledPlan({
    base,
    replan: false,
    compile: async (spec) => ({ ok: true, spec, impact: null }),
    review: async () => ({ decision: 'approve', capabilityOverrides: { read: ['write'] } }),
    settle: async () => {
      settled++
      return []
    }
  })
  assert.equal(invalid.ok, false)
  assert.equal(settled, 0)
  const expired = await reviewCompiledPlan({
    base,
    replan: false,
    compile: async (spec) => ({ ok: true, spec, impact: null }),
    review: async () => ({ decision: 'approve' }),
    settle: async () => ['Plan review expired before admission.']
  })
  assert.deepEqual(expired, { ok: false, errors: ['Plan review expired before admission.'] })
})
