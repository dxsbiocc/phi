import type { PhiTool } from '../engine/types'
import { isSystemReadOnlyPlanAgent } from '../../../shared/planRunTypes'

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

// System inspection/audit roles share the same enforced toolbox. Other agents
// use their declared tools and the existing session/tool approval policies.
const SYSTEM_READ_ONLY_TOOLS = new Set(['read', 'glob', 'grep', 'find', 'inspect_dataset'])

export function filterAgentDeclaredToolsForRole(
  agentName: string,
  declared: readonly string[]
): string[] {
  const unique = [...new Set(declared)]
  return isSystemReadOnlyPlanAgent(agentName)
    ? unique.filter((name) => SYSTEM_READ_ONLY_TOOLS.has(name))
    : unique
}

/** Keep admission and actual child-tool registration on the same scope rule. */
export function supportsScopedInspectionTools(agentName: string): boolean {
  return agentName === 'PlanStep' || isSystemReadOnlyPlanAgent(agentName)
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
