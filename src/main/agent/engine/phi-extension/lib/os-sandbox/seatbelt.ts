import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'

import { posixShellQuote } from '../process-ownership-headers'
import type { OsSandboxPolicy, OsSandboxProbeResult, WrappedSandboxCommand } from './types'

export const MACOS_SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec'

/**
 * Escapes a filesystem path for use inside an SBPL double-quoted string literal.
 * Strips NUL/CR/LF control characters so malformed paths can never break or
 * inject into the inline SBPL profile.
 */
export function escapeSbplString(value: string): string {
  return value.replace(/[\0\r\n]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function isSafeSbplPath(value: string): boolean {
  return value.length > 0 && !/[\0\r\n]/.test(value)
}

function isExistingRegularFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

/**
 * Compiles an `OsSandboxPolicy` into a minimal inline macOS Seatbelt (SBPL) profile.
 * Inline `-p <profile>` avoids per-command temp-file I/O and cleanup overhead.
 */
export function compileSeatbeltProfile(policy: OsSandboxPolicy): string {
  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow ipc-posix*)',
    '(allow file-read*)'
  ]

  if (policy.allowNetwork) {
    lines.push('(allow network*)')
  }

  if (policy.deniedReadDirs.length > 0 || policy.deniedReadFiles.length > 0) {
    const denyReadRules: string[] = []
    for (const dir of policy.deniedReadDirs) {
      if (isSafeSbplPath(dir)) denyReadRules.push(`  (subpath "${escapeSbplString(dir)}")`)
    }
    for (const file of policy.deniedReadFiles) {
      if (isSafeSbplPath(file)) denyReadRules.push(`  (literal "${escapeSbplString(file)}")`)
    }
    if (denyReadRules.length > 0) {
      lines.push('(deny file-read*', ...denyReadRules, ')')
    }
  }

  const allowWriteRules: string[] = []
  for (const root of policy.writableRoots) {
    if (!isSafeSbplPath(root)) continue
    const matcher = isExistingRegularFile(root) ? 'literal' : 'subpath'
    allowWriteRules.push(`  (${matcher} "${escapeSbplString(root)}")`)
  }
  allowWriteRules.push(
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    '  (literal "/dev/dtracehelper")',
    '  (regex #"^/dev/fd/[0-9]+$")'
  )
  lines.push('(allow file-write*', ...allowWriteRules, ')')

  const denyWriteRules: string[] = []
  for (const root of policy.deniedWriteRoots) {
    if (isSafeSbplPath(root)) denyWriteRules.push(`  (subpath "${escapeSbplString(root)}")`)
  }
  for (const dir of policy.deniedReadDirs) {
    if (isSafeSbplPath(dir)) denyWriteRules.push(`  (subpath "${escapeSbplString(dir)}")`)
  }
  for (const file of policy.deniedReadFiles) {
    if (isSafeSbplPath(file)) denyWriteRules.push(`  (literal "${escapeSbplString(file)}")`)
  }
  if (denyWriteRules.length > 0) {
    lines.push('(deny file-write*', ...denyWriteRules, ')')
  }

  return lines.join('\n')
}

/**
 * Redirects common scientific tool cache variables into a sandbox-writable temp
 * directory so tools like matplotlib, numba, Bioconductor, and uv do not fail
 * with EPERM when trying to populate `$HOME/.cache`.
 */
export function buildScientificCacheRedirectPrelude(): string {
  return [
    '__phi_sb_tmp="${TMPDIR:-/tmp}"',
    '__phi_sb_cache="${__phi_sb_tmp%/}/phi-sandbox-cache-${UID:-0}"',
    'if ! (mkdir -p "$__phi_sb_cache" 2>/dev/null && [ -w "$__phi_sb_cache" ]); then',
    '  __phi_sb_cache="/tmp/phi-sandbox-cache-${UID:-0}"',
    '  mkdir -p "$__phi_sb_cache" 2>/dev/null || true',
    'fi',
    'export XDG_CACHE_HOME="$__phi_sb_cache/xdg"',
    'export MPLCONFIGDIR="$__phi_sb_cache/matplotlib"',
    'export NUMBA_CACHE_DIR="$__phi_sb_cache/numba"',
    'export R_USER_CACHE_DIR="$__phi_sb_cache/r"',
    'export UV_CACHE_DIR="$__phi_sb_cache/uv"',
    'unset __phi_sb_tmp __phi_sb_cache'
  ].join('\n')
}

export function probeSeatbelt(platform: NodeJS.Platform = process.platform): OsSandboxProbeResult {
  if (platform !== 'darwin') {
    return { backend: 'none', available: false, reason: 'not-darwin' }
  }
  if (!existsSync(MACOS_SANDBOX_EXEC_BIN)) {
    return { backend: 'none', available: false, reason: 'sandbox-exec-missing' }
  }
  const probe = spawnSync(
    MACOS_SANDBOX_EXEC_BIN,
    ['-p', '(version 1)(allow default)', '/bin/bash', '-c', 'echo ok'],
    {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )
  if (probe.status === 0 && (probe.stdout ?? '').trim() === 'ok') {
    return { backend: 'seatbelt', available: true }
  }
  return {
    backend: 'none',
    available: false,
    reason: 'nested-or-unsupported'
  }
}

export function wrapSeatbeltCommand(
  command: string,
  compiledProfile: string
): WrappedSandboxCommand {
  const innerCommand = `${buildScientificCacheRedirectPrelude()}\n${command}`
  const wrapped = `${MACOS_SANDBOX_EXEC_BIN} -p ${posixShellQuote(compiledProfile)} /bin/bash -c ${posixShellQuote(innerCommand)}`
  return {
    command: wrapped,
    backend: 'seatbelt'
  }
}
