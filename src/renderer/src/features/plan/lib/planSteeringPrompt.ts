import type {
  HypothesisOrigin,
  PlanRunTimelineHypothesisSummary,
  PlanRunTimelineSnapshot
} from '../../../../../shared/planRunTypes'
import type { SaveEmpiricalMemoryInput } from '../../../../../shared/projectMemoryTypes'

export const MAX_PLAN_STEERING_PROMPT_CHARS = 4_000

export type PlanSteeringHypothesisDraft = {
  key: string
  sourceId?: string
  statement: string
  falsificationCriteria?: string
  origin: 'user_edited' | 'user_custom'
  selected: boolean
  verdict?: PlanRunTimelineHypothesisSummary['verdict']
}

export type BuildNextRoundSteeringPromptInput = {
  run: PlanRunTimelineSnapshot
  mode: 'propose_branches' | 'launch_steered'
  drafts?: readonly PlanSteeringHypothesisDraft[]
  language: 'en' | 'zh-CN'
}

export type HypothesisVerdictCount = {
  verdict: PlanRunTimelineHypothesisSummary['verdict']
  count: number
}

const MAX_GOAL_CHARS = 240
const MAX_QUESTION_CHARS = 240
const MAX_STATEMENT_CHARS = 240
const MAX_FALSIFICATION_CHARS = 180
const MAX_HYPOTHESES_IN_PROMPT = 10

const VERDICT_DISPLAY_ORDER: readonly PlanRunTimelineHypothesisSummary['verdict'][] = [
  'supported',
  'refuted',
  'inconclusive',
  'blocked_by_qc',
  'untested'
]

