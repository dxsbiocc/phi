import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { listInstalledPlugins } from '../plugins/loader'
import { getBundledResourceDir } from '../runtime/runtime-adapter'
import {
  ENVIRONMENT_CONTRACT_VERSION,
  acquireEnvironmentLock,
  broadcastEnvSetupState,
  computeEnvId,
  currentPlatform,
  detectEnvironmentBackend,
  ensureEnvironment,
  ensureModernBackendEnvironment,
  ensureRuntimeLayout,
  extractUnpinnedPyprojectDependencies,
  getSharedEnvRoots,
  loadEnvironmentFromRoots,
  lockSha256,
  parseEnvironmentRef,
  parseEnvironmentSpec,
  parseExplicitLock,
  PhiRRuntimeUnavailableError,
  resolveManagedLockPlatform,
  solveExplicitLock,
  updateEnvironmentEntry,
  type EnsureProgressEvent,
  type EnvHandle,
  type EnvKind,
  type EnvMetadata,
  type EnvScope,
  type EnvironmentSpec,
  type PhiPlatform
} from '../envs'
import { projectOwner } from '../envs/project-environments'
import type { ValidatedSkill } from './skill'
import {
  validateApplicationInstallationSource,
  validateApplicationMetadata,
  validateApplicationRuntimeTools,
  usesNativeApplicationRuntime
} from '../envs/applications'
import type { ApplicationInstallationProvider } from '../envs/applications/types'

import { errorMessage } from '../../../shared/errorCodes'

const LOCAL_ENVIRONMENT = './environment.yml'
const FALLBACK_ENVIRONMENT = 'phi:python@1'
export const WINDOWS_WSL_PYTHON_REF = 'phi:python-wsl@1'
export const WINDOWS_WSL_R_REF = 'phi:r-wsl@1'

export interface EnvironmentDescriptor {
  ref: string
  scope: EnvScope
  owner?: string
  kind: EnvKind
  spec: EnvironmentSpec
  lockText: string
  platform: PhiPlatform
  /** Windows hosts build Linux locks through WSL2 when no native lock exists. */
  runtime?: 'wsl2'
  /** Directory containing the declared environment spec and its signed installation assets. */
  sourceDir?: string
}

export function bundledEnvironmentsDir(): string {
  return join(getBundledResourceDir('runtime'), 'environments')
}

/**
 * § 3.3. The skill's own environment, else the calling session's, else `phi:python@1`
 * with a warning. Callers still have to build that environment; nothing here runs on the host.
 */
export function resolveSkillEnvironment(
  skill: ValidatedSkill,
  sessionEnvironment?: string,
  scriptPath?: string
): { ref: string; warnings: string[] } {
  const declared = skill.phi?.environment
  if (typeof declared === 'string' && declared.length > 0) {
    return { ref: declared, warnings: [] }
  }
  if (typeof sessionEnvironment === 'string' && sessionEnvironment.length > 0) {
    return { ref: sessionEnvironment, warnings: [] }
  }
  const lowerScript = scriptPath?.trim().toLowerCase() ?? ''
  if (lowerScript.endsWith('.r') || lowerScript.endsWith('.rmd')) {
    return {
      ref: 'phi:r@1',
      warnings: [`skill ${skill.name} declares no environment; inferred phi:r@1 from ${scriptPath}`]
    }
  }
  return {
    ref: FALLBACK_ENVIRONMENT,
    warnings: [`skill ${skill.name} declares no environment`]
  }
}

