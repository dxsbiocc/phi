export const REMOTE_ENVIRONMENT_TOOL_IDS = [
  'nextflow',
  'jupyter',
  'micromamba',
  'docker',
  'singularity',
  'apptainer',
  'podman'
] as const

export type RemoteEnvironmentToolId = (typeof REMOTE_ENVIRONMENT_TOOL_IDS)[number]

export type RemoteEnvironmentToolPaths = Partial<Record<RemoteEnvironmentToolId, string>>

export interface RemoteEnvironmentSettingInput {
  runtimeRoot?: string
  sharedEnvRoots?: string[]
  toolPaths?: RemoteEnvironmentToolPaths
}

export interface RemoteToolDiscoveryResult {
  added: RemoteEnvironmentToolPaths
  saved: RemoteEnvironmentToolPaths
  ambiguous: Partial<Record<RemoteEnvironmentToolId, string[]>>
  skipped: boolean
}

export type RemoteManagedEnvironmentBackend = 'uv' | 'r-yaml' | 'conda'

export type RemoteManagedEnvironmentState = 'ready' | 'incomplete'

export interface RemoteManagedEnvironmentEntry {
  envId: string
  ref: string
  baseRef: string
  name: string
  backend: RemoteManagedEnvironmentBackend
  runtimeKind: 'python' | 'r'
  prefix: string
  state: RemoteManagedEnvironmentState
  sizeBytes: number
  aliases: string[]
  packages: string[]
  added: string[]
  rPackages: string[]
  sourcePackageCount: number
  pythonVersion?: string
}

export interface RemoteManagedEnvironmentSnapshot {
  hostProfileId: string
  runtimeRoot: string
  scannedAt: string
  cacheBytes: number
  environments: RemoteManagedEnvironmentEntry[]
}

export interface RemoteManagedEnvironmentRemoveResult {
  removed: boolean
  envId: string
  bytesFreed: number
}

export interface RemoteManagedEnvironmentTrimCacheResult {
  bytesFreed: number
}

export function remoteEnvironmentPathError(value: string, label = 'Path'): string | null {
  const path = value.trim()
  if (!path) return null
  if (path.includes(String.fromCharCode(0)) || /[\r\n]/.test(path)) {
    return `${label} must not contain NUL or newline characters`
  }
  if (!path.startsWith('/')) {
    return `${label} must be an absolute path`
  }
  if (path.split('/').some((segment) => segment === '..')) {
    return `${label} must not contain .. path segments`
  }
  return null
}

function normalizeRemotePath(value: string, label: string): string | undefined {
  const path = value.trim()
  if (!path) return undefined
  const error = remoteEnvironmentPathError(path, label)
  if (error) throw new Error(error)
  return path === '/' ? path : path.replace(/\/+$/, '')
}

function validateToolExecutable(id: RemoteEnvironmentToolId, path: string | undefined): void {
  if (!path) return
  const executable = path.split('/').at(-1)
  if (id === 'docker' && executable !== 'docker') {
    throw new Error('Docker path must point to an executable named docker')
  }
  if (id === 'singularity' && !['singularity', 'apptainer'].includes(executable ?? '')) {
    throw new Error('Singularity path must point to singularity or apptainer')
  }
  if ((id === 'apptainer' || id === 'podman') && executable !== id) {
    throw new Error(`${id} path must point to an executable named ${id}`)
  }
}

export function normalizeRemoteEnvironmentToolPaths(
  value: RemoteEnvironmentToolPaths | null | undefined
): RemoteEnvironmentToolPaths {
  const normalized: RemoteEnvironmentToolPaths = {}
  for (const id of REMOTE_ENVIRONMENT_TOOL_IDS) {
    const path = value?.[id]
    if (path === undefined) continue
    const clean = normalizeRemotePath(path, `${id} path`)
    validateToolExecutable(id, clean)
    if (clean) normalized[id] = clean
  }
  return normalized
}
