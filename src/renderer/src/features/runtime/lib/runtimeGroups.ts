import type { AnalysisJupyterRuntimeStatus } from '../../../types'

export interface RuntimeServerEntry {
  projectCwd: string
  runtimeStatus: AnalysisJupyterRuntimeStatus | null
  current: boolean
}

export interface RuntimeServerGroup {
  key: string
  kind: 'local' | 'ssh'
  label: string
  entries: RuntimeServerEntry[]
}

/** Ignore polling timestamps while retaining changes to service state and connected notebooks. */
export function runtimeStatusesSnapshot(statuses: readonly AnalysisJupyterRuntimeStatus[]): string {
  return JSON.stringify(
    statuses.map(({ server, notebooks }) => [
      server.projectCwd,
      server.runtimeKind,
      server.state,
      server.serverLabel,
      server.pid,
      server.port,
      server.remotePort,
      server.hasEndpoint,
      server.message,
      server.messageCode,
      server.messageParams,
      server.cleanupUnconfirmed,
      server.canAbandonCleanup,
      notebooks.sessions.map((session) => [
        session.projectCwd,
        session.notebookPath,
        session.sessionId,
        session.state,
        session.kernelName,
        session.kernelDisplayName
      ])
    ])
  )
}

function sshHostKey(serverLabel?: string): string {
  const host = serverLabel?.trim().toLowerCase() ?? ''
  return host ? `ssh:${host}` : ''
}

function mergeRuntimeStatuses(
  primary: AnalysisJupyterRuntimeStatus | null,
  incoming: AnalysisJupyterRuntimeStatus
): AnalysisJupyterRuntimeStatus {
  if (!primary) return incoming
  const seen = new Set(
    primary.notebooks.sessions.map((session) => `${session.projectCwd}\0${session.notebookPath}`)
  )
  const extraSessions = incoming.notebooks.sessions.filter(
    (session) => !seen.has(`${session.projectCwd}\0${session.notebookPath}`)
  )
  if (extraSessions.length === 0) return primary
  const sessions = [...primary.notebooks.sessions, ...extraSessions]
  return {
    ...primary,
    notebooks: {
      activeSessionCount: sessions.length,
      busySessionCount: sessions.filter((session) => session.state === 'busy').length,
      sessions
    }
  }
}

function groupIdentity(
  entry: { kind: 'local' | 'ssh'; serverLabel?: string },
  localLabel: string,
  remoteFallbackLabel: string
): Pick<RuntimeServerGroup, 'key' | 'kind' | 'label'> {
  if (entry.kind === 'local') return { key: 'local', kind: 'local', label: localLabel }
  const host = entry.serverLabel?.trim()
  return {
    key: `ssh:${host?.toLowerCase() ?? ''}`,
    kind: 'ssh',
    label: host || remoteFallbackLabel
  }
}

type TaggedRuntimeEntry = RuntimeServerEntry & {
  kind: 'local' | 'ssh'
  serverLabel?: string
}

function findMatchedAdditional(
  additional: readonly AnalysisJupyterRuntimeStatus[],
  currentServerCwd: string | undefined,
  currentHostKey: string
): AnalysisJupyterRuntimeStatus | undefined {
  return (
    additional.find(({ server }) => server.projectCwd === currentServerCwd) ??
    (currentHostKey
      ? additional.find(
          ({ server }) =>
            server.runtimeKind === 'ssh' && sshHostKey(server.serverLabel) === currentHostKey
        )
      : undefined)
  )
}

