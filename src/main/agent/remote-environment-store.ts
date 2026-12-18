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
}

function validHostProfileId(value: string): boolean {
  return value.length > 0 && !/[\0\r\n]/.test(value)
}

function checkedHostProfileId(value: string): string {
  if (!validHostProfileId(value)) throw new Error('远程主机档案 ID 无效')
  return value
}

function readStore(agentDir: string): RemoteEnvironmentStore {
  const path = remoteEnvironmentStorePath(agentDir)
  if (!existsSync(path)) return { version: STORE_VERSION, entries: {}, preferredRuntimes: {} }
  try {
    const document: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isRecord(document) || document.version !== STORE_VERSION || !isRecord(document.entries)) {
      return { version: STORE_VERSION, entries: {}, preferredRuntimes: {} }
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
    return { version: STORE_VERSION, entries, preferredRuntimes }
  } catch {
    return { version: STORE_VERSION, entries: {}, preferredRuntimes: {} }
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