function normalizeInline(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function truncateChars(value: string, maxChars: number): string {
  const clean = normalizeInline(value)
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

function clampPrompt(header: string, middleLines: readonly string[], footer: string): string {
  const joinSections = (middle: readonly string[]): string =>
    [header, ...(middle.length > 0 ? ['', ...middle] : []), '', footer].join('\n')

  const full = joinSections(middleLines)
  if (full.length <= MAX_PLAN_STEERING_PROMPT_CHARS) return full

  const kept: string[] = []
  const staticLen = joinSections([]).length
  const ellipsis = '…'
  let budget = MAX_PLAN_STEERING_PROMPT_CHARS - staticLen - ellipsis.length - 4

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
  if (trimmed.length <= MAX_PLAN_STEERING_PROMPT_CHARS) return trimmed
  return truncateChars(trimmed, MAX_PLAN_STEERING_PROMPT_CHARS)
}

export function canShowHypothesisSteering(run: PlanRunTimelineSnapshot): boolean {
  if (run.status !== 'completed') return false
  return (run.hypotheses?.length ?? 0) > 0 || run.roundIndex !== undefined
}

export function buildInitialSteeringDrafts(
  run: PlanRunTimelineSnapshot
): PlanSteeringHypothesisDraft[] {
  return (run.hypotheses ?? []).map((hypothesis, index) => ({
    key: hypothesis.id || `h-${index + 1}`,
    sourceId: hypothesis.id,
    statement: hypothesis.statement,
    falsificationCriteria: hypothesis.falsificationCriteria,
    origin: 'user_edited',
    selected: hypothesis.verdict !== 'refuted',
    verdict: hypothesis.verdict
  }))
}

export function summarizeVerdictCounts(
  hypotheses: readonly PlanRunTimelineHypothesisSummary[] | undefined
): HypothesisVerdictCount[] {
  if (!hypotheses || hypotheses.length === 0) return []
  const counts = new Map<PlanRunTimelineHypothesisSummary['verdict'], number>()
  for (const item of hypotheses) {
    counts.set(item.verdict, (counts.get(item.verdict) ?? 0) + 1)
  }
  return VERDICT_DISPLAY_ORDER.flatMap((verdict) => {
    const count = counts.get(verdict) ?? 0
    return count > 0 ? [{ verdict, count }] : []
  })
}

export function resolveDraftDisplayOrigin(
  draft: PlanSteeringHypothesisDraft,
  sourceHypotheses: readonly PlanRunTimelineHypothesisSummary[] | undefined
): HypothesisOrigin | undefined {
  if (draft.origin === 'user_custom') return 'user_custom'
  if (!draft.sourceId) return draft.origin
  const source = sourceHypotheses?.find((item) => item.id === draft.sourceId)
  if (!source) return draft.origin
  const statementChanged = normalizeInline(draft.statement) !== normalizeInline(source.statement)
  const falsificationChanged =
    normalizeInline(draft.falsificationCriteria ?? '') !==
    normalizeInline(source.falsificationCriteria ?? '')
  return statementChanged || falsificationChanged ? 'user_edited' : source.origin
}

function buildHeaderLines(
  run: PlanRunTimelineSnapshot,
  language: 'en' | 'zh-CN'
): { header: string; currentRound: number; nextRoundIndex: number } {
  const zh = language === 'zh-CN'
  const campaignId = run.campaignId ?? run.id
  const parentRunId = run.id
  const currentRound = run.roundIndex ?? 1
  const nextRoundIndex = currentRound + 1
  const goal = truncateChars(run.goal || run.id, MAX_GOAL_CHARS)
  const question = run.researchQuestion
    ? truncateChars(run.researchQuestion, MAX_QUESTION_CHARS)
    : ''

  const lines = zh
    ? [
        `请基于第 ${currentRound} 轮已完成研究计划 \`${parentRunId}\` 规划第 ${nextRoundIndex} 轮研究（campaignId=\`${campaignId}\`，parentRunId=\`${parentRunId}\`，roundIndex=${nextRoundIndex}）。`,
        ...(question ? [`研究问题：${question}`] : []),
        `上一轮目标：${goal}`
      ]
    : [
        `Plan Round ${nextRoundIndex} following completed Round ${currentRound} run \`${parentRunId}\` (campaignId=\`${campaignId}\`, parentRunId=\`${parentRunId}\`, roundIndex=${nextRoundIndex}).`,
        ...(question ? [`Research question: ${question}`] : []),
        `Prior round goal: ${goal}`
      ]

  return { header: lines.join('\n'), currentRound, nextRoundIndex }
}

function formatPriorHypothesisLines(
  hypotheses: readonly PlanRunTimelineHypothesisSummary[] | undefined,
  language: 'en' | 'zh-CN'
): string[] {
  if (!hypotheses || hypotheses.length === 0) return []
  const zh = language === 'zh-CN'
  const lines = [zh ? '上一轮假设结论：' : 'Prior round hypothesis verdicts:']
  for (const item of hypotheses.slice(0, MAX_HYPOTHESES_IN_PROMPT)) {
    const statement = truncateChars(item.statement, MAX_STATEMENT_CHARS)
    lines.push(`- [${item.id}] (${item.verdict}): ${statement}`)
  }
  return lines
}

function formatSelectedDraftLines(
  drafts: readonly PlanSteeringHypothesisDraft[] | undefined,
  language: 'en' | 'zh-CN'
): string[] {
  const selected = (drafts ?? []).filter(
    (draft) => draft.selected && normalizeInline(draft.statement).length > 0
  )
  if (selected.length === 0) return []
  const zh = language === 'zh-CN'
  const lines = [
    zh ? '科研人员选定的下一轮假设：' : 'Scientist-selected hypotheses for the next round:'
  ]
  for (const draft of selected.slice(0, MAX_HYPOTHESES_IN_PROMPT)) {
    const statement = truncateChars(draft.statement, MAX_STATEMENT_CHARS)
    const meta = draft.sourceId
      ? `origin=${draft.origin}, parentHypothesisId=${draft.sourceId}`
      : `origin=${draft.origin}`
    const falsification = draft.falsificationCriteria
      ? truncateChars(draft.falsificationCriteria, MAX_FALSIFICATION_CHARS)
      : ''
    const suffix = falsification
      ? zh
        ? `｜证伪标准：${falsification}`
        : ` | falsificationCriteria: ${falsification}`
      : ''
    lines.push(`- (${meta}) ${statement}${suffix}`)
  }
  return lines
}

function buildSteeringFooter(
  mode: 'propose_branches' | 'launch_steered',
  currentRound: number,
  nextRoundIndex: number,
  language: 'en' | 'zh-CN'
): string {
  const zh = language === 'zh-CN'
  if (mode === 'propose_branches') {
    return zh
      ? `请结合第 ${currentRound} 轮的溯源产物与审计发现，提出 2–4 个相互竞争、可检验的第 ${nextRoundIndex} 轮假设分支（每条需写明机制与明确证伪标准）。起草第 ${nextRoundIndex} 轮 \`PlanSpec\` 时请设置 \`campaignId\`、\`parentRunId\`、\`roundIndex\`、\`origin: "agent_proposed"\` 与 \`parentHypothesisId\`，并在计划评审界面暂停等待科研人员转向确认后再执行。`
      : `Synthesize 2–4 competing, testable Round ${nextRoundIndex} hypothesis branches grounded in Round ${currentRound}'s provenance and audit findings (each with a concrete mechanism and explicit falsification criteria). When drafting the Round ${nextRoundIndex} \`PlanSpec\`, set \`campaignId\`, \`parentRunId\`, \`roundIndex\`, \`origin: "agent_proposed"\`, and \`parentHypothesisId\`, and pause in Plan review for scientist steering before executing.`
  }
  return zh
    ? `请根据上述科研人员选定的改写假设（\`origin: "user_edited"\`、\`parentHypothesisId\`）与自定义假设（\`origin: "user_custom"\`）起草第 ${nextRoundIndex} 轮 \`PlanSpec\`，显式填写 \`campaignId\`、\`parentRunId\`、\`roundIndex\`、\`origin\` 与 \`parentHypothesisId\`，并在计划评审界面暂停待批准后再执行。`
    : `Draft a Round ${nextRoundIndex} \`PlanSpec\` incorporating the scientist's selected refined (\`origin: "user_edited"\`, \`parentHypothesisId\`) and custom (\`origin: "user_custom"\`) hypotheses, explicitly setting \`campaignId\`, \`parentRunId\`, \`roundIndex\`, \`origin\`, and \`parentHypothesisId\`, and pause in Plan review for approval before running.`
}

export function buildNextRoundSteeringChatPrompt(input: BuildNextRoundSteeringPromptInput): string {
  const { run, mode, drafts, language } = input
  const { header, currentRound, nextRoundIndex } = buildHeaderLines(run, language)
  const middleLines: string[] = []

  const priorLines = formatPriorHypothesisLines(run.hypotheses, language)
  if (priorLines.length > 0) middleLines.push(...priorLines)

  if (mode === 'launch_steered') {
    const selectedLines = formatSelectedDraftLines(drafts, language)
    if (selectedLines.length > 0) {
      if (middleLines.length > 0) middleLines.push('')
      middleLines.push(...selectedLines)
    }
  }

  const footer = buildSteeringFooter(mode, currentRound, nextRoundIndex, language)
  return clampPrompt(header, middleLines, footer)
}

export function buildEmpiricalArchiveInputs(
  run: PlanRunTimelineSnapshot
): SaveEmpiricalMemoryInput[] {
  const results: SaveEmpiricalMemoryInput[] = []
  const byKey = new Map<string, SaveEmpiricalMemoryInput>()

  for (const hypothesis of run.hypotheses ?? []) {
    if (hypothesis.verdict !== 'supported' && hypothesis.verdict !== 'refuted') continue
    const statement = normalizeInline(hypothesis.statement)
    if (!statement) continue
    const evidencePaths = Array.from(
      new Set((hypothesis.evidencePaths ?? []).map((p) => p.trim()).filter((p) => p.length > 0))
    )
    if (evidencePaths.length === 0) continue

    const status = hypothesis.verdict === 'supported' ? 'verified' : 'refuted'
    const dedupeKey = `${status}\0${statement.toLowerCase()}`
    const existing = byKey.get(dedupeKey)
    if (existing) {
      existing.evidencePaths = Array.from(new Set([...existing.evidencePaths, ...evidencePaths]))
      continue
    }

    const entry: SaveEmpiricalMemoryInput = {
      kind: 'hypothesis_verdict',
      statement,
      evidencePaths,
      planRunId: run.id,
      status
    }
    byKey.set(dedupeKey, entry)
    results.push(entry)
  }

  return results
}
