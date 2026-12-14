import {
  PLAN_MAX_STEPS,
  PLAN_SPEC_VERSION,
  resolvePlanStepCapabilities,
  type PlanSpec,
  type PlanStep
} from '../../../../shared/planRunTypes'

export const SCIENTIFIC_AUDIT_AGENT_NAME = 'ScientificAudit'
export const SCIENTIFIC_AUDIT_STEP_ID_BASE = 'scientific-audit'

const SCIENTIFIC_AUDIT_STEP_TITLE = 'Independent scientific audit'
const SCIENTIFIC_AUDIT_STEP_INSTRUCTIONS =
  'Independently audit all upstream step reports and available outputs against raw workspace files, notebook outputs, and .phi-context.json sidecars. Cross-check reported metrics, statistical replication units (pseudoreplication), data leakage, multiple testing, post-hoc framing, and artifact provenance. Treat any missing file, omitted upstream report, or unverified claim as an evidence gap rather than a verified finding.'
const SCIENTIFIC_AUDIT_STEP_ACCEPTANCE =
  'Deliver a structured Critical / Major / Minor / Verified audit report citing exact workspace paths, line numbers, or notebook cell indices for verified findings. Identify evidence gaps and unverified reports explicitly.'

export type PlanAuditRiskTier = 'skip' | 'final' | 'checkpoint'

export type ResearchActionCategory =
  | 'metadata_inventory'
  | 'engineering_operation'
  | 'descriptive_computation'
  | 'statistical_inference'
  | 'scientific_interpretation'
  | 'claim_verification'

export interface PlanAuditRiskAssessment {
  tier: PlanAuditRiskTier
  highRisk: boolean
  category: ResearchActionCategory
  reasons: string[]
  targetStepIds: string[]
}

export function isScientificAuditStep(step: Pick<PlanStep, 'agent'>): boolean {
  return step.agent === SCIENTIFIC_AUDIT_AGENT_NAME
}

const INVENTORY_NOUN =
  '(?:files?|folders?|directories|columns?|rows?|headers?|cohorts?|sheets?|fields?|samples?|datasets?|identifiers?|ids?|column names?|column headers?|row count|column count|(?:total\\s+)?number\\s+of\\s+(?:data\\s+)?(?:rows?|columns?|samples?|files?))'
const INVENTORY_LIST = `${INVENTORY_NOUN}(?:\\s*(?:,|and|or|/)\\s*${INVENTORY_NOUN})*`
const INVENTORY_LOCATION = '(?:(?:\\s+in|\\s+under|\\s+at|\\s+of|\\s+from)\\s+([^?]+))?'
const ROUTINE_INVENTORY_PATTERNS = [
  new RegExp(
    `^(?:what|which)\\s+${INVENTORY_LIST}\\s+(?:exist|are (?:present|available|listed|included))${INVENTORY_LOCATION}$`,
    'i'
  ),
  new RegExp(
    `^(?:list|inventory|enumerate|show|inspect|print|report)\\s+(?:(?:existing|available|all|the)\\s+)?${INVENTORY_LIST}${INVENTORY_LOCATION}$`,
    'i'
  ),
  new RegExp(
    `^how many\\s+${INVENTORY_LIST}(?:\\s+(?:exist|are (?:present|available|listed|included)|are there))?${INVENTORY_LOCATION}$`,
    'i'
  ),
  new RegExp(
    `^(?:what|which)\\s+(?:are|is)\\s+(?:the\\s+)?(?:(?:matrix|table|data(?:set)?)\\s+)?(?:dimensions?|shape|schema|column count|row count)${INVENTORY_LOCATION}$`,
    'i'
  )
]

const FILE_EXT_GROUP =
  '(?:tsv|csv|txt|json|jsonl|yaml|yml|parquet|h5ad|rds|rdata|bam|sam|vcf|bed|gtf|gff|fastq|fq|xlsx|xls|md|py|r|sh|ipynb)(?:\\.gz)?'

