import {
  isActivateScriptName,
  isBinDirTail,
  isEnvPathExecutable,
  isSystemExecutablePath,
  normalizePosixExecutableCandidate
} from './executable-boundary'
import {
  COMMAND_WRAPPERS,
  commandBasename,
  extractCommandSubstitutions,
  parseSimpleCommand,
  splitShellPipelines
} from './shell-command-parse'

const SHELL_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{'])
const SHELL_DECLARATION_BUILTINS = new Set(['export', 'local', 'readonly', 'declare', 'typeset'])
const SHELL_INTERPRETERS = new Set(['bash', 'sh', 'zsh', 'dash'])
const SHELL_C_VALUE_FLAGS = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file'])
const SOURCE_BUILTINS = new Set(['source', '.'])
const PROBE_COMMANDS = new Set(['which', 'type'])
const TEST_BUILTINS = new Set(['test', '[', '[['])
const TEST_FILE_FLAGS = new Set(['-x', '-f', '-e', '-d', '-L', '-r'])
const flagSet = (flags: string): Set<string> => new Set(flags.split(' '))
const ALL_EXEC_WRAPPERS = new Set([
  ...COMMAND_WRAPPERS,
  ...'timeout stdbuf ionice taskset numactl setsid mpirun mpiexec srun'.split(' ')
])
const MPI_VALUE_FLAGS = flagSet('-np -n -N -H --host --hostfile -x --bind-to --map-by')
const WRAPPER_VALUE_FLAGS: Record<string, Set<string>> = {
  env: flagSet('-u --unset -C --chdir -S --split-string'),
  sudo: flagSet('-u --user -g --group -h --host -p --prompt -r -t -C'),
  nice: flagSet('-n --adjustment'),
  time: flagSet('-f --format -o --output'),
  exec: flagSet('-a'),
  timeout: flagSet('-k --kill-after -s --signal'),
  stdbuf: flagSet('-i --input -o --output -e --error'),
  ionice: flagSet('-c --class -n --classdata -p --pid'),
  taskset: flagSet('-c --cpu-list -p --pid'),
  numactl: flagSet('-m --membind -N --cpunodebind -C --physcpubind -i'),
  mpirun: MPI_VALUE_FLAGS,
  mpiexec: MPI_VALUE_FLAGS,
  srun: flagSet(
    '-n --ntasks -N --nodes -c --cpus-per-task -p --partition -t --time --mem --gres -A --account -J --job-name'
  )
}
const MAX_SHELL_SCAN_DEPTH = 8
const ASSIGN_RE = /^([A-Za-z_]\w*)=(.*)$/
const VAR_ONLY_RE = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/
const VAR_REF_RE = /\$(?:\{([A-Za-z_]\w*)[^}]*\}|([A-Za-z_]\w*))/g
const EMBEDDED_POSIX_PATH_RE = /(?:^|[\s=:'"`])(\/[^\s'"<>|;&`)]+)/g

export interface ShellExecutableUseReport {
  readonly invokedPaths: ReadonlySet<string>
  readonly sourcedActivatePaths: ReadonlySet<string>
  readonly pathDirAssignments: ReadonlySet<string>
  readonly disallowedUsePaths: ReadonlySet<string>
  readonly depthExceeded: boolean
}

interface MutableShellUseState {
  readonly invokedPaths: Set<string>
  readonly sourcedActivatePaths: Set<string>
  readonly pathDirAssignments: Set<string>
  readonly disallowedUsePaths: Set<string>
  readonly currentVarValues: Map<string, string>
  readonly everAssignedVarValues: Map<string, Set<string>>
  depthExceeded: boolean
}

function addPathVariant(set: Set<string>, raw: string): void {
  set.add(raw)
  const normalized = normalizePosixExecutableCandidate(raw)
  if (normalized) set.add(normalized)
}

function recordEverAssigned(state: MutableShellUseState, varName: string, value: string): void {
  let set = state.everAssignedVarValues.get(varName)
  if (!set) {
    set = new Set<string>()
    state.everAssignedVarValues.set(varName, set)
  }
  set.add(value)
}

function taintVarByName(varName: string, state: MutableShellUseState): void {
  const values = state.everAssignedVarValues.get(varName)
  if (!values) return
  for (const val of values) addPathVariant(state.disallowedUsePaths, val)
}

function taintEmbeddedPathsInText(text: string, state: MutableShellUseState): void {
  for (const match of text.matchAll(VAR_REF_RE)) {
    const varName = match[1] ?? match[2]
    if (varName) taintVarByName(varName, state)
  }
  for (const match of text.matchAll(EMBEDDED_POSIX_PATH_RE)) {
    if (match[1]) addPathVariant(state.disallowedUsePaths, match[1])
  }
}

function recordDisallowedArgWord(word: string, state: MutableShellUseState, depth: number): void {
  taintEmbeddedPathsInText(word, state)
  for (const nested of extractCommandSubstitutions(word)) {
    scanCommandExecutableUses(nested, state, depth + 1, true)
  }
}

function resolveAssignedRhsValue(rawValue: string, state: MutableShellUseState): readonly string[] {
  if (rawValue.startsWith('/')) return [rawValue]
  const varMatch = VAR_ONLY_RE.exec(rawValue)
  const refName = varMatch?.[1] ?? varMatch?.[2]
  if (!refName) return []
  const current = state.currentVarValues.get(refName)
  if (current) return [current]
  const ever = state.everAssignedVarValues.get(refName)
  return ever ? [...ever] : []
}

function recordPathVarAssignment(
  value: string,
  state: MutableShellUseState,
  taintAll: boolean
): void {
  for (const seg of value.split(':')) {
    if (!seg.startsWith('/')) continue
    recordEverAssigned(state, 'PATH', seg)
    addPathVariant(taintAll ? state.disallowedUsePaths : state.pathDirAssignments, seg)
  }
}

function recordComplexAssignmentRhs(
  value: string,
  state: MutableShellUseState,
  depth: number,
  taintAll: boolean
): void {
  if (!value.includes('/') && !value.includes('$') && !value.includes('`')) return
  if (taintAll) {
    recordDisallowedArgWord(value, state, depth)
    return
  }
  for (const nested of extractCommandSubstitutions(value)) {
    scanCommandExecutableUses(nested, state, depth + 1, false)
  }
  if (!value.includes('$(') && !value.includes('`')) taintEmbeddedPathsInText(value, state)
}

function recordAssignmentWord(
  word: string,
  state: MutableShellUseState,
  depth: number,
  options: { readonly persistToParent: boolean; readonly taintAll: boolean }
): boolean {
  const match = ASSIGN_RE.exec(word)
  if (!match) return false
  const [, varName, value] = match
  if (varName === 'PATH') {
    recordPathVarAssignment(value, state, options.taintAll)
    return true
  }
  const resolved = resolveAssignedRhsValue(value, state)
  if (resolved.length > 0) {
    for (const item of resolved) {
      recordEverAssigned(state, varName, item)
      if (options.taintAll) addPathVariant(state.disallowedUsePaths, item)
    }
    if (options.persistToParent) state.currentVarValues.set(varName, resolved[0]!)
    return true
  }
  if (options.persistToParent) state.currentVarValues.delete(varName)
  recordComplexAssignmentRhs(value, state, depth, options.taintAll)
  return true
}

function stripLeadingKeywords(words: string[]): string[] {
  let i = 0
  while (i < words.length && SHELL_KEYWORDS.has(words[i]!)) i++
  return words.slice(i)
}

function resolvePathOrAssignedVar(word: string, state: MutableShellUseState): string | undefined {
  if (word.startsWith('/')) return word
  const varMatch = VAR_ONLY_RE.exec(word)
  const varName = varMatch?.[1] ?? varMatch?.[2]
  return varName ? state.currentVarValues.get(varName) : undefined
}

function parseCommandProbeOperands(args: string[]): string[] | undefined {
  let isProbe = false
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (arg === '--') {
      i++
      break
    }
    if (!arg.startsWith('-') || arg === '-') break
    if (/^-[pPvV]+$/.test(arg)) {
      if (arg.includes('v') || arg.includes('V')) isProbe = true
      i++
      continue
    }
    break
  }
  return isProbe ? args.slice(i) : undefined
}

function tryConsumeEnvSpecialArg(
  words: string[],
  index: number,
  state: MutableShellUseState,
  depth: number,
  taintAll: boolean
): number {
  const arg = words[index]!
  if (recordAssignmentWord(arg, state, depth, { persistToParent: false, taintAll })) return 1
  if (arg === '-S' || arg === '--split-string') {
    if (words[index + 1]) scanCommandExecutableUses(words[index + 1]!, state, depth + 1, taintAll)
    return 2
  }
  if (arg.startsWith('--split-string=')) {
    scanCommandExecutableUses(arg.slice('--split-string='.length), state, depth + 1, taintAll)
    return 1
  }
  return 0
}

function isTasksetCpuListFlag(arg: string): boolean {
  return arg === '-c' || arg === '--cpu-list' || arg.startsWith('--cpu-list=')
}

function scanWrapperOptions(params: {
  readonly base: string
  readonly words: string[]
  readonly valueFlags: Set<string> | undefined
  readonly state: MutableShellUseState
  readonly depth: number
  readonly taintAll: boolean
}): { readonly nextIndex: number; readonly sawTasksetListFlag: boolean } {
  const { base, words, valueFlags, state, depth, taintAll } = params
  let i = 1
  let sawTasksetListFlag = false
  while (i < words.length) {
    const arg = words[i]!
    if (arg === '--') return { nextIndex: i + 1, sawTasksetListFlag }
    const envConsumed =
      base === 'env' ? tryConsumeEnvSpecialArg(words, i, state, depth, taintAll) : 0
    if (envConsumed > 0) {
      i += envConsumed
      continue
    }
    if (!arg.startsWith('-') || arg === '-') break
    if (base === 'taskset' && isTasksetCpuListFlag(arg)) sawTasksetListFlag = true
    i++
    if (valueFlags?.has(arg) && i < words.length) {
      recordDisallowedArgWord(words[i]!, state, depth)
      i++
    }
  }
  return { nextIndex: i, sawTasksetListFlag }
}

function consumeSingleWrapper(
  words: string[],
  state: MutableShellUseState,
  depth: number,
  taintAll: boolean
): string[] | undefined {
  const base = commandBasename(words[0])
  if (!ALL_EXEC_WRAPPERS.has(base)) return undefined
  if (base === 'command' && parseCommandProbeOperands(words.slice(1)) !== undefined) {
    return undefined
  }
  const wrapperCmd = resolvePathOrAssignedVar(words[0]!, state)
  if (wrapperCmd) {
    addPathVariant(taintAll ? state.disallowedUsePaths : state.invokedPaths, wrapperCmd)
  }
  const { nextIndex, sawTasksetListFlag } = scanWrapperOptions({
    base,
    words,
    valueFlags: WRAPPER_VALUE_FLAGS[base],
    state,
    depth,
    taintAll
  })
  const needsPositional = base === 'timeout' || (base === 'taskset' && !sawTasksetListFlag)
  const cmdStart = needsPositional && nextIndex < words.length ? nextIndex + 1 : nextIndex
  return words.slice(cmdStart)
}

function unwrapAllCommandWrappers(
  words: string[],
  state: MutableShellUseState,
  depth: number,
  taintAll: boolean
): string[] {
  let current = words
  while (current.length > 0) {
    let idx = 0
    while (
      idx < current.length &&
      recordAssignmentWord(current[idx]!, state, depth, { persistToParent: false, taintAll })
    ) {
      idx++
    }
    current = current.slice(idx)
    if (current.length === 0) break
    const next = consumeSingleWrapper(current, state, depth, taintAll)
    if (!next) break
    current = next
  }
  return current
}

function isShortFlagContainingC(arg: string): boolean {
  return (
    arg.startsWith('-') && arg.length > 1 && /^[A-Za-z]+$/.test(arg.slice(1)) && arg.includes('c')
  )
}

function findNestedShellCScript(
  words: string[]
): { script: string; scriptIndex: number } | undefined {
  if (!SHELL_INTERPRETERS.has(commandBasename(words[0]))) return undefined
  let sawC = false
  for (let i = 1; i < words.length; i++) {
    const arg = words[i]!
    if (arg === '--') {
      return sawC && words[i + 1] !== undefined
        ? { script: words[i + 1]!, scriptIndex: i + 1 }
        : undefined
    }
    if (SHELL_C_VALUE_FLAGS.has(arg)) {
      i++
      continue
    }
    if (isShortFlagContainingC(arg)) {
      sawC = true
      continue
    }
    if (arg.startsWith('-') || arg.startsWith('+')) continue
    return sawC ? { script: arg, scriptIndex: i } : undefined
  }
  return undefined
}

function handleDeclarationBuiltin(
  args: string[],
  state: MutableShellUseState,
  depth: number,
  taintAll: boolean
): void {
  for (const arg of args) {
    if (arg.startsWith('-')) continue
    if (!recordAssignmentWord(arg, state, depth, { persistToParent: !taintAll, taintAll })) {
      recordDisallowedArgWord(arg, state, depth)
    }
  }
}

function findFirstOperandIndex(args: string[]): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') return i + 1 < args.length ? i + 1 : -1
    if (!arg.startsWith('-')) return i
  }
  return -1
}

