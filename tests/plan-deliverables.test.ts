import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { createPlanStepsExtension } from '../src/main/agent/engine/phi-extension/extensions/plan-steps'
import { validatePlanSpec } from '../src/main/agent/plan/model/plan-spec'
import {
  createPlanRunState,
  reducePlanRun,
  validatePlanRunState
} from '../src/main/agent/plan/model/plan-run-state'
import { replanPrompt } from '../src/main/agent/plan/replan-prompt'
import { planReviewContent } from '../src/main/agent/plan/plan-review-content'
import { planSpecSchema, planRunStateSchema } from '../src/shared/kernel-protocol/plan-schemas'
import { KERNEL_HOST_CAPABILITY_REGISTRY } from '../src/shared/kernel-protocol/host-capabilities'
import {
  MAX_DELIVERABLE_CANDIDATES,
  MAX_DELIVERABLE_PATH_BYTES
} from '../src/shared/presentedFileTypes'
import type { PlanSpec } from '../src/shared/planRunTypes'
import { PlanReviewSteps } from '../src/renderer/src/features/plan/components/PlanReviewSteps'
import { planReviewItemFromEvent } from '../src/renderer/src/features/plan/lib/planReview'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

const spec: PlanSpec = {
  version: 1,
  goal: 'Create a report for the user',
  steps: [
    {
      id: 'make-report',
      title: 'Make report',
      access: 'write',
      capabilities: ['read', 'compute', 'write'],
      instructions: 'Write the report and supporting data files.',
      acceptance: 'Report is saved.',
      dependsOn: [],
      writes: ['cache/normalized.tsv', 'logs/check.log', 'results/report.pdf'],
      checks: [{ kind: 'file_exists', path: 'results/report.pdf' }]
    }
  ]
}

const declaredPaths = ['results/report.pdf', 'results/汇总 数据.tsv']
const createdAt = '2026-12-04T00:00:00.000Z'
const pausedAt = '2026-12-04T00:01:00.000Z'
const replannedAt = '2026-12-04T00:02:00.000Z'

