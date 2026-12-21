import type {
  RemoteEnvironmentToolId,
  RemoteEnvironmentToolPaths,
  RemoteToolDiscoveryResult
} from '../../shared/remoteEnvironmentTypes'
import { getRemoteHostProfile, remoteConnectionConfigForProfile } from './remote-hosts'
import {
  hasHostToolDiscoveryRun,
  mergeAutoDetectedHostToolPaths,
  readHostRemoteEnvironmentPaths
} from './remote-environment-store'
import { resolveRemoteRuntimeRoot } from './remote-runtime-root'
import { readHostRuntimeRoot, readHostSharedEnvRoots } from './remote-runtime-root-store'
import {
  remoteHostProfileWithRuntimeRoot,
  type RemoteHostProfileWithRuntimeRoot
} from './remote-runtime-root-settings'
import { getPhiAgentDir } from './runtime-paths'
import { invalidateCapabilityProfilesForHost } from './workspace-host/capability-profile-store'
import {
  discoverMissingToolCandidates,
  type MissingToolCandidate,
  type MissingToolHostExecution
} from './workspace-host/missing-tool-discovery'
import { remoteSessionMissingToolExecution } from './workspace-host/remote-session-execution'
import { connectRemoteSshSession, type RemoteSshSession } from './wrappers/remote-ssh-session'

const AUTO_DISCOVERED_TOOLS: ReadonlyArray<{
  id: RemoteEnvironmentToolId
  executables: readonly string[]
}> = [
  { id: 'nextflow', executables: ['nextflow'] },
  { id: 'jupyter', executables: ['jupyter'] },
  { id: 'docker', executables: ['docker'] },
  { id: 'singularity', executables: ['singularity', 'apptainer'] }
]

const inFlightByHost = new Map<string, Promise<RemoteHostToolDiscoveryResponse>>()

export interface RemoteHostToolDiscoveryResponse extends RemoteToolDiscoveryResult {
  profile: RemoteHostProfileWithRuntimeRoot
}

export interface DiscoverRemoteHostToolsOptions {
  agentDir?: string
  sshConfigPath?: string
  force?: boolean
  cwd?: string
  runtimeRoot?: string
  execution?: MissingToolHostExecution
  connect?: (
    config: ReturnType<typeof remoteConnectionConfigForProfile>
  ) => Promise<RemoteSshSession>
  discover?: typeof discoverMissingToolCandidates
}

/**
 * Selects a single unambiguous path from discovered candidates:
 * 1. A `login-path` hit (`command -v` in login shell) wins immediately.
 * 2. Otherwise, if there is exactly one unique candidate across conda/mamba/micromamba/common paths, pick it.
 * 3. If multiple non-PATH candidates exist, report them as ambiguous instead of guessing.
 */
export function selectAutoDetectedCandidate(candidates: readonly MissingToolCandidate[]): {
  selected?: string
  ambiguous?: string[]
} {
  const nonSaved = candidates.filter((candidate) => candidate.source !== 'saved')
  if (nonSaved.length === 0) return {}
  const loginPath = nonSaved.find((candidate) => candidate.source === 'login-path')
  if (loginPath) return { selected: loginPath.path }
  const uniquePaths = [...new Set(nonSaved.map((candidate) => candidate.path))]
  if (uniquePaths.length === 1) return { selected: uniquePaths[0] }
  return { ambiguous: uniquePaths }
}

