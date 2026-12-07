import { existsSync, readdirSync } from 'node:fs'
import { posix } from 'node:path'

import { isRecord } from '../../../shared/guards'
import {
  LOCAL_RESOURCE_HOST_ID,
  RESOURCE_SHARING_MODES,
  type HostResourceStoreConfig,
  type HostStorageProbeResult,
  type ResourceSharingMode,
  type SharedAssetRecord
} from '../../../shared/sharedReferenceTypes'
import type { PhiHostRequestContext } from '../engine/types'
import type { Project } from '../projects'
import { getPhiAgentDir } from '../runtime-paths'
import type { ResourceHostContext } from '../wrappers/composition/job-types'
import type { RemoteTarget } from '../wrappers/composition/remote-job'
import { probeUnconfiguredRemoteHostForSharedAssets } from '../wrappers/composition/shared-assets-remote'
import type { ResolvedRemoteTarget } from '../wrappers/remote-connection-resolver'
import {
  connectRemoteSshSession,
  shellQuote,
  type RemoteSshSession
} from '../wrappers/remote-ssh-session'
import * as hostConfig from './host-config-store'
import * as localStore from './local-store'
import * as registryCache from './remote-registry-cache'
import { listRemoteSharedAssets, remoteAssetPayloadDir } from './remote-store'
import { RESOURCE_HOST_METHODS } from './resource-tools'

export { RESOURCE_HOST_METHODS }
export type { ResourceHostContext }

const MAX_SHALLOW_ENTRIES = 50
const SHARING_MODE_SET = new Set<string>(RESOURCE_SHARING_MODES)
export const REMOTE_ASSET_VERIFICATION_NOTE =
  'Remote asset paths are verified on the cluster before wrapper_run reuses them.'

export type ResourceHostTarget =
  | { remote: false }
  | {
      remote: true
      hostProfileId: string
      remoteTarget: RemoteTarget
    }

export interface ShallowReadOnlyRootListing {
  root: string
  entries: string[]
}

export type SharedResourceSearchHit = Omit<
  SharedAssetRecord,
  'schemaVersion' | 'payloadRelativePath'
> & { payloadPath: string }

export interface SearchSharedResourcesInput {
  kind?: string
  query?: string
  refresh?: boolean
  target: ResourceHostTarget
  agentDir?: string
  cacheMaxAgeMs?: number
}

export interface SearchSharedResourcesResult {
  hostProfileId: string
  remote: boolean
  configured: boolean
  sharingMode?: ResourceSharingMode
  writableRoot?: string
  fromCache?: boolean
  assets: SharedResourceSearchHit[]
  readOnlyRoots: ShallowReadOnlyRootListing[]
  probe?: HostStorageProbeResult
  recommendation?: string
  note?: string
}

export interface ConfigureHostResourceStoreInput {
  hostProfileId?: string
  writableRoot?: string
  sharingMode: ResourceSharingMode
  readOnlyRoots?: string[]
  target: ResourceHostTarget
  agentDir?: string
}

export interface ConfigureHostResourceStoreResult {
  ok: true
  hostProfileId: string
  config: HostResourceStoreConfig
}

const normalizeEntries = (items: readonly string[], maxEntries: number): string[] =>
  items
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && !name.startsWith('.'))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, maxEntries)

async function listOneShallowRoot(
  root: string,
  maxEntries: number,
  remoteSession?: RemoteSshSession
): Promise<ShallowReadOnlyRootListing> {
  try {
    if (!remoteSession) {
      return {
        root,
        entries: existsSync(root) ? normalizeEntries(readdirSync(root), maxEntries) : []
      }
    }
    const cmd = `root=${shellQuote(root)}; [ -d "$root" ] && LC_ALL=C ls -1 -- "$root" 2>/dev/null | head -n ${maxEntries} || true`
    const res = await remoteSession.exec(cmd)
    return {
      root,
      entries: res.code === 0 ? normalizeEntries(res.stdout.split(/\r?\n/), maxEntries) : []
    }
  } catch {
    return { root, entries: [] }
  }
}

export async function listShallowReadOnlyRootEntries(
  roots: readonly string[],
  options: { remoteSession?: RemoteSshSession; maxEntries?: number } = {}
): Promise<ShallowReadOnlyRootListing[]> {
  const maxEntries = Math.max(1, options.maxEntries ?? MAX_SHALLOW_ENTRIES)
  const listings: ShallowReadOnlyRootListing[] = []
  for (const root of roots) {
    listings.push(await listOneShallowRoot(root, maxEntries, options.remoteSession))
  }
  return listings
}