export function describeEnvironment(
  ref: string,
  ctx: {
    skill?: ValidatedSkill
    environmentsDir?: string
    /** Owning installed plugin; required for private `plugin:` references. */
    pluginId?: string
    /** Owning installed MCP package; required for connector-local `./environment.yml`. */
    mcpPackage?: { id: string; dir: string }
    /** Phi agent directory override used by tests and isolated runtime instances. */
    agentDir?: string
    platform?: PhiPlatform
    /** Required for `project:<name>`. The environment lives in `<projectDir>/.phi/environments/`. */
    projectDir?: string
  } = {}
): EnvironmentDescriptor {
  const parsed = parseEnvironmentRef(ref)
  const platform = ctx.platform ?? currentPlatform()
  switch (parsed.kind) {
    case 'phi':
      return describeOfficialEnvironment(ref, parsed, platform, ctx.environmentsDir)
    case 'path':
      if (parsed.path !== LOCAL_ENVIRONMENT) {
        throw new Error('package-local environment must be ./environment.yml')
      }
      if (ctx.mcpPackage) {
        return loadDescriptor(
          ref,
          'mcp',
          'package',
          ctx.mcpPackage.id,
          ctx.mcpPackage.dir,
          platform
        )
      }
      if (!ctx.skill) throw new Error('./environment.yml requires a skill')
      return loadDescriptor(ref, 'skill', 'package', ctx.skill.name, ctx.skill.dir, platform)
    case 'plugin':
      return describePluginEnvironment(ref, parsed.name, ctx.pluginId, ctx.agentDir, platform)
    case 'project':
      if (!ctx.projectDir) throw new Error('project environment requires a project directory')
      return loadDescriptor(
        ref,
        'project',
        'project',
        projectOwner(ctx.projectDir),
        join(ctx.projectDir, '.phi', 'environments', parsed.name),
        platform
      )
  }
}

function describeOfficialEnvironment(
  ref: string,
  parsed: { name: string; major: number },
  platform: PhiPlatform,
  environmentsDir = bundledEnvironmentsDir()
): EnvironmentDescriptor {
  if (parsed.major !== 1) throw new Error(`environment ${ref} is not available`)
  const useWsl = ref === WINDOWS_WSL_PYTHON_REF || ref === WINDOWS_WSL_R_REF
  if (useWsl && platform !== 'win32-x64') {
    throw new Error(`environment ${ref} requires Windows x64`)
  }
  const hasModernPhiBase =
    existsSync(join(environmentsDir, 'phi-base', 'uv.lock')) ||
    existsSync(join(environmentsDir, 'phi-base', 'environment.yml'))
  const envDirName =
    ref === WINDOWS_WSL_PYTHON_REF
      ? 'phi-python'
      : ref === WINDOWS_WSL_R_REF
        ? 'phi-r'
        : parsed.name === 'base'
          ? hasModernPhiBase
            ? 'phi-base'
            : 'phi-python'
          : `phi-${parsed.name}`
  const dir = join(environmentsDir, envDirName)
  const descriptor = loadDescriptor(
    ref,
    'phi',
    'base',
    undefined,
    dir,
    useWsl ? 'linux-x64' : platform
  )
  return useWsl ? { ...descriptor, runtime: 'wsl2' } : descriptor
}

/** The call fails closed. A missing or unfinished environment is never replaced by the host. */
export class EnvironmentNotReadyError extends Error {
  readonly ref: string
  readonly envId: string
  readonly descriptor: EnvironmentDescriptor

  constructor(ref: string, envId: string, descriptor: EnvironmentDescriptor) {
    super(`environment ${ref} is not ready`)
    this.name = 'EnvironmentNotReadyError'
    this.ref = ref
    this.envId = envId
    this.descriptor = descriptor
  }
}

