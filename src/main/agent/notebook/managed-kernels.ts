// Managed notebook kernels (runtime foundation §5, roadmap 5.3).
//
// Phi owns one kernelspec directory, `<runtime root>/jupyter/kernels`. The managed Jupyter
// server searches only that directory. Managed kernels (`phi-python`, `phi-r`) are written
// there from their built environments; host kernels the user may pick explicitly are copied
// there as `host-<name>`, wrapped so they run with the host PATH instead of Phi's isolation.

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join, posix } from 'node:path'

import {
  EnvironmentNotReadyError,
  describeEnvironment,
  readyEnvironment,
  type EnvironmentDescriptor
} from '../content/environment-refs'
import {
  condaSpecOf,
  environmentVariables,
  prefixExecutable,
  toLinuxPath,
  usesWslEnvironment,
  type EnvHandle,
  type EnvironmentSpec,
  type PhiPlatform
} from '../envs'
import { listInstalledPlugins } from '../plugins/loader'

import { errorMessage } from '../../../shared/errorCodes'
import { wslKernelArgv } from './wsl-kernel-launch'
export const HOST_KERNEL_LABEL = 'host (unmanaged)'
export const NOT_BUILT_KERNEL_LABEL = 'not built'
export const HOST_KERNEL_PREFIX = 'host-'
export const PLUGIN_KERNEL_PREFIX = 'plugin-'

export interface ManagedKernelDefinition {
  name: string
  ref: string
  displayName: string
  language: string
  /** Set for kernels from a plugin's private environment; resolves `plugin:<name>`. */
  pluginId?: string
}

/** Order is the default order: `phi-python` is the default kernel. */
export const MANAGED_KERNELS: readonly ManagedKernelDefinition[] = [
  {
    name: 'phi-python',
    ref: 'phi:python@1',
    displayName: 'Python 3.12 (phi-python)',
    language: 'python'
  },
  { name: 'phi-r', ref: 'phi:r@1', displayName: 'R 4.4 (phi-r)', language: 'R' }
]

export const WSL_PYTHON_KERNEL_NAME = 'phi-python-wsl'

const WSL_PYTHON_KERNEL: ManagedKernelDefinition = {
  name: WSL_PYTHON_KERNEL_NAME,
  ref: 'phi:python-wsl@1',
  displayName: 'Python 3.12 (WSL2)',
  language: 'python'
}

export interface ManagedEnvironmentContext {
  /** Runtime root, normally `getRuntimeRoot()`. */
  root: string
  environmentsDir?: string
  platform?: PhiPlatform
  /** Host variables to read (defaults to `process.env`). */
  baseEnv?: NodeJS.ProcessEnv
  /** Host platform for the locale default (defaults to `process.platform`). */
  hostPlatform?: NodeJS.Platform
  /** Phi agent directory override used to find installed plugins and their environments. */
  agentDir?: string
  /** Owning plugin when resolving a `plugin:<name>` reference. */
  pluginId?: string
}

export interface KernelSpecFile {
  argv: string[]
  display_name: string
  language: string
  env?: Record<string, string>
  interrupt_mode?: 'signal' | 'message'
  metadata?: Record<string, unknown>
}

export type ManagedKernelState =
  | {
      definition: ManagedKernelDefinition
      status: 'ready'
      envId: string
      handle: EnvHandle
      resourceDir: string
      spec: KernelSpecFile
    }
  | {
      definition: ManagedKernelDefinition
      status: 'not-built'
      envId?: string
      message: string
    }

export interface HostKernelSource {
  name: string
  displayName: string
  resourceDir?: string
}

