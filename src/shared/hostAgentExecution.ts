export const HOST_AGENT_EXECUTION_PREFIX = 'host-agent:'

export function hostAgentExecutionId(agentRunId: string): string {
  return `${HOST_AGENT_EXECUTION_PREFIX}${agentRunId}`
}

export function isHostAgentExecutionId(id: unknown): id is string {
  return typeof id === 'string' && id.startsWith(HOST_AGENT_EXECUTION_PREFIX)
}