export function readyEnvironment(
  root: string,
  descriptor: EnvironmentDescriptor,
  options: { sharedRoots?: readonly string[]; agentDir?: string } = {}
): EnvHandle {
  if (descriptor.spec.installation && descriptor.scope === 'phi')
    throw new Error(
      'application installations require a private environment, not a shared phi base'
    )
  if (descriptor.spec.installation)
    validateApplicationInstallationSource(
      descriptor.spec.installation,
      descriptor.sourceDir,
      descriptor.platform
    )
  const envId = computeEnvId({
    scope: descriptor.scope,
    owner: descriptor.owner,
    name: descriptor.spec.name,
    platform: descriptor.platform,
    lockText: descriptor.lockText,
    sourcePackages: descriptor.spec.sourcePackages,
    installation: descriptor.spec.installation
  })
  const sharedRoots = options.sharedRoots ?? getSharedEnvRoots(options.agentDir)
  try {
    const handle = loadEnvironmentFromRoots(root, sharedRoots, envId)
    if (descriptor.spec.installation) {
      if (!handle.metadata.installation)
        throw new Error('environment application metadata is missing')
      validateApplicationMetadata(
        handle.prefix,
        descriptor.spec.installation,
        handle.metadata.installation,
        handle.metadata.platform
      )
      validateApplicationRuntimeTools({
        root: handle.sourceRoot ?? root,
        prefix: handle.prefix,
        sourceDir: descriptor.sourceDir!,
        platform: descriptor.platform,
        installation: descriptor.spec.installation
      })
    }
    return handle
  } catch (error) {
    if (error instanceof Error && absentOrNotReady(error.message)) {
      throw new EnvironmentNotReadyError(descriptor.ref, envId, descriptor)
    }
    throw error
  }
}

