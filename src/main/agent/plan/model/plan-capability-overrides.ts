import {
  PLAN_STEP_CAPABILITIES,
  planStepAccessFromCapabilities,
  resolvePlanStepCapabilities,
  type PlanReplanParallelImpact,
  type PlanSpec,
  type PlanStep,
  type PlanStepAccess,
  type PlanStepCapability
} from '../../../../shared/planRunTypes'
import { compileScientificAuditPlanStep, isScientificAuditStep } from './plan-audit-step'
import { validatePlanSpec, type PlanSpecValidationResult } from './plan-spec'

export interface PlanCapabilityOverrideOptions {
  availableAgents?: ReadonlySet<string> | ReadonlyMap<string, unknown>
  projectRoot?: string
  replanImpact?: PlanReplanParallelImpact | null
  skipCapabilityRequirements?: boolean
  retainedHistoricalStepIds?: readonly string[]
  incompleteAuditStepIds?: readonly string[]
}

function lockedIds(impact: PlanReplanParallelImpact | null | undefined): Set<string> {
  return new Set([
    ...(impact?.lockedStepIds ?? []),
    ...(impact?.preservedRunningSteps.map((step) => step.id) ?? []),
    ...(impact?.affectedRunningSteps.map((step) => step.id) ?? [])
  ])
}

export function readCapabilityOverride(value: unknown): PlanStepCapability[] | undefined {
  if (!Array.isArray(value) || !value.includes('read') || new Set(value).size !== value.length) {
    return undefined
  }
  if (!value.every((item) => PLAN_STEP_CAPABILITIES.includes(item))) return undefined
  return PLAN_STEP_CAPABILITIES.filter((capability) => value.includes(capability))
}

export function applyPlanCapabilityOverrides(
  spec: PlanSpec,
  accessOverrides: Record<string, PlanStepAccess> | undefined,
  capabilityOverrides: Record<string, PlanStepCapability[]> | undefined,
  options: PlanCapabilityOverrideOptions = {}
): PlanSpecValidationResult {
  const locked = lockedIds(options.replanImpact)
  const stepsById = new Map(spec.steps.map((step) => [step.id, step]))
  const errors: string[] = []
  const requested = new Map<string, PlanStepCapability[]>()
  for (const [id, access] of Object.entries(accessOverrides ?? {})) {
    const step = stepsById.get(id)
    if (!step || locked.has(id) || isScientificAuditStep(step)) {
      errors.push(`Step "${id}" is not editable.`)
      continue
    }
    if (access !== 'read' && access !== 'write') {
      errors.push(`Invalid access override for step "${id}".`)
      continue
    }
    if (access === 'read' && step.writes?.length) {
      errors.push(`Step "${id}" declares writes and cannot remove write capability.`)
      continue
    }
    const existing = resolvePlanStepCapabilities(step)
    const capabilities = PLAN_STEP_CAPABILITIES.filter((capability) =>
      capability === 'write' ? access === 'write' : existing.includes(capability)
    )
    requested.set(id, capabilities)
  }
  for (const [id, value] of Object.entries(capabilityOverrides ?? {})) {
    const step = stepsById.get(id)
    if (!step || locked.has(id) || isScientificAuditStep(step)) {
      errors.push(`Step "${id}" is not editable.`)
      continue
    }
    if (requested.has(id)) {
      errors.push(`Step "${id}" has conflicting access and capability overrides.`)
      continue
    }
    const capabilities = readCapabilityOverride(value)
    if (!capabilities) {
      errors.push(`Step "${id}" must use distinct capabilities including read.`)
      continue
    }
    // Verification may check existing input files without writes. The plan validator
    // decides whether the instructions or acceptance require compute or write.
    if (!capabilities.includes('write') && step.writes?.length) {
      errors.push(`Step "${id}" declares writes and cannot remove write capability.`)
      continue
    }
    requested.set(id, capabilities)
  }
  if (errors.length > 0) return { ok: false, errors }
  const steps = spec.steps.map((step): PlanStep => {
    const capabilities = requested.get(step.id)
    if (!capabilities) return step
    return { ...step, access: planStepAccessFromCapabilities(capabilities), capabilities }
  })
  return validatePlanSpec({ ...spec, steps }, options.projectRoot, {
    skipCapabilityRequirements: options.skipCapabilityRequirements
  })
}

/** Apply overrides to the original, pre-auto-audit proposal, then validate the final plan. */
export function applyApprovedCapabilityOverrides(
  spec: PlanSpec,
  accessOverrides: Record<string, PlanStepAccess> | undefined,
  capabilityOverrides: Record<string, PlanStepCapability[]> | undefined,
  options: PlanCapabilityOverrideOptions = {}
): PlanSpecValidationResult {
  const result = applyPlanCapabilityOverrides(spec, accessOverrides, capabilityOverrides, options)
  if (!result.ok) return result
  const audited = compileScientificAuditPlanStep(result.spec, options.availableAgents, {
    retainedHistoricalStepIds: options.retainedHistoricalStepIds,
    incompleteAuditStepIds: options.incompleteAuditStepIds
  })
  if (!audited.ok) return audited
  return validatePlanSpec(audited.spec, options.projectRoot, {
    skipCapabilityRequirements: options.skipCapabilityRequirements
  })
}

/** The user consented to the visible plan, not to any subsequently recompiled graph. */
export function requiresPlanReviewReconfirmation(
  consented: PlanSpec,
  compiled: PlanSpec,
  consentedImpact?: PlanReplanParallelImpact | null,
  finalImpact?: PlanReplanParallelImpact | null
): boolean {
  const approvedAffected = new Set(
    consentedImpact?.affectedRunningSteps.map((step) => step.id) ?? []
  )
  return (
    JSON.stringify(consented) !== JSON.stringify(compiled) ||
    Boolean(finalImpact?.affectedRunningSteps.some((step) => !approvedAffected.has(step.id)))
  )
}