async function runHostDiscovery(
  hostProfileId: string,
  options: DiscoverRemoteHostToolsOptions
): Promise<RemoteHostToolDiscoveryResponse> {
  const agentDir = options.agentDir ?? getPhiAgentDir()
  const profile = getRemoteHostProfile(hostProfileId, agentDir, options.sshConfigPath)
  if (!profile) throw new Error('SSH server profile not found')

  const existing = readHostRemoteEnvironmentPaths(hostProfileId, agentDir)
  if (!options.force && hasHostToolDiscoveryRun(hostProfileId, agentDir)) {
    return {
      profile: remoteHostProfileWithRuntimeRoot(profile, agentDir),
      added: {},
      saved: existing,
      ambiguous: {},
      skipped: true
    }
  }

  const missingTools = AUTO_DISCOVERED_TOOLS.filter(({ id }) => !existing[id])
  if (missingTools.length === 0) {
    const merged = mergeAutoDetectedHostToolPaths(hostProfileId, {}, agentDir)
    return {
      profile: remoteHostProfileWithRuntimeRoot(profile, agentDir),
      added: merged.added,
      saved: merged.saved,
      ambiguous: {},
      skipped: false
    }
  }

  const configuredRoot =
    options.runtimeRoot ??
    resolveRemoteRuntimeRoot({ hostOverride: readHostRuntimeRoot(hostProfileId, agentDir) })
      .configured
  const sharedEnvRoots = readHostSharedEnvRoots(hostProfileId, agentDir)
  const phiRuntimeRoots = [
    ...(configuredRoot.startsWith('/') ? [configuredRoot] : []),
    ...sharedEnvRoots.filter((root) => root.startsWith('/'))
  ]

  let openedSession: RemoteSshSession | undefined
  try {
    const execution =
      options.execution ??
      remoteSessionMissingToolExecution(
        (openedSession = await (options.connect ?? connectRemoteSshSession)({
          ...remoteConnectionConfigForProfile(profile),
          readyTimeoutMs: 15_000,
          execTimeoutMs: 15_000,
          userInitiated: Boolean(options.force)
        }))
      )
    const discover = options.discover ?? discoverMissingToolCandidates
    const cwd = options.cwd ?? '/'

    // Verify the remote execution channel is alive before probing so transport/auth failures
    // never get swallowed by discoverMissingToolCandidates and falsely mark probedAt.
    const liveness = await execution.run(['sh', '-c', 'true'], {
      cwd,
      timeoutMs: 5_000,
      maxOutputBytes: 256
    })
    if (liveness.code !== 0 || liveness.terminationReason) {
      throw new Error(liveness.stderr.trim() || 'Remote host execution check failed')
    }

    // Run tools sequentially so each discoverMissingToolCandidates (which spawns up to 6
    // internal SSH checks) stays safely below OpenSSH's default MaxSessions=10 limit.
    const detected: RemoteEnvironmentToolPaths = {}
    const ambiguous: Partial<Record<RemoteEnvironmentToolId, string[]>> = {}
    for (const { id, executables } of missingTools) {
      const candidates: MissingToolCandidate[] = []
      for (const executable of executables) {
        const found = await discover({
          tool: executable,
          cwd,
          execution,
          ...(phiRuntimeRoots.length ? { phiRuntimeRoots } : {})
        })
        candidates.push(...found)
      }
      const choice = selectAutoDetectedCandidate(candidates)
      if (choice.selected) detected[id] = choice.selected
      else if (choice.ambiguous?.length) ambiguous[id] = choice.ambiguous
    }

    const merged = mergeAutoDetectedHostToolPaths(hostProfileId, detected, agentDir)
    if (Object.keys(merged.added).length > 0) {
      invalidateCapabilityProfilesForHost(profile.hostAlias, agentDir)
    }
    return {
      profile: remoteHostProfileWithRuntimeRoot(profile, agentDir),
      added: merged.added,
      saved: merged.saved,
      ambiguous,
      skipped: false
    }
  } finally {
    await openedSession?.close().catch(() => undefined)
  }
}

export function discoverAndSaveRemoteHostTools(
  hostProfileId: string,
  options: DiscoverRemoteHostToolsOptions = {}
): Promise<RemoteHostToolDiscoveryResponse> {
  const agentDir = options.agentDir ?? getPhiAgentDir()
  const key = `${agentDir}:${hostProfileId}`
  const existing = inFlightByHost.get(key)
  if (existing) {
    if (!options.force) return existing
    return existing
      .catch(() => undefined)
      .then((previous) => {
        if (previous && !previous.skipped) return previous
        return discoverAndSaveRemoteHostTools(hostProfileId, options)
      })
  }
  const promise = runHostDiscovery(hostProfileId, options).finally(() => {
    if (inFlightByHost.get(key) === promise) inFlightByHost.delete(key)
  })
  inFlightByHost.set(key, promise)
  return promise
}

export function scheduleRemoteHostToolDiscovery(
  hostProfileId: string,
  options: Omit<DiscoverRemoteHostToolsOptions, 'force'> = {}
): void {
  const agentDir = options.agentDir ?? getPhiAgentDir()
  try {
    if (hasHostToolDiscoveryRun(hostProfileId, agentDir)) return
  } catch {
    return
  }
  void discoverAndSaveRemoteHostTools(hostProfileId, options).catch(() => undefined)
}
