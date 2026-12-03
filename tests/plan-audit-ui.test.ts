import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import type { PlanRunTimelineSnapshot } from '../src/shared/planRunTypes'
import type { PlanRunAuditSummary } from '../src/shared/scientificAuditTypes'
import { PlanRunPanel, PlanRunRecord } from '../src/renderer/src/features/plan/PlanRunPanel'
import { PlanAuditBanner } from '../src/renderer/src/features/plan/components/PlanAuditBanner'
import type { PlanRunsController } from '../src/renderer/src/features/plan/hooks/usePlanRuns'
import {
  buildPlanAuditChatPrompt,
  MAX_PLAN_AUDIT_PROMPT_CHARS
} from '../src/renderer/src/features/plan/lib/planAuditPrompt'
import { planCopy } from '../src/renderer/src/features/plan/lib/planCopy'
import { planEnglish } from '../src/renderer/src/features/plan/lib/planCopy.en'
import { planChinese } from '../src/renderer/src/features/plan/lib/planCopy.zh-CN'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

function makeCompletedRun(
  overrides: Partial<PlanRunTimelineSnapshot> = {}
): PlanRunTimelineSnapshot {
  return {
    id: 'prun_audit_ui_1',
    status: 'completed',
    replans: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:05:00.000Z',
    goal: 'Validate donor-level ISG15 differential expression',
    steps: [
      {
        id: 'step-qc',
        title: 'Run sample QC checks',
        access: 'read',
        dependsOn: [],
        status: 'done',
        attempts: 1,
        missingInputs: []
      },
      {
        id: 'step-de',
        title: 'Fit donor-paired DE model',
        access: 'write',
        dependsOn: ['step-qc'],
        status: 'done',
        attempts: 1,
        missingInputs: []
      },
      {
        id: 'step-optional',
        title: 'Optional sensitivity sweep',
        access: 'read',
        dependsOn: ['step-de'],
        status: 'skipped',
        attempts: 0,
        missingInputs: []
      }
    ],
    ...overrides
  }
}

function makeController(run: PlanRunTimelineSnapshot): PlanRunsController {
  return {
    run,
    details: null,
    loading: false,
    pendingAction: null,
    error: null,
    loadDetails: async () => null,
    pause: async () => undefined,
    resume: async () => undefined,
    stop: async () => undefined,
    retryStep: async () => undefined,
    skipStep: async () => undefined
  }
}

function renderBanner(
  run: PlanRunTimelineSnapshot,
  options: { onAuditRun?: (prompt: string) => void; auditDisabled?: boolean } = {}
): string {
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanAuditBanner, {
        run,
        onAuditRun: options.onAuditRun,
        auditDisabled: options.auditDisabled
      })
    )
  )
}

test('buildPlanAuditChatPrompt builds bounded localized EN and zh-CN prompts with and without auditSummary', () => {
  const highSummary: PlanRunAuditSummary = {
    riskLevel: 'high',
    criticalCount: 1,
    warningCount: 2,
    topWarnings: [
      'Metric mismatch in results/de.tsv (claimed 4.9, observed 1.25)',
      'Selected hypothesis h2 remains untested'
    ]
  }
  const runWithAudit = makeCompletedRun({
    auditSummary: highSummary,
    steps: [
      ...makeCompletedRun().steps,
      {
        id: 'step-fail',
        title: 'Cross-cohort replication check',
        access: 'read',
        dependsOn: [],
        status: 'failed',
        attempts: 2,
        missingInputs: []
      }
    ]
  })

  const enWithSummary = buildPlanAuditChatPrompt(runWithAudit, 'en')
  assert.ok(enWithSummary.length <= MAX_PLAN_AUDIT_PROMPT_CHARS)
  assert.match(enWithSummary, /ScientificAudit/)
  assert.match(enWithSummary, /prun_audit_ui_1/)
  assert.match(enWithSummary, /Validate donor-level ISG15 differential expression/)
  assert.match(enWithSummary, /Run sample QC checks/)
  assert.match(enWithSummary, /Cross-cohort replication check/)
  assert.match(enWithSummary, /Optional sensitivity sweep/)
  assert.match(enWithSummary, /Metric mismatch in results\/de\.tsv/)
  assert.match(enWithSummary, /Selected hypothesis h2 remains untested/)
  assert.match(enWithSummary, /Critical \/ Major \/ Minor \/ Verified/)
  assert.match(enWithSummary, /pseudoreplication/i)
  assert.match(enWithSummary, /data leakage/i)

  const zhWithSummary = buildPlanAuditChatPrompt(runWithAudit, 'zh-CN')
  assert.ok(zhWithSummary.length <= MAX_PLAN_AUDIT_PROMPT_CHARS)
  assert.match(zhWithSummary, /ScientificAudit/)
  assert.match(zhWithSummary, /prun_audit_ui_1/)
  assert.match(zhWithSummary, /Validate donor-level ISG15 differential expression/)
  assert.match(zhWithSummary, /Metric mismatch in results\/de\.tsv/)
  assert.match(zhWithSummary, /伪重复/)
  assert.match(zhWithSummary, /数据泄漏/)
  assert.match(zhWithSummary, /Critical \/ Major \/ Minor \/ Verified/)

  const runWithoutSummary = makeCompletedRun({ auditSummary: undefined })
  const enNoSummary = buildPlanAuditChatPrompt(runWithoutSummary, 'en')
  assert.match(enNoSummary, /ScientificAudit/)
  assert.match(enNoSummary, /prun_audit_ui_1/)
  assert.doesNotMatch(enNoSummary, /L1 pre-audit summary/)

  const zhNoSummary = buildPlanAuditChatPrompt(runWithoutSummary, 'zh-CN')
  assert.match(zhNoSummary, /ScientificAudit/)
  assert.doesNotMatch(zhNoSummary, /L1 预检摘要/)
})

