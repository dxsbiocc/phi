import type {
  PlanRunAuditSummary,
  ScientificAuditFinding,
  ScientificAuditSeverity
} from '../../../shared/scientificAuditTypes'
import type { PlanProvenanceReportBundle } from '../plan/provenance-report'

const MAX_MARKDOWN_BRIEF_BYTES = 8 * 1024

export const AUDIT_SEVERITY_RANK: Record<ScientificAuditSeverity, number> = {
  critical: 0,
  major: 1,
  minor: 2,
  note: 3
}

export function normalizeInline(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

export function truncateChars(value: string, maxChars: number): string {
  const clean = normalizeInline(value)
  return clean.length <= maxChars
    ? clean
    : `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffix = '\n… (audit brief truncated)'
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  const buf = Buffer.from(text, 'utf8')
  let end = budget
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return `${buf.subarray(0, end).toString('utf8').trimEnd()}${suffix}`
}

function formatFindingLine(finding: ScientificAuditFinding): string {
  const loc = [
    finding.stepId ? `step=${finding.stepId}` : undefined,
    finding.evidencePath ? `path=${finding.evidencePath}` : undefined
  ]
    .filter(Boolean)
    .join(', ')
  return `- **[${finding.severity.toUpperCase()}] (${finding.category})** ${finding.title}${
    loc ? ` [${loc}]` : ''
  }: ${normalizeInline(finding.detail)}`
}

function formatProvenancePathLines(bundle: PlanProvenanceReportBundle): string[] {
  const lines: string[] = ['', '## Key Provenance Paths']
  if (bundle.artifacts.length > 0) {
    const items = bundle.artifacts
      .slice(0, 12)
      .map(
        (a) =>
          `\`${a.path}\` (${a.contentSha256 === 'unknown' ? 'unknown' : a.contentSha256.slice(0, 8)})`
      )
    lines.push(`- **Artifacts (${bundle.artifacts.length})**: ${items.join(', ')}`)
  }
  if (bundle.notebooks.length > 0) {
    const items = bundle.notebooks
      .slice(0, 8)
      .map((n) => `\`${n.path}\` (kernel=${n.kernelName}, source=${n.source})`)
    lines.push(`- **Notebooks (${bundle.notebooks.length})**: ${items.join(', ')}`)
  }
  if (bundle.wrapperRuns.length > 0) {
    const items = bundle.wrapperRuns
      .slice(0, 8)
      .map((w) => `\`${w.runId}\` (${w.wrapperId}@${w.wrapperVersion})`)
    lines.push(`- **Wrapper Runs (${bundle.wrapperRuns.length})**: ${items.join(', ')}`)
  }
  if (bundle.keyMetrics.length > 0) {
    const items = bundle.keyMetrics
      .slice(0, 10)
      .map((m) => `${m.name}=${m.value} (\`${m.sourcePath}\`${m.column ? `:${m.column}` : ''})`)
    lines.push(`- **Reported Key Metrics (${bundle.keyMetrics.length})**: ${items.join('; ')}`)
  }
  return lines
}

export function renderAuditMarkdownBrief(
  bundle: PlanProvenanceReportBundle,
  findings: readonly ScientificAuditFinding[],
  summary: PlanRunAuditSummary
): string {
  const lines: string[] = [
    '# L1 Scientific Audit Brief',
    `- **Run ID**: \`${bundle.runId}\` | **Status**: \`${bundle.status}\` | **Risk Level**: \`${summary.riskLevel}\` (critical=${summary.criticalCount}, warnings=${summary.warningCount})`,
    `- **Goal**: ${normalizeInline(bundle.goal)}`,
    ...(bundle.researchQuestion
      ? [`- **Research Question**: ${normalizeInline(bundle.researchQuestion)}`]
      : []),
    `- **Post-hoc Replans**: ${bundle.epistemicAudit.postHocReplanCount}`,
    '',
    '## Hypotheses & Verdicts'
  ]
  if (bundle.hypotheses.length === 0) {
    lines.push('- None pre-registered.')
  } else {
    for (const h of bundle.hypotheses) {
      lines.push(
        `- **${h.id}** (${h.selected ? 'selected' : 'unselected'}, unit=\`${h.statisticalUnit}\`, verdict=\`${h.verdict}\`): ${truncateChars(h.statement, 200)}`
      )
    }
  }
  lines.push('', '## L1 Deterministic Findings')
  if (findings.length === 0) {
    lines.push('- No deterministic L1 issues detected.')
  } else {
    const ordered = [...findings].sort(
      (a, b) => AUDIT_SEVERITY_RANK[a.severity] - AUDIT_SEVERITY_RANK[b.severity]
    )
    for (const f of ordered) lines.push(formatFindingLine(f))
  }
  lines.push(...formatProvenancePathLines(bundle))
  return truncateUtf8Bytes(lines.join('\n'), MAX_MARKDOWN_BRIEF_BYTES)
}

export function buildScientificAuditDelegationPrompt(input: {
  runId: string
  goal: string
  researchQuestion?: string
  auditSummary?: PlanRunAuditSummary
  packetBrief?: string
  language?: 'en' | 'zh-CN'
}): string {
  const zh = input.language === 'zh-CN'
  const lines: string[] = zh
    ? [
        `请对计划运行 \`${input.runId}\` 执行独立的只读科学审计，不要修改任何项目文件。`,
        `目标：${normalizeInline(input.goal)}`,
        ...(input.researchQuestion ? [`研究问题：${normalizeInline(input.researchQuestion)}`] : [])
      ]
    : [
        `Perform an independent read-only scientific audit of plan run \`${input.runId}\` without modifying any workspace files.`,
        `Goal: ${normalizeInline(input.goal)}`,
        ...(input.researchQuestion
          ? [`Research Question: ${normalizeInline(input.researchQuestion)}`]
          : [])
      ]

  if (input.auditSummary) {
    const s = input.auditSummary
    lines.push(
      zh
        ? `L1 审计摘要：riskLevel=${s.riskLevel}，critical=${s.criticalCount}，warnings=${s.warningCount}`
        : `L1 Audit Summary: riskLevel=${s.riskLevel}, critical=${s.criticalCount}, warnings=${s.warningCount}`
    )
    if (s.topWarnings.length > 0) lines.push(...s.topWarnings.map((w) => `- ${w}`))
  }

  if (input.packetBrief?.trim()) {
    lines.push(
      '',
      zh ? 'L1 审计上下文简报：' : 'L1 Audit Packet Brief:',
      truncateUtf8Bytes(input.packetBrief.trim(), MAX_MARKDOWN_BRIEF_BYTES)
    )
  }

  lines.push(
    '',
    zh
      ? '请保持中立审慎的审计视角：直接核对原始数据表、notebook 输出与运行记录，排查指标不一致、伪重复、数据泄漏、多重检验缺失、事后过度推断及过期产物，并按 Critical / Major / Minor / Verified 分级给出精确文件路径与行/单元引用。'
      : 'Maintain an independent, skeptical stance: verify claimed numbers directly against raw tables, notebook outputs, and run provenance; check for metric mismatches, pseudoreplication, data leakage, missing multiple-testing correction, post-hoc overclaiming, and stale artifacts; report structured findings under Critical / Major / Minor / Verified with exact file, cell, or line citations.'
  )
  return lines.join('\n')
}