function recordSourceTarget(
  resolvedTarget: string,
  state: MutableShellUseState,
  taintAll: boolean
): void {
  if (taintAll) {
    addPathVariant(state.disallowedUsePaths, resolvedTarget)
    return
  }
  addPathVariant(state.invokedPaths, resolvedTarget)
  const norm = normalizePosixExecutableCandidate(resolvedTarget)
  if (norm && isActivateScriptName(norm)) addPathVariant(state.sourcedActivatePaths, resolvedTarget)
}

function handleSourceBuiltin(
  args: string[],
  state: MutableShellUseState,
  depth: number,
  taintAll: boolean
): void {
  const targetIndex = findFirstOperandIndex(args)
  if (targetIndex >= 0) {
    const resolvedTarget = resolvePathOrAssignedVar(args[targetIndex]!, state)
    if (resolvedTarget) recordSourceTarget(resolvedTarget, state, taintAll)
  }
  for (let i = 0; i < args.length; i++) {
    if (i !== targetIndex) recordDisallowedArgWord(args[i]!, state, depth)
  }
}

function recordTestBuiltinPaths(
  args: string[],
  state: MutableShellUseState,
  depth: number,
  taintAll: boolean
): void {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (TEST_FILE_FLAGS.has(arg) && i + 1 < args.length) {
      const target = resolvePathOrAssignedVar(args[++i]!, state)
      if (target) {
        addPathVariant(taintAll ? state.disallowedUsePaths : state.invokedPaths, target)
      }
      continue
    }
    if (arg !== ']' && arg !== ']]' && !arg.startsWith('-')) {
      recordDisallowedArgWord(arg, state, depth)
    }
  }
}

