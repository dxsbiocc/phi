import type {
  AgentUserInteractionAnswer,
  AgentUserInteractionResponse,
  ChatItem,
  PlanReviewItem
} from '../../../types'
import { isRecord } from '../../../../../shared/guards'
import { isResearchQuestion } from '../../../../../shared/kernel-protocol/research-question'
import { normalizePlanDeliverables } from '../../../../../shared/kernel-protocol/plan-deliverables'
import {
  PLAN_STEP_CAPABILITIES,
  planStepAccessFromCapabilities,
  resolvePlanStepCapabilities,
  type PlanReplanParallelImpact,
  type PlanSpec,
  type PlanStep,
  type PlanStepAccess,
  type PlanStepCapability
} from '../../../../../shared/planRunTypes'

export type BlockedDowngradeStep = {
  id: string
  index: number
  title: string
}

export type StepAccessToggleOutcome =
  | {
      kind: 'ignored'
      accessOverrides: Record<string, PlanStepAccess>
    }
  | {
      kind: 'updated'
      accessOverrides: Record<string, PlanStepAccess>
    }
  | {
      kind: 'blocked_downgrade'
      accessOverrides: Record<string, PlanStepAccess>
      blockedStep: BlockedDowngradeStep
    }

export function canStepDowngradeToRead(step: Pick<PlanStep, 'writes' | 'checks'>): boolean {
  return !(step.writes?.length || step.checks?.length)
}

export function isStepAccessEditable(
  step: Pick<PlanStep, 'id' | 'agent'>,
  lockedStepIds?: ReadonlySet<string>
): boolean {
  if (step.agent === 'ScientificAudit') return false
  if (lockedStepIds?.has(step.id)) return false
  return true
}

export function collectLockedReplanStepIds(
  replanImpact?: Pick<
    PlanReplanParallelImpact,
    'preservedRunningSteps' | 'affectedRunningSteps' | 'lockedStepIds'
  > | null
): Set<string> {
  const locked = new Set<string>()
  if (!replanImpact) return locked
  for (const id of replanImpact.lockedStepIds ?? []) locked.add(id)
  for (const item of replanImpact.preservedRunningSteps ?? []) locked.add(item.id)
  for (const item of replanImpact.affectedRunningSteps ?? []) locked.add(item.id)
  return locked
}

export function toggleStepAccessOverride(
  currentOverrides: Readonly<Record<string, PlanStepAccess>>,
  step: Pick<PlanStep, 'id' | 'title' | 'agent' | 'access' | 'writes' | 'checks'>,
  index: number,
  lockedStepIds?: ReadonlySet<string>
): StepAccessToggleOutcome {
  if (!isStepAccessEditable(step, lockedStepIds)) {
    return { kind: 'ignored', accessOverrides: { ...currentOverrides } }
  }
  const effectiveAccess = currentOverrides[step.id] ?? step.access
  const nextAccess: PlanStepAccess = effectiveAccess === 'read' ? 'write' : 'read'

  if (nextAccess === 'read' && step.access === 'write' && !canStepDowngradeToRead(step)) {
    return {
      kind: 'blocked_downgrade',
      accessOverrides: { ...currentOverrides },
      blockedStep: { id: step.id, index: index + 1, title: step.title }
    }
  }

  const nextOverrides: Record<string, PlanStepAccess> = { ...currentOverrides }
  if (nextAccess === step.access) delete nextOverrides[step.id]
  else nextOverrides[step.id] = nextAccess
  return { kind: 'updated', accessOverrides: nextOverrides }
}

/** Compute and write are independent switches; read is mandatory and cannot be toggled. */
export type PlanCapabilityOverrides = Record<string, PlanStepCapability[]>

export function effectivePlanStepCapabilities(
  step: Pick<PlanStep, 'id' | 'access' | 'capabilities'>,
  capabilityOverrides?: Readonly<PlanCapabilityOverrides>,
  accessOverrides?: Readonly<Record<string, PlanStepAccess>>
): PlanStepCapability[] {
  const explicit =
    capabilityOverrides && Object.hasOwn(capabilityOverrides, step.id)
      ? capabilityOverrides[step.id]
      : undefined
  if (explicit) return explicit
  const capabilities = resolvePlanStepCapabilities(step)
  const legacy =
    accessOverrides && Object.hasOwn(accessOverrides, step.id)
      ? accessOverrides[step.id]
      : undefined
  return legacy === undefined
    ? capabilities
    : PLAN_STEP_CAPABILITIES.filter((capability) =>
        capability === 'write' ? legacy === 'write' : capabilities.includes(capability)
      )
}