function collectAdditionalEntries(input: {
  additional: readonly AnalysisJupyterRuntimeStatus[]
  matchedAdditional: AnalysisJupyterRuntimeStatus | undefined
  currentEntry: TaggedRuntimeEntry
  currentHostKey: string
  projectCwd: string
  currentServerCwd: string | undefined
}): TaggedRuntimeEntry[] {
  const {
    additional,
    matchedAdditional,
    currentEntry,
    currentHostKey,
    projectCwd,
    currentServerCwd
  } = input
  const extraEntries: TaggedRuntimeEntry[] = []
  const remoteByHost = new Map<string, TaggedRuntimeEntry>()
  if (currentEntry.kind === 'ssh' && currentHostKey) {
    remoteByHost.set(currentHostKey, currentEntry)
  }

  for (const status of additional) {
    if (status === matchedAdditional) continue
    const kind = status.server.runtimeKind ?? ('local' as const)
    if (kind === 'ssh') {
      const hostKey = sshHostKey(status.server.serverLabel)
      const existing = hostKey ? remoteByHost.get(hostKey) : undefined
      if (existing) {
        existing.runtimeStatus = mergeRuntimeStatuses(existing.runtimeStatus, status)
        continue
      }
      const entry: TaggedRuntimeEntry = {
        projectCwd: status.server.projectCwd,
        runtimeStatus: status,
        current: false,
        kind: 'ssh',
        serverLabel: status.server.serverLabel
      }
      if (hostKey) remoteByHost.set(hostKey, entry)
      extraEntries.push(entry)
      continue
    }
    if (status.server.projectCwd === projectCwd || status.server.projectCwd === currentServerCwd) {
      continue
    }
    extraEntries.push({
      projectCwd: status.server.projectCwd,
      runtimeStatus: status,
      current: false,
      kind: 'local',
      serverLabel: status.server.serverLabel
    })
  }
  return extraEntries
}

function buildRuntimeGroups(
  entries: TaggedRuntimeEntry[],
  localLabel: string,
  remoteFallbackLabel: string
): RuntimeServerGroup[] {
  const groups = new Map<string, RuntimeServerGroup>()
  for (const entry of entries) {
    const { key, kind, label } = groupIdentity(entry, localLabel, remoteFallbackLabel)
    const existing = groups.get(key)
    if (existing) existing.entries.push(entry)
    else groups.set(key, { key, kind, label, entries: [entry] })
  }
  const ordered = [...groups.values()]
  return [
    ...ordered.filter((group) => group.kind === 'local'),
    ...ordered.filter((group) => group.kind === 'ssh')
  ]
}

export function groupRuntimeStatuses(input: {
  projectCwd: string
  runtimeStatus: AnalysisJupyterRuntimeStatus | null
  currentRuntimeKind?: 'local' | 'ssh'
  currentServerLabel?: string
  currentCanonicalCwd?: string
  additionalRuntimeStatuses?: AnalysisJupyterRuntimeStatus[]
  localLabel: string
  remoteFallbackLabel: string
}): RuntimeServerGroup[] {
  const currentKind = input.runtimeStatus?.server.runtimeKind ?? input.currentRuntimeKind ?? 'local'
  const currentServerLabel = input.runtimeStatus?.server.serverLabel ?? input.currentServerLabel
  const currentHostKey = currentKind === 'ssh' ? sshHostKey(currentServerLabel) : ''
  const currentServerCwd = input.runtimeStatus?.server.projectCwd ?? input.currentCanonicalCwd
  const additional = input.additionalRuntimeStatuses ?? []
  const matchedAdditional = findMatchedAdditional(additional, currentServerCwd, currentHostKey)
  const mergedCurrentStatus = matchedAdditional
    ? input.runtimeStatus
      ? mergeRuntimeStatuses(matchedAdditional, input.runtimeStatus)
      : matchedAdditional
    : input.runtimeStatus
  const currentEntry: TaggedRuntimeEntry = {
    projectCwd: input.projectCwd,
    runtimeStatus: mergedCurrentStatus,
    current: true,
    kind: (mergedCurrentStatus?.server.runtimeKind ?? currentKind) as 'local' | 'ssh',
    serverLabel: mergedCurrentStatus?.server.serverLabel ?? currentServerLabel
  }
  const extraEntries = collectAdditionalEntries({
    additional,
    matchedAdditional,
    currentEntry,
    currentHostKey,
    projectCwd: input.projectCwd,
    currentServerCwd
  })
  return buildRuntimeGroups(
    [currentEntry, ...extraEntries],
    input.localLabel,
    input.remoteFallbackLabel
  )
}
