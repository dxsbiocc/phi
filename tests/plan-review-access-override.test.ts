import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { KERNEL_HOST_CAPABILITY_REGISTRY } from '../src/shared/kernel-protocol/host-capabilities'
import type { PlanReplanParallelImpact, PlanSpec } from '../src/shared/planRunTypes'
import {
  createPlanReviewRequest,
  parsePlanReviewAccessOverrides,
  parsePlanReviewCapabilityOverrides
} from '../src/main/agent/host-requests/plan-review-request'
import {
  applyApprovedCapabilityOverrides,
  requiresPlanReviewReconfirmation
} from '../src/main/agent/plan/model/plan-capability-overrides'
import {
  ensureScientificAuditPlanStep,
  isScientificAuditStep
} from '../src/main/agent/plan/model/plan-audit-step'
import { PlanAccessMark } from '../src/renderer/src/features/plan/components/PlanAccessMark'
import { PlanReviewCard } from '../src/renderer/src/features/plan/components/PlanReviewCard'
import { FiCpu, FiTerminal, FiFileText, FiEdit3 } from 'react-icons/fi'
import { PhiIcons } from '../src/renderer/src/icons'
import { PlanReviewSteps } from '../src/renderer/src/features/plan/components/PlanReviewSteps'
import { planCopy } from '../src/renderer/src/features/plan/lib/planCopy'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import type { ChatItem } from '../src/renderer/src/types'
import {
  appendPlanRevisionSuggestion,
  applyPlanReviewDecision,
  planReviewItemFromEvent,
  planReviewShownInTranscript,
  collectLockedReplanStepIds,
  formatPlanAccessStepCopy,
  planReviewResponse,
  toggleStepAccessOverride,
  toggleStepCapabilityOverride,
  effectivePlanStepCapabilities
} from '../src/renderer/src/features/plan/lib/planReview'

function makeResearchReadPlan(): PlanSpec {
  return {
    version: 1,
    goal: 'Inspect GSE12345 cohort matrix and sample metadata',
    researchQuestion: 'Does donor batch confound monocyte interferon signatures in GSE12345?',
    hypotheses: [
      {
        id: 'h1',
        statement: 'Donor-level interferon score remains elevated after batch adjustment.',
        selected: true,
        statisticalUnit: 'donor',
        mechanism: 'Persistent type-I IFN signaling',
        prediction: 'Positive log2FC > 1 at FDR < 0.05',
        testCriteria: 'Pseudobulk DESeq2 by donor',
        falsificationCriteria: 'Effect disappears when controlling for sequencing batch',
        confounders: ['batch', 'age']
      }
    ],
    steps: [
      {
        id: 's1-inspect',
        title: 'Inspect raw count matrix and metadata',
        access: 'read',
        dependsOn: [],
        hypothesisIds: ['h1'],
        instructions: 'Inspect matrix dimensions and donor column.',
        acceptance: 'Report sample overlap and library sizes.'
      },
      {
        id: 's2-model',
        title: 'Evaluate donor pseudobulk model',
        access: 'read',
        dependsOn: [],
        hypothesisIds: ['h1'],
        instructions: 'Review existing donor-level results.',
        acceptance: 'Report donor-level statistics.'
      }
    ]
  }
}

test('PlanReviewSteps renders interactive access toggle buttons only for editable non-audit steps', () => {
  const baseWritePlan: PlanSpec = {
    ...makeResearchReadPlan(),
    steps: [
      {
        ...makeResearchReadPlan().steps[0]!,
        id: 's1-locked',
        access: 'read'
      },
      {
        ...makeResearchReadPlan().steps[1]!,
        id: 's2-editable',
        dependsOn: [],
        access: 'write'
      }
    ]
  }
  const specWithAudit = ensureScientificAuditPlanStep(baseWritePlan)
  assert.equal(specWithAudit.steps.some(isScientificAuditStep), true)
  const auditStep = specWithAudit.steps.find(isScientificAuditStep)!

  const locked = collectLockedReplanStepIds({
    preservedRunningSteps: [{ id: 's1-locked', title: 'Locked running step' }],
    affectedRunningSteps: []
  })

  const html = renderToStaticMarkup(
    React.createElement(PlanReviewSteps, {
      plan: specWithAudit,
      accessOverrides: { 's2-editable': 'read' },
      lockedStepIds: locked,
      onToggleStepAccess: () => undefined
    })
  )

  // Editable PlanStep renders a button with data-phi-plan-access-toggle and overridden marker
  assert.match(html, /data-phi-plan-access-toggle="s2-editable"/)
  assert.match(html, /data-phi-plan-access-overridden="true"/)

  // Locked running step and ScientificAudit step render static span indicators, never toggle buttons
  assert.doesNotMatch(html, /data-phi-plan-access-toggle="s1-locked"/)
  assert.doesNotMatch(html, new RegExp(`data-phi-plan-access-toggle="${auditStep.id}"`))
})