const toSearchHit = (record: SharedAssetRecord, payloadPath: string): SharedResourceSearchHit => ({
  assetId: record.assetId,
  kind: record.kind,
  fingerprint: record.fingerprint,
  wrapperId: record.wrapperId,
  outputId: record.outputId,
  outputType: record.outputType,
  payloadPath,
  toolVersionFingerprint: record.toolVersionFingerprint,
  platform: { os: record.platform.os, arch: record.platform.arch },
  keyParams: record.keyParams,
  ...(record.labels ? { labels: record.labels } : {}),
  ...(record.upstreamAssetIds ? { upstreamAssetIds: record.upstreamAssetIds } : {}),
  ...(record.sizeBytes !== undefined ? { sizeBytes: record.sizeBytes } : {}),
  createdAt: record.createdAt,
  ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt } : {})
})

function matchesQuery(hit: SharedResourceSearchHit, words: readonly string[]): boolean {
  if (words.length === 0) return true
  const hay = [
    hit.assetId,
    hit.kind,
    hit.wrapperId,
    JSON.stringify(hit.labels ?? {}),
    JSON.stringify(hit.keyParams),
    hit.payloadPath
  ]
    .join(' ')
    .toLowerCase()
  return words.every((word) => hay.includes(word))
}

function mapHits(
  records: readonly SharedAssetRecord[],
  resolvePath: (record: SharedAssetRecord) => string,
  kind?: string,
  query?: string
): SharedResourceSearchHit[] {
  const wantedKind = kind?.trim().toLowerCase()
  const words = (query?.trim().toLowerCase() ?? '').split(/\s+/).filter(Boolean)
  return records.flatMap((record) => {
    try {
      const hit = toSearchHit(record, resolvePath(record))
      if (wantedKind && hit.kind.toLowerCase() !== wantedKind) return []
      return matchesQuery(hit, words) ? [hit] : []
    } catch {
      return []
    }
  })
}

const remotePayloadPath = (writableRoot: string, record: SharedAssetRecord): string => {
  if (!localStore.isSafePayloadRelativePath(record.payloadRelativePath)) {
    throw new Error(`Unsafe payloadRelativePath: ${record.payloadRelativePath}`)
  }
  const payloadDir = remoteAssetPayloadDir(writableRoot, record.kind, record.fingerprint)
  return record.payloadRelativePath === '.'
    ? payloadDir
    : posix.join(payloadDir, record.payloadRelativePath.replace(/\\/g, '/'))
}

async function searchLocalResources(
  input: SearchSharedResourcesInput,
  agentDir: string
): Promise<SearchSharedResourcesResult> {
  const config = hostConfig.resolveLocalResourceStoreConfig(agentDir)
  const readOnlyRoots = await listShallowReadOnlyRootEntries(config.readOnlyRoots)
  const base = {
    hostProfileId: LOCAL_RESOURCE_HOST_ID,
    remote: false,
    configured: true,
    sharingMode: config.sharingMode,
    readOnlyRoots
  }
  if (config.sharingMode === 'disabled' || !config.writableRoot) return { ...base, assets: [] }
  const writableRoot = config.writableRoot
  const assets = mapHits(
    localStore.scanLocalSharedAssets(writableRoot),
    (record) =>
      localStore.resolveLocalPayloadPath(
        localStore.localAssetPayloadDir(writableRoot, record.kind, record.fingerprint),
        record.payloadRelativePath
      ),
    input.kind,
    input.query
  )
  return { ...base, writableRoot, assets }
}

async function listDisabledRemoteReadOnlyRoots(
  remoteTarget: RemoteTarget,
  roots: readonly string[]
): Promise<ShallowReadOnlyRootListing[]> {
  if (roots.length === 0) return []
  const connect = remoteTarget.connectImpl ?? connectRemoteSshSession
  let session: RemoteSshSession | undefined
  try {
    session = await connect(remoteTarget.connection)
    return await listShallowReadOnlyRootEntries(roots, { remoteSession: session })
  } catch {
    return roots.map((root) => ({ root, entries: [] }))
  } finally {
    await session?.close().catch(() => undefined)
  }
}

