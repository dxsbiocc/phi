import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { describeEnvironment } from '../content/environment-refs'
import { condaSpecOf, isPipDependency, type SourcePackage } from '../envs'
import type { HostCapabilityProfile } from '../workspace-host/types'
import { assertRemoteBaseEnvironmentRef } from './environment-request-validation'

export type RemoteBaseEnvironmentPlatform = 'linux-x64'

export interface ResolvedRemoteBaseEnvironment {
  packages: readonly string[]
  channels: readonly string[]
  sourcePackages?: readonly SourcePackage[]
}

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
): Promise<ResolvedRemoteBaseEnvironment> {
  assertRemoteBaseEnvironmentRef(ref, pluginId)
  const descriptor = describeEnvironment(ref, {
    agentDir,
    platform: options.platform,
    ...(pluginId ? { pluginId } : {}),
    ...(options.environmentsDir ? { environmentsDir: options.environmentsDir } : {})
  })
  if (descriptor.sourceDir && !existsSync(join(descriptor.sourceDir, 'environment.yml'))) {
    const hasUv =
      existsSync(join(descriptor.sourceDir, 'uv.lock')) ||
      existsSync(join(descriptor.sourceDir, 'pyproject.toml'))
    const hasPhiR =
      existsSync(join(descriptor.sourceDir, 'r.lock.json')) ||
      existsSync(join(descriptor.sourceDir, 'r.yaml'))
    const kind = hasUv ? 'uv (pyproject.toml / uv.lock)' : hasPhiR ? 'phi-r (r.yaml)' : 'non-conda'
    throw new Error(
      `Remote environments require a Linux conda environment.yml; ${ref} only declares ${kind}. Add a Linux environment.yml or build and transfer the environment. No local fallback was used.`
    )
  }
  const conda = condaSpecOf(descriptor.spec, options.platform)
  if (conda.dependencies.some(isPipDependency)) {
    throw new Error(
      'Remote env_request does not yet support base environments with pip dependencies. Build on a machine with network access and transfer the environment.'
    )
  }
  const sourcePackages = descriptor.spec.sourcePackages?.length
    ? descriptor.spec.sourcePackages
    : undefined
  return {
    packages: conda.dependencies.filter(
      (dependency): dependency is string => typeof dependency === 'string'
    ),
    channels: conda.channels,
    ...(sourcePackages ? { sourcePackages } : {})
  }
}