test('toggleStepAccessOverride supports 0-latency read->write, round-trip reset, and blocks constrained write->read with revision template', () => {
  const readStep = makeResearchReadPlan().steps[0]!
  const firstToggle = toggleStepAccessOverride({}, readStep, 0)
  assert.equal(firstToggle.kind, 'updated')
  assert.deepEqual(firstToggle.accessOverrides, { 's1-inspect': 'write' })

  // Toggling back to original access removes the override entry cleanly
  const resetToggle = toggleStepAccessOverride(firstToggle.accessOverrides, readStep, 0)
  assert.equal(resetToggle.kind, 'updated')
  assert.deepEqual(resetToggle.accessOverrides, {})

  // Unconstrained write step (no writes/checks) can downgrade directly to read
  const unconstrainedWriteStep = {
    ...readStep,
    id: 's-unconstrained',
    access: 'write' as const
  }
  const unconstrainedDowngrade = toggleStepAccessOverride({}, unconstrainedWriteStep, 1)
  assert.equal(unconstrainedDowngrade.kind, 'updated')
  assert.deepEqual(unconstrainedDowngrade.accessOverrides, { 's-unconstrained': 'read' })

  // Constrained write step (writes or checks declared) blocks direct downgrade and yields revision note info
  const constrainedWriteStep = {
    ...readStep,
    id: 's-constrained',
    title: 'Generate DE table',
    access: 'write' as const,
    writes: ['results/de.tsv'],
    checks: [{ kind: 'file_exists' as const, path: 'results/de.tsv' }]
  }
  const blocked = toggleStepAccessOverride({}, constrainedWriteStep, 2)
  assert.equal(blocked.kind, 'blocked_downgrade')
  assert.deepEqual(blocked.accessOverrides, {})
  if (blocked.kind === 'blocked_downgrade') {
    assert.deepEqual(blocked.blockedStep, {
      id: 's-constrained',
      index: 3,
      title: 'Generate DE table'
    })
    const suggestion = formatPlanAccessStepCopy(
      planCopy.accessDowngradeRevisionTemplate,
      blocked.blockedStep.index,
      blocked.blockedStep.title
    )
    const once = appendPlanRevisionSuggestion('', suggestion)
    const twice = appendPlanRevisionSuggestion(once, suggestion)
    assert.equal(once, suggestion)
    assert.equal(twice, suggestion)
  }
})