async function fetchRemoteAssetsAndRoots(input: {
  hostProfileId: string
  remoteTarget: RemoteTarget
  config: HostResourceStoreConfig & { writableRoot: string }
  agentDir: string
  refresh: boolean
  cacheMaxAgeMs?: number
}): Promise<{
  records: SharedAssetRecord[]
  readOnlyRoots: ShallowReadOnlyRootListing[]
  fromCache: boolean
}> {
  const { hostProfileId, remoteTarget, config, agentDir, refresh, cacheMaxAgeMs } = input
  const cached = refresh
    ? undefined
    : registryCache.readRemoteRegistryCache(hostProfileId, config.writableRoot, agentDir, {
        ...(cacheMaxAgeMs !== undefined ? { maxAgeMs: cacheMaxAgeMs } : {}),
        expectedReadOnlyRoots: config.readOnlyRoots
      })
  if (cached) {
    return {
      records: cached.assets,
      readOnlyRoots:
        cached.readOnlyRoots ?? config.readOnlyRoots.map((root) => ({ root, entries: [] })),
      fromCache: true
    }
  }
  const connect = remoteTarget.connectImpl ?? connectRemoteSshSession
  let session: RemoteSshSession | undefined
  try {
    session = await connect(remoteTarget.connection)
    const records = await listRemoteSharedAssets(session, config.writableRoot)
    const readOnlyRoots =
      config.readOnlyRoots.length > 0
        ? await listShallowReadOnlyRootEntries(config.readOnlyRoots, { remoteSession: session })
        : []
    registryCache.writeRemoteRegistryCache(
      hostProfileId,
      config.writableRoot,
      records,
      agentDir,
      readOnlyRoots
    )
    return { records, readOnlyRoots, fromCache: false }
  } finally {
    await session?.close().catch(() => undefined)
  }
}

export async function searchSharedResources(
  input: SearchSharedResourcesInput
): Promise<SearchSharedResourcesResult> {
  const agentDir = input.agentDir ?? getPhiAgentDir()
  if (!input.target.remote) return searchLocalResources(input, agentDir)

  const { hostProfileId, remoteTarget } = input.target
  const config = hostConfig.readHostResourceStoreConfig(hostProfileId, agentDir)
  if (!config) {
    const probed = await probeUnconfiguredRemoteHostForSharedAssets({
      hostProfileId,
      remoteTarget,
      agentDir
    })
    return {
      hostProfileId,
      remote: true,
      configured: false,
      assets: [],
      readOnlyRoots: [],
      ...(probed?.probe ? { probe: probed.probe } : {}),
      recommendation:
        probed?.message ??
        `Shared reference store is not configured for remote host "${hostProfileId}".`
    }
  }
  if (config.sharingMode === 'disabled' || !config.writableRoot) {
    return {
      hostProfileId,
      remote: true,
      configured: true,
      sharingMode: config.sharingMode,
      assets: [],
      readOnlyRoots: await listDisabledRemoteReadOnlyRoots(remoteTarget, config.readOnlyRoots)
    }
  }
  const fetched = await fetchRemoteAssetsAndRoots({
    hostProfileId,
    remoteTarget,
    config: { ...config, writableRoot: config.writableRoot },
    agentDir,
    refresh: input.refresh === true,
    ...(input.cacheMaxAgeMs !== undefined ? { cacheMaxAgeMs: input.cacheMaxAgeMs } : {})
  })
  return {
    hostProfileId,
    remote: true,
    configured: true,
    sharingMode: config.sharingMode,
    writableRoot: config.writableRoot,
    fromCache: fetched.fromCache,
    assets: mapHits(
      fetched.records,
      (r) => remotePayloadPath(config.writableRoot!, r),
      input.kind,
      input.query
    ),
    readOnlyRoots: fetched.readOnlyRoots,
    note: REMOTE_ASSET_VERIFICATION_NOTE
  }
}

export function configureHostResourceStore(
  input: ConfigureHostResourceStoreInput
): ConfigureHostResourceStoreResult {
  const agentDir = input.agentDir ?? getPhiAgentDir()
  const expectedHostId = input.target.remote ? input.target.hostProfileId : LOCAL_RESOURCE_HOST_ID
  if (input.hostProfileId !== undefined && input.hostProfileId.trim() !== expectedHostId) {
    throw new Error(
      `Cannot configure shared resource store for "${input.hostProfileId.trim() || input.hostProfileId}" from target host "${expectedHostId}"`
    )
  }
  hostConfig.saveHostResourceStoreConfig(
    expectedHostId,
    {
      ...(input.sharingMode !== 'disabled' && input.writableRoot !== undefined
        ? { writableRoot: input.writableRoot }
        : {}),
      sharingMode: input.sharingMode,
      readOnlyRoots: input.readOnlyRoots ?? [],
      confirmedAt: new Date().toISOString()
    },
    agentDir
  )
  registryCache.clearRemoteRegistryCache(expectedHostId, agentDir)
  return {
    ok: true,
    hostProfileId: expectedHostId,
    config: hostConfig.readHostResourceStoreConfig(expectedHostId, agentDir)!
  }
}

