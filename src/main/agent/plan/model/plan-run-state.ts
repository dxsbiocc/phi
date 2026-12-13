import { isRecord } from '../../../../shared/guards'
import {
  PLAN_MAX_AGENT_RETRIES,
  PLAN_MAX_FAILURE_HISTORY,
  PLAN_MAX_REPLANS,
  PLAN_MAX_RETRY_GUIDANCE_BYTES,
  PLAN_RUN_PAUSE_REASONS,
  PLAN_RUN_STATUSES,
  PLAN_STEP_STATUSES,
  PLAN_SPEC_VERSION,
  type PlanRunEvent,
  type PlanRunPause,
  type PlanRunState,
  type PlanRunStatus,
  type PlanRunTransitionErrorCode,
  type PlanSpec,
  type PlanStep,
  type PlanStepPreviousAttempt,
  type PlanStepState,
  type PlanStepStatus
} from '../../../../shared/planRunTypes'
import {
  appendFailureHistory,
  normalizePlanStepReport,
  resolvePlanStepFailure,
  validatePlanStepReport
} from './failure-policy'
import { scientificStepEvidence } from './scientific-step-evidence'
import { truncateUtf8 } from './utf8-truncate'
import {
  readPlanSpecRoundFields,
  resolvePlanRoundMetadata,
  type PlanRoundMetadata
} from './plan-round-chain'
import { reviewPlanAgainstMethodIntents } from '../../engine/phi-extension'
import { validateHistoricalPlanSpec, validatePlanSpec } from './plan-spec'
import {
  knownUnsettledChild,
  modifiedLockedStep,
  readPlanRunOperationFields,
  sameStep
} from './approved-replacement'

export { analyzeReplanParallelImpact } from './approved-replacement'

