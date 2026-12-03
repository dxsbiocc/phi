import type { PlanRunTimelineSnapshot } from '../../../../../shared/planRunTypes'

export const MAX_PLAN_AUDIT_PROMPT_CHARS = 4_000

export type PlanAuditBannerPlacement = 'elevated' | 'body' | null

export function planAuditBannerPlacement(
  run: PlanRunTimelineSnapshot,
  hasAction: boolean
): PlanAuditBannerPlacement {
  if (run.status !== 'completed') return null
  if (!run.auditSummary && !hasAction) return null
  const risk = run.auditSummary?.riskLevel
  return risk === 'high' || risk === 'attention' ? 'elevated' : 'body'
}

const MAX_GOAL_CHARS = 280
const MAX_STEP_TITLE_CHARS = 120
const MAX_WARNING_CHARS = 160
const MAX_STEPS_PER_GROUP = 12
const MAX_WARNINGS = 3

function normalizeInline(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function truncateChars(value: string, maxChars: number): string {
  const clean = normalizeInline(value)
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

function formatStepGroup(
  label: string,
  titles: readonly string[],
  language: 'en' | 'zh-CN'
): string | null {
  if (titles.length === 0) return null
  const shown = titles
    .slice(0, MAX_STEPS_PER_GROUP)
    .map((t) => truncateChars(t, MAX_STEP_TITLE_CHARS))
  const remaining = titles.length - shown.length
  const separator = language === 'zh-CN' ? '、' : '; '
  const overflow =
    remaining > 0
      ? language === 'zh-CN'
        ? ` 等共 ${titles.length} 步`
        : ` (+${remaining} more)`
      : ''
  return `- ${label}: ${shown.join(separator)}${overflow}`
}

function clampPrompt(header: string, middleLines: readonly string[], footer: string): string {
  const joinSections = (middle: readonly string[]): string =>
    [header, ...(middle.length > 0 ? ['', ...middle] : []), '', footer].join('\n')

  const full = joinSections(middleLines)
  if (full.length <= MAX_PLAN_AUDIT_PROMPT_CHARS) return full

  const kept: string[] = []
  const staticLen = joinSections([]).length
  const ellipsis = '…'
  let budget = MAX_PLAN_AUDIT_PROMPT_CHARS - staticLen - ellipsis.length - 4

  for (const line of middleLines) {
    if (budget <= 0) break
    if (line.length + 1 <= budget) {
      kept.push(line)
      budget -= line.length + 1
    } else if (budget > 24) {
      kept.push(truncateChars(line, budget))
      budget = 0
      break
    } else {
      break
    }
  }
  if (kept.length < middleLines.length) kept.push(ellipsis)

  const trimmed = joinSections(kept)
  if (trimmed.length <= MAX_PLAN_AUDIT_PROMPT_CHARS) return trimmed
  return truncateChars(trimmed, MAX_PLAN_AUDIT_PROMPT_CHARS)
}

export function buildPlanAuditChatPrompt(
  run: PlanRunTimelineSnapshot,
  language: 'en' | 'zh-CN'
): string {
  const zh = language === 'zh-CN'
  const goal = truncateChars(run.goal || run.id, MAX_GOAL_CHARS)

  const headerLines = zh
    ? [
        `请委派只读专家 \`ScientificAudit\` 对已完成计划 \`${run.id}\` 执行独立的科学审计（严格只读，不要修改任何工作区文件）。`,
        `计划目标：${goal}`
      ]
    : [
        `Delegate an independent, read-only scientific audit of completed plan run \`${run.id}\` to the \`ScientificAudit\` specialist (strictly read-only; do not modify any workspace files).`,
        `Plan goal: ${goal}`
      ]

  const completedTitles = run.steps.filter((s) => s.status === 'done').map((s) => s.title || s.id)
  const failedTitles = run.steps.filter((s) => s.status === 'failed').map((s) => s.title || s.id)
  const skippedTitles = run.steps.filter((s) => s.status === 'skipped').map((s) => s.title || s.id)

  const middleLines: string[] = []
  const stepLines = [
    formatStepGroup(zh ? '已完成步骤' : 'Completed steps', completedTitles, language),
    formatStepGroup(zh ? '失败步骤' : 'Failed steps', failedTitles, language),
    formatStepGroup(zh ? '跳过步骤' : 'Skipped steps', skippedTitles, language)
  ].filter((line): line is string => line !== null)

  if (stepLines.length > 0) {
    middleLines.push(zh ? '步骤概况：' : 'Step summary:', ...stepLines)
  }

  if (run.auditSummary) {
    const summary = run.auditSummary
    if (middleLines.length > 0) middleLines.push('')
    middleLines.push(
      zh
        ? `L1 预检摘要：riskLevel=${summary.riskLevel}，critical=${summary.criticalCount}，warnings=${summary.warningCount}`
        : `L1 pre-audit summary: riskLevel=${summary.riskLevel}, critical=${summary.criticalCount}, warnings=${summary.warningCount}`
    )
    for (const warning of summary.topWarnings.slice(0, MAX_WARNINGS)) {
      const cleanWarning = truncateChars(warning, MAX_WARNING_CHARS)
      if (cleanWarning) middleLines.push(`- ${cleanWarning}`)
    }
  }

  const footer = zh
    ? '请要求 `ScientificAudit` 保持中立审慎立场：对照原始工作区文件核验已报告的关键数值；检查统计独立单位与伪重复、数据泄漏、多重检验校正、事后重规划/过度推断，以及产物与 notebook 的可复现溯源；并按 Critical / Major / Minor / Verified 顺序输出审计结果，附精确文件路径及行号或单元格引用。'
    : 'Ask `ScientificAudit` to maintain an independent, neutral stance: verify reported numbers directly against raw workspace files; check statistical replication unit / pseudoreplication, data leakage, multiple-testing correction, post-hoc framing or overclaiming, and artifact/notebook provenance; and report findings in Critical / Major / Minor / Verified order with exact file paths and line or cell citations.'

  return clampPrompt(headerLines.join('\n'), middleLines, footer)
}
