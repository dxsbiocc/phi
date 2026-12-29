import { createHash } from 'node:crypto'
import { posix } from 'node:path'

import {
  DEFAULT_UV_PYTHON_VERSION,
  extractUnpinnedPyprojectDependencies,
  resolveEnvRequestChannels,
  type SourcePackage
} from '../envs'
import type { EnvSetupRuntimeKind } from '../../../shared/envSetupTypes'
import { errorMessage } from '../../../shared/errorCodes'
import type { CommandResult } from '../workspace-host/types'
import type { RemoteEnvironmentBackend, ResolvedRemoteBaseEnvironment } from './base-environment'
import {
  classifyRemoteBuildFailure,
  formatRemoteBuildFailure,
  RemoteBuildFailureError
} from './build-failure-diagnostics'
import type { ValidRemoteEnvironmentRequest } from './environment-request-validation'
import {
  parseRemoteRSpecPlan,
  sameRemoteRSpecPlan,
  type RemoteRSpecPlan
} from './r-yaml-environment'
import { isROrBiocPackageSpec, specsSatisfied } from '../envs/spec-satisfaction'
import { canonicalSourcePackages, sameSourcePackages } from './source-packages'
import type { RemoteEnvironmentHandle, RemoteRuntimeWorkspace } from './types'

export interface EnvironmentRecord extends RemoteEnvironmentHandle {
  baseRef: string
  added: string[]
  sourcePackages?: SourcePackage[]
  rSpec?: RemoteRSpecPlan
  uvLockSha256?: string
  pythonVersion?: string
}

const REMOTE_PYTHON_PACKAGE_PATTERN = /^(?:[^:\s]+::)?python(?:$|[=<>!~\s])/i

export function inferRemoteRuntimeKind(
  record: Pick<EnvironmentRecord, 'backend' | 'packages' | 'rSpec' | 'sourcePackages'>
): EnvSetupRuntimeKind {
  if (record.backend === 'uv') return 'python'
  if (
    record.rSpec ||
    record.sourcePackages?.some((pkg) => pkg.language === 'r') ||
    record.packages.some((pkg) => isROrBiocPackageSpec(pkg))
  ) {
    return 'r'
  }
  return 'python'
}

/**
 * Computes the actionable Python interpreter path for a remote managed environment,
 * returning `undefined` for R-only environments so `env_build` never reports a
 * non-existent `<prefix>/bin/python` path.
 */
export function resolveRemoteEnvPythonPath(input: {
  ref: string
  prefix?: string
  backend: 'uv' | 'conda'
  runtimeKind?: EnvSetupRuntimeKind
  packages?: readonly string[]
}): string | undefined {
  if (!input.prefix) return undefined
  if (input.backend === 'uv') {
    return posix.join(input.prefix, 'venv', 'bin', 'python')
  }
  const pkgs = input.packages ?? []
  const hasPython = pkgs.some((pkg) => REMOTE_PYTHON_PACKAGE_PATTERN.test(pkg.trim()))
  const isROnly =
    !hasPython &&
    (input.runtimeKind === 'r' ||
      /^phi:r@\d+$/i.test(input.ref) ||
      pkgs.some((pkg) => isROrBiocPackageSpec(pkg)))
  if (isROnly) return undefined
  return posix.join(input.prefix, 'bin', 'python')
}

export function resolveEnvironmentPrefix(
  workspace: RemoteRuntimeWorkspace,
  env: Pick<EnvironmentRecord, 'envId' | 'prefix'>
): string {
  const defaultPrefix = posix.join(workspace.runtimeRoot, 'envs', env.envId)
  if (!env.prefix) return defaultPrefix
  const normalized = posix.normalize(env.prefix)
  if (normalized === defaultPrefix) return defaultPrefix
  for (const root of workspace.sharedEnvRoots ?? []) {
    if (normalized === posix.join(root, 'envs', env.envId)) return normalized
  }
  return defaultPrefix
}