export type { PlanRunEvent, PlanRunTransitionErrorCode } from '../../../../shared/planRunTypes'
export class PlanRunTransitionError extends Error {
  constructor(
    readonly code: PlanRunTransitionErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'PlanRunTransitionError'
  }
}
function transitionError(code: PlanRunTransitionErrorCode, message: string): never {
  throw new PlanRunTransitionError(code, message)
}
function cloneStep(step: PlanStep): PlanStep {
  return {
    ...step,
    dependsOn: [...step.dependsOn],
    ...(step.capabilities ? { capabilities: [...step.capabilities] } : {}),
    ...(step.writes ? { writes: [...step.writes] } : {}),
    ...(step.checks
      ? {
          checks: step.checks.map((check) =>
            check.kind === 'table_schema' && check.requiredColumns
              ? { ...check, requiredColumns: [...check.requiredColumns] }
              : { ...check }
          )
        }
      : {}),
    ...(step.inputContracts
      ? {
          inputContracts: step.inputContracts.map((contract) =>
            contract.requiredMatrixSemantics
              ? { ...contract, requiredMatrixSemantics: [...contract.requiredMatrixSemantics] }
              : { ...contract }
          )
        }
      : {}),
    ...(step.hypothesisIds ? { hypothesisIds: [...step.hypothesisIds] } : {}),
    ...(step.route
      ? {
          route: {
            ...step.route,
            capability: { ...step.route.capability }
          }
        }
      : {}),
    ...(step.guidanceSkills ? { guidanceSkills: [...step.guidanceSkills] } : {})
  }
}
function cloneSpec(spec: PlanSpec): PlanSpec {
  return {
    ...spec,
    ...(spec.deliverables !== undefined ? { deliverables: [...spec.deliverables] } : {}),
    ...(spec.literatureReview
      ? {
          literatureReview: {
            ...spec.literatureReview,
            ...(spec.literatureReview.databases
              ? { databases: [...spec.literatureReview.databases] }
              : {}),
            ...(spec.literatureReview.references
              ? { references: [...spec.literatureReview.references] }
              : {})
          }
        }
      : {}),
    ...(spec.hypotheses
      ? {
          hypotheses: spec.hypotheses.map((item) => ({
            ...item,
            ...(item.confounders ? { confounders: [...item.confounders] } : {})
          }))
        }
      : {}),
    ...(spec.auditDecision
      ? {
          auditDecision: {
            ...spec.auditDecision,
            ...(spec.auditDecision.afterStepIds
              ? { afterStepIds: [...spec.auditDecision.afterStepIds] }
              : {})
          }
        }
      : {}),
    ...(spec.methodIntents
      ? {
          methodIntents: spec.methodIntents.map((intent) => ({
            ...intent,
            target:
              intent.target.kind === 'methodology'
                ? {
                    ...intent.target,
                    ...(intent.target.conditions
                      ? { conditions: [...intent.target.conditions] }
                      : {})
                  }
                : { ...intent.target },
            ...(intent.scope
              ? {
                  scope: {
                    ...(intent.scope.stepIds ? { stepIds: [...intent.scope.stepIds] } : {}),
                    ...(intent.scope.inputPaths
                      ? { inputPaths: [...intent.scope.inputPaths] }
                      : {}),
                    ...(intent.scope.deliverables
                      ? { deliverables: [...intent.scope.deliverables] }
                      : {})
                  }
                }
              : {})
          }))
        }
      : {}),
    steps: spec.steps.map(cloneStep)
  }
}
function pendingStep(): PlanStepState {
  return { status: 'pending', attempts: 0 }
}
export function createPlanRunState(input: {
  id: string
  sessionId: string
  spec: PlanSpec
  now: string
  previousRuns?: readonly Pick<PlanRunState, 'id' | 'campaignId' | 'roundIndex'>[]
  roundMeta?: PlanRoundMetadata
}): PlanRunState {
  const spec = cloneSpec(input.spec)
  const roundMeta = input.roundMeta ?? resolvePlanRoundMetadata(spec, input.id, input.previousRuns)
  return {
    id: input.id,
    sessionId: input.sessionId,
    spec,
    ...roundMeta,
    status: 'running',
    steps: Object.fromEntries(spec.steps.map((step) => [step.id, pendingStep()])),
    replans: 0,
    createdAt: input.now,
    updatedAt: input.now
  }
}
function requireStep(state: PlanRunState, stepId: string): PlanStepState {
  const step = state.steps[stepId]
  if (!step) transitionError('STEP_NOT_FOUND', `Plan step "${stepId}" does not exist.`)
  return step
}
function requireStepStatus(stepId: string, step: PlanStepState, allowed: PlanStepStatus[]): void {
  if (!allowed.includes(step.status))
    transitionError(
      'INVALID_STEP_TRANSITION',
      `Plan step "${stepId}" cannot transition from ${step.status}.`
    )
}
function finishIfComplete(state: PlanRunState): PlanRunState {
  if (state.status === 'stopped' || state.approvedReplacement) return state
  const complete = Object.values(state.steps).every(
    (step) => step.status === 'done' || step.status === 'skipped'
  )
  return complete ? { ...state, status: 'completed', pause: undefined } : state
}
function settleRunStatus(state: PlanRunState): PlanRunState {
  if (state.approvedReplacement) return state
  const blocked =
    state.spec.steps.find(({ id }) => state.steps[id]?.status === 'unknown') ??
    state.spec.steps.find(({ id }) => {
      const status = state.steps[id]?.status
      return status === 'failed' || status === 'interrupted'
    })
  if (blocked) {
    const step = state.steps[blocked.id]!
    const reason =
      step.status === 'unknown'
        ? 'unknown'
        : step.status === 'interrupted'
          ? 'interrupted'
          : step.report?.missingInputs.length
            ? 'needs_input'
            : 'step_failed'
    return { ...state, status: 'paused', pause: { reason, stepId: blocked.id } }
  }
  if (state.pause?.reason === 'user') return state
  // A step problem supersedes a user pause; resolving it resumes instead of restoring that pause.
  return { ...state, status: 'running', pause: undefined }
}
function withStep(
  state: PlanRunState,
  stepId: string,
  step: PlanStepState,
  at: string
): PlanRunState {
  return { ...state, steps: { ...state.steps, [stepId]: step }, updatedAt: at }
}
function lastAliveAt(state: PlanRunState, step: PlanStepState, at: string): string {
  const upperMs = Date.parse(at)
  if (!Number.isFinite(upperMs)) return at
  const startedAt = step.startedAt
  const lowerMs = startedAt ? Date.parse(startedAt) : Number.NaN
  const candidate = step.lastSeenAt ?? state.updatedAt
  const candidateMs = Date.parse(candidate)
  const baseMs = Number.isFinite(candidateMs)
    ? candidateMs
    : Number.isFinite(lowerMs)
      ? lowerMs
      : upperMs
  const lowerBound = Number.isFinite(lowerMs) ? lowerMs : baseMs
  const clamped = Math.min(upperMs, Math.max(lowerBound, baseMs))
  if (Number.isFinite(candidateMs) && clamped === candidateMs) return candidate
  if (Number.isFinite(lowerMs) && clamped === lowerMs && startedAt) return startedAt
  return at
}
function reduceStepLaunched(
  state: PlanRunState,
  event: Extract<PlanRunEvent, { type: 'step_launched' }>
): PlanRunState {
  if (state.status !== 'running')
    transitionError('INVALID_RUN_STATUS', 'Steps can launch only while running.')
  const current = requireStep(state, event.stepId)
  requireStepStatus(event.stepId, current, ['pending', 'launching'])
  const next: PlanStepState = {
    status: 'running',
    attempts: current.status === 'launching' ? current.attempts : current.attempts + 1,
    ...(current.requestId ? { requestId: current.requestId } : {}),
    ...(current.previousAttempt ? { previousAttempt: current.previousAttempt } : {}),
    ...(current.failureHistory?.length ? { failureHistory: current.failureHistory } : {}),
    ...(current.agentRetries ? { agentRetries: current.agentRetries } : {}),
    agentRunId: event.agentRunId,
    startedAt: current.status === 'launching' && current.startedAt ? current.startedAt : event.at
  }
  return withStep(state, event.stepId, next, event.at)
}
function reduceLaunchRequested(
  state: PlanRunState,
  event: Extract<PlanRunEvent, { type: 'step_launch_requested' }>
): PlanRunState {
  if (state.status !== 'running')
    transitionError('INVALID_RUN_STATUS', 'Steps can launch only while running.')
  const current = requireStep(state, event.stepId)
  requireStepStatus(event.stepId, current, ['pending'])
  if (!event.requestId) transitionError('INVALID_STEP_TRANSITION', 'Launch request ID is required.')
  return withStep(
    state,
    event.stepId,
    {
      status: 'launching',
      attempts: current.attempts + 1,
      requestId: event.requestId,
      ...(current.previousAttempt ? { previousAttempt: current.previousAttempt } : {}),
      ...(current.failureHistory?.length ? { failureHistory: current.failureHistory } : {}),
      ...(current.agentRetries ? { agentRetries: current.agentRetries } : {}),
      startedAt: event.at
    },
    event.at
  )
}
function reduceLaunchUnknown(
  state: PlanRunState,
  event: Extract<PlanRunEvent, { type: 'step_launch_unknown' }>
): PlanRunState {
  const current = requireStep(state, event.stepId)
  requireStepStatus(event.stepId, current, ['launching', 'running'])
  if (!current.requestId || current.requestId !== event.requestId)
    transitionError('INVALID_STEP_TRANSITION', 'Launch request ID does not match.')
  return withStep(
    state,
    event.stepId,
    { ...current, status: 'unknown', lastSeenAt: event.at },
    event.at
  )
}
function reduceLaunchQuiescent(
  state: PlanRunState,
  event: Extract<PlanRunEvent, { type: 'step_launch_quiescent' }>
): PlanRunState {
  const current = requireStep(state, event.stepId)
  requireStepStatus(event.stepId, current, ['unknown'])
  if (!current.requestId || current.requestId !== event.requestId)
    transitionError('INVALID_STEP_TRANSITION', 'Launch request ID does not match.')
  // The release happens after restart, so the event time is not when the step died.
  const finishedAt = lastAliveAt(state, current, event.at)
  return withStep(
    state,
    event.stepId,
    { ...current, status: 'interrupted', finishedAt, lastSeenAt: finishedAt },
    event.at
  )
}
function reduceStepInterrupted(
  state: PlanRunState,
  event: Extract<PlanRunEvent, { type: 'step_interrupted' }>
): PlanRunState {
  const current = requireStep(state, event.stepId)
  requireStepStatus(event.stepId, current, ['running', 'launching'])
  // At quit, the event time is the last moment the step was alive; a recorded
  // last-seen timestamp wins when it exists.
  const finishedAt = current.lastSeenAt ? lastAliveAt(state, current, event.at) : event.at
  return withStep(
    state,
    event.stepId,
    { ...current, status: 'interrupted', finishedAt, lastSeenAt: finishedAt },
    event.at
  )
}
function reduceStepSucceeded(
  state: PlanRunState,
  event: Extract<PlanRunEvent, { type: 'step_succeeded' }>
): PlanRunState {
  const current = requireStep(state, event.stepId)
  requireStepStatus(event.stepId, current, ['running'])
  const next: PlanStepState = {
    ...current,
    status: 'done',
    report: normalizePlanStepReport(event.report),
    error: undefined,
    previousAttempt: undefined,
    failureHistory: undefined,
    agentRetries: undefined,
    finishedAt: event.at
  }
  return withStep(state, event.stepId, next, event.at)
}
function reduceFailure(
  state: PlanRunState,
  event: Extract<PlanRunEvent, { type: 'step_failed' | 'step_needs_input' }>
): PlanRunState {
  const current = requireStep(state, event.stepId)
  requireStepStatus(event.stepId, current, ['running'])
  const error = event.type === 'step_failed' ? event.error : undefined
  const next = resolvePlanStepFailure({
    current,
    ...(event.report ? { report: event.report } : {}),
    ...(error ? { error } : {}),
    at: event.at,
    needsInput: event.type === 'step_needs_input'
  })
  return withStep(state, event.stepId, next, event.at)
}
function reducePreflightBlocked(
  state: PlanRunState,
  event: Extract<PlanRunEvent, { type: 'step_preflight_blocked' }>
): PlanRunState {
  const current = requireStep(state, event.stepId)
  requireStepStatus(event.stepId, current, ['pending'])
  const report = event.report ? normalizePlanStepReport(event.report) : undefined
  const failureEntry: PlanStepPreviousAttempt | undefined =
    report || event.error
      ? {
          attempt: current.attempts,
          ...(report ? { report } : {}),
          ...(event.error ? { error: event.error } : {})
        }
      : undefined
  const failureHistory = appendFailureHistory(current.failureHistory, failureEntry)
  const nextStep: PlanStepState = {
    ...current,
    status: 'failed',
    ...(report ? { report } : {}),
    ...(event.error ? { error: event.error } : {}),
    ...(failureEntry ? { previousAttempt: failureEntry } : {}),
    ...(failureHistory ? { failureHistory } : {}),
    finishedAt: event.at
  }
  return {
    ...withStep(state, event.stepId, nextStep, event.at),
    status: 'paused',
    pause: { reason: event.reason, stepId: event.stepId }
  }
}
function reducePause(state: PlanRunState, at: string): PlanRunState {
  if (state.status !== 'running')
    transitionError('INVALID_RUN_STATUS', 'Only a running plan can be paused.')
  return { ...state, status: 'paused', pause: { reason: 'user' }, updatedAt: at }
}
function reduceResume(state: PlanRunState, at: string): PlanRunState {
  if (state.status !== 'paused' || state.pause?.reason !== 'user')
    transitionError('INVALID_RUN_STATUS', 'Only a user-paused plan can be resumed.')
  return { ...state, status: 'running', pause: undefined, updatedAt: at }
}
function requireNoUnknownLaunch(state: PlanRunState): void {
  if (Object.values(state.steps).some((step) => step.status === 'unknown')) {
    transitionError(
      'INVALID_STEP_TRANSITION',
      'An unknown remote launch must be reconciled before changing plan steps.'
    )
  }
}
function normalizeRetryGuidance(guidance: string | undefined): string | undefined {
  if (typeof guidance !== 'string') return undefined
  const trimmed = guidance.trim()
  if (!trimmed) return undefined
  return truncateUtf8(trimmed, PLAN_MAX_RETRY_GUIDANCE_BYTES)
}
function buildPreviousAttemptForRetry(
  current: PlanStepState,
  guidance?: string
): PlanStepPreviousAttempt | undefined {
  const normalizedGuidance = normalizeRetryGuidance(guidance)
  const report = current.report ?? current.previousAttempt?.report
  const error =
    current.error ??
    current.previousAttempt?.error ??
    (current.status === 'interrupted'
      ? 'The previous attempt was interrupted before completion.'
      : undefined)
  if (!report && !error && !normalizedGuidance) return undefined
  return {
    attempt: current.attempts,
    ...(report ? { report } : {}),
    ...(error ? { error } : {}),
    ...(normalizedGuidance ? { guidance: normalizedGuidance } : {})
  }
}
function reduceRetry(
  state: PlanRunState,
  stepId: string,
  at: string,
  guidance?: string,
  source: 'user' | 'agent' = 'user'
): PlanRunState {
  if (state.status !== 'paused')
    transitionError('INVALID_RUN_STATUS', 'A step can retry only while paused.')
  requireNoUnknownLaunch(state)
  const current = requireStep(state, stepId)
  requireStepStatus(stepId, current, ['failed', 'interrupted'])
  if (source === 'agent') {
    if (state.pause?.reason !== 'step_failed' && state.pause?.reason !== 'interrupted') {
      transitionError(
        'INVALID_STEP_TRANSITION',
        `Main agent cannot retry a step paused for "${state.pause?.reason ?? 'unknown'}".`
      )
    }
    if ((current.agentRetries ?? 0) >= PLAN_MAX_AGENT_RETRIES) {
      transitionError(
        'INVALID_STEP_TRANSITION',
        `Main agent retry limit (${PLAN_MAX_AGENT_RETRIES}) reached for step "${stepId}"; report to the user.`
      )
    }
    if (current.report?.status === 'blocked' || current.report?.status === 'not_found') {
      transitionError(
        'INVALID_STEP_TRANSITION',
        'Deterministically blocked steps require a changed plan or explicit user retry.'
      )
    }
  }
  const previousAttempt = buildPreviousAttemptForRetry(current, guidance)
  const failureHistory = appendFailureHistory(current.failureHistory, previousAttempt)
  const nextAgentRetries = source === 'agent' ? (current.agentRetries ?? 0) + 1 : 0
  const next: PlanStepState = {
    status: 'pending',
    attempts: current.attempts,
    ...(previousAttempt ? { previousAttempt } : {}),
    ...(failureHistory ? { failureHistory } : {}),
    ...(nextAgentRetries > 0 ? { agentRetries: nextAgentRetries } : {})
  }
  return withStep(state, stepId, next, at)
}
function reduceSkip(state: PlanRunState, stepId: string, at: string): PlanRunState {
  requireNoUnknownLaunch(state)
  const current = requireStep(state, stepId)
  requireStepStatus(stepId, current, ['pending', 'failed', 'interrupted'])
  const next: PlanStepState = { ...current, status: 'skipped', finishedAt: at }
  return withStep(state, stepId, next, at)
}
function reduceStop(state: PlanRunState, at: string): PlanRunState {
  if (
    Object.values(state.steps).some(
      (step) =>
        step.status === 'unknown' ||
        step.status === 'launching' ||
        (state.spec.version !== PLAN_SPEC_VERSION && step.status === 'running')
    )
  ) {
    transitionError('INVALID_STEP_TRANSITION', 'An unresolved launch cannot be stopped safely.')
  }
  const steps = Object.fromEntries<PlanStepState>(
    Object.entries(state.steps).map<[string, PlanStepState]>(([id, step]) => [
      id,
      step.status === 'running' ? { ...step, status: 'cancelled', finishedAt: at } : step
    ])
  )
  const stopped: PlanRunState = {
    ...state,
    status: 'stopped',
    steps,
    pause: undefined,
    updatedAt: at
  }
  delete stopped.stopRequested
  delete stopped.approvedReplacement
  return stopped
}

