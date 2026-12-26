import { basename } from 'node:path'

export function unquoteToken(token: string): string {
  if (token.length >= 2) {
    if (
      (token.startsWith("'") && token.endsWith("'")) ||
      (token.startsWith('"') && token.endsWith('"'))
    ) {
      return token.slice(1, -1)
    }
  }
  return token
}

function chainSeparatorLength(command: string, index: number): number {
  const ch = command[index]
  const next = command[index + 1]
  if (ch === '\n' || ch === ';') return 1
  if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) return 2
  if (ch === '&' && command[index - 1] !== '>' && next !== '>') return 1
  return 0
}

/** Quote-aware split of a shell command into pipeline chains (separated by `;`, `&&`, `||`, `\n`, `&`). */
export function splitCommandChains(command: string): string[] {
  const chains: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && !inSingle) {
      current += ch
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      continue
    }
    const sepLen = !inSingle && !inDouble ? chainSeparatorLength(command, i) : 0
    if (sepLen > 0) {
      if (current.trim()) chains.push(current.trim())
      current = ''
      i += sepLen - 1
      continue
    }
    current += ch
  }
  if (current.trim()) chains.push(current.trim())
  return chains
}

function isPipeSeparator(chain: string, index: number): boolean {
  return chain[index] === '|' && chain[index - 1] !== '>' && chain[index + 1] !== '|'
}

/** Quote-aware split of a single chain into pipe stages (`|`, not `||` or `>|`). */
export function splitPipeStages(chain: string): string[] {
  const stages: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (let i = 0; i < chain.length; i += 1) {
    const ch = chain[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && !inSingle) {
      current += ch
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      continue
    }
    if (!inSingle && !inDouble && isPipeSeparator(chain, i)) {
      if (current.trim()) stages.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) stages.push(current.trim())
  return stages
}

/** Quote-aware tokenization of a simple shell command. */
export function tokenizeSimpleCommand(stage: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && !inSingle) {
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      continue
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

function skipWrapperFlags(
  tokens: readonly string[],
  startIdx: number,
  valueFlags: ReadonlySet<string>
): number {
  let idx = startIdx
  while (idx < tokens.length && tokens[idx].startsWith('-')) {
    const flag = tokens[idx]
    if (flag === '--') {
      idx += 1
      break
    }
    idx += valueFlags.has(flag) ? 2 : 1
  }
  return idx
}

const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string'])
const TIMEOUT_VALUE_FLAGS = new Set(['-k', '--kill-after', '-s', '--signal'])
const NICE_VALUE_FLAGS = new Set(['-n', '--adjustment'])
const IONICE_VALUE_FLAGS = new Set(['-c', '-n', '-p', '-P', '-u'])
const STDBUF_VALUE_FLAGS = new Set(['-i', '-o', '-e'])

const LEADING_REDIR_STANDALONE_RE = /^(?:(?:\d+)?(?:<<-|<<<|<<|<&|<>|<|>>|>&|>\||>)|&>>|&>)$/
const LEADING_REDIR_ATTACHED_RE = /^(?:(?:\d+)?(?:<<-|<<<|<<|<&|<>|<|>>|>&|>\||>)|&>>|&>)\S+$/

function leadingRedirectionSpan(tokens: readonly string[], idx: number): number {
  const token = tokens[idx]
  if (!token) return 0
  if (LEADING_REDIR_STANDALONE_RE.test(token)) return idx + 1 < tokens.length ? 2 : 1
  if (LEADING_REDIR_ATTACHED_RE.test(token)) return 1
  return 0
}

export function stripLeadingEnvAssignments(tokens: string[]): string[] {
  let idx = 0
  while (idx < tokens.length) {
    const redirSpan = leadingRedirectionSpan(tokens, idx)
    if (redirSpan > 0) {
      idx += redirSpan
      continue
    }
    const t = tokens[idx]
    if (t === 'command' || t === 'nohup' || t === 'time' || t === 'setsid') {
      idx += 1
      continue
    }
    if (t === 'env') {
      idx = skipWrapperFlags(tokens, idx + 1, ENV_VALUE_FLAGS)
      continue
    }
    if (t === 'timeout') {
      idx = skipWrapperFlags(tokens, idx + 1, TIMEOUT_VALUE_FLAGS)
      if (idx < tokens.length) idx += 1
      continue
    }
    if (t === 'nice') {
      idx = skipWrapperFlags(tokens, idx + 1, NICE_VALUE_FLAGS)
      continue
    }
    if (t === 'ionice') {
      idx = skipWrapperFlags(tokens, idx + 1, IONICE_VALUE_FLAGS)
      continue
    }
    if (t === 'stdbuf') {
      idx = skipWrapperFlags(tokens, idx + 1, STDBUF_VALUE_FLAGS)
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx += 1
      continue
    }
    break
  }
  return tokens.slice(idx)
}

const DRY_RUN_FLAGS = new Set(['--help', '-h', '--version', '-V', '--dry-run'])
const SUDO_VALUE_FLAGS = new Set([
  '-u',
  '--user',
  '-g',
  '--group',
  '-C',
  '--close-from',
  '-D',
  '--chdir',
  '-h',
  '--host',
  '-p',
  '--prompt',
  '-r',
  '--role',
  '-t',
  '--type'
])

/** Strips leading env/nohup/timeout/nice wrappers as well as `sudo` and its flags. */
export function stripSudoAndEnvWrappers(rawTokens: string[]): string[] {
  let tokens = stripLeadingEnvAssignments(rawTokens)
  while (tokens.length > 0 && stageCommandBasename(tokens[0]) === 'sudo') {
    let idx = 1
    while (idx < tokens.length && tokens[idx].startsWith('-')) {
      const flag = tokens[idx]
      if (flag === '--') {
        idx += 1
        break
      }
      idx += SUDO_VALUE_FLAGS.has(flag) ? 2 : 1
    }
    tokens = stripLeadingEnvAssignments(tokens.slice(idx))
  }
  return tokens
}

const R_PACKAGE_INSTALL_CALL_RE =
  /\b(?:install\.packages|BiocManager::install|remotes::install_[a-z_]+|devtools::install_[a-z_]+|pak::pkg_install)\s*\(/i

export function hasRPackageInstallCall(code: string): boolean {
  return R_PACKAGE_INSTALL_CALL_RE.test(code)
}

const PYTHON_EVAL_INSTALL_LINE_RE =
  /(?:^|\n)\s*%(?:pip|conda|mamba)\b[^\n]*\b(?:install|create)\b[^\n]*|(?:^|\n)\s*!(?:pip\d*|conda|mamba|micromamba)\b[^\n]*\b(?:install|create)\b[^\n]*|\b(?:subprocess\.(?:run|check_call|check_output|Popen)|os\.system)\s*\([^)]*\b(?:pip|conda|mamba)\b[^)]*\binstall\b[^)]*\)/gu