const FILE_PATH_TOKEN_RE = new RegExp(
  [
    `\`[^\`\\s\\n]*(?:\\/|\\.${FILE_EXT_GROUP})\``,
    `(?<!\\w)"[^"\\s\\n]*(?:\\/|\\.${FILE_EXT_GROUP})"`,
    `(?<!\\w)'[^'\\s\\n]*(?:\\/|\\.${FILE_EXT_GROUP})'(?!\\w)`,
    `“[^”\\s\\n]*(?:\\/|\\.${FILE_EXT_GROUP})”`,
    `(?:[\\w.\\-\\u4e00-\\u9fff]+\\/)*[\\w.\\-\\u4e00-\\u9fff]+\\.${FILE_EXT_GROUP}(?!\\w)`
  ].join('|'),
  'giu'
)

const PVALUE_THRESHOLD_RE =
  /(?:\bp\s*(?:<=|<|≤|=)\s*(?:0?\.\d+|\d+(?:\.\d+)?e[-+]?\d+)|[pq]\s*值\s*(?:小于|低于|<=|<|≤|=)\s*(?:0?\.\d+|\d+(?:\.\d+)?e[-+]?\d+))/iu

const INFERENCE_OR_CLAIM_PREDICATE_EN_RE =
  /\b(?:compare|comparison|estimate|calculate|compute|test|verify|validate|reliable|reliability|significant|significance|predict|effect|association|correlation|distribution|statistic|statistical|differential|model|regression|p-?value|fdr|anova|wilcoxon|t-?test|enrich(?:ment)?|conclude|conclusion|interpret|hypothesis|fold[- ]?change|upregulated|downregulated|survival|hazard|odds\s+ratio|kaplan[- ]?meier|cox|pca|clustering|auc|roc|spearman|pearson|fisher|chi[- ]?square|mann[- ]?whitney|kruskal|bayesian|biomarker|classifier)\b/i

const INFERENCE_OR_CLAIM_PREDICATE_ZH_RE =
  /(?:比较|对比|检验|显著性|显著|差异分析|差异表达|相关性|回归|拟合|模型|推断|效应量|假设检验|[pq]\s*值|验证.{0,8}(?:结论|统计|可靠)|结论是否可靠|科学结论|解释.{0,6}(?:结果|机制|差异))/u

const ENGINEERING_OPERATION_RE =
  /^(?:(?:convert|reformat|rename|refactor|format|validate schema|check integrity)\b|(?:格式转换|转换(?:__FILE__|[^，,;；。]){0,24}格式|代码重构|修改代码|检查(?:__FILE__|[^，,;；。]){0,24}完整性|校验(?:__FILE__|[^，,;；。]){0,24}格式))/iu

const COMPOUND_NON_ENGINEERING_RE =
  /(?:\b(?:and|then)\b|并|然后)\s*(?!$|format|reformat|rename|refactor|convert|save|write|export|check integrity|validate schema|保存|导出|重命名|格式化|校验)/iu

const CLAIM_VERIFICATION_RE =
  /(?:\b(?:verify|validate|audit|check whether)\b.{0,40}\b(?:conclusion|finding|result|statistic|p-?value|significant|reliable|claim)\b|(?:核对|复核|验证|检查).{0,16}(?:统计结论|既有结论|结论是否可靠|显著性结论|推断结果))/iu

/**
 * Replaces filenames, paths, and backticked/quoted file-path literals with inert
 * tokens so inference keywords inside filenames (e.g. `differential_results.tsv` or
 * `组间比较.tsv`) do not masquerade as statistical action predicates (§4.5).
 * Never pairs word-internal apostrophes or arbitrary prose quotes.
 */
function stripPathAndQuotedLiterals(text: string): string {
  return text.replace(FILE_PATH_TOKEN_RE, ' __FILE__ ')
}