function reduceRequestedStop(
  state: PlanRunState,
  event: Extract<PlanRunEvent, { type: 'step_stop_confirmed' }>
): PlanRunState {
  const current = requireStep(state, event.stepId)
  requireStepStatus(event.stepId, current, ['running', 'unknown'])
  if (current.agentRunId !== event.agentRunId)
    transitionError('INVALID_STEP_TRANSITION', 'Stop confirmation does not match the active child.')
  const next = withStep(
    state,
    event.stepId,
    { ...current, status: 'cancelled', finishedAt: event.at },
    event.at
  )
  const remaining = state.spec.steps.find(({ id }) => knownUnsettledChild(next.steps[id]))
  return remaining
    ? { ...next, pause: { reason: 'unknown', stepId: remaining.id } }
    : reduceStop(next, event.at)
}

function requestedStopTransition(state: PlanRunState, event: PlanRunEvent): PlanRunState {
  if (state.stopRequested) {
    if (event.type === 'step_stop_confirmed') return reduceRequestedStop(state, event)
    if (event.type === 'recover_after_restart' || event.type === 'stop_requested') return state
    transitionError('INVALID_RUN_STATUS', 'Wait for the active plan children to stop.')
  }
  if (event.type !== 'stop_requested') {
    transitionError('INVALID_RUN_STATUS', 'The plan has no pending stop request.')
  }
  const active = state.spec.steps.find(({ id }) => knownUnsettledChild(state.steps[id]))
  const next: PlanRunState = active
    ? {
        ...state,
        status: 'paused',
        stopRequested: true,
        pause: { reason: 'unknown', stepId: active.id },
        updatedAt: event.at
      }
    : reduceStop(state, event.at)
  delete next.approvedReplacement
  return next
}
function validateReplacement(state: PlanRunState, spec: PlanSpec): PlanSpec {
  // Omitting deliverables or methodIntents during a replan does not silently discard
  // the approved constraints; the user can approve an explicit replacement.
  let replacement =
    spec.deliverables === undefined && state.spec.deliverables !== undefined
      ? { ...spec, deliverables: state.spec.deliverables }
      : spec
  if (replacement.methodIntents === undefined && state.spec.methodIntents !== undefined) {
    replacement = { ...replacement, methodIntents: state.spec.methodIntents }
  }
  const result = validatePlanSpec(replacement)
  if (!result.ok) {
    throw new PlanRunTransitionError('INVALID_REPLACEMENT', result.errors.join(' '))
  }
  if (result.spec.goal !== state.spec.goal) {
    throw new PlanRunTransitionError('INVALID_REPLACEMENT', 'Replacement cannot change plan goal.')
  }
  if (state.spec.researchQuestion !== result.spec.researchQuestion) {
    throw new PlanRunTransitionError(
      'INVALID_REPLACEMENT',
      'Replacement cannot change the approved research question.'
    )
  }
  const locked = modifiedLockedStep(state, result.spec)
  if (locked) {
    throw new PlanRunTransitionError(
      'INVALID_REPLACEMENT',
      `Replacement cannot modify started step "${locked.id}".`
    )
  }
  // Method constraints (required / forbidden) must be preserved across replan
  // and cannot be silently dropped, downgraded, mutated, or violated.
  const prevHardIntents = (state.spec.methodIntents ?? []).filter(
    (intent) => intent.mode === 'required' || intent.mode === 'forbidden'
  )
  if (prevHardIntents.length > 0) {
    const nextById = new Map((result.spec.methodIntents ?? []).map((i) => [i.id, i]))
    for (const prev of prevHardIntents) {
      const next = nextById.get(prev.id)
      if (!next) {
        throw new PlanRunTransitionError(
          'INVALID_REPLACEMENT',
          `Replacement cannot drop approved method intent "${prev.id}".`
        )
      }
      if (next.mode !== prev.mode) {
        throw new PlanRunTransitionError(
          'INVALID_REPLACEMENT',
          `Replacement cannot change mode of approved method intent "${prev.id}" (${prev.mode} -> ${next.mode}).`
        )
      }
      if (JSON.stringify(next.target) !== JSON.stringify(prev.target)) {
        throw new PlanRunTransitionError(
          'INVALID_REPLACEMENT',
          `Replacement cannot alter target of approved method intent "${prev.id}".`
        )
      }
      const nextInputs = new Set(next.scope?.inputPaths ?? [])
      for (const p of prev.scope?.inputPaths ?? []) {
        if (!nextInputs.has(p)) {
          throw new PlanRunTransitionError(
            'INVALID_REPLACEMENT',
            `Replacement cannot drop required input "${p}" from method intent "${prev.id}".`
          )
        }
      }
      const nextDeliv = new Set(next.scope?.deliverables ?? [])
      for (const d of prev.scope?.deliverables ?? []) {
        if (!nextDeliv.has(d)) {
          throw new PlanRunTransitionError(
            'INVALID_REPLACEMENT',
            `Replacement cannot drop required deliverable "${d}" from method intent "${prev.id}".`
          )
        }
      }
    }
  }
  const effectiveIntents = result.spec.methodIntents ?? []
  if (effectiveIntents.length > 0) {
    const review = reviewPlanAgainstMethodIntents({
      spec: result.spec,
      intents: effectiveIntents
    })
    if (!review.ok) {
      throw new PlanRunTransitionError(
        'INVALID_REPLACEMENT',
        review.blockingConflicts.map((c) => c.message).join(' ')
      )
    }
  }
  return result.spec
}
function nextStepStateForReplacement(
  existing: PlanStepState | undefined,
  prevStep: PlanStep | undefined,
  nextStep: PlanStep,
  at: string
): PlanStepState {
  if (!existing || (existing.attempts === 0 && existing.status === 'pending')) {
    return pendingStep()
  }
  if (existing.status === 'running') {
    return prevStep && sameStep(prevStep, nextStep) ? existing : pendingStep()
  }
  return existing.status === 'failed' || existing.status === 'interrupted'
    ? { ...existing, status: 'skipped', finishedAt: at }
    : existing
}
function reduceReplacement(state: PlanRunState, spec: PlanSpec, at: string): PlanRunState {
  if (state.status !== 'paused') {
    throw new PlanRunTransitionError(
      'INVALID_RUN_STATUS',
      'Remaining steps can be replaced only while paused.'
    )
  }
  if (state.replans >= PLAN_MAX_REPLANS) {
    throw new PlanRunTransitionError('REPLAN_LIMIT_REACHED', 'Plan replan limit has been reached.')
  }
  const stepStates = Object.values(state.steps)
  if (state.approvedReplacement && stepStates.some((step) => step.status === 'running')) {
    transitionError('INVALID_REPLACEMENT', 'Wait for the original plan children to finish.')
  }
  if (stepStates.some((step) => step.status === 'unknown')) {
    throw new PlanRunTransitionError(
      'INVALID_REPLACEMENT',
      'An unknown remote launch must be reconciled before replanning.'
    )
  }
  if (stepStates.some((step) => step.status === 'launching')) {
    throw new PlanRunTransitionError(
      'INVALID_REPLACEMENT',
      'An in-flight step launch must settle before replanning.'
    )
  }
  const nextSpec = validateReplacement(state, state.approvedReplacement?.spec ?? spec)
  const affected = new Set(state.approvedReplacement?.affectedStepIds)
  const previousSteps = new Map(state.spec.steps.map((step) => [step.id, step]))
  const steps = Object.fromEntries<PlanStepState>(
    nextSpec.steps.map<[string, PlanStepState]>((step) => [
      step.id,
      affected.has(step.id)
        ? pendingStep()
        : nextStepStateForReplacement(state.steps[step.id], previousSteps.get(step.id), step, at)
    ])
  )
  const next = {
    ...state,
    spec: nextSpec,
    steps,
    replans: state.replans + 1,
    updatedAt: at
  }
  delete next.approvedReplacement
  return next
}

