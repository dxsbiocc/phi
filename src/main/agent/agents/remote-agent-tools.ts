import type { PhiAgentDefinition } from './definition'
import {
  allowScopedAgentTool,
  filterAgentDeclaredToolsForRole,
  SCOPED_PHI_AGENT_TOOL_NAMES,
  supportsScopedCapabilityTools
} from './tool-resolution'

// Limit the directory to SDK built-ins and Phi tools actually registered in the child.
const REMOTE_AGENT_TOOLS = new Set([
  'read',
  'write',
  'edit',
  'bash',
  'glob',
  'grep',
  'find',
  'todo',
  'web_search',
  'resource_search',
  // env_build is registered for locally managed environments only.
  ...SCOPED_PHI_AGENT_TOOL_NAMES.filter((name) => name !== 'env_build')
])

export function remoteAgentSupportedToolNames(): ReadonlySet<string> {
  return new Set(REMOTE_AGENT_TOOLS)
}

export interface RemoteAgentToolResolution {
  agent: PhiAgentDefinition
  available: boolean
  diagnostics: string[]
  unavailableReason?: string
}

export function resolveRemoteAgentTools(
  agent: PhiAgentDefinition,
  available: ReadonlySet<string>,
  options: { trustedBundledPlanStep?: boolean } = {}
): RemoteAgentToolResolution {
  const trustedPlanStep =
    options.trustedBundledPlanStep === true &&
    agent.invocation === 'host' &&
    supportsScopedCapabilityTools(agent.name)
  const tools = filterAgentDeclaredToolsForRole(agent.name, agent.tools).filter(
    (name) =>
      REMOTE_AGENT_TOOLS.has(name) &&
      available.has(name) &&
      allowScopedAgentTool(agent.name, name, {
        allowPlanStepTools: trustedPlanStep,
        environmentBound: Boolean(agent.environment),
        // The worker resolves the inherited Skill descriptors before actually registering the tool.
        skillToolsAvailable: trustedPlanStep || agent.skills.length > 0
      })
  )
  const diagnostics = agent.tools
    .filter((name) => !tools.includes(name))
    .map((name) => `该 agent 在远程项目中缺少：${name}`)
  const unavailableReason =
    tools.length === 0
      ? '该 agent 在远程项目中不可用：没有可用工具'
      : !tools.includes('read') && !tools.includes('bash')
        ? '该 agent 在远程项目中不可用：至少需要 read 或 bash'
        : undefined
  return {
    agent: { ...agent, tools },
    available: unavailableReason === undefined,
    diagnostics,
    ...(unavailableReason ? { unavailableReason } : {})
  }
}
