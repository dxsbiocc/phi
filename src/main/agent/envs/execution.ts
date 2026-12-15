import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { type EnvMetadata } from './contract'
import { isReservedExecutionName } from '../engine/phi-extension'
import { ownedRuntimeDirectory } from './ownership'
import { normalizeWindowsEnvironment, windowsSystemPath } from './runtime'
import { spawnWslProcess, type WslProcess } from './wsl-process'
import {
  toLinuxPath,
  toWslPath,
  usesWslEnvironment,
  type ReadyWsl,
  type WslRuntime,
  wslArgument,
  wslProcessEnvironment,
  wslSpawnArgv
} from './wsl'

import { errorMessage } from '../../../shared/errorCodes'
export { loadEnvironment } from './load'

export const EXECUTION_CONTRACT_VERSION = '1.0.0'

/** `{ envId, prefix, metadata }` as returned by `ensureEnvironment`. */
export interface EnvHandle {
  envId: string
  prefix: string
  metadata: EnvMetadata
  wsl?: WslRuntime
  /** True when this environment was resolved read-only from a sharedEnvRoot. */
  shared?: boolean
  /** Runtime root directory that holds this environment prefix. */
  sourceRoot?: string
}

export interface ExecutionOptions {
  /** Defaults to `process.env`. */
  baseEnv?: NodeJS.ProcessEnv
  extraEnv?: Record<string, string>
  /** Defaults to `process.platform`. Selects path and environment conventions. */
  platform?: NodeJS.Platform
}

export interface RunOptions {
  cwd: string
  timeoutMs?: number
  signal?: AbortSignal
  onOutput?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void
  stdin?: string
  /** Defaults to 1 MiB per stream. */
  maxOutputBytes?: number
  extraEnv?: Record<string, string>
  baseEnv?: NodeJS.ProcessEnv
  /** Defaults to `process.platform`. Windows + a Linux lock runs through WSL2. */
  hostPlatform?: NodeJS.Platform
  wsl?: ReadyWsl
}

export interface EnvironmentCommand {
  executable: string
  args: string[]
  cwd?: string
  env: NodeJS.ProcessEnv
  runtime: 'native' | 'wsl2'
  resolvedCommand: string
  wsl?: ReadyWsl
  linuxEnv?: Record<string, string>
}

export interface RunResult {
  envId: string
  argv: string[]
  resolvedCommand: string
  cwd: string
  exitCode: number | null
  signal: string | null
  terminated?: 'timeout' | 'aborted'
  stdout: string
  stderr: string
  truncated: { stdout: boolean; stderr: boolean }
  durationMs: number
}

// Host variables copied into a content process. Every `LC_*` is kept.
// Everything else is dropped, including PATH, PYTHON*, CONDA_*, MAMBA_*,
// R_*, JAVA_HOME, LD_*, and DYLD_*.
const KEPT_HOST_NAMES = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TERM',
  'TZ',
  'LANG',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'REQUESTS_CA_BUNDLE',
  'SSH_AUTH_SOCK'
])

const WINDOWS_KEPT_HOST_NAMES = new Set([
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SystemRoot',
  'windir',
  'TEMP',
  'TMP',
  'PATHEXT',
  'COMSPEC'
])

const UNIX_SYSTEM_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
const CACHE_DIRECTORIES = ['matplotlib', 'numba', 'xdg'] as const
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024
const KILL_GRACE_MS = 5000
const UTF8_LOCALE = /utf-?8/i

function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error) return String(error.code)
  return undefined
}

function keptHostName(name: string): boolean {
  return name.startsWith('LC_') || KEPT_HOST_NAMES.has(name) || WINDOWS_KEPT_HOST_NAMES.has(name)
}

function pathDelimiter(platform: NodeJS.Platform): string {
  return platform === 'win32' ? ';' : ':'
}

