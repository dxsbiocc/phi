import { readHostRemoteEnvironmentPaths } from './remote-environment-store'
import { readHostRuntimeRoot } from './remote-runtime-root-store'
import { resolveRemoteRuntimeRoot } from './remote-runtime-root'
import { getPhiAgentDir } from './runtime-paths'
import { currentRemoteMicromambaVersion } from './workspace-host/remote-micromamba-profile'
import { shellQuote } from './wrappers/remote-ssh-session'
import { remoteMicromambaPath } from '../../shared/remoteMicromambaTypes'
import type { RemoteHpcSettings } from '../../shared/wrapperRemoteTypes'

/** The saved Nextflow path may be the executable or the conda environment that holds it. */
export function nextflowExecutableFromSetting(path: string): string {
  return path.endsWith('/nextflow') && !/\/envs\/nextflow$/.test(path)
    ? path
    : `${path}/bin/nextflow`
}

/**
 * Formats a POSIX shell path expression while safely expanding a leading `~` or `~/...`
 * via `"$HOME"` (single quotes disable tilde expansion in Bash).
 */
export function shellPathExpr(path: string): string {
  if (path === '~') return '"$HOME"'
  if (path.startsWith('~/')) return `"$HOME"/${shellQuote(path.slice(2))}`
  return shellQuote(path)
}

/**
 * Returns the parent directory shell expression for an absolute or `~/...` executable path,
 * or `undefined` for bare command names without a path prefix.
 */
export function shellPathDirExpr(path: string): string | undefined {
  if (path.startsWith('~/')) {
    const rest = path.slice(2)
    const idx = rest.lastIndexOf('/')
    if (idx < 0) return '"$HOME"'
    return `"$HOME"/${shellQuote(rest.slice(0, idx))}`
  }
  if (path.startsWith('/')) {
    const dir = path.slice(0, path.lastIndexOf('/')) || '/'
    return shellQuote(dir)
  }
  return undefined
}

/**
 * Single source of truth for resolving the remote `micromamba` executable:
 * 1. Explicit host-level user override (`toolPaths.micromamba`)
 * 2. Phi-managed binary under `runtimeRoot` when a release version is known
 */
export function resolveRemoteMicromambaBin(input: {
  hostProfileId: string
  runtimeRoot?: string
  micromambaVersion?: string
  agentDir?: string
  readPaths?: typeof readHostRemoteEnvironmentPaths
}): string | undefined {
  const readPaths = input.readPaths ?? readHostRemoteEnvironmentPaths
  const paths = readPaths(input.hostProfileId, input.agentDir ?? getPhiAgentDir())
  if (paths.micromamba) return paths.micromamba
  if (input.runtimeRoot && input.micromambaVersion) {
    return remoteMicromambaPath(input.runtimeRoot, input.micromambaVersion)
  }
  return undefined
}

export interface ResolveRemoteHpcToolPathsOptions {
  runtimeRoot?: string
  micromambaVersion?: string
  includeManagedMicromamba?: boolean
}

function resolveContainerRuntimeOverride(
  runtime: RemoteHpcSettings['runtime'],
  paths: ReturnType<typeof readHostRemoteEnvironmentPaths>
): string | undefined {
  if (runtime === 'docker') return paths.docker
  if (runtime === 'singularity') return paths.singularity ?? paths.apptainer
  return undefined
}

function resolveMicromambaForHpc(input: {
  hpc: RemoteHpcSettings
  paths: ReturnType<typeof readHostRemoteEnvironmentPaths>
  hostProfileId: string
  agentDir: string
  readPaths: typeof readHostRemoteEnvironmentPaths
  options?: ResolveRemoteHpcToolPathsOptions
}): string | undefined {
  const { hpc, paths, hostProfileId, agentDir, readPaths, options } = input
  const explicit = hpc.micromambaBin || paths.micromamba
  if (explicit) return explicit
  if (hpc.runtime !== 'conda' && !options?.includeManagedMicromamba) return undefined
  const runtimeRoot =
    options?.runtimeRoot ??
    resolveRemoteRuntimeRoot({ hostOverride: readHostRuntimeRoot(hostProfileId, agentDir) })
      .configured
  const micromambaVersion = options?.micromambaVersion ?? currentRemoteMicromambaVersion()
  return resolveRemoteMicromambaBin({
    hostProfileId,
    runtimeRoot,
    micromambaVersion,
    agentDir,
    readPaths
  })
}

/**
 * Enriches per-connection `RemoteHpcSettings` with host-level saved tool path overrides
 * (`nextflow`, `docker`, `singularity`/`apptainer`, `micromamba`) without clobbering
 * explicit per-connection overrides. When `runtime === 'conda'` (or `includeManagedMicromamba`
 * is true), also falls back to Phi's managed remote `micromamba` under `runtimeRoot` if no
 * explicit `micromamba` override is saved.
 */
export function resolveRemoteHpcToolPaths(
  hpc: RemoteHpcSettings | undefined,
  hostProfileId: string,
  agentDir: string = getPhiAgentDir(),
  readPaths: typeof readHostRemoteEnvironmentPaths = readHostRemoteEnvironmentPaths,
  options?: ResolveRemoteHpcToolPathsOptions
): RemoteHpcSettings | undefined {
  if (!hpc) return undefined
  const paths = readPaths(hostProfileId, agentDir)
  const containerRuntimeBin = resolveContainerRuntimeOverride(hpc.runtime, paths)
  const micromambaBin = resolveMicromambaForHpc({
    hpc,
    paths,
    hostProfileId,
    agentDir,
    readPaths,
    options
  })
  return {
    ...hpc,
    ...(!hpc.nextflowBin && paths.nextflow
      ? { nextflowBin: nextflowExecutableFromSetting(paths.nextflow) }
      : {}),
    ...(!hpc.containerRuntimeBin && containerRuntimeBin ? { containerRuntimeBin } : {}),
    ...(!hpc.micromambaBin && micromambaBin ? { micromambaBin } : {})
  }
}
