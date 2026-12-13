import { isAbsolute } from 'node:path'
import { verifyDeliverableDigest } from './file-watermark'
import type {
  PlanCapabilityRef,
  PlanMethodIntent,
  PlanRunState,
  PlanStep,
  PlanStepReportSummary
} from '../../../../shared/planRunTypes'
import {
  capabilityRefsMatch,
  negotiateMethodConstraintProtocol,
  verifyMethodConstraintsForCompletion,
  type ExecutionEvidenceRecord
} from '../../engine/phi-extension'
import {
  assessPlanAuditRisk,
  assessRuntimeAuditEscalation,
  detectHighRiskRuntimeClaim
} from '../model/plan-audit-step'
import { planStepAgent } from '../model/plan-step-agent'
import type { PlanRunEvent } from '../model/plan-run-state'
import type { PlanExecutorDependencies } from './plan-executor-contract'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function hasCoveringSpecRequiredIntent(
  specIntents: readonly PlanMethodIntent[],
  step: PlanStep,
  totalSteps: number
): boolean {
  if (step.route?.selection !== 'required') return false
  return specIntents.some((intent) => {
    if (intent.mode !== 'required' || intent.target.kind === 'methodology') return false
    const scoped = intent.scope?.stepIds
    const coversThisStepSpecifically =
      scoped && scoped.length > 0 ? scoped.length === 1 && scoped[0] === step.id : totalSteps === 1
    if (!coversThisStepSpecifically) return false
    return capabilityRefsMatch(intent.target as PlanCapabilityRef, step.route!.capability, 'strict')
  })
}

export function collectStepMethodIntents(state: PlanRunState, step: PlanStep): PlanMethodIntent[] {
  const specIntents = state.spec.methodIntents ?? []
  const fromSpec = specIntents.filter((intent) => {
    const scopedSteps = intent.scope?.stepIds
    if (scopedSteps && scopedSteps.length > 0) {
      if (intent.mode === 'forbidden') return scopedSteps.includes(step.id)
      // Multi-step scoped required intents (scope.stepIds.length > 1) are evaluated
      // across the union of scope.stepIds once the last step in that scope finishes.
      return scopedSteps.length === 1 && scopedSteps[0] === step.id
    }
    if (intent.mode === 'forbidden') return true
    return state.spec.steps.length === 1
  })
  if (
    step.route?.selection !== 'required' ||
    hasCoveringSpecRequiredIntent(specIntents, step, state.spec.steps.length)
  ) {
    return fromSpec
  }
  return [
    ...fromSpec,
    {
      id: `step-route:${step.id}`,
      mode: 'required' as const,
      target: step.route.capability,
      scope: { stepIds: [step.id] },
      source: 'approved_plan' as const,
      sourceRef: `step:${step.id}`
    }
  ]
}

export function collectRunMethodIntents(state: PlanRunState): PlanMethodIntent[] {
  const specIntents = state.spec.methodIntents ?? []
  const synthetic = state.spec.steps.flatMap((step): PlanMethodIntent[] => {
    if (
      step.route?.selection !== 'required' ||
      hasCoveringSpecRequiredIntent(specIntents, step, state.spec.steps.length)
    ) {
      return []
    }
    return [
      {
        id: `step-route:${step.id}`,
        mode: 'required',
        target: step.route.capability,
        scope: { stepIds: [step.id] },
        source: 'approved_plan',
        sourceRef: `step:${step.id}`
      }
    ]
  })
  return [...specIntents, ...synthetic]
}

function isEnforcedIntent(intent: PlanMethodIntent): boolean {
  return intent.mode === 'required' || intent.mode === 'forbidden'
}

export function assertTargetKernelSupportsPlanConstraints(
  spec: PlanRunState['spec'],
  sessionId: string,
  deps: Pick<PlanExecutorDependencies, 'readTargetKernelCapabilities'>
): void {
  const capabilities = deps.readTargetKernelCapabilities?.(sessionId)
  if (!capabilities) return
  const negotiated = negotiateMethodConstraintProtocol(spec, capabilities)
  if (!negotiated.ok) {
    throw new Error(negotiated.error ?? 'Target Kernel does not support V2 method constraints.')
  }
}