function rejectExtraEnv(
  extra: Record<string, string> | undefined,
  platform: NodeJS.Platform
): void {
  if (!extra) return
  for (const name of Object.keys(extra)) {
    const key = platform === 'win32' ? name.toUpperCase() : name
    if (isReservedExecutionName(key)) throw new Error(`extraEnv cannot set ${name}`)
  }
}

/** Adds LC_ALL when the effective locale (LC_ALL, else LC_CTYPE, else LANG) is not UTF-8. */
function utf8LocaleEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Record<string, string> {
  const effective = env.LC_ALL || env.LC_CTYPE || env.LANG || ''
  if (UTF8_LOCALE.test(effective)) return {}
  return { LC_ALL: platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' }
}

function runtimeRoot(prefix: string): string {
  return dirname(dirname(prefix))
}

function isInsideDirectory(entry: string, directory: string): boolean {
  const relativePath = relative(directory, entry)
  return relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath))
}

function realPathOrSelf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function environmentPath(
  prefix: string,
  metadata: EnvMetadata,
  platform: NodeJS.Platform,
  host: NodeJS.ProcessEnv
): string {
  const entries: string[] = []
  const seen = new Set<string>()
  const add = (entry: string): void => {
    if (entry.length === 0) return
    const key = platform === 'win32' ? win32.normalize(entry).toLowerCase() : entry
    if (seen.has(key)) return
    seen.add(key)
    entries.push(entry)
  }
  // Only the environment's own directories. `micromamba run` also prepends the runtime's
  // `condabin`, which would expose micromamba itself to content if it ever existed.
  // Activation records real paths, while a handle may reach the prefix through a symlink
  // (macOS /var -> /private/var, a symlinked ~/.phi), so compare against both spellings.
  const prefixes = [prefix, realPathOrSelf(prefix)]
  for (const entry of metadata.activation.pathPrepend) {
    if (prefixes.some((candidate) => isInsideDirectory(entry, candidate))) add(entry)
  }
  for (const executable of Object.values(metadata.host)) add(dirname(executable))
  for (const entry of platform === 'win32' ? windowsSystemPath(host) : UNIX_SYSTEM_PATH) add(entry)
  return entries.join(pathDelimiter(platform))
}

function isolationVariables(
  env: EnvHandle,
  cache: string,
  platform: NodeJS.Platform
): Record<string, string> {
  const joinPath = env.wsl ? posix.join : join
  const prefix = env.wsl ? toLinuxPath(env.prefix, env.wsl.ready.distro) : env.prefix
  const library = joinPath(prefix, 'lib', 'R', 'library')
  const discarded = platform === 'win32' ? 'NUL' : '/dev/null'
  return {
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    ...(platform === 'win32' ? { PYTHONUTF8: '1' } : {}),
    R_LIBS_USER: library,
    R_LIBS_SITE: library,
    R_PROFILE_USER: discarded,
    R_ENVIRON_USER: discarded,
    MPLBACKEND: 'Agg',
    MPLCONFIGDIR: joinPath(cache, 'matplotlib'),
    NUMBA_CACHE_DIR: joinPath(cache, 'numba'),
    XDG_CACHE_HOME: joinPath(cache, 'xdg'),
    PHI_ENV_ID: env.envId,
    PHI_ENV_PREFIX: prefix
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function assertDirectory(cwd: string): void {
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(cwd)
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error(`cwd is not an existing directory: ${cwd}`)
    }
    throw error
  }
  if (!info.isDirectory()) throw new Error(`cwd is not an existing directory: ${cwd}`)
}

interface CapturedStream {
  push: (chunk: Buffer) => void
  end: () => void
  text: () => string
  wasTruncated: () => boolean
}

