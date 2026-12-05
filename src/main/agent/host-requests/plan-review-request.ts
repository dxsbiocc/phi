import type { BrowserWindow } from 'electron'

import type { PhiHostRequestContext } from '../engine/types'
import type { AgentUserInteractionInput, waitForAgentUserInteraction } from '../user-interaction'
import { isRecord } from '../../../shared/guards'
import type {
  PlanReplanParallelImpact,
  PlanReplanParallelStepRef,
  PlanSpec,
  PlanStepAccess,
  PlanStepCapability
} from '../../../shared/planRunTypes'
import { verifyPlanLiteratureCitations } from '../plan/citation-verifier'
import { isScientificAuditStep } from '../plan/model/plan-audit-step'
import { validatePlanSpec } from '../plan/model/plan-spec'
import {
  applyPlanCapabilityOverrides,
  readCapabilityOverride
} from '../plan/model/plan-capability-overrides'

export interface PlanReviewPromptRun {
  phiSessionId: string
  runId: string
  cwd: string
  projectId?: string
  sessionGeneration: number
  cancelled: boolean
}

interface PlanReviewProject {
  name?: string
  location: { kind: string }
}

interface PlanReviewSession {
  projectLocation?: { kind: string }
  workMode?: string
}

interface PlanReviewSubmittedEvent extends Record<string, unknown> {
  type: 'plan_review_submitted'
  runId: string
  reviewId: string
  title: string
  content: string
  planFilePath: string
  steps?: PlanSpec
}

interface PlanReviewDecidedEvent extends Record<string, unknown> {
  type: 'plan_review_decided'
  runId: string
  reviewId: string
  decision: PlanReviewDecision
  note?: string
  accessOverrides?: Record<string, PlanStepAccess>
  capabilityOverrides?: Record<string, PlanStepCapability[]>
  /** For structured plans, user consent is not yet confirmed admission. */
  approvalRequested?: true
  reason?: 'plan_start_failed' | 'review_expired'
}

type PlanReviewEvent = PlanReviewSubmittedEvent | PlanReviewDecidedEvent
type PlanReviewResponse = Awaited<ReturnType<typeof waitForAgentUserInteraction>>
type PlanReviewDecision = 'approve' | 'revise' | 'cancel'

export interface PlanReviewRequestDeps<StoredEvent> {
  fields: {
    optionalStringField(record: Record<string, unknown>, key: string): string | undefined
  }
  runs: {
    findByRuntimeSessionId(runtimeSessionId: string): PlanReviewPromptRun | null
  }
  projects: {
    getById(projectId: string): PlanReviewProject | undefined
  }
  sessions: {
    findById(sessionId: string): PlanReviewSession | undefined | null
    sessionPath(sessionId: string): string
  }
  renderer: {
    getActiveWindow(): BrowserWindow | null
    /** With no window open the review waits; the next window to load shows it. */
    waitForResponse(
      input: AgentUserInteractionInput,
      window: BrowserWindow | null,
      signals?: ReadonlyArray<AbortSignal | undefined>
    ): Promise<PlanReviewResponse>
  }
  timeline: {
    append(sessionId: string, event: PlanReviewEvent): StoredEvent
    broadcast(sessionId: string, event: StoredEvent): void
  }
  state: {
    createId(): string
    markNeedsInput(
      sessionId: string,
      requestId: string,
      input: { kind: 'plan_review'; message: string }
    ): void
    markInputCancelled(sessionId: string, requestId: string): void
    markInputAnswered(sessionId: string, requestId: string): void
    notifySessionChanged(): void
  }
}

interface ValidPlanReviewRequest {
  runtimeSessionId: string
  title: string
  content: string
  planFilePath: string
  steps?: PlanSpec
  replanRequestId?: string
  replanImpact?: PlanReplanParallelImpact
}

interface PlanReviewTarget {
  run: PlanReviewPromptRun
  project: PlanReviewProject | undefined
  window: BrowserWindow | null
}

