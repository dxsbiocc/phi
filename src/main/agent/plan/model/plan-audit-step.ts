import { PLAN_MAX_STEPS, type PlanSpec, type PlanStep } from '../../../../shared/planRunTypes'

export const SCIENTIFIC_AUDIT_AGENT_NAME = 'ScientificAudit'
export const SCIENTIFIC_AUDIT_STEP_ID_BASE = 'scientific-audit'

const SCIENTIFIC_AUDIT_STEP_TITLE = 'Independent scientific audit'
const SCIENTIFIC_AUDIT_STEP_INSTRUCTIONS =
  'Independently audit all upstream step outputs against raw workspace files, notebook outputs, and .phi-context.json sidecars. Cross-check reported metrics, statistical replication units (pseudoreplication), data leakage, multiple testing, post-hoc framing, and artifact provenance.'
const SCIENTIFIC_AUDIT_STEP_ACCEPTANCE =
  'Deliver a structured Critical / Major / Minor / Verified audit report citing exact workspace paths, line numbers, or notebook cell indices.'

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

function isResearchPlan(spec: PlanSpec): boolean {
  return spec.researchQuestion !== undefined || (spec.hypotheses?.length ?? 0) > 0
}

function analyzePlanDag(steps: readonly PlanStep[]): {
  children: Map<string, string[]>
  topoRank: Map<string, number>
} {
  const stepIds = new Set(steps.map((step) => step.id))
  const inDegree = new Map<string, number>()
  const children = new Map<string, string[]>()
  for (const step of steps) {
    let degree = 0
    for (const dep of new Set(step.dependsOn)) {
      if (!stepIds.has(dep)) continue
      degree += 1
      const list = children.get(dep)
      if (list) list.push(step.id)
      else children.set(dep, [step.id])
    }
    inDegree.set(step.id, degree)
  }
  const queue = steps.filter((step) => inDegree.get(step.id) === 0).map((step) => step.id)
  const topoRank = new Map<string, number>()
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const id = queue[cursor]!
    topoRank.set(id, topoRank.size)
    for (const childId of children.get(id) ?? []) {
      const next = (inDegree.get(childId) ?? 1) - 1
      inDegree.set(childId, next)
      if (next === 0) queue.push(childId)
    }
  }
  steps.forEach((step, index) => {
    if (!topoRank.has(step.id)) topoRank.set(step.id, steps.length + index)
  })
  return { children, topoRank }
}

function findWriteBottleneck(
  steps: readonly PlanStep[],
  children: ReadonlyMap<string, readonly string[]>,
  topoRank: ReadonlyMap<string, number>
): PlanStep | undefined {
  let best: PlanStep | undefined
  let bestFanOut = 1
  let bestRank = Number.POSITIVE_INFINITY
  for (const step of steps) {
    if (step.access !== 'write') continue
    const fanOut = children.get(step.id)?.length ?? 0
    if (fanOut < 2) continue
    const rank = topoRank.get(step.id) ?? Number.POSITIVE_INFINITY
    if (fanOut > bestFanOut || (fanOut === bestFanOut && rank < bestRank)) {
      best = step
      bestFanOut = fanOut
      bestRank = rank
    }
  }
  return best
}

function finalTargetStepIds(
  steps: readonly PlanStep[],
  children: ReadonlyMap<string, readonly string[]>
): string[] {
  const terminal = steps.filter((step) => (children.get(step.id)?.length ?? 0) === 0)
  const terminalWrites = terminal.filter((step) => step.access === 'write')
  if (terminalWrites.length > 0) return terminalWrites.map((step) => step.id)
  return (terminal.length > 0 ? terminal : steps).map((step) => step.id)
}

function hasStepVerificationMetadata(step: PlanStep): boolean {
  return (step.inputContracts?.length ?? 0) > 0 || (step.checks?.length ?? 0) > 0
}

function collectHighRiskReasons(spec: PlanSpec, bottleneck: PlanStep | undefined): string[] {
  const selected = (spec.hypotheses ?? []).filter((hypothesis) => hypothesis.selected)
  const reasons: string[] = []
  if (selected.length > 0) reasons.push('selected hypotheses with write steps')
  if (selected.some((h) => h.statisticalUnit === 'donor' || h.statisticalUnit === 'sample')) {
    reasons.push('donor/sample statistical replication unit')
  }
  if (spec.steps.some(hasStepVerificationMetadata)) {
    reasons.push('artifact contracts or objective checks alongside write steps')
  }
  if (bottleneck) reasons.push(`write bottleneck "${bottleneck.id}" with >=2 downstream dependents`)
  return reasons
}

/** Pure O(V + E) risk classification for adaptive ScientificAudit placement. */
export function assessPlanAuditRisk(spec: PlanSpec): PlanAuditRiskAssessment {
  if (!isResearchPlan(spec)) {
    return { tier: 'skip', highRisk: false, reasons: ['non-research plan'], targetStepIds: [] }
  }
  if (spec.steps.every((step) => step.access === 'read')) {
    return { tier: 'skip', highRisk: false, reasons: ['read-only exploration'], targetStepIds: [] }
  }
  const { children, topoRank } = analyzePlanDag(spec.steps)
  const bottleneck = findWriteBottleneck(spec.steps, children, topoRank)
  const reasons = collectHighRiskReasons(spec, bottleneck)
  const highRisk = reasons.length > 0
  if (bottleneck && spec.researchQuestion === undefined) {
    return { tier: 'checkpoint', highRisk: true, reasons, targetStepIds: [bottleneck.id] }
  }
  return {
    tier: 'final',
    highRisk,
    reasons: highRisk ? reasons : ['research plan with write step(s)'],
    targetStepIds: finalTargetStepIds(spec.steps, children)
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
    access: 'read',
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
  let rewiredAny = false
  let lastTargetIndex = -1
  const nextSteps = spec.steps.map((step, index) => {
    if (targetSet.has(step.id)) {
      lastTargetIndex = index
      return step
    }
    if (!targetIds.every((id) => step.dependsOn.includes(id))) return step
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

/**
 * Adaptively places at most one read-only ScientificAudit step based on plan risk
 * and optional model auditDecision overrides (skip, checkpoint gate, or final audit).
 */
export function ensureScientificAuditPlanStep(
  spec: PlanSpec,
  availableAgents?: ReadonlySet<string> | ReadonlyMap<string, unknown>
): PlanSpec {
  if (availableAgents !== undefined && !availableAgents.has(SCIENTIFIC_AUDIT_AGENT_NAME)) {
    return spec
  }
  if (spec.steps.length === 0 || spec.steps.length >= PLAN_MAX_STEPS) return spec
  if (spec.steps.some(isScientificAuditStep)) return spec

  const risk = assessPlanAuditRisk(spec)
  const knownStepIds = new Set(spec.steps.map((step) => step.id))
  const explicitAfterIds = [
    ...new Set((spec.auditDecision?.afterStepIds ?? []).filter((id) => knownStepIds.has(id)))
  ]
  if (explicitAfterIds.length > 0) {
    const canRewire = spec.researchQuestion === undefined
    return insertAuditWithOptionalRewire(spec, explicitAfterIds, canRewire)
  }
  if (spec.auditDecision?.skip === true && !risk.highRisk) return spec
  if (risk.tier === 'skip') return spec
  return insertAuditWithOptionalRewire(spec, risk.targetStepIds, risk.tier === 'checkpoint')
}