// Variables that make a Phi prefix, not the host, own a process. A host kernel launched by
// the managed server inherits them from the server and must shed them.
const ISOLATION_NAMES = [
  'PYTHONNOUSERSITE',
  'PYTHONDONTWRITEBYTECODE',
  'R_LIBS_USER',
  'R_LIBS_SITE',
  'R_PROFILE_USER',
  'R_ENVIRON_USER',
  'MPLBACKEND',
  'MPLCONFIGDIR',
  'NUMBA_CACHE_DIR',
  'XDG_CACHE_HOME',
  'PHI_ENV_ID',
  'PHI_ENV_PREFIX',
  'LC_ALL',
  'CONDA_PREFIX',
  'CONDA_DEFAULT_ENV',
  'CONDA_SHLVL',
  'CONDA_PROMPT_MODIFIER'
] as const

// ipykernel only installs its inline backend when MPLBACKEND is unset; the isolation
// default (`Agg`) would make `plt.show()` in a notebook print nothing.
const PYTHON_KERNEL_EXTRA_ENV = { MPLBACKEND: 'module://matplotlib_inline.backend_inline' }

const LOCALE_NAME = /^(LANG|LC_[A-Z_]+)$/

function kernelLocale(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(baseEnv).filter(([name]) => LOCALE_NAME.test(name)))
}

export function jupyterHome(root: string): string {
  return join(root, 'jupyter')
}

export function managedKernelsDir(root: string): string {
  return join(jupyterHome(root), 'kernels')
}

/**
 * Variables that point Jupyter at Phi's own directories so the user's
 * `~/Library/Jupyter`, `~/.local/share/jupyter`, and `~/.jupyter` are never read.
 */
export function jupyterDirectoryVariables(root: string): Record<string, string> {
  const home = jupyterHome(root)
  return {
    JUPYTER_PATH: home,
    JUPYTER_DATA_DIR: join(home, 'data'),
    JUPYTER_CONFIG_DIR: join(home, 'config'),
    JUPYTER_RUNTIME_DIR: join(home, 'runtime')
  }
}

export function describeManagedEnvironment(
  ref: string,
  ctx: ManagedEnvironmentContext
): EnvironmentDescriptor {
  return describeEnvironment(ref, {
    ...(ctx.environmentsDir ? { environmentsDir: ctx.environmentsDir } : {}),
    ...(ctx.platform ? { platform: ctx.platform } : {}),
    ...(ctx.agentDir ? { agentDir: ctx.agentDir } : {}),
    ...(ctx.pluginId ? { pluginId: ctx.pluginId } : {})
  })
}

/** The environment when it is built and ready; otherwise `notBuilt` with the gate's wording. */
export function managedEnvironmentState(
  ref: string,
  ctx: ManagedEnvironmentContext
): { handle: EnvHandle } | { notBuilt: { envId?: string; message: string } } {
  try {
    return { handle: readyEnvironment(ctx.root, describeManagedEnvironment(ref, ctx)) }
  } catch (error) {
    if (error instanceof EnvironmentNotReadyError) {
      return {
        notBuilt: {
          envId: error.envId,
          message: `environment ${error.ref} is not ready; the user must build it first`
        }
      }
    }
    return { notBuilt: { message: errorMessage(error) } }
  }
}

/**
 * The kernel's own variables: the environment's `environmentVariables` without the kept host
 * variables (the server already passes those, and proxies may carry credentials that should
 * not be written to disk). Locale variables are kept so the locale default matches the host.
 */
export function kernelEnvironmentVariables(
  definition: ManagedKernelDefinition,
  handle: EnvHandle,
  ctx: Pick<ManagedEnvironmentContext, 'baseEnv' | 'hostPlatform'> = {}
): Record<string, string> {
  return environmentVariables(handle, {
    baseEnv: kernelLocale(ctx.baseEnv),
    ...(ctx.hostPlatform ? { platform: ctx.hostPlatform } : {}),
    ...(definition.language === 'python' ? { extraEnv: PYTHON_KERNEL_EXTRA_ENV } : {})
  })
}

const DEFAULT_IRKERNEL_ARGV = [
  'R',
  '--slave',
  '-e',
  'IRkernel::main()',
  '--args',
  '{connection_file}'
]

