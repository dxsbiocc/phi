import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export type RuntimeChannel = 'prod' | 'dev'

export const RUNTIME_CHANNEL_ENV = 'PHI_RUNTIME_CHANNEL'
export const ALLOW_MULTI_INSTANCE_ENV = 'PHI_ALLOW_MULTI_INSTANCE'

export const PROD_AGENT_DIR_NAME = '.phi'
export const DEV_AGENT_DIR_NAME = '.phi-dev'
export const PROD_USER_DATA_DIR_NAME = 'Phi'
export const DEV_USER_DATA_DIR_NAME = 'Phi-Dev'
export const PROD_REMOTE_KERNEL_HOME_DIR_NAME = 'kernel-home'
export const DEV_REMOTE_KERNEL_HOME_DIR_NAME = 'kernel-home-dev'

export interface ResolveRuntimeChannelOptions {
  readonly isPackaged?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly electronVersion?: string
  readonly defaultApp?: boolean
  readonly home?: string
}

export interface ElectronAppLifecycleLike {
  readonly isPackaged: boolean
  readonly commandLine?: { hasSwitch(name: string): boolean }
  getPath(name: 'appData' | 'userData'): string
  setPath(name: 'userData', path: string): void
  requestSingleInstanceLock(): boolean
  on(event: 'second-instance', listener: () => void): unknown
  quit(): void
}

function hasExplicitUserDataDirSwitch(
  electronApp: ElectronAppLifecycleLike,
  argv: readonly string[] = process.argv
): boolean {
  if (electronApp.commandLine?.hasSwitch('user-data-dir')) return true
  return argv.some((arg) => arg === '--user-data-dir' || arg.startsWith('--user-data-dir='))
}

function inferIsPackaged(options: ResolveRuntimeChannelOptions): boolean {
  if (typeof options.isPackaged === 'boolean') return options.isPackaged
  const electronVersion = options.electronVersion ?? process.versions?.electron
  if (!electronVersion) return true
  const defaultApp =
    options.defaultApp ?? (process as NodeJS.Process & { defaultApp?: boolean }).defaultApp
  return defaultApp !== true
}

/**
 * Single source of truth for isolating dev and packaged runtime domains.
 * Packaged builds are unconditionally pinned to `prod`; unpackaged dev runs
 * default to `dev` unless explicitly opted into `prod` via PHI_RUNTIME_CHANNEL
 * or by pointing PI_CODING_AGENT_DIR directly at the prod `~/.phi` directory.
 */
export function resolveRuntimeChannel(options: ResolveRuntimeChannelOptions = {}): RuntimeChannel {
  if (inferIsPackaged(options)) return 'prod'
  const env = options.env ?? process.env
  const requested = env[RUNTIME_CHANNEL_ENV]?.trim().toLowerCase()
  if (requested === 'prod') return 'prod'
  if (requested === 'dev') return 'dev'
  const explicitAgentDir = env.PI_CODING_AGENT_DIR?.trim()
  if (explicitAgentDir) {
    const prodAgentDir = resolve(defaultPhiAgentDirForChannel('prod', options.home))
    if (resolve(explicitAgentDir) === prodAgentDir) return 'prod'
  }
  return 'dev'
}

export function defaultPhiAgentDirForChannel(
  channel: RuntimeChannel,
  home: string = homedir()
): string {
  return join(home, channel === 'dev' ? DEV_AGENT_DIR_NAME : PROD_AGENT_DIR_NAME)
}

export function userDataDirNameForChannel(channel: RuntimeChannel): string {
  return channel === 'dev' ? DEV_USER_DATA_DIR_NAME : PROD_USER_DATA_DIR_NAME
}

export function remoteKernelHomeDirName(channel: RuntimeChannel): string {
  return channel === 'dev' ? DEV_REMOTE_KERNEL_HOME_DIR_NAME : PROD_REMOTE_KERNEL_HOME_DIR_NAME
}

export function configureMainProcessRuntimeChannel(
  electronApp: ElectronAppLifecycleLike,
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly argv?: readonly string[]
    readonly onSecondInstance?: () => void
    readonly ensureDirectory?: (dir: string) => void
    readonly quitOnLockFailure?: boolean
  } = {}
): { readonly channel: RuntimeChannel; readonly hasSingleInstanceLock: boolean } {
  const env = options.env ?? process.env
  const channel = resolveRuntimeChannel({ isPackaged: electronApp.isPackaged, env })
  if (channel === 'dev' && !hasExplicitUserDataDirSwitch(electronApp, options.argv)) {
    const devUserDataDir = join(electronApp.getPath('appData'), userDataDirNameForChannel(channel))
    const ensureDir =
      options.ensureDirectory ?? ((dir: string) => mkdirSync(dir, { recursive: true }))
    try {
      ensureDir(devUserDataDir)
    } catch {
      // Best-effort: Electron will retry creation on ready if permissions allow.
    }
    electronApp.setPath('userData', devUserDataDir)
  }
  if (env[ALLOW_MULTI_INSTANCE_ENV] === '1') {
    return { channel, hasSingleInstanceLock: true }
  }
  const hasSingleInstanceLock = electronApp.requestSingleInstanceLock()
  if (!hasSingleInstanceLock) {
    if (options.quitOnLockFailure !== false) electronApp.quit()
    return { channel, hasSingleInstanceLock: false }
  }
  if (options.onSecondInstance) {
    electronApp.on('second-instance', options.onSecondInstance)
  }
  return { channel, hasSingleInstanceLock: true }
}