test('buildPlanAuditChatPrompt enforces 4000 char bound even with oversized goals, steps, and warnings', () => {
  const hugeRun = makeCompletedRun({
    goal: `Goal ${'G'.repeat(2_000)}`,
    steps: Array.from({ length: 30 }, (_, index) => ({
      id: `step-${index}`,
      title: `Step ${index} ${'T'.repeat(300)}`,
      access: 'write' as const,
      dependsOn: [],
      status:
        index % 3 === 0
          ? ('done' as const)
          : index % 3 === 1
            ? ('failed' as const)
            : ('skipped' as const),
      attempts: 1,
      missingInputs: []
    })),
    auditSummary: {
      riskLevel: 'high',
      criticalCount: 3,
      warningCount: 9,
      topWarnings: ['W1 '.repeat(120), 'W2 '.repeat(120), 'W3 '.repeat(120), 'W4 '.repeat(120)]
    }
  })

  for (const lang of ['en', 'zh-CN'] as const) {
    const prompt = buildPlanAuditChatPrompt(hugeRun, lang)
    assert.ok(
      prompt.length <= MAX_PLAN_AUDIT_PROMPT_CHARS,
      `${lang} prompt exceeded ${MAX_PLAN_AUDIT_PROMPT_CHARS}: ${prompt.length}`
    )
    assert.match(prompt, /ScientificAudit/)
    assert.match(prompt, /prun_audit_ui_1/)
    assert.match(prompt, /Critical \/ Major \/ Minor \/ Verified/)
  }
})

test('planCopy.en.ts and planCopy.zh-CN.ts have strict key parity and localized audit labels', () => {
  assert.deepEqual(Object.keys(planEnglish).sort(), Object.keys(planChinese).sort())

  setUiLanguage('en')
  assert.equal(planCopy.auditCleanLabel, 'Pre-audit clean')
  assert.equal(planCopy.auditAttentionLabel(1), '1 pre-audit warning')
  assert.equal(planCopy.auditAttentionLabel(3), '3 pre-audit warnings')
  assert.equal(planCopy.auditHighRiskLabel(1, 0), '1 critical')
  assert.equal(planCopy.auditHighRiskLabel(1, 1), '1 critical · 1 warning')
  assert.equal(planCopy.auditHighRiskLabel(2, 3), '2 critical · 3 warnings')
  assert.equal(planCopy.runIndependentAudit, 'Run independent audit')
  assert.match(planCopy.runIndependentAuditHint, /ScientificAudit/)

  setUiLanguage('zh-CN')
  assert.equal(planCopy.auditCleanLabel, '预检通过')
  assert.equal(planCopy.auditAttentionLabel(2), '预检发现 2 项提醒')
  assert.equal(planCopy.auditHighRiskLabel(1, 0), '预检发现 1 项严重问题')
  assert.equal(planCopy.auditHighRiskLabel(2, 3), '预检发现 2 项严重 · 3 项提醒')
  assert.equal(planCopy.runIndependentAudit, '启动独立审计')
  assert.match(planCopy.runIndependentAuditHint, /ScientificAudit/)
})

