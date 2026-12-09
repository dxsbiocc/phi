// Shared protocol-local version and role identifiers; no renderer or host dependencies.
export const PLAN_SPEC_VERSION = 2 as const
export const LEGACY_PLAN_SPEC_VERSION = 1 as const
export const PLAN_DEFAULT_STEP_AGENT = 'PlanStep'
export const PLAN_INSPECT_STEP_AGENT = 'PlanInspect'
export const SCIENTIFIC_AUDIT_AGENT_NAME = 'ScientificAudit'

/**
 * Roles that must never declare or modify project workspace writes.
 * `PlanInspect` is strictly read-only; `ScientificAudit` keeps the project workspace
 * read-only while allowing verification scripts inside an isolated audit scratch directory.
 */
export function isSystemReadOnlyPlanAgent(agent: string | undefined): boolean {
  return agent === PLAN_INSPECT_STEP_AGENT || agent === SCIENTIFIC_AUDIT_AGENT_NAME
}

/** True for ScientificAudit, which runs verification code inside an isolated scratch directory. */
export function isIsolatedAuditComputeAgent(agent: string | undefined): boolean {
  return agent === SCIENTIFIC_AUDIT_AGENT_NAME
}

export type PlanStepAccess = 'read' | 'write'

/** Historical V1 permission combinations; not a V2 execution policy. */
export const PLAN_STEP_CAPABILITIES = ['read', 'compute', 'write'] as const
export type PlanStepCapability = (typeof PLAN_STEP_CAPABILITIES)[number]

/** Historical V1 permission projection. */
export function planStepAccessFromCapabilities(
  capabilities: readonly PlanStepCapability[]
): PlanStepAccess {
  return capabilities.includes('write') ? 'write' : 'read'
}

/** Validate the shape/projection of archived V1 capabilities. */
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

/** Reconstruct legacy V1 display metadata only; never use for V2 execution. */
export function resolvePlanStepCapabilities(step: {
  access?: PlanStepAccess
  capabilities?: readonly PlanStepCapability[]
}): PlanStepCapability[] {
  if (step.capabilities !== undefined) {
    return PLAN_STEP_CAPABILITIES.filter((capability) => step.capabilities?.includes(capability))
  }
  return step.access === 'write'
    ? [...PLAN_STEP_CAPABILITIES]
    : step.access === 'read'
      ? ['read', 'compute']
      : []
}