export async function buildEnvironment(
  root: string,
  descriptor: EnvironmentDescriptor,
  options: {
    signal?: AbortSignal
    onProgress?: (event: EnsureProgressEvent) => void
    fetch?: typeof globalThis.fetch
    applicationInstaller?: ApplicationInstallationProvider
    sharedRoots?: readonly string[]
    agentDir?: string
  } = {}
): Promise<EnvHandle> {
  const sharedRoots = options.sharedRoots ?? getSharedEnvRoots(options.agentDir)
  if (sharedRoots.length > 0 && !descriptor.spec.installation) {
    const envId = computeEnvId({
      scope: descriptor.scope,
      owner: descriptor.owner,
      name: descriptor.spec.name,
      platform: descriptor.platform,
      lockText: descriptor.lockText,
      sourcePackages: descriptor.spec.sourcePackages,
      installation: descriptor.spec.installation
    })
    try {
      const existing = loadEnvironmentFromRoots(root, sharedRoots, envId)
      if (existing.shared) {
        options.onProgress?.({
          phase: 'done',
          message: `Reused shared environment from ${existing.sourceRoot}`
        })
        return existing
      }
    } catch {
      // Not available in shared roots; proceed to build in primary root.
    }
  }
  let fellBackFromPhiR = false
  if (descriptor.sourceDir) {
    const resolution = detectEnvironmentBackend(descriptor.sourceDir, descriptor.platform)
    if (resolution.backend === 'unavailable') {
      const alt = resolution.record.alternative
        ? ` (alternative: ${resolution.record.alternative})`
        : ''
      throw new Error(
        `Environment ${descriptor.spec.name} is unavailable on ${descriptor.platform}: ${resolution.record.reason}${alt}`
      )
    }
    if (resolution.backend === 'uv' || resolution.backend === 'phi-r') {
      const envId = computeEnvId({
        scope: descriptor.scope,
        owner: descriptor.owner,
        name: descriptor.spec.name,
        platform: descriptor.platform,
        lockText: descriptor.lockText,
        sourcePackages: descriptor.spec.sourcePackages,
        installation: descriptor.spec.installation
      })
      const canFallbackToCondaOnError = (err: unknown): boolean =>
        err instanceof PhiRRuntimeUnavailableError &&
        descriptor.platform !== 'win32-x64' &&
        (descriptor.spec.dependencies.length > 0 ||
          Boolean(
            descriptor.sourceDir &&
            existsSync(join(descriptor.sourceDir, 'locks', `${descriptor.platform}.txt`))
          ))

      if (options.signal?.aborted) throw new Error('environment build aborted')
      ensureRuntimeLayout(root)
      const lock = await acquireEnvironmentLock({
        root,
        envId,
        signal: options.signal
      })
      try {
        if (options.signal?.aborted) throw new Error('environment build aborted')
        let modern: Awaited<ReturnType<typeof ensureModernBackendEnvironment>> | undefined
        try {
          modern = await ensureModernBackendEnvironment({
            root,
            envId,
            envName: descriptor.spec.name,
            specDir: descriptor.sourceDir,
            platform: descriptor.platform,
            fetch: options.fetch,
            suppressError: canFallbackToCondaOnError,
            onSetupState: (state) => {
              options.onProgress?.({
                phase:
                  state.stage === 'done' ? 'done' : state.stage === 'error' ? 'failed' : 'create',
                message: state.message
              })
            }
          })
        } catch (err) {
          if (!canFallbackToCondaOnError(err)) throw err
          fellBackFromPhiR = true
        }
        if (modern) {
          const prefix = join(root, 'envs', envId)
          const pathPrepend =
            modern.backend === 'uv'
              ? [dirname(modern.result.pythonPath)]
              : [dirname(modern.result.rscriptPath)]
          const metadata: EnvMetadata = {
            envId,
            name: descriptor.spec.name,
            kind: descriptor.kind,
            platform: descriptor.platform,
            lockSha256: lockSha256(descriptor.lockText),
            createdAt: new Date().toISOString(),
            runtimeEngine: modern.backend,
            activation: {
              set: modern.result.env,
              pathPrepend
            },
            host: {},
            sourcePackages: [],
            status: 'ready',
            contractVersion: ENVIRONMENT_CONTRACT_VERSION
          }
          mkdirSync(join(prefix, '.phi'), { recursive: true })
          writeFileSync(
            join(prefix, '.phi', 'env.json'),
            `${JSON.stringify(metadata, null, 2)}\n`,
            'utf8'
          )
          updateEnvironmentEntry(root, envId, {
            name: descriptor.spec.name,
            kind: descriptor.kind,
            platform: descriptor.platform,
            prefix,
            status: 'ready',
            lockSha256: metadata.lockSha256
          })
          return { envId, prefix, metadata }
        }
      } finally {
        lock.release()
      }
    }
  }

  try {
    let effectiveLockText = descriptor.lockText
    let fingerprintLockText: string | undefined
    const explicitLockCheck = parseExplicitLock(descriptor.lockText, {
      allowEmpty: usesNativeApplicationRuntime(descriptor.spec)
    })
    if (!explicitLockCheck.ok) {
      const envId = computeEnvId({
        scope: descriptor.scope,
        owner: descriptor.owner,
        name: descriptor.spec.name,
        platform: descriptor.platform,
        lockText: descriptor.lockText,
        sourcePackages: descriptor.spec.sourcePackages,
        installation: descriptor.spec.installation
      })
      const cachedLockPath = join(root, 'cache', 'solved-locks', `${envId}.txt`)
      let solvedLock: string | undefined

      // Prefer a pre-locked conda manifest in sourceDir when falling back from phi-r/r.yaml
      if (descriptor.sourceDir) {
        const prelockedPath = join(descriptor.sourceDir, 'locks', `${descriptor.platform}.txt`)
        if (existsSync(prelockedPath)) {
          const prelockedText = readFileSync(prelockedPath, 'utf8')
          if (parseExplicitLock(prelockedText).ok) {
            solvedLock = prelockedText
            mkdirSync(dirname(cachedLockPath), { recursive: true })
            writeFileSync(cachedLockPath, solvedLock, 'utf8')
          }
        }
      }

      if (!solvedLock && existsSync(cachedLockPath)) {
        const cachedText = readFileSync(cachedLockPath, 'utf8')
        if (parseExplicitLock(cachedText).ok) solvedLock = cachedText
      }
      if (!solvedLock) {
        if (descriptor.platform === 'win32-x64' || descriptor.spec.dependencies.length === 0) {
          throw new Error(
            `Environment ${descriptor.spec.name} is missing a pre-locked manifest (r.lock.json, uv.lock, or locks/${descriptor.platform}.txt)`
          )
        }
        options.onProgress?.({
          phase: 'create',
          message: `Solving dependencies for ${descriptor.spec.name} (${descriptor.platform})`
        })
        solvedLock = await solveExplicitLock({
          root,
          spec: descriptor.spec,
          platform: descriptor.platform,
          signal: options.signal
        })
        mkdirSync(dirname(cachedLockPath), { recursive: true })
        writeFileSync(cachedLockPath, solvedLock, 'utf8')
      }
      effectiveLockText = solvedLock
      fingerprintLockText = descriptor.lockText
    }

    const result = await ensureEnvironment({
      root,
      scope: descriptor.scope,
      owner: descriptor.owner,
      kind: descriptor.kind,
      spec: descriptor.spec,
      lockText: effectiveLockText,
      ...(fingerprintLockText ? { fingerprintLockText } : {}),
      platform: descriptor.platform,
      signal: options.signal,
      onProgress: options.onProgress,
      sourceDir: descriptor.sourceDir,
      fetch: options.fetch,
      applicationInstaller: options.applicationInstaller
    })
    if (fellBackFromPhiR) {
      broadcastEnvSetupState({
        stage: 'done',
        envName: descriptor.spec.name,
        runtime: 'r',
        percent: 100,
        message: `R environment ${descriptor.spec.name} ready`
      })
    }
    return {
      envId: result.envId,
      prefix: result.prefix,
      metadata: result.metadata,
      ...(result.wsl ? { wsl: result.wsl } : {})
    }
  } catch (err) {
    if (fellBackFromPhiR) {
      broadcastEnvSetupState({
        stage: 'error',
        envName: descriptor.spec.name,
        runtime: 'r',
        percent: 0,
        message: err instanceof Error ? err.message : String(err)
      })
    }
    throw err
  }
}