test('PlanAuditBanner renders clean, attention, high, neutral, and button disabled states cleanly', () => {
  const onAuditRun = (): void => undefined

  setUiLanguage('en')
  const cleanMarkup = renderBanner(
    makeCompletedRun({
      auditSummary: { riskLevel: 'clean', criticalCount: 0, warningCount: 0, topWarnings: [] }
    }),
    { onAuditRun, auditDisabled: false }
  )
  assert.match(cleanMarkup, /data-phi-plan-audit-banner="clean"/)
  assert.match(cleanMarkup, /Pre-audit clean/)
  assert.match(cleanMarkup, /Run independent audit/)
  assert.doesNotMatch(cleanMarkup, /<ul\b/)
  const enabledBtn = cleanMarkup.match(/<button[^>]*data-phi-plan-audit-action="true"[^>]*>/)?.[0]
  assert.ok(enabledBtn)
  assert.doesNotMatch(enabledBtn, /\bdisabled\b/)

  const disabledMarkup = renderBanner(
    makeCompletedRun({
      auditSummary: { riskLevel: 'clean', criticalCount: 0, warningCount: 0, topWarnings: [] }
    }),
    { onAuditRun, auditDisabled: true }
  )
  const disabledBtn = disabledMarkup.match(
    /<button[^>]*data-phi-plan-audit-action="true"[^>]*>/
  )?.[0]
  assert.ok(disabledBtn)
  assert.match(disabledBtn, /\bdisabled\b/)

  const attentionMarkup = renderBanner(
    makeCompletedRun({
      auditSummary: {
        riskLevel: 'attention',
        criticalCount: 0,
        warningCount: 2,
        topWarnings: ['Donor mapping missing in results/de.tsv', 'Notebook has unexecuted cells']
      }
    }),
    { onAuditRun }
  )
  assert.match(attentionMarkup, /data-phi-plan-audit-banner="attention"/)
  assert.match(attentionMarkup, /2 pre-audit warnings/)
  assert.match(attentionMarkup, /Donor mapping missing in results\/de\.tsv/)
  assert.match(attentionMarkup, /Notebook has unexecuted cells/)

  const highMarkup = renderBanner(
    makeCompletedRun({
      auditSummary: {
        riskLevel: 'high',
        criticalCount: 1,
        warningCount: 4,
        topWarnings: ['Warning one', 'Warning two', 'Warning three', 'Warning four omitted']
      }
    })
  )
  assert.match(highMarkup, /data-phi-plan-audit-banner="high"/)
  assert.match(highMarkup, /1 critical · 4 warnings/)
  assert.match(highMarkup, /Warning one/)
  assert.match(highMarkup, /Warning three/)
  assert.doesNotMatch(highMarkup, /Warning four omitted/)
  assert.doesNotMatch(highMarkup, /data-phi-plan-audit-action="true"/)

  setUiLanguage('zh-CN')
  const zhHighMarkup = renderBanner(
    makeCompletedRun({
      auditSummary: {
        riskLevel: 'high',
        criticalCount: 2,
        warningCount: 1,
        topWarnings: ['指标不匹配']
      }
    }),
    { onAuditRun }
  )
  assert.match(zhHighMarkup, /预检发现 2 项严重 · 1 项提醒/)
  assert.match(zhHighMarkup, /启动独立审计/)
  assert.match(zhHighMarkup, /指标不匹配/)

  const neutralMarkup = renderBanner(makeCompletedRun({ auditSummary: undefined }), { onAuditRun })
  assert.match(neutralMarkup, /data-phi-plan-audit-banner="neutral"/)
  assert.match(neutralMarkup, /启动独立审计/)

  assert.equal(renderBanner(makeCompletedRun({ auditSummary: undefined })), '')
  assert.equal(
    renderBanner(
      makeCompletedRun({
        status: 'running',
        auditSummary: { riskLevel: 'high', criticalCount: 1, warningCount: 0, topWarnings: ['x'] }
      }),
      { onAuditRun }
    ),
    ''
  )
})

test('PlanRunPanel elevates high/attention audit banners above Collapse and renders clean banners inside Collapse', () => {
  setUiLanguage('en')
  const onAuditRun = (): void => undefined

  const highRun = makeCompletedRun({
    auditSummary: {
      riskLevel: 'high',
      criticalCount: 1,
      warningCount: 1,
      topWarnings: ['Metric mismatch in de.tsv']
    }
  })
  const highPanelMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        archived: true,
        controller: makeController(highRun),
        onAuditRun
      })
    )
  )
  const highBannerIdx = highPanelMarkup.indexOf('data-phi-plan-audit-banner="high"')
  const highCollapseIdx = highPanelMarkup.indexOf('MuiCollapse-root')
  assert.ok(highBannerIdx >= 0 && highCollapseIdx > highBannerIdx)

  const cleanRun = makeCompletedRun({
    auditSummary: { riskLevel: 'clean', criticalCount: 0, warningCount: 0, topWarnings: [] }
  })
  const cleanRecordMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunRecord, {
        run: cleanRun,
        onAuditRun,
        auditDisabled: true
      })
    )
  )
  const cleanBannerIdx = cleanRecordMarkup.indexOf('data-phi-plan-audit-banner="clean"')
  const cleanCollapseIdx = cleanRecordMarkup.indexOf('MuiCollapse-root')
  assert.ok(cleanCollapseIdx >= 0 && cleanBannerIdx > cleanCollapseIdx)
  assert.match(cleanRecordMarkup, /Pre-audit clean/)
  const cleanBtn = cleanRecordMarkup.match(
    /<button[^>]*data-phi-plan-audit-action="true"[^>]*>/
  )?.[0]
  assert.ok(cleanBtn)
  assert.match(cleanBtn, /\bdisabled\b/)
})