test('planReviewResponse and createPlanReviewRequest validate and persist valid legacy accessOverrides; reject invalid whole approval', async () => {
  const spec = ensureScientificAuditPlanStep({
    ...makeResearchReadPlan(),
    steps: [
      makeResearchReadPlan().steps[0]!,
      {
        ...makeResearchReadPlan().steps[1]!,
        id: 's2-constrained-write',
        access: 'write',
        writes: ['results/out.tsv']
      }
    ]
  })
  const auditStep = spec.steps.find(isScientificAuditStep)!
  const replanImpact: PlanReplanParallelImpact = {
    preservedRunningSteps: [],
    affectedRunningSteps: []
  }

  // Revise response omits accessOverrides even if passed, and passes agentInteraction schema
  const revisePayload = planReviewResponse('req-revise', 'revise', 'Split step 2', {
    's1-inspect': 'write'
  })
  assert.equal(
    KERNEL_HOST_CAPABILITY_REGISTRY['agentInteraction.request'].result.safeParse(revisePayload)
      .success,
    true
  )
  assert.equal(
    revisePayload.answers.some((a) => a.question === 'plan_access_overrides'),
    false
  )
  assert.equal(revisePayload.globalNote, 'Split step 2')

  // A mixed invalid override must reject the whole approval.
  const tamperedResponse = {
    requestId: 'rev-1',
    answers: [
      { questionIndex: 0, question: 'plan_review', kind: 'option' as const, answer: 'approve' },
      {
        questionIndex: 1,
        question: 'plan_access_overrides',
        kind: 'custom' as const,
        answer: JSON.stringify({
          's1-inspect': 'write',
          's2-constrained-write': 'read',
          [auditStep.id]: 'write'
        })
      }
    ]
  }
  assert.throws(
    () => parsePlanReviewAccessOverrides(tamperedResponse, spec, replanImpact),
    /declares writes/
  )
  const validLegacyResponse = {
    ...tamperedResponse,
    answers: [
      tamperedResponse.answers[0]!,
      { ...tamperedResponse.answers[1]!, answer: JSON.stringify({ 's1-inspect': 'write' }) }
    ]
  }
  assert.deepEqual(
    { ...parsePlanReviewAccessOverrides(validLegacyResponse, spec, replanImpact) },
    { 's1-inspect': 'write' }
  )

  const appendedEvents: Array<Record<string, unknown>> = []
  const run = {
    phiSessionId: 'phi-sess-1',
    runId: 'run-1',
    cwd: '/tmp/project',
    sessionGeneration: 1,
    cancelled: false
  }
  let response = tamperedResponse
  const handler = createPlanReviewRequest({
    fields: {
      optionalStringField: (record, key) =>
        typeof record[key] === 'string' ? (record[key] as string) : undefined
    },
    runs: {
      findByRuntimeSessionId: () => run
    },
    projects: {
      getById: () => ({ name: 'Demo', location: { kind: 'local' } })
    },
    sessions: {
      findById: () => ({ workMode: 'plan_execute' }),
      sessionPath: () => '/tmp/session.jsonl'
    },
    renderer: {
      getActiveWindow: () => null,
      waitForResponse: async () => response
    },
    timeline: {
      append: (_sessionId, event) => {
        appendedEvents.push(event)
        return event
      },
      broadcast: () => undefined
    },
    state: {
      createId: () => 'rev-1',
      markNeedsInput: () => undefined,
      markInputCancelled: () => undefined,
      markInputAnswered: () => undefined,
      notifySessionChanged: () => undefined
    }
  })

  const reviewRequest = {
    runtimeSessionId: 'rt-1',
    title: 'GSE12345 Plan',
    planContent: '# Plan\n1. Inspect',
    planFilePath: 'local://PLAN.md',
    steps: {
      ...spec,
      literatureReview: {
        needed: false,
        rationale: 'Local cohort QC check',
        verificationStatus: 'verified'
      }
    }
  }
  const context = { originSessionId: 'rt-1', kernelOrigin: true as const }
  const invalidLegacy = await handler(reviewRequest, context)
  assert.equal(invalidLegacy.decision, 'revise')
  assert.match(invalidLegacy.note ?? '', /declares writes/)
  response = validLegacyResponse
  const result = await handler(reviewRequest, context)

  assert.equal(
    KERNEL_HOST_CAPABILITY_REGISTRY['planReview.request'].result.safeParse(result).success,
    true
  )
  assert.equal(result.decision, 'approve')
  assert.deepEqual({ ...result.accessOverrides }, { 's1-inspect': 'write' })
  const decidedEvent = appendedEvents.filter((e) => e.type === 'plan_review_decided').at(-1)
  assert.ok(decidedEvent)
  assert.equal(decidedEvent.approvalRequested, true)
  assert.deepEqual({ ...(decidedEvent.accessOverrides as object) }, { 's1-inspect': 'write' })

  response = {
    requestId: 'rev-1',
    answers: [
      tamperedResponse.answers[0]!,
      {
        questionIndex: 1,
        question: 'plan_capability_overrides',
        kind: 'custom',
        answer: JSON.stringify({ 's1-inspect': ['read', 'write', 'compute'] })
      }
    ]
  }
  const accepted = await handler(reviewRequest, context)
  assert.equal(
    KERNEL_HOST_CAPABILITY_REGISTRY['planReview.request'].result.safeParse(accepted).success,
    true
  )
  assert.equal(accepted.decision, 'approve')
  assert.deepEqual(
    { ...accepted.capabilityOverrides },
    { 's1-inspect': ['read', 'compute', 'write'] }
  )
  const latest = appendedEvents.filter((event) => event.type === 'plan_review_decided').at(-1)!
  assert.deepEqual(
    { ...(latest.capabilityOverrides as object) },
    { 's1-inspect': ['read', 'compute', 'write'] }
  )

  // An invalid capability request must not silently route an approved original plan to the executor.
  response.answers[1]!.answer = JSON.stringify({ 's2-constrained-write': ['read', 'compute'] })
  const denied = await handler(reviewRequest, context)
  assert.equal(denied.decision, 'revise')
  assert.match(denied.note ?? '', /declares writes/)
  assert.equal(denied.capabilityOverrides, undefined)
  const rejectedEvent = appendedEvents
    .filter((event) => event.type === 'plan_review_decided')
    .at(-1)!
  assert.equal(rejectedEvent.decision, 'revise')
})

