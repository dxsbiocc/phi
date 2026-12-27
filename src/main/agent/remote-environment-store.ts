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
import { join } from 'node:path'

import {
  normalizeRemoteEnvironmentToolPaths,
  type RemoteEnvironmentToolPaths
} from '../../shared/remoteEnvironmentTypes'
import type { RemoteContainerRuntime } from '../../shared/wrapperRemoteTypes'
import { assertValidHostProfileId, isValidHostProfileId } from './remote-host-profile-id'
import { getPhiAgentDir } from './runtime-paths'
import { isRecord } from '../../shared/guards'
const STORE_FILE = 'remote-environment-paths.json'
const STORE_VERSION = 1

const VALID_REMOTE_RUNTIMES: readonly RemoteContainerRuntime[] = ['singularity', 'docker', 'conda']

function isRemoteContainerRuntime(value: unknown): value is RemoteContainerRuntime {
  return typeof value === 'string' && (VALID_REMOTE_RUNTIMES as readonly string[]).includes(value)
}

interface RemoteEnvironmentStore {
  version: number
  entries: Readonly<Record<string, RemoteEnvironmentToolPaths>>
  preferredRuntimes: Readonly<Record<string, RemoteContainerRuntime>>
  toolDiscoveryState: Readonly<Record<string, { probedAt: string }>>
}

const validHostProfileId = isValidHostProfileId

function checkedHostProfileId(value: string): string {
  return assertValidHostProfileId(value, '远程主机档案 ID 无效')
}

function readStore(agentDir: string): RemoteEnvironmentStore {
  const path = remoteEnvironmentStorePath(agentDir)
  if (!existsSync(path)) {
    return { version: STORE_VERSION, entries: {}, preferredRuntimes: {}, toolDiscoveryState: {} }
  }
  try {
    const document: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isRecord(document) || document.version !== STORE_VERSION || !isRecord(document.entries)) {
      return { version: STORE_VERSION, entries: {}, preferredRuntimes: {}, toolDiscoveryState: {} }
    }
    const entries = Object.fromEntries(
      Object.entries(document.entries).flatMap(([id, value]) => {
        if (!validHostProfileId(id) || !isRecord(value)) return []
        try {
          const paths = normalizeRemoteEnvironmentToolPaths(value)
          return Object.keys(paths).length ? [[id, paths]] : []
        } catch {
          return []
        }
      })
    )
    const preferredRuntimes = isRecord(document.preferredRuntimes)
      ? Object.fromEntries(
          Object.entries(document.preferredRuntimes).filter(
            (entry): entry is [string, RemoteContainerRuntime] =>
              validHostProfileId(entry[0]) && isRemoteContainerRuntime(entry[1])
          )
        )
      : {}
    const toolDiscoveryState = isRecord(document.toolDiscoveryState)
      ? Object.fromEntries(
          Object.entries(document.toolDiscoveryState).flatMap(([id, value]) => {
            if (
              !validHostProfileId(id) ||
              !isRecord(value) ||
              typeof value.probedAt !== 'string' ||
              !value.probedAt.trim()
            ) {
              return []
            }
            return [[id, { probedAt: value.probedAt }]]
          })
        )
      : {}
    return { version: STORE_VERSION, entries, preferredRuntimes, toolDiscoveryState }
  } catch {
    return { version: STORE_VERSION, entries: {}, preferredRuntimes: {}, toolDiscoveryState: {} }
  }
}