function isChineseInventoryQuestion(raw: string): boolean {
  const value = raw.trim().replace(/[?？.。]+$/u, '')
  const normalized = stripPathAndQuotedLiterals(value).replace(/\s+/gu, ' ').trim()
  // Reject explicit claim/conclusion verification or p-value / quantitative thresholds
  if (
    CLAIM_VERIFICATION_RE.test(normalized) ||
    PVALUE_THRESHOLD_RE.test(normalized) ||
    RUNTIME_QUANTITATIVE_COMPARATOR_RE.test(normalized)
  ) {
    return false
  }
  // Allow optional file/path target before 的: e.g. "列出 counts.tsv 的表头", "列出 组间比较.tsv 的显著性列名"
  const zhListAction =
    /^(?:列出|查看|读取|检查|获取|显示)\s*(?:(?:现有|已有|所有|全部)\s*)?(?:(__FILE__|[^\s，,;；]+)\s*的\s*)?(?:(?:现有|已有|所有|全部|显著性|差异|统计|样本)?(?:文件|文件夹|目录|表头|列名|字段名|字段|样本编号|样本名称|维度|形状|行数|列数|行列数)(?:列表|清单)?)$/u
  const listMatch = zhListAction.exec(normalized)
  if (listMatch) {
    const targetClause = (listMatch[1] ?? '').replace(/__FILE__/gu, '').trim()
    if (
      targetClause &&
      (INFERENCE_OR_CLAIM_PREDICATE_ZH_RE.test(targetClause) ||
        INFERENCE_OR_CLAIM_PREDICATE_EN_RE.test(targetClause) ||
        PVALUE_THRESHOLD_RE.test(targetClause))
    ) {
      return false
    }
    return true
  }
  const zhCountQuery =
    /^(?:(?:__FILE__|矩阵|数据表|表格|数据集)\s*(?:(?:有|共有|包含)多少(?:行和列|行列|行|列|个样本|个字段)|的(?:维度|形状|行数|列数|表头|列名)(?:是什么|是多少)?))$/u
  return zhCountQuery.test(normalized)
}

