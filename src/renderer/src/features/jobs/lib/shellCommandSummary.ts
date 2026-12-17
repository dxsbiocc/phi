const TRANSPARENT_WRAPPERS = new Set(['nohup', 'env', 'sudo', 'time', 'nice', 'setsid'])
const ARG_TAKING_WRAPPERS = new Set(['timeout', 'stdbuf'])

const PREAMBLE_COMMANDS = new Set([
  'cd',
  'set',
  'export',
  'unset',
  'source',
  '.',
  'mkdir',
  'ulimit',
  'umask',
  'module',
  'eval',
  'true',
  'false'
])

const INTERPRETER_PATTERN =
  /^(python(?:\d+(?:\.\d+)*)?|rscript|r|bash|sh|zsh|dash|node|bun|deno|perl|ruby|julia|snakemake|nextflow)$/i

const INTERPRETER_VALUE_FLAGS = new Set([
  '-W',
  '-X',
  '-Q',
  '-o',
  '-O',
  '-t',
  '-T',
  '-r',
  '-I',
  '--config',
  '--configfile',
  '--cores',
  '--jobs',
  '--profile'
])

const SCHEDULER_VALUE_FLAGS = new Set([
  '-J',
  '-p',
  '-q',
  '-o',
  '-e',
  '-c',
  '-n',
  '-N',
  '-t',
  '-A',
  '-d',
  '-w',
  '-x',
  '-D',
  '-L',
  '-M',
  '-G',
  '-l',
  '-P',
  '-W',
  '-R',
  '-m',
  '-C',
  '-g',
  '--job-name',
  '--partition',
  '--output',
  '--error',
  '--time',
  '--cpus-per-task',
  '--ntasks',
  '--nodes',
  '--mem',
  '--mem-per-cpu',
  '--gres',
  '--gpus',
  '--account',
  '--chdir',
  '--dependency',
  '--qos',
  '--constraint',
  '--mail-type',
  '--mail-user',
  '--wrap'
])

const SUBCOMMAND_TOOLS = new Set([
  'docker',
  'podman',
  'apptainer',
  'singularity',
  'samtools',
  'bcftools',
  'bedtools',
  'git',
  'conda',
  'mamba',
  'micromamba',
  'pip',
  'pip3',
  'uv',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'cargo',
  'go'
])