function reduceReplacementConfirmation(
  state: PlanRunState,
  event: Extract<PlanRunEvent, { type: 'replacement_requested' | 'replacement_child_confirmed' }>
): PlanRunState {
  if (event.type === 'replacement_requested') {
    if (state.approvedReplacement)
      transitionError('INVALID_RUN_STATUS', 'An approved replacement is already waiting.')
    return {
      ...state,
      approvedReplacement: { spec: event.spec, affectedStepIds: event.affectedStepIds },
      updatedAt: event.at
    }
  }
  const step = requireStep(state, event.stepId)
  requireStepStatus(event.stepId, step, ['running'])
  if (
    !state.approvedReplacement?.affectedStepIds.includes(event.stepId) ||
    step.agentRunId !== event.agentRunId
  )
    transitionError(
      'INVALID_STEP_TRANSITION',
      'Replacement confirmation does not match the active child.'
    )
  return withStep(
    state,
    event.stepId,
    { ...step, status: 'cancelled', finishedAt: event.at },
    event.at
  )
}

function reduceRecovery(state: PlanRunState, at: string): PlanRunState {
  if (state.approvedReplacement) return state
  const steps = { ...state.steps }
  for (const [id, step] of Object.entries(state.steps)) {
    if (step.status === 'unknown') {
      steps[id] = { ...step, lastSeenAt: lastAliveAt(state, step, at) }
      continue
    }
    if (step.status !== 'running' && step.status !== 'launching') continue
    const lastAlive = lastAliveAt(state, step, at)
    steps[id] = step.requestId
      ? { ...step, status: 'unknown', lastSeenAt: lastAlive }
      : { ...step, status: 'interrupted', finishedAt: lastAlive, lastSeenAt: lastAlive }
  }
  // Recovery itself is a new durable update, but it does not make the step live longer.
  return { ...state, steps, updatedAt: at }
}
type LaunchEvent = Extract<
  PlanRunEvent,
  { type: 'step_launch_requested' | 'step_launch_unknown' | 'step_launch_quiescent' }