function readPlanSteps(
  value: unknown,
  projectRoot: string | undefined,
  isReplan = false
): PlanSpec | undefined {
  if (value === undefined) return undefined
  const validated = validatePlanSpec(value, projectRoot, { skipCapabilityRequirements: isReplan })
  if (!validated.ok) throw new Error(`Invalid plan review request: ${validated.errors.join('; ')}`)
  return validated.spec
}

function readPlanReplanStepRefs(value: unknown): PlanReplanParallelStepRef[] | null {
  if (!Array.isArray(value)) return null
  const refs: PlanReplanParallelStepRef[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.title !== 'string') {
      return null
    }
    const id = item.id.trim()
    if (!id) return null
    refs.push({ id, title: item.title.trim() })
  }
  return refs
}

function readPlanReplanImpact(value: unknown): PlanReplanParallelImpact | undefined {
  if (!isRecord(value)) return undefined
  const affectedRunningSteps = readPlanReplanStepRefs(value.affectedRunningSteps)
  const preservedRunningSteps = readPlanReplanStepRefs(value.preservedRunningSteps)
  if (!affectedRunningSteps || !preservedRunningSteps) return undefined
  const lockedStepIds = value.lockedStepIds
  const incompleteAuditStepIds = value.incompleteAuditStepIds
  const validIds = (ids: unknown): ids is string[] | undefined =>
    ids === undefined ||
    (Array.isArray(ids) && ids.every((id) => typeof id === 'string' && id.trim().length > 0))
  if (!validIds(lockedStepIds) || !validIds(incompleteAuditStepIds)) return undefined
  if (
    !affectedRunningSteps.length &&
    !preservedRunningSteps.length &&
    !lockedStepIds?.length &&
    !incompleteAuditStepIds?.length
  )
    return undefined
  return {
    affectedRunningSteps,
    preservedRunningSteps,
    ...(lockedStepIds?.length ? { lockedStepIds: [...new Set(lockedStepIds)] } : {}),
    ...(incompleteAuditStepIds?.length
      ? { incompleteAuditStepIds: [...new Set(incompleteAuditStepIds)] }
      : {})
  }
}

function isValidPlanReviewFields(fields: {
  runtimeSessionId?: string
  title?: string
  content?: string
  planFilePath?: string
  steps?: PlanSpec
  replanRequestId?: string
}): fields is {
  runtimeSessionId: string
  title: string
  content: string
  planFilePath: string
  steps?: PlanSpec
  replanRequestId?: string
} {
  return Boolean(
    fields.runtimeSessionId &&
    fields.title &&
    Array.from(fields.title).length <= 120 &&
    fields.content?.trim() &&
    Buffer.byteLength(fields.content, 'utf8') <= 64 * 1024 &&
    fields.planFilePath &&
    /^local:\/\/[A-Za-z0-9_-]+\.md$/.test(fields.planFilePath) &&
    (fields.replanRequestId === undefined ||
      (fields.replanRequestId.length <= 200 && Boolean(fields.steps)))
  )
}

function readPlanReviewRequest<StoredEvent>(
  params: unknown,
  deps: PlanReviewRequestDeps<StoredEvent>
): ValidPlanReviewRequest {
  const record = isRecord(params) ? params : {}
  const runtimeSessionId = deps.fields.optionalStringField(record, 'runtimeSessionId')
  const title = deps.fields.optionalStringField(record, 'title')?.trim()
  const content = deps.fields.optionalStringField(record, 'planContent')
  const planFilePath = deps.fields.optionalStringField(record, 'planFilePath')
  const replanRequestId = deps.fields.optionalStringField(record, 'replanRequestId')
  const steps = readPlanSteps(
    record.steps,
    runtimeSessionId ? deps.runs.findByRuntimeSessionId(runtimeSessionId)?.cwd : undefined,
    Boolean(replanRequestId)
  )
  const replanImpact = readPlanReplanImpact(record.replanImpact)
  const fields = { runtimeSessionId, title, content, planFilePath, steps, replanRequestId }
  if (!isValidPlanReviewFields(fields)) {
    throw new Error('Invalid plan review request')
  }
  return {
    runtimeSessionId: fields.runtimeSessionId,
    title: fields.title,
    content: fields.content,
    planFilePath: fields.planFilePath,
    ...(steps ? { steps } : {}),
    ...(replanRequestId ? { replanRequestId } : {}),
    ...(replanImpact ? { replanImpact } : {})
  }
}