const INSTALL_DRY_FLAG_RE = /(?:^|[\s'"[,])(?:--help|-h|--version|-V|--dry-run)(?:$|[\s'"\],])/u

/**
 * Detects unmanaged pip/conda/mamba installs in Python eval or heredoc code,
 * scoping dry-run flag exemptions (`--help`, `--dry-run`, etc.) to the matched
 * install call rather than the entire script.
 */
export function hasUnmanagedPythonInstallCall(code: string): boolean {
  for (const match of code.matchAll(PYTHON_EVAL_INSTALL_LINE_RE)) {
    if (!INSTALL_DRY_FLAG_RE.test(match[0])) return true
  }
  return false
}

const HEREDOC_SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])
const HEREDOC_R_INTERPRETERS = new Set(['r', 'rscript', 'phi-r', 'phi-rscript'])

export type HeredocInterpreterKind = 'shell' | 'r' | 'python'

/**
 * Identifies the interpreter(s) consuming a heredoc header line (including
 * piped chains like `cat <<'EOF' | bash` and `sudo bash <<'EOF'`).
 */
export function detectHeredocInterpreters(headerLine: string): HeredocInterpreterKind[] {
  const kinds = new Set<HeredocInterpreterKind>()
  for (const chain of splitCommandChains(headerLine)) {
    if (!chain.includes('<<')) continue
    for (const stage of splitPipeStages(chain)) {
      const tokens = stripSudoAndEnvWrappers(tokenizeSimpleCommand(stage))
      if (tokens.length === 0) continue
      const cmd = stageCommandBasename(tokens[0])
      if (HEREDOC_SHELL_INTERPRETERS.has(cmd)) kinds.add('shell')
      else if (HEREDOC_R_INTERPRETERS.has(cmd)) kinds.add('r')
      else if (/^(?:phi-)?python\d*(?:\.\d+)?$/.test(cmd)) kinds.add('python')
    }
  }
  return [...kinds]
}
const CONDA_LEADING_VALUE_FLAGS = new Set([
  '-n',
  '--name',
  '-p',
  '--prefix',
  '-r',
  '--root-prefix',
  '--rc-file',
  '--log-level'
])
const PIP_LEADING_VALUE_FLAGS = new Set([
  '--proxy',
  '--retries',
  '--timeout',
  '--cache-dir',
  '--cert',
  '--client-cert',
  '--log',
  '--python'
])
const PYTHON_VALUE_FLAGS = new Set(['-W', '-X', '--check-hash-based-pycs'])
const UV_VALUE_FLAGS = new Set([
  '--directory',
  '--project',
  '--cache-dir',
  '--config-file',
  '--python-preference',
  '--python-fetch'
])

