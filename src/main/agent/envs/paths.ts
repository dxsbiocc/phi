import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { resolvePhiResourcesPath } from '../../../shared/compiled-worker-selectors'
import { getBundledResourceDir } from '../runtime/runtime-adapter'
import { findPlatform } from './platform'

export const PHI_ARTIFACTS_BASE_URL = 'https://dl.omicsagent.cn'

/** Packaged extraResources path first, then the repository bundle used in development. */
export function micromambaFileName(platform: string): string {
  return platform.startsWith('win32-') ? 'micromamba.exe' : 'micromamba'
}

export function uvFileName(platform: string): string {
  return platform.startsWith('win32-') ? 'uv.exe' : 'uv'
}

export function uvCandidates(
  platform: string,
  options: { resourcesPath?: string; bundledRuntimeDir: string }
): string[] {
  const fileName = uvFileName(platform)
  const bundledPath = join(options.bundledRuntimeDir, 'uv', platform, fileName)
  if (typeof options.resourcesPath !== 'string') return [bundledPath]
  return [join(options.resourcesPath, 'runtime', 'uv', platform, fileName), bundledPath]
}

export function getUvPath(platform: string | undefined = findPlatform()): string {
  if (!platform) {
    throw new Error(`uv is not bundled for ${process.platform}-${process.arch}`)
  }
  const resourcesPath = resolvePhiResourcesPath()
  const candidates = uvCandidates(platform, {
    resourcesPath,
    bundledRuntimeDir: getBundledResourceDir('runtime')
  })
  const binaryPath = candidates.find((candidate) => existsSync(candidate))
  if (!binaryPath) {
    const missingPath = candidates[candidates.length - 1]
    throw new Error(
      `Bundled uv for ${platform} is missing at ${missingPath}; run npm run runtime:fetch`
    )
  }
  return binaryPath
}

export function micromambaCandidates(
  platform: string,
  options: { resourcesPath?: string; bundledRuntimeDir: string }
): string[] {
  const fileName = micromambaFileName(platform)
  const bundledPath = join(options.bundledRuntimeDir, 'micromamba', platform, fileName)
  if (typeof options.resourcesPath !== 'string') return [bundledPath]
  return [join(options.resourcesPath, 'runtime', 'micromamba', platform, fileName), bundledPath]
}

export function getMicromambaPath(platform: string | undefined = findPlatform()): string {
  if (!platform) {
    throw new Error(`micromamba is not bundled for ${process.platform}-${process.arch}`)
  }
  const resourcesPath = resolvePhiResourcesPath()
  const candidates = micromambaCandidates(platform, {
    resourcesPath,
    bundledRuntimeDir: getBundledResourceDir('runtime')
  })
  const binaryPath = candidates.find((candidate) => existsSync(candidate))
  if (!binaryPath) {
    const missingPath = candidates[candidates.length - 1]
    throw new Error(
      `Bundled micromamba for ${platform} is missing at ${missingPath}; run npm run runtime:fetch`
    )
  }
  return binaryPath
}
