import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isPhiCompiledWorkerSelector,
  PHI_COMPILED_WORKER_SELECTORS,
  resolvePhiResourcesPath,
  type PhiCompiledWorkerSelector
} from '../../shared/compiled-worker-selectors'
import {
  resolveDesktopWorkerLaunch,
  type DesktopWorkerLaunchSpec
} from '../agent/engine/kernel-client/packaged-worker-launch'
import {
  externalWorkerPath,
  findExternalWorkerScript,
  sourceCheckoutPath
} from '../source-checkout-path'
import { resolveBunExecutable } from './terminal-bun'

const COMPILED_TARGET_SEPARATOR = '\0'

const TERMINAL_CHILD_ENV_ALLOWLIST = ['PATH', 'HOME', 'TMPDIR', 'LANG'] as const
const WINDOWS_TERMINAL_CHILD_ENV_ALLOWLIST = new Set([
  'path',
  'pathext',
  'comspec',
  'systemroot',
  'windir',
  'systemdrive',
  'userprofile',
  'homedrive',
  'homepath',
  'home',
  'username',
  'userdomain',
  'localappdata',
  'appdata',
  'temp',
  'tmp',
  'programfiles',
  'programfiles(x86)',
  'programw6432',
  'programdata',
  'commonprogramfiles',
  'commonprogramfiles(x86)',
  'os',
  'processor_architecture',
  'number_of_processors',
  'lang'
])

const TERMINAL_SCRIPT_SELECTORS: Readonly<Record<string, PhiCompiledWorkerSelector>> = {
  'terminal-worker.ts': PHI_COMPILED_WORKER_SELECTORS.terminalWorker,
  'terminal-supervisor.ts': PHI_COMPILED_WORKER_SELECTORS.terminalSupervisor
}

export interface CompiledTerminalTarget {
  readonly executable: string
  readonly selector: PhiCompiledWorkerSelector
}

export interface ResolveTerminalLaunchOptions {
  readonly fileName: string
  readonly explicitPath?: string
  readonly envName: string
  readonly bundleDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly resourcesPath?: string
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly phiVersion?: string
  readonly cwd?: string
  readonly exists?: (path: string) => boolean
  readonly isExecutable?: (path: string) => boolean
}

export function encodeCompiledTerminalTarget(
  executable: string,
  selector: PhiCompiledWorkerSelector
): string {
  return `${executable}${COMPILED_TARGET_SEPARATOR}${selector}`
}

export function parseCompiledTerminalTarget(value: string): CompiledTerminalTarget | undefined {
  const separatorIndex = value.indexOf(COMPILED_TARGET_SEPARATOR)
  if (separatorIndex <= 0) return undefined
  const executable = value.slice(0, separatorIndex)
  const selector = value.slice(separatorIndex + 1)
  if (!isPhiCompiledWorkerSelector(selector)) return undefined
  return { executable, selector }
}

export function resolveTerminalLaunch(
  options: ResolveTerminalLaunchOptions
): DesktopWorkerLaunchSpec {
  const env = options.env ?? process.env
  const explicitScriptPath = options.explicitPath || env[options.envName] || undefined
  const bundleDir = options.bundleDir ?? dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(bundleDir, options.fileName),
    join(bundleDir, 'terminal', options.fileName)
  ]
  const selector = TERMINAL_SCRIPT_SELECTORS[options.fileName]
  if (!selector) {
    if (explicitScriptPath) return { mode: 'bun-script', scriptPath: explicitScriptPath }
    const sourcePath = sourceCheckoutPath(`src/main/terminal/${options.fileName}`, bundleDir, {
      cwd: options.cwd,
      exists: options.exists
    })
    if (sourcePath) return { mode: 'bun-script', scriptPath: sourcePath }
    return {
      mode: 'bun-script',
      scriptPath: pickTerminalScript(candidates, options.exists ?? existsSync)
    }
  }
  return resolveDesktopWorkerLaunch({
    selector,
    sourceRelativePath: `src/main/terminal/${options.fileName}`,
    unpackedCandidates: candidates,
    explicitScriptPath,
    bundleDir,
    env,
    resourcesPath: options.resourcesPath,
    platform: options.platform,
    arch: options.arch,
    phiVersion: options.phiVersion,
    cwd: options.cwd,
    exists: options.exists,
    isExecutable: options.isExecutable,
    label: `Terminal ${options.fileName}`
  })
}

export function resolveTerminalScript(
  fileName: string,
  explicitPath: string | undefined,
  envName: string,
  options?: Omit<ResolveTerminalLaunchOptions, 'fileName' | 'explicitPath' | 'envName'>
): string {
  const launch = resolveTerminalLaunch({ ...options, fileName, explicitPath, envName })
  return launch.mode === 'compiled-kernel'
    ? encodeCompiledTerminalTarget(launch.executable, launch.args[0])
    : launch.scriptPath
}

/**
 * Prefer the app.asar.unpacked copy: Electron's fs reports files inside app.asar as existing,
 * but Bun runs outside Electron and cannot read them.
 */
export function pickTerminalScript(
  candidates: readonly string[],
  exists: (path: string) => boolean
): string {
  return findExternalWorkerScript(candidates, exists) ?? externalWorkerPath(candidates.at(-1) ?? '')
}

export function terminalChildEnvironment(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  if (platform === 'win32') {
    for (const [key, value] of Object.entries(sourceEnv)) {
      if (value !== undefined && WINDOWS_TERMINAL_CHILD_ENV_ALLOWLIST.has(key.toLowerCase())) {
        env[key] = value
      }
    }
    return env
  }
  for (const key of TERMINAL_CHILD_ENV_ALLOWLIST) {
    const value = sourceEnv[key]
    if (value !== undefined) env[key] = value
  }
  return env
}

export function spawnTerminalCompiledProcess(
  executable: string,
  selector: PhiCompiledWorkerSelector
): ChildProcessWithoutNullStreams {
  return spawn(executable, [selector], {
    cwd: process.cwd(),
    env: terminalChildEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
}

export function spawnBunProcess(scriptPath: string): ChildProcessWithoutNullStreams {
  const compiled = parseCompiledTerminalTarget(scriptPath)
  if (compiled) {
    return spawnTerminalCompiledProcess(compiled.executable, compiled.selector)
  }
  const resourcesPath = resolvePhiResourcesPath()
  const bunExecutable = resolveBunExecutable(process.env, undefined, {
    resourcesPath
  })
  return spawn(bunExecutable, [scriptPath], {
    cwd: process.cwd(),
    env: terminalChildEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
}
