import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

import { posixShellQuote, powershellQuote } from '../process-ownership-headers'
import { buildScientificCacheRedirectPrelude } from './seatbelt'
import type { OsSandboxPolicy, OsSandboxProbeResult, WrappedSandboxCommand } from './types'

export type WindowsSandboxShellKind = 'powershell' | 'bash'

/**
 * Redirects common scientific tool cache variables into `%TEMP%\phi-sandbox-cache`
 * for native Windows PowerShell commands (zero WSL2).
 */
export function buildWindowsPowershellCachePrelude(): string {
  return [
    "$__phiSbTmp = if ($env:TEMP) { $env:TEMP.TrimEnd('\\','/') } else { [System.IO.Path]::GetTempPath().TrimEnd('\\','/') }",
    '$__phiSbCache = Join-Path $__phiSbTmp "phi-sandbox-cache"',
    'New-Item -ItemType Directory -Force -Path $__phiSbCache | Out-Null',
    '$env:XDG_CACHE_HOME = Join-Path $__phiSbCache "xdg"',
    '$env:MPLCONFIGDIR = Join-Path $__phiSbCache "matplotlib"',
    '$env:NUMBA_CACHE_DIR = Join-Path $__phiSbCache "numba"',
    '$env:R_USER_CACHE_DIR = Join-Path $__phiSbCache "r"',
    '$env:UV_CACHE_DIR = Join-Path $__phiSbCache "uv"',
    'Remove-Variable __phiSbTmp, __phiSbCache -ErrorAction SilentlyContinue'
  ].join('\n')
}

export function probeWindowsSandbox(
  platform: NodeJS.Platform = process.platform,
  helperPath?: string
): OsSandboxProbeResult {
  if (platform !== 'win32') {
    return { backend: 'none', available: false, reason: 'not-win32' }
  }
  if (!helperPath || !existsSync(helperPath)) {
    return { backend: 'none', available: false, reason: 'windows-helper-missing' }
  }
  const probe = spawnSync(helperPath, ['sandbox-exec', '--probe'], {
    encoding: 'utf8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  if (probe.status === 0) {
    try {
      const parsed = JSON.parse((probe.stdout ?? '').trim()) as { ok?: boolean }
      if (parsed.ok === true) {
        return { backend: 'win-restricted', available: true }
      }
    } catch {
      // Fall through to graceful degradation.
    }
  }
  return {
    backend: 'none',
    available: false,
    reason: 'windows-sandbox-probe-failed'
  }
}

export function wrapWindowsCommand(
  command: string,
  shellKind: WindowsSandboxShellKind,
  helperPath: string,
  policy: OsSandboxPolicy,
  effectiveCwd?: string
): WrappedSandboxCommand {
  const targetCwd = effectiveCwd ?? policy.cwd
  if (shellKind === 'powershell') {
    const inner = `${buildWindowsPowershellCachePrelude()}\n${command}`
    const b64 = Buffer.from(inner, 'utf8').toString('base64')
    const wrapped = `& ${powershellQuote(helperPath)} sandbox-exec --shell powershell --cwd ${powershellQuote(targetCwd)} --command-b64 ${b64}`
    return { command: wrapped, backend: 'win-restricted' }
  }

  const inner = `${buildScientificCacheRedirectPrelude()}\n${command}`
  const b64 = Buffer.from(inner, 'utf8').toString('base64')
  const wrapped = `${posixShellQuote(helperPath)} sandbox-exec --shell bash --cwd ${posixShellQuote(targetCwd)} --command-b64 ${b64}`
  return { command: wrapped, backend: 'win-restricted' }
}
