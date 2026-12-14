import assert from 'node:assert/strict'
import test from 'node:test'

import {
  assessPlanAuditRisk,
  assessRuntimeAuditEscalation,
  classifyResearchAction,
  compileScientificAuditPlanStep
} from '../src/main/agent/plan/model/plan-audit-step'
import type { PlanSpec, PlanStep } from '../src/shared/planRunTypes'

function makeStep(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: `Step ${id}`,
    instructions: `Execute ${id}`,
    acceptance: `Verify ${id}`,
    dependsOn: [],
    ...overrides
  }
}

function makeSpec(researchQuestion: string, overrides: Partial<PlanSpec> = {}): PlanSpec {
  return {
    version: 2,
    goal: researchQuestion,
    researchQuestion,
    steps: [makeStep('s1', { agent: 'PlanInspect' })],
    ...overrides
  }
}

test('P5 §4.5: EN/ZH metadata inventory with filenames and inference words in paths/columns classifies as skip', () => {
  const inventoryQuestions = [
    '列出表头',
    '列出 counts.tsv 的表头',
    '列出 组间比较.tsv 的显著性列名',
    '查看 results/differential_expression.tsv 的列名',
    'List headers in differential_results.tsv',
    'List columns of `significant_genes.csv`',
    'What are the dimensions of counts.tsv?'
  ]
  for (const question of inventoryQuestions) {
    assert.equal(
      classifyResearchAction(question),
      'metadata_inventory',
      `expected metadata_inventory for: ${question}`
    )
    const risk = assessPlanAuditRisk(makeSpec(question))
    assert.equal(risk.tier, 'skip', `expected skip for inventory: ${question}`)
    assert.equal(risk.highRisk, false)
  }
})

test('P5 §4.5: read-only claim verification and statistical inference require final audit even when read-only', () => {
  const highRiskQuestions = [
    'Verify whether the p-value conclusions in report.md are reliable',
    '核对 report.md 中的既有统计结论是否可靠',
    'Compare expression between treated and control groups in counts.tsv',
    '对 counts.tsv 做组间差异表达分析和显著性检验'
  ]
  for (const question of highRiskQuestions) {
    const risk = assessPlanAuditRisk(makeSpec(question))
    assert.equal(risk.tier, 'final', `expected final audit for: ${question}`)
    assert.equal(risk.highRisk, true)
  }
})

test('P5 §4.5 & §5.1: auditDecision.skip cannot override high-risk plans and runtime new claims escalate without cancelling approved audits', () => {
  const highRiskWithSkip = makeSpec('Compare treated vs control differential expression', {
    auditDecision: { skip: true, rationale: 'try to skip' }
  })
  const compiled = compileScientificAuditPlanStep(highRiskWithSkip)
  assert.equal(compiled.ok, true)
  if (compiled.ok) {
    assert.equal(compiled.spec.auditDecision?.skip, false)
    assert.ok(compiled.spec.steps.some((s) => s.agent === 'ScientificAudit'))
  }

  // Runtime escalation: initially skip (inventory), then execution adds statistical inference claim
  const initialSkip = assessPlanAuditRisk(makeSpec('列出 counts.tsv 的表头'))
  assert.equal(initialSkip.tier, 'skip')
  const escalated = assessRuntimeAuditEscalation({
    initialRisk: initialSkip,
    hasApprovedFinalAudit: false,
    runtimeClaimsText: [
      'Group A shows statistically significant differential upregulation (p < 0.01)'
    ]
  })
  assert.equal(escalated.requiresAudit, true)
  assert.equal(escalated.escalated, true)
  assert.equal(escalated.canMarkL4, false)

  // Missing upstream provenance prevents L4 even when final audit ran
  const missingProvenance = assessRuntimeAuditEscalation({
    initialRisk: assessPlanAuditRisk(makeSpec('Compare treated vs control expression')),
    hasApprovedFinalAudit: true,
    missingSourceProvenance: true
  })
  assert.equal(missingProvenance.requiresAudit, true)
  assert.equal(missingProvenance.preserveApprovedAudit, true)
  assert.equal(missingProvenance.canMarkL4, false)
})