const TRAILING_PROHIBITION_SENTENCE_RE =
  /[.。;；!?！？]\s*(?:(?:do\s+not|don't|never|please\s+do\s+not)\s+(?:run|perform|compute|calculate|execute|conduct|do|create|write|modify|save|make|add)\b[^.。;；!?！？\n,，]*|(?:不要|请勿|切勿|不得)(?:运行|执行|进行|做|计算|生成|创建|写入|修改)[^.。;；!?！？\n,，]*)[.。;；!?！？]*$/iu

const PROHIBITION_DOUBLE_NEGATION_OR_ADVERSATIVE_RE =
  /\b(?:skip|omit|ignore|instead|but|rather|however)\b|(?:跳过|忽略|改为|而是|但是|不过)/iu

function stripTrailingProhibitionSentences(text: string): string {
  const match = TRAILING_PROHIBITION_SENTENCE_RE.exec(text)
  if (!match) return text
  if (PROHIBITION_DOUBLE_NEGATION_OR_ADVERSATIVE_RE.test(match[0])) return text
  const stripped = text.slice(0, match.index).trim()
  return stripped || text
}

/** A narrow inventory exception, never a general classifier of scientific claims.
 * A user-confirmed scientific question that is not plainly inventory is treated
 * conservatively. Strong structured evidence signals always override this exception.
 */
function isRoutineInventoryQuestion(
  question: string,
  options?: { readonly stripProhibitions?: boolean }
): boolean {
  const trimmed = question.trim()
  const value = (
    options?.stripProhibitions === false ? trimmed : stripTrailingProhibitionSentences(trimmed)
  ).replace(/[?？.。]+$/u, '')
  const sanitized = stripPathAndQuotedLiterals(value).replace(/\s+/gu, ' ').trim()
  if (
    CLAIM_VERIFICATION_RE.test(sanitized) ||
    PVALUE_THRESHOLD_RE.test(sanitized) ||
    RUNTIME_QUANTITATIVE_COMPARATOR_RE.test(sanitized)
  ) {
    return false
  }
  for (const pattern of ROUTINE_INVENTORY_PATTERNS) {
    const match = pattern.exec(sanitized)
    if (match) {
      const location = match[1] ?? ''
      return (
        !/[,;]|\b(?:and|or|then)\b/i.test(location) &&
        !INFERENCE_OR_CLAIM_PREDICATE_EN_RE.test(location) &&
        !INFERENCE_OR_CLAIM_PREDICATE_ZH_RE.test(location)
      )
    }
  }
  return isChineseInventoryQuestion(value)
}

const RUNTIME_STATISTICAL_CLAIM_EN_RE =
  /\b(?:statistically\s+significant|differential\s+expression|differentially\s+expressed|pathway\s+enrichment|gene\s+set\s+enrichment|over[- ]?representation|benjamini[- ]?hochberg|anova|mann[- ]whitney|wilcoxon|kruskal[- ]wallis|chi[- ]square|fisher'?s?\s+exact|t[- ]test|cox\s+regression|kaplan[- ]meier|linear\s+regression|logistic\s+regression|hazard\s+ratio|odds\s+ratio|confidence\s+interval|effect\s+size|supports?\s+the\s+hypothesis|rejects?\s+the\s+null|confirms?\s+the\s+hypothesis|causal(?:ly|ity)?)\b/i

const RUNTIME_QUANTITATIVE_COMPARATOR_RE =
  /\b(?:p-?val(?:ue)?s?|fdr|q-?val(?:ue)?s?|adj(?:usted)?[.\s_-]*p|padj|log2?\s*(?:fold\s*change|fc))\s*(?:<=|>=|<|>|≤|≥|=)\s*[-+]?\d/i

const RUNTIME_STATISTICAL_CLAIM_ZH_RE =
  /(?:显著差异|统计学显著|差异表达|差异分析|富集分析|假设检验|回归分析|相关性分析|生存分析|置信区间|效应量|拒绝零假设|支持假设|证实假设|因果关系)/u

function extractAgentResultStrings(text: string): string[] {
  const results: string[] = []
  const re = /<phi_agent_result>\s*([\s\S]*?)\s*<\/phi_agent_result>/giu
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const rawJson = match[1]?.trim()
    if (!rawJson) continue
    try {
      const parsed: unknown = JSON.parse(rawJson)
      const visit = (val: unknown, depth: number): void => {
        if (depth > 6 || val === null || val === undefined) return
        if (typeof val === 'string') {
          if (val.trim()) results.push(val.trim())
        } else if (Array.isArray(val)) {
          for (const item of val) visit(item, depth + 1)
        } else if (typeof val === 'object') {
          for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
            if (k === 'evidence' || k === 'files' || k === 'paths' || k === 'status') continue
            visit(v, depth + 1)
          }
        }
      }
      visit(parsed, 0)
    } catch {
      // Fall through to raw text scanning when JSON is malformed
    }
  }
  return results
}

function classifySingleRuntimeClaimText(
  text: string
): 'statistical_inference' | 'claim_verification' | undefined {
  const trimmed = text.trim()
  if (!trimmed || isRoutineInventoryQuestion(trimmed, { stripProhibitions: false }))
    return undefined
  // Strip fenced code blocks and file paths/column-name lists, while keeping inline
  // backticked metrics (`p < 0.001`) and quoted prose claims intact (§4.5).
  const sanitized = stripPathAndQuotedLiterals(
    trimmed.replace(/```[\s\S]*?```/gu, ' __CODE_BLOCK__ ')
  )
    .replace(/`/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (CLAIM_VERIFICATION_RE.test(sanitized)) return 'claim_verification'
  if (
    PVALUE_THRESHOLD_RE.test(sanitized) ||
    RUNTIME_QUANTITATIVE_COMPARATOR_RE.test(sanitized) ||
    RUNTIME_STATISTICAL_CLAIM_EN_RE.test(sanitized) ||
    RUNTIME_STATISTICAL_CLAIM_ZH_RE.test(sanitized)
  ) {
    return 'statistical_inference'
  }
  return undefined
}

export function detectHighRiskRuntimeClaim(
  text: string | undefined
): 'statistical_inference' | 'claim_verification' | undefined {
  if (!text || !text.trim()) return undefined
  // First inspect structured <phi_agent_result> JSON payloads so JSON quotes
  // do not mask statistical claims inside answer/summary/research fields.
  const embeddedStrings = extractAgentResultStrings(text)
  for (const s of embeddedStrings) {
    const hit = classifySingleRuntimeClaimText(s)
    if (hit) return hit
  }
  return classifySingleRuntimeClaimText(text)
}

export function classifyResearchAction(question: string | undefined): ResearchActionCategory {
  if (!question || !question.trim()) return 'engineering_operation'
  const trimmed = question.trim()
  if (isRoutineInventoryQuestion(trimmed)) return 'metadata_inventory'
  const sanitized = stripPathAndQuotedLiterals(trimmed).replace(/\s+/gu, ' ').trim()
  if (CLAIM_VERIFICATION_RE.test(sanitized)) return 'claim_verification'
  // Narrow schema validation without any statistical/p-value predicate or non-engineering compound clause is engineering.
  if (
    /^validate schema\b/i.test(sanitized) &&
    !PVALUE_THRESHOLD_RE.test(sanitized) &&
    !INFERENCE_OR_CLAIM_PREDICATE_ZH_RE.test(sanitized) &&
    !INFERENCE_OR_CLAIM_PREDICATE_EN_RE.test(sanitized.replace(/^validate schema\b/i, '')) &&
    !COMPOUND_NON_ENGINEERING_RE.test(sanitized)
  ) {
    return 'engineering_operation'
  }
  if (
    INFERENCE_OR_CLAIM_PREDICATE_EN_RE.test(sanitized) ||
    INFERENCE_OR_CLAIM_PREDICATE_ZH_RE.test(sanitized) ||
    PVALUE_THRESHOLD_RE.test(sanitized)
  ) {
    return 'statistical_inference'
  }
  if (ENGINEERING_OPERATION_RE.test(sanitized) && !COMPOUND_NON_ENGINEERING_RE.test(sanitized)) {
    return 'engineering_operation'
  }
  return 'scientific_interpretation'
}

export interface RuntimeAuditEscalationInput {
  readonly initialRisk: PlanAuditRiskAssessment
  readonly hasApprovedFinalAudit: boolean
  readonly runtimeClaimsText?: readonly string[]
  readonly addedHighRiskInference?: boolean
  readonly missingSourceProvenance?: boolean
}

export interface RuntimeAuditEscalationDecision {
  readonly requiresAudit: boolean
  readonly escalated: boolean
  readonly preserveApprovedAudit: boolean
  readonly canMarkL4: boolean
  readonly reasons: readonly string[]
}

/**
 * End-of-run re-evaluation (§4.5): upgrades to independent audit when execution
 * introduces new high-risk scientific claims/inferences, never silently cancels
 * an already-approved audit, and prevents L4 when upstream provenance is missing.
 */
export function assessRuntimeAuditEscalation(
  input: RuntimeAuditEscalationInput
): RuntimeAuditEscalationDecision {
  const reasons: string[] = []
  let runtimeHighRisk = input.addedHighRiskInference === true
  if (runtimeHighRisk) {
    reasons.push('execution introduced new high-risk scientific inference')
  }
  for (const claim of input.runtimeClaimsText ?? []) {
    const detected = detectHighRiskRuntimeClaim(claim)
    if (detected) {
      runtimeHighRisk = true
      reasons.push(`runtime claim classified as ${detected}`)
      break
    }
  }

  const preserveApprovedAudit = input.hasApprovedFinalAudit
  const requiresAudit = input.initialRisk.highRisk || runtimeHighRisk || preserveApprovedAudit
  const escalated = !input.initialRisk.highRisk && runtimeHighRisk
  // L4 requires an approved independent audit covering the final claims AND intact provenance (§3.3).
  // Already-audited high-risk plans (escalated === false && !addedHighRiskInference) keep L4 eligibility.
  const canMarkL4 =
    !input.missingSourceProvenance &&
    input.hasApprovedFinalAudit &&
    !escalated &&
    !input.addedHighRiskInference
  if (input.missingSourceProvenance) {
    reasons.push('missing upstream artifact provenance prevents L4 certification')
  }
  return {
    requiresAudit,
    escalated,
    preserveApprovedAudit,
    canMarkL4,
    reasons
  }
}

function collectHighRiskReasons(spec: PlanSpec, steps: readonly PlanStep[]): string[] {
  const selected = (spec.hypotheses ?? []).filter((hypothesis) => hypothesis.selected)
  const reasons: string[] = []
  if (selected.length > 0 || steps.some((step) => (step.hypothesisIds?.length ?? 0) > 0)) {
    reasons.push('selected or step-linked scientific hypotheses')
  }
  if (selected.some((hypothesis) => hypothesis.statisticalUnit !== undefined)) {
    reasons.push('declared scientific replication unit')
  }
  if (steps.some((step) => (step.inputContracts?.length ?? 0) > 0)) {
    reasons.push('scientific artifact context contracts')
  }
  if (
    (spec.researchQuestion !== undefined || (spec.hypotheses?.length ?? 0) > 0) &&
    steps.some((step) => (step.checks?.length ?? 0) > 0)
  ) {
    reasons.push('objective verification in a scientific plan')
  }
  if (spec.researchQuestion !== undefined && !isRoutineInventoryQuestion(spec.researchQuestion)) {
    reasons.push('user-confirmed scientific question beyond routine inventory')
  }
  if (reasons.length === 0) {
    const stepTextHit = steps.some((step) =>
      Boolean(detectHighRiskRuntimeClaim(`${step.title}\n${step.instructions}\n${step.acceptance}`))
    )
    if (stepTextHit || detectHighRiskRuntimeClaim(spec.goal)) {
      reasons.push(
        'plan step actions include statistical inference or scientific claim verification'
      )
    }
  }
  return reasons
}

/**
 * Scientific evidence risk is independent of filesystem permission. A bounded
 * read-only statistic is still a scientific claim. One final audit directly
 * consumes every non-audit report because only direct dependencies are included
 * in the step prompt; an earlier checkpoint cannot verify later conclusions.
 * Ordinary inventory plans pay no audit/model cost. O(V + E) or better.
 */
export function assessPlanAuditRisk(spec: PlanSpec): PlanAuditRiskAssessment {
  const steps = spec.steps.filter((step) => !isScientificAuditStep(step))
  const targetStepIds = steps.map((step) => step.id)
  const reasons = collectHighRiskReasons(spec, steps)
  const category = classifyResearchAction(spec.researchQuestion)
  if (reasons.length > 0) {
    return {
      tier: 'final',
      highRisk: true,
      category:
        category === 'metadata_inventory' || category === 'engineering_operation'
          ? 'scientific_interpretation'
          : category,
      reasons,
      targetStepIds
    }
  }
  const known = new Set(targetStepIds)
  const requestedCheckpoint = [
    ...new Set((spec.auditDecision?.afterStepIds ?? []).filter((id) => known.has(id)))
  ]
  if (requestedCheckpoint.length > 0) {
    return {
      tier: 'checkpoint',
      highRisk: false,
      category,
      reasons: ['explicit optional audit checkpoint'],
      targetStepIds: requestedCheckpoint
    }
  }
  if (spec.auditDecision?.skip === false && steps.length > 0) {
    return {
      tier: 'final',
      highRisk: false,
      category,
      reasons: ['explicit independent audit requested'],
      targetStepIds
    }
  }
  return {
    tier: 'skip',
    highRisk: false,
    category,
    reasons: [
      spec.researchQuestion
        ? 'routine metadata inventory without scientific evidence claims'
        : 'no structured scientific evidence risk'
    ],
    targetStepIds: []
  }
}

function allocateAuditStepId(steps: readonly PlanStep[]): string {
  const existing = new Set(steps.map((step) => step.id))
  if (!existing.has(SCIENTIFIC_AUDIT_STEP_ID_BASE)) return SCIENTIFIC_AUDIT_STEP_ID_BASE
  let suffix = 2
  while (existing.has(`${SCIENTIFIC_AUDIT_STEP_ID_BASE}-${suffix}`)) suffix += 1
  return `${SCIENTIFIC_AUDIT_STEP_ID_BASE}-${suffix}`
}

function buildAuditStep(spec: PlanSpec, dependsOn: string[]): PlanStep {
  const selectedHypothesisIds = (spec.hypotheses ?? [])
    .filter((hypothesis) => hypothesis.selected)
    .map((hypothesis) => hypothesis.id)
  return {
    id: allocateAuditStepId(spec.steps),
    title: SCIENTIFIC_AUDIT_STEP_TITLE,
    agent: SCIENTIFIC_AUDIT_AGENT_NAME,
    dependsOn,
    ...(selectedHypothesisIds.length > 0 ? { hypothesisIds: selectedHypothesisIds } : {}),
    instructions: SCIENTIFIC_AUDIT_STEP_INSTRUCTIONS,
    acceptance: SCIENTIFIC_AUDIT_STEP_ACCEPTANCE
  }
}

function insertAuditWithOptionalRewire(
  spec: PlanSpec,
  targetIds: string[],
  rewireDownstream: boolean
): PlanSpec {
  const auditStep = buildAuditStep(spec, targetIds)
  if (!rewireDownstream) return { ...spec, steps: [...spec.steps, auditStep] }
  const targetSet = new Set(targetIds)
  // A checkpoint may target both an ancestor and a descendant. Never make
  // an ancestor of any target depend on the new audit (that creates a cycle).
  const byId = new Map(spec.steps.map((step) => [step.id, step]))
  const upstream = new Set(targetIds)
  const ancestors = [...targetIds]
  for (let index = 0; index < ancestors.length; index += 1) {
    for (const id of byId.get(ancestors[index]!)?.dependsOn ?? []) {
      if (upstream.has(id)) continue
      upstream.add(id)
      ancestors.push(id)
    }
  }
  let rewiredAny = false
  let lastTargetIndex = -1
  const nextSteps = spec.steps.map((step, index) => {
    if (targetSet.has(step.id)) {
      lastTargetIndex = index
      return step
    }
    if (upstream.has(step.id) || !step.dependsOn.some((id) => targetSet.has(id))) return step
    rewiredAny = true
    const nextDeps = step.dependsOn.filter((dep) => !targetSet.has(dep))
    nextDeps.push(auditStep.id)
    return { ...step, dependsOn: [...new Set(nextDeps)] }
  })
  if (!rewiredAny || lastTargetIndex < 0) return { ...spec, steps: [...nextSteps, auditStep] }
  const head = nextSteps.slice(0, lastTargetIndex + 1)
  const tail = nextSteps.slice(lastTargetIndex + 1)
  return { ...spec, steps: [...head, auditStep, ...tail] }
}

export type ScientificAuditCompilationResult =
  { ok: true; spec: PlanSpec } | { ok: false; errors: string[] }

export interface ScientificAuditCompilationOptions {
  /** Validated unchanged historical audit IDs, not arbitrary planner-declared IDs. */
  retainedHistoricalStepIds?: readonly string[]
  /** Retained historical audit steps that did not complete; never satisfy final coverage. */
  incompleteAuditStepIds?: readonly string[]
}

function isBoundedAudit(step: PlanStep): boolean {
  if ((step.writes?.length ?? 0) > 0) return false
  if (step.access === undefined && step.capabilities === undefined) return true
  // Historical evidence summaries must not retroactively claim a V1 audit had bounded computation.
  const caps = resolvePlanStepCapabilities(step)
  return (
    step.access === 'read' &&
    caps.includes('read') &&
    caps.includes('compute') &&
    !caps.includes('write')
  )
}

/** A final audit must have the fixed read-only role and see all direct reports. */
export function auditCoversRequiredEvidence(
  step: PlanStep,
  risk: PlanAuditRiskAssessment
): boolean {
  if (!isScientificAuditStep(step) || !isBoundedAudit(step)) return false
  const direct = new Set(step.dependsOn)
  return risk.targetStepIds.every((id) => direct.has(id))
}

/** Compile the audit before review. Never silently omit a required audit. */
export function compileScientificAuditPlanStep(
  spec: PlanSpec,
  availableAgents?: ReadonlySet<string> | ReadonlyMap<string, unknown>,
  options: ScientificAuditCompilationOptions = {}
): ScientificAuditCompilationResult {
  if (spec.version !== PLAN_SPEC_VERSION) {
    return { ok: false, errors: ['V1 plans are archived; create a new V2 plan.'] }
  }
  const risk = assessPlanAuditRisk(spec)
  const explicit = spec.steps.filter(isScientificAuditStep)
  if (risk.tier === 'skip' && explicit.length === 0) return { ok: true, spec }

  const reject = (message: string): ScientificAuditCompilationResult => ({
    ok: false,
    errors: [message]
  })
  const unavailable =
    availableAgents !== undefined && !availableAgents.has(SCIENTIFIC_AUDIT_AGENT_NAME)
  const unavailableReason =
    'ScientificAudit is required by this plan but is unavailable. Enable the independent audit agent before proposing this plan.'
  const historicalIds = new Set(options.retainedHistoricalStepIds ?? [])
  const incompleteAuditIds = new Set(
    (options.incompleteAuditStepIds ?? []).filter((id) => historicalIds.has(id))
  )
  if (explicit.length > 0) {
    for (const step of explicit) {
      if (unavailable && !historicalIds.has(step.id)) return reject(unavailableReason)
      if (!isBoundedAudit(step) || step.access !== undefined || step.capabilities !== undefined) {
        return reject(
          `step "${step.id}": ScientificAudit uses a fixed read-only toolbox; V2 does not accept access, capabilities, or writes.`
        )
      }
    }
    const bounded = explicit.filter(
      (step) => isBoundedAudit(step) && !incompleteAuditIds.has(step.id)
    )
    const hasFinal = bounded.some((step) => auditCoversRequiredEvidence(step, risk))
    if (risk.highRisk ? hasFinal : bounded.length > 0) {
      return { ok: true, spec: normalizeHighRiskDecision(spec, risk) }
    }
    if (!explicit.every((step) => historicalIds.has(step.id))) {
      return reject(
        'A high-risk scientific plan requires a final ScientificAudit directly depending on every non-audit step. An earlier checkpoint does not verify later reports; revise its placement or omit the manual audit to auto-place it.'
      )
    }
    // Historical audits cannot be rewritten. Reserve one final audit for new
    // reports instead, including retained prior findings in its direct context.
  }
  if (unavailable) return reject(unavailableReason)
  if (spec.steps.length === 0) return reject('ScientificAudit requires at least one evidence step.')
  if (spec.steps.length >= PLAN_MAX_STEPS) {
    return reject(
      `ScientificAudit is required but the plan has reached ${PLAN_MAX_STEPS} steps. Consolidate ordinary steps to reserve one independent audit slot.`
    )
  }
  const base = normalizeHighRiskDecision(spec, risk)
  return {
    ok: true,
    spec: insertAuditWithOptionalRewire(
      base,
      explicit.length > 0 ? base.steps.map((step) => step.id) : risk.targetStepIds,
      explicit.length === 0 && risk.tier === 'checkpoint' && base.researchQuestion === undefined
    )
  }
}

/** A contradictory skip/checkpoint request cannot masquerade as the approved audit decision. */
function normalizeHighRiskDecision(spec: PlanSpec, risk: PlanAuditRiskAssessment): PlanSpec {
  if (!risk.highRisk || (!spec.auditDecision?.skip && !spec.auditDecision?.afterStepIds?.length))
    return spec
  return {
    ...spec,
    auditDecision: {
      skip: false,
      rationale:
        'Independent final audit required for scientific evidence; write permission does not determine scientific risk.'
    }
  }
}

/** Convenience for pure callers/tests; admission paths should use the discriminated compiler result. */
export function ensureScientificAuditPlanStep(
  spec: PlanSpec,
  availableAgents?: ReadonlySet<string> | ReadonlyMap<string, unknown>
): PlanSpec {
  const compiled = compileScientificAuditPlanStep(spec, availableAgents)
  if (!compiled.ok) throw new Error(compiled.errors.join('\n'))
  return compiled.spec
}