function captureStream(
  stream: 'stdout' | 'stderr',
  maxBytes: number,
  onOutput: RunOptions['onOutput']
): CapturedStream {
  const chunks: Buffer[] = []
  let bytes = 0
  let truncated = false
  const decoder = new StringDecoder('utf8')
  return {
    push(chunk: Buffer): void {
      const text = decoder.write(chunk)
      if (text.length > 0) onOutput?.({ stream, text })
      if (truncated) return
      const remaining = maxBytes - bytes
      if (chunk.length <= remaining) {
        if (chunk.length > 0) chunks.push(Buffer.from(chunk))
        bytes += chunk.length
        return
      }
      if (remaining > 0) chunks.push(Buffer.from(chunk.subarray(0, remaining)))
      bytes = maxBytes
      truncated = true
    },
    end(): void {
      const text = decoder.end()
      if (text.length > 0) onOutput?.({ stream, text })
    },
    text(): string {
      return Buffer.concat(chunks).toString('utf8')
    },
    wasTruncated(): boolean {
      return truncated
    }
  }
}

function spawnCommand(
  env: EnvHandle,
  argv: readonly string[],
  plan: EnvironmentCommand,
  options: RunOptions
): Promise<RunResult> {
  const resolved = plan.resolvedCommand
  if (options.signal?.aborted) {
    return Promise.resolve({
      envId: env.envId,
      argv: [...argv],
      resolvedCommand: resolved,
      cwd: options.cwd,
      exitCode: null,
      signal: null,
      terminated: 'aborted',
      stdout: '',
      stderr: '',
      truncated: { stdout: false, stderr: false },
      durationMs: 0
    })
  }
  let child: ChildProcess
  let wslProcess: WslProcess | undefined
  try {
    const childOptions = {
      cwd: plan.cwd,
      env: plan.env,
      shell: false,
      windowsHide: true,
      detached: plan.runtime === 'native' && process.platform !== 'win32',
      stdio: 'pipe' as const
    }
    wslProcess = env.wsl ? spawnWslProcess(env.wsl, plan, childOptions) : undefined
    child = wslProcess?.child ?? spawn(plan.executable, plan.args, childOptions)
  } catch (error) {
    const message = errorMessage(error)
    throw new Error(`failed to spawn ${resolved}: ${message}`)
  }

  const output = child.stdout
  const errors = child.stderr
  const input = child.stdin
  if (!output || !errors || !input) {
    if (wslProcess) wslProcess.signal('SIGKILL')
    else child.kill('SIGKILL')
    throw new Error(`failed to spawn ${resolved}: stdio pipes were not created`)
  }

  const started = Date.now()
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const stdout = captureStream('stdout', maxBytes, options.onOutput)
  const stderr = captureStream('stderr', maxBytes, options.onOutput)

  return new Promise((resolveResult, reject) => {
    let settled = false
    let termination: 'timeout' | 'aborted' | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const cleanup = (): void => {
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      signalGroup('SIGKILL')
      reject(error instanceof Error ? error : new Error(String(error)))
    }

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return
      settled = true
      cleanup()
      try {
        stdout.end()
        stderr.end()
      } catch (error) {
        signalGroup('SIGKILL')
        reject(error instanceof Error ? error : new Error(String(error)))
        return
      }
      const result: RunResult = {
        envId: env.envId,
        argv: [...argv],
        resolvedCommand: resolved,
        cwd: options.cwd,
        exitCode: termination ? null : code,
        signal,
        stdout: stdout.text(),
        stderr: stderr.text(),
        truncated: { stdout: stdout.wasTruncated(), stderr: stderr.wasTruncated() },
        durationMs: Date.now() - started
      }
      if (termination) result.terminated = termination
      resolveResult(result)
    }

    const signalGroup = (signal: 'SIGTERM' | 'SIGKILL'): void => {
      try {
        if (wslProcess) wslProcess.signal(signal)
        else if (child.pid !== undefined && process.platform !== 'win32') {
          process.kill(-child.pid, signal)
        } else {
          child.kill(signal)
        }
      } catch {
        child.kill(signal)
      }
    }
    const terminate = (reason: 'timeout' | 'aborted'): void => {
      if (settled || termination) return
      termination = reason
      signalGroup('SIGTERM')
      if (settled) return
      killTimer = setTimeout(() => {
        if (!settled) signalGroup('SIGKILL')
      }, KILL_GRACE_MS)
      killTimer.unref?.()
    }

    const onAbort = (): void => {
      terminate('aborted')
    }

    output.on('data', (chunk: Buffer) => {
      try {
        stdout.push(chunk)
      } catch (error) {
        fail(error)
      }
    })
    errors.on('data', (chunk: Buffer) => {
      try {
        stderr.push(chunk)
      } catch (error) {
        fail(error)
      }
    })
    input.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') return
    })
    child.on('error', (error: Error) => {
      if (settled) return
      if (termination) {
        if (child.pid === undefined) finish(null, null)
        return
      }
      fail(new Error(`failed to spawn ${resolved}: ${error.message}`))
    })
    child.on('close', (code, signal) => {
      finish(code, signal)
    })

    if (options.stdin !== undefined) input.write(options.stdin)
    input.end()

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        terminate('timeout')
      }, options.timeoutMs)
      timer.unref?.()
    }
    if (options.signal) {
      if (options.signal.aborted) terminate('aborted')
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

export function sanitizeHostEnvironment(
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const env: Record<string, string> = {}
  const host = platform === 'win32' ? normalizeWindowsEnvironment(base) : base
  for (const [name, value] of Object.entries(host)) {
    if (value === undefined || !keptHostName(name)) continue
    env[name] = value
  }
  return env
}

/** `<root>/cache/<envId>`, with `matplotlib`, `numba`, and `xdg` created on demand. */
export function environmentCacheDir(root: string, envId: string): string {
  const cache = join(root, 'cache', envId)
  for (const name of CACHE_DIRECTORIES) mkdirSync(join(cache, name), { recursive: true })
  return cache
}

/** Delete `<root>/cache/<envId>`. `collectGarbage` should call this when it removes an environment. */
export function removeEnvironmentCache(root: string, envId: string): void {
  rmSync(ownedRuntimeDirectory(root, 'cache', envId), { recursive: true, force: true })
}

export function environmentVariables(
  env: EnvHandle,
  options: ExecutionOptions = {}
): Record<string, string> {
  if (env.wsl) return wslEnvironmentVariables(env, env.wsl, options)
  const platform = options.platform ?? process.platform
  const windows = platform === 'win32'
  rejectExtraEnv(options.extraEnv, platform)
  const host = sanitizeHostEnvironment(options.baseEnv ?? process.env, platform)
  const activation = env.metadata.activation.set
  const extra = options.extraEnv
  const variables = { ...host, ...(windows ? normalizeWindowsEnvironment(activation) : activation) }
  const cache = environmentCacheDir(runtimeRoot(env.prefix), env.envId)
  return {
    ...variables,
    ...isolationVariables(env, cache, platform),
    ...utf8LocaleEnv(variables, platform),
    ...(windows && extra ? normalizeWindowsEnvironment(extra) : extra),
    PATH: environmentPath(env.prefix, env.metadata, platform, host)
  }
}

function wslEnvironmentVariables(
  env: EnvHandle,
  wsl: WslRuntime,
  options: ExecutionOptions
): Record<string, string> {
  rejectExtraEnv(options.extraEnv, 'linux')
  const host = sanitizeHostEnvironment(options.baseEnv ?? process.env, 'linux')
  for (const name of ['USER', 'LOGNAME', 'TMPDIR', 'SSH_AUTH_SOCK']) delete host[name]
  const vars = { ...host, ...env.metadata.activation.set, HOME: wsl.linuxHome }
  const prefix = toLinuxPath(env.prefix, wsl.ready.distro)
  const cache = posix.join(wsl.linuxRoot, 'cache', env.envId)
  const paths = env.metadata.activation.pathPrepend.filter((entry) =>
    posix.resolve(entry).startsWith(`${prefix}/`)
  )
  return {
    ...vars,
    ...isolationVariables(env, cache, 'linux'),
    ...utf8LocaleEnv(vars, 'linux'),
    ...options.extraEnv,
    PATH: [...new Set([posix.join(prefix, 'bin'), ...paths, ...UNIX_SYSTEM_PATH])].join(':')
  }
}

function commandLooksAbsolute(command: string, platform: NodeJS.Platform): boolean {
  return (
    isAbsolute(command) || command.includes('/') || (platform === 'win32' && command.includes('\\'))
  )
}

function pathCommandCandidates(
  directory: string,
  command: string,
  platform: NodeJS.Platform
): string[] {
  if (platform !== 'win32') return [join(directory, command)]
  if (/\.[A-Za-z0-9]+$/u.test(command)) return [join(directory, command)]
  const extensions = (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
  return [join(directory, command), ...extensions.map((ext) => join(directory, `${command}${ext}`))]
}

export function resolveCommand(
  command: string,
  pathValue: string,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (command.length === 0) return undefined
  if (commandLooksAbsolute(command, platform)) {
    return isExecutableFile(command) ? resolve(command) : undefined
  }
  for (const directory of pathValue.split(pathDelimiter(platform))) {
    if (directory.length === 0) continue
    for (const candidate of pathCommandCandidates(directory, command, platform)) {
      if (isExecutableFile(candidate)) return resolve(candidate)
    }
  }
  return undefined
}

export function prepareEnvironmentCommand(
  env: EnvHandle,
  argv: readonly string[],
  options: Pick<RunOptions, 'baseEnv' | 'extraEnv' | 'hostPlatform' | 'wsl'> & { cwd?: string } = {}
): EnvironmentCommand {
  const [command, ...args] = argv
  if (!command) throw new Error(`command not found in environment ${env.envId}: ${command ?? ''}`)
  if (options.cwd) assertDirectory(options.cwd)
  const hostPlatform = options.hostPlatform ?? process.platform
  if (!env.wsl && usesWslEnvironment(hostPlatform, env.metadata.platform)) {
    throw new Error(`environment ${env.envId} must be built in Phi's WSL runtime`)
  }
  const variables = environmentVariables(env, {
    baseEnv: options.baseEnv,
    extraEnv: options.extraEnv,
    platform: hostPlatform
  })
  if (env.wsl) {
    const ready = options.wsl ?? env.wsl.ready
    if (ready.distro.toLowerCase() !== env.wsl.ready.distro.toLowerCase()) {
      throw new Error(
        `environment ${env.envId} was built in WSL distribution ${env.wsl.ready.distro}`
      )
    }
    const resolvedCommand = wslArgument(command, ready)
    if (resolvedCommand.includes('=')) throw new Error('WSL executable name cannot contain =')
    const plan = wslSpawnArgv(
      ready,
      resolvedCommand,
      args.map((arg) => wslArgument(arg, ready)),
      {
        cwd: options.cwd ? toWslPath(ready, options.cwd) : undefined,
        env: variables
      }
    )
    return {
      ...plan,
      env: wslProcessEnvironment(),
      runtime: 'wsl2',
      resolvedCommand,
      wsl: ready,
      linuxEnv: variables
    }
  }
  const resolved =
    resolveCommand(command, variables.PATH ?? '', hostPlatform) ??
    (command === 'python' && hostPlatform !== 'win32'
      ? resolveCommand('python3', variables.PATH ?? '', hostPlatform)
      : undefined)
  if (!resolved) throw new Error(`command not found in environment ${env.envId}: ${command}`)
  return {
    executable: resolved,
    args,
    cwd: options.cwd,
    env: variables,
    runtime: 'native',
    resolvedCommand: resolved
  }
}

export async function runInEnvironment(
  env: EnvHandle,
  argv: readonly string[],
  options: RunOptions
): Promise<RunResult> {
  const plan = prepareEnvironmentCommand(env, argv, options)
  return await spawnCommand(env, argv, plan, options)
}