/** IRkernel's own installed spec when present, with its `R` replaced by the prefix's or portable phi-r runtime's. */
function irkernelArgv(handle: EnvHandle, platform?: NodeJS.Platform): string[] {
  const { prefix } = handle
  const installed = join(prefix, 'share', 'jupyter', 'kernels', 'ir', 'kernel.json')
  let argv = DEFAULT_IRKERNEL_ARGV
  try {
    const parsed = JSON.parse(readFileSync(installed, 'utf8')) as { argv?: unknown }
    if (
      Array.isArray(parsed.argv) &&
      parsed.argv.length > 0 &&
      parsed.argv.every((item) => typeof item === 'string') &&
      parsed.argv.includes('{connection_file}')
    ) {
      argv = parsed.argv as string[]
    }
  } catch {
    // Not installed there (or unreadable): use IRkernel's documented argv.
  }
  const [command, ...rest] = argv
  let r = command && command.startsWith(prefix) ? command : prefixExecutable(prefix, 'R', platform)
  if (!existsSync(r) && handle.metadata.runtimeEngine === 'phi-r') {
    const rExeName = (platform ?? process.platform) === 'win32' ? 'R.exe' : 'R'
    for (const dir of handle.metadata.activation.pathPrepend) {
      const candidate = join(dir, rExeName)
      if (existsSync(candidate)) {
        r = candidate
        break
      }
    }
  }
  return [r, ...rest]
}

export function managedKernelSpec(
  definition: ManagedKernelDefinition,
  handle: EnvHandle,
  ctx: Pick<ManagedEnvironmentContext, 'baseEnv' | 'hostPlatform'> = {}
): KernelSpecFile {
  if (usesWslEnvironment(ctx.hostPlatform ?? process.platform, handle.metadata.platform)) {
    return managedWslKernelSpec(definition, handle, ctx.baseEnv)
  }
  const env = kernelEnvironmentVariables(definition, handle, ctx)
  const metadata = {
    phi: {
      managed: true,
      ref: definition.ref,
      envId: handle.envId,
      lockSha256: handle.metadata.lockSha256
    }
  }
  if (definition.language === 'python') {
    return {
      argv: [
        prefixExecutable(handle.prefix, 'python', ctx.hostPlatform),
        '-m',
        'ipykernel_launcher',
        '-f',
        '{connection_file}'
      ],
      display_name: definition.displayName,
      language: 'python',
      env,
      interrupt_mode: 'signal',
      metadata: { ...metadata, debugger: true }
    }
  }
  return {
    argv: irkernelArgv(handle, ctx.hostPlatform),
    display_name: definition.displayName,
    language: 'R',
    env,
    interrupt_mode: 'signal',
    metadata
  }
}

function managedWslKernelSpec(
  definition: ManagedKernelDefinition,
  handle: EnvHandle,
  baseEnv: NodeJS.ProcessEnv | undefined
): KernelSpecFile {
  const python = definition.language === 'python'
  const wslPrefix = toLinuxPath(handle.prefix, handle.wsl?.ready.distro)
  const [command, ...args] = python
    ? [
        posix.join(wslPrefix, 'bin', 'python'),
        '-m',
        'ipykernel_launcher',
        '-f',
        '{connection_file}'
      ]
    : [
        posix.join(wslPrefix, 'bin', 'R'),
        '--slave',
        '-e',
        'IRkernel::main()',
        '--args',
        '{connection_file}'
      ]
  return {
    argv: wslKernelArgv(handle, [command, ...args], {
      baseEnv: kernelLocale(baseEnv),
      ...(python ? { extraEnv: PYTHON_KERNEL_EXTRA_ENV } : {})
    }),
    display_name: definition.displayName,
    language: definition.language,
    interrupt_mode: 'signal',
    metadata: {
      phi: {
        managed: true,
        ref: definition.ref,
        envId: handle.envId,
        lockSha256: handle.metadata.lockSha256
      },
      ...(python ? { debugger: true } : {})
    }
  }
}

