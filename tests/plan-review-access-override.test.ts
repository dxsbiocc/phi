import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { KERNEL_HOST_CAPABILITY_REGISTRY } from '../src/shared/kernel-protocol/host-capabilities'
import type { PlanSpec } from '../src/shared/planRunTypes'
import { createPlanReviewRequest } from '../src/main/agent/host-requests/plan-review-request'
import { PlanReviewPanel } from '../src/renderer/src/features/plan/components/PlanReviewPanel'
import { PlanReviewCard } from '../src/renderer/src/features/plan/components/PlanReviewCard'
import { PlanReviewSteps } from '../src/renderer/src/features/plan/components/PlanReviewSteps'
import { planCopy } from '../src/renderer/src/features/plan/lib/planCopy'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import type { ChatItem } from '../src/renderer/src/types'
import {
  applyPlanReviewDecision,
  planReviewItemFromEvent,
  planReviewShownInTranscript,
  planReviewResponse
} from '../src/renderer/src/features/plan/lib/planReview'

const steps: PlanSpec = {
  version: 2,
  goal: 'Inspect cohort matrix and report',
  steps: [
    {
      id: 'inspect',
      title: 'Inspect raw count matrix',
      agent: 'PlanInspect',
      dependsOn: [],
      instructions: 'Inspect the matrix and report existing dimensions.',
      acceptance: 'Report dimensions.'
    },
    {
      id: 'analyse',
      title: 'Evaluate donor model',
      dependsOn: ['inspect'],
      writes: ['results/out.tsv'],
      instructions: 'Calculate the analysis and write results.',
      acceptance: 'Save results/out.tsv.'
    },
    {
      id: 'audit',
      title: 'Independent audit',
      agent: 'ScientificAudit',
      dependsOn: ['analyse'],
      instructions: 'Verify existing results.',
      acceptance: 'Report findings.'
    }
  ]
}
const legacy: PlanSpec = {
  ...steps,
  version: 1,
  steps: steps.steps.map((step) =>
    step.id === 'analyse'
      ? { ...step, access: 'write', capabilities: ['read', 'compute', 'write'] }
      : { ...step, access: 'read', capabilities: ['read', 'compute'] }
  )
}
const request = {
  runtimeSessionId: 'runtime-1',
  title: 'Plan',
  planContent: '# Plan',
  planFilePath: 'local://PLAN.md',
  steps
}

function reviewHandler(response: ReturnType<typeof planReviewResponse>): {
  handler: ReturnType<typeof createPlanReviewRequest<Record<string, unknown>>>
  events: Array<Record<string, unknown>>
  presented: () => number
} {
  const events: Array<Record<string, unknown>> = []
  const run = {
    phiSessionId: 'phi-session-1',
    runId: 'prompt-1',
    cwd: '/tmp/project',
    sessionGeneration: 1,
    cancelled: false
  }
  let presented = 0
  const handler = createPlanReviewRequest({
    fields: {
      optionalStringField: (record, key) =>
        typeof record[key] === 'string' ? (record[key] as string) : undefined
    },
    runs: { findByRuntimeSessionId: () => run },
    projects: { getById: () => undefined },
    sessions: { findById: () => undefined, sessionPath: () => 'phi-session:phi-session-1' },
    renderer: {
      getActiveWindow: () => null,
      waitForResponse: async () => {
        presented++
        return response
      }
    },
    timeline: {
      append: (_sessionId, event) => {
        events.push(event)
        return event
      },
      broadcast: () => undefined
    },
    state: {
      createId: () => 'review-1',
      markNeedsInput: () => undefined,
      markInputCancelled: () => undefined,
      markInputAnswered: () => undefined,
      notifySessionChanged: () => undefined
    }
  })
  return { handler, events, presented: () => presented }
}

test('V2 review has no step permission controls and retains role and dependency information', () => {
  for (const language of ['en', 'zh-CN'] as const) {
    setUiLanguage(language)
    const html = renderToStaticMarkup(React.createElement(PlanReviewSteps, { plan: steps }))
    assert.match(html, /PlanInspect/)
    assert.match(html, /ScientificAudit/)
    assert.match(html, /Evaluate donor model/)
    assert.doesNotMatch(html, /data-phi-plan-(?:capability|access)|data-phi-legacy-plan-step/)
    const submitted = planReviewResponse('review-1', 'approve')
    assert.deepEqual(
      submitted.answers.map((answer) => answer.question),
      ['plan_review']
    )
  }
})