function checkRuntimeAuditEscalationOnCompletion(input: {
  state: PlanRunState
  completingStepId?: string
  completingReport?: PlanStepReportSummary
  skippingStepId?: string
}): string | undefined {
  const { state, completingStepId, completingReport, skippingStepId } = input
  const risk = assessPlanAuditRisk(state.spec)
  const nonAuditStepIds = state.spec.steps
    .filter((s) => planStepAgent(s) !== 'ScientificAudit')
    .map((s) => s.id)
  const hasApprovedFinalAudit = state.spec.steps.some((s) => {
    if (planStepAgent(s) !== 'ScientificAudit') return false
    if (s.id === skippingStepId) return false
    const st = s.id === completingStepId ? 'done' : state.steps[s.id]?.status
    if (st !== 'done') return false
    if ((s.writes?.length ?? 0) > 0) return false
    if (s.access !== undefined && s.access !== 'read') return false
    if ((s.capabilities ?? []).includes('write')) return false
    const depsSet = new Set(s.dependsOn)
    return nonAuditStepIds.every((id) => depsSet.has(id))
  })
  const hasDeclaredAuditStep = state.spec.steps.some(
    (s) => planStepAgent(s) === 'ScientificAudit'
  )
  if (hasApprovedFinalAudit) return undefined
  if (
    hasDeclaredAuditStep ||
    state.spec.auditDecision?.skip === false ||
    (state.spec.auditDecision?.skip === true && risk.highRisk)
  ) {
    return `Independent final ScientificAudit step is required (§4.5) and cannot be bypassed (${risk.reasons.join('; ')}).`
  }
  const claimTexts: string[] = []
  for (const s of state.spec.steps) {
    if (planStepAgent(s) === 'ScientificAudit') continue
    if (s.id === skippingStepId) continue
    const isDone = s.id === completingStepId || state.steps[s.id]?.status === 'done'
    if (!isDone) continue
    const text = s.id === completingStepId ? completingReport?.text : state.steps[s.id]?.report?.text
    if (text && detectHighRiskRuntimeClaim(text)) {
      claimTexts.push(text)
    }
  }
  if (claimTexts.length === 0) return undefined
  const escalation = assessRuntimeAuditEscalation({
    initialRisk: risk,
    hasApprovedFinalAudit: false,
    runtimeClaimsText: claimTexts,
    addedHighRiskInference: true
  })
  if (!escalation.requiresAudit) return undefined
  return `Runtime audit escalation required (§4.5): execution introduced high-risk scientific claims (${escalation.reasons.join('; ')}) without an independent final ScientificAudit step.`
}

export async function verifySkipStepAllowedByMethodConstraints(input: {
  deps: Pick<
    PlanExecutorDependencies,
    'readAuthorizedConstraintChanges' | 'readStepExecutionEvidence'
  >
  runId: string
  state: PlanRunState
  stepId: string
}): Promise<{ allowed: boolean; reason?: string }> {
  const { deps, runId, state, stepId } = input
  const step = state.spec.steps.find((s) => s.id === stepId)
  if (!step) return { allowed: true }

  // Never allow skipping a required or explicitly approved ScientificAudit step,
  // even while other steps are still incomplete (§3.4 / §4.5 / §5.1 P5).
  if (planStepAgent(step) === 'ScientificAudit') {
    const auditError = checkRuntimeAuditEscalationOnCompletion({
      state,
      skippingStepId: stepId
    })
    if (auditError) {
      return { allowed: false, reason: `Cannot skip step "${stepId}": ${auditError}` }
    }
  }

  const authorizedChanges = deps.readAuthorizedConstraintChanges
    ? await deps.readAuthorizedConstraintChanges({
        sessionId: state.sessionId,
        runId
      })
    : []
  const authorizedIds = new Set(authorizedChanges.map((c) => c.originalIntentId))

  const requiredForStep = collectRunMethodIntents(state).filter(
    (intent) =>
      intent.mode === 'required' &&
      ((intent.scope?.stepIds && intent.scope.stepIds.includes(stepId)) ||
        (!intent.scope?.stepIds?.length && state.spec.steps.length === 1))
  )
  const unauthorized = requiredForStep.filter((intent) => !authorizedIds.has(intent.id))
  if (unauthorized.length > 0) {
    return {
      allowed: false,
      reason: `Cannot skip step "${stepId}" without explicit user authorization: required method intent(s) ${unauthorized.map((i) => i.id).join(', ')} would be waived.`
    }
  }

  // If skipping this step would complete the entire run, verify all run-level
  // enforced (required/forbidden) intents before allowing completion via skip_step.
  const otherIncompleteSteps = state.spec.steps.filter((s) => {
    if (s.id === stepId) return false
    const st = state.steps[s.id]?.status
    return st !== 'done' && st !== 'skipped'
  })
  const runIntents =
    otherIncompleteSteps.length === 0
      ? collectRunMethodIntents(state).filter(isEnforcedIntent)
      : []
  if (runIntents.length > 0) {
    if (!deps.readStepExecutionEvidence) {
      return {
        allowed: false,
        reason: `Cannot skip final step "${stepId}": no execution evidence reader is configured to verify run-level method intents.`
      }
    }
    const allExecutions: ExecutionEvidenceRecord[] = []
    for (const s of state.spec.steps) {
      const ev = await deps.readStepExecutionEvidence({
        sessionId: state.sessionId,
        runId,
        stepId: s.id
      })
      for (const rec of ev) {
        allExecutions.push(rec.stepId ? rec : { ...rec, stepId: s.id })
      }
    }
    const skippedStepIds = [
      ...new Set([
        ...Object.entries(state.steps)
          .filter(([, st]) => st.status === 'skipped')
          .map(([id]) => id),
        stepId
      ])
    ]
    const verdict = verifyMethodConstraintsForCompletion({
      intents: runIntents,
      executions: allExecutions,
      skippedStepIds,
      authorizedChanges
    })
    if (!verdict.canComplete) {
      return {
        allowed: false,
        reason: `Cannot skip final step "${stepId}" without satisfying run-level method constraints: ${verdict.violations.join('; ')}`
      }
    }
  }

  if (otherIncompleteSteps.length === 0) {
    const auditEscalationError = checkRuntimeAuditEscalationOnCompletion({
      state,
      skippingStepId: stepId
    })
    if (auditEscalationError) {
      return { allowed: false, reason: `Cannot skip step "${stepId}": ${auditEscalationError}` }
    }
  }

  return { allowed: true }
}

