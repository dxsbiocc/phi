import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import type { PlanSpec } from '../src/shared/planRunTypes'
import UserInteractionPanel from '../src/renderer/src/components/UserInteractionPanel'
import { PlanReviewCard } from '../src/renderer/src/features/plan/components/PlanReviewCard'
import {
  applyPlanReviewDecision,
  planReviewItemFromEvent,
  planReviewResponse,
  planReviewShownInTranscript
} from '../src/renderer/src/features/plan/lib/planReview'

const proposal = {
  title: 'Analysis plan',
  content: '# Analysis plan\n\n- Inspect data\n- Write report',
  planFilePath: 'local://analysis-plan.md'
}

const structuredPlan = {
  version: 2,
  goal: 'Publish the analysis',
  steps: [
    {
      id: 'inspect',
      title: 'Inspect source data',
      instructions: 'Read the source files and note anomalies.',
      acceptance: 'Anomalies are documented.',
      dependsOn: [],

      agent: 'explore'
    },
    {
      id: 'write-report',
      title: 'Write report',
      instructions: 'Write the final report.',
      acceptance: 'The report is saved.',
      dependsOn: ['inspect'],

      writes: ['report.md']
    }
  ]
} satisfies PlanSpec

setUiLanguage('zh-CN')

test('plan review panel renders the proposal and both decisions', () => {
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(UserInteractionPanel, {
        request: { requestId: 'review-1', questions: [], planReview: proposal },
        onRespond: () => undefined
      })
    )
  )
  assert.match(markup, /aria-label="计划等待评审"/)
  assert.match(markup, /Inspect data/)
  assert.match(markup, /aria-label="批准"/)
  assert.match(markup, /aria-label="修改"/)
  assert.doesNotMatch(markup, />批准</)
  assert.doesNotMatch(markup, />修改</)
  assert.doesNotMatch(markup, /批准并开始执行/)
  assert.doesNotMatch(markup, /只能探索和修改计划/)
  assert.doesNotMatch(markup, /data-phi-plan-steps/)
})

test('plan review panel shows structured steps with folded details', () => {
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(UserInteractionPanel, {
        request: {
          requestId: 'review-steps',
          questions: [],
          planReview: { ...proposal, steps: structuredPlan }
        },
        onRespond: () => undefined
      })
    )
  )
  assert.match(markup, /data-phi-plan-steps="true"/)
  assert.match(markup, /1\. Inspect source data/)
  assert.match(markup, /2\. Write report/)
  assert.doesNotMatch(markup, /data-phi-plan-capability|data-phi-plan-access-toggle/)
  assert.match(markup, /依赖第 1 步/)
  assert.match(markup, /智能体：explore/)
  assert.match(markup, /说明与完成标准/)
  assert.match(markup, /Read the source files and note anomalies\./)
  assert.match(markup, /Anomalies are documented\./)
  assert.doesNotMatch(markup, /<details[^>]*\sopen(?:=|\s|>)/)
})

test('research review displays the bound question before approving its independent stage', () => {
  const researchQuestion = '哪些基因达到预设阈值？'
  const markup = renderToStaticMarkup(
    createElement(UserInteractionPanel, {
      request: {
        requestId: 'review-scientific',
        questions: [],
        planReview: {
          ...proposal,
          steps: { ...structuredPlan, researchQuestion, steps: [structuredPlan.steps[0]] }
        }
      },
      onRespond: () => undefined
    })
  )
  assert.ok(markup.includes(researchQuestion))
})

test('plan review responses keep approval and requested changes distinct', () => {
  assert.deepEqual(planReviewResponse('review-1', 'approve'), {
    requestId: 'review-1',
    answers: [{ questionIndex: 0, question: 'plan_review', kind: 'option', answer: 'approve' }]
  })
  assert.deepEqual(planReviewResponse('review-1', 'revise', '  Add a validation step  '), {
    requestId: 'review-1',
    answers: [{ questionIndex: 0, question: 'plan_review', kind: 'option', answer: 'revise' }],
    globalNote: 'Add a validation step'
  })
})