export function handleFromRecord(
  workspace: RemoteRuntimeWorkspace,
  env: EnvironmentRecord
): RemoteEnvironmentHandle {
  return {
    ...(env.backend === 'uv' ? { backend: 'uv' as const } : {}),
    runtimeKind: inferRemoteRuntimeKind(env),
    ref: env.ref,
    envId: env.envId,
    name: env.name,
    prefix: resolveEnvironmentPrefix(workspace, env),
    packages: [...env.packages],
    channels: [...env.channels],
    ...(env.sourcePackages?.length
      ? { sourcePackages: env.sourcePackages.map((pkg) => ({ ...pkg })) }
      : {})
  }
}

export function bindSessionPayload(handle: RemoteEnvironmentHandle): Record<string, unknown> {
  const runtimeKind = handle.runtimeKind ?? inferRemoteRuntimeKind(handle)
  return {
    ref: handle.ref,
    envId: handle.envId,
    name: handle.name,
    prefix: handle.prefix,
    packages: [...handle.packages],
    channels: [...handle.channels],
    ...(handle.sourcePackages?.length
      ? { sourcePackages: handle.sourcePackages.map((pkg) => ({ ...pkg })) }
      : {}),
    variables: remoteEnvironmentVariables(handle.prefix, handle.backend, runtimeKind)
  }
}

export function uvEnvironmentDigest(
  uvLockSha256: string,
  pythonVersion: string,
  added: readonly string[]
): string {
  return digest(
    JSON.stringify({
      backend: 'uv',
      uvLockSha256,
      pythonVersion,
      added: [...added].sort()
    })
  )
}

export function environmentDigest(
  packages: readonly string[],
  channels: readonly string[],
  sourcePackages?: readonly SourcePackage[],
  rSpec?: RemoteRSpecPlan
): string {
  const normalized = canonicalSourcePackages(sourcePackages)
  const normalizedRSpec = parseRemoteRSpecPlan(rSpec)
  if (normalized.length > 0 || normalizedRSpec) {
    return digest(
      JSON.stringify({
        packages: [...packages].sort(),
        channels,
        ...(normalized.length > 0 ? { sourcePackages: normalized } : {}),
        ...(normalizedRSpec ? { rSpec: normalizedRSpec } : {})
      })
    )
  }
  return digest(
    JSON.stringify({
      packages: [...packages].sort(),
      channels
    })
  )
}

export function recordDigest(record: EnvironmentRecord): string {
  if (record.backend === 'uv') {
    if (!safeId(record.uvLockSha256) || typeof record.pythonVersion !== 'string') return ''
    return uvEnvironmentDigest(record.uvLockSha256, record.pythonVersion, record.added ?? [])
  }
  if (record.rSpec !== undefined && !parseRemoteRSpecPlan(record.rSpec)) return ''
  return environmentDigest(record.packages, record.channels, record.sourcePackages, record.rSpec)
}

export function sameEnvironmentMetadata(
  left: EnvironmentRecord,
  right: EnvironmentRecord
): boolean {
  const leftBackend: RemoteEnvironmentBackend = left.backend === 'uv' ? 'uv' : 'conda'
  const rightBackend: RemoteEnvironmentBackend = right.backend === 'uv' ? 'uv' : 'conda'
  if (left.envId !== right.envId || leftBackend !== rightBackend) return false
  if (!sameStringArray(left.packages, right.packages)) return false
  if (!sameStringArray(left.channels, right.channels)) return false
  if (!sameSourcePackages(left.sourcePackages, right.sourcePackages)) return false
  if (!sameRemoteRSpecPlan(left.rSpec, right.rSpec)) return false
  if (leftBackend === 'uv') {
    return (
      left.uvLockSha256 === right.uvLockSha256 &&
      left.pythonVersion === right.pythonVersion &&
      sameStringArray(left.added, right.added)
    )
  }
  return true
}

