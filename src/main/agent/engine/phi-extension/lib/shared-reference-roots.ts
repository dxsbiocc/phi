import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

import { isRecord } from './common'

const RESOURCE_STORES_FILE = 'resource-stores.json'
const LOCAL_RESOURCE_HOST_ID = 'local'

const resourceStoreConfigCache = new Map<
  string,
  {
    ino: number
    mtimeMs: number
    ctimeMs: number
    size: number
    value: Record<string, unknown> | undefined
  }
>()

export function expandHomePath(requested: string): string {
  if (requested === '~' || requested === '$HOME' || requested === '${HOME}') return homedir()
  if (requested.startsWith('~/') || requested.startsWith('~\\')) {
    return join(homedir(), requested.slice(2))
  }
  if (requested.startsWith('$HOME/') || requested.startsWith('$HOME\\')) {
    return join(homedir(), requested.slice(6))
  }
  if (requested.startsWith('${HOME}/') || requested.startsWith('${HOME}\\')) {
    return join(homedir(), requested.slice(8))
  }
  return requested
}

export function normalizeReadOnlyRoot(candidate: string): string | undefined {
  const trimmed = candidate.trim()
  if (!trimmed || trimmed.includes('\0')) return undefined
  const resolved = resolve(expandHomePath(trimmed))
  return resolved === sep ? undefined : resolved
}

function extractLocalResourceStoreRecord(parsed: unknown): Record<string, unknown> | undefined {
  if (!isRecord(parsed)) return undefined
  if (isRecord(parsed.entries) && isRecord(parsed.entries[LOCAL_RESOURCE_HOST_ID])) {
    return parsed.entries[LOCAL_RESOURCE_HOST_ID]
  }
  if (isRecord(parsed.hosts) && isRecord(parsed.hosts[LOCAL_RESOURCE_HOST_ID])) {
    return parsed.hosts[LOCAL_RESOURCE_HOST_ID]
  }
  if (isRecord(parsed.stores) && isRecord(parsed.stores[LOCAL_RESOURCE_HOST_ID])) {
    return parsed.stores[LOCAL_RESOURCE_HOST_ID]
  }
  if (isRecord(parsed[LOCAL_RESOURCE_HOST_ID])) {
    return parsed[LOCAL_RESOURCE_HOST_ID]
  }
  return undefined
}

function readLocalResourceStoreConfig(storePath: string): Record<string, unknown> | undefined {
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(storePath)
  } catch {
    resourceStoreConfigCache.delete(storePath)
    return undefined
  }
  const cached = resourceStoreConfigCache.get(storePath)
  if (
    cached &&
    cached.ino === stat.ino &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.size === stat.size
  ) {
    return cached.value
  }
  let value: Record<string, unknown> | undefined
  try {
    value = extractLocalResourceStoreRecord(JSON.parse(readFileSync(storePath, 'utf8')))
  } catch {
    value = undefined
  }
  resourceStoreConfigCache.set(storePath, {
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    value
  })
  return value
}

/**
 * Safely reads `<agentDir>/resource-stores.json` (when present) for the `local` host config
 * and returns its read-only shared reference roots: `<writableRoot>/assets` (when sharing
 * is enabled) plus any configured `readOnlyRoots`. When no explicit `local` config has been
 * saved yet, defaults to `<agentDir>/resources/assets` (mirroring `resolveLocalResourceStoreConfig`).
 * Pure `node:fs` only (safe for RPC/worker).
 */
export function sharedReferenceReadRoots(agentDir?: string): string[] {
  const effectiveAgentDir = agentDir || process.env.PI_CODING_AGENT_DIR || ''
  if (!effectiveAgentDir) return []
  const resolvedAgentDir = resolve(effectiveAgentDir)
  const storePath = join(resolvedAgentDir, RESOURCE_STORES_FILE)
  const defaultAssetsRoot = normalizeReadOnlyRoot(join(resolvedAgentDir, 'resources', 'assets'))
  const localConfig = readLocalResourceStoreConfig(storePath)
  if (!localConfig) {
    return defaultAssetsRoot ? [defaultAssetsRoot] : []
  }

  const roots: string[] = []
  const seen = new Set<string>()
  const addRoot = (rawPath: string): void => {
    const normalized = normalizeReadOnlyRoot(rawPath)
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    roots.push(normalized)
  }

  if (
    localConfig.sharingMode !== 'disabled' &&
    typeof localConfig.writableRoot === 'string' &&
    localConfig.writableRoot.trim()
  ) {
    addRoot(join(expandHomePath(localConfig.writableRoot.trim()), 'assets'))
  }

  if (Array.isArray(localConfig.readOnlyRoots)) {
    for (const entry of localConfig.readOnlyRoots) {
      if (typeof entry === 'string') addRoot(entry)
    }
  }

  return roots
}

export function collectSharedReferenceReadRoots(
  agentDir?: string,
  extraAllowedReadOnlyRoots?: readonly string[]
): string[] {
  const roots: string[] = []
  const seen = new Set<string>()
  const addRoot = (rawPath: string): void => {
    const normalized = normalizeReadOnlyRoot(rawPath)
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    roots.push(normalized)
  }

  for (const root of sharedReferenceReadRoots(agentDir)) addRoot(root)
  for (const root of extraAllowedReadOnlyRoots ?? []) addRoot(root)
  return roots
}
