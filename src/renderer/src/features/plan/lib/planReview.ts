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
  LEGACY_PLAN_SPEC_VERSION,
  PLAN_SPEC_VERSION,
  type PlanMethodIntent,
  type PlanSpec,
  type PlanStep,
  type PlanStepCapability
} from '../../../../../shared/planRunTypes'
import { planCopy } from './planCopy'

// Only archived V1 review events may carry these capability summaries.
export function legacyPlanStepCapabilities(
  step: Pick<PlanStep, 'access' | 'capabilities'>
): string {
  return resolvePlanStepCapabilities(step)
    .map((capability) => planCopy.legacyStepCapabilityLabels[capability])
    .join(' · ')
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

function isValidMethodTarget(target: unknown): boolean {
  if (!isRecord(target) || typeof target.kind !== 'string') return false
  if (target.kind === 'wrapper' || target.kind === 'skill' || target.kind === 'plugin') {
    return typeof target.id === 'string' && target.id.length > 0
  }
  if (target.kind === 'mcp') {
    return typeof target.server === 'string' && typeof target.tool === 'string'
  }
  if (target.kind === 'methodology') {
    return typeof target.name === 'string' && target.name.length > 0
  }
  return false
}

function readMethodIntents(value: unknown): PlanMethodIntent[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter(
    (item): item is PlanMethodIntent =>
      isRecord(item) &&
      typeof item.id === 'string' &&
      (item.mode === 'required' || item.mode === 'preferred' || item.mode === 'forbidden') &&
      isValidMethodTarget(item.target)
  )
}

function optionalStepArrays(value: Record<string, unknown>): Partial<PlanStep> {
  const writes = readStringList(value.writes)
  const hypothesisIds = readStringList(value.hypothesisIds)
  const guidanceSkills = readStringList(value.guidanceSkills)
  const checks = readRecordList<NonNullable<PlanStep['checks']>[number]>(value.checks)
  const inputContracts = readRecordList<NonNullable<PlanStep['inputContracts']>[number]>(
    value.inputContracts
  )
  const extra: Partial<PlanStep> = {}
  if (writes) extra.writes = writes
  if (checks) extra.checks = checks
  if (inputContracts) extra.inputContracts = inputContracts
  if (hypothesisIds?.length) extra.hypothesisIds = hypothesisIds
  if (guidanceSkills?.length) extra.guidanceSkills = guidanceSkills
  if (isRecord(value.route)) extra.route = value.route as unknown as PlanStep['route']
  if (typeof value.agent === 'string') extra.agent = value.agent
  return extra
}

function planStepFromUnknown(value: unknown, version: PlanSpec['version']): PlanStep | null {
  if (!isRecord(value)) return null
  if (
    typeof value.id !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.instructions !== 'string' ||
    typeof value.acceptance !== 'string' ||
    !Array.isArray(value.dependsOn) ||
    !value.dependsOn.every((id) => typeof id === 'string')
  )
    return null
  const legacy = version === LEGACY_PLAN_SPEC_VERSION
  const access = value.access === 'read' || value.access === 'write' ? value.access : undefined
  if (legacy ? !access : Object.hasOwn(value, 'access') || Object.hasOwn(value, 'capabilities'))
    return null
  const capabilities =
    value.capabilities === undefined ? undefined : readCapabilityList(value.capabilities)
  if (
    value.capabilities !== undefined &&
    (!capabilities || planStepAccessFromCapabilities(capabilities) !== access)
  )
    return null
  return {
    id: value.id,
    title: value.title,
    instructions: value.instructions,
    acceptance: value.acceptance,
    ...(access ? { access } : {}),
    ...(capabilities ? { capabilities } : {}),
    dependsOn: value.dependsOn,
    ...optionalStepArrays(value)
  }
}

function planSpecFromUnknown(value: unknown): PlanSpec | undefined {
  if (
    !isRecord(value) ||
    (value.version !== LEGACY_PLAN_SPEC_VERSION && value.version !== PLAN_SPEC_VERSION) ||
    typeof value.goal !== 'string'
  )
    return undefined
  const version = value.version
  if (!Array.isArray(value.steps) || value.steps.length === 0) return undefined
  const steps = value.steps.map((step) => planStepFromUnknown(step, version))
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
  const methodIntents = readMethodIntents(value.methodIntents)
  return {
    version,
    goal: value.goal,
    ...(researchQuestion ? { researchQuestion } : {}),
    ...(deliverables !== undefined ? { deliverables } : {}),
    ...(literatureReview ? { literatureReview } : {}),
    ...(hypotheses?.length ? { hypotheses } : {}),
    ...(methodIntents?.length ? { methodIntents } : {}),
    steps: steps.filter((step) => step !== null)
  }
}

export function planReviewResponse(
  requestId: string,
  decision: 'approve' | 'revise',
  note = ''
): AgentUserInteractionResponse {
  const answers: AgentUserInteractionAnswer[] = [
    { questionIndex: 0, question: 'plan_review', kind: 'option', answer: decision }
  ]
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
  previousMethodIntents?: unknown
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
  const previousMethodIntents = readMethodIntents(event.previousMethodIntents)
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
    ...(previousMethodIntents !== undefined ? { previousMethodIntents } : {}),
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
      (status === 'approved' || status === 'approval_requested') &&
      original.steps?.version === LEGACY_PLAN_SPEC_VERSION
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
              if (step.agent === 'ScientificAudit') return step
              const capabilities =
                explicit ??
                PLAN_STEP_CAPABILITIES.filter((capability) =>
                  capability === 'write'
                    ? legacy === 'write'
                    : resolvePlanStepCapabilities(step).includes(capability)
                )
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