export function collectInstalledRPackages(record: {
  readonly rSpec?: RemoteRSpecPlan
  readonly sourcePackages?: readonly SourcePackage[]
}): { names: Set<string>; versions: Map<string, string> } {
  const names = new Set<string>()
  const versions = new Map<string, string>()
  const add = (raw: string, version?: string): void => {
    const cleaned = raw.trim().toLowerCase()
    if (!cleaned) return
    names.add(cleaned)
    if (version && /^\d+(?:[.-]\d+)*$/u.test(version.trim())) {
      versions.set(cleaned, version.trim())
    }
  }
  if (record.rSpec) {
    for (const pkg of record.rSpec.packages) add(pkg)
    for (const pkg of record.rSpec.archived) add(pkg.name, pkg.version)
    for (const pkg of record.rSpec.github) add(pkg.name)
  }
  if (record.sourcePackages) {
    for (const pkg of record.sourcePackages) {
      if (pkg.language === 'r') {
        add(pkg.name, pkg.source === 'cran' ? pkg.ref : undefined)
      }
    }
  }
  return { names, versions }
}

/** Record `input` resolves to on top of `base`, keeping uv packages an earlier request added. */
export function requestedRecord(
  workspace: RemoteRuntimeWorkspace,
  input: ValidRemoteEnvironmentRequest,
  previous: EnvironmentRecord | undefined,
  base: ResolvedRemoteBaseEnvironment
): EnvironmentRecord {
  const baseUvLockSha =
    base.backend === 'uv' ? (base.uvLockSha256 ?? digest(base.uvLockText ?? '')) : undefined
  const previousUvAdded =
    base.backend === 'uv' &&
    previous?.backend === 'uv' &&
    input.packages.length > 0 &&
    !input.environment.startsWith('plugin:') &&
    previous.uvLockSha256 === baseUvLockSha
      ? previous.added
      : []
  const effectiveBaseRef =
    previous && !input.environment.startsWith('plugin:') && previous.baseRef
      ? previous.baseRef
      : input.environment
  return buildExpectedRecord(
    workspace,
    { ...input, environment: effectiveBaseRef },
    base,
    previousUvAdded
  )
}

export function buildExpectedRecord(
  workspace: RemoteRuntimeWorkspace,
  input: ValidRemoteEnvironmentRequest,
  base: ResolvedRemoteBaseEnvironment,
  previousUvAdded: readonly string[] = []
): EnvironmentRecord {
  if (base.backend === 'uv') {
    const uvLockSha256 = base.uvLockSha256 ?? digest(base.uvLockText ?? '')
    const pythonVersion = base.pythonVersion ?? DEFAULT_UV_PYTHON_VERSION
    const added = uniquePackages([
      ...(base.unpinnedPyprojectDeps ?? []),
      ...previousUvAdded,
      ...input.packages
    ])
    const packages = uniquePackages([...base.packages, ...added])
    const channels = ['pypi']
    const envId = uvEnvironmentDigest(uvLockSha256, pythonVersion, added)
    const name = `remote-${envId.slice(0, 16)}`
    return {
      backend: 'uv',
      baseRef: input.environment,
      ref: `project:${name}`,
      envId,
      name,
      prefix: posix.join(workspace.runtimeRoot, 'envs', envId),
      packages,
      channels,
      added,
      uvLockSha256,
      pythonVersion
    }
  }
  const platformOs = workspace.runtimeHost.capabilities().platform.os.toLowerCase()
  const channels = resolveEnvRequestChannels(base.channels, {
    includeBioconda: platformOs !== 'win32' && platformOs !== 'windows',
    fallbackDefault: ['conda-forge']
  })
  const sourcePackages = canonicalSourcePackages(base.sourcePackages)
  const rSpec = parseRemoteRSpecPlan(base.rSpec)
  const installedR = collectInstalledRPackages({ sourcePackages, rSpec })
  const condaAdditions =
    installedR.names.size === 0
      ? input.packages
      : input.packages.filter((pkg) => {
          if (specsSatisfied([pkg], base.packages)) return true
          return !specsSatisfied([pkg], [], {
            installedRPackages: installedR.names,
            installedRPackageVersions: installedR.versions
          })
        })
  const packages = uniquePackages([...base.packages, ...condaAdditions])
  return environmentRecord(workspace, input, { packages, channels, sourcePackages, rSpec })
}

