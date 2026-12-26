import {
  collectOperands,
  commandBasename,
  evalCommandArgs,
  extractCommandSubstitutions,
  extractOptionTargets,
  parseSimpleCommand,
  splitShellPipelines,
  unwrapCommandPrefix,
  unwrapCommandPrefixWithMetadata
} from './shell-command-parse'

const SHELL_INTERPRETERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh'])
const NESTED_SHELL_VALUE_FLAGS = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file'])
const COPY_DEST_COMMANDS = new Set(['cp', 'install', 'ln', 'rsync'])
const ALL_OPERAND_WRITE_COMMANDS = new Set([
  'rm',
  'rmdir',
  'mv',
  'touch',
  'truncate',
  'tee',
  'chmod',
  'chown',
  'chgrp',
  'mkdir'
])
const MAX_SHELL_SCAN_DEPTH = 8

function findNestedShellInvocation(
  words: string[]
): { command: string; positionalArgs: string[] } | undefined {
  if (!SHELL_INTERPRETERS.has(commandBasename(words[0]))) return undefined
  let sawC = false
  for (let i = 1; i < words.length; i++) {
    const arg = words[i]
    if (arg === '--') {
      return sawC && words[i + 1] !== undefined
        ? { command: words[i + 1], positionalArgs: words.slice(i + 3) }
        : undefined
    }
    if (NESTED_SHELL_VALUE_FLAGS.has(arg)) {
      i++
      continue
    }
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
      sawC = true
      continue
    }
    if (arg.startsWith('-') || arg.startsWith('+')) continue
    return sawC ? { command: arg, positionalArgs: words.slice(i + 2) } : undefined
  }
  return undefined
}

const RSYNC_ARG_FLAGS = new Set(
  (
    '-e --rsh --exclude --include --filter --files-from --exclude-from --include-from ' +
    '--compare-dest --copy-dest --link-dest --chmod --chown --backup-dir --suffix --log-file ' +
    '--out-format --bwlimit --timeout --contimeout --address --port --sockopts --iconv ' +
    '--usermap --groupmap --block-size --max-size --min-size --modify-window --partial-dir ' +
    '--temp-dir --info --debug --outbuf'
  ).split(' ')
)

const COPY_ARG_FLAGS: Record<string, Set<string>> = {
  cp: new Set(['-S', '--suffix']),
  install: new Set(['-g', '--group', '-m', '--mode', '-o', '--owner', '-S', '--suffix']),
  ln: new Set(['-S', '--suffix']),
  rsync: RSYNC_ARG_FLAGS
}

const OPERAND_WRITE_ARG_FLAGS: Record<string, Set<string>> = {
  mv: new Set(['-S', '--suffix', '-t', '--target-directory']),
  touch: new Set(['-r', '--reference', '-t', '-d', '--date']),
  truncate: new Set(['-s', '--size', '-r', '--reference']),
  mkdir: new Set(['-m', '--mode', '-Z', '--context']),
  chmod: new Set(['--reference']),
  chown: new Set(['--reference', '--from']),
  chgrp: new Set(['--reference', '--from'])
}

const XARGS_ARG_FLAGS = new Set([
  '-I',
  '-L',
  '-n',
  '-P',
  '-d',
  '-E',
  '-e',
  '-s',
  '-a',
  '--arg-file',
  '--delimiter',
  '--eof',
  '--replace',
  '--max-lines',
  '--max-args',
  '--max-procs',
  '--max-chars'
])

function scanTarShortFlags(
  flags: string,
  args: string[],
  index: number,
  targets: string[],
  archives: string[]
): { nextIndex: number; writeArchiveMode: boolean } {
  let nextIndex = index
  let writeArchiveMode = false
  for (const ch of flags) {
    if (ch === 'c' || ch === 'r' || ch === 'u') writeArchiveMode = true
    else if (ch === 'C' && nextIndex + 1 < args.length) targets.push(args[++nextIndex])
    else if (ch === 'f' && nextIndex + 1 < args.length) archives.push(args[++nextIndex])
    else if ((ch === 'T' || ch === 'X') && nextIndex + 1 < args.length) nextIndex++
  }
  return { nextIndex, writeArchiveMode }
}

const TAR_WRITE_LONG_FLAGS = new Set(['--create', '--append', '--update'])