function handleProbeCommand(
  base: string,
  args: string[],
  state: MutableShellUseState,
  depth: number,
  taintProbe: boolean
): boolean {
  const probeTargets = PROBE_COMMANDS.has(base)
    ? args.filter((arg) => !arg.startsWith('-'))
    : base === 'command'
      ? parseCommandProbeOperands(args)
      : undefined
  if (probeTargets) {
    const dest = taintProbe ? state.disallowedUsePaths : state.invokedPaths
    for (const arg of probeTargets) {
      const resolved = resolvePathOrAssignedVar(arg, state)
      if (resolved) addPathVariant(dest, resolved)
      else recordDisallowedArgWord(arg, state, depth)
    }
    return true
  }
  if (TEST_BUILTINS.has(base)) {
    recordTestBuiltinPaths(args, state, depth, taintProbe)
    return true
  }
  return false
}

function isPureSubstitutionArg(arg: string): boolean {
  const trimmed = arg.trim()
  return (
    (trimmed.startsWith('$(') && trimmed.endsWith(')')) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`'))
  )
}

function scanUnwrappedCommand(
  unwrapped: string[],
  state: MutableShellUseState,
  depth: number,
  options: { readonly taintAll: boolean; readonly hasDownstreamPipe: boolean }
): void {
  const cmdWord = unwrapped[0]!
  const cmdBase = commandBasename(cmdWord)
  const args = unwrapped.slice(1)

  const resolvedCmd = resolvePathOrAssignedVar(cmdWord, state)
  if (resolvedCmd) {
    addPathVariant(options.taintAll ? state.disallowedUsePaths : state.invokedPaths, resolvedCmd)
  }

  if (SOURCE_BUILTINS.has(cmdBase)) {
    handleSourceBuiltin(args, state, depth, options.taintAll)
    return
  }
  if (
    handleProbeCommand(cmdBase, args, state, depth, options.taintAll || options.hasDownstreamPipe)
  ) {
    return
  }
  if (cmdBase === 'eval') {
    const literalArgs = args.filter((arg) => !isPureSubstitutionArg(arg))
    if (literalArgs.length > 0) {
      scanCommandExecutableUses(literalArgs.join(' '), state, depth + 1, options.taintAll)
    }
    return
  }

  const nestedShell = findNestedShellCScript(unwrapped)
  if (nestedShell) scanCommandExecutableUses(nestedShell.script, state, depth + 1, options.taintAll)
  for (let i = 0; i < args.length; i++) {
    if (nestedShell && i + 1 === nestedShell.scriptIndex) continue
    recordDisallowedArgWord(args[i]!, state, depth)
  }
}

function scanStageExecutableUses(
  stage: string,
  state: MutableShellUseState,
  depth: number,
  options: { readonly taintAll: boolean; readonly hasDownstreamPipe: boolean }
): void {
  if (depth > MAX_SHELL_SCAN_DEPTH) {
    state.depthExceeded = true
    return
  }

  const { words, outputRedirectionTargets, inputRedirectionTargets } = parseSimpleCommand(stage)
  for (const redir of outputRedirectionTargets) recordDisallowedArgWord(redir, state, depth)
  for (const redir of inputRedirectionTargets) recordDisallowedArgWord(redir, state, depth)

  const afterKeywords = stripLeadingKeywords(words)
  let assignEnd = 0
  while (assignEnd < afterKeywords.length && ASSIGN_RE.test(afterKeywords[assignEnd]!)) assignEnd++
  const rawCommand = afterKeywords.slice(assignEnd)
  const persistAssignments = rawCommand.length === 0 && !options.taintAll
  for (let i = 0; i < assignEnd; i++) {
    recordAssignmentWord(afterKeywords[i]!, state, depth, {
      persistToParent: persistAssignments,
      taintAll: options.taintAll
    })
  }
  if (rawCommand.length === 0) return

  const firstBase = commandBasename(rawCommand[0])
  if (SHELL_DECLARATION_BUILTINS.has(firstBase)) {
    handleDeclarationBuiltin(rawCommand.slice(1), state, depth, options.taintAll)
    return
  }
  if (
    handleProbeCommand(
      firstBase,
      rawCommand.slice(1),
      state,
      depth,
      options.taintAll || options.hasDownstreamPipe
    )
  ) {
    return
  }
  if (firstBase === 'eval') {
    for (const nested of extractCommandSubstitutions(stage)) {
      scanCommandExecutableUses(nested, state, depth + 1, options.taintAll)
    }
  }

  const unwrapped = unwrapAllCommandWrappers(rawCommand, state, depth, options.taintAll)
  if (unwrapped.length > 0) scanUnwrappedCommand(unwrapped, state, depth, options)
}

function scanCommandExecutableUses(
  command: string,
  state: MutableShellUseState,
  depth: number,
  taintAll = false
): void {
  if (depth > MAX_SHELL_SCAN_DEPTH) {
    state.depthExceeded = true
    return
  }
  for (const pipeline of splitShellPipelines(command)) {
    for (let i = 0; i < pipeline.length; i++) {
      scanStageExecutableUses(pipeline[i]!, state, depth, {
        taintAll,
        hasDownstreamPipe: i < pipeline.length - 1
      })
    }
  }
}

/**
 * Classifies how absolute paths are used in a shell command so `$PATH` and system/scientific
 * software executable paths are only allowed in execution / probe / `source activate` / `PATH`
 * positions, never as data arguments to file readers (`cat`, `cp`, `head`, etc.) or redirections.
 */
export function analyzeShellExecutableUses(strippedCommand: string): ShellExecutableUseReport {
  const state: MutableShellUseState = {
    invokedPaths: new Set<string>(),
    sourcedActivatePaths: new Set<string>(),
    pathDirAssignments: new Set<string>(),
    disallowedUsePaths: new Set<string>(),
    currentVarValues: new Map<string, string>(),
    everAssignedVarValues: new Map<string, Set<string>>(),
    depthExceeded: false
  }
  scanCommandExecutableUses(strippedCommand, state, 0, false)
  return {
    invokedPaths: state.invokedPaths,
    sourcedActivatePaths: state.sourcedActivatePaths,
    pathDirAssignments: state.pathDirAssignments,
    disallowedUsePaths: state.disallowedUsePaths,
    depthExceeded: state.depthExceeded
  }
}

/**
 * Whether `path` in a shell command is allowed as an execution-host `$PATH` or system/scientific
 * software executable invocation (never as an arbitrary file-reading data argument).
 */
export function isShellPathAllowedExecutableUse(
  path: string,
  report: ShellExecutableUseReport,
  envPath: string | undefined = process.env.PATH
): boolean {
  if (report.depthExceeded) return false
  const normalized = normalizePosixExecutableCandidate(path)
  if (!normalized) return false
  if (report.disallowedUsePaths.has(path) || report.disallowedUsePaths.has(normalized)) {
    return false
  }
  const isPathDirUse =
    report.pathDirAssignments.has(path) || report.pathDirAssignments.has(normalized)
  const isInvokedUse = report.invokedPaths.has(path) || report.invokedPaths.has(normalized)
  if (!isPathDirUse && !isInvokedUse) return false
  if (isPathDirUse && !isInvokedUse && !isBinDirTail(normalized)) return false
  const allowActivateScript =
    report.sourcedActivatePaths.has(path) || report.sourcedActivatePaths.has(normalized)
  return (
    isSystemExecutablePath(path, { allowActivateScript }) ||
    isEnvPathExecutable(path, envPath, { allowActivateScript })
  )
}
