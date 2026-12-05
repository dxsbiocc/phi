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

export interface PlanAuditRiskAssessment {
  tier: PlanAuditRiskTier
  highRisk: boolean
  reasons: string[]
  targetStepIds: string[]
}

export function isScientificAuditStep(step: Pick<PlanStep, 'agent'>): boolean {
  return step.agent === SCIENTIFIC_AUDIT_AGENT_NAME
}

const INVENTORY_NOUN =
  '(?:files?|folders?|directories|columns?|rows?|headers?|cohorts?|sheets?|fields?|samples?|datasets?|identifiers?|ids?)'
const INVENTORY_LIST = `${INVENTORY_NOUN}(?:\\s*(?:,|and|or|/)\\s*${INVENTORY_NOUN})*`
const INVENTORY_LOCATION = '(?:(?:\\s+in|\\s+under|\\s+at|\\s+of)\\s+([^?]+))?'
const ROUTINE_INVENTORY_PATTERNS = [
  new RegExp(
    `^(?:what|which)\\s+${INVENTORY_LIST}\\s+(?:exist|are (?:present|available|listed|included))${INVENTORY_LOCATION}$`,
    'i'
  ),
  new RegExp(
    `^(?:list|inventory|enumerate)\\s+(?:(?:existing|available|all)\\s+)?${INVENTORY_LIST}${INVENTORY_LOCATION}$`,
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

/** A narrow inventory exception, never a general classifier of scientific claims.
 * A user-confirmed scientific question that is not plainly inventory is treated
 * conservatively. Strong structured evidence signals always override this exception.
 */
function isRoutineInventoryQuestion(question: string): boolean {
  const value = question.trim().replace(/[?？.。]$/, '')
  for (const pattern of ROUTINE_INVENTORY_PATTERNS) {
    const match = pattern.exec(value)
    if (match) {
      // A compound question must not be treated as an inventory-only request.
      const location = match[1] ?? ''
      return !/[,;]|\b(?:and|or|then|compare|estimate|calculate|test|verify|validate|significant|predict|effect|association|correlation|distribution|statistic|differential|model)\b/i.test(
        location
      )
    }
  }
  return /^(?:(?:列出|查看|读取|检查)(?:现有|已有|所有)?(?:文件|文件夹|目录|表头|列名|字段名|样本编号|样本名称)(?:列表|清单)?|(?:矩阵|数据表|表格|数据集)(?:(?:有|共有|包含)多少(?:行和列|行列|行|列)|的(?:维度|形状|行数|列数)(?:是什么|是多少)?))$/.test(
    value
  )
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
  if (reasons.length > 0) {
    return { tier: 'final', highRisk: true, reasons, targetStepIds }
  }
  const known = new Set(targetStepIds)
  const requestedCheckpoint = [
    ...new Set((spec.auditDecision?.afterStepIds ?? []).filter((id) => known.has(id)))
  ]
  if (requestedCheckpoint.length > 0) {
    return {
      tier: 'checkpoint',
      highRisk: false,
      reasons: ['explicit optional audit checkpoint'],
      targetStepIds: requestedCheckpoint
    }
  }
  if (spec.auditDecision?.skip === false && steps.length > 0) {
    return {
      tier: 'final',
      highRisk: false,
      reasons: ['explicit independent audit requested'],
      targetStepIds
    }
  }
  return {
    tier: 'skip',
    highRisk: false,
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