function environmentRecord(
  workspace: RemoteRuntimeWorkspace,
  input: ValidRemoteEnvironmentRequest,
  spec: {
    packages: string[]
    channels: string[]
    sourcePackages?: SourcePackage[]
    rSpec?: RemoteRSpecPlan
  }
): EnvironmentRecord {
  const sourcePackages = spec.sourcePackages ?? []
  const envId = environmentDigest(spec.packages, spec.channels, sourcePackages, spec.rSpec)
  const name = `remote-${envId.slice(0, 16)}`
  return {
    baseRef: input.environment,
    ref: `project:${name}`,
    envId,
    name,
    prefix: posix.join(workspace.runtimeRoot, 'envs', envId),
    packages: spec.packages,
    channels: spec.channels,
    added: [...input.packages],
    ...(sourcePackages.length > 0 ? { sourcePackages } : {}),
    ...(spec.rSpec ? { rSpec: spec.rSpec } : {})
  }
}

export async function storedRecordAsBase(
  workspace: RemoteRuntimeWorkspace,
  record: EnvironmentRecord,
  signal: AbortSignal
): Promise<ResolvedRemoteBaseEnvironment> {
  if (record.backend !== 'uv') {
    return {
      backend: 'conda',
      packages: record.packages,
      channels: record.channels,
      ...(record.sourcePackages ? { sourcePackages: record.sourcePackages } : {}),
      ...(record.rSpec ? { rSpec: record.rSpec } : {})
    }
  }
  const uvLockText = await readRemoteEnvTextFile(
    workspace,
    posix.join('envs', record.envId, 'uv.lock'),
    signal
  )
  if (!uvLockText || !record.uvLockSha256 || digest(uvLockText) !== record.uvLockSha256) {
    throw new Error(
      'The remote uv environment lock is missing or drifted. Rebuild the base environment before extending it.'
    )
  }
  const pyprojectText = await readRemoteEnvTextFile(
    workspace,
    posix.join('envs', record.envId, 'pyproject.toml'),
    signal
  )
  const unpinnedPyprojectDeps = extractUnpinnedPyprojectDependencies(pyprojectText, uvLockText)
  return {
    backend: 'uv',
    packages: record.packages,
    channels: ['pypi'],
    uvLockText,
    uvLockSha256: record.uvLockSha256,
    pythonVersion: record.pythonVersion,
    ...(pyprojectText !== undefined ? { pyprojectText } : {}),
    ...(unpinnedPyprojectDeps.length > 0 ? { unpinnedPyprojectDeps } : {})
  }
}

export async function readRemoteEnvTextFile(
  workspace: RemoteRuntimeWorkspace,
  relativePath: string,
  signal: AbortSignal
): Promise<string | undefined> {
  try {
    const stat = await workspace.runtimeHost.fs.stat(relativePath)
    signal.throwIfAborted()
    if (stat.kind !== 'file' || stat.size < 0 || stat.size > 16 * 1024 * 1024) return undefined
    const chunks: Buffer[] = []
    let offset = 0
    while (offset < stat.size) {
      const length = Math.min(256 * 1024, stat.size - offset)
      const range = await workspace.runtimeHost.fs.readRange(relativePath, { offset, length })
      signal.throwIfAborted()
      if (range.bytesRead <= 0) break
      chunks.push(Buffer.from(range.content.subarray(0, range.bytesRead)))
      offset += range.bytesRead
      if (range.eof) break
    }
    return Buffer.concat(chunks).toString('utf8')
  } catch (error) {
    if (signal.aborted) throw error
    return undefined
  }
}

