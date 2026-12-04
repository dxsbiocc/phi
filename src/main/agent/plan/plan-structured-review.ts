import type { PlanReplanParallelImpact, PlanSpec } from '../../../shared/planRunTypes'
import {
  applyPlanCapabilityOverrides,
  requiresPlanReviewReconfirmation
} from './model/plan-capability-overrides'
import type { PlanReviewChoice, PlanStepsReviewResult } from './plan-review-mode'

export type CompiledPlanReview =
  | { ok: false; errors: string[] }
  | { ok: true; spec: PlanSpec; impact: PlanReplanParallelImpact | null }

type ReviewCandidate = Extract<CompiledPlanReview, { ok: true }>

/** Review only an executable candidate. No LLM turn is needed when capability edits
 * change the derived audit graph; ask the user to review that exact graph instead.
 * The final settlement callback owns the atomic admission and stale-request check.
 */
export async function reviewCompiledPlan(input: {
  base: PlanSpec
  projectRoot?: string
  replan: boolean
  compile(spec: PlanSpec): Promise<CompiledPlanReview>
  review(candidate: ReviewCandidate): Promise<PlanReviewChoice>
  settle(candidate: ReviewCandidate, choice: PlanReviewChoice): Promise<string[]>
}): Promise<PlanStepsReviewResult> {
  let base = input.base
  let candidate = await input.compile(base)
  if (!candidate.ok) return candidate
  // Typical path: exactly one review. A bound prevents a loop even if an approval
  // endpoint repeatedly returns edits that change the audit graph.
  for (let reviewCount = 0; reviewCount < 3; reviewCount += 1) {
    const choice = await input.review(candidate)
    if (choice.decision === 'approve' && (choice.accessOverrides || choice.capabilityOverrides)) {
      const options = {
        ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
        replanImpact: candidate.impact,
        skipCapabilityRequirements: input.replan
      }
      const consent = applyPlanCapabilityOverrides(
        candidate.spec,
        choice.accessOverrides,
        choice.capabilityOverrides,
        options
      )
      if (!consent.ok) return consent
      const editedBase = applyPlanCapabilityOverrides(
        base,
        choice.accessOverrides,
        choice.capabilityOverrides,
        options
      )
      if (!editedBase.ok) return editedBase
      base = editedBase.spec
      const final = await input.compile(base)
      if (!final.ok) return final
      const reconfirm = requiresPlanReviewReconfirmation(
        consent.spec,
        final.spec,
        candidate.impact,
        final.impact
      )
      candidate = final
      if (reconfirm) continue
    }
    const errors = await input.settle(candidate, choice)
    if (errors.length) return { ok: false, errors }
    return { ok: true, spec: candidate.spec, choice }
  }
  return {
    ok: false,
    errors: [
      'Capability edits repeatedly changed the reviewed plan. Submit a stable revised plan for review.'
    ]
  }
}
