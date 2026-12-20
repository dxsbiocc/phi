export interface RemoteSkillSyncFailureInput {
  readonly failureDetails?: ReadonlyArray<{ readonly name: string; readonly reason: string }>
  readonly failedSkillNames?: readonly string[]
}

export interface ParsedRemoteAgentsReloadAck {
  readonly addedAgents?: string[]
  readonly updatedAgents?: string[]
  readonly removedAgents?: string[]
  readonly requiresSessionRefresh: boolean
  readonly changedAgents?: string[]
}

function nonEmptyStringList(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((name): name is string => typeof name === 'string' && name.length > 0)
    : undefined
}

function extractAgentsAckRecord(reloadAck: unknown): Record<string, unknown> | undefined {
  if (!reloadAck || typeof reloadAck !== 'object' || Array.isArray(reloadAck)) return undefined
  const agentsAck = (reloadAck as Record<string, unknown>).agents
  if (!agentsAck || typeof agentsAck !== 'object' || Array.isArray(agentsAck)) return undefined
  return agentsAck as Record<string, unknown>
}

export function parseRemoteAgentsReloadAck(
  reloadAck: unknown,
  initialRequiresSessionRefresh: boolean
): ParsedRemoteAgentsReloadAck {
  const ackRecord = extractAgentsAckRecord(reloadAck)
  if (!ackRecord) {
    return { requiresSessionRefresh: initialRequiresSessionRefresh }
  }
  if (ackRecord.applied === false) {
    const changedAgents = nonEmptyStringList(ackRecord.changed)
    return {
      requiresSessionRefresh: true,
      ...(changedAgents && changedAgents.length > 0 ? { changedAgents } : {})
    }
  }
  if (ackRecord.applied === true) {
    const addedAgents = nonEmptyStringList(ackRecord.added)
    const updatedAgents = nonEmptyStringList(ackRecord.updated)
    const removedAgents = nonEmptyStringList(ackRecord.removed)
    return {
      ...(addedAgents && addedAgents.length > 0 ? { addedAgents } : {}),
      ...(updatedAgents && updatedAgents.length > 0 ? { updatedAgents } : {}),
      ...(removedAgents && removedAgents.length > 0 ? { removedAgents } : {}),
      requiresSessionRefresh: initialRequiresSessionRefresh
    }
  }
  return { requiresSessionRefresh: initialRequiresSessionRefresh }
}

export function collectFailedRemoteSkills(
  syncNotice?: RemoteSkillSyncFailureInput
): Array<{ readonly name: string; readonly reason: string }> {
  const failedByName = new Map<string, string>()
  for (const detail of syncNotice?.failureDetails ?? []) {
    failedByName.set(detail.name, detail.reason)
  }
  for (const name of syncNotice?.failedSkillNames ?? []) {
    if (!failedByName.has(name)) failedByName.set(name, 'sync_failed')
  }
  return [...failedByName.entries()].map(([name, reason]) => ({ name, reason }))
}
