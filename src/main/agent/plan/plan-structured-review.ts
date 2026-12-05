import type { PlanReplanParallelImpact, PlanSpec } from '../../../shared/planRunTypes'
import type { PlanReviewChoice, PlanStepsReviewResult } from './plan-review-mode'

export type CompiledPlanReview =
  | { ok: false; errors: string[] }
  | { ok: true; spec: PlanSpec; impact: PlanReplanParallelImpact | null }

type ReviewCandidate = Extract<CompiledPlanReview, { ok: true }>

/** Compile before presenting the plan; settle only the exact graph the user reviewed.
 * The settlement callback owns atomic admission and the stale-request check.
 */
export async function reviewCompiledPlan(input: {
  base: PlanSpec
  compile(spec: PlanSpec): Promise<CompiledPlanReview>
  review(candidate: ReviewCandidate): Promise<PlanReviewChoice>
  settle(candidate: ReviewCandidate, choice: PlanReviewChoice): Promise<string[]>
}): Promise<PlanStepsReviewResult> {
  const candidate = await input.compile(input.base)
  if (!candidate.ok) return candidate
  const choice = await input.review(candidate)
  if (Object.hasOwn(choice, 'accessOverrides') || Object.hasOwn(choice, 'capabilityOverrides')) {
    return {
      ok: false,
      errors: ['Step capability overrides are no longer supported. Revise the plan instead.']
    }
  }
  const errors = await input.settle(candidate, choice)
  if (errors.length) return { ok: false, errors }
  return { ok: true, spec: candidate.spec, choice }
}
