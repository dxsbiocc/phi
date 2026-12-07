import {
  LOCAL_RESOURCE_HOST_ID,
  type HostResourceStoreConfig,
  type HostSharedResourceSnapshot,
  type HostStorageProbeResult,
  type ManagedResourceHostSummary
} from '../../../shared/sharedReferenceTypes'
import {
  getRemoteHostProfile,
  listAvailableRemoteHostProfiles,
  remoteConnectionConfigForProfile,
  type RemoteHostProfile
} from '../remote-hosts'
import { getPhiAgentDir } from '../runtime-paths'
import { readLatestCapabilityProfileForHost } from '../workspace-host/capability-profile-store'
import type { RemoteTarget } from '../wrappers/composition/remote-job'
import type { ConnectImpl } from '../wrappers/executor-remote'
import { connectRemoteSshSession, type RemoteSshSession } from '../wrappers/remote-ssh-session'
import {
  readHostResourceStoreConfig,
  resolveLocalResourceStoreConfig,
  saveHostResourceStoreConfig
} from './host-config-store'
import { deleteLocalSharedAsset } from './local-store'
import { clearRemoteRegistryCache } from './remote-registry-cache'
import { deleteRemoteSharedAsset } from './remote-store'
import { searchSharedResources } from './resource-host'
import { probeLocalStorage, probeRemoteStorage, type StorageProbeAnchor } from './storage-probe'

export interface InspectHostSharedResourcesInput {
  hostProfileId: string
  refresh?: boolean
  agentDir?: string
  connectImpl?: ConnectImpl
}

export interface ProbeHostSharedStorageInput {
  hostProfileId: string
  agentDir?: string
  connectImpl?: ConnectImpl
}

export interface SaveHostSharedResourceConfigInput {
  hostProfileId: string
  config: HostResourceStoreConfig
  agentDir?: string
}

export interface RemoveHostSharedAssetInput {
  hostProfileId: string
  kind: string
  fingerprint: string
  agentDir?: string
  connectImpl?: ConnectImpl
}

function checkedGovernanceHostId(raw: string): string {
  if (/[\0\r\n]/.test(raw)) {
    throw new Error('Invalid hostProfileId for shared reference governance')
  }
  const hostProfileId = raw.trim()
  if (!hostProfileId) {
    throw new Error('Invalid hostProfileId for shared reference governance')
  }
  return hostProfileId
}

function sumAssetSizes(assets: ReadonlyArray<{ sizeBytes?: number }>): number {
  return assets.reduce((sum, asset) => sum + (asset.sizeBytes ?? 0), 0)
}

function resolveRemoteGovernanceTarget(
  hostProfileId: string,
  agentDir: string,
  connectImpl?: ConnectImpl
): { profile: RemoteHostProfile; remoteTarget: RemoteTarget } {
  const profile =
    getRemoteHostProfile(hostProfileId, agentDir) ??
    listAvailableRemoteHostProfiles(agentDir).find((candidate) => candidate.id === hostProfileId)
  if (!profile) {
    throw new Error(`Remote host profile is unavailable: ${hostProfileId}`)
  }
  const cap = readLatestCapabilityProfileForHost(profile.hostAlias, { agentDir })
  const remoteTarget: RemoteTarget = {
    connection: remoteConnectionConfigForProfile(profile),
    workspaceRoot: cap?.helperManagedRoot ?? '/',
    agentDir,
    ...(connectImpl ? { connectImpl } : {})
  }
  return { profile, remoteTarget }
}

export function listManagedResourceHosts(
  agentDir = getPhiAgentDir()
): ManagedResourceHostSummary[] {
  const localEntry: ManagedResourceHostSummary = {
    hostProfileId: LOCAL_RESOURCE_HOST_ID,
    label: 'Local',
    remote: false,
    configured: true,
    config: resolveLocalResourceStoreConfig(agentDir)
  }
  const remoteEntries: ManagedResourceHostSummary[] = listAvailableRemoteHostProfiles(agentDir).map(
    (profile) => {
      const saved = readHostResourceStoreConfig(profile.id, agentDir)
      return {
        hostProfileId: profile.id,
        label: profile.label || profile.hostAlias,
        remote: true,
        configured: Boolean(saved),
        ...(saved ? { config: saved } : {})
      }
    }
  )
  return [localEntry, ...remoteEntries]
}