function writeStore(agentDir: string, store: RemoteEnvironmentStore): void {
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  const target = remoteEnvironmentStorePath(agentDir)
  const temporary = join(agentDir, `.${STORE_FILE}.${process.pid}.${randomUUID()}.tmp`)
  try {
    const document = {
      version: store.version,
      entries: store.entries,
      ...(Object.keys(store.preferredRuntimes).length
        ? { preferredRuntimes: store.preferredRuntimes }
        : {}),
      ...(Object.keys(store.toolDiscoveryState).length
        ? { toolDiscoveryState: store.toolDiscoveryState }
        : {})
    }
    writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, {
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

export function remoteEnvironmentStorePath(agentDir = getPhiAgentDir()): string {
  return join(agentDir, STORE_FILE)
}

export function readHostRemoteEnvironmentPaths(
  hostProfileId: string,
  agentDir = getPhiAgentDir()
): RemoteEnvironmentToolPaths {
  return readStore(agentDir).entries[checkedHostProfileId(hostProfileId)] ?? {}
}

export function saveHostRemoteEnvironmentPaths(
  hostProfileId: string,
  value: RemoteEnvironmentToolPaths | null | undefined,
  agentDir = getPhiAgentDir()
): void {
  const id = checkedHostProfileId(hostProfileId)
  const store = readStore(agentDir)
  const entries = { ...store.entries }
  const paths = normalizeRemoteEnvironmentToolPaths(value)
  if (Object.keys(paths).length) entries[id] = paths
  else delete entries[id]
  writeStore(agentDir, { ...store, entries })
}

export function readHostPreferredWrapperRuntime(
  hostProfileId: string,
  agentDir = getPhiAgentDir()
): RemoteContainerRuntime | undefined {
  return readStore(agentDir).preferredRuntimes[checkedHostProfileId(hostProfileId)]
}

export function saveHostPreferredWrapperRuntime(
  hostProfileId: string,
  runtime: RemoteContainerRuntime | null | undefined,
  agentDir = getPhiAgentDir()
): void {
  const id = checkedHostProfileId(hostProfileId)
  const store = readStore(agentDir)
  const preferredRuntimes = { ...store.preferredRuntimes }
  if (runtime && isRemoteContainerRuntime(runtime)) preferredRuntimes[id] = runtime
  else delete preferredRuntimes[id]
  writeStore(agentDir, { ...store, preferredRuntimes })
}

export function hasHostToolDiscoveryRun(
  hostProfileId: string,
  agentDir = getPhiAgentDir()
): boolean {
  const id = checkedHostProfileId(hostProfileId)
  return Boolean(readStore(agentDir).toolDiscoveryState[id]?.probedAt)
}

export function clearHostToolDiscoveryState(
  hostProfileId: string,
  agentDir = getPhiAgentDir()
): void {
  const id = checkedHostProfileId(hostProfileId)
  const store = readStore(agentDir)
  if (!store.toolDiscoveryState[id]) return
  const toolDiscoveryState = { ...store.toolDiscoveryState }
  delete toolDiscoveryState[id]
  writeStore(agentDir, { ...store, toolDiscoveryState })
}

export function mergeAutoDetectedHostToolPaths(
  hostProfileId: string,
  detected: RemoteEnvironmentToolPaths,
  agentDir = getPhiAgentDir(),
  probedAt = new Date().toISOString()
): { saved: RemoteEnvironmentToolPaths; added: RemoteEnvironmentToolPaths } {
  const id = checkedHostProfileId(hostProfileId)
  const store = readStore(agentDir)
  const existing = store.entries[id] ?? {}
  const normalizedDetected = normalizeRemoteEnvironmentToolPaths(detected)
  const added: RemoteEnvironmentToolPaths = {}
  const merged: RemoteEnvironmentToolPaths = { ...existing }
  for (const [key, value] of Object.entries(normalizedDetected) as Array<
    [keyof RemoteEnvironmentToolPaths, string]
  >) {
    if (!existing[key] && value) {
      merged[key] = value
      added[key] = value
    }
  }
  const entries = { ...store.entries }
  if (Object.keys(merged).length) entries[id] = merged
  else delete entries[id]
  const toolDiscoveryState = {
    ...store.toolDiscoveryState,
    [id]: { probedAt }
  }
  writeStore(agentDir, { ...store, entries, toolDiscoveryState })
  return { saved: merged, added }
}
