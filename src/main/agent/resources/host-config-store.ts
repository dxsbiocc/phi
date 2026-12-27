import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, posix } from 'node:path'

import { isRecord } from '../../../shared/guards'
import {
  LOCAL_RESOURCE_HOST_ID,
  RESOURCE_SHARING_MODES,
  type HostResourceStoreConfig,
  type ResourceSharingMode
} from '../../../shared/sharedReferenceTypes'
import { assertValidHostProfileId, isValidHostProfileId } from '../remote-host-profile-id'
import { getPhiAgentDir } from '../runtime-paths'

const STORE_FILE = 'resource-stores.json'
const STORE_VERSION = 1
const SHARING_MODE_SET = new Set<string>(RESOURCE_SHARING_MODES)

interface ResourceConfigStoreDocument {
  version: number
  entries: Readonly<Record<string, HostResourceStoreConfig>>
}

const validHostProfileId = isValidHostProfileId

function checkedHostProfileId(value: string): string {
  return assertValidHostProfileId(value, 'Invalid host profile ID for resource store')
}

function stripTrailingSlashes(value: string): string {
  if (/^[a-zA-Z]:[\\/]+$/.test(value)) return `${value.slice(0, 2)}${value[2]}`
  if (/^\/+$/.test(value)) return '/'
  return value.replace(/[\\/]+$/, '')
}

function expandLocalHomePath(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(homedir(), value.slice(2))
  }
  return value
}

/** Validates and normalizes an absolute store path without NUL, newlines, or `..` segments. */
export function normalizeResourceStorePath(
  raw: unknown,
  fieldName = 'path',
  options?: { expandHome?: boolean }
): string {
  if (typeof raw !== 'string') throw new Error(`${fieldName} must be a non-empty absolute path`)
  const rawTrimmed = raw.trim()
  if (!rawTrimmed || /[\0\r\n]/.test(rawTrimmed)) {
    throw new Error(`${fieldName} must not be empty or contain NUL/newlines`)
  }
  const trimmed = options?.expandHome ? expandLocalHomePath(rawTrimmed) : rawTrimmed
  const absolute = isAbsolute(trimmed) || trimmed.startsWith('/')
  if (!absolute) throw new Error(`${fieldName} must be an absolute path: ${trimmed}`)
  const segments = trimmed.split(/[\\/]+/)
  if (segments.some((segment) => segment === '..')) {
    throw new Error(`${fieldName} must not contain ".." segments: ${trimmed}`)
  }
  return stripTrailingSlashes(trimmed)
}

function normalizeSharingMode(raw: unknown): ResourceSharingMode {
  if (typeof raw !== 'string' || !SHARING_MODE_SET.has(raw)) {
    throw new Error(`Invalid resource sharingMode: ${String(raw)}`)
  }
  return raw as ResourceSharingMode
}

function normalizeReadOnlyRoots(raw: unknown, options?: { expandHome?: boolean }): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('readOnlyRoots must be an array of absolute paths')
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    const normalized = normalizeResourceStorePath(item, 'readOnlyRoots[]', options)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

function normalizeConfirmedAt(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string' || /[\0\r\n]/.test(raw)) {
    throw new Error('confirmedAt must be a valid timestamp string')
  }
  return raw.trim() || undefined
}

export function normalizeHostResourceStoreConfig(
  raw: unknown,
  options?: { expandHome?: boolean }
): HostResourceStoreConfig {
  if (!isRecord(raw)) throw new Error('Host resource store config must be an object')
  const sharingMode = normalizeSharingMode(raw.sharingMode)
  const hasWritable =
    raw.writableRoot !== undefined && raw.writableRoot !== null && raw.writableRoot !== ''
  const writableRoot = hasWritable
    ? normalizeResourceStorePath(raw.writableRoot, 'writableRoot', options)
    : undefined
  if (sharingMode !== 'disabled' && !writableRoot) {
    throw new Error('writableRoot is required unless sharingMode is "disabled"')
  }
  const readOnlyRoots = normalizeReadOnlyRoots(raw.readOnlyRoots, options)
  const confirmedAt = normalizeConfirmedAt(raw.confirmedAt)
  return {
    ...(writableRoot ? { writableRoot } : {}),
    sharingMode,
    readOnlyRoots,
    ...(confirmedAt ? { confirmedAt } : {})
  }
}