const SHELL_CONTROL_PREFIX = /^(?:for|while|until|if|case)\b|^[({]/

function baseName(token: string): string {
  const cleaned = token.replace(/^['"]|['"]$/g, '').replace(/\/+$/, '')
  const idx = cleaned.lastIndexOf('/')
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned
}

function isLikelyScriptName(name: string): boolean {
  return name.length > 0 && name.length <= 80 && !/[\s;|&<>`$(){}]/.test(name)
}

/**
 * Split the command into top-level statement token arrays (separated by `;`, `&&`, `||`, `\n`),
 * respecting single/double quotes and backslash escapes. Stops early for performance.
 */
function tokenizeStatements(command: string): string[][] {
  const statements: string[][] = []
  let tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null

  const pushToken = (): void => {
    if (current && tokens.length < 24) tokens.push(current)
    current = ''
  }
  const pushStatement = (): void => {
    pushToken()
    if (tokens.length > 0) {
      statements.push(tokens)
      tokens = []
    }
  }

  for (let i = 0; i < command.length && statements.length < 8; i += 1) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        current += command[i + 1]!
        i += 1
        continue
      }
      if (ch === '"') quote = null
      else current += ch
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      const next = command[i + 1]!
      if (next !== '\n' && next !== '\r') current += next
      i += 1
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '#' && current === '' && tokens.length === 0) {
      while (i < command.length && command[i] !== '\n') i += 1
      continue
    }
    if (ch === '\n' || ch === '\r' || ch === ';') {
      pushStatement()
      continue
    }
    if (ch === '&' || ch === '|') {
      if (command[i + 1] === ch) {
        pushStatement()
        i += 1
        continue
      }
      // Single `|` (pipeline) or `&` (background): keep only the head command of this statement.
      pushStatement()
      break
    }
    if (/\s/.test(ch)) {
      pushToken()
      continue
    }
    current += ch
  }
  if (statements.length < 8) pushStatement()
  return statements
}

function skipWrappers(tokens: readonly string[]): string[] {
  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i += 1
      continue
    }
    const name = baseName(tok).toLowerCase()
    if (TRANSPARENT_WRAPPERS.has(name)) {
      i += 1
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!
        i += 1
        if (['-u', '-g', '-n', '-C', '-p'].includes(flag) && i < tokens.length) i += 1
      }
      continue
    }
    if (ARG_TAKING_WRAPPERS.has(name)) {
      i += 1
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!
        i += 1
        if (
          name === 'timeout' &&
          ['-k', '-s', '--kill-after', '--signal'].includes(flag) &&
          i < tokens.length
        ) {
          i += 1
        } else if (
          name === 'stdbuf' &&
          ['-i', '-o', '-e', '--input', '--output', '--error'].includes(flag) &&
          i < tokens.length
        ) {
          i += 1
        }
      }
      if (name === 'timeout' && i < tokens.length) i += 1
      continue
    }
    break
  }
  return tokens.slice(i)
}

function isPreambleStatement(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true
  const first = baseName(tokens[0]!).toLowerCase()
  if (PREAMBLE_COMMANDS.has(first)) return true
  if (
    (first === 'conda' || first === 'mamba' || first === 'micromamba') &&
    tokens[1]?.toLowerCase() === 'activate'
  ) {
    return true
  }
  return false
}

function firstPositionalArg(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--') return args[i + 1]
    if (arg.startsWith('-')) continue
    return arg
  }
  return undefined
}

function findInlineFlag(args: readonly string[], binLower: string): string | undefined {
  const isShell = /^(?:bash|sh|zsh|dash)$/.test(binLower)
  const isPython = /^python(?:\d+(?:\.\d+)*)?$/.test(binLower)
  for (const arg of args) {
    if (arg === '--') break
    if (!arg.startsWith('-')) break
    if (arg === '-c' || arg === '-e' || arg === '--eval') return arg
    if ((isShell || isPython) && /^-[A-Za-z]+c$/.test(arg)) return '-c'
    if (!isShell && !isPython && /^-[A-Za-z]+e$/.test(arg)) return '-e'
  }
  return undefined
}

function scriptNameFromArgs(
  args: readonly string[],
  valueFlags: ReadonlySet<string>
): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--') {
      const next = args[i + 1]
      const name = next ? baseName(next) : ''
      return isLikelyScriptName(name) ? name : undefined
    }
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && valueFlags.has(arg) && i + 1 < args.length) i += 1
      continue
    }
    const name = baseName(arg)
    if (isLikelyScriptName(name)) return name
    return undefined
  }
  return undefined
}

/**
 * Derive a concise, human-meaningful title for a background shell job:
 * script filename, command name, or cluster scheduler ID — never a redundant
 * "Run background command" prefix or a 300-char raw command wall.
 */
export function shellCommandSummary(
  command: string,
  jobId?: string,
  shellScriptLabel = 'Shell script'
): string {
  const trimmed = command.trim()
  const statements = tokenizeStatements(trimmed)
  const effectiveTokens = (() => {
    for (const stmt of statements) {
      const unwrapped = skipWrappers(stmt)
      if (unwrapped.length > 0 && !isPreambleStatement(unwrapped)) return unwrapped
    }
    return statements[0] ? skipWrappers(statements[0]) : []
  })()

  const clusterMatch = jobId ? /^cluster:(slurm|pbs|lsf):(.+)$/.exec(jobId) : null
  if (clusterMatch) {
    const scheduler = clusterMatch[1].toUpperCase()
    const id = clusterMatch[2]
    const script = scriptNameFromArgs(effectiveTokens.slice(1), SCHEDULER_VALUE_FLAGS)
    return script ? `${scheduler} #${id} · ${script}` : `${scheduler} #${id}`
  }

  if (!trimmed) return shellScriptLabel
  if (effectiveTokens.length === 0) return shellScriptLabel
  if (SHELL_CONTROL_PREFIX.test(effectiveTokens[0]!)) return shellScriptLabel

  const bin = baseName(effectiveTokens[0]!)
  const binLower = bin.toLowerCase()
  const args = effectiveTokens.slice(1)

  if (INTERPRETER_PATTERN.test(binLower)) {
    const inlineFlag = findInlineFlag(args, binLower)
    if (inlineFlag) return `${bin} ${inlineFlag}`
    const script = scriptNameFromArgs(args, INTERPRETER_VALUE_FLAGS)
    return script ? `${bin} · ${script}` : bin
  }

  if (SUBCOMMAND_TOOLS.has(binLower)) {
    const sub = firstPositionalArg(args)
    if (sub && /^[A-Za-z][A-Za-z0-9_-]{0,24}$/.test(sub)) {
      return `${bin} ${sub}`
    }
    return bin
  }

  return isLikelyScriptName(bin) ? bin : shellScriptLabel
}
