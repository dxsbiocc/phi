import { accessSync, constants as fsConstants } from 'node:fs'
import { delimiter, join } from 'node:path'

import { detectLocalClusterCapabilities } from './cluster-probe'
import { createLocalExecution } from './local-exec'
import { createLocalFileSystem } from './local-fs'
import type {
  HostCapability,
  HostCapabilityProfile,
  WorkspaceHost,
  WorkspacePortForward,
  WorkspacePty,
  WorkspaceWatch
} from './types'

const CAPABILITIES_CACHE_TTL_MS = 10_000

let cachedCapabilities:
  | {
      readonly pathKey: string
      readonly expiresAt: number
      readonly profile: HostCapabilityProfile
    }
  | undefined

function createPathCommandChecker(pathEnv: string | undefined): (name: string) => boolean {
  const dirs = (pathEnv ?? '').split(delimiter).filter(Boolean)
  if (dirs.length === 0) return () => false
  const isWin = process.platform === 'win32'
  const pathExts = isWin
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
        .split(';')
        .filter(Boolean)
        .map((ext) => ext.toLowerCase())
    : ['']
  const mode = isWin ? fsConstants.F_OK : fsConstants.X_OK
  const memo = new Map<string, boolean>()

  return (name: string): boolean => {
    const cached = memo.get(name)
    if (cached !== undefined) return cached
    const lowerName = isWin ? name.toLowerCase() : name
    const hasExt = isWin && pathExts.some((ext) => lowerName.endsWith(ext))
    const suffixes = hasExt ? [''] : pathExts
    for (const dir of dirs) {
      for (const suffix of suffixes) {
        try {
          accessSync(join(dir, `${name}${suffix}`), mode)
          memo.set(name, true)
          return true
        } catch {
          // Continue checking remaining PATH entries.
        }
      }
    }
    memo.set(name, false)
    return false
  }
}

function localTool(
  hasCommand: (name: string) => boolean,
  names: readonly string[]
): HostCapability {
  for (const name of names) {
    if (hasCommand(name)) return { state: 'available' }
  }
  return { state: 'unavailable', reason: `${names.join(' or ')} was not found` }
}

function unavailable(): HostCapability {
  return { state: 'unavailable', reason: 'not implemented by LocalHost' }
}

export class LocalHost implements WorkspaceHost {
  readonly fs: WorkspaceHost['fs']
  readonly exec: WorkspaceHost['exec']
  readonly pty?: WorkspacePty
  readonly watch?: WorkspaceWatch
  readonly forwardPort?: WorkspacePortForward

  constructor(root: string) {
    this.fs = createLocalFileSystem(root)
    this.exec = createLocalExecution(root)
  }

  capabilities(): HostCapabilityProfile {
    const pathEnv = process.env.PATH ?? ''
    const now = Date.now()
    if (cachedCapabilities && cachedCapabilities.pathKey === pathEnv && cachedCapabilities.expiresAt > now) {
      return cachedCapabilities.profile
    }
    const hasCommand = createPathCommandChecker(pathEnv)
    const profile: HostCapabilityProfile = {
      platform: { os: process.platform, arch: process.arch },
      probedAt: new Date(now).toISOString(),
      fs: { state: 'available' },
      exec: { state: 'available' },
      background: { state: 'available' },
      pty: unavailable(),
      watch: unavailable(),
      forwardPort: unavailable(),
      cluster: detectLocalClusterCapabilities(hasCommand),
      toolchain: {
        git: localTool(hasCommand, ['git']),
        nextflow: localTool(hasCommand, ['nextflow']),
        java: localTool(hasCommand, ['java']),
        conda: localTool(hasCommand, ['conda']),
        sbatch: localTool(hasCommand, ['sbatch']),
        containerRuntime: localTool(hasCommand, ['docker', 'podman', 'apptainer', 'singularity']),
        module: localTool(hasCommand, ['modulecmd'])
      }
    }
    cachedCapabilities = { pathKey: pathEnv, expiresAt: now + CAPABILITIES_CACHE_TTL_MS, profile }
    return profile
  }
}