function consumeTarLongOption(
  arg: string,
  args: string[],
  index: number,
  targets: string[],
  archives: string[]
): { nextIndex: number; writeArchiveMode: boolean } | undefined {
  if (TAR_WRITE_LONG_FLAGS.has(arg)) return { nextIndex: index, writeArchiveMode: true }
  if (arg === '--directory' || arg === '--file') {
    const dest = arg === '--directory' ? targets : archives
    if (index + 1 < args.length) dest.push(args[index + 1])
    return { nextIndex: index + 1, writeArchiveMode: false }
  }
  if (arg.startsWith('--directory=')) {
    targets.push(arg.slice('--directory='.length))
    return { nextIndex: index, writeArchiveMode: false }
  }
  if (arg.startsWith('--file=')) {
    archives.push(arg.slice('--file='.length))
    return { nextIndex: index, writeArchiveMode: false }
  }
  return undefined
}

function tarWriteTargets(args: string[]): string[] {
  const targets: string[] = []
  let writeArchiveMode = false
  const archives: string[] = []

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    const longOpt = consumeTarLongOption(arg, args, i, targets, archives)
    if (longOpt) {
      i = longOpt.nextIndex
      writeArchiveMode = writeArchiveMode || longOpt.writeArchiveMode
    } else if (/^-[A-Za-z]+$/.test(arg) || (i === 0 && /^[A-Za-z]+$/.test(arg))) {
      const res = scanTarShortFlags(arg.replace(/^-/, ''), args, i, targets, archives)
      i = res.nextIndex
      writeArchiveMode = writeArchiveMode || res.writeArchiveMode
    } else if (arg.startsWith('-C') && arg.length > 2) {
      targets.push(arg.slice(2))
    }
  }
  if (writeArchiveMode) targets.push(...archives)
  return targets
}

const EMPTY_STRING_SET = new Set<string>()
const SHORT_TARGET_DIR_FLAGS = new Set(['-t'])
const LONG_TARGET_DIR_FLAGS = new Set(['--target-directory'])
const SED_SCRIPT_ARG_FLAGS = new Set(['-e', '--expression', '-f', '--file'])
const PERL_ARG_FLAGS = new Set(['-e', '-E', '-I', '-M', '-m'])
const UNZIP_DEST_SHORT_FLAGS = new Set(['-d'])
const CURL_OUT_SHORT_FLAGS = new Set(['-o'])
const CURL_OUT_LONG_FLAGS = new Set(['--output', '--output-dir'])
const STRACE_OUT_LONG_FLAGS = new Set(['--output'])
const WGET_OUT_SHORT_FLAGS = new Set(['-O', '-P'])
const WGET_OUT_LONG_FLAGS = new Set(['--output-document', '--directory-prefix'])
const GIT_DIR_SHORT_FLAGS = new Set(['-C'])
const GIT_DIR_LONG_FLAGS = new Set(['--git-dir', '--work-tree'])

function copyWriteTargets(name: string, args: string[]): string[] {
  const targetDirs = extractOptionTargets(args, SHORT_TARGET_DIR_FLAGS, LONG_TARGET_DIR_FLAGS)
  const operands = collectOperands(args, COPY_ARG_FLAGS[name])
  if (name === 'rsync' && args.includes('--remove-source-files')) {
    return [...targetDirs, ...operands]
  }
  if (targetDirs.length > 0) return targetDirs
  if (name === 'install' && args.some((arg) => arg === '-d' || arg === '--directory')) {
    return operands
  }
  return operands.slice(-1)
}

function sedWriteTargets(args: string[]): string[] {
  let inPlace = false
  let hasScriptFlag = false
  for (const arg of args) {
    if (arg === '--') break
    if (/^-[A-Za-z]*i/.test(arg) || arg === '--in-place' || arg.startsWith('--in-place=')) {
      inPlace = true
    }
    if (
      /^-[A-Za-z]*[ef]/.test(arg) ||
      arg === '--expression' ||
      arg.startsWith('--expression=') ||
      arg === '--file' ||
      arg.startsWith('--file=')
    ) {
      hasScriptFlag = true
    }
  }
  if (!inPlace) return []
  const operands = collectOperands(args, SED_SCRIPT_ARG_FLAGS)
  if (!hasScriptFlag) {
    const firstNonEmpty = operands.findIndex((op) => op.length > 0)
    if (firstNonEmpty >= 0 && operands.filter((op) => op.length > 0).length > 1) {
      return operands.filter((_, idx) => idx !== firstNonEmpty)
    }
  }
  return operands
}

