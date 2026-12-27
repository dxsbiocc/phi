import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describeEnvironment } from '../content/environment-refs'
import { condaSpecOf, isPipDependency, parseEnvironmentSpec, type SourcePackage } from '../envs'
import {
  extractUnpinnedPyprojectDependencies,
  resolvePythonVersionFromLock
} from '../envs/uv'
import type { HostCapabilityProfile } from '../workspace-host/types'
import { assertRemoteBaseEnvironmentRef } from './environment-request-validation'
import { resolveRemoteRYamlPlan, type RemoteRSpecPlan } from './r-yaml-environment'

export type RemoteBaseEnvironmentPlatform = 'linux-x64' | 'linux-arm64'
export type RemoteEnvironmentBackend = 'conda' | 'uv'

export interface ResolvedRemoteBaseEnvironment {
  backend?: RemoteEnvironmentBackend
  packages: readonly string[]
  channels: readonly string[]
  sourcePackages?: readonly SourcePackage[]
  rSpec?: RemoteRSpecPlan
  uvLockText?: string
  uvLockSha256?: string
  pyprojectText?: string
  pythonVersion?: string
  unpinnedPyprojectDeps?: readonly string[]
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
  if (platform.os.toLowerCase() === 'linux') {
    const arch = platform.arch.toLowerCase()
    if (['x86_64', 'amd64', 'x64'].includes(arch)) return 'linux-x64'
    if (['aarch64', 'arm64'].includes(arch)) return 'linux-arm64'
  }
  throw new Error(
    `Remote base environments require a supported Linux x64 or arm64 target; detected ${platform.os}/${platform.arch}. No local fallback was used.`
  )
}

function assertNotUnavailableForPlatform(
  sourceDir: string,
  envName: string,
  platform: RemoteBaseEnvironmentPlatform
): void {
  const unavailablePath = join(sourceDir, `${platform}.unavailable.json`)
  if (!existsSync(unavailablePath)) return
  let record: { reason?: string; alternative?: string }
  try {
    record = JSON.parse(readFileSync(unavailablePath, 'utf8')) as {
      reason?: string
      alternative?: string
    }
  } catch (error) {
    throw new Error(
      `Invalid ${platform}.unavailable.json for ${envName}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  const alt = record.alternative ? ` (alternative: ${record.alternative})` : ''
  throw new Error(
    `Environment ${envName} is unavailable on ${platform}: ${record.reason ?? 'unsupported platform'}${alt}. No local fallback was used.`
  )
}

export function resolveRemoteBaseEnvironmentFromDir(
  sourceDir: string,
  ref: string,
  platform: RemoteBaseEnvironmentPlatform
): ResolvedRemoteBaseEnvironment {
  assertNotUnavailableForPlatform(sourceDir, ref, platform)
  const uvLockPath = join(sourceDir, 'uv.lock')
  if (existsSync(uvLockPath)) {
    const uvLockText = readFileSync(uvLockPath, 'utf8')
    const uvLockSha256 = createHash('sha256').update(uvLockText).digest('hex')
    const pyprojectPath = join(sourceDir, 'pyproject.toml')
    const pyprojectText = existsSync(pyprojectPath)
      ? readFileSync(pyprojectPath, 'utf8')
      : undefined
    const unpinnedPyprojectDeps = extractUnpinnedPyprojectDependencies(pyprojectText, uvLockText)
    const pythonVersion =
      resolvePythonVersionFromLock(uvLockText) ?? DEFAULT_REMOTE_UV_PYTHON_VERSION
    return {
      backend: 'uv',
      packages: [...new Set([...extractUvLockedPackageNames(uvLockText), ...unpinnedPyprojectDeps])].sort(),
      channels: ['pypi'],
      uvLockText,
      uvLockSha256,
      pythonVersion,
      ...(pyprojectText !== undefined ? { pyprojectText } : {}),
      ...(unpinnedPyprojectDeps.length > 0 ? { unpinnedPyprojectDeps } : {})
    }
  }
  const envYmlPath = join(sourceDir, 'environment.yml')
  if (existsSync(envYmlPath)) {
    const parsed = parseEnvironmentSpec(readFileSync(envYmlPath, 'utf8'))
    if (!parsed.ok) {
      throw new Error(`Invalid environment.yml for ${ref}: ${parsed.errors.join('; ')}`)
    }
    const spec = parsed.spec
    const conda = condaSpecOf(spec, 'linux-x64')
    if (conda.dependencies.some(isPipDependency)) {
      throw new Error(
        'Remote env_request does not yet support base environments with pip dependencies. Build on a machine with network access and transfer the environment.'
      )
    }
    const sourcePackages = spec.sourcePackages?.length ? spec.sourcePackages : undefined
    return {
      backend: 'conda',
      packages: conda.dependencies.filter(
        (dependency): dependency is string => typeof dependency === 'string'
      ),
      channels: conda.channels,
      ...(sourcePackages ? { sourcePackages } : {})
    }
  }
  if (existsSync(join(sourceDir, 'r.yaml')) || existsSync(join(sourceDir, 'r.lock.json'))) {
    const plan = resolveRemoteRYamlPlan(sourceDir)
    return {
      backend: 'conda',
      packages: plan.packages,
      channels: plan.channels,
      rSpec: plan.rSpec
    }
  }
  if (existsSync(join(sourceDir, 'pyproject.toml'))) {
    throw new Error(
      `Environment ${ref} declares pyproject.toml without uv.lock or a Linux environment.yml. Add uv.lock for locked remote uv provisioning or a Linux environment.yml. No local fallback was used.`
    )
  }
  throw new Error(
    `Environment ${ref} has no uv.lock, environment.yml, or r.yaml for remote ${platform}. No local fallback was used.`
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
    platform: 'linux-x64',
    ...(pluginId ? { pluginId } : {}),
    ...(options.environmentsDir ? { environmentsDir: options.environmentsDir } : {})
  })
  if (descriptor.sourceDir) {
    return resolveRemoteBaseEnvironmentFromDir(
      descriptor.sourceDir,
      descriptor.spec.name || ref,
      options.platform
    )
  }
  const conda = condaSpecOf(descriptor.spec, 'linux-x64')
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