function resolvePlanReviewTarget<StoredEvent>(
  request: ValidPlanReviewRequest,
  context: PhiHostRequestContext | undefined,
  deps: PlanReviewRequestDeps<StoredEvent>
): PlanReviewTarget {
  const run = deps.runs.findByRuntimeSessionId(request.runtimeSessionId)
  if (
    !run ||
    run.cancelled ||
    context?.originSessionId !== request.runtimeSessionId ||
    context.signal?.aborted
  ) {
    throw new Error('No active conversation for plan review')
  }
  const project = run.projectId ? deps.projects.getById(run.projectId) : undefined
  const manifest = deps.sessions.findById(run.phiSessionId)
  if (
    (project?.location.kind === 'ssh' || manifest?.projectLocation?.kind === 'ssh') &&
    context?.kernelOrigin !== true &&
    !(
      context?.remoteOriginAuthenticated === true &&
      context.remotePlanPhase === (request.steps ? 'plan_execute' : 'plan') &&
      (manifest?.workMode === context.remotePlanPhase || manifest?.workMode === 'auto') &&
      context.originSessionId === request.runtimeSessionId &&
      context.agentRunId === run.runId &&
      typeof context.toolCallId === 'string' &&
      context.toolCallId.length > 0
    )
  ) {
    throw new Error('远程项目暂不支持计划评审')
  }
  const window = deps.renderer.getActiveWindow()
  return { run, project, window }
}

function submitPlanReview<StoredEvent>(
  request: ValidPlanReviewRequest,
  target: PlanReviewTarget,
  reviewId: string,
  deps: PlanReviewRequestDeps<StoredEvent>
): void {
  const submitted = deps.timeline.append(target.run.phiSessionId, {
    type: 'plan_review_submitted',
    runId: target.run.runId,
    reviewId,
    title: request.title,
    content: request.content,
    planFilePath: request.planFilePath,
    ...(request.steps ? { steps: request.steps } : {})
  })
  deps.timeline.broadcast(target.run.phiSessionId, submitted)
  deps.state.markNeedsInput(target.run.phiSessionId, reviewId, {
    kind: 'plan_review',
    message: request.title
  })
  deps.state.notifySessionChanged()
}

function planReviewDecision(response: PlanReviewResponse): PlanReviewDecision {
  const answer = response.answers.find((item) => item.question === 'plan_review')?.answer
  if (response.cancelled) return 'cancel'
  return answer === 'approve' || answer === 'revise' ? answer : 'cancel'
}

function planReviewNote(response: PlanReviewResponse): string {
  return typeof response.globalNote === 'string' ? response.globalNote.trim().slice(0, 2000) : ''
}