function perlWriteTargets(args: string[]): string[] {
  let inPlace = false
  for (const arg of args) {
    if (arg === '--') break
    if (/^-[A-Za-z]*i/.test(arg)) {
      inPlace = true
      break
    }
  }
  if (!inPlace) return []
  return collectOperands(args, PERL_ARG_FLAGS)
}

function isMutatingCommandName(words: string[]): boolean {
  const name = commandBasename(words[0])
  if (!name) return false
  if (ALL_OPERAND_WRITE_COMMANDS.has(name) || COPY_DEST_COMMANDS.has(name)) return true
  if (SHELL_INTERPRETERS.has(name) || name === 'eval') return true
  if (name === 'sed')
    return (
      sedWriteTargets(words.slice(1)).length > 0 ||
      words.some((w) => /^-[A-Za-z]*i/.test(w) || w.startsWith('--in-place'))
    )
  if (name === 'perl') return words.some((w) => /^-[A-Za-z]*i/.test(w))
  return Object.hasOwn(SPECIAL_WRITE_HANDLERS, name)
}

function collectFindRoots(args: string[]): { roots: string[]; nextIndex: number } {
  const roots: string[] = []
  let i = 0
  while (i < args.length && /^[+-][HLP]$/.test(args[i])) i++
  while (i < args.length) {
    const arg = args[i]
    if (arg.startsWith('-') || arg === '(' || arg === '!' || arg === ',') break
    roots.push(arg)
    i++
  }
  return { roots, nextIndex: i }
}

function findWriteTargets(args: string[]): string[] {
  const { roots, nextIndex } = collectFindRoots(args)
  const extra: string[] = []
  let mutatesRoots = false
  for (let i = nextIndex; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-delete') {
      mutatesRoots = true
      continue
    }
    if (arg !== '-exec' && arg !== '-execdir') continue
    const cmd: string[] = []
    while (++i < args.length && args[i] !== ';' && args[i] !== '+') cmd.push(args[i])
    const unwrapped = unwrapCommandPrefix(cmd)
    if (isMutatingCommandName(unwrapped)) {
      mutatesRoots = true
      extra.push(...mutatingCommandTargets(unwrapped))
    }
  }
  return mutatesRoots ? [...roots, ...extra] : extra
}

const SPECIAL_WRITE_HANDLERS: Record<string, (args: string[]) => string[]> = {
  dd: (args) => args.filter((arg) => arg.startsWith('of=')).map((arg) => arg.slice('of='.length)),
  sed: sedWriteTargets,
  perl: perlWriteTargets,
  tar: tarWriteTargets,
  find: findWriteTargets,
  unzip: (args) => extractOptionTargets(args, UNZIP_DEST_SHORT_FLAGS, EMPTY_STRING_SET),
  curl: (args) => extractOptionTargets(args, CURL_OUT_SHORT_FLAGS, CURL_OUT_LONG_FLAGS),
  strace: (args) => extractOptionTargets(args, CURL_OUT_SHORT_FLAGS, STRACE_OUT_LONG_FLAGS),
  wget: (args) => extractOptionTargets(args, WGET_OUT_SHORT_FLAGS, WGET_OUT_LONG_FLAGS)
}

function mutatingCommandTargets(words: string[]): string[] {
  const name = commandBasename(words[0])
  if (!name) return []
  const args = words.slice(1)
  if (COPY_DEST_COMMANDS.has(name)) return copyWriteTargets(name, args)
  if (ALL_OPERAND_WRITE_COMMANDS.has(name)) {
    const extraDirs =
      name === 'mv' ? extractOptionTargets(args, SHORT_TARGET_DIR_FLAGS, LONG_TARGET_DIR_FLAGS) : []
    return [...extraDirs, ...collectOperands(args, OPERAND_WRITE_ARG_FLAGS[name])]
  }
  return SPECIAL_WRITE_HANDLERS[name]?.(args) ?? []
}

function unwrapXargsCommand(words: string[]): string[] | undefined {
  if (commandBasename(words[0]) !== 'xargs') return undefined
  let i = 1
  while (i < words.length) {
    const arg = words[i]
    if (arg === '--') {
      i++
      break
    }
    if (!arg.startsWith('-') || arg === '-') break
    i++
    if (XARGS_ARG_FLAGS.has(arg) && i < words.length) i++
  }
  return unwrapCommandPrefix(words.slice(i))
}