export function createArguments(record: EnvironmentRecord, offline = false): string[] {
  return [
    '-p',
    record.prefix,
    '--override-channels',
    ...record.channels.flatMap((channel) => ['-c', channel]),
    '--yes',
    ...(offline ? ['--offline'] : []),
    ...record.packages
  ]
}

export function throwForTermination(result: CommandResult): void {
  if (result.terminationReason === 'cancelled')
    throw new Error('Remote environment creation cancelled')
  if (result.terminationReason === 'timeout')
    throw new Error('Remote environment creation timed out')
}

export function isCondaConnectivityFailure(result: CommandResult): boolean {
  const detail = `${result.stderr}\n${result.stdout}`
  return classifyRemoteBuildFailure(detail, 'conda').category === 'transient_network'
}

export function isStaleNonCondaPrefixFailure(result: CommandResult): boolean {
  const detail = `${result.stderr}\n${result.stdout}`
  return /non-conda folder exists at prefix/iu.test(detail)
}

export function throwCondaConnectivityFailure(): never {
  throw new Error(
    'The server cannot reach the conda source and the Phi local cache cannot satisfy this request. Use the conda mirror configuration provided by the server administrator, or build the environment on a machine with network access and transfer it to the server. Phi did not fall back to creating the environment locally.'
  )
}

export function throwCreateFailure(result: CommandResult): never {
  const detail = `${result.stderr}\n${result.stdout}`
  throw new RemoteBuildFailureError(
    formatRemoteBuildFailure({ backend: 'conda', detail, exitCode: result.code }),
    classifyRemoteBuildFailure(detail.trim(), 'conda')
  )
}

export function aliasPath(projectRoot: string, ref: string): string {
  return posix.join('envs', 'aliases', digest(projectRoot), `${digest(ref)}.json`)
}

export async function isFile(workspace: RemoteRuntimeWorkspace, path: string): Promise<boolean> {
  try {
    return (await workspace.runtimeHost.fs.stat(path)).kind === 'file'
  } catch {
    return false
  }
}

export function parsedRecord(value: string): EnvironmentRecord | undefined {
  try {
    return JSON.parse(value) as EnvironmentRecord
  } catch {
    return undefined
  }
}

export function remoteEnvironmentVariables(
  prefix: string,
  backend?: RemoteEnvironmentBackend,
  runtimeKind?: EnvSetupRuntimeKind
): Record<string, string> {
  if (backend === 'uv') {
    const venvDir = posix.join(prefix, 'venv')
    return {
      PATH: `${posix.join(venvDir, 'bin')}:/usr/bin:/bin`,
      VIRTUAL_ENV: venvDir,
      PHI_ENV_PREFIX: prefix,
      PHI_ENV_RUNTIME: 'python',
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONNOUSERSITE: '1',
      PYTHONDONTWRITEBYTECODE: '1'
    }
  }
  return {
    PATH: `${posix.join(prefix, 'bin')}:/usr/bin:/bin`,
    CONDA_PREFIX: prefix,
    ...(runtimeKind ? { PHI_ENV_RUNTIME: runtimeKind } : {})
  }
}

export function notReady(ref: string): { ref: string; envId: string; message: string } {
  return {
    ref,
    envId: '',
    message: `Remote environment ${ref} has not been created. Call env_request first.`
  }
}

export function uniquePackages(packages: readonly string[]): string[] {
  return [...new Set(packages)]
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function safeId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

export function sameStringArray(left: unknown, right: unknown): left is string[] {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => typeof value === 'string' && value === right[index])
  )
}

export function json(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

export function requireRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('expected an object')
  return value as Record<string, unknown>
}

export function requireText(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} is required`)
  return value
}

export function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

export function optionalRequestId(params: unknown): string | undefined {
  return optionalText(requireRecord(params).requestId)
}

export function errorText(error: unknown): string {
  return errorMessage(error)
}