test('current approval passes strict host result schema; never persist or accept old override inputs', async () => {
  const approved = planReviewResponse('review-1', 'approve')
  const { handler, events } = reviewHandler(approved)
  const context = { originSessionId: 'runtime-1', kernelOrigin: true as const }
  assert.deepEqual(await handler(request, context), { decision: 'approve' })
  assert.equal(events.at(-1)?.approvalRequested, true)
  assert.equal(
    KERNEL_HOST_CAPABILITY_REGISTRY['planReview.request'].result.safeParse({ decision: 'approve' })
      .success,
    true
  )
  for (const [key, value] of [
    ['accessOverrides', { inspect: 'write' }],
    ['capabilityOverrides', { inspect: ['read', 'write'] }]
  ] as const) {
    assert.equal(
      KERNEL_HOST_CAPABILITY_REGISTRY['planReview.request'].result.safeParse({
        decision: 'approve',
        [key]: value
      }).success,
      false
    )
  }
  for (const question of ['plan_access_overrides', 'plan_capability_overrides']) {
    const withOverride = {
      ...approved,
      answers: [
        ...approved.answers,
        { questionIndex: 1, question, kind: 'custom' as const, answer: '{"inspect":"write"}' }
      ]
    }
    const old = reviewHandler(withOverride)
    const rejected = await old.handler(request, context)
    assert.equal(rejected.decision, 'revise')
    assert.match(rejected.note ?? '', /no longer supported/)
    assert.equal(old.events.at(-1)?.approvalRequested, undefined)
    assert.equal(old.events.at(-1)?.accessOverrides, undefined)
    assert.equal(old.events.at(-1)?.capabilityOverrides, undefined)
  }
})

test('fresh legacy plan never reaches user approval or gets upgraded, even from kernel', async () => {
  const { handler, presented, events } = reviewHandler(planReviewResponse('review-1', 'approve'))
  const context = { originSessionId: 'runtime-1', kernelOrigin: true as const }
  await assert.rejects(handler({ ...request, steps: legacy }, context), /version/i)
  assert.equal(presented(), 0)
  assert.equal(events.length, 0)
  assert.equal(
    KERNEL_HOST_CAPABILITY_REGISTRY['planReview.request'].params.safeParse({
      ...request,
      steps: legacy
    }).success,
    false
  )
})

test('V1 history retains archived permissions, including old approval overrides, but has no ability to approve', () => {
  for (const language of ['en', 'zh-CN'] as const) {
    setUiLanguage(language)
    const review = planReviewItemFromEvent({
      type: 'plan_review_submitted',
      reviewId: 'legacy-review',
      title: 'Previously approved plan',
      content: '# Old plan',
      planFilePath: 'local://PLAN.md',
      steps: legacy
    })
    assert.ok(review)
    const items: ChatItem[] = [review]
    applyPlanReviewDecision(items, {
      type: 'plan_review_decided',
      reviewId: review.reviewId,
      decision: 'approve',
      approvalRequested: true,
      accessOverrides: { inspect: 'write' }
    })
    const updated = items[0]
    assert.ok(updated?.role === 'plan_review' && updated.steps)
    assert.deepEqual(updated.steps.steps[0]?.capabilities, ['read', 'compute', 'write'])
    assert.equal(updated.status, 'approval_requested')
    assert.equal(planReviewShownInTranscript(updated, null), false)
    const card = renderToStaticMarkup(
      React.createElement(PlanReviewCard, { item: updated, cwd: '' })
    )
    assert.ok(card.includes(planCopy.legacyPlanArchive))
    assert.match(card, /data-phi-legacy-plan-step="inspect"/)
    assert.doesNotMatch(card, /data-phi-plan-(?:capability|access)/)
    const panel = renderToStaticMarkup(
      React.createElement(PlanReviewPanel, {
        request: {
          requestId: 'old',
          questions: [],
          planReview: {
            title: request.title,
            content: request.planContent,
            planFilePath: request.planFilePath,
            steps: legacy
          }
        },
        onRespond: () => undefined
      })
    )
    assert.ok(panel.includes(planCopy.legacyPlanArchive))
    assert.doesNotMatch(panel, /gui-e2e-plan-review-approve|data-phi-plan-(?:capability|access)/)
  }
})

test('V2 event decoder never interprets obsolete overrides as changes to the reviewed graph', () => {
  const review = planReviewItemFromEvent({
    type: 'plan_review_submitted',
    reviewId: 'new-review',
    title: 'Current plan',
    content: '# New plan',
    planFilePath: 'local://PLAN.md',
    steps
  })
  assert.ok(review)
  const items: ChatItem[] = [review]
  applyPlanReviewDecision(items, {
    type: 'plan_review_decided',
    reviewId: review.reviewId,
    decision: 'approve',
    approvalRequested: true,
    capabilityOverrides: { inspect: ['read', 'write'] }
  })
  const updated = items[0]
  assert.ok(updated?.role === 'plan_review' && updated.steps)
  assert.equal(updated.status, 'approval_requested')
  assert.deepEqual(updated.steps, steps)
  assert.equal(planReviewShownInTranscript(updated, null), false)
})
