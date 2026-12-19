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
  return value
    .replace(/[\0\r\n]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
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

function formatSbplRules(paths: readonly string[], matcher: 'subpath' | 'literal'): string[] {
  const rules: string[] = []
  for (const target of paths) {
    if (isSafeSbplPath(target)) {
      rules.push(`  (${matcher} "${escapeSbplString(target)}")`)
    }
  }
  return rules
}

function formatWritableSbplRules(writableRoots: readonly string[]): string[] {
  const rules: string[] = []
  for (const root of writableRoots) {
    if (!isSafeSbplPath(root)) continue
    const matcher = isExistingRegularFile(root) ? 'literal' : 'subpath'
    rules.push(`  (${matcher} "${escapeSbplString(root)}")`)
  }
  rules.push(
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    '  (literal "/dev/dtracehelper")',
    '  (regex #"^/dev/fd/[0-9]+$")'
  )
  return rules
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

  const denyReadRules = [
    ...formatSbplRules(policy.deniedReadDirs, 'subpath'),
    ...formatSbplRules(policy.deniedReadFiles, 'literal')
  ]
  if (denyReadRules.length > 0) {
    lines.push('(deny file-read*', ...denyReadRules, ')')
  }

  lines.push('(allow file-write*', ...formatWritableSbplRules(policy.writableRoots), ')')

  const denyWriteRules = [
    ...formatSbplRules(policy.deniedWriteRoots, 'subpath'),
    ...formatSbplRules(policy.deniedReadDirs, 'subpath'),
    ...formatSbplRules(policy.deniedReadFiles, 'literal')
  ]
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

const SANDBOX_ENV_SYNC_DENY_CASE_PATTERN = [
  "''",
  '*[!A-Za-z0-9_]*',
  '[0-9]*',
  '_*',
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'SHLVL',
  'TMPDIR',
  'TERM',
  'UID',
  'EUID',
  'PPID',
  'GROUPS',
  'HOSTNAME',
  'HOSTTYPE',
  'MACHTYPE',
  'OSTYPE',
  'IFS',
  'ENV',
  'BASH_*',
  'PROMPT_COMMAND',
  'PS0',
  'PS1',
  'PS2',
  'PS4',
  'CDPATH',
  'FPATH',
  'GLOBIGNORE',
  'SHELLOPTS',
  'BASHOPTS',
  'HISTFILE',
  'EXECIGNORE',
  'FIGNORE',
  'MAIL',
  'MAILPATH',
  'RANDOM',
  'SECONDS',
  'LINENO',
  'EPOCHSECONDS',
  'EPOCHREALTIME',
  'SRANDOM',
  'OPTARG',
  'OPTIND',
  'FUNCNAME',
  'PIPESTATUS',
  'DIRSTACK',
  'COMP_*',
  'LD_*',
  'DYLD_*',
  'PYTHON*',
  'R_*',
  'CONDA_*',
  'MAMBA_*',
  'PHI_ENV_*',
  '[Pp][Hh][Ii]_[Oo][Ww][Nn][Ee][Rr]_*',
  'XDG_CACHE_HOME',
  'MPLCONFIGDIR',
  'NUMBA_CACHE_DIR',
  'R_USER_CACHE_DIR',
  'UV_CACHE_DIR',
  'NODE_OPTIONS',
  'NODE_PATH',
  'RUBYOPT',
  'PERL5OPT',
  'PERL5LIB',
  'JAVA_TOOL_OPTIONS',
  'CLASSPATH',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'SSH_ASKPASS',
  'SUDO_ASKPASS',
  'OPENSSL_CONF',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NPM_CONFIG_*',
  'BUN_*'
].join('|')

function skipCommentLine(command: string, index: number): number | undefined {
  const prev = index > 0 ? command[index - 1]! : '\n'
  if (!/[\s;&|]/.test(prev)) return undefined
  const nl = command.indexOf('\n', index)
  return nl === -1 ? command.length : nl
}

function advanceShellScanner(
  command: string,
  index: number,
  state: { quote: '' | "'" | '"'; escaped: boolean; lastSignificant: number }
): number {
  const ch = command[index]!
  if (state.escaped) {
    state.escaped = false
    state.lastSignificant = index
    return index
  }
  if (state.quote) {
    if (ch === '\\' && state.quote === '"') state.escaped = true
    else if (ch === state.quote) state.quote = ''
    return index
  }
  if (ch === '\\') {
    state.escaped = true
    state.lastSignificant = index
    return index
  }
  if (ch === "'" || ch === '"') {
    state.quote = ch
    return index
  }
  if (ch === '#') {
    const next = skipCommentLine(command, index)
    if (next !== undefined) return next
  }
  if (!/\s/.test(ch)) state.lastSignificant = index
  return index
}

function findTrailingBackgroundAmpersand(command: string): number | undefined {
  const state: { quote: '' | "'" | '"'; escaped: boolean; lastSignificant: number } = {
    quote: '',
    escaped: false,
    lastSignificant: -1
  }
  for (let i = 0; i < command.length; i += 1) {
    i = advanceShellScanner(command, i, state)
  }
  const idx = state.lastSignificant
  if (state.quote || state.escaped || idx < 0 || command[idx] !== '&') return undefined
  const prev = idx > 0 ? command[idx - 1]! : ''
  return prev === '&' || prev === '|' || prev === '>' || prev === '<' ? undefined : idx
}

/**
 * Wraps a POSIX sandbox invocation (`sandbox-exec` or `bwrap`) so the command
 * runs inside the kernel sandbox while safely propagating non-reserved user
 * `export` mutations back to OMP's persistent outer bash shell without `eval`
 * or `source`.
 */
export function wrapPosixSandboxCommand(
  sandboxCommandPrefix: string,
  command: string,
  backend: 'seatbelt' | 'bwrap'
): WrappedSandboxCommand {
  // Keep a top-level trailing `&` outside the sandbox wrapper so OMP's native shell
  // tracks the sandboxed child in `asyncJobManager` instead of leaving an orphan.
  // Backgrounded jobs run in a subshell and cannot mutate outer shell exports.
  const bgIndex = findTrailingBackgroundAmpersand(command)
  if (bgIndex !== undefined) {
    const body = command.slice(0, bgIndex).trimEnd()
    if (body.length > 0) {
      const innerCommand = [buildScientificCacheRedirectPrelude(), body].join('\n')
      return {
        command: `${sandboxCommandPrefix} ${posixShellQuote(innerCommand)} &`,
        backend
      }
    }
  }

  const innerCommand = [
    '__phi_sb_ef="${__PHI_SB_ENV_FILE:-}"',
    'unset __PHI_SB_ENV_FILE',
    buildScientificCacheRedirectPrelude(),
    command,
    '__phi_sb_rc=$?',
    'if [ -n "$__phi_sb_ef" ] && [ ! -L "$__phi_sb_ef" ]; then',
    '  ( set -f; IFS=$\'\\n\'; for __k in $(compgen -e); do [ -n "${!__k+x}" ] && printf \'%s=%s\\0\' "$__k" "${!__k}"; done ) > "$__phi_sb_ef" 2>/dev/null || true',
    'fi',
    'exit "$__phi_sb_rc"'
  ].join('\n')

  const wrapped = [
    '__phi_sb_run() {',
    '  local __phi_sb_ef __phi_sb_rc __phi_sb_e __phi_sb_k __phi_sb_v',
    '  unset -f __phi_sb_run',
    '  __phi_sb_ef=$(mktemp "${TMPDIR:-/tmp}/phi-sb-env.XXXXXX" 2>/dev/null || mktemp /tmp/phi-sb-env.XXXXXX 2>/dev/null || true)',
    `  __PHI_SB_ENV_FILE="$__phi_sb_ef" ${sandboxCommandPrefix} ${posixShellQuote(innerCommand)}`,
    '  __phi_sb_rc=$?',
    '  if [ -n "$__phi_sb_ef" ] && [ -f "$__phi_sb_ef" ] && [ ! -L "$__phi_sb_ef" ]; then',
    "    while IFS= read -r -d '' __phi_sb_e; do",
    '      __phi_sb_k=${__phi_sb_e%%=*}',
    '      __phi_sb_v=${__phi_sb_e#*=}',
    `      case "$__phi_sb_k" in ${SANDBOX_ENV_SYNC_DENY_CASE_PATTERN}) continue ;; esac`,
    '      if [ -z "${!__phi_sb_k+x}" ] || [ "${!__phi_sb_k}" != "$__phi_sb_v" ]; then',
    '        printf -v "$__phi_sb_k" \'%s\' "$__phi_sb_v" 2>/dev/null && export "$__phi_sb_k" 2>/dev/null || true',
    '      fi',
    '    done < "$__phi_sb_ef"',
    '  fi',
    '  [ -n "$__phi_sb_ef" ] && rm -f "$__phi_sb_ef" 2>/dev/null || true',
    '  return "$__phi_sb_rc"',
    '}',
    '__phi_sb_run'
  ].join('\n')

  return { command: wrapped, backend }
}

export function wrapSeatbeltCommand(
  command: string,
  compiledProfile: string
): WrappedSandboxCommand {
  const prefix = `${MACOS_SANDBOX_EXEC_BIN} -p ${posixShellQuote(compiledProfile)} /bin/bash -c`
  return wrapPosixSandboxCommand(prefix, command, 'seatbelt')
}