function firstPositionalArgs(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  count: number
): string[] {
  const out: string[] = []
  let idx = 0
  while (idx < args.length && out.length < count) {
    const arg = args[idx]
    if (arg === '--') {
      for (let j = idx + 1; j < args.length && out.length < count; j += 1) {
        out.push(args[j])
      }
      break
    }
    if (!arg.startsWith('-')) {
      out.push(arg)
      idx += 1
      continue
    }
    idx += valueFlags.has(arg) ? 2 : 1
  }
  return out
}

export type UnmanagedPackageInstallKind = 'pip' | 'conda' | 'r'

function isPythonPipInstall(args: readonly string[]): boolean {
  let idx = 0
  while (idx < args.length) {
    const arg = args[idx]
    if (arg === '-m') {
      const mod = args[idx + 1] ?? ''
      if (!/^pip\d*$/.test(mod)) return false
      return firstPositionalArgs(args.slice(idx + 2), PIP_LEADING_VALUE_FLAGS, 1)[0] === 'install'
    }
    if (/^-mpip\d*$/.test(arg)) {
      return firstPositionalArgs(args.slice(idx + 1), PIP_LEADING_VALUE_FLAGS, 1)[0] === 'install'
    }
    if (!arg.startsWith('-') || arg === '--') return false
    idx += PYTHON_VALUE_FLAGS.has(arg) ? 2 : 1
  }
  return false
}

function isRPackageInstall(args: readonly string[], rawStage: string): boolean {
  const pos = firstPositionalArgs(args, new Set(), 2)
  if (pos[0]?.toUpperCase() === 'CMD' && pos[1]?.toUpperCase() === 'INSTALL') return true
  return R_PACKAGE_INSTALL_CALL_RE.test(rawStage)
}

/**
 * Detects unmanaged package installs (`pip`, `uv pip`, `python -m pip`,
 * `conda|mamba|micromamba install|create`, `R CMD INSTALL`, `Rscript` install calls)
 * even when leading CLI flags precede the subcommand.
 */
export function detectUnmanagedPackageInstall(
  cmd: string,
  args: readonly string[],
  rawStage: string
): UnmanagedPackageInstallKind | undefined {
  if (args.some((arg) => DRY_RUN_FLAGS.has(arg))) return undefined
  if (/^(?:phi-)?pip\d*(?:\.\d+)?$/.test(cmd)) {
    return firstPositionalArgs(args, PIP_LEADING_VALUE_FLAGS, 1)[0] === 'install'
      ? 'pip'
      : undefined
  }
  if (cmd === 'uv') {
    const pos = firstPositionalArgs(args, UV_VALUE_FLAGS, 2)
    return pos[0] === 'pip' && pos[1] === 'install' ? 'pip' : undefined
  }
  if (/^(?:phi-)?python\d*(?:\.\d+)?$/.test(cmd)) {
    return isPythonPipInstall(args) ? 'pip' : undefined
  }
  if (cmd === 'conda' || cmd === 'mamba' || cmd === 'micromamba') {
    const pos = firstPositionalArgs(args, CONDA_LEADING_VALUE_FLAGS, 2)
    if (pos[0] === 'install' || pos[0] === 'create') return 'conda'
    if (pos[0] === 'env' && (pos[1] === 'create' || pos[1] === 'update')) return 'conda'
    return undefined
  }
  if (cmd === 'rscript' || cmd === 'r' || cmd === 'phi-r' || cmd === 'phi-rscript') {
    return isRPackageInstall(args, rawStage) ? 'r' : undefined
  }
  return undefined
}

const NESTED_SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])

const NESTED_SHELL_VALUE_FLAGS = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file'])

/**
 * Extracts the inner script from `sh -c "..."`, `bash -lc "..."`, `sh -cx "..."`,
 * `bash -o pipefail -c "..."`, `sh -c -- "..."`, etc.
 */
export function extractNestedShellCommand(
  cmd: string,
  args: readonly string[]
): string | undefined {
  if (!NESTED_SHELL_WRAPPERS.has(cmd)) return undefined
  for (let idx = 0; idx < args.length; idx += 1) {
    const arg = args[idx]
    if (arg === '--') return undefined
    if (NESTED_SHELL_VALUE_FLAGS.has(arg)) {
      idx += 1
      continue
    }
    if (!arg.startsWith('-') && !arg.startsWith('+')) return undefined
    if (arg.startsWith('-') && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
      const next = args[idx + 1]
      const inner = next === '--' ? args[idx + 2] : next
      return inner && inner.trim().length > 0 ? inner : undefined
    }
  }
  return undefined
}

/** Lowercased basename of a token once its surrounding quotes are removed. */
export function stageCommandBasename(token: string): string {
  return basename(unquoteToken(token)).toLowerCase()
}
