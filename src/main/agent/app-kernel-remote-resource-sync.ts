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

export function parseRemoteAgentsReloadAck(
  reloadAck: unknown,
  initialRequiresSessionRefresh: boolean
): ParsedRemoteAgentsReloadAck {
  let requiresSessionRefresh = initialRequiresSessionRefresh
  let addedAgents: string[] | undefined
  let updatedAgents: string[] | undefined
  let removedAgents: string[] | undefined
  let changedAgents: string[] | undefined

  if (reloadAck && typeof reloadAck === 'object' && !Array.isArray(reloadAck)) {
    const agentsAck = (reloadAck as Record<string, unknown>).agents
    if (agentsAck && typeof agentsAck === 'object' && !Array.isArray(agentsAck)) {
      const ackRecord = agentsAck as Record<string, unknown>
      if (ackRecord.applied === false) {
        requiresSessionRefresh = true
        changedAgents = nonEmptyStringList(ackRecord.changed)
      } else if (ackRecord.applied === true) {
        addedAgents = nonEmptyStringList(ackRecord.added)
        updatedAgents = nonEmptyStringList(ackRecord.updated)
        removedAgents = nonEmptyStringList(ackRecord.removed)
      }
    }
  }

  return {
    ...(addedAgents && addedAgents.length > 0 ? { addedAgents } : {}),
    ...(updatedAgents && updatedAgents.length > 0 ? { updatedAgents } : {}),
    ...(removedAgents && removedAgents.length > 0 ? { removedAgents } : {}),
    requiresSessionRefresh,
    ...(changedAgents && changedAgents.length > 0 ? { changedAgents } : {})
  }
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