export async function inspectHostSharedResources(
  input: InspectHostSharedResourcesInput
): Promise<HostSharedResourceSnapshot> {
  const agentDir = input.agentDir ?? getPhiAgentDir()
  const hostProfileId = checkedGovernanceHostId(input.hostProfileId)

  if (hostProfileId === LOCAL_RESOURCE_HOST_ID) {
    const config = resolveLocalResourceStoreConfig(agentDir)
    const result = await searchSharedResources({
      target: { remote: false },
      agentDir
    })
    return {
      hostProfileId: LOCAL_RESOURCE_HOST_ID,
      remote: false,
      configured: true,
      config,
      assets: result.assets,
      totalSizeBytes: sumAssetSizes(result.assets),
      readOnlyRoots: result.readOnlyRoots,
      ...(result.note ? { note: result.note } : {})
    }
  }

  const config = readHostResourceStoreConfig(hostProfileId, agentDir)
  if (!config) {
    return {
      hostProfileId,
      remote: true,
      configured: false,
      assets: [],
      totalSizeBytes: 0,
      readOnlyRoots: []
    }
  }

  const { remoteTarget } = resolveRemoteGovernanceTarget(hostProfileId, agentDir, input.connectImpl)
  const result = await searchSharedResources({
    target: { remote: true, hostProfileId, remoteTarget },
    refresh: input.refresh === true,
    agentDir
  })
  return {
    hostProfileId,
    remote: true,
    configured: true,
    config,
    assets: result.assets,
    totalSizeBytes: sumAssetSizes(result.assets),
    readOnlyRoots: result.readOnlyRoots,
    ...(result.fromCache !== undefined ? { fromCache: result.fromCache } : {}),
    ...(result.note ? { note: result.note } : {})
  }
}

export async function probeHostSharedStorage(
  input: ProbeHostSharedStorageInput
): Promise<HostStorageProbeResult> {
  const agentDir = input.agentDir ?? getPhiAgentDir()
  const hostProfileId = checkedGovernanceHostId(input.hostProfileId)

  if (hostProfileId === LOCAL_RESOURCE_HOST_ID) {
    return probeLocalStorage(agentDir)
  }

  const { profile, remoteTarget } = resolveRemoteGovernanceTarget(
    hostProfileId,
    agentDir,
    input.connectImpl
  )
  const cap = readLatestCapabilityProfileForHost(profile.hostAlias, { agentDir })
  const anchors: StorageProbeAnchor[] = cap?.helperManagedRoot
    ? [{ source: 'runtimeRoot', path: cap.helperManagedRoot }]
    : []
  const connect = input.connectImpl ?? connectRemoteSshSession
  let session: RemoteSshSession | undefined
  try {
    session = await connect(remoteTarget.connection)
    return await probeRemoteStorage(session, hostProfileId, { anchors })
  } finally {
    await session?.close().catch(() => undefined)
  }
}

export function saveHostSharedResourceConfig(
  input: SaveHostSharedResourceConfigInput
): HostResourceStoreConfig {
  const agentDir = input.agentDir ?? getPhiAgentDir()
  const hostProfileId = checkedGovernanceHostId(input.hostProfileId)
  saveHostResourceStoreConfig(
    hostProfileId,
    {
      ...input.config,
      confirmedAt: new Date().toISOString()
    },
    agentDir
  )
  clearRemoteRegistryCache(hostProfileId, agentDir)
  return readHostResourceStoreConfig(hostProfileId, agentDir)!
}

export async function removeHostSharedAsset(
  input: RemoveHostSharedAssetInput
): Promise<{ deleted: boolean }> {
  const agentDir = input.agentDir ?? getPhiAgentDir()
  const hostProfileId = checkedGovernanceHostId(input.hostProfileId)

  if (hostProfileId === LOCAL_RESOURCE_HOST_ID) {
    const config = resolveLocalResourceStoreConfig(agentDir)
    if (config.sharingMode === 'disabled' || !config.writableRoot) {
      throw new Error('Local shared reference store is disabled or has no writableRoot configured')
    }
    const deleted = deleteLocalSharedAsset(config.writableRoot, input.kind, input.fingerprint)
    return { deleted }
  }

  const config = readHostResourceStoreConfig(hostProfileId, agentDir)
  if (!config || config.sharingMode === 'disabled' || !config.writableRoot) {
    throw new Error(`Shared reference store is not writable on remote host "${hostProfileId}"`)
  }
  const { remoteTarget } = resolveRemoteGovernanceTarget(hostProfileId, agentDir, input.connectImpl)
  const connect = input.connectImpl ?? connectRemoteSshSession
  let session: RemoteSshSession | undefined
  try {
    session = await connect(remoteTarget.connection)
    const deleted = await deleteRemoteSharedAsset(
      session,
      config.writableRoot,
      input.kind,
      input.fingerprint
    )
    clearRemoteRegistryCache(hostProfileId, agentDir)
    return { deleted }
  } finally {
    await session?.close().catch(() => undefined)
  }
}