test('approval re-evaluates auto-audit from the original proposal and preserves explicit audit', () => {
  const availableAgents = new Set(['PlanStep', 'Wrapper', 'ScientificAudit'])
  const allReadResearch = makeResearchReadPlan()
  const baseline = ensureScientificAuditPlanStep(allReadResearch, availableAgents)
  assert.equal(baseline.steps.some(isScientificAuditStep), true)
  const upgraded = applyApprovedCapabilityOverrides(baseline, { 's2-model': 'write' }, undefined, {
    availableAgents
  })
  assert.ok(upgraded.ok)
  assert.equal(upgraded.spec.steps.find((s) => s.id === 's2-model')?.access, 'write')
  const attachedAudit = upgraded.spec.steps.find(isScientificAuditStep)
  assert.ok(attachedAudit)
  assert.equal(attachedAudit.access, 'read')
  assert.deepEqual(attachedAudit.dependsOn, ['s1-inspect', 's2-model'])
  const originalWrite = {
    ...baseline,
    steps: baseline.steps.map((step) =>
      step.id === 's2-model' ? { ...step, access: 'write' as const } : step
    )
  }
  const downgraded = applyApprovedCapabilityOverrides(
    originalWrite,
    { 's2-model': 'read' },
    undefined,
    { availableAgents }
  )
  assert.ok(downgraded.ok)
  assert.equal(downgraded.spec.steps.find((s) => s.id === 's2-model')?.access, 'read')
  assert.equal(downgraded.spec.steps.some(isScientificAuditStep), true)
  // If the planner explicitly requested this ScientificAudit rather than Phi inserting it,
  // a user override to a different step must not delete that explicit step.
  const explicit = applyApprovedCapabilityOverrides(
    upgraded.spec,
    { 's2-model': 'read' },
    undefined,
    { availableAgents }
  )
  assert.ok(explicit.ok)
  assert.equal(explicit.spec.steps.some(isScientificAuditStep), true)
  const locked = applyApprovedCapabilityOverrides(
    upgraded.spec,
    undefined,
    { 's1-inspect': ['read', 'write'], [attachedAudit.id]: ['read', 'compute', 'write'] },
    {
      availableAgents,
      replanImpact: {
        preservedRunningSteps: [{ id: 's1-inspect', title: 'Inspect' }],
        affectedRunningSteps: []
      }
    }
  )
  assert.equal(locked.ok, false)
})

