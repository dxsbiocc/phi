import type {
  PlanCapabilityRef,
  PlanMethodIntent,
  PlanRunState,
  PlanSpec
} from '../../../../shared/planRunTypes'
import { capabilityRefsMatch, reviewPlanAgainstMethodIntents } from '../../engine/phi-extension'
import { modifiedLockedStep } from './approved-replacement'
import { validatePlanSpec } from './plan-spec'

export type PlanReplacementValidationResult =
  | { readonly ok: true; readonly spec: PlanSpec }
  | { readonly ok: false; readonly message: string }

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

  const nextStepIds = new Set(result.spec.steps.map((s) => s.id))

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
        }
      }
    }
  }

  // Synthesize required intents from approved steps that declared `route.selection === 'required'`
  // (not already covered by an explicit required methodIntent) so replanning cannot silently
  // erase required step routes.
  const prevSpecIntents = state.spec.methodIntents ?? []
  const nextSpecIntents = result.spec.methodIntents ?? []
  const nextStepsById = new Map(result.spec.steps.map((s) => [s.id, s]))
  for (const prevStep of state.spec.steps) {
    if (prevStep.route?.selection !== 'required') continue
    const reqCap = prevStep.route.capability
    const alreadyInPrevSpec = prevSpecIntents.some(
      (intent) =>
        intent.mode === 'required' &&
        intent.target.kind !== 'methodology' &&
        capabilityRefsMatch(intent.target as PlanCapabilityRef, reqCap, 'strict')
    )
    if (alreadyInPrevSpec) continue

    const prevStatus = state.steps[prevStep.id]?.status
    // If the step already completed cleanly, its required route was already executed.
    if (prevStatus === 'done') continue

    // Otherwise, the replacement must preserve the required capability either on the
    // same step's required route, another non-done step's required route, or a required methodIntent.
    const sameStepPreserved =
      nextStepsById.get(prevStep.id)?.route?.selection === 'required' &&
      capabilityRefsMatch(nextStepsById.get(prevStep.id)!.route!.capability, reqCap, 'strict') &&
      prevStatus !== 'failed' &&
      prevStatus !== 'interrupted'
    const anyReplacementStepPreserved = result.spec.steps.some((nextStep) => {
      if (nextStep.route?.selection !== 'required') return false
      if (!capabilityRefsMatch(nextStep.route.capability, reqCap, 'strict')) return false
      const existingStatus = state.steps[nextStep.id]?.status
      // Failed/interrupted steps kept unchanged become skipped during replacement.
      if (existingStatus === 'failed' || existingStatus === 'interrupted') return false
      return true
    })
    const preservedInIntents = nextSpecIntents.some(
      (intent) =>
        intent.mode === 'required' &&
        intent.target.kind !== 'methodology' &&
        capabilityRefsMatch(intent.target as PlanCapabilityRef, reqCap, 'strict')
    )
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
