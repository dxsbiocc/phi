import { PLAN_MAX_STEPS, type PlanSpec, type PlanStep } from '../../../../shared/planRunTypes'

export const SCIENTIFIC_AUDIT_AGENT_NAME = 'ScientificAudit'
export const SCIENTIFIC_AUDIT_STEP_ID_BASE = 'scientific-audit'

const SCIENTIFIC_AUDIT_STEP_TITLE = 'Independent scientific audit'
const SCIENTIFIC_AUDIT_STEP_INSTRUCTIONS =
  'Independently audit all upstream step outputs against raw workspace files, notebook outputs, and .phi-context.json sidecars. Cross-check reported metrics, statistical replication units (pseudoreplication), data leakage, multiple testing, post-hoc framing, and artifact provenance.'
const SCIENTIFIC_AUDIT_STEP_ACCEPTANCE =
  'Deliver a structured Critical / Major / Minor / Verified audit report citing exact workspace paths, line numbers, or notebook cell indices.'

export function isScientificAuditStep(step: Pick<PlanStep, 'agent'>): boolean {
  return step.agent === SCIENTIFIC_AUDIT_AGENT_NAME
}

function isResearchPlan(spec: PlanSpec): boolean {
  return spec.researchQuestion !== undefined || (spec.hypotheses?.length ?? 0) > 0
}

function terminalStepIds(steps: readonly PlanStep[]): string[] {
  const referenced = new Set<string>()
  for (const step of steps) {
    for (const dep of step.dependsOn) referenced.add(dep)
  }
  const terminal = steps.filter((step) => !referenced.has(step.id)).map((step) => step.id)
  return terminal.length > 0 ? terminal : steps.map((step) => step.id)
}

function allocateAuditStepId(steps: readonly PlanStep[]): string {
  const existing = new Set(steps.map((step) => step.id))
  if (!existing.has(SCIENTIFIC_AUDIT_STEP_ID_BASE)) return SCIENTIFIC_AUDIT_STEP_ID_BASE
  let suffix = 2
  while (existing.has(`${SCIENTIFIC_AUDIT_STEP_ID_BASE}-${suffix}`)) {
    suffix += 1
  }
  return `${SCIENTIFIC_AUDIT_STEP_ID_BASE}-${suffix}`
}

/**
 * Ensures research plans carry a final read-only ScientificAudit verification step
 * directly inside the structured plan checklist, depending on all terminal upstream steps.
 */
export function ensureScientificAuditPlanStep(
  spec: PlanSpec,
  availableAgents?: ReadonlySet<string> | ReadonlyMap<string, unknown>
): PlanSpec {
  if (!isResearchPlan(spec)) return spec
  if (availableAgents !== undefined && !availableAgents.has(SCIENTIFIC_AUDIT_AGENT_NAME)) {
    return spec
  }
  if (spec.steps.length === 0 || spec.steps.length >= PLAN_MAX_STEPS) return spec
  if (spec.steps.some(isScientificAuditStep)) return spec

  const selectedHypothesisIds = (spec.hypotheses ?? [])
    .filter((hypothesis) => hypothesis.selected)
    .map((hypothesis) => hypothesis.id)

  const auditStep: PlanStep = {
    id: allocateAuditStepId(spec.steps),
    title: SCIENTIFIC_AUDIT_STEP_TITLE,
    agent: SCIENTIFIC_AUDIT_AGENT_NAME,
    access: 'read',
    dependsOn: terminalStepIds(spec.steps),
    ...(selectedHypothesisIds.length > 0 ? { hypothesisIds: selectedHypothesisIds } : {}),
    instructions: SCIENTIFIC_AUDIT_STEP_INSTRUCTIONS,
    acceptance: SCIENTIFIC_AUDIT_STEP_ACCEPTANCE
  }

  return {
    ...spec,
    steps: [...spec.steps, auditStep]
  }
}