export type CapabilityToggleOutcome =
  | { kind: 'ignored' | 'updated'; capabilityOverrides: PlanCapabilityOverrides }
  | {
      kind: 'blocked_downgrade'
      capabilityOverrides: PlanCapabilityOverrides
      blockedStep: BlockedDowngradeStep
    }

export function toggleStepCapabilityOverride(
  current: Readonly<PlanCapabilityOverrides>,
  step: PlanStep,
  capability: Exclude<PlanStepCapability, 'read'>,
  index: number,
  lockedStepIds?: ReadonlySet<string>
): CapabilityToggleOutcome {
  if (!isStepAccessEditable(step, lockedStepIds))
    return { kind: 'ignored', capabilityOverrides: { ...current } }
  const effective = effectivePlanStepCapabilities(step, current)
  if (capability === 'write' && effective.includes('write') && step.writes?.length) {
    return {
      kind: 'blocked_downgrade',
      capabilityOverrides: { ...current },
      blockedStep: { id: step.id, index: index + 1, title: step.title }
    }
  }
  const next = PLAN_STEP_CAPABILITIES.filter((item) =>
    item === capability ? !effective.includes(item) : effective.includes(item)
  )
  const overrides = { ...current }
  if (next.join(',') === resolvePlanStepCapabilities(step).join(',')) delete overrides[step.id]
  else overrides[step.id] = next
  return { kind: 'updated', capabilityOverrides: overrides }
}

function readCapabilityList(value: unknown): PlanStepCapability[] | undefined {
  if (
    !Array.isArray(value) ||
    !value.includes('read') ||
    new Set(value).size !== value.length ||
    !value.every((item) => PLAN_STEP_CAPABILITIES.includes(item))
  )
    return undefined
  return PLAN_STEP_CAPABILITIES.filter((capability) => value.includes(capability))
}

export function normalizePlanCapabilityOverrides(
  overrides?: Readonly<PlanCapabilityOverrides>,
  plan?: Pick<PlanSpec, 'steps'>
): PlanCapabilityOverrides | undefined {
  if (!overrides) return undefined
  const byId = plan ? new Map(plan.steps.map((step) => [step.id, step])) : undefined
  const result: PlanCapabilityOverrides = Object.create(null)
  for (const [id, raw] of Object.entries(overrides)) {
    if (!id || id.length > 40) continue
    const capabilities = readCapabilityList(raw)
    if (!capabilities) continue
    if (byId) {
      const step = byId.get(id)
      if (
        !step ||
        !isStepAccessEditable(step) ||
        (step.writes?.length && !capabilities.includes('write'))
      )
        continue
      if (capabilities.join(',') === resolvePlanStepCapabilities(step).join(',')) continue
    }
    result[id] = capabilities
  }
  return Object.keys(result).length ? { ...result } : undefined
}

export function formatPlanAccessStepCopy(
  template: string,
  stepNumber: number,
  title: string
): string {
  return template.replace('{step}', String(stepNumber)).replace('{title}', title)
}

export function appendPlanRevisionSuggestion(currentNote: string, suggestion: string): string {
  const trimmedSuggestion = suggestion.trim()
  if (!trimmedSuggestion) return currentNote
  if (currentNote.includes(trimmedSuggestion)) return currentNote
  const base = currentNote.trimEnd()
  return base.length > 0 ? `${base}\n${trimmedSuggestion}` : trimmedSuggestion
}