function dirChangeTargets(unwrapped: string[], envChdirTargets: readonly string[]): string[] {
  const targets: string[] = [...envChdirTargets]
  const name = commandBasename(unwrapped[0])
  if (name === 'cd' || name === 'pushd') {
    const target = collectOperands(unwrapped.slice(1))[0]
    if (target) targets.push(target)
  } else if (name === 'git') {
    targets.push(
      ...extractOptionTargets(unwrapped.slice(1), GIT_DIR_SHORT_FLAGS, GIT_DIR_LONG_FLAGS)
    )
  }
  return targets
}

const VAR_DECL_BUILTINS = new Set(['export', 'local', 'declare', 'readonly', 'typeset'])
const VAR_REF_RE = /\$(?:\{([A-Za-z_]\w*|\d+|[@*])[^}]*\}|([A-Za-z_]\w*|\d+|[@*])(?![A-Za-z0-9_]))/g

function resolveSubstitutionTarget(
  sub: string,
  taintedVars: ReadonlyMap<string, string>,
  isTarget: (word: string) => boolean,
  depth: number
): string | undefined {
  for (const pipeline of splitShellPipelines(sub)) {
    for (const stage of pipeline) {
      const { words } = parseSimpleCommand(stage)
      const found = firstResolvedTarget(words, taintedVars, isTarget, depth + 1)
      if (found) return found
    }
  }
  return undefined
}

function resolveTaintedTarget(
  word: string,
  taintedVars: ReadonlyMap<string, string>,
  isTarget: (word: string) => boolean,
  depth = 0
): string | undefined {
  if (isTarget(word)) return word
  for (const match of word.matchAll(VAR_REF_RE)) {
    const resolved = taintedVars.get(match[1] ?? match[2])
    if (resolved) return resolved
  }
  if (depth >= MAX_SHELL_SCAN_DEPTH || (!word.includes('$(') && !word.includes('`'))) {
    return undefined
  }
  for (const sub of extractCommandSubstitutions(word)) {
    const found = resolveSubstitutionTarget(sub, taintedVars, isTarget, depth)
    if (found) return found
  }
  return undefined
}

function firstResolvedTarget(
  candidates: readonly string[],
  taintedVars: ReadonlyMap<string, string>,
  isTarget: (word: string) => boolean,
  depth = 0
): string | undefined {
  for (const candidate of candidates) {
    const resolved = resolveTaintedTarget(candidate, taintedVars, isTarget, depth)
    if (resolved) return resolved
  }
  return undefined
}

function recordTargetAssignments(
  words: string[],
  isTarget: (word: string) => boolean,
  taintedVars: Map<string, string>
): void {
  const start = VAR_DECL_BUILTINS.has(commandBasename(words[0])) ? 1 : 0
  for (let i = start; i < words.length; i++) {
    const word = words[i]
    if (start === 1 && word.startsWith('-')) continue
    const match = /^([A-Za-z_]\w*)=(.*)$/.exec(word)
    if (!match) {
      if (start === 0) break
      continue
    }
    const [, name, value] = match
    const resolved = resolveTaintedTarget(value, taintedVars, isTarget)
    if (resolved) taintedVars.set(name, resolved)
    else taintedVars.delete(name)
  }
}

function withPositionalTaints(
  parentVars: ReadonlyMap<string, string>,
  positionalArgs: readonly string[],
  isTarget: (word: string) => boolean
): Map<string, string> {
  const childVars = new Map(parentVars)
  for (let i = 0; i < positionalArgs.length; i++) {
    const resolved = resolveTaintedTarget(positionalArgs[i], parentVars, isTarget)
    if (resolved) {
      childVars.set(String(i + 1), resolved)
      childVars.set('@', resolved)
      childVars.set('*', resolved)
    }
  }
  return childVars
}

function matchStageDirect(input: {
  mode: 'write' | 'chdir'
  unwrapped: string[]
  timeOutputTargets: readonly string[]
  envChdirTargets: readonly string[]
  outputRedirectionTargets: string[]
  pipelineTaintedTarget: string | undefined
  taintedVars: ReadonlyMap<string, string>
  isTarget: (word: string) => boolean
}): string | undefined {
  const {
    mode,
    unwrapped,
    timeOutputTargets,
    envChdirTargets,
    outputRedirectionTargets,
    pipelineTaintedTarget,
    taintedVars,
    isTarget
  } = input
  if (mode === 'chdir') {
    return firstResolvedTarget(dirChangeTargets(unwrapped, envChdirTargets), taintedVars, isTarget)
  }
  const redirected = firstResolvedTarget(outputRedirectionTargets, taintedVars, isTarget)
  if (redirected) return redirected
  const wrapperWritten = firstResolvedTarget(timeOutputTargets, taintedVars, isTarget)
  if (wrapperWritten) return wrapperWritten
  const mutated = firstResolvedTarget(mutatingCommandTargets(unwrapped), taintedVars, isTarget)
  if (mutated) return mutated
  const xargsCmd = unwrapXargsCommand(unwrapped)
  if (!xargsCmd) return undefined
  const direct = firstResolvedTarget(mutatingCommandTargets(xargsCmd), taintedVars, isTarget)
  if (direct) return direct
  return pipelineTaintedTarget && isMutatingCommandName(xargsCmd)
    ? pipelineTaintedTarget
    : undefined
}