function absentOrNotReady(message: string): boolean {
  return message.includes('metadata is missing') || message.includes(' is not ready (status:')
}

function describePluginEnvironment(
  ref: string,
  name: string,
  pluginId: string | undefined,
  agentDir: string | undefined,
  platform: PhiPlatform
): EnvironmentDescriptor {
  if (!pluginId) {
    throw new Error(`environment plugin:${name} requires a requesting plugin`)
  }
  // A requesting specialist already captured its plugin when the session started;
  // later enablement changes must not invalidate that running session's environment.
  const plugins = listInstalledPlugins(agentDir ? { agentDir } : {})
  const plugin = plugins.find((candidate) => candidate.id === pluginId)
  const declaration = plugin?.manifest.environments?.[name]
  if (!plugin || !declaration) {
    throw new Error(`environment plugin:${name} is not available`)
  }
  const declaredPath = declaration.spec ?? declaration.r ?? declaration.pyproject
  if (!declaredPath) {
    throw new Error(`environment plugin:${name} has no manifest path`)
  }
  return loadDescriptor(
    ref,
    'plugin',
    'package',
    plugin.id,
    dirname(join(plugin.dir, declaredPath)),
    platform
  )
}

function loadDescriptor(
  ref: string,
  scope: EnvScope,
  kind: EnvKind,
  owner: string | undefined,
  dir: string,
  hostPlatform: PhiPlatform
): EnvironmentDescriptor {
  const explicitLegacyWslProject =
    scope === 'project' &&
    hostPlatform === 'win32-x64' &&
    /(?:^|-)wsl(?:$|-)/.test(ref.replace(/^project:/, '')) &&
    !existsSync(join(dir, 'locks', `${hostPlatform}.txt`)) &&
    existsSync(join(dir, 'locks', 'linux-x64.txt'))
  const resolved = explicitLegacyWslProject
    ? { platform: 'linux-x64' as const, runtime: 'wsl2' as const }
    : (resolveManagedLockPlatform(hostPlatform, (platform) =>
        existsSync(join(dir, 'locks', `${platform}.txt`))
      ) ?? { platform: hostPlatform, runtime: 'native' as const })
  const platform = resolved.platform
  const specPath = join(dir, 'environment.yml')
  const lockPath = join(dir, 'locks', `${platform}.txt`)
  const backendResolution = detectEnvironmentBackend(dir, platform)
  const preferredModernLock =
    backendResolution.backend === 'uv'
      ? backendResolution.lockPath
      : backendResolution.backend === 'phi-r'
        ? (backendResolution.lockPath ?? backendResolution.specPath)
        : undefined
  const modernLockCandidate =
    preferredModernLock ??
    [
      join(dir, 'uv.lock'),
      join(dir, 'r.lock.json'),
      join(dir, 'r.yaml'),
      join(dir, 'pyproject.toml')
    ].find((candidate) => existsSync(candidate))

  let spec: EnvironmentSpec
  if (existsSync(specPath)) {
    const parsed = parseEnvironmentSpec(readText(specPath, 'environment spec'))
    if (!parsed.ok) {
      throw new Error(`environment spec ${specPath} is invalid: ${parsed.errors.join('; ')}`)
    }
    spec = parsed.spec
  } else if (modernLockCandidate) {
    const fallbackName =
      ref === LOCAL_ENVIRONMENT
        ? owner || 'env'
        : ref.replace(/^(?:phi|plugin|project):/, '').split('@')[0] || owner || 'env'
    spec = { name: fallbackName, channels: [], dependencies: [] }
  } else {
    // Preserve original missing-file error message for legacy conda environments.
    readText(specPath, 'environment spec')
    throw new Error(`environment spec is missing: ${specPath}`)
  }

  let lockText: string
  if (preferredModernLock) {
    lockText = readText(preferredModernLock, 'modern environment lock')
    if (backendResolution.backend === 'uv' && existsSync(join(dir, 'pyproject.toml'))) {
      const pyprojectText = readText(join(dir, 'pyproject.toml'), 'pyproject.toml')
      const unpinnedDeps = extractUnpinnedPyprojectDependencies(pyprojectText, lockText)
      if (unpinnedDeps.length > 0) {
        lockText = `${lockText}\n# unpinned-pyproject-deps: ${unpinnedDeps.join(',')}\n`
      }
    }
  } else if (existsSync(lockPath)) {
    lockText = readText(lockPath, 'environment lock')
    if (spec.installation) {
      if (scope === 'phi')
        throw new Error(
          'application installations require a private environment, not a shared phi base'
        )
      validateApplicationInstallationSource(spec.installation, dir, platform)
    }
    const lock = parseExplicitLock(lockText, {
      allowEmpty: usesNativeApplicationRuntime(spec)
    })
    if (!lock.ok) {
      throw new Error(`environment lock ${lockPath} is invalid: ${lock.errors.join('; ')}`)
    }
  } else if (modernLockCandidate) {
    lockText = readText(modernLockCandidate, 'modern environment lock')
  } else {
    lockText = readText(lockPath, 'environment lock')
  }
  const descriptor: EnvironmentDescriptor = {
    ref,
    scope,
    kind,
    spec,
    lockText,
    platform,
    sourceDir: dir
  }
  if (resolved.runtime === 'wsl2') descriptor.runtime = 'wsl2'
  if (owner !== undefined) descriptor.owner = owner
  return descriptor
}

function readText(file: string, label: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
      throw new Error(`${label} is missing: ${file}`)
    }
    const message = errorMessage(error)
    throw new Error(`cannot read ${label} ${file}: ${message}`)
  }
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error) return String(error.code)
  return undefined
}