function writeIfChanged(file: string, text: string): void {
  try {
    if (readFileSync(file, 'utf8') === text) return
  } catch {
    // Missing: write it.
  }
  writeFileSync(file, text)
}

function specText(spec: KernelSpecFile): string {
  return `${JSON.stringify(spec, null, 2)}\n`
}

/**
 * Writes the kernelspec of every built managed environment and removes the spec of any
 * environment that is not built, so the server never launches a missing prefix. A spec is
 * rewritten whenever its content changes, which includes every envId change.
 */
export function syncManagedKernels(ctx: ManagedEnvironmentContext): ManagedKernelState[] {
  const dir = managedKernelsDir(ctx.root)
  mkdirSync(dir, { recursive: true })
  const hostPlatform = ctx.hostPlatform ?? process.platform
  const definitions = [
    ...MANAGED_KERNELS,
    ...pluginKernelDefinitions(ctx),
    ...(hostPlatform === 'win32' ? [WSL_PYTHON_KERNEL] : [])
  ]
  const states = definitions.map((definition) =>
    syncManagedKernel(definition, dir, { ...ctx, hostPlatform })
  )
  const live = new Set(definitions.map((definition) => definition.name))
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(PLUGIN_KERNEL_PREFIX) && !live.has(entry)) {
      rmSync(join(dir, entry), { recursive: true, force: true })
    }
  }
  return states
}

function condaDependencyNames(spec: EnvironmentSpec): string[] {
  return condaSpecOf(spec).dependencies.flatMap((dependency) =>
    typeof dependency === 'string' ? [dependency.split(/[=<>!\s]/, 1)[0]] : []
  )
}

function pinnedVersion(spec: EnvironmentSpec, name: string): string | undefined {
  const dependency = condaSpecOf(spec).dependencies.find(
    (item): item is string => typeof item === 'string' && item.startsWith(`${name}=`)
  )
  return dependency?.slice(name.length + 1)
}

/**
 * Kernels from installed plugins' private environments: an environment that ships IRkernel
 * or ipykernel gets a managed kernelspec named `plugin-<plugin id>-<environment name>`, so
 * a plugin's notebooks run in the same environment as its script tools. Disabled plugins
 * and environments without a kernel package contribute nothing.
 */
function pluginKernelDefinitions(ctx: ManagedEnvironmentContext): ManagedKernelDefinition[] {
  const definitions: ManagedKernelDefinition[] = []
  const options = ctx.agentDir ? { agentDir: ctx.agentDir } : {}
  for (const plugin of listInstalledPlugins(options)) {
    if (!plugin.enabled) continue
    for (const name of Object.keys(plugin.manifest.environments ?? {})) {
      const ref = `plugin:${name}`
      let descriptor: EnvironmentDescriptor
      try {
        descriptor = describeEnvironment(ref, {
          ...options,
          pluginId: plugin.id,
          platform: ctx.platform
        })
      } catch {
        // Not describable on this platform (missing lock or spec): no kernel to offer.
        continue
      }
      const packages = condaDependencyNames(descriptor.spec)
      const language = packages.includes('r-irkernel')
        ? 'R'
        : packages.includes('ipykernel')
          ? 'python'
          : undefined
      if (!language) continue
      const interpreter = language === 'R' ? 'r-base' : 'python'
      const version = pinnedVersion(descriptor.spec, interpreter)
      const label = language === 'R' ? 'R' : 'Python'
      definitions.push({
        name: `${PLUGIN_KERNEL_PREFIX}${plugin.id}-${name}`,
        ref,
        pluginId: plugin.id,
        displayName: `${label}${version ? ` ${version}` : ''} (${plugin.id}:${name})`,
        language
      })
    }
  }
  return definitions.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  )
}

