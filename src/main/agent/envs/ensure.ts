import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'

import Ajv from 'ajv'

import { captureActivation } from './activation'
import { createFromLock } from './build-prefix-from-lock'
import { environmentCacheDir } from './execution'
import { prefixExecutable } from './prefix-executable'
import {
  installEnvironmentApplication,
  validateApplicationInstallationSource,
  validateApplicationMetadata,
  validateEnvironmentApplicationTools,
  usesNativeApplicationRuntime
} from './applications'
import type { ApplicationInstallationProvider } from './applications/types'
import {
  ENVIRONMENT_CONTRACT_VERSION,
  computeEnvId,
  currentPlatform,
  lockSha256,
  parseExplicitLock,
  type EnvKind,
  type EnvMetadata,
  type EnvScope,
  type EnvironmentSpec,
  type PhiPlatform,
  type SourcePackage
} from './contract'
import { probeHostRequirements } from './host'
import { isCondaPrefixRelocatedOrBroken } from './load'
import { acquireEnvironmentLock, type EnvironmentLock } from './lock'
import { readEnvironmentIndex, updateEnvironmentEntry } from './index-store'
import { hasLiveEnvironmentLeases } from './leases'
import { readWrapperMirrorSettings } from '../app-settings'
import { condaChannelMirrorsFromBaseUrl } from '../../../shared/wrapperMirrorTypes'
import {
  ensureRuntimeLayout,
  prepareWslMicromambaRun,
  runMicromamba,
  withWsl,
  writeMambarc,
  type RunMicromambaOptions,
  type RuntimeSettings
} from './runtime'
import {
  lockWslEnvironment,
  readWslRuntime,
  removeWslEnvironment,
  removeWslEnvironmentSync,
  toLinuxPath,
  usesWslEnvironment,
  wslEnvironmentPrefix,
  wslRuntimeDirectory,
  type ReadyWsl,
  type WslRuntime
} from './wsl'
import { envMetadataSchema } from './schemas'
import { createSourcePackageInstaller } from './source-packages'

import { errorMessage } from '../../../shared/errorCodes'
const ajv = new Ajv({ allErrors: true, strict: false })
const validateEnvMetadata = ajv.compile(envMetadataSchema)

const inflight = new Map<string, Promise<EnsureEnvironmentResult>>()

export type EnsureProgressPhase =
  | 'check'
  | 'wait'
  | 'create'
  | 'source-packages'
  | 'application'
  | 'activation'
  | 'finalize'
  | 'done'
  | 'failed'

export interface EnsureProgressEvent {
  phase: EnsureProgressPhase
  message: string
}

export type SourcePackageInstaller = (
  prefix: string,
  packages: SourcePackage[]
) => Promise<void> | void

export interface EnsureEnvironmentInput {
  root: string
  scope: EnvScope
  owner?: string
  kind: EnvKind
  spec: EnvironmentSpec
  lockText: string
  /** Optional canonical lock/spec text used for envId and lockSha256 when lockText is solved on demand. */
  fingerprintLockText?: string
  platform?: PhiPlatform
  settings?: RuntimeSettings
  signal?: AbortSignal
  onProgress?: (event: EnsureProgressEvent) => void
  sourcePackageInstaller?: SourcePackageInstaller
  sourceDir?: string
  fetch?: typeof globalThis.fetch
  applicationInstaller?: ApplicationInstallationProvider
  hostPlatform?: NodeJS.Platform
  wsl?: ReadyWsl
}

export interface EnsureEnvironmentResult {
  envId: string
  prefix: string
  metadata: EnvMetadata
  created: boolean
  hostMissing: string[]
  wsl?: WslRuntime
}

interface PreparedEnvironment {
  key: string
  root: string
  envId: string
  prefix: string
  platform: PhiPlatform
  lockDigest: string
  ready?: EnsureEnvironmentResult
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error) return String(error.code)
  return undefined
}

function shortError(error: unknown): string {
  const message = errorMessage(error)
  const line = message.split('\n')[0] ?? message
  return line.length > 300 ? `${line.slice(0, 297)}...` : line
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('environment build aborted')
}

function validationErrors(): string {
  return (validateEnvMetadata.errors ?? [])
    .map((error) => `${error.instancePath || '(root)'} ${error.message ?? 'is invalid'}`.trim())
    .join('; ')
}