>
function isLaunchEvent(event: PlanRunEvent): event is LaunchEvent {
  return (
    event.type === 'step_launch_requested' ||
    event.type === 'step_launch_unknown' ||
    event.type === 'step_launch_quiescent'
  )
}
function reduceLaunchEvent(state: PlanRunState, event: LaunchEvent): PlanRunState {
  switch (event.type) {
    case 'step_launch_requested':
      return reduceLaunchRequested(state, event)
    case 'step_launch_unknown':
      return reduceLaunchUnknown(state, event)
    case 'step_launch_quiescent':
      return reduceLaunchQuiescent(state, event)
  }
}
export function reducePlanRun(state: PlanRunState, event: PlanRunEvent): PlanRunState {
  if (state.status === 'completed' || state.status === 'stopped') {
    throw new PlanRunTransitionError('RUN_FINISHED', `Plan run is already ${state.status}.`)
  }
  if (
    state.spec.version !== PLAN_SPEC_VERSION &&
    event.type !== 'stop' &&
    event.type !== 'recover_after_restart' &&
    event.type !== 'step_launch_quiescent'
  ) {
    transitionError(
      'INVALID_RUN_STATUS',
      'Legacy plans are read-only. Stop this plan after reconciling active launches, then start a new plan.'
    )
  }
  if (state.spec.version !== PLAN_SPEC_VERSION && event.type === 'recover_after_restart') {
    // Use existing recovery and pause states while retaining the unfinished
    // plan until the user stops it. Never emit synthetic completion or resume.
    const recovered = reduceRecovery(state, event.at)
    return settleRunStatus({
      ...recovered,
      status: 'paused',
      pause: { reason: 'user' }
    })
  }
  if (
    state.stopRequested ||
    event.type === 'stop_requested' ||
    event.type === 'step_stop_confirmed'
  )
    return requestedStopTransition(state, event)
  if (event.type === 'replacement_requested' || event.type === 'replacement_child_confirmed')
    return reduceReplacementConfirmation(state, event)
  if (isLaunchEvent(event))
    return finishIfComplete(settleRunStatus(reduceLaunchEvent(state, event)))
  let next: PlanRunState
  switch (event.type) {
    case 'step_launched':
      next = reduceStepLaunched(state, event)
      break
    case 'step_interrupted':
      next = reduceStepInterrupted(state, event)
      break
    case 'step_succeeded':
      next = reduceStepSucceeded(state, event)
      break
    case 'step_failed':
      next = reduceFailure(state, event)
      break
    case 'step_needs_input':
      next = reduceFailure(state, event)
      break
    case 'step_preflight_blocked':
      return reducePreflightBlocked(state, event)
    case 'pause':
      next = reducePause(state, event.at)
      break
    case 'resume':
      next = reduceResume(state, event.at)
      break
    case 'retry_step':
      next = reduceRetry(state, event.stepId, event.at, event.guidance, event.source)
      break
    case 'skip_step':
      next = reduceSkip(state, event.stepId, event.at)
      break
    case 'stop':
      return reduceStop(state, event.at)
    case 'replace_remaining_steps':
      next = reduceReplacement(state, event.spec, event.at)
      break
    case 'recover_after_restart':
      next = reduceRecovery(state, event.at)
  }
  return finishIfComplete(settleRunStatus(next))
}
function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value))
}
function optionalString(record: Record<string, unknown>, key: string): string | undefined | null {
  if (!(key in record)) return undefined
  return typeof record[key] === 'string' && record[key].length > 0 ? record[key] : null
}
function validStepFields(fields: Array<string | null | undefined>): boolean {
  if (fields.includes(null)) return false
  return fields.slice(2).every((value) => value === undefined || validTimestamp(value))
}
function parsePreviousAttempt(
  value: unknown,
  researchQuestion?: string
): PlanStepPreviousAttempt | null | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) return null
  if (!Number.isInteger(value.attempt) || (value.attempt as number) < 0) return null
  const sanitized = researchQuestion
    ? {
        ...value,
        ...scientificStepEvidence({ report: value.report, error: value.error }, researchQuestion)
      }
    : value
  const error = optionalString(sanitized, 'error')
  const guidance = optionalString(sanitized, 'guidance')
  if (error === null || guidance === null) return null
  const report = 'report' in sanitized ? validatePlanStepReport(sanitized.report) : undefined
  if (report === null) return null
  return {
    attempt: value.attempt as number,
    ...(report ? { report } : {}),
    ...(error ? { error } : {}),
    ...(guidance ? { guidance: truncateUtf8(guidance, PLAN_MAX_RETRY_GUIDANCE_BYTES) } : {})
  }
}
function parseFailureHistory(
  value: unknown,
  researchQuestion?: string
): PlanStepPreviousAttempt[] | null | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > PLAN_MAX_FAILURE_HISTORY) return null
  const out: PlanStepPreviousAttempt[] = []
  for (const item of value) {
    const parsed = parsePreviousAttempt(item, researchQuestion)
    if (!parsed) return null
    out.push(parsed)
  }
  return out.length > 0 ? out : undefined
}
type ParsedStepFields = Pick<
  PlanStepState,
  | 'agentRunId'
  | 'requestId'
  | 'report'
  | 'error'
  | 'previousAttempt'
  | 'failureHistory'
  | 'agentRetries'
  | 'startedAt'
  | 'finishedAt'
  | 'lastSeenAt'
