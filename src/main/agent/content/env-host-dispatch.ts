import { handleEnvironmentBuildRequest, normalizePluginFieldParams } from './env-build-tool'
import { handleEnvironmentDiagnoseRequest } from './env-diagnose-tool'
import { requestProjectEnvironment } from './env-request'
import { handleEnvironmentStorageConfigureRequest } from './env-storage-tool'
import { clearRemoteDiagnoseCache } from '../environment/remote-diagnose'
import { clearAnalysisPythonPackageCache } from '../notebook/analysis-python-packages'
import { getPhiAgentDir } from '../runtime-paths'

type DiagnoseDeps = NonNullable<Parameters<typeof handleEnvironmentDiagnoseRequest>[1]>
type BuildDeps = NonNullable<Parameters<typeof handleEnvironmentBuildRequest>[1]>
type RequestDeps = NonNullable<Parameters<typeof requestProjectEnvironment>[1]>

export function dispatchEnvironmentDiagnose<Profile extends { label: string; hostAlias: string }>(
  params: unknown,
  deps: {
    agentDir: string
    signal?: AbortSignal
    resolveTarget: (params: unknown) =>
      | {
          projectId: string
          location?: { hostProfileId: string; canonicalRoot?: string; remoteRoot: string }
          profile?: Profile
        }
      | undefined
    connectionForProfile: (
      profile: Profile
    ) => NonNullable<NonNullable<DiagnoseDeps['remoteTarget']>['connection']>
  }
): ReturnType<typeof handleEnvironmentDiagnoseRequest> {
  const resolved = deps.resolveTarget(params)
  return handleEnvironmentDiagnoseRequest(params, {
    agentDir: deps.agentDir,
    remoteTarget: resolved
      ? {
          projectId: resolved.projectId,
          ...(resolved.location
            ? {
                hostProfileId: resolved.location.hostProfileId,
                workspacePath: resolved.location.canonicalRoot || resolved.location.remoteRoot
              }
            : {}),
          ...(resolved.profile
            ? {
                hostLabel: resolved.profile.label,
                hostAlias: resolved.profile.hostAlias,
                connection: deps.connectionForProfile(resolved.profile)
              }
            : {})
        }
      : undefined,
    signal: deps.signal
  })
}

export function dispatchEnvironmentStorageConfigure(
  params: unknown,
  deps: {
    agentDir: string
    resolveRemoteHostProfileId: (params: unknown) => string | undefined
  }
): ReturnType<typeof handleEnvironmentStorageConfigureRequest> {
  const remoteHostProfileId = deps.resolveRemoteHostProfileId(params)
  try {
    return handleEnvironmentStorageConfigureRequest(params, {
      agentDir: deps.agentDir,
      ...(remoteHostProfileId ? { remoteHostProfileId } : {})
    })
  } finally {
    if (remoteHostProfileId) clearRemoteDiagnoseCache()
  }
}

function normalizeRemoteBuildParams(params: unknown, agentDir: string): unknown {
  return normalizePluginFieldParams(params, 'ref', agentDir)
}

export async function dispatchEnvironmentBuild(
  params: unknown,
  deps: {
    agentDir: string
    builds: BuildDeps['builds']
    confirmBuild: BuildDeps['confirmBuild']
    signal?: AbortSignal
    ownsRemote: (params: unknown) => boolean
    buildRemote: (params: unknown) => Promise<unknown>
  }
): Promise<unknown> {
  if (deps.ownsRemote(params)) {
    try {
      return await deps.buildRemote(normalizeRemoteBuildParams(params, deps.agentDir))
    } finally {
      clearRemoteDiagnoseCache()
    }
  }
  try {
    return await handleEnvironmentBuildRequest(params, {
      builds: deps.builds,
      confirmBuild: deps.confirmBuild,
      signal: deps.signal
    })
  } finally {
    clearAnalysisPythonPackageCache()
  }
}

export async function dispatchEnvironmentRequest(
  params: unknown,
  deps: {
    agentDir?: string
    builds: RequestDeps['builds']
    confirm: RequestDeps['confirm']
    signal?: AbortSignal
    ownsRemote: (params: unknown) => boolean
    requestRemote: (params: unknown) => Promise<unknown>
  }
): Promise<unknown> {
  const agentDir = deps.agentDir ?? getPhiAgentDir()
  const normalizedParams = normalizePluginFieldParams(params, 'environment', agentDir)
  if (deps.ownsRemote(normalizedParams)) {
    try {
      return await deps.requestRemote(normalizedParams)
    } finally {
      clearRemoteDiagnoseCache()
    }
  }
  try {
    return await requestProjectEnvironment(normalizedParams, {
      agentDir,
      builds: deps.builds,
      confirm: deps.confirm,
      signal: deps.signal
    })
  } finally {
    clearAnalysisPythonPackageCache()
  }
}