function scanStage(input: {
  stage: string
  mode: 'write' | 'chdir'
  isTarget: (word: string) => boolean
  depth: number
  taintedVars: Map<string, string>
  pipelineTaintedTarget: string | undefined
}): { match?: string; nextPipelineTaint?: string } {
  const { stage, mode, isTarget, depth, taintedVars, pipelineTaintedTarget } = input
  const { words: rawWords, outputRedirectionTargets } = parseSimpleCommand(stage)
  recordTargetAssignments(rawWords, isTarget, taintedVars)

  const {
    commandWords: unwrapped,
    timeOutputTargets,
    envChdirTargets
  } = unwrapCommandPrefixWithMetadata(rawWords)
  const direct = matchStageDirect({
    mode,
    unwrapped,
    timeOutputTargets,
    envChdirTargets,
    outputRedirectionTargets,
    pipelineTaintedTarget,
    taintedVars,
    isTarget
  })
  if (direct) return { match: direct }

  if (commandBasename(unwrapped[0]) === 'eval') {
    const evalArgs = evalCommandArgs(unwrapped.slice(1))
    if (evalArgs.length > 0) {
      const evalMatch = scanCommand(evalArgs.join(' '), mode, isTarget, depth + 1, taintedVars)
      if (evalMatch) return { match: evalMatch }
    }
  }

  const nested = findNestedShellInvocation(unwrapped)
  if (nested) {
    const childVars = withPositionalTaints(taintedVars, nested.positionalArgs, isTarget)
    const nestedMatch = scanCommand(nested.command, mode, isTarget, depth + 1, childVars)
    if (nestedMatch) return { match: nestedMatch }
  }

  for (const sub of extractCommandSubstitutions(stage)) {
    const subMatch = scanCommand(sub, mode, isTarget, depth + 1, taintedVars)
    if (subMatch) return { match: subMatch }
  }

  return {
    nextPipelineTaint:
      pipelineTaintedTarget ?? firstResolvedTarget(unwrapped.slice(1), taintedVars, isTarget)
  }
}

function scanCommand(
  command: string,
  mode: 'write' | 'chdir',
  isTarget: (word: string) => boolean,
  depth: number,
  taintedVars: Map<string, string>
): string | undefined {
  if (depth > MAX_SHELL_SCAN_DEPTH) return undefined
  for (const pipeline of splitShellPipelines(command)) {
    let pipelineTaintedTarget: string | undefined
    for (const stage of pipeline) {
      const result = scanStage({ stage, mode, isTarget, depth, taintedVars, pipelineTaintedTarget })
      if (result.match) return result.match
      pipelineTaintedTarget = result.nextPipelineTaint
    }
  }
  return undefined
}

/**
 * Detect whether a shell command writes, redirects, or mutates any path matching `isTarget`,
 * including output redirections (`>`, `>>`, `>|`, `1>`, `2>`, `&>`, `<>`), mutating commands
 * (`rm`, `mv`, `cp`, `find -delete/-exec`, `xargs`, etc.), transitive variable indirection,
 * command substitutions, `eval`, and nested shell invocations.
 */
export function shellCommandWritesMatchingPath(
  command: string,
  isTarget: (word: string) => boolean
): string | undefined {
  return scanCommand(command, 'write', isTarget, 0, new Map())
}

/**
 * Detect whether a shell command changes working directory (`cd`, `pushd`, `env -C`, `git -C`)
 * to any path matching `isTarget`, including variable indirection, substitutions, `eval`, and
 * nested shell `-c` invocations.
 */
export function shellCommandChangesDirToMatchingPath(
  command: string,
  isTarget: (word: string) => boolean
): string | undefined {
  return scanCommand(command, 'chdir', isTarget, 0, new Map())
}