test('plan timeline keeps one durable card and updates its decision', () => {
  const item = planReviewItemFromEvent({
    type: 'plan_review_submitted',
    eventId: 'event-1',
    reviewId: 'review-1',
    runId: 'run-1',
    ...proposal
  })
  assert.ok(item)
  const items = [item]
  assert.equal(
    applyPlanReviewDecision(items, {
      type: 'plan_review_decided',
      reviewId: 'review-1',
      decision: 'revise',
      note: 'Add a validation step'
    }),
    true
  )
  assert.equal(items.length, 1)
  assert.equal(items[0].status, 'revise')
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanReviewCard, { item: items[0], cwd: '/workspace' })
    )
  )
  assert.match(markup, /aria-label="计划评审记录"/)
  assert.match(markup, /计划 · Analysis plan/)
  assert.match(markup, /需要修改/)
  assert.match(markup, /查看计划详情/)
  assert.match(markup, /Inspect data/)
  assert.match(markup, /<details[^>]*data-phi-plan-review-details="true"[^>]*>/)
  assert.doesNotMatch(
    markup,
    /<details[^>]*data-phi-plan-review-details="true"[^>]*\sopen(?:=|\s|>)/
  )
  assert.match(markup, /Add a validation step/)
  assert.doesNotMatch(markup, /data-phi-plan-steps/)
})

test('plan timeline card keeps structured steps available behind a closed detail control', () => {
  const item = planReviewItemFromEvent({
    type: 'plan_review_submitted',
    eventId: 'event-steps',
    reviewId: 'review-steps',
    ...proposal,
    steps: structuredPlan
  })
  assert.ok(item)
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanReviewCard, { item, cwd: '/workspace' })
    )
  )
  assert.match(markup, /计划 · Analysis plan/)
  assert.match(markup, /等待评审/)
  assert.match(markup, /<details[^>]*data-phi-plan-review-details="true"[^>]*>/)
  assert.doesNotMatch(
    markup,
    /<details[^>]*data-phi-plan-review-details="true"[^>]*\sopen(?:=|\s|>)/
  )
  assert.match(markup, /data-phi-plan-steps="true"/)
  assert.match(markup, /Inspect source data/)
  assert.match(markup, /Write report/)
})

test('an open confirmation is the only plan surface until the user decides', () => {
  const item = planReviewItemFromEvent({
    type: 'plan_review_submitted',
    reviewId: 'review-once',
    ...proposal,
    steps: structuredPlan
  })
  assert.ok(item)
  assert.equal(planReviewShownInTranscript(item, 'review-once'), false)
  assert.equal(planReviewShownInTranscript(item, null), true)
  const items = [item]
  applyPlanReviewDecision(items, {
    type: 'plan_review_decided',
    reviewId: 'review-once',
    decision: 'approve'
  })
  assert.equal(
    items[0]?.role === 'plan_review' && planReviewShownInTranscript(items[0], null),
    false
  )
  applyPlanReviewDecision(items, {
    type: 'plan_review_decided',
    reviewId: 'review-once',
    decision: 'revise',
    note: 'Add a check'
  })
  assert.equal(
    items[0]?.role === 'plan_review' && planReviewShownInTranscript(items[0], null),
    true
  )
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(UserInteractionPanel, {
        request: {
          requestId: 'review-once',
          questions: [],
          planReview: { ...proposal, steps: structuredPlan }
        },
        onRespond: () => undefined
      })
    )
  )
  assert.match(markup, /aria-label="计划等待评审"/)
  assert.equal(markup.match(/data-phi-plan-steps="true"/g)?.length, 1)
})

test('plan review copy follows live language changes', () => {
  const item = planReviewItemFromEvent({
    type: 'plan_review_submitted',
    reviewId: 'review-language',
    ...proposal,
    steps: structuredPlan
  })
  assert.ok(item)
  const view = createElement(
    ThemeProvider,
    { theme: createTheme() },
    createElement(PlanReviewCard, { item, cwd: '/workspace' })
  )
  setUiLanguage('en')
  const english = renderToStaticMarkup(view)
  setUiLanguage('zh-CN')
  const chinese = renderToStaticMarkup(view)
  assert.match(english, /aria-label="Plan review history"/)
  assert.match(english, /View plan details/)
  assert.match(english, /Depends on step 1/)
  assert.match(chinese, /aria-label="计划评审记录"/)
  assert.match(chinese, /查看计划详情/)
  assert.match(chinese, /依赖第 1 步/)
})

function collectEmotionCss(markup: string): string {
  return Array.from(markup.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g), (match) => match[1]).join(
    '\n'
  )
}