function syncManagedKernel(
  definition: ManagedKernelDefinition,
  dir: string,
  ctx: ManagedEnvironmentContext & { hostPlatform: NodeJS.Platform }
): ManagedKernelState {
  const resourceDir = join(dir, definition.name)
  const removeSpec = (info: { message: string; envId?: string }): ManagedKernelState => {
    rmSync(resourceDir, { recursive: true, force: true })
    return { definition, status: 'not-built', ...info }
  }
  const state = managedEnvironmentState(definition.ref, { ...ctx, pluginId: definition.pluginId })
  if ('notBuilt' in state) return removeSpec(state.notBuilt)
  const { handle } = state
  let spec: KernelSpecFile
  try {
    spec = managedKernelSpec(definition, handle, ctx)
  } catch (error) {
    if (!usesWslEnvironment(ctx.hostPlatform, handle.metadata.platform)) throw error
    return removeSpec({ envId: handle.envId, message: errorMessage(error) })
  }
  mkdirSync(resourceDir, { recursive: true })
  writeIfChanged(join(resourceDir, 'kernel.json'), specText(spec))
  return { definition, status: 'ready', envId: handle.envId, handle, resourceDir, spec }
}

export function hostKernelName(name: string): string {
  return `${HOST_KERNEL_PREFIX}${name.toLocaleLowerCase()}`
}

/**
 * A host kernel launched by the managed server: `/usr/bin/env` restores the host's value of
 * every isolation variable (or unsets it) and the host PATH, then runs the host argv as is.
 */
export function hostKernelArgv(argv: string[], hostEnv: NodeJS.ProcessEnv): string[] {
  const wrapper = ['/usr/bin/env']
  const assignments: string[] = []
  for (const name of ISOLATION_NAMES) {
    const value = hostEnv[name]
    if (value === undefined) wrapper.push('-u', name)
    else assignments.push(`${name}=${value}`)
  }
  assignments.push(`PATH=${hostEnv.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`)
  return [...wrapper, ...assignments, ...argv]
}

function readKernelJson(resourceDir: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(join(resourceDir, 'kernel.json'), 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const argv = (parsed as { argv?: unknown }).argv
    if (
      !Array.isArray(argv) ||
      argv.length === 0 ||
      !argv.every((item) => typeof item === 'string')
    ) {
      return null
    }
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * Copies each host kernelspec into Phi's kernel directory as `host-<name>`, with its argv
 * wrapped by `hostKernelArgv`. Stale `host-*` copies are removed. Returns the names written.
 */
export function syncHostKernels(
  root: string,
  kernels: readonly HostKernelSource[],
  hostEnv: NodeJS.ProcessEnv = process.env
): Set<string> {
  const dir = managedKernelsDir(root)
  mkdirSync(dir, { recursive: true })
  const written = new Set<string>()
  const managed = new Set<string>(MANAGED_KERNELS.map((kernel) => kernel.name))
  for (const kernel of kernels) {
    if (!kernel.resourceDir) continue
    const name = hostKernelName(kernel.name)
    if (managed.has(name) || !/^[a-z0-9._-]+$/.test(name)) continue
    const raw = readKernelJson(kernel.resourceDir)
    if (!raw) continue
    const target = join(dir, name)
    rmSync(target, { recursive: true, force: true })
    cpSync(kernel.resourceDir, target, { recursive: true, dereference: true })
    const spec = {
      ...raw,
      argv: hostKernelArgv(raw.argv as string[], hostEnv),
      display_name: kernel.displayName,
      metadata: {
        ...(typeof raw.metadata === 'object' && raw.metadata !== null ? raw.metadata : {}),
        phi: { managed: false, hostName: kernel.name, hostResourceDir: kernel.resourceDir }
      }
    }
    writeFileSync(join(target, 'kernel.json'), `${JSON.stringify(spec, null, 2)}\n`)
    written.add(name)
  }
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(HOST_KERNEL_PREFIX) && !written.has(entry)) {
        rmSync(join(dir, entry), { recursive: true, force: true })
      }
    }
  }
  return written
}