export function buildResourceHostContext(
  base: { agentDir: string; originSessionId?: string },
  resolveProjectForRun?: (originSessionId?: string) => Project | null | undefined,
  resolveRemote?: (request: {
    originSessionId?: string
  }) => ResolvedRemoteTarget | { reason: string }
): ResourceHostContext {
  const project = resolveProjectForRun?.(base.originSessionId)
  if (resolveProjectForRun && base.originSessionId && project === undefined) {
    throw new Error('Unable to verify the session or project for shared reference access.')
  }
  const isSsh = project?.location.kind === 'ssh'
  if (!isSsh && (resolveProjectForRun || !resolveRemote)) {
    return { agentDir: base.agentDir, remote: false }
  }
  const resolved = resolveRemote?.({ originSessionId: base.originSessionId })
  if (resolved && !('reason' in resolved)) {
    return {
      agentDir: base.agentDir,
      remote: true,
      hostProfileId: resolved.hostProfileId,
      remoteTarget: resolved.target
    }
  }
  if (isSsh) {
    throw new Error(resolved?.reason ?? 'Remote host connection is unavailable for this project.')
  }
  return { agentDir: base.agentDir, remote: false }
}

function optionalBoundedString(
  params: Record<string, unknown>,
  key: string,
  maxLength: number
): string | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new Error(`Invalid parameter: ${key}`)
  }
  return value.trim() || undefined
}

export function createResourceHostHandlers(options: {
  resolveContext(context: PhiHostRequestContext | undefined): ResourceHostContext
}): Record<string, (params: unknown, context?: PhiHostRequestContext) => Promise<unknown>> {
  const targetOf = (ctx: ResourceHostContext): ResourceHostTarget =>
    ctx.remote
      ? { remote: true, hostProfileId: ctx.hostProfileId, remoteTarget: ctx.remoteTarget }
      : { remote: false }

  return {
    [RESOURCE_HOST_METHODS.search]: async (params, context) => {
      const resolved = options.resolveContext(context)
      const record = isRecord(params) ? params : {}
      const kind = optionalBoundedString(record, 'kind', 128)
      const query = optionalBoundedString(record, 'query', 500)
      if (record.refresh !== undefined && typeof record.refresh !== 'boolean') {
        throw new Error('Invalid parameter: refresh')
      }
      return searchSharedResources({
        ...(kind ? { kind } : {}),
        ...(query ? { query } : {}),
        ...(record.refresh !== undefined ? { refresh: record.refresh } : {}),
        target: targetOf(resolved),
        agentDir: resolved.agentDir
      })
    },
    [RESOURCE_HOST_METHODS.configure]: async (params, context) => {
      const resolved = options.resolveContext(context)
      if (!isRecord(params)) throw new Error('Invalid resource store configuration request')
      const sharingMode =
        typeof params.sharingMode === 'string' && SHARING_MODE_SET.has(params.sharingMode)
          ? (params.sharingMode as ResourceSharingMode)
          : undefined
      if (!sharingMode) {
        throw new Error(`Invalid resource sharingMode: ${String(params.sharingMode)}`)
      }
      const hostProfileId = optionalBoundedString(params, 'hostProfileId', 256)
      const writableRoot = optionalBoundedString(params, 'writableRoot', 4096)
      if (
        params.readOnlyRoots !== undefined &&
        (!Array.isArray(params.readOnlyRoots) ||
          params.readOnlyRoots.length > 64 ||
          params.readOnlyRoots.some((item) => typeof item !== 'string' || item.length > 4096))
      ) {
        throw new Error('Invalid parameter: readOnlyRoots')
      }
      return configureHostResourceStore({
        ...(hostProfileId ? { hostProfileId } : {}),
        ...(writableRoot ? { writableRoot } : {}),
        sharingMode,
        ...(params.readOnlyRoots !== undefined ? { readOnlyRoots: params.readOnlyRoots } : {}),
        target: targetOf(resolved),
        agentDir: resolved.agentDir
      })
    }
  }
}