export function normalizePlanAccessOverrides(
  accessOverrides?: Readonly<Record<string, PlanStepAccess>>,
  plan?: Pick<PlanSpec, 'steps'>
): Record<string, PlanStepAccess> | undefined {
  if (!accessOverrides) return undefined
  const stepById = plan ? new Map(plan.steps.map((step) => [step.id, step])) : undefined
  const normalized: Record<string, PlanStepAccess> = {}
  for (const [stepId, access] of Object.entries(accessOverrides)) {
    if (!stepId || stepId.length > 40) continue
    if (access !== 'read' && access !== 'write') continue
    if (stepById) {
      const original = stepById.get(stepId)
      if (!original || original.agent === 'ScientificAudit') continue
      if (original.access === access) continue
      if (access === 'read' && !canStepDowngradeToRead(original)) continue
    }
    normalized[stepId] = access
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

function readStringList(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : undefined
}

function readRecordList<T>(value: unknown): T[] | undefined {
  if (!Array.isArray(value)) return undefined
  const filtered = value.filter(isRecord) as unknown as T[]
  return filtered.length > 0 ? filtered : undefined
}

function optionalStepArrays(value: Record<string, unknown>): Partial<PlanStep> {
  const writes = readStringList(value.writes)
  const hypothesisIds = readStringList(value.hypothesisIds)
  const checks = readRecordList<NonNullable<PlanStep['checks']>[number]>(value.checks)
  const inputContracts = readRecordList<NonNullable<PlanStep['inputContracts']>[number]>(
    value.inputContracts
  )
  const extra: Partial<PlanStep> = {}
  if (writes) extra.writes = writes
  if (checks) extra.checks = checks
  if (inputContracts) extra.inputContracts = inputContracts
  if (hypothesisIds?.length) extra.hypothesisIds = hypothesisIds
  if (typeof value.agent === 'string') extra.agent = value.agent
  return extra
}

function planStepFromUnknown(value: unknown): PlanStep | null {
  if (!isRecord(value)) return null
  if (
    typeof value.id !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.instructions !== 'string' ||
    typeof value.acceptance !== 'string' ||
    (value.access !== 'read' && value.access !== 'write') ||
    !Array.isArray(value.dependsOn) ||
    !value.dependsOn.every((id) => typeof id === 'string')
  )
    return null
  const capabilities =
    value.capabilities === undefined ? undefined : readCapabilityList(value.capabilities)
  if (
    value.capabilities !== undefined &&
    (!capabilities || planStepAccessFromCapabilities(capabilities) !== value.access)
  )
    return null
  return {
    id: value.id,
    title: value.title,
    instructions: value.instructions,
    acceptance: value.acceptance,
    access: value.access,
    ...(capabilities ? { capabilities } : {}),
    dependsOn: value.dependsOn,
    ...optionalStepArrays(value)
  }
}

function planSpecFromUnknown(value: unknown): PlanSpec | undefined {
  if (!isRecord(value) || value.version !== 1 || typeof value.goal !== 'string') return undefined
  if (!Array.isArray(value.steps) || value.steps.length === 0) return undefined
  const steps = value.steps.map(planStepFromUnknown)
  if (steps.some((step) => step === null)) return undefined
  const researchQuestion = value.researchQuestion
  if (researchQuestion !== undefined && !isResearchQuestion(researchQuestion)) return undefined
  const deliverables = normalizePlanDeliverables(value.deliverables)
  if (value.deliverables !== undefined && deliverables === undefined) return undefined
  const literatureReview = isRecord(value.literatureReview)
    ? (value.literatureReview as unknown as PlanSpec['literatureReview'])
    : undefined
  const hypotheses = Array.isArray(value.hypotheses)
    ? (value.hypotheses.filter(isRecord) as unknown as PlanSpec['hypotheses'])
    : undefined
  return {
    version: 1,
    goal: value.goal,
    ...(researchQuestion ? { researchQuestion } : {}),
    ...(deliverables !== undefined ? { deliverables } : {}),
    ...(literatureReview ? { literatureReview } : {}),
    ...(hypotheses?.length ? { hypotheses } : {}),
    steps: steps.filter((step) => step !== null)
  }
}

export function planReviewResponse(
  requestId: string,
  decision: 'approve' | 'revise',
  note = '',
  accessOverrides?: Readonly<Record<string, PlanStepAccess>>,
  capabilityOverrides?: Readonly<PlanCapabilityOverrides>
): AgentUserInteractionResponse {
  const answers: AgentUserInteractionAnswer[] = [
    { questionIndex: 0, question: 'plan_review', kind: 'option', answer: decision }
  ]
  const normalizedOverrides =
    decision === 'approve' ? normalizePlanAccessOverrides(accessOverrides) : undefined
  if (normalizedOverrides) {
    answers.push({
      questionIndex: 1,
      question: 'plan_access_overrides',
      kind: 'custom',
      answer: JSON.stringify(normalizedOverrides)
    })
  }
  const normalizedCapabilities =
    decision === 'approve' ? normalizePlanCapabilityOverrides(capabilityOverrides) : undefined
  if (normalizedCapabilities) {
    answers.push({
      questionIndex: answers.length,
      question: 'plan_capability_overrides',
      kind: 'custom',
      answer: JSON.stringify(normalizedCapabilities)
    })
  }
  return {
    requestId,
    answers,
    ...(decision === 'revise' && note.trim() ? { globalNote: note.trim() } : {})
  }
}

export function planReviewItemFromEvent(event: {
  type?: string
  eventId?: string
  reviewId?: string
  runId?: string
  createdAt?: string
  title?: unknown
  content?: unknown
  planFilePath?: unknown
  steps?: unknown
}): PlanReviewItem | null {
  if (
    event.type !== 'plan_review_submitted' ||
    typeof event.reviewId !== 'string' ||
    typeof event.title !== 'string' ||
    typeof event.content !== 'string' ||
    typeof event.planFilePath !== 'string'
  )
    return null
  const steps = planSpecFromUnknown(event.steps)
  return {
    id: event.eventId ?? `plan-review-${event.reviewId}`,
    role: 'plan_review',
    reviewId: event.reviewId,
    ...(event.runId ? { runId: event.runId } : {}),
    ...(event.createdAt ? { createdAt: event.createdAt } : {}),
    title: event.title,
    content: event.content,
    planFilePath: event.planFilePath,
    ...(steps ? { steps } : {}),
    status: 'pending'
  }
}

export function applyPlanReviewDecision(
  items: ChatItem[],
  event: {
    type?: string
    reviewId?: string
    decision?: unknown
    note?: unknown
    accessOverrides?: unknown
    capabilityOverrides?: unknown
    approvalRequested?: unknown
  }
): boolean {
  if (event.type !== 'plan_review_decided' || typeof event.reviewId !== 'string') return false
  const status =
    event.decision === 'approve'
      ? event.approvalRequested === true
        ? 'approval_requested'
        : 'approved'
      : event.decision === 'revise'
        ? 'revise'
        : event.decision === 'cancel'
          ? 'cancelled'
          : null
  if (!status) return true
  const index = items.findIndex(
    (item) => item.role === 'plan_review' && item.reviewId === event.reviewId
  )
  if (index >= 0) {
    const original = items[index] as PlanReviewItem
    const updated =
      (status === 'approved' || status === 'approval_requested') && original.steps
        ? {
            ...original.steps,
            steps: original.steps.steps.map((step) => {
              const explicit =
                isRecord(event.capabilityOverrides) &&
                Object.hasOwn(event.capabilityOverrides, step.id)
                  ? readCapabilityList(event.capabilityOverrides[step.id])
                  : undefined
              const legacy =
                isRecord(event.accessOverrides) && Object.hasOwn(event.accessOverrides, step.id)
                  ? event.accessOverrides[step.id]
                  : undefined
              if (!explicit && legacy !== 'read' && legacy !== 'write') return step
              if (!isStepAccessEditable(step)) return step
              const capabilities =
                explicit ??
                effectivePlanStepCapabilities(step, undefined, {
                  [step.id]: legacy as PlanStepAccess
                })
              return { ...step, access: planStepAccessFromCapabilities(capabilities), capabilities }
            })
          }
        : undefined
    items[index] = {
      ...original,
      ...(updated ? { steps: updated } : {}),
      status,
      ...(status === 'revise' && typeof event.note === 'string' && event.note
        ? { note: event.note }
        : {})
    }
  }
  return true
}

/**
 * The confirmation panel is the plan surface until the user decides.
 * Once approved (whether markdown approval or structured plan approval), the live
 * PlanRunPanel and archived PlanRunRecord represent the plan, so the review card
 * stays out of the transcript to avoid duplicate plan surfaces.
 * A pending plan with no open confirmation (for example after a reload) stays visible.
 */
export function planReviewShownInTranscript(
  item: PlanReviewItem,
  openReviewId: string | null
): boolean {
  if (item.status === 'pending') return item.reviewId !== openReviewId
  if (item.status === 'approved' || item.status === 'approval_requested') return false
  return true
}