function readReadyMetadata(
  prefix: string,
  lockDigest: string,
  input: EnsureEnvironmentInput
): EnvMetadata | undefined {
  let text: string
  try {
    text = readFileSync(join(prefix, '.phi', 'env.json'), 'utf8')
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return undefined
  }
  if (!validateEnvMetadata(parsed)) return undefined
  const metadata = parsed as unknown as EnvMetadata
  const installation = input.spec.installation
  if (metadata.status !== 'ready' || metadata.lockSha256 !== lockDigest) return undefined
  if (installation) {
    if (!metadata.installation) return undefined
    try {
      validateApplicationMetadata(prefix, installation, metadata.installation, metadata.platform)
      validateEnvironmentApplicationTools(input, prefix)
    } catch {
      return undefined
    }
  } else if (metadata.installation) return undefined
  return metadata
}

function readyResult(
  prepared: PreparedEnvironment,
  metadata: EnvMetadata,
  input: EnsureEnvironmentInput
): EnsureEnvironmentResult | undefined {
  const wsl = environmentUsesWsl(input, prepared.platform)
    ? readWslRuntime(prepared.root)
    : undefined
  const prefix = wsl ? wslEnvironmentPrefix(wsl, prepared.envId) : prepared.prefix
  if (
    environmentUsesWsl(input, prepared.platform) &&
    (!wsl || !existsSync(join(prefix, 'conda-meta')))
  ) {
    return undefined
  }
  if (
    !environmentUsesWsl(input, prepared.platform) &&
    isCondaPrefixRelocatedOrBroken(prefix, metadata)
  ) {
    return undefined
  }
  const host = probeHostRequirements(input.spec.host, prepared.platform)
  return {
    envId: prepared.envId,
    prefix,
    metadata,
    created: false,
    hostMissing: host.missing,
    ...(wsl ? { wsl } : {})
  }
}

function environmentUsesWsl(input: EnsureEnvironmentInput, platform: PhiPlatform): boolean {
  return usesWslEnvironment(input.hostPlatform ?? process.platform, platform)
}

function isEnvironmentRepairNeeded(root: string, envId: string): boolean {
  const indexedStatus = readEnvironmentIndex(root).environments[envId]?.status
  return indexedStatus === 'drifted' || indexedStatus === 'failed'
}

function prepare(input: EnsureEnvironmentInput): PreparedEnvironment {
  const layout = ensureRuntimeLayout(input.root)
  const root = realpathSync(layout.root)
  const installation = input.spec.installation
  if (installation) {
    if (input.scope === 'phi')
      throw new Error(
        'application installations require a private environment, not a shared phi base'
      )
    validateApplicationInstallationSource(
      installation,
      input.sourceDir,
      input.platform ?? currentPlatform(),
      input.hostPlatform
    )
  }
  if (!usesNativeApplicationRuntime(input.spec)) {
    const channelMirrors =
      input.settings?.channelMirrors ??
      condaChannelMirrorsFromBaseUrl(readWrapperMirrorSettings().condaMirrorBaseUrl)
    const effectiveSettings = channelMirrors
      ? { ...input.settings, channelMirrors }
      : input.settings
    writeMambarc(root, effectiveSettings)
  }
  const parsedLock = parseExplicitLock(input.lockText, {
    allowEmpty: usesNativeApplicationRuntime(input.spec)
  })
  if (!parsedLock.ok) {
    throw new Error(`invalid explicit lock: ${parsedLock.errors.join('; ')}`)
  }
  const platform = input.platform ?? currentPlatform()
  const fingerprintLock = input.fingerprintLockText ?? input.lockText
  const envId = computeEnvId({
    scope: input.scope,
    owner: input.owner,
    name: input.spec.name,
    platform,
    lockText: fingerprintLock,
    sourcePackages: input.spec.sourcePackages,
    installation
  })
  const prefix = join(root, 'envs', envId)
  const lockDigest = lockSha256(fingerprintLock)
  input.onProgress?.({ phase: 'check', message: `checking ${envId}` })
  const metadata = isEnvironmentRepairNeeded(root, envId)
    ? undefined
    : readReadyMetadata(prefix, lockDigest, input)
  const prepared: PreparedEnvironment = {
    key: `${root}\0${envId}`,
    root,
    envId,
    prefix,
    platform,
    lockDigest
  }
  prepared.ready = metadata ? readyResult(prepared, metadata, input) : undefined
  if (prepared.ready) {
    input.onProgress?.({ phase: 'done', message: `${envId} is ready` })
  }
  return prepared
}

/**
 * Delete a tree whose directories may be read-only. Only directories get owner write back:
 * unlinking a file needs a writable parent, not a writable file. Files are never chmod'ed
 * here because environment files are hard links into the shared package cache; restoring
 * write on them would make the same files writable in every other environment.
 */
