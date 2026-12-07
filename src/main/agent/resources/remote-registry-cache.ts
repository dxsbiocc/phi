import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'

import { isRecord } from '../../../shared/guards'
import type { SharedAssetRecord } from '../../../shared/sharedReferenceTypes'
import { getPhiAgentDir } from '../runtime-paths'
import { normalizeResourceStorePath } from './host-config-store'
import { parseSharedAssetRecord } from './local-store'

const CACHE_DIR_NAME = 'remote-resource-cache'
const CACHE_VERSION = 1

export const DEFAULT_REMOTE_REGISTRY_CACHE_TTL_MS = 5 * 60 * 1000

export interface CachedReadOnlyRootListing {
  root: string
  entries: string[]
}

export interface RemoteRegistryCacheEntry {
  version: 1
  hostProfileId: string
  writableRoot: string
  fetchedAt: string
  assets: SharedAssetRecord[]
  readOnlyRoots?: CachedReadOnlyRootListing[]
}

export interface ReadRemoteRegistryCacheOptions {
  maxAgeMs?: number
  nowMs?: number
  expectedReadOnlyRoots?: readonly string[]
}

function sanitizeHostProfileId(hostProfileId: string): string {
  if (!hostProfileId || /[\0\r\n]/.test(hostProfileId)) {
    throw new Error('Invalid host profile ID for remote registry cache')
  }
  const safeBase = hostProfileId
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 64)
  const digest = createHash('sha256').update(hostProfileId).digest('hex').slice(0, 12)
  return safeBase ? `${safeBase}-${digest}` : `host-${digest}`
}

function cacheDir(agentDir: string): string {
  return join(agentDir, CACHE_DIR_NAME)
}

export function remoteRegistryCachePath(
  hostProfileId: string,
  agentDir = getPhiAgentDir()
): string {
  return join(cacheDir(agentDir), `${sanitizeHostProfileId(hostProfileId)}.json`)
}

function isRawCacheEntry(raw: unknown, hostProfileId: string): raw is Record<string, unknown> {
  return (
    isRecord(raw) &&
    raw.version === CACHE_VERSION &&
    raw.hostProfileId === hostProfileId &&
    typeof raw.writableRoot === 'string' &&
    typeof raw.fetchedAt === 'string' &&
    Array.isArray(raw.assets)
  )
}

function parseCachedReadOnlyRoots(raw: unknown): CachedReadOnlyRootListing[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: CachedReadOnlyRootListing[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.root !== 'string' || !Array.isArray(item.entries)) continue
    out.push({
      root: item.root,
      entries: item.entries.filter((e): e is string => typeof e === 'string')
    })
  }
  return out
}

function readOnlyRootsMatch(
  cached: readonly CachedReadOnlyRootListing[] | undefined,
  expected: readonly string[] | undefined
): boolean {
  if (!expected) return true
  if (!cached || cached.length !== expected.length) return false
  return expected.every((root, idx) => cached[idx]?.root === root)
}

export function readRemoteRegistryCache(
  hostProfileId: string,
  writableRoot: string,
  agentDir = getPhiAgentDir(),
  options: ReadRemoteRegistryCacheOptions = {}
): RemoteRegistryCacheEntry | undefined {
  const normalizedRoot = normalizeResourceStorePath(writableRoot, 'writableRoot')
  const path = remoteRegistryCachePath(hostProfileId, agentDir)
  if (!existsSync(path)) return undefined
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isRawCacheEntry(raw, hostProfileId)) return undefined
    const cachedRoot = normalizeResourceStorePath(raw.writableRoot, 'writableRoot')
    if (cachedRoot !== normalizedRoot) return undefined
    const readOnlyRoots = parseCachedReadOnlyRoots(raw.readOnlyRoots)
    if (!readOnlyRootsMatch(readOnlyRoots, options.expectedReadOnlyRoots)) return undefined
    const fetchedMs = Date.parse(raw.fetchedAt as string)
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_REMOTE_REGISTRY_CACHE_TTL_MS
    if (!Number.isFinite(fetchedMs) || (options.nowMs ?? Date.now()) - fetchedMs > maxAgeMs) {
      return undefined
    }
    const assets = (raw.assets as unknown[]).flatMap((item) => {
      const parsed = parseSharedAssetRecord(item)
      return parsed ? [parsed] : []
    })
    return {
      version: 1,
      hostProfileId,
      writableRoot: cachedRoot,
      fetchedAt: raw.fetchedAt as string,
      assets,
      ...(readOnlyRoots ? { readOnlyRoots } : {})
    }
  } catch {
    return undefined
  }
}

export function writeRemoteRegistryCache(
  hostProfileId: string,
  writableRoot: string,
  assets: readonly SharedAssetRecord[],
  agentDir = getPhiAgentDir(),
  readOnlyRoots?: readonly CachedReadOnlyRootListing[]
): RemoteRegistryCacheEntry {
  const normalizedRoot = normalizeResourceStorePath(writableRoot, 'writableRoot')
  const validAssets = assets.flatMap((item) => {
    const parsed = parseSharedAssetRecord(item)
    return parsed ? [parsed] : []
  })
  const entry: RemoteRegistryCacheEntry = {
    version: 1,
    hostProfileId,
    writableRoot: normalizedRoot,
    fetchedAt: new Date().toISOString(),
    assets: validAssets,
    ...(readOnlyRoots
      ? { readOnlyRoots: readOnlyRoots.map((r) => ({ ...r, entries: [...r.entries] })) }
      : {})
  }
  const dir = cacheDir(agentDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = remoteRegistryCachePath(hostProfileId, agentDir)
  const temp = join(
    dir,
    `.${sanitizeHostProfileId(hostProfileId)}.${process.pid}.${randomUUID()}.tmp`
  )
  try {
    writeFileSync(temp, `${JSON.stringify(entry, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx'
    })
    renameSync(temp, target)
    chmodSync(target, 0o600)
  } finally {
    rmSync(temp, { force: true })
  }
  return entry
}

export function clearRemoteRegistryCache(hostProfileId: string, agentDir = getPhiAgentDir()): void {
  rmSync(remoteRegistryCachePath(hostProfileId, agentDir), { force: true })
}
