import { describeEnvironment } from '../content/environment-refs'
import { condaSpecOf, isPipDependency } from '../envs'
import type { HostCapabilityProfile } from '../workspace-host/types'
import { assertRemoteBaseEnvironmentRef } from './environment-request-validation'

export type RemoteBaseEnvironmentPlatform = 'linux-x64'

export function remoteBaseEnvironmentPlatform(
  platform: HostCapabilityProfile['platform']
): RemoteBaseEnvironmentPlatform {
  if (
    platform.os.toLowerCase() === 'linux' &&
    ['x86_64', 'amd64', 'x64'].includes(platform.arch.toLowerCase())
  )
    return 'linux-x64'
  throw new Error(
    `Remote base environments require a supported Linux x64 target; detected ${platform.os}/${platform.arch}. No local fallback was used.`
  )
}

export async function resolveRemoteBaseEnvironment(
  ref: string,
  pluginId: string | undefined,
  agentDir: string,
  options: { platform: RemoteBaseEnvironmentPlatform; environmentsDir?: string }
): Promise<{ packages: readonly string[]; channels: readonly string[] }> {
  assertRemoteBaseEnvironmentRef(ref, pluginId)
  const descriptor = describeEnvironment(ref, {
    agentDir,
    platform: options.platform,
    ...(pluginId ? { pluginId } : {}),
    ...(options.environmentsDir ? { environmentsDir: options.environmentsDir } : {})
  })
  const conda = condaSpecOf(descriptor.spec, options.platform)
  if (conda.dependencies.some(isPipDependency)) {
    throw new Error(
      'Remote env_request does not yet support base environments with pip dependencies. Build on a machine with network access and transfer the environment.'
    )
  }
  if (descriptor.spec.sourcePackages?.length) {
    throw new Error(
      'Remote env_request does not yet support base environments requiring additional source packages. Build on a machine with network access and transfer the environment. No local fallback was used.'
    )
  }
  return {
    packages: conda.dependencies.filter(
      (dependency): dependency is string => typeof dependency === 'string'
    ),
    channels: conda.channels
  }
}
