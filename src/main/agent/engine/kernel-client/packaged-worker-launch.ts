import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'

import packageJson from '../../../../../package.json' with { type: 'json' }
import {
  PHI_COMPILED_KERNEL_PATH_ENV,
  resolvePhiResourcesPath,
  type PhiCompiledWorkerSelector
} from '../../../../shared/compiled-worker-selectors'
import {
  findExternalWorkerScript,
  isPackagedBundleDir,
  sourceCheckoutPath
} from '../../../source-checkout-path'
import { localKernelBuildTarget, localKernelExecutableName } from './local-package'

export type DesktopWorkerLaunchSpec =
  | {
      readonly mode: 'compiled-kernel'
      readonly executable: string
      readonly args: readonly [PhiCompiledWorkerSelector]
    }
  | {
      readonly mode: 'bun-script'
      readonly scriptPath: string
    }

export interface PackagedKernelLookupOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly resourcesPath?: string
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly phiVersion?: string
  readonly isExecutable?: (path: string) => boolean
}

export interface ResolveDesktopWorkerLaunchOptions extends PackagedKernelLookupOptions {
  readonly selector: PhiCompiledWorkerSelector
  readonly sourceRelativePath: string
  readonly unpackedCandidates?: readonly string[]
  readonly explicitScriptPath?: string
  readonly bundleDir: string
  readonly cwd?: string
  readonly exists?: (path: string) => boolean
  readonly label?: string
}

type PackageMetadata = {
  readonly version?: unknown
}

function packageVersion(): string {
  const metadata: PackageMetadata = packageJson
  if (typeof metadata.version !== 'string' || metadata.version.length === 0) {
    throw new Error('Phi package does not declare a version')
  }
  return metadata.version
}

function defaultIsExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false
    if (platform !== 'win32') accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function resolveLookupResourcesPath(options: PackagedKernelLookupOptions): string | undefined {
  if (options.resourcesPath !== undefined) {
    return options.resourcesPath.length > 0 ? options.resourcesPath : undefined
  }
  return resolvePhiResourcesPath(options.env ?? process.env)
}

function expectedPackagedKernelPath(options: PackagedKernelLookupOptions = {}): string | undefined {
  const resourcesPath = resolveLookupResourcesPath(options)
  if (!resourcesPath) return undefined
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  let target: ReturnType<typeof localKernelBuildTarget>
  try {
    target = localKernelBuildTarget(platform, arch)
  } catch {
    return undefined
  }
  const fileName = localKernelExecutableName(target)
  const phiVersion = options.phiVersion ?? packageVersion()
  return join(resourcesPath, 'kernel', phiVersion, target, fileName)
}

function executableChecker(
  options: PackagedKernelLookupOptions,
  platform: NodeJS.Platform
): (filePath: string) => boolean {
  return options.isExecutable ?? ((filePath: string) => defaultIsExecutable(filePath, platform))
}

function formatMissingWorkerError(
  label: string,
  options: PackagedKernelLookupOptions,
  platform: NodeJS.Platform,
  arch: string
): Error {
  const expected = expectedPackagedKernelPath(options)
  if (expected) {
    return new Error(
      `${label} cannot start: expected packaged kernel at ${expected}, and no external worker script was found.`
    )
  }
  const resourcesPath = resolveLookupResourcesPath(options)
  return new Error(
    `${label} cannot start: packaged kernel is unavailable (resourcesPath=${resourcesPath ?? 'unset'}, platform=${platform}/${arch}), and no external worker script was found.`
  )
}

export function resolvePackagedKernelExecutable(
  options: PackagedKernelLookupOptions = {}
): string | undefined {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const isExecutable = executableChecker(options, platform)

  const explicit = env[PHI_COMPILED_KERNEL_PATH_ENV]
  if (explicit) return isExecutable(explicit) ? explicit : undefined

  const candidate = expectedPackagedKernelPath(options)
  return candidate && isExecutable(candidate) ? candidate : undefined
}

export function resolveDesktopWorkerLaunch(
  options: ResolveDesktopWorkerLaunchOptions
): DesktopWorkerLaunchSpec {
  if (options.explicitScriptPath) {
    return { mode: 'bun-script', scriptPath: options.explicitScriptPath }
  }

  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const isExecutable = executableChecker(options, platform)
  const label = options.label ?? options.selector

  const explicitKernel = env[PHI_COMPILED_KERNEL_PATH_ENV]
  if (explicitKernel) {
    if (!isExecutable(explicitKernel)) {
      throw new Error(
        `${label} cannot start: ${PHI_COMPILED_KERNEL_PATH_ENV} is not executable (${explicitKernel}).`
      )
    }
    return { mode: 'compiled-kernel', executable: explicitKernel, args: [options.selector] }
  }

  if (!isPackagedBundleDir(options.bundleDir)) {
    const sourcePath = sourceCheckoutPath(options.sourceRelativePath, options.bundleDir, {
      cwd: options.cwd,
      exists: options.exists
    })
    if (sourcePath) return { mode: 'bun-script', scriptPath: sourcePath }
  }

  const packagedKernel = resolvePackagedKernelExecutable({
    env,
    resourcesPath: options.resourcesPath,
    platform,
    arch,
    phiVersion: options.phiVersion,
    isExecutable
  })
  if (packagedKernel) {
    return { mode: 'compiled-kernel', executable: packagedKernel, args: [options.selector] }
  }

  if (options.unpackedCandidates && options.unpackedCandidates.length > 0) {
    const unpacked = findExternalWorkerScript(options.unpackedCandidates, options.exists)
    if (unpacked) return { mode: 'bun-script', scriptPath: unpacked }
  }

  throw formatMissingWorkerError(label, options, platform, arch)
}