test('independent capability toggles keep read mandatory and preview each authorized combination', () => {
  const step = {
    ...makeResearchReadPlan().steps[0]!,
    capabilities: ['read'] as ('read' | 'compute' | 'write')[]
  }
  const compute = toggleStepCapabilityOverride({}, step, 'compute', 0)
  assert.deepEqual(compute.capabilityOverrides, { [step.id]: ['read', 'compute'] })
  const both = toggleStepCapabilityOverride(compute.capabilityOverrides, step, 'write', 0)
  assert.deepEqual(both.capabilityOverrides, { [step.id]: ['read', 'compute', 'write'] })
  const write = toggleStepCapabilityOverride(both.capabilityOverrides, step, 'compute', 0)
  assert.deepEqual(effectivePlanStepCapabilities(step, write.capabilityOverrides), [
    'read',
    'write'
  ])
  const none = toggleStepCapabilityOverride(write.capabilityOverrides, step, 'write', 0)
  assert.deepEqual(none.capabilityOverrides, {})
  assert.deepEqual(effectivePlanStepCapabilities({ ...step, id: 'constructor' }, {}), ['read'])
  const html = renderToStaticMarkup(
    React.createElement(PlanReviewSteps, {
      plan: { ...makeResearchReadPlan(), steps: [step] },
      capabilityOverrides: write.capabilityOverrides,
      onToggleStepCapability: () => undefined
    })
  )
  assert.match(html, /data-phi-plan-capability-toggle="s1-inspect:compute"/)
  assert.match(html, /data-phi-plan-capability-toggle="s1-inspect:write"/)
  assert.doesNotMatch(html, /data-phi-plan-capability-toggle="s1-inspect:read"/)
  assert.match(html, /aria-pressed="false"[^>]*data-phi-plan-capability="compute"/)
  assert.match(html, /aria-pressed="true"[^>]*data-phi-plan-capability="write"/)
})

test('capability approval payload validates both bits independently and rejects invalid overrides', () => {
  const spec = makeResearchReadPlan()
  const response = planReviewResponse('req', 'approve', '', undefined, {
    's1-inspect': ['read', 'write']
  })
  assert.equal(
    KERNEL_HOST_CAPABILITY_REGISTRY['agentInteraction.request'].result.safeParse(response).success,
    true
  )
  const overrides = parsePlanReviewCapabilityOverrides(response, spec)
  assert.deepEqual({ ...overrides }, { 's1-inspect': ['read', 'write'] })
  const result = applyApprovedCapabilityOverrides(
    {
      ...spec,
      steps: [
        { ...spec.steps[0]!, instructions: 'Read file headers.', acceptance: 'Summarize headers.' }
      ]
    },
    undefined,
    overrides
  )
  assert.ok(result.ok)
  assert.equal(result.spec.steps[0]?.access, 'write')
  assert.deepEqual(result.spec.steps[0]?.capabilities, ['read', 'write'])
  const invalid = applyApprovedCapabilityOverrides(
    {
      ...spec,
      steps: [
        {
          ...spec.steps[0]!,
          access: 'write',
          capabilities: ['read', 'compute', 'write'],
          instructions: 'Run Python to calculate values.',
          acceptance: 'Report calculated values.'
        }
      ]
    },
    undefined,
    { 's1-inspect': ['read', 'write'] }
  )
  assert.equal(invalid.ok, false)
  const locked = {
    preservedRunningSteps: [{ id: 's1-inspect', title: 'Inspect' }],
    affectedRunningSteps: []
  }
  assert.throws(() => parsePlanReviewCapabilityOverrides(response, spec, locked), /not editable/)
  assert.equal(
    KERNEL_HOST_CAPABILITY_REGISTRY['planReview.request'].result.safeParse({
      decision: 'approve',
      capabilityOverrides: { 's1-inspect': ['compute'] }
    }).success,
    false
  )
})

test('preview and approved review history preserve explicit capability combinations across languages', () => {
  const spec = makeResearchReadPlan()
  const review = planReviewItemFromEvent({
    type: 'plan_review_submitted',
    reviewId: 'review-caps',
    title: 'Inspect',
    content: 'Plan',
    planFilePath: 'local://PLAN.md',
    steps: spec
  })
  assert.ok(review)
  const items: ChatItem[] = [review]
  assert.equal(
    applyPlanReviewDecision(items, {
      type: 'plan_review_decided',
      reviewId: 'review-caps',
      decision: 'approve',
      capabilityOverrides: { 's1-inspect': ['read', 'write'] }
    }),
    true
  )
  const updated = items[0]
  assert.ok(updated?.role === 'plan_review' && updated.steps)
  const step = updated.steps.steps[0]!
  assert.equal(step.access, 'write')
  assert.deepEqual(step.capabilities, ['read', 'write'])
  try {
    setUiLanguage('zh-CN')
    const zh = renderToStaticMarkup(React.createElement(PlanReviewSteps, { plan: updated.steps }))
    assert.match(zh, /计算：脚本与受限探查（遵循工具审批） · 已禁用/)
    setUiLanguage('en')
    const en = renderToStaticMarkup(React.createElement(PlanReviewSteps, { plan: updated.steps }))
    assert.match(
      en,
      /Compute: scripts and bounded inspection \(subject to tool approvals\) · Disabled/
    )
  } finally {
    setUiLanguage('en')
  }
})

