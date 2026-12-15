import { handleEnvironmentBuildRequest, inferPluginOwner } from './env-build-tool'
import { handleEnvironmentDiagnoseRequest } from './env-diagnose-tool'
import { requestProjectEnvironment } from './env-request'
import { handleEnvironmentStorageConfigureRequest } from './env-storage-tool'
import { clearRemoteDiagnoseCache } from '../environment/remote-diagnose'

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
  return handleEnvironmentStorageConfigureRequest(params, {
    agentDir: deps.agentDir,
    ...(remoteHostProfileId ? { remoteHostProfileId } : {})
  })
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
      const record =
        params && typeof params === 'object' && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : undefined
      const ref = typeof record?.ref === 'string' ? record.ref.trim() : ''
      const explicitPluginId =
        typeof record?.pluginId === 'string' && record.pluginId.trim()
          ? record.pluginId.trim()
          : undefined
      const inferredPluginId =
        !explicitPluginId && ref ? inferPluginOwner(ref, deps.agentDir) : undefined
      const buildParams =
        record && inferredPluginId ? { ...record, pluginId: inferredPluginId } : params
      return await deps.buildRemote(buildParams)
    } finally {
      clearRemoteDiagnoseCache()
    }
  }
  return handleEnvironmentBuildRequest(params, {
    builds: deps.builds,
    confirmBuild: deps.confirmBuild,
    signal: deps.signal
  })
}

export async function dispatchEnvironmentRequest(
  params: unknown,
  deps: {
    builds: RequestDeps['builds']
    confirm: RequestDeps['confirm']
    signal?: AbortSignal
    ownsRemote: (params: unknown) => boolean
    requestRemote: (params: unknown) => Promise<unknown>
  }
): Promise<unknown> {
  if (deps.ownsRemote(params)) {
    try {
      return await deps.requestRemote(params)
    } finally {
      clearRemoteDiagnoseCache()
    }
  }
  return requestProjectEnvironment(params, {
    builds: deps.builds,
    confirm: deps.confirm,
    signal: deps.signal
  })
}