test('final deliverables are optional exact declarations, independent of step writes and checks', () => {
  const withAliases = ['./results/report.pdf', 'results//report.pdf', declaredPaths[1]]
  const result = validatePlanSpec({ ...spec, deliverables: withAliases })
  assert.ok(result.ok)
  assert.deepEqual(result.spec.deliverables, declaredPaths)
  assert.deepEqual(result.spec.steps[0].writes, spec.steps[0].writes)
  assert.deepEqual(result.spec.steps[0].checks, spec.steps[0].checks)
  assert.notEqual(result.spec.deliverables, withAliases)
  const review = planReviewContent(result.spec)
  assert.match(review, /## Final deliverables\n\n- "results\/report\.pdf"/)
  assert.doesNotMatch(review, /cache\/normalized\.tsv|logs\/check\.log/)

  const absent = validatePlanSpec(spec)
  assert.ok(absent.ok)
  assert.equal(absent.spec.deliverables, undefined)
  const cleared = validatePlanSpec({ ...spec, deliverables: [] })
  assert.ok(cleared.ok)
  assert.deepEqual(cleared.spec.deliverables, [])
})

test('model and RPC reject unsafe, non-literal and oversized declaration paths', () => {
  for (const path of [
    '',
    '.',
    'results/',
    'results/.',
    ' report.pdf',
    'report.pdf ',
    'results\\report.pdf',
    '/workspace/report.pdf',
    'C:\\work\\report.pdf',
    './C:/report.pdf',
    'C:report.pdf',
    '\\\\server\\report.pdf',
    'results/../report.pdf',
    '~/report.pdf',
    './~/report.pdf',
    'ssh://remote/report.pdf',
    'results/*.pdf',
    'results/result?.pdf',
    'results/[12].pdf',
    'results/{a,b}.pdf',
    'bad\0.pdf',
    'bad\npath.pdf',
    '\ud800.pdf',
    '表'.repeat(MAX_DELIVERABLE_PATH_BYTES / 3 + 1)
  ]) {
    const value = { ...spec, deliverables: [path] }
    assert.equal(validatePlanSpec(value, '/workspace').ok, false, path.slice(0, 100))
    assert.equal(planSpecSchema.safeParse(value).success, false, path.slice(0, 100))
  }
  const tooMany = {
    ...spec,
    deliverables: Array(MAX_DELIVERABLE_CANDIDATES + 1).fill('duplicate.pdf')
  }
  assert.equal(validatePlanSpec(tooMany).ok, false)
  assert.equal(planSpecSchema.safeParse(tooMany).success, false)
  assert.equal(validatePlanSpec({ ...spec, deliverables: [42] }).ok, false)
})

test('declarations survive host review and canonical RPC/persisted plan state', () => {
  const declaration = { ...spec, deliverables: [...declaredPaths] }
  const state = createPlanRunState({
    id: 'plan-1',
    sessionId: 'session-1',
    spec: declaration,
    now: createdAt
  })
  declaration.deliverables.push('accidental-mutation.tsv')
  assert.deepEqual(state.spec.deliverables, declaredPaths)
  const persisted = JSON.parse(JSON.stringify(state))
  assert.deepEqual(validatePlanRunState(persisted)?.spec.deliverables, declaredPaths)
  assert.deepEqual(planRunStateSchema.parse(persisted).spec.deliverables, declaredPaths)
  const params = KERNEL_HOST_CAPABILITY_REGISTRY['planReview.request'].params.parse({
    runtimeSessionId: 'runtime-1',
    title: 'Review report plan',
    planContent: '# Plan',
    planFilePath: 'local://PLAN.md',
    steps: state.spec
  })
  assert.deepEqual(params.steps?.deliverables, declaredPaths)
})

test('replan omission preserves the approved declaration; replacement and removal are explicit', () => {
  const state = createPlanRunState({
    id: 'plan-1',
    sessionId: 'session-1',
    spec: { ...spec, deliverables: [...declaredPaths] },
    now: createdAt
  })
  const paused = reducePlanRun(state, { type: 'pause', at: pausedAt })
  const replace = (candidate: PlanSpec): PlanSpec =>
    reducePlanRun(paused, {
      type: 'replace_remaining_steps',
      spec: candidate,
      at: replannedAt
    }).spec
  assert.deepEqual(replace(spec).deliverables, declaredPaths)
  assert.deepEqual(replace({ ...spec, deliverables: ['new-report.md'] }).deliverables, [
    'new-report.md'
  ])
  assert.deepEqual(replace({ ...spec, deliverables: [] }).deliverables, [])
  const prompt = replanPrompt(paused)
  assert.match(prompt, /Preserve the user-facing deliverables/)
  assert.match(prompt, /"deliverables":\["results\/report\.pdf","results\/汇总 数据\.tsv"\]/)
})

test('provider tool schema uses matching bounded optional declarations', () => {
  let captured: Record<string, unknown> | undefined
  const factory = createPlanStepsExtension({
    planExecuteModeActive: () => true,
    proposePlanSteps: async () => ({ content: [{ type: 'text', text: 'ok' }] })
  } as never)
  factory({
    registerTool: (definition: { parameters: Record<string, unknown> }) => {
      captured = definition.parameters
    }
  } as never)
  assert.ok(captured)
  const properties = captured.properties as Record<string, Record<string, unknown>>
  assert.equal(properties.deliverables.maxItems, MAX_DELIVERABLE_CANDIDATES)
  assert.equal(
    (properties.deliverables.items as Record<string, unknown>).maxLength,
    MAX_DELIVERABLE_PATH_BYTES
  )
  assert.ok(!(captured.required as string[]).includes('deliverables'))
  assert.match(
    String(properties.deliverables.description),
    /Only final files requested by the user/
  )
})

test('existing approval UI and restored event show only the declared file list in both languages', () => {
  const review = planReviewItemFromEvent({
    type: 'plan_review_submitted',
    reviewId: 'review-1',
    title: 'Review report plan',
    content: '# Plan',
    planFilePath: 'local://PLAN.md',
    steps: { ...spec, deliverables: declaredPaths }
  })
  assert.ok(review?.steps)
  assert.deepEqual(review.steps.deliverables, declaredPaths)
  for (const [language, heading] of [
    ['en', 'Final deliverables'],
    ['zh-CN', '最终交付文件']
  ] as const) {
    setUiLanguage(language)
    const markup = renderToStaticMarkup(createElement(PlanReviewSteps, { plan: review.steps }))
    assert.ok(markup.includes(heading))
    const deliveryList = markup.match(/<ul[^>]*data-phi-plan-deliverables[^>]*>(.*?)<\/ul>/)?.[1]
    assert.ok(deliveryList)
    for (const path of declaredPaths) assert.ok(deliveryList.includes(path))
    assert.doesNotMatch(deliveryList, /cache\/normalized\.tsv|logs\/check\.log/)
  }
  assert.doesNotMatch(
    renderToStaticMarkup(createElement(PlanReviewSteps, { plan: spec })),
    /data-phi-plan-deliverables/
  )
})