function cssForTag(markup: string, tagPattern: RegExp): string {
  const tag = markup.match(tagPattern)?.[0]
  assert.ok(tag, `Expected tag matching ${tagPattern}`)
  const classAttr = tag.match(/\bclass="([^"]+)"/)?.[1] ?? ''
  const classes = classAttr.split(/\s+/).filter((name) => name.startsWith('css-'))
  assert.ok(classes.length > 0, `Expected Emotion classes on tag: ${tag}`)
  const allCss = collectEmotionCss(markup)
  return classes
    .map((cls) => {
      const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return Array.from(
        allCss.matchAll(new RegExp(`\\.${escaped}\\{[^}]*\\}`, 'g')),
        (m) => m[0]
      ).join('\n')
    })
    .join('\n')
}

test('plan review panel and history card prevent horizontal overflow and bound inner step details scrolling', () => {
  const longPath =
    '/workspace/cohorts/very_long_single_cell_multiomics_project_2026/results/differential_expression_deseq2_donor_paired_matrix.tsv'
  const longDoi = 'https://doi.org/10.1038/s41592-026-03029-6-long-unbroken-reference-identifier'
  const richPlan: PlanSpec = {
    version: 2,
    goal: 'Validate donor-paired multiomics pipeline without horizontal scrollbar',
    researchQuestion: `Does ${longPath} preserve donor-level pairing across batches?`,
    literatureReview: {
      needed: true,
      rationale: `Checked prior benchmarks at ${longDoi}`,
      references: [longDoi],
      databases: ['PubMed_Central_Open_Access_Subset_2026'],
      synthesis: `Synthesized guidance for ${longPath}`,
      verificationStatus: 'verified'
    },
    hypotheses: [
      {
        id: 'h_donor_paired_isg15_program',
        statement: `ISG15 increases in ${longPath}`,
        selected: true,
        statisticalUnit: 'donor',
        mechanism: 'Interferon_alpha_beta_receptor_signaling_cascade',
        falsificationCriteria: 'Donor_paired_abs_log2FoldChange_below_0.5'
      }
    ],
    steps: [
      {
        id: 'inspect',
        title: 'Inspect long cohort tables and contracts',
        instructions: `Inspect ${longPath} and verify sample headers.`,
        acceptance: `Validated schema at ${longPath}.`,
        dependsOn: [],

        agent: 'explore',
        hypothesisIds: ['h_donor_paired_isg15_program'],
        checks: [
          {
            kind: 'table_schema',
            path: longPath,
            format: 'tsv',
            minDataRows: 1,
            requiredColumns: ['donor_identifier_column_v2', 'adjusted_pvalue_benjamini_hochberg']
          }
        ],
        inputContracts: [
          {
            path: longPath,
            expectedReferenceAssembly: 'GRCh38.p14',
            requiredMatrixSemantics: ['raw_counts'],
            requireDonorMapping: true
          }
        ]
      }
    ]
  }

  const panelMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(UserInteractionPanel, {
        request: {
          requestId: 'review-scroll-check',
          questions: [],
          planReview: {
            title: `SuperLongUnbrokenPlanTitle_${longPath}`,
            content: proposal.content,
            planFilePath: proposal.planFilePath,
            steps: richPlan
          }
        },
        onRespond: () => undefined
      })
    )
  )

  // ReviewContent outer scroll container prevents horizontal scrollbar
  const reviewContentCss = cssForTag(
    panelMarkup,
    /<div[^>]*data-testid="gui-e2e-plan-review-content"[^>]*>/
  )
  assert.match(reviewContentCss, /overflow-y:auto/)
  assert.match(reviewContentCss, /overflow-x:hidden/)
  assert.match(reviewContentCss, /min-width:0/)

  // No negative horizontal margins in timeline step titles that would overhang scroll containers
  const allPanelCss = collectEmotionCss(panelMarkup)
  assert.doesNotMatch(allPanelCss, /margin-left:-/)
  assert.doesNotMatch(allPanelCss, /margin-right:-/)

  // Overview metadata sections stay expanded inside a bounded scroll container above steps
  const overviewScrollIdx = panelMarkup.indexOf('data-phi-plan-overview-scroll="true"')
  const stepsListIdx = panelMarkup.indexOf('data-phi-plan-steps="true"')
  assert.ok(
    overviewScrollIdx >= 0 && stepsListIdx > overviewScrollIdx,
    'Expected overview scroll container to render above the plan steps list'
  )
  const overviewScrollCss = cssForTag(
    panelMarkup,
    /<div[^>]*data-phi-plan-overview-scroll="true"[^>]*>/
  )
  assert.match(overviewScrollCss, /max-height:min\(24vh,\s*180px\)/)
  assert.match(overviewScrollCss, /overflow-y:auto/)
  assert.match(overviewScrollCss, /overflow-x:hidden/)
  assert.doesNotMatch(overviewScrollCss, /overscroll-behavior-y:contain/)
  assert.match(overviewScrollCss, /min-width:0/)

  // Summary stays pinned before the bounded inner scroll container inside <details>
  const detailsBlock = panelMarkup.match(
    /<details[^>]*data-phi-plan-step-details="inspect"[^>]*>([\s\S]*?)<\/details>/
  )?.[1]
  assert.ok(detailsBlock, 'Expected step details block')
  const summaryCloseIdx = detailsBlock.indexOf('</summary>')
  const innerScrollIdx = detailsBlock.indexOf('data-phi-plan-step-details-scroll="inspect"')
  assert.ok(
    summaryCloseIdx >= 0 && innerScrollIdx > summaryCloseIdx,
    'Expected <summary> to remain outside and above the inner step details scroll container'
  )

  // Inner step details scroll container has independent vertical scroll and hidden horizontal overflow
  const innerScrollCss = cssForTag(
    panelMarkup,
    /<div[^>]*data-phi-plan-step-details-scroll="inspect"[^>]*>/
  )
  assert.match(innerScrollCss, /max-height:min\(30vh,\s*240px\)/)
  assert.match(innerScrollCss, /overflow-y:auto/)
  assert.match(innerScrollCss, /overflow-x:hidden/)
  assert.match(innerScrollCss, /overscroll-behavior-y:contain/)
  assert.match(innerScrollCss, /min-width:0/)

  // Long unbroken content sections wrap anywhere instead of widening the scroll container
  for (const pattern of [
    /<h6[^>]*>[^<]*SuperLongUnbrokenPlanTitle_/,
    /<p[^>]*><strong>[^<]*<\/strong>\s*Does \/workspace\/cohorts\//,
    /<div[^>]*data-phi-plan-literature-review="true"[^>]*>/,
    /<div[^>]*data-phi-plan-hypotheses="true"[^>]*>/,
    /<p[^>]*>Inspect \/workspace\/cohorts\//,
    /<p[^>]*>Validated schema at \/workspace\/cohorts\//,
    /<ul[^>]*data-phi-plan-step-checks="inspect"[^>]*>/,
    /<ul[^>]*data-phi-plan-step-input-contracts="inspect"[^>]*>/,
    /<span[^>]*data-phi-plan-step-hypotheses="inspect"[^>]*>/
  ]) {
    const sectionCss = cssForTag(panelMarkup, pattern)
    assert.match(
      sectionCss,
      /overflow-wrap:anywhere/,
      `Expected overflow-wrap:anywhere for ${pattern}`
    )
  }

  // PlanReviewCard in transcript history also hides horizontal overflow on its details scroll box
  const historyItem = planReviewItemFromEvent({
    type: 'plan_review_submitted',
    reviewId: 'review-card-scroll-check',
    title: `HistoryCard_${longPath}`,
    content: proposal.content,
    planFilePath: proposal.planFilePath,
    steps: richPlan
  })
  assert.ok(historyItem)
  applyPlanReviewDecision([historyItem], {
    type: 'plan_review_decided',
    reviewId: 'review-card-scroll-check',
    decision: 'revise',
    note: `Please check ${longPath}`
  })
  const cardMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanReviewCard, { item: historyItem, cwd: '/workspace' })
    )
  )
  const cardScrollDivTag =
    /<details[^>]*data-phi-plan-review-details="true"[^>]*>[\s\S]*?<\/summary>(?:<style[^>]*>[\s\S]*?<\/style>)*(<div[^>]*>)/.exec(
      cardMarkup
    )?.[1]
  assert.ok(cardScrollDivTag, 'Expected PlanReviewCard inner scroll div after </summary>')
  const cardDetailsInnerDivCss = cssForTag(
    cardMarkup,
    new RegExp(cardScrollDivTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  )
  assert.match(cardDetailsInnerDivCss, /overflow-y:auto/)
  assert.match(cardDetailsInnerDivCss, /overflow-x:hidden/)
  assert.match(cardDetailsInnerDivCss, /min-width:0/)
  assert.match(cardMarkup, /data-phi-plan-step-details-scroll="inspect"/)
})
