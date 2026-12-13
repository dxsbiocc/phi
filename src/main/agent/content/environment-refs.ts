import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { listInstalledPlugins } from '../plugins/loader'
import { getBundledResourceDir } from '../runtime/runtime-adapter'
import {
  computeEnvId,
  currentPlatform,
  ensureEnvironment,
  loadEnvironment,
  parseEnvironmentRef,
  parseEnvironmentSpec,
  parseExplicitLock,
  resolveManagedLockPlatform,
  type EnsureProgressEvent,
  type EnvHandle,
  type EnvKind,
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
  const envDirName =
    ref === WINDOWS_WSL_PYTHON_REF
      ? 'phi-python'
      : ref === WINDOWS_WSL_R_REF
        ? 'phi-r'
        : parsed.name === 'base' &&
            !existsSync(join(environmentsDir, 'phi-base', 'environment.yml'))
          ? 'phi-python'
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

export function readyEnvironment(root: string, descriptor: EnvironmentDescriptor): EnvHandle {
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
  try {
    const handle = loadEnvironment(root, envId)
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
        root,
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

export function buildEnvironment(
  root: string,
  descriptor: EnvironmentDescriptor,
  options: {
    signal?: AbortSignal
    onProgress?: (event: EnsureProgressEvent) => void
    fetch?: typeof globalThis.fetch
    applicationInstaller?: ApplicationInstallationProvider
  } = {}
): Promise<EnvHandle> {
  return ensureEnvironment({
    root,
    scope: descriptor.scope,
    owner: descriptor.owner,
    kind: descriptor.kind,
    spec: descriptor.spec,
    lockText: descriptor.lockText,
    platform: descriptor.platform,
    signal: options.signal,
    onProgress: options.onProgress,
    sourceDir: descriptor.sourceDir,
    fetch: options.fetch,
    applicationInstaller: options.applicationInstaller
  }).then((result) => ({
    envId: result.envId,
    prefix: result.prefix,
    metadata: result.metadata,
    ...(result.wsl ? { wsl: result.wsl } : {})
  }))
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
  return loadDescriptor(
    ref,
    'plugin',
    'package',
    plugin.id,
    dirname(join(plugin.dir, declaration.spec)),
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
  const parsed = parseEnvironmentSpec(readText(specPath, 'environment spec'))
  if (!parsed.ok) {
    throw new Error(`environment spec ${specPath} is invalid: ${parsed.errors.join('; ')}`)
  }
  const lockText = readText(lockPath, 'environment lock')
  if (parsed.spec.installation) {
    if (scope === 'phi')
      throw new Error(
        'application installations require a private environment, not a shared phi base'
      )
    validateApplicationInstallationSource(parsed.spec.installation, dir, platform)
  }
  const lock = parseExplicitLock(lockText, {
    allowEmpty: usesNativeApplicationRuntime(parsed.spec)
  })
  if (!lock.ok) {
    throw new Error(`environment lock ${lockPath} is invalid: ${lock.errors.join('; ')}`)
  }
  const descriptor: EnvironmentDescriptor = {
    ref,
    scope,
    kind,
    spec: parsed.spec,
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