export async function verifySucceededPlanStep(input: {
  deps: Pick<
    PlanExecutorDependencies,
    'verifyStep' | 'readStepExecutionEvidence' | 'readAuthorizedConstraintChanges'
  >
  runId: string
  state: PlanRunState
  stepId: string
  report: PlanStepReportSummary
  at: string
}): Promise<PlanRunEvent> {
  const { deps, runId, state, stepId, report, at } = input
  const step = state.spec.steps.find((candidate) => candidate.id === stepId)
  if (!step) return { type: 'step_succeeded', stepId, report, at }
  const failures: string[] = []

  // Determine whether this step is the final non-terminal step in the run so
  // multi-step unscoped required intents are verified before run completion.
  const otherIncompleteSteps = state.spec.steps.filter((s) => {
    if (s.id === stepId) return false
    const st = state.steps[s.id]?.status
    return st !== 'done' && st !== 'skipped'
  })
  const isFinalCompletingStep = otherIncompleteSteps.length === 0

  // P3/P4: Method constraint verification runs even when step.checks is empty (§3.4).
  const stepIntents = collectStepMethodIntents(state, step).filter(isEnforcedIntent)
  const allEnforcedRunIntents = collectRunMethodIntents(state).filter(isEnforcedIntent)

  // Multi-step scoped required intents (scope.stepIds.length > 1) must be verified
  // as soon as the last remaining step in their scope completes, so downstream steps
  // are never executed on invalid outputs or blamed for an upstream scope failure.
  const closingScopedIntents = allEnforcedRunIntents.filter((intent) => {
    if (intent.mode !== 'required') return false
    const scopedSteps = intent.scope?.stepIds
    if (!scopedSteps || scopedSteps.length <= 1 || !scopedSteps.includes(stepId)) return false
    return scopedSteps.every((sid) => {
      if (sid === stepId) return true
      const st = state.steps[sid]?.status
      return st === 'done' || st === 'skipped'
    })
  })
  const runIntents = isFinalCompletingStep ? allEnforcedRunIntents : []
  const needsStepVerification = stepIntents.length > 0
  const needsClosingScopeVerification = closingScopedIntents.length > 0
  const needsRunVerification = isFinalCompletingStep && runIntents.length > 0

  if (
    (needsStepVerification || needsClosingScopeVerification || needsRunVerification) &&
    !deps.readStepExecutionEvidence
  ) {
    failures.push(
      'Method constraint verification failed: no execution evidence reader is configured for required/forbidden method intents.'
    )
  } else if (
    deps.readStepExecutionEvidence &&
    (needsStepVerification || needsClosingScopeVerification || needsRunVerification)
  ) {
    try {
      const authorizedChanges = deps.readAuthorizedConstraintChanges
        ? await deps.readAuthorizedConstraintChanges({
            sessionId: state.sessionId,
            runId
          })
        : []
      const skippedStepIds = Object.entries(state.steps)
        .filter(([, st]) => st.status === 'skipped')
        .map(([id]) => id)

      const evidenceCache = new Map<string, ExecutionEvidenceRecord[]>()
      const loadStepEvidence = async (targetStepId: string): Promise<ExecutionEvidenceRecord[]> => {
        const cached = evidenceCache.get(targetStepId)
        if (cached) return cached
        const raw = await deps.readStepExecutionEvidence!({
          sessionId: state.sessionId,
          runId,
          stepId: targetStepId
        })
        const normalized = raw.map((rec) => (rec.stepId ? rec : { ...rec, stepId: targetStepId }))
        evidenceCache.set(targetStepId, normalized)
        return normalized
      }

      const verifiedArtifactKeys = new Set<string>()
      const verifyLocalArtifactDigests = async (
        executions: readonly ExecutionEvidenceRecord[]
      ): Promise<void> => {
        for (const exec of executions) {
          if (exec.status !== 'succeeded') continue
          for (const art of exec.artifacts) {
            if (
              art.host !== 'local' ||
              !isAbsolute(art.path) ||
              !/^[0-9a-f]{64}$/iu.test(art.contentDigest)
            ) {
              continue
            }
            const key = `${exec.executionId}\0${art.path}`
            if (verifiedArtifactKeys.has(key)) continue
            verifiedArtifactKeys.add(key)
            const digestCheck = await verifyDeliverableDigest({
              path: art.path,
              expectedSha256: art.contentDigest
            })
            if (!digestCheck.exists || digestCheck.digestMatchesExpected === false) {
              failures.push(
                `Deliverable "${art.path}" failed live digest verification (${!digestCheck.exists ? 'missing_file' : 'digest_mismatch'}).`
              )
            }
          }
        }
      }

      if (needsStepVerification) {
        const executions = await loadStepEvidence(stepId)
        await verifyLocalArtifactDigests(executions)
        const constraintVerdict = verifyMethodConstraintsForCompletion({
          intents: stepIntents,
          executions,
          skippedStepIds,
          authorizedChanges
        })
        if (!constraintVerdict.canComplete) {
          failures.push(...constraintVerdict.violations)
        }
      }

      if (needsClosingScopeVerification) {
        const scopeStepIdSet = new Set<string>()
        for (const intent of closingScopedIntents) {
          for (const sid of intent.scope?.stepIds ?? []) scopeStepIdSet.add(sid)
        }
        const scopedExecutions: ExecutionEvidenceRecord[] = []
        for (const sid of scopeStepIdSet) {
          scopedExecutions.push(...(await loadStepEvidence(sid)))
        }
        await verifyLocalArtifactDigests(scopedExecutions)
        const scopedVerdict = verifyMethodConstraintsForCompletion({
          intents: closingScopedIntents,
          executions: scopedExecutions,
          skippedStepIds,
          authorizedChanges
        })
        if (!scopedVerdict.canComplete) {
          for (const v of scopedVerdict.violations) {
            if (!failures.includes(v)) failures.push(v)
          }
        }
      }

      if (needsRunVerification && state.spec.steps.length > 1) {
        const allExecutions: ExecutionEvidenceRecord[] = []
        for (const s of state.spec.steps) {
          allExecutions.push(...(await loadStepEvidence(s.id)))
        }
        await verifyLocalArtifactDigests(allExecutions)
        const runVerdict = verifyMethodConstraintsForCompletion({
          intents: runIntents,
          executions: allExecutions,
          skippedStepIds,
          authorizedChanges
        })
        if (!runVerdict.canComplete) {
          for (const v of runVerdict.violations) {
            if (!failures.includes(v)) failures.push(v)
          }
        }
      }
    } catch (error) {
      failures.push(`Method constraint verification error: ${errorText(error)}`)
    }
  }

  if (deps.verifyStep) {
    try {
      const verdict = await deps.verifyStep({
        sessionId: state.sessionId,
        runId,
        step,
        report
      })
      if (!verdict.ok) failures.push(...verdict.failures)
    } catch (error) {
      failures.push(`Post-step verification error: ${errorText(error)}`)
    }
  }

  if (isFinalCompletingStep) {
    const auditEscalationError = checkRuntimeAuditEscalationOnCompletion({
      state,
      completingStepId: stepId,
      completingReport: report
    })
    if (auditEscalationError) failures.push(auditEscalationError)
  }

  if (failures.length === 0) return { type: 'step_succeeded', stepId, report, at }
  return {
    type: 'step_failed',
    stepId,
    report,
    error: `Post-step verification failed: ${failures.join('; ')}`,
    at
  }
}
