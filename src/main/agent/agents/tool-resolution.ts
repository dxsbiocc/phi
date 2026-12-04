import type { PhiTool } from '../engine/types'
import {
  isPlanStepCapabilityCombination,
  resolvePlanStepCapabilities,
  type PlanStepAccess,
  type PlanStepCapability
} from '../../../shared/planRunTypes'

/**
 * Splits an agent's declared tool names into what the SDK session needs:
 * every name (so a restricted session activates it) plus the actual tool
 * objects for the names that are Phi tool functions. Names Phi does not
 * provide are passed through as SDK built-ins; the SDK drops unknown ones.
 */
export function resolveAgentTools(
  declared: readonly string[],
  phiTools: ReadonlyMap<string, PhiTool>
): { toolNames: string[]; customTools: PhiTool[] } {
  const toolNames = [...new Set(declared)]
  const customTools = toolNames
    .map((name) => phiTools.get(name))
    .filter((tool): tool is PhiTool => tool !== undefined)
  return { toolNames, customTools }
}

// Restricted combinations use positive allowlists. Unknown plugin/script tools are
// not assumed safe just because their names do not appear in a write-tool list.
const PLAN_STEP_READ_TOOLS = new Set([
  'read',
  'glob',
  'grep',
  'find',
  'ls',
  'todo',
  'ast_grep',
  'web_search',
  'capability_search',
  'env_diagnose',
  'wrapper_search',
  'wrapper_inspect'
])
const PLAN_STEP_BOUNDED_COMPUTE_TOOLS: ReadonlySet<string> = new Set(['inspect_dataset'])
const PLAN_STEP_DIRECT_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'multi_edit',
  'ast_edit'
])

/**
 * Undefined scope means a normal (non-step) specialist delegation. Legacy
 * read/write steps keep their historical bounded inspection/full execution mapping.
 */
export function resolveAgentStepToolCapabilities(
  access?: PlanStepAccess,
  capabilities?: PlanStepCapability[],
  agentName?: string
): ReadonlySet<PlanStepCapability> | undefined {
  if (access === undefined && capabilities === undefined) {
    // Independent auditors never execute arbitrary scripts, even when delegated
    // directly outside a plan. Programmatic bounded inspection remains available.
    return agentName === 'ScientificAudit' ? new Set(['read', 'compute']) : undefined
  }
  if (capabilities !== undefined && !isPlanStepCapabilityCombination(capabilities, access)) {
    throw new Error('Approved plan step capabilities do not agree with access.')
  }
  const resolved = new Set(resolvePlanStepCapabilities({ access: access ?? 'read', capabilities }))
  if (agentName === 'ScientificAudit' && resolved.has('write')) {
    throw new Error('ScientificAudit cannot use write-capable plan step combinations.')
  }
  return resolved
}

export function allowsArbitraryStepExecution(
  scope: ReadonlySet<PlanStepCapability> | undefined
): boolean {
  return scope === undefined || (scope.has('read') && scope.has('compute') && scope.has('write'))
}

export function filterAgentDeclaredToolsForAccess(
  agentName: string,
  declared: readonly string[],
  access?: PlanStepAccess,
  capabilities?: PlanStepCapability[]
): string[] {
  const unique = [...new Set(declared)]
  const scope = resolveAgentStepToolCapabilities(access, capabilities, agentName)
  if (allowsArbitraryStepExecution(scope)) return unique
  if (!scope?.has('read')) return []
  return unique.filter(
    (name) =>
      PLAN_STEP_READ_TOOLS.has(name) ||
      (scope.has('compute') && PLAN_STEP_BOUNDED_COMPUTE_TOOLS.has(name)) ||
      (scope.has('write') && PLAN_STEP_DIRECT_WRITE_TOOLS.has(name))
  )
}

/** Keep admission and actual child-tool registration on the same scope rule. */
export function supportsScopedInspectionTools(agentName: string): boolean {
  return agentName === 'PlanStep' || agentName === 'ScientificAudit'
}

export function supportsScopedWrapperTools(agentName: string): boolean {
  return agentName === 'Wrapper' || agentName === 'PlanStep'
}

export function supportsScopedCapabilityTools(agentName: string): boolean {
  return agentName === 'PlanStep'
}

export function buildScopedPhiToolMap(
  agentName: string,
  groups: {
    wrapper: readonly PhiTool[]
    capability?: readonly PhiTool[]
    environment?: readonly PhiTool[]
    inspection?: readonly PhiTool[]
  }
): Map<string, PhiTool> {
  const tools = [
    ...(supportsScopedWrapperTools(agentName) ? groups.wrapper : []),
    ...(supportsScopedCapabilityTools(agentName)
      ? [...(groups.capability ?? []), ...(groups.environment ?? [])]
      : []),
    ...(supportsScopedInspectionTools(agentName) ? (groups.inspection ?? []) : [])
  ]
  return new Map(tools.map((tool) => [tool.name, tool]))
}