function svgGeometry(markup: string): string {
  const match = markup.match(/<svg[^>]*>([\s\S]*?)<\/svg>/)
  assert.ok(match, 'expect an SVG glyph')
  return match[1]!
}

test('plan capability marks use file-read, CPU and edit glyphs, never terminal for compute', () => {
  const geometry = (icon: React.ElementType): string =>
    svgGeometry(renderToStaticMarkup(React.createElement(icon)))
  assert.equal(geometry(PhiIcons.tool.compute), geometry(FiCpu))
  assert.notEqual(geometry(PhiIcons.tool.compute), geometry(FiTerminal))
  assert.equal(geometry(PhiIcons.tool.read), geometry(FiFileText))
  assert.equal(geometry(PhiIcons.tool.edit), geometry(FiEdit3))
  const mark = renderToStaticMarkup(
    React.createElement(PlanAccessMark, {
      access: 'read',
      capabilities: ['read', 'compute'],
      stepId: 'qc',
      onToggleCapability: () => undefined
    })
  )
  const cpu = mark.slice(mark.indexOf('data-phi-plan-capability="compute"'))
  assert.equal(svgGeometry(cpu), geometry(FiCpu))
})

test('all previously started historical steps are locked in review and capability override validation', () => {
  const spec = makeResearchReadPlan()
  const impact: PlanReplanParallelImpact = {
    lockedStepIds: ['s1-inspect'],
    affectedRunningSteps: [],
    preservedRunningSteps: []
  }
  const lockedStepIds = collectLockedReplanStepIds(impact)
  assert.ok(lockedStepIds.has('s1-inspect'))
  const html = renderToStaticMarkup(
    React.createElement(PlanReviewSteps, {
      plan: spec,
      lockedStepIds,
      onToggleStepCapability: () => undefined
    })
  )
  assert.doesNotMatch(html, /data-phi-plan-capability-toggle="s1-inspect:/)
  assert.match(html, /data-phi-plan-capability-toggle="s2-model:compute"/)
  const attempted = planReviewResponse('review-locked', 'approve', '', undefined, {
    's1-inspect': ['read', 'write']
  })
  assert.throws(() => parsePlanReviewCapabilityOverrides(attempted, spec, impact), /not editable/)
  const result = applyApprovedCapabilityOverrides(
    spec,
    undefined,
    { 's1-inspect': ['read', 'write'] },
    { replanImpact: impact }
  )
  assert.equal(result.ok, false)
})

test('structured user approval stays visible as consent, not confirmed admission; graph changes need fresh consent', () => {
  const spec = makeResearchReadPlan()
  const review = planReviewItemFromEvent({
    type: 'plan_review_submitted',
    reviewId: 'intent',
    title: 'Inspect',
    content: 'Plan',
    planFilePath: 'local://PLAN.md',
    steps: spec
  })
  assert.ok(review)
  const items: ChatItem[] = [review]
  applyPlanReviewDecision(items, {
    type: 'plan_review_decided',
    reviewId: 'intent',
    decision: 'approve',
    approvalRequested: true,
    capabilityOverrides: { 's1-inspect': ['read', 'write'] }
  })
  const updated = items[0]
  assert.ok(updated?.role === 'plan_review' && updated.steps)
  assert.equal(updated.status, 'approval_requested')
  assert.equal(planReviewShownInTranscript(updated, null), false)
  assert.ok(
    renderToStaticMarkup(React.createElement(PlanReviewCard, { item: updated, cwd: '' })).includes(
      planCopy.approvalRequested
    )
  )
  assert.deepEqual(updated.steps.steps[0]?.capabilities, ['read', 'write'])
  const audited = ensureScientificAuditPlanStep(updated.steps)
  assert.equal(requiresPlanReviewReconfirmation(updated.steps, audited), true)
  assert.equal(requiresPlanReviewReconfirmation(audited, audited), false)
  const newImpact = {
    affectedRunningSteps: [{ id: 'new', title: 'New' }],
    preservedRunningSteps: []
  }
  assert.equal(requiresPlanReviewReconfirmation(audited, audited, null, newImpact), true)
})