export function removeTree(target: string): void {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(target)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return
    throw error
  }
  if (!stat.isSymbolicLink()) grantOwnerWrite(target)
  rmSync(target, { recursive: true, force: true })
}

export async function removeTreeAsync(target: string): Promise<void> {
  const { chmod, lstat, readdir, rm } = await import('node:fs/promises')
  const grantOwnerWriteAsync = async (current: string): Promise<void> => {
    let stat: Awaited<ReturnType<typeof lstat>>
    try {
      stat = await lstat(current)
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return
      throw error
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return
    if ((stat.mode & 0o200) === 0) await chmod(current, (stat.mode & 0o777) | 0o200)
    const entries = await readdir(current)
    await Promise.all(entries.map((name) => grantOwnerWriteAsync(join(current, name))))
  }
  let stat: Awaited<ReturnType<typeof lstat>>
  try {
    stat = await lstat(target)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return
    throw error
  }
  if (!stat.isSymbolicLink()) await grantOwnerWriteAsync(target)
  await rm(target, { recursive: true, force: true })
}

/** Remove both the Linux prefix and the Windows-owned metadata marker, in that order. */
export async function removeManagedEnvironmentPrefix(
  root: string,
  envId: string,
  prefix: string,
  platform: PhiPlatform
): Promise<void> {
  if (usesWslEnvironment(process.platform, platform)) {
    const wsl = readWslRuntime(root)
    if (wsl) await removeWslEnvironment(wsl, envId, true)
  }
  await removeTreeAsync(prefix)
}

export function removeManagedEnvironmentPrefixSync(
  root: string,
  envId: string,
  prefix: string,
  platform: PhiPlatform
): void {
  if (usesWslEnvironment(process.platform, platform)) {
    const wsl = readWslRuntime(root)
    if (wsl) removeWslEnvironmentSync(wsl, envId)
  }
  removeTree(prefix)
}

function grantOwnerWrite(target: string): void {
  const stat = lstatSync(target)
  if (!stat.isDirectory() || stat.isSymbolicLink()) return
  if ((stat.mode & 0o200) === 0) chmodSync(target, (stat.mode & 0o777) | 0o200)
  for (const name of readdirSync(target)) grantOwnerWrite(join(target, name))
}

function makeTreeReadOnly(target: string): void {
  const stat = lstatSync(target)
  if (stat.isSymbolicLink()) return
  if (stat.isDirectory()) {
    for (const name of readdirSync(target)) makeTreeReadOnly(join(target, name))
  }
  const mode = stat.mode & 0o777
  const next = mode & ~0o222
  if (next !== mode) chmodSync(target, next)
}

function cloneSourcePackages(packages: SourcePackage[] | undefined): SourcePackage[] {
  return (packages ?? []).map((pkg) => ({ ...pkg }))
}

/**
 * Precompile Python bytecode while the prefix is still writable. Once it is read-only,
 * Python cannot cache .pyc files and would recompile every import on every run.
 */
async function precompilePython(
  input: EnsureEnvironmentInput,
  prefix: string,
  wsl?: RunMicromambaOptions['wsl']
): Promise<void> {
  if (!existsSync(prefixExecutable(prefix, 'python', wsl ? 'linux' : process.platform))) return
  const libDir = join(prefix, 'lib')
  const unixSites = existsSync(libDir)
    ? readdirSync(libDir)
        .filter((name) => /^python3\.\d+$/.test(name))
        .map((name) => join(libDir, name, 'site-packages'))
        .filter((dir) => existsSync(dir))
    : []
  const windowsSite = join(prefix, 'Lib', 'site-packages')
  const sitePackages = existsSync(windowsSite) ? [...unixSites, windowsSite] : unixSites
  if (sitePackages.length === 0) return
  input.onProgress?.({ phase: 'finalize', message: 'precompiling Python bytecode' })
  const result = await runMicromamba(
    [
      'run',
      '-p',
      wsl ? toLinuxPath(prefix, wsl.ready.distro) : prefix,
      'python',
      '-m',
      'compileall',
      '-q',
      '-j',
      '0',
      ...sitePackages.map((dir) => (wsl ? toLinuxPath(dir, wsl.ready.distro) : dir))
    ],
    withWsl({ root: input.root, signal: input.signal }, wsl)
  )
  if (input.signal?.aborted || result.code === null) throw new Error('environment build aborted')
  // compileall exits 1 when some file fails to compile (e.g. test fixtures with invalid
  // syntax shipped by a package); that is not a reason to fail the environment.
  if (result.code !== 0 && result.code !== 1) {
    throw new Error(`python bytecode precompilation failed (${result.code})`)
  }
}

async function installSourcePackages(
  input: EnsureEnvironmentInput,
  root: string,
  prefix: string,
  wsl?: WslRuntime
): Promise<void> {
  const packages = input.spec.sourcePackages ?? []
  if (packages.length === 0) return
  input.onProgress?.({
    phase: 'source-packages',
    message: `installing ${packages.length} source package(s)`
  })
  const installer =
    input.sourcePackageInstaller ??
    createSourcePackageInstaller({
      root,
      ...(wsl ? { wsl, storageRoot: wslRuntimeDirectory(wsl) } : {}),
      fetch: input.fetch,
      signal: input.signal,
      onProgress: input.onProgress
    })
  throwIfAborted(input.signal)
  await installer(prefix, packages)
  throwIfAborted(input.signal)
}

async function micromambaVersion(
  root: string,
  signal: AbortSignal | undefined,
  wsl?: RunMicromambaOptions['wsl']
): Promise<string> {
  const result = await runMicromamba(['--version'], withWsl({ root, signal }, wsl))
  if (signal?.aborted || result.code === null) throw new Error('environment build aborted')
  if (result.code !== 0) throw new Error(`micromamba --version failed (${result.code})`)
  const version = result.stdout.trim().split(/\s+/).pop() ?? ''
  if (!version) throw new Error('micromamba --version returned no version')
  return version
}

function writeEnvMetadata(prefix: string, metadata: EnvMetadata): void {
  if (!validateEnvMetadata(metadata)) {
    throw new Error(`env.json failed validation: ${validationErrors() || 'invalid metadata'}`)
  }
  const directory = join(prefix, '.phi')
  mkdirSync(directory, { recursive: true })
  const target = join(directory, 'env.json')
  const temporary = join(directory, `.env.${process.pid}.tmp`)
  writeFileSync(temporary, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
  try {
    renameSync(temporary, target)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // The temp file may already have been renamed.
    }
    throw error
  }
}

function markEntry(
  input: EnsureEnvironmentInput,
  prepared: PreparedEnvironment,
  status: 'building' | 'ready' | 'failed',
  error?: string
): void {
  updateEnvironmentEntry(prepared.root, prepared.envId, {
    name: input.spec.name,
    kind: input.kind,
    platform: prepared.platform,
    prefix: prepared.prefix,
    status,
    lockSha256: prepared.lockDigest,
    updatedAt: new Date().toISOString(),
    error: status === 'failed' ? (error ?? 'environment build failed') : null
  })
}

async function failBuild(
  input: EnsureEnvironmentInput,
  prepared: PreparedEnvironment,
  error: unknown,
  wsl?: WslRuntime
): Promise<never> {
  let reported = error
  try {
    if (wsl) await removeWslEnvironment(wsl, prepared.envId)
    removeTree(prepared.prefix)
  } catch (removeError) {
    reported = new Error(
      `${shortError(error)}; failed to remove prefix: ${shortError(removeError)}`
    )
  }
  try {
    markEntry(input, prepared, 'failed', shortError(reported))
  } catch {
    // The original build error is the one to surface.
  }
  input.onProgress?.({ phase: 'failed', message: shortError(reported) })
  throw reported instanceof Error ? reported : new Error(shortError(reported))
}

async function completeBuild(
  input: EnsureEnvironmentInput,
  prepared: PreparedEnvironment,
  nativeOnly: boolean,
  wsl: WslRuntime | undefined
): Promise<EnsureEnvironmentResult> {
  const prefix = wsl ? wslEnvironmentPrefix(wsl, prepared.envId) : prepared.prefix
  if (wsl) await removeWslEnvironment(wsl, prepared.envId)
  if (nativeOnly) mkdirSync(join(prefix, 'bin'), { recursive: true })
  else {
    await createFromLock(input, { ...prepared, prefix }, wsl)
  }
  await installSourcePackages(input, prepared.root, prefix, wsl)
  const captureWindowsActivation =
    !nativeOnly &&
    prepared.platform === 'win32-x64' &&
    input.spec.installation?.backend === 'python-uv'
  const earlyActivation = captureWindowsActivation
    ? await captureActivation(prepared.root, prefix, input.signal, wsl)
    : undefined
  const installation = await installEnvironmentApplication(input, {
    ...prepared,
    prefix,
    ...(earlyActivation ? { activation: earlyActivation } : {})
  })
  throwIfAborted(input.signal)
  if (!nativeOnly) await precompilePython(input, prefix, wsl)
  if (!nativeOnly) input.onProgress?.({ phase: 'activation', message: 'capturing activation' })
  const activation = nativeOnly
    ? { set: {}, pathPrepend: [join(prefix, 'bin')] }
    : (earlyActivation ?? (await captureActivation(prepared.root, prefix, input.signal, wsl)))
  const host = probeHostRequirements(input.spec.host, prepared.platform)
  input.onProgress?.({ phase: 'finalize', message: 'writing environment metadata' })
  const version = nativeOnly ? undefined : await micromambaVersion(prepared.root, input.signal, wsl)
  const builtMetadata: EnvMetadata = {
    envId: prepared.envId,
    name: input.spec.name,
    kind: input.kind,
    platform: prepared.platform,
    lockSha256: prepared.lockDigest,
    createdAt: new Date().toISOString(),
    ...(nativeOnly ? { runtimeEngine: 'native' as const } : { micromambaVersion: version }),
    ...(installation ? { installation } : {}),
    activation,
    host: host.found,
    sourcePackages: cloneSourcePackages(input.spec.sourcePackages),
    status: 'ready',
    contractVersion: ENVIRONMENT_CONTRACT_VERSION
  }
  if (wsl) {
    environmentCacheDir(wslRuntimeDirectory(wsl), prepared.envId)
    await lockWslEnvironment(wsl, prepared.envId)
  }
  writeEnvMetadata(prepared.prefix, builtMetadata)
  makeTreeReadOnly(prepared.prefix)
  markEntry(input, prepared, 'ready')
  input.onProgress?.({ phase: 'done', message: `${prepared.envId} is ready` })
  return {
    envId: prepared.envId,
    prefix,
    metadata: builtMetadata,
    created: true,
    hostMissing: host.missing,
    ...(wsl ? { wsl } : {})
  }
}

async function runBuild(
  input: EnsureEnvironmentInput,
  prepared: PreparedEnvironment
): Promise<EnsureEnvironmentResult> {
  let lock: EnvironmentLock | undefined
  let building = false
  let wsl: WslRuntime | undefined
  try {
    lock = await acquireEnvironmentLock({
      root: prepared.root,
      envId: prepared.envId,
      signal: input.signal,
      onWait: () => {
        input.onProgress?.({
          phase: 'wait',
          message: `waiting for ${prepared.envId}`
        })
      }
    })
    if (input.spec.installation)
      validateApplicationInstallationSource(
        input.spec.installation,
        input.sourceDir,
        prepared.platform,
        input.hostPlatform
      )
    const metadata = isEnvironmentRepairNeeded(prepared.root, prepared.envId)
      ? undefined
      : readReadyMetadata(prepared.prefix, prepared.lockDigest, input)
    const ready = metadata ? readyResult(prepared, metadata, input) : undefined
    if (ready) {
      input.onProgress?.({ phase: 'done', message: `${prepared.envId} is ready` })
      return ready
    }

    if (hasLiveEnvironmentLeases(prepared.root, prepared.envId))
      throw new Error(`environment ${prepared.envId} is in use by active consumer leases`)
    building = true
    markEntry(input, prepared, 'building')
    if (existsSync(prepared.prefix)) removeTree(prepared.prefix)
    const nativeOnly = usesNativeApplicationRuntime(input.spec)
    wsl = nativeOnly
      ? undefined
      : await prepareWslMicromambaRun({
          hostPlatform: input.hostPlatform,
          platform: prepared.platform,
          root: prepared.root,
          settings: input.settings,
          wsl: input.wsl
        })
    return await completeBuild(input, prepared, nativeOnly, wsl)
  } catch (error) {
    if (!building) throw error
    return await failBuild(input, prepared, error, wsl)
  } finally {
    lock?.release()
  }
}

export { acquireEnvironmentLock, type EnvironmentLock } from './lock'

export function ensureEnvironment(input: EnsureEnvironmentInput): Promise<EnsureEnvironmentResult> {
  let prepared: PreparedEnvironment
  try {
    prepared = prepare(input)
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }
  if (prepared.ready) return Promise.resolve(prepared.ready)
  const existing = inflight.get(prepared.key)
  if (existing) {
    input.onProgress?.({ phase: 'wait', message: `waiting for ${prepared.envId}` })
    return existing
  }
  const promise = runBuild(input, prepared).finally(() => {
    inflight.delete(prepared.key)
  })
  inflight.set(prepared.key, promise)
  return promise
}
