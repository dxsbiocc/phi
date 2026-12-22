import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describeEnvironment } from '../content/environment-refs'
import { condaSpecOf, detectEnvironmentBackend, isPipDependency, type SourcePackage } from '../envs'
import { resolvePythonVersionFromLock } from '../envs/uv'
import type { HostCapabilityProfile } from '../workspace-host/types'
import { assertRemoteBaseEnvironmentRef } from './environment-request-validation'

export type RemoteBaseEnvironmentPlatform = 'linux-x64'
export type RemoteEnvironmentBackend = 'conda' | 'uv'

export interface ResolvedRemoteBaseEnvironment {
  backend?: RemoteEnvironmentBackend
  packages: readonly string[]
  channels: readonly string[]
  sourcePackages?: readonly SourcePackage[]
  uvLockText?: string
  uvLockSha256?: string
  pyprojectText?: string
  pythonVersion?: string
}

const DEFAULT_REMOTE_UV_PYTHON_VERSION = '3.14'

export function extractUvLockedPackageNames(lockText: string): string[] {
  const pkgHeaderRe = /^\[\[package\]\]\s*$/gm
  const starts: number[] = []
  let match: RegExpExecArray | null
  while ((match = pkgHeaderRe.exec(lockText)) !== null) {
    starts.push(match.index)
  }
  const names = new Set<string>()
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i]
    const end = i + 1 < starts.length ? starts[i + 1] : lockText.length
    const block = lockText.slice(start, end)
    if (/^\s*source\s*=\s*\{\s*(?:virtual|editable)\s*=/m.test(block)) {
      continue
    }
    const nameMatch = block.match(/^\s*name\s*=\s*"([^"]+)"/m)
    if (nameMatch?.[1]) {
      names.add(nameMatch[1])
    }
  }
  return [...names].sort()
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
  if (descriptor.sourceDir) {
    const resolution = detectEnvironmentBackend(descriptor.sourceDir, options.platform)
    if (resolution.backend === 'unavailable') {
      const alt = resolution.record.alternative
        ? ` (alternative: ${resolution.record.alternative})`
        : ''
      throw new Error(
        `Environment ${descriptor.spec.name} is unavailable on ${options.platform}: ${resolution.record.reason}${alt}. No local fallback was used.`
      )
    }
    if (resolution.backend === 'uv') {
      const uvLockText = readFileSync(resolution.lockPath, 'utf8')
      const uvLockSha256 = createHash('sha256').update(uvLockText).digest('hex')
      const pyprojectPath = join(descriptor.sourceDir, 'pyproject.toml')
      const pyprojectText = existsSync(pyprojectPath)
        ? readFileSync(pyprojectPath, 'utf8')
        : undefined
      const pythonVersion =
        resolvePythonVersionFromLock(uvLockText) ?? DEFAULT_REMOTE_UV_PYTHON_VERSION
      return {
        backend: 'uv',
        packages: extractUvLockedPackageNames(uvLockText),
        channels: ['pypi'],
        uvLockText,
        uvLockSha256,
        pythonVersion,
        ...(pyprojectText !== undefined ? { pyprojectText } : {})
      }
    }
    if (!existsSync(join(descriptor.sourceDir, 'environment.yml'))) {
      const hasPyproject = existsSync(join(descriptor.sourceDir, 'pyproject.toml'))
      if (hasPyproject) {
        throw new Error(
          `Environment ${ref} declares pyproject.toml without uv.lock or a Linux environment.yml. Add uv.lock for locked remote uv provisioning or a Linux environment.yml. No local fallback was used.`
        )
      }
      const hasPhiR =
        existsSync(join(descriptor.sourceDir, 'r.lock.json')) ||
        existsSync(join(descriptor.sourceDir, 'r.yaml'))
      const kind = hasPhiR ? 'phi-r (r.yaml)' : 'non-conda'
      throw new Error(
        `Remote Linux R environments require a Linux conda environment.yml; ${ref} only declares ${kind}. Add a Linux environment.yml or build and transfer the environment. No local fallback was used.`
      )
    }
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
    backend: 'conda',
    packages: conda.dependencies.filter(
      (dependency): dependency is string => typeof dependency === 'string'
    ),
    channels: conda.channels,
    ...(sourcePackages ? { sourcePackages } : {})
  }
}
