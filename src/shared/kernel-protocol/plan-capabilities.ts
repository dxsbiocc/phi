export type PlanStepAccess = 'read' | 'write'

/** Independent capabilities. `compute` without `write` permits only bounded read-only tools. */
export const PLAN_STEP_CAPABILITIES = ['read', 'compute', 'write'] as const
export type PlanStepCapability = (typeof PLAN_STEP_CAPABILITIES)[number]

/** The binary access field remains the filesystem-write projection for scheduling and legacy plans. */
export function planStepAccessFromCapabilities(
  capabilities: readonly PlanStepCapability[]
): PlanStepAccess {
  return capabilities.includes('write') ? 'write' : 'read'
}

/** Strict shape/projection check for explicit capabilities received across a dispatch boundary. */
export function isPlanStepCapabilityCombination(
  value: unknown,
  access: PlanStepAccess | undefined
): value is PlanStepCapability[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= PLAN_STEP_CAPABILITIES.length &&
    value.includes('read') &&
    new Set(value).size === value.length &&
    Array.from(value).every((item) => PLAN_STEP_CAPABILITIES.includes(item)) &&
    planStepAccessFromCapabilities(value) === access
  )
}

/** Legacy read plans retain bounded inspection; legacy write plans retain full execution. */
export function resolvePlanStepCapabilities(step: {
  access: PlanStepAccess
  capabilities?: readonly PlanStepCapability[]
}): PlanStepCapability[] {
  if (step.capabilities !== undefined) {
    return PLAN_STEP_CAPABILITIES.filter((capability) => step.capabilities?.includes(capability))
  }
  return step.access === 'write' ? [...PLAN_STEP_CAPABILITIES] : ['read', 'compute']
}
