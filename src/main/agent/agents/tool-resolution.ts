import type { PhiTool } from '../engine/types'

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

const PLAN_STEP_WRITE_ONLY_TOOLS = new Set([
  'bash',
  'write',
  'edit',
  'multi_edit',
  'eval',
  'capability_install',
  'find_skills',
  'env_build',
  'env_setup_wsl',
  'env_request',
  'skill_run',
  'wrapper_run',
  'wrapper_status',
  'wrapper_wait',
  'wrapper_cancel'
])

export function filterAgentDeclaredToolsForAccess(
  agentName: string,
  declared: readonly string[],
  access?: 'read' | 'write'
): string[] {
  if (agentName !== 'PlanStep' || access !== 'read') {
    return [...new Set(declared)]
  }
  return [...new Set(declared)].filter((name) => !PLAN_STEP_WRITE_ONLY_TOOLS.has(name))
}

export function buildScopedPhiToolMap(
  agentName: string,
  groups: {
    wrapper: readonly PhiTool[]
    capability?: readonly PhiTool[]
    environment?: readonly PhiTool[]
  }
): Map<string, PhiTool> {
  const tools =
    agentName === 'Wrapper'
      ? groups.wrapper
      : agentName === 'PlanStep'
        ? [...groups.wrapper, ...(groups.capability ?? []), ...(groups.environment ?? [])]
        : []
  return new Map(tools.map((tool) => [tool.name, tool]))
}