function readStore(agentDir: string): ResourceConfigStoreDocument {
  const path = resourceConfigStorePath(agentDir)
  if (!existsSync(path)) return { version: STORE_VERSION, entries: {} }
  try {
    const document: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isRecord(document) || document.version !== STORE_VERSION || !isRecord(document.entries)) {
      return { version: STORE_VERSION, entries: {} }
    }
    const entries = Object.fromEntries(
      Object.entries(document.entries).flatMap(([id, value]) => {
        if (!validHostProfileId(id)) return []
        try {
          return [[id, normalizeHostResourceStoreConfig(value)]]
        } catch {
          return []
        }
      })
    )
    return { version: STORE_VERSION, entries }
  } catch {
    return { version: STORE_VERSION, entries: {} }
  }
}

function writeStore(agentDir: string, store: ResourceConfigStoreDocument): void {
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  const target = resourceConfigStorePath(agentDir)
  const temporary = join(agentDir, `.${STORE_FILE}.${process.pid}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx'
    })
    renameSync(temporary, target)
    chmodSync(target, 0o600)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function resourceConfigStorePath(agentDir = getPhiAgentDir()): string {
  return join(agentDir, STORE_FILE)
}

export function readHostResourceStoreConfig(
  hostProfileId: string,
  agentDir = getPhiAgentDir()
): HostResourceStoreConfig | undefined {
  return readStore(agentDir).entries[checkedHostProfileId(hostProfileId)]
}

export function saveHostResourceStoreConfig(
  hostProfileId: string,
  config: HostResourceStoreConfig | null | undefined,
  agentDir = getPhiAgentDir()
): void {
  const id = checkedHostProfileId(hostProfileId)
  const store = readStore(agentDir)
  const entries: Record<string, HostResourceStoreConfig> = { ...store.entries }
  if (config === null || config === undefined) {
    delete entries[id]
  } else {
    entries[id] = normalizeHostResourceStoreConfig(config, {
      expandHome: id === LOCAL_RESOURCE_HOST_ID
    })
  }
  writeStore(agentDir, { version: STORE_VERSION, entries })
}

export function listHostResourceStoreConfigs(
  agentDir = getPhiAgentDir()
): Record<string, HostResourceStoreConfig> {
  return { ...readStore(agentDir).entries }
}

export function resolveLocalResourceStoreConfig(
  agentDir = getPhiAgentDir()
): HostResourceStoreConfig {
  const saved = readHostResourceStoreConfig(LOCAL_RESOURCE_HOST_ID, agentDir)
  if (saved) return saved
  return {
    writableRoot: normalizeResourceStorePath(join(agentDir, 'resources'), 'writableRoot'),
    sharingMode: 'user',
    readOnlyRoots: []
  }
}

export function getAllowedSharedReadRoots(
  config: HostResourceStoreConfig | undefined,
  options?: { posixMode?: boolean }
): string[] {
  if (!config) return []
  const posixMode = options?.posixMode === true
  const roots: string[] = []
  const seen = new Set<string>()
  const add = (candidate: string): void => {
    const normalized = stripTrailingSlashes(candidate)
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    roots.push(normalized)
  }
  if (config.sharingMode !== 'disabled' && config.writableRoot) {
    const assetsRoot = posixMode
      ? posix.join(config.writableRoot, 'assets')
      : join(config.writableRoot, 'assets')
    add(assetsRoot)
  }
  for (const root of config.readOnlyRoots) {
    add(root)
  }
  return roots
}