>
function parseStepFields(
  value: Record<string, unknown>,
  researchQuestion?: string
): ParsedStepFields | null {
  const agentRunId = optionalString(value, 'agentRunId')
  const requestId = optionalString(value, 'requestId')
  const error = optionalString(value, 'error')
  const startedAt = optionalString(value, 'startedAt')
  const finishedAt = optionalString(value, 'finishedAt')
  const lastSeenAt = optionalString(value, 'lastSeenAt')
  if (
    !validStepFields([agentRunId, error, startedAt, finishedAt, lastSeenAt]) ||
    requestId === null
  )
    return null
  const report = 'report' in value ? validatePlanStepReport(value.report) : undefined
  if (report === null) return null
  const previousAttempt = parsePreviousAttempt(value.previousAttempt, researchQuestion)
  if (previousAttempt === null) return null
  const failureHistory = parseFailureHistory(value.failureHistory, researchQuestion)
  if (failureHistory === null) return null
  const agentRetries =
    value.agentRetries === undefined
      ? undefined
      : Number.isInteger(value.agentRetries) && (value.agentRetries as number) >= 0
        ? (value.agentRetries as number)
        : null
  if (agentRetries === null) return null
  return {
    ...(agentRunId ? { agentRunId } : {}),
    ...(requestId ? { requestId } : {}),
    ...(report ? { report } : {}),
    ...(error ? { error } : {}),
    ...(previousAttempt ? { previousAttempt } : {}),
    ...(failureHistory ? { failureHistory } : {}),
    ...(agentRetries !== undefined && agentRetries > 0 ? { agentRetries } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(lastSeenAt ? { lastSeenAt } : {})
  }
}
function parseStepState(value: unknown, researchQuestion?: string): PlanStepState | null {
  if (!isRecord(value) || !PLAN_STEP_STATUSES.includes(value.status as PlanStepStatus)) return null
  if (!Number.isInteger(value.attempts) || (value.attempts as number) < 0) return null
  const fields = parseStepFields(
    researchQuestion
      ? {
          ...value,
          ...scientificStepEvidence({ report: value.report, error: value.error }, researchQuestion)
        }
      : value,
    researchQuestion
  )
  if (!fields) return null
  const unresolved = value.status === 'launching' || value.status === 'unknown'
  if (unresolved && (!fields.requestId || value.attempts === 0)) return null
  if (value.status === 'pending' && fields.requestId) return null
  return { status: value.status as PlanStepStatus, attempts: value.attempts as number, ...fields }
}
function parsePause(value: unknown): PlanRunPause | null {
  if (!isRecord(value)) return null
  if (!PLAN_RUN_PAUSE_REASONS.includes(value.reason as PlanRunPause['reason'])) return null
  const stepId = optionalString(value, 'stepId')
  if (stepId === null) return null
  return { reason: value.reason as PlanRunPause['reason'], ...(stepId ? { stepId } : {}) }
}
function validRunHeader(value: Record<string, unknown>): boolean {
  if (typeof value.id !== 'string' || typeof value.sessionId !== 'string') return false
  if (!value.id || !value.sessionId || !PLAN_RUN_STATUSES.includes(value.status as PlanRunStatus))
    return false
  if (!validTimestamp(value.createdAt) || !validTimestamp(value.updatedAt)) return false
  return (
    Number.isInteger(value.replans) &&
    (value.replans as number) >= 0 &&
    (value.replans as number) <= PLAN_MAX_REPLANS
  )
}
function parseRunSteps(
  value: unknown,
  ids: string[],
  researchQuestion?: string
): Record<string, PlanStepState> | null {
  if (!isRecord(value)) return null
  const keys = Object.keys(value)
  if (keys.length !== ids.length || keys.some((id) => !ids.includes(id))) return null
  const entries = ids.map((id) => [id, parseStepState(value[id], researchQuestion)] as const)
  if (entries.some(([, step]) => !step)) return null
  return Object.fromEntries(entries) as Record<string, PlanStepState>
}
function validTerminalSteps(status: PlanRunStatus, steps: Record<string, PlanStepState>): boolean {
  if (status === 'completed')
    return Object.values(steps).every((step) => step.status === 'done' || step.status === 'skipped')
  if (status === 'stopped')
    return Object.values(steps).every(
      (step) => !['running', 'launching', 'unknown'].includes(step.status)
    )
  return true
}

export function validatePlanRunState(value: unknown): PlanRunState | null {
  if (!isRecord(value) || !validRunHeader(value)) return null
  const roundErrors: string[] = []
  const roundFields = readPlanSpecRoundFields(value, roundErrors)
  if (roundErrors.length > 0) return null
  // V1 can be decoded for read/stop/reconciliation, never executed.
  const spec = validateHistoricalPlanSpec(value.spec)
  if (!spec.ok) return null
  const steps = parseRunSteps(
    value.steps,
    spec.spec.steps.map((step) => step.id),
    spec.spec.researchQuestion
  )
  if (!steps) return null
  const pause = value.pause === undefined ? undefined : parsePause(value.pause)
  if (pause === null || (value.status === 'paused') !== Boolean(pause)) return null
  if (!validTerminalSteps(value.status as PlanRunStatus, steps)) return null
  const operation = readPlanRunOperationFields(value, pause, steps)
  if (!operation) return null
  return {
    id: value.id as string,
    sessionId: value.sessionId as string,
    spec: spec.spec,
    ...roundFields,
    status: value.status as PlanRunStatus,
    steps,
    ...(pause ? { pause } : {}),
    ...operation,
    replans: value.replans as number,
    createdAt: value.createdAt as string,
    updatedAt: value.updatedAt as string
  }
}
