import { accessSync, constants, readFileSync } from 'node:fs'
import { isAbsolute, win32 } from 'node:path'

import { probeWsl, toWslPath, type WslProbe } from '../agent/envs/wsl'

export const TERMINAL_MINIMAL_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

const ALLOWED_ENVIRONMENT_KEYS = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSH_AUTH_SOCK'
])

const WINDOWS_ALLOWED_ENVIRONMENT_KEYS = new Set([
  'systemroot',
  'windir',
  'comspec',
  'pathext',
  'path',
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
  'systemdrive',
  'os',
  'processor_architecture',
  'number_of_processors',
  'psmodulepath',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'lang',
  'wslenv'
])

export interface TerminalShellLaunch {
  application: string
  args: string[]
  shellLabel?: string
  fallbackReason?: string
}

export interface ResolveTerminalShellOptions {
  platform?: NodeJS.Platform
  cwd?: string
  probeWsl?: () => WslProbe
}

export type TerminalFileExists = (path: string) => boolean
export type TerminalShellsReader = () => string

function envLookupCaseInsensitive(source: NodeJS.ProcessEnv, name: string): string | undefined {
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(source)) {
    if (key.toLowerCase() === lower && value !== undefined) return value
  }
  return undefined
}

export function buildTerminalEnv(
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const result: Record<string, string> = {}
  if (platform === 'win32') {
    let hasPath = false
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (WINDOWS_ALLOWED_ENVIRONMENT_KEYS.has(lower) || key.startsWith('LC_')) {
        result[key] = value
        if (lower === 'path') hasPath = true
      }
    }
    if (!hasPath) {
      const systemRoot = envLookupCaseInsensitive(source, 'SystemRoot') || 'C:\\Windows'
      result.PATH = [
        win32.join(systemRoot, 'System32'),
        systemRoot,
        win32.join(systemRoot, 'System32', 'Wbem'),
        win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0')
      ].join(';')
    }
    result.TERM = 'xterm-256color'
    result.COLORTERM = 'truecolor'
    result.TERM_PROGRAM = 'Phi'
    return result
  }

  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && (ALLOWED_ENVIRONMENT_KEYS.has(key) || key.startsWith('LC_'))) {
      result[key] = value
    }
  }

  if (result.LANG === undefined) result.LANG = 'en_US.UTF-8'
  result.TERM = 'xterm-256color'
  result.COLORTERM = 'truecolor'
  result.TERM_PROGRAM = 'Phi'
  result.PATH = TERMINAL_MINIMAL_PATH
  return result
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function readSystemShells(): string {
  try {
    return readFileSync('/etc/shells', 'utf8')
  } catch {
    return ''
  }
}

function listedShells(readShells: TerminalShellsReader): Set<string> {
  return new Set(
    readShells()
      .split(/\r?\n/u)
      .map((line) => line.replace(/#.*$/u, '').trim())
      .filter((line) => line.startsWith('/'))
  )
}

function requestedShellFailure(
  shell: string | undefined,
  shells: ReadonlySet<string>,
  fileExists: TerminalFileExists
): string | undefined {
  if (!shell) return 'SHELL is not set'
  if (!isAbsolute(shell)) return 'SHELL must be an absolute path'
  if (!shells.has(shell)) return `${shell} is not listed in /etc/shells`
  if (!fileExists(shell)) return `${shell} is not executable`
  return undefined
}

function resolveWindowsTerminalShell(
  env: NodeJS.ProcessEnv,
  fileExists: TerminalFileExists,
  options: ResolveTerminalShellOptions
): TerminalShellLaunch {
  const wsl = (options.probeWsl ?? (() => probeWsl({ platform: 'win32' })))()
  if (wsl.status === 'ready') {
    const args = ['-d', wsl.distro]
    if (options.cwd) {
      try {
        const linuxCwd = toWslPath(wsl, options.cwd)
        if (linuxCwd) args.push('--cd', linuxCwd)
      } catch {
        // Fall back to the WSL distribution's default directory if path mapping fails.
      }
    }
    return {
      application: wsl.executable,
      args,
      shellLabel: `wsl:${wsl.distro}`
    }
  }

  const systemRoot = envLookupCaseInsensitive(env, 'SystemRoot') || 'C:\\Windows'
  const programFiles = envLookupCaseInsensitive(env, 'ProgramFiles') || 'C:\\Program Files'
  const programW6432 = envLookupCaseInsensitive(env, 'ProgramW6432')
  const comspec = envLookupCaseInsensitive(env, 'COMSPEC')
  const candidates: Array<{ application: string; args: string[] }> = [
    ...(programW6432
      ? [
          {
            application: win32.join(programW6432, 'PowerShell', '7', 'pwsh.exe'),
            args: ['-NoLogo']
          }
        ]
      : []),
    { application: win32.join(programFiles, 'PowerShell', '7', 'pwsh.exe'), args: ['-NoLogo'] },
    {
      application: win32.join(
        systemRoot,
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      ),
      args: ['-NoLogo']
    },
    ...(comspec ? [{ application: comspec, args: [] }] : []),
    { application: win32.join(systemRoot, 'System32', 'cmd.exe'), args: [] }
  ]

  for (const candidate of candidates) {
    if (fileExists(candidate.application)) {
      return { application: candidate.application, args: candidate.args }
    }
  }

  throw new Error('No supported terminal shell is executable')
}

export function resolveTerminalShell(
  env: NodeJS.ProcessEnv,
  fileExists: TerminalFileExists = isExecutable,
  readShells: TerminalShellsReader = readSystemShells,
  options: ResolveTerminalShellOptions = {}
): TerminalShellLaunch {
  if ((options.platform ?? process.platform) === 'win32') {
    return resolveWindowsTerminalShell(env, fileExists, options)
  }

  const shells = listedShells(readShells)
  const fallbackReason = requestedShellFailure(env.SHELL, shells, fileExists)
  if (!fallbackReason && env.SHELL) {
    return { application: env.SHELL, args: ['-il'] }
  }

  for (const application of ['/bin/zsh', '/bin/bash']) {
    if (fileExists(application)) return { application, args: ['-il'], fallbackReason }
  }

  throw new Error('No supported terminal shell is executable')
}
