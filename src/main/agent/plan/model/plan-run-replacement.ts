import type {
  PlanCapabilityRef,
  PlanMethodIntent,
  PlanRunState,
  PlanSpec
} from '../../../../shared/planRunTypes'
import { capabilityRefsMatch, reviewPlanAgainstMethodIntents } from '../../engine/phi-extension'
import { modifiedLockedStep } from './approved-replacement'
import { assessPlanAuditRisk } from './plan-audit-step'
import { validatePlanSpec } from './plan-spec'

export type PlanReplacementValidationResult =
  { readonly ok: true; readonly spec: PlanSpec } | { readonly ok: false; readonly message: string }

/**
 * Validates that a replacement `PlanSpec` preserves the approved goal, research question,
 * locked/started steps, hard method constraints (`required`/`forbidden`, including
 * `forbidden` scope coverage and required `step.route` declarations), and passes
 * method-intent review without blocking conflicts.
 */
export function validatePlanReplacementSpec(
  state: PlanRunState,
  spec: PlanSpec
): PlanReplacementValidationResult {
  // Omitting deliverables or methodIntents during a replan does not silently discard
  // the approved constraints; the user can approve an explicit replacement.
  let replacement =
    spec.deliverables === undefined && state.spec.deliverables !== undefined
      ? { ...spec, deliverables: state.spec.deliverables }
      : spec
  if (replacement.methodIntents === undefined && state.spec.methodIntents !== undefined) {
    replacement = { ...replacement, methodIntents: state.spec.methodIntents }
  }
  if (replacement.auditDecision === undefined && state.spec.auditDecision !== undefined) {
    replacement = { ...replacement, auditDecision: state.spec.auditDecision }
  }
  const result = validatePlanSpec(replacement)
  if (!result.ok) {
    return { ok: false, message: result.errors.join(' ') }
  }
  if (result.spec.goal !== state.spec.goal) {
    return { ok: false, message: 'Replacement cannot change plan goal.' }
  }
  if (state.spec.researchQuestion !== result.spec.researchQuestion) {
    return { ok: false, message: 'Replacement cannot change the approved research question.' }
  }
  const locked = modifiedLockedStep(state, result.spec)
  if (locked) {
    return { ok: false, message: `Replacement cannot modify started step "${locked.id}".` }
  }

  // Never silently cancel an already-approved ScientificAudit step during replan (§4.5 / §5.1 P5).
  // For high-risk plans, even `auditDecision.skip: true` cannot drop the required audit.
  const prevHasAuditStep = state.spec.steps.some((s) => s.agent === 'ScientificAudit')
  const nextHasAuditStep = result.spec.steps.some((s) => s.agent === 'ScientificAudit')
  const nextIsHighRisk = assessPlanAuditRisk(result.spec).highRisk
  if (
    prevHasAuditStep &&
    !nextHasAuditStep &&
    (nextIsHighRisk || result.spec.auditDecision?.skip !== true)
  ) {
    return {
      ok: false,
      message: nextIsHighRisk
        ? 'Replacement cannot cancel required ScientificAudit step on a high-risk plan.'
        : 'Replacement cannot silently cancel an approved ScientificAudit step.'
    }
  }

  const prevStepIdSet = new Set(state.spec.steps.map((s) => s.id))
  const nextStepIds = new Set(result.spec.steps.map((s) => s.id))
  const addedStepIds = result.spec.steps.map((s) => s.id).filter((id) => !prevStepIdSet.has(id))
  const isTerminalOrWillSkip = (status: string | undefined): boolean =>
    status === 'done' ||
    status === 'skipped' ||
    status === 'failed' ||
    status === 'interrupted' ||
    status === 'cancelled'

  // Method constraints (required / forbidden) must be preserved across replan
  // and cannot be silently dropped, downgraded, mutated, narrowed, or violated.
  const prevHardIntents = (state.spec.methodIntents ?? []).filter(
    (intent) => intent.mode === 'required' || intent.mode === 'forbidden'
  )
  if (prevHardIntents.length > 0) {
    const nextById = new Map((result.spec.methodIntents ?? []).map((i) => [i.id, i]))
    for (const prev of prevHardIntents) {
      const next = nextById.get(prev.id)
      if (!next) {
        return {
          ok: false,
          message: `Replacement cannot drop approved method intent "${prev.id}".`
        }
      }
      if (next.mode !== prev.mode) {
        return {
          ok: false,
          message: `Replacement cannot change mode of approved method intent "${prev.id}" (${prev.mode} -> ${next.mode}).`
        }
      }
      if (JSON.stringify(next.target) !== JSON.stringify(prev.target)) {
        return {
          ok: false,
          message: `Replacement cannot alter target of approved method intent "${prev.id}".`
        }
      }
      const nextInputs = new Set(next.scope?.inputPaths ?? [])
      for (const p of prev.scope?.inputPaths ?? []) {
        if (!nextInputs.has(p)) {
          return {
            ok: false,
            message: `Replacement cannot drop required input "${p}" from method intent "${prev.id}".`
          }
        }
      }
      const nextDeliv = new Set(next.scope?.deliverables ?? [])
      for (const d of prev.scope?.deliverables ?? []) {
        if (!nextDeliv.has(d)) {
          return {
            ok: false,
            message: `Replacement cannot drop required deliverable "${d}" from method intent "${prev.id}".`
          }
        }
      }
      // Required constraints cannot be bypassed by narrowing scope.stepIds onto already-done steps.
      if (prev.mode === 'required') {
        const prevStepIds = prev.scope?.stepIds ?? []
        const nextScopedIds = next.scope?.stepIds ?? []
        if (prevStepIds.length === 0 && nextScopedIds.length > 0) {
          const allNextAreDone = nextScopedIds.every((sid) => state.steps[sid]?.status === 'done')
          const hasIncompleteSteps = result.spec.steps.some(
            (s) => state.steps[s.id]?.status !== 'done'
          )
          if (allNextAreDone && hasIncompleteSteps) {
            return {
              ok: false,
              message: `Replacement cannot narrow run-wide required method intent "${prev.id}" only to already-done steps.`
            }
          }
        }
        if (prevStepIds.length > 0 && nextScopedIds.length === 0) {
          const prevScopedSet = new Set(prevStepIds)
          const hasIncompleteScopedRemaining = prevStepIds.some(
            (sid) => state.steps[sid]?.status !== 'done' && nextStepIds.has(sid)
          )
          const hasExternalDoneStep = result.spec.steps.some(
            (s) => !prevScopedSet.has(s.id) && state.steps[s.id]?.status === 'done'
          )
          if (hasIncompleteScopedRemaining || hasExternalDoneStep) {
            return {
              ok: false,
              message: `Replacement cannot clear scope.stepIds on required method intent "${prev.id}" when incomplete scoped steps remain or another step is already done.`
            }
          }
        }
        if (prevStepIds.length > 0 && nextScopedIds.length > 0) {
          const nextScopedSet = new Set(nextScopedIds)
          for (const sid of prevStepIds) {
            const st = state.steps[sid]?.status
            if (st !== 'done' && nextStepIds.has(sid) && !nextScopedSet.has(sid)) {
              return {
                ok: false,
                message: `Replacement cannot remove incomplete step "${sid}" from required method intent "${prev.id}".`
              }
            }
          }
          const hadIncompletePrev = prevStepIds.some((sid) => state.steps[sid]?.status !== 'done')
          const allNextAreDone = nextScopedIds.every((sid) => state.steps[sid]?.status === 'done')
          if (hadIncompletePrev && allNextAreDone) {
            return {
              ok: false,
              message: `Replacement cannot satisfy required method intent "${prev.id}" by restricting scope.stepIds only to already-done steps.`
            }
          }
        }
      }
      // Forbidden constraints cannot be narrowed in scope.stepIds to exempt steps.
      if (prev.mode === 'forbidden') {
        const prevStepIds = prev.scope?.stepIds ?? []
        const nextScopedIds = next.scope?.stepIds ?? []
        if (prevStepIds.length === 0 && nextScopedIds.length > 0) {
          return {
            ok: false,
            message: `Replacement cannot narrow run-wide forbidden method intent "${prev.id}" to specific steps.`
          }
        }
        if (prevStepIds.length > 0 && nextScopedIds.length > 0) {
          const nextScopedSet = new Set(nextScopedIds)
          for (const sid of prevStepIds) {
            if (nextStepIds.has(sid) && !nextScopedSet.has(sid)) {
              return {
                ok: false,
                message: `Replacement cannot remove step "${sid}" from forbidden method intent "${prev.id}".`
              }
            }
          }
          // If replan deleted a forbidden-scoped step and introduced new replacement steps,
          // every newly added step must remain covered by the forbidden scope (or keep it run-wide).
          if (prevStepIds.some((sid) => !nextStepIds.has(sid))) {
            for (const addedId of addedStepIds) {
              if (!nextScopedSet.has(addedId)) {
                return {
                  ok: false,
                  message: `Replacement cannot bypass forbidden method intent "${prev.id}" by replacing scoped step with uncovered step "${addedId}".`
                }
              }
            }
          }
        }
      }
    }
  }

  // Synthesize required intents from approved steps that declared `route.selection === 'required'`
  // (not already covered specifically by an explicit required methodIntent) so replanning cannot
  // silently erase required step routes.
  const prevSpecIntents = state.spec.methodIntents ?? []
  const nextSpecIntents = result.spec.methodIntents ?? []
  const nextStepsById = new Map(result.spec.steps.map((s) => [s.id, s]))
  const hasNonTerminalReplacementStep = result.spec.steps.some(
    (s) => !isTerminalOrWillSkip(state.steps[s.id]?.status)
  )
  for (const prevStep of state.spec.steps) {
    if (prevStep.route?.selection !== 'required') continue
    const reqCap = prevStep.route.capability
    const alreadyInPrevSpec = prevSpecIntents.some((intent) => {
      if (intent.mode !== 'required' || intent.target.kind === 'methodology') return false
      const scoped = intent.scope?.stepIds
      const coversSpecifically =
        scoped && scoped.length > 0
          ? scoped.length === 1 && scoped[0] === prevStep.id
          : state.spec.steps.length === 1
      if (!coversSpecifically) return false
      return capabilityRefsMatch(reqCap, intent.target as PlanCapabilityRef, 'strict')
    })
    if (alreadyInPrevSpec) continue

    const prevStatus = state.steps[prevStep.id]?.status
    // If the step already completed cleanly (or was explicitly skipped), no replacement route is needed.
    if (prevStatus === 'done' || prevStatus === 'skipped') continue

    // Otherwise, the replacement must preserve the required capability either on the
    // same non-terminal step's required route, another non-terminal step's required route,
    // or a required methodIntent covering at least one non-terminal step.
    const sameStepPreserved =
      nextStepsById.get(prevStep.id)?.route?.selection === 'required' &&
      capabilityRefsMatch(reqCap, nextStepsById.get(prevStep.id)!.route!.capability, 'strict') &&
      !isTerminalOrWillSkip(prevStatus)
    const anyReplacementStepPreserved = result.spec.steps.some((nextStep) => {
      if (nextStep.route?.selection !== 'required') return false
      if (!capabilityRefsMatch(reqCap, nextStep.route.capability, 'strict')) return false
      return !isTerminalOrWillSkip(state.steps[nextStep.id]?.status)
    })
    const alreadyDoneWithSameCap = state.spec.steps.some(
      (s) =>
        state.steps[s.id]?.status === 'done' &&
        s.route !== undefined &&
        capabilityRefsMatch(reqCap, s.route.capability, 'strict')
    )
    const preservedInIntents = nextSpecIntents.some((intent) => {
      if (intent.mode !== 'required' || intent.target.kind === 'methodology') return false
      if (!capabilityRefsMatch(reqCap, intent.target as PlanCapabilityRef, 'strict')) return false
      const scoped = intent.scope?.stepIds
      if (!scoped || scoped.length === 0) {
        return hasNonTerminalReplacementStep && !alreadyDoneWithSameCap
      }
      // Every step in the intent's scope must be non-terminal so an already-done step
      // cannot pre-satisfy the multi-step union intent and let the pending step skip reqCap.
      return scoped.every((sid) => !isTerminalOrWillSkip(state.steps[sid]?.status))
    })
    if (!sameStepPreserved && !anyReplacementStepPreserved && !preservedInIntents) {
      return {
        ok: false,
        message: `Replacement cannot silently drop required route "${reqCap.id}" from step "${prevStep.id}".`
      }
    }
  }

  const effectiveIntents: readonly PlanMethodIntent[] = result.spec.methodIntents ?? []
  if (effectiveIntents.length > 0) {
    const review = reviewPlanAgainstMethodIntents({
      spec: result.spec,
      intents: effectiveIntents
    })
    if (!review.ok) {
      return {
        ok: false,
        message: review.blockingConflicts.map((c) => c.message).join(' ')
      }
    }
  }
  return { ok: true, spec: result.spec }
}
