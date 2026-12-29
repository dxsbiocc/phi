import type { PhiTool } from '../engine/types'
import {
  isIsolatedAuditComputeAgent,
  isSystemReadOnlyPlanAgent,
  PLAN_DEFAULT_STEP_AGENT
} from '../../../shared/planRunTypes'
import { WRAPPER_COMPOSITION_TOOL_NAMES } from '../wrappers/composition/tools'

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

// PlanInspect uses a strict read-only toolbox; ScientificAudit keeps the project
// workspace strictly read-only while allowing verification code inside an isolated
// host-enforced scratch directory.
const SYSTEM_READ_ONLY_TOOLS = new Set(['read', 'glob', 'grep', 'find', 'inspect_dataset'])
const SCIENTIFIC_AUDIT_TOOLS = new Set([
  'read',
  'glob',
  'grep',
  'find',
  'inspect_dataset',
  'write',
  'edit',
  'bash'
])

export function filterAgentDeclaredToolsForRole(
  agentName: string,
  declared: readonly string[]
): string[] {
  const unique = [...new Set(declared)]
  if (isIsolatedAuditComputeAgent(agentName)) {
    return unique.filter((name) => SCIENTIFIC_AUDIT_TOOLS.has(name))
  }
  return isSystemReadOnlyPlanAgent(agentName)
    ? unique.filter((name) => SYSTEM_READ_ONLY_TOOLS.has(name))
    : unique
}

/** Keep admission and actual child-tool registration on the same scope rule. */
export function supportsScopedInspectionTools(agentName: string): boolean {
  return agentName === 'PlanStep' || isSystemReadOnlyPlanAgent(agentName)
}

export function supportsScopedWrapperTools(agentName: string, allowPlanStep = true): boolean {
  return agentName === 'Wrapper' || (allowPlanStep && supportsScopedCapabilityTools(agentName))
}

export function supportsScopedCapabilityTools(agentName: string): boolean {
  return agentName === PLAN_DEFAULT_STEP_AGENT
}

const WRAPPER_TOOLS = new Set<string>(WRAPPER_COMPOSITION_TOOL_NAMES)
const PLAN_STEP_CAPABILITY_TOOLS = new Set([
  'capability_search',
  'capability_install',
  'capability_validate',
  'find_skills',
  'env_build'
])

export const SCOPED_PHI_AGENT_TOOL_NAMES = [
  ...WRAPPER_TOOLS,
  ...PLAN_STEP_CAPABILITY_TOOLS,
  'inspect_dataset',
  'env_diagnose',
  'env_request',
  'skill_run'
]

/** Apply the scoped Phi registration rules after the fixed read-only role filter. */
export function allowScopedAgentTool(
  agentName: string,
  toolName: string,
  options: {
    allowPlanStepTools?: boolean
    environmentBound?: boolean
    skillToolsAvailable?: boolean
  } = {}
): boolean {
  const planStepTools =
    options.allowPlanStepTools !== false && supportsScopedCapabilityTools(agentName)
  const canExecuteEnvTools =
    !isSystemReadOnlyPlanAgent(agentName) && !isIsolatedAuditComputeAgent(agentName)
  if (toolName === 'inspect_dataset') return supportsScopedInspectionTools(agentName)
  if (WRAPPER_TOOLS.has(toolName)) return supportsScopedWrapperTools(agentName, planStepTools)
  if (PLAN_STEP_CAPABILITY_TOOLS.has(toolName)) return planStepTools
  if (toolName === 'env_diagnose') return planStepTools || canExecuteEnvTools
  if (toolName === 'env_request') {
    return planStepTools || options.environmentBound === true || canExecuteEnvTools
  }
  if (toolName === 'skill_run') return options.skillToolsAvailable === true
  return true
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
