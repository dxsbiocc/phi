import type { RemoteHostCapabilityProfile } from '../../shared/remoteDoctorTypes'
import type { RemoteHpcSettings } from '../../shared/wrapperRemoteTypes'
import type { RemoteRuntimePromptContext } from './main-system-prompt'
import { resolveSavedHpcSettings } from './engine/in-process/cluster-env-helper'
import {
  buildClusterExecutionEnvContext,
  formatClusterExecutionEnvBlock
} from './engine/phi-extension/lib/cluster-execution-env'
import { currentRemoteMicromambaVersion } from './workspace-host/remote-micromamba-profile'
import { getRemoteHostProfile, type RemoteHostProfile } from './remote-hosts'
import { resolveRemoteRuntimeRoot } from './remote-runtime-root'
import { readHostRuntimeRoot } from './remote-runtime-root-store'
import { resolveRemoteMicromambaBin } from './remote-tool-resolution'
import { readCapabilityProfile } from './workspace-host/capability-profile-store'

type RemoteLocation = {
  hostProfileId: string
  canonicalRoot: string
  projectOverride?: string
  hpcSettings?: RemoteHpcSettings
}

type Dependencies = {
  getHostProfile?: (id: string, agentDir: string) => RemoteHostProfile | undefined
  readHostRoot?: (id: string, agentDir: string) => string | undefined
  readMicromambaStatus?: (
    hostAlias: string,
    projectRoot: string,
    agentDir: string
  ) => RemoteRuntimePromptContext['micromambaStatus']
  readMicromambaVersion?: () => string | undefined
  readRipgrepStatus?: (
    hostAlias: string,
    projectRoot: string,
    agentDir: string
  ) => RemoteRuntimePromptContext['ripgrepStatus']
}

export function resolveRemoteRuntimePromptContext(
  location: RemoteLocation,
  agentDir: string,
  dependencies: Dependencies = {}
): RemoteRuntimePromptContext {
  const profile = (dependencies.getHostProfile ?? getRemoteHostProfile)(
    location.hostProfileId,
    agentDir
  )
  const hostOverride = (dependencies.readHostRoot ?? readHostRuntimeRoot)(
    location.hostProfileId,
    agentDir
  )
  const root = resolveRemoteRuntimeRoot({
    ...(location.projectOverride ? { projectOverride: location.projectOverride } : {}),
    hostOverride
  })
  const cachedProfile = profile
    ? readCapabilityProfile(
        { hostAlias: profile.hostAlias, projectRoot: location.canonicalRoot },
        { agentDir }
      )
    : undefined
  const micromambaStatus = profile
    ? dependencies.readMicromambaStatus
      ? dependencies.readMicromambaStatus(profile.hostAlias, location.canonicalRoot, agentDir)
      : micromambaStatusFromProfile(cachedProfile)
    : 'unchecked'
  const rootLabel = remoteRuntimeRootLabel(root.configured)
  const ripgrepStatus = profile
    ? dependencies.readRipgrepStatus
      ? dependencies.readRipgrepStatus(profile.hostAlias, location.canonicalRoot, agentDir)
      : ripgrepStatusFromProfile(cachedProfile)
    : 'not-installed'
  const micromambaVersion = (dependencies.readMicromambaVersion ?? currentRemoteMicromambaVersion)()
  const micromambaPathLabel = resolveRemoteMicromambaBin({
    hostProfileId: location.hostProfileId,
    runtimeRoot: rootLabel,
    micromambaVersion,
    agentDir
  })
  const hpcSettings =
    location.hpcSettings ??
    resolveSavedHpcSettings(undefined, location.hostProfileId, location.canonicalRoot)
  const clusterContext =
    cachedProfile || hpcSettings
      ? buildClusterExecutionEnvContext({
          target: 'remote',
          ...(cachedProfile ? { capabilityProfile: cachedProfile } : {}),
          ...(hpcSettings ? { hpcSettings } : {})
        })
      : undefined
  const clusterExecutionEnvBlock = clusterContext
    ? formatClusterExecutionEnvBlock(clusterContext, 'main')
    : undefined
  return {
    rootLabel,
    source: root.source,
    micromambaStatus,
    ripgrepStatus,
    ...(micromambaPathLabel ? { micromambaPathLabel } : {}),
    ...(clusterExecutionEnvBlock ? { clusterExecutionEnvBlock } : {})
  }
}

function ripgrepStatusFromProfile(
  profile: RemoteHostCapabilityProfile | undefined
): RemoteRuntimePromptContext['ripgrepStatus'] {
  const status = profile?.runtimeRoot?.ripgrep?.status
  return status === 'system' || status === 'managed' ? status : 'not-installed'
}

export function remoteRuntimeRootLabel(
  configured: string
): RemoteRuntimePromptContext['rootLabel'] {
  return configured.startsWith('~/') ? (configured as `~/${string}`) : '$PHI_REMOTE_RUNTIME_ROOT'
}

function micromambaStatusFromProfile(
  profile: RemoteHostCapabilityProfile | undefined
): RemoteRuntimePromptContext['micromambaStatus'] {
  const status = profile?.runtimeRoot?.micromamba?.status
  if (
    status === 'installed' ||
    status === 'not-installed' ||
    status === 'outdated' ||
    status === 'unusable'
  ) {
    return status
  }
  return 'unchecked'
}