function readReviewOverrides(
  response: PlanReviewResponse,
  spec: PlanSpec | undefined,
  question: string
): Record<string, unknown> | undefined {
  const answers = response.answers.filter((item) => item.question === question)
  if (!answers.length) return undefined
  const raw = answers[0]?.answer
  if (
    answers.length !== 1 ||
    !spec ||
    typeof raw !== 'string' ||
    !raw.trim() ||
    raw.length > 4096
  ) {
    throw new Error('Invalid plan capability override payload.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('Invalid plan capability override JSON.')
  }
  if (!isRecord(parsed)) throw new Error('Plan capability overrides must map step IDs to values.')
  return parsed
}

function reviewLockedIds(replanImpact?: PlanReplanParallelImpact): Set<string> {
  return new Set([
    ...(replanImpact?.lockedStepIds ?? []),
    ...(replanImpact?.preservedRunningSteps.map((step) => step.id) ?? []),
    ...(replanImpact?.affectedRunningSteps.map((step) => step.id) ?? [])
  ])
}

export function parsePlanReviewAccessOverrides(
  response: PlanReviewResponse,
  spec: PlanSpec | undefined,
  replanImpact?: PlanReplanParallelImpact
): Record<string, PlanStepAccess> | undefined {
  const parsed = readReviewOverrides(response, spec, 'plan_access_overrides')
  if (!parsed || !spec) return undefined
  const locked = reviewLockedIds(replanImpact)
  const byId = new Map(spec.steps.map((step) => [step.id, step]))
  const overrides: Record<string, PlanStepAccess> = Object.create(null)
  for (const [id, value] of Object.entries(parsed)) {
    const original = byId.get(id)
    if (!original || isScientificAuditStep(original) || locked.has(id))
      throw new Error(`Step "${id}" is not editable.`)
    if (value !== 'read' && value !== 'write')
      throw new Error(`Invalid access override for step "${id}".`)
    if (value === 'read' && original.writes?.length)
      throw new Error(`Step "${id}" declares writes and cannot remove write capability.`)
    if (original.access !== value) overrides[id] = value
  }
  return Object.keys(overrides).length ? overrides : undefined
}

export function parsePlanReviewCapabilityOverrides(
  response: PlanReviewResponse,
  spec: PlanSpec | undefined,
  replanImpact?: PlanReplanParallelImpact
): Record<string, PlanStepCapability[]> | undefined {
  const parsed = readReviewOverrides(response, spec, 'plan_capability_overrides')
  if (!parsed || !spec) return undefined
  const locked = reviewLockedIds(replanImpact)
  const byId = new Map(spec.steps.map((step) => [step.id, step]))
  const overrides: Record<string, PlanStepCapability[]> = Object.create(null)
  for (const [id, value] of Object.entries(parsed)) {
    const original = byId.get(id)
    const capabilities = readCapabilityOverride(value)
    if (!original || isScientificAuditStep(original) || locked.has(id))
      throw new Error(`Step "${id}" is not editable.`)
    if (!capabilities)
      throw new Error(`Step "${id}" must use distinct capabilities including read.`)
    overrides[id] = capabilities
  }
  return Object.keys(overrides).length ? overrides : undefined
}

function recordPlanReviewDecision<StoredEvent>(
  target: PlanReviewTarget,
  reviewId: string,
  outcome: {
    decision: PlanReviewDecision
    note: string
    accessOverrides?: Record<string, PlanStepAccess>
    capabilityOverrides?: Record<string, PlanStepCapability[]>
    approvalRequested?: true
    reason?: PlanReviewDecidedEvent['reason']
  },
  deps: PlanReviewRequestDeps<StoredEvent>
): void {
  const { decision, note, accessOverrides, capabilityOverrides, approvalRequested, reason } =
    outcome
  if (decision === 'cancel') {
    deps.state.markInputCancelled(target.run.phiSessionId, reviewId)
  } else {
    deps.state.markInputAnswered(target.run.phiSessionId, reviewId)
  }
  const decided = deps.timeline.append(target.run.phiSessionId, {
    type: 'plan_review_decided',
    runId: target.run.runId,
    reviewId,
    decision,
    ...(note && decision === 'revise' ? { note } : {}),
    ...(decision === 'approve' && accessOverrides ? { accessOverrides } : {}),
    ...(decision === 'approve' && capabilityOverrides ? { capabilityOverrides } : {}),
    ...(decision === 'approve' && approvalRequested ? { approvalRequested: true } : {}),
    ...(reason ? { reason } : {})
  })
  deps.timeline.broadcast(target.run.phiSessionId, decided)
  deps.state.notifySessionChanged()
}

function planReviewRunIsCurrent<StoredEvent>(
  request: ValidPlanReviewRequest,
  target: PlanReviewTarget,
  context: PhiHostRequestContext | undefined,
  deps: PlanReviewRequestDeps<StoredEvent>
): boolean {
  const current = deps.runs.findByRuntimeSessionId(request.runtimeSessionId)
  return Boolean(
    !context?.signal?.aborted &&
    current &&
    !current.cancelled &&
    current.phiSessionId === target.run.phiSessionId &&
    current.runId === target.run.runId &&
    current.sessionGeneration === target.run.sessionGeneration &&
    current.projectId === target.run.projectId &&
    current.cwd === target.run.cwd &&
    (context?.remoteOriginAuthenticated !== true ||
      (context.originSessionId === request.runtimeSessionId &&
        context.agentRunId === target.run.runId &&
        typeof context.toolCallId === 'string' &&
        context.toolCallId.length > 0))
  )
}

export function createPlanReviewRequest<StoredEvent>(deps: PlanReviewRequestDeps<StoredEvent>): (
  params: unknown,
  context?: PhiHostRequestContext
) => Promise<{
  decision: PlanReviewDecision
  note?: string
  accessOverrides?: Record<string, PlanStepAccess>
  capabilityOverrides?: Record<string, PlanStepCapability[]>
}> {
  return async function handlePlanReviewRequest(params, context) {
    const request = readPlanReviewRequest(params, deps)
    if (request.steps && !request.steps.literatureReview?.verificationStatus) {
      const cited = await verifyPlanLiteratureCitations(request.steps)
      if (!cited.ok) {
        throw new Error(cited.errors.join('\n'))
      }
      request.steps = cited.spec
    }
    const target = resolvePlanReviewTarget(request, context, deps)
    if (!planReviewRunIsCurrent(request, target, context, deps)) {
      return { decision: 'cancel' }
    }
    const reviewId = deps.state.createId()
    submitPlanReview(request, target, reviewId, deps)
    const response = await deps.renderer.waitForResponse(
      {
        requestId: reviewId,
        questions: [],
        planReview: {
          title: request.title,
          content: request.content,
          planFilePath: request.planFilePath,
          ...(request.steps ? { steps: request.steps } : {}),
          ...(request.replanImpact ? { replanImpact: request.replanImpact } : {})
        },
        sessionId: target.run.phiSessionId,
        sessionPath: deps.sessions.sessionPath(target.run.phiSessionId),
        sessionGeneration: target.run.sessionGeneration,
        runId: target.run.runId,
        cwd: target.run.cwd,
        ...(target.project?.name ? { projectName: target.project.name } : {})
      },
      target.window,
      [context?.signal]
    )
    let decision = planReviewDecision(response)
    let note = planReviewNote(response)
    let accessOverrides: Record<string, PlanStepAccess> | undefined
    if (!planReviewRunIsCurrent(request, target, context, deps)) {
      recordPlanReviewDecision(
        target,
        reviewId,
        { decision: 'cancel', note: '', reason: 'review_expired' },
        deps
      )
      return { decision: 'cancel' }
    }
    let capabilityOverrides: Record<string, PlanStepCapability[]> | undefined
    if (decision === 'approve') {
      try {
        accessOverrides = parsePlanReviewAccessOverrides(
          response,
          request.steps,
          request.replanImpact
        )
        capabilityOverrides = parsePlanReviewCapabilityOverrides(
          response,
          request.steps,
          request.replanImpact
        )
        if (request.steps && (accessOverrides || capabilityOverrides)) {
          const validated = applyPlanCapabilityOverrides(
            request.steps,
            accessOverrides,
            capabilityOverrides,
            {
              projectRoot: target.run.cwd,
              ...(request.replanImpact ? { replanImpact: request.replanImpact } : {}),
              skipCapabilityRequirements: Boolean(request.replanRequestId)
            }
          )
          if (!validated.ok) throw new Error(validated.errors.join('; '))
        }
      } catch (error) {
        decision = 'revise'
        note =
          `Requested capability changes could not be approved: ${error instanceof Error ? error.message : String(error)}`.slice(
            0,
            2000
          )
      }
    }
    recordPlanReviewDecision(
      target,
      reviewId,
      {
        decision,
        note,
        ...(decision === 'approve' && accessOverrides ? { accessOverrides } : {}),
        ...(decision === 'approve' && capabilityOverrides ? { capabilityOverrides } : {}),
        ...(decision === 'approve' && request.steps ? { approvalRequested: true as const } : {})
      },
      deps
    )
    return {
      decision,
      ...(note && decision === 'revise' ? { note } : {}),
      ...(decision === 'approve' && accessOverrides ? { accessOverrides } : {}),
      ...(decision === 'approve' && capabilityOverrides ? { capabilityOverrides } : {})
    }
  }
}
