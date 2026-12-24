export function commandBasename(word: string | undefined): string {
  if (!word) return ''
  const slash = word.lastIndexOf('/')
  return slash >= 0 ? word.slice(slash + 1) : word
}

/** Skip a balanced `$(...)` starting at the char after `$(`; returns index of `)` or `input.length - 1`. */
export function findBalancedSubshellEnd(input: string, startIndex: number): number {
  let depth = 1
  let quote: "'" | '"' | null = null
  for (let j = startIndex; j < input.length; j++) {
    const ch = input[j]
    if (quote !== null) {
      if (quote === '"' && ch === '\\') j++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '\\') {
      j++
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return j
    }
  }
  return input.length - 1
}

/** Skip a backtick substitution starting at the char after `` ` ``; returns index of closing `` ` `` or `input.length - 1`. */
export function findBacktickEnd(input: string, startIndex: number): number {
  for (let j = startIndex; j < input.length; j++) {
    if (input[j] === '\\') {
      j++
      continue
    }
    if (input[j] === '`') return j
  }
  return input.length - 1
}

function parseHeredocTag(
  line: string,
  opPos: number
): { delimiter: string; allowTabs: boolean } | undefined {
  let pos = opPos + 2
  const allowTabs = line[pos] === '-'
  if (allowTabs) pos++
  while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos++
  const quote = line[pos] === "'" || line[pos] === '"' ? line[pos] : ''
  if (quote) pos++
  const start = pos
  while (pos < line.length) {
    const cur = line[pos]
    const atEnd = quote ? cur === quote : !/[A-Za-z0-9_.-]/.test(cur)
    if (atEnd) break
    pos++
  }
  const delimiter = line.slice(start, pos)
  return delimiter ? { delimiter, allowTabs } : undefined
}

function stepQuoteEscape(
  input: string,
  index: number,
  quote: "'" | '"' | null
): { quote: "'" | '"' | null; nextIndex: number; consumed: boolean } {
  const ch = input[index]
  if (quote !== "'" && ch === '\\') return { quote, nextIndex: index + 1, consumed: true }
  if (ch === "'" && quote !== '"') {
    return { quote: quote === "'" ? null : "'", nextIndex: index, consumed: true }
  }
  if (ch === '"' && quote !== "'") {
    return { quote: quote === '"' ? null : '"', nextIndex: index, consumed: true }
  }
  return { quote, nextIndex: index, consumed: false }
}

function findQuoteAwareHeredocStart(
  line: string
): { delimiter: string; allowTabs: boolean } | undefined {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < line.length; i++) {
    const step = stepQuoteEscape(line, i, quote)
    quote = step.quote
    i = step.nextIndex
    if (step.consumed || quote !== null) continue
    if (line[i] === '#' && (i === 0 || /\s/.test(line[i - 1]))) break
    if (line[i] !== '<' || line[i + 1] !== '<') continue
    if (line[i + 2] === '<') {
      i += 2
      continue
    }
    const found = parseHeredocTag(line, i)
    if (found) return found
  }
  return undefined
}

export interface QuoteAwareHeredocBlock {
  readonly headerLine: string
  readonly body: string
}

/**
 * Extract heredoc blocks (including unterminated trailing heredocs) while respecting
 * shell quotes, `#` comments, and `<<<` here-strings.
 */
export function extractQuoteAwareHeredocs(command: string): QuoteAwareHeredocBlock[] {
  if (!command.includes('<<')) return []
  const lines = command.split(/\r?\n/)
  const blocks: QuoteAwareHeredocBlock[] = []
  let active:
    { headerLine: string; delimiter: string; allowTabs: boolean; body: string[] } | undefined
  for (const line of lines) {
    if (active) {
      const candidate = active.allowTabs ? line.replace(/^\t+/, '') : line
      if (candidate === active.delimiter) {
        blocks.push({ headerLine: active.headerLine, body: active.body.join('\n') })
        active = undefined
      } else {
        active.body.push(line)
      }
      continue
    }
    const found = findQuoteAwareHeredocStart(line)
    if (found) {
      active = { headerLine: line, ...found, body: [] }
    }
  }
  if (active) {
    blocks.push({ headerLine: active.headerLine, body: active.body.join('\n') })
  }
  return blocks
}

/**
 * Strip heredoc bodies while respecting shell quotes, `#` comments, and `<<<` here-strings,
 * so `echo "<<EOF"` cannot hide subsequent commands.
 */
export function stripHeredocBodiesQuoteAware(command: string): string {
  const lines = command.split(/\r?\n/)
  const kept: string[] = []
  let active: { delimiter: string; allowTabs: boolean } | undefined
  for (const line of lines) {
    if (active) {
      const candidate = active.allowTabs ? line.replace(/^\t+/, '') : line
      if (candidate === active.delimiter) active = undefined
      continue
    }
    kept.push(line)
    active = findQuoteAwareHeredocStart(line)
  }
  return kept.join('\n')
}

const SINGLE_CHAR_LIST_DELIMS = new Set(['\n', ';', '(', ')'])

function listDelimiterWidth(command: string, index: number): { width: number; isPipe: boolean } {
  const ch = command[index]
  if (SINGLE_CHAR_LIST_DELIMS.has(ch)) return { width: 1, isPipe: false }
  const next = command[index + 1] ?? ''
  const prev = index > 0 ? command[index - 1] : ''
  if (ch === '|') {
    if (next === '|') return { width: 2, isPipe: false }
    if (next === '&') return { width: 2, isPipe: true }
    return prev === '>' ? { width: 0, isPipe: false } : { width: 1, isPipe: true }
  }
  if (ch === '&') {
    if (next === '&') return { width: 2, isPipe: false }
    const isRedir = prev === '>' || prev === '<' || next === '>'
    return isRedir ? { width: 0, isPipe: false } : { width: 1, isPipe: false }
  }
  return { width: 0, isPipe: false }
}

function readSubstitutionSpan(input: string, index: number): number | undefined {
  if (input[index] === '$' && input[index + 1] === '(') {
    return findBalancedSubshellEnd(input, index + 2)
  }
  if (input[index] === '`') return findBacktickEnd(input, index + 1)
  return undefined
}

/**
 * Split a shell command into pipelines (each pipeline is an array of pipe-connected stages),
 * keeping quotes, `$(...)`, and `` `...` `` intact inside stages and ignoring `#` comments.
 */
export function splitShellPipelines(command: string): string[][] {
  const pipelines: string[][] = []
  let currentPipeline: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let inComment = false

  const flushStage = (): void => {
    if (current.trim().length > 0) currentPipeline.push(current)
    current = ''
  }
  const flushPipeline = (): void => {
    flushStage()
    if (currentPipeline.length > 0) pipelines.push(currentPipeline)
    currentPipeline = []
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (inComment) {
      if (ch === '\n') {
        inComment = false
        flushPipeline()
      }
      continue
    }
    const step = stepQuoteEscape(command, i, quote)
    if (step.consumed || quote !== null) {
      quote = step.quote
      current += command.slice(i, step.nextIndex + 1)
      i = step.nextIndex
      continue
    }
    if (ch === '#' && (current.length === 0 || /\s/.test(current[current.length - 1]))) {
      inComment = true
      continue
    }
    const subEnd = readSubstitutionSpan(command, i)
    if (subEnd !== undefined) {
      current += command.slice(i, subEnd + 1)
      i = subEnd
      continue
    }
    const delim = listDelimiterWidth(command, i)
    if (delim.width > 0) {
      if (delim.isPipe) flushStage()
      else flushPipeline()
      i += delim.width - 1
      continue
    }
    current += ch
  }
  flushPipeline()
  return pipelines
}

/** Extract `$(...)` and `` `...` `` bodies outside single quotes (both unquoted and double-quoted). */
export function extractCommandSubstitutions(segment: string): string[] {
  const nested: string[] = []
  let quote: "'" | '"' | null = null

  for (let i = 0; i < segment.length; i++) {
    const step = stepQuoteEscape(segment, i, quote)
    quote = step.quote
    i = step.nextIndex
    if (step.consumed || quote === "'") continue
    const subEnd = readSubstitutionSpan(segment, i)
    if (subEnd === undefined) continue
    const isDollar = segment[i] === '$'
    const closeChar = isDollar ? ')' : '`'
    let inner = segment.slice(
      i + (isDollar ? 2 : 1),
      segment[subEnd] === closeChar ? subEnd : subEnd + 1
    )
    if (!isDollar && quote === '"') {
      inner = inner.replace(/\\(["\\$`])/g, '$1')
    }
    if (inner.trim()) nested.push(inner)
    i = subEnd
  }
  return nested
}

/** Replace closed `$(...)` and `` `...` `` spans outside single quotes with spaces. */
export function stripCommandSubstitutions(segment: string): string {
  let out = ''
  let quote: "'" | '"' | null = null

  for (let i = 0; i < segment.length; i++) {
    const start = i
    const step = stepQuoteEscape(segment, i, quote)
    quote = step.quote
    i = step.nextIndex
    if (step.consumed || quote === "'") {
      out += segment.slice(start, i + 1)
      continue
    }
    const subEnd = readSubstitutionSpan(segment, i)
    if (subEnd === undefined) {
      out += segment[i]
      continue
    }
    const closeChar = segment[i] === '$' ? ')' : '`'
    if (segment[subEnd] === closeChar) {
      out += ' '
      i = subEnd
    } else {
      out += segment[i]
    }
  }
  return out
}

function readQuotedSegment(
  input: string,
  startIndex: number,
  quote: "'" | '"'
): { text: string; endIndex: number } {
  let text = ''
  let i = startIndex
  for (; i < input.length; i++) {
    const ch = input[i]
    if (quote === '"' && ch === '\\' && i + 1 < input.length && '"\\$`'.includes(input[i + 1])) {
      text += input[++i]
      continue
    }
    if (ch === quote) return { text, endIndex: i }
    text += ch
  }
  return { text, endIndex: i - 1 }
}

function readShellToken(
  input: string,
  startIndex: number,
  stopOnRedirect: boolean
): { value: string; nextIndex: number; quoted: boolean } {
  let i = startIndex
  while (i < input.length && /\s/.test(input[i])) i++
  let value = ''
  let quoted = false

  for (; i < input.length; i++) {
    const ch = input[i]
    if (/\s/.test(ch) || (stopOnRedirect && (ch === '<' || ch === '>'))) break
    if (ch === '\\' && i + 1 < input.length) {
      value += input[++i]
      continue
    }
    if (ch === "'" || ch === '"') {
      const inner = readQuotedSegment(input, i + 1, ch)
      value += inner.text
      i = inner.endIndex
      quoted = true
      continue
    }
    if (ch === '$' && input[i + 1] === '(') {
      const end = findBalancedSubshellEnd(input, i + 2)
      value += input.slice(i, end + 1)
      i = end
      continue
    }
    if (ch === '`') {
      const end = findBacktickEnd(input, i + 1)
      value += input.slice(i, end + 1)
      i = end
      continue
    }
    value += ch
  }
  return { value, nextIndex: i, quoted }
}

function consumeRedirectionOperator(
  segment: string,
  index: number
): { nextIndex: number; isOutput: boolean; allowFdTarget: boolean } {
  const ch = segment[index]
  const next = segment[index + 1] ?? ''
  if (ch === '>') {
    if (next === '>' || next === '|') {
      return { nextIndex: index + 2, isOutput: true, allowFdTarget: false }
    }
    if (next === '&') return { nextIndex: index + 2, isOutput: true, allowFdTarget: true }
    return { nextIndex: index + 1, isOutput: true, allowFdTarget: false }
  }
  if (next === '>') return { nextIndex: index + 2, isOutput: true, allowFdTarget: false }
  if (next === '<') {
    const step = segment[index + 2] === '<' || segment[index + 2] === '-' ? 3 : 2
    return { nextIndex: index + step, isOutput: false, allowFdTarget: false }
  }
  return { nextIndex: index + (next === '&' ? 2 : 1), isOutput: false, allowFdTarget: false }
}

function isRedirectionPrefix(token: { value: string; quoted: boolean }, opChar: string): boolean {
  if (token.quoted || token.value.length === 0) return false
  return /^\d+$/.test(token.value) || (token.value === '&' && opChar === '>')
}

function isNonEmptyToken(token: { value: string; quoted: boolean }): boolean {
  return token.value.length > 0 || token.quoted
}

interface SimpleCommandBuffers {
  readonly words: string[]
  readonly outputRedirectionTargets: string[]
  readonly inputRedirectionTargets: string[]
}

function recordRedirection(
  segment: string,
  index: number,
  token: { value: string; quoted: boolean },
  buffers: SimpleCommandBuffers
): number {
  const ch = segment[index]
  if (!isRedirectionPrefix(token, ch) && isNonEmptyToken(token)) buffers.words.push(token.value)
  const op = consumeRedirectionOperator(segment, index)
  const target = readShellToken(segment, op.nextIndex, true)
  const isFdDup = op.allowFdTarget && (/^\d+$/.test(target.value) || target.value === '-')
  if (target.value.length > 0 && !isFdDup) {
    ;(op.isOutput ? buffers.outputRedirectionTargets : buffers.inputRedirectionTargets).push(
      target.value
    )
  }
  return target.nextIndex
}

/**
 * Parse a single shell command stage into unquoted command words, output/read-write
 * redirection targets (`>`, `>>`, `>|`, `1>`, `2>`, `&>`, `<>`), and input redirection targets (`<`).
 */
export function parseSimpleCommand(segment: string): {
  words: string[]
  outputRedirectionTargets: string[]
  inputRedirectionTargets: string[]
} {
  const buffers: SimpleCommandBuffers = {
    words: [],
    outputRedirectionTargets: [],
    inputRedirectionTargets: []
  }
  let i = 0

  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i])) i++
    if (i >= segment.length) break
    const token = readShellToken(segment, i, true)
    i = token.nextIndex
    const ch = segment[i] ?? ''
    if (ch === '<' || ch === '>') {
      i = recordRedirection(segment, i, token, buffers)
    } else if (isNonEmptyToken(token)) {
      buffers.words.push(token.value)
    }
  }

  return buffers
}

export const COMMAND_WRAPPERS = new Set([
  'sudo',
  'env',
  'command',
  'exec',
  'nohup',
  'nice',
  'time',
  'builtin'
])

const WRAPPER_ARG_FLAGS: Record<string, Set<string>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  sudo: new Set([
    '-u',
    '--user',
    '-g',
    '--group',
    '-h',
    '--host',
    '-p',
    '--prompt',
    '-r',
    '-t',
    '-C'
  ]),
  nice: new Set(['-n', '--adjustment']),
  time: new Set(['-f', '--format', '-o', '--output']),
  exec: new Set(['-a'])
}

const ENV_SHORT_VALUE_FLAGS = new Set(['u', 'C', 'P', 'a'])
const MAX_ENV_SPLIT_EXPANSIONS = 32
const SHELL_STAGE_KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'do',
  'while',
  'until',
  '!',
  '{'
])

/** Strip an optional leading `--` end-of-options marker from `eval` arguments. */
export function evalCommandArgs(args: readonly string[]): string[] {
  return args[0] === '--' ? args.slice(1) : [...args]
}

/**
 * Whether a short option token (including combined flags such as `-iu`, `-iC`, `-ao`) ends with a
 * flag from `argFlags` and therefore consumes the following word as its option argument.
 */
export function shortOptionConsumesNextArg(
  arg: string,
  argFlags: ReadonlySet<string> | undefined
): boolean {
  if (!argFlags || !arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return false
  for (let j = 1; j < arg.length; j++) {
    if (argFlags.has(`-${arg[j]!}`)) return j === arg.length - 1
  }
  return false
}

function extractCombinedShortOptionValue(
  words: readonly string[],
  index: number,
  targetChar: string,
  otherValueChars: ReadonlySet<string>
): { value: string; nextIndex: number } | undefined {
  const arg = words[index]
  if (!arg || !arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return undefined
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j]!
    if (ch === targetChar) {
      return j + 1 < arg.length
        ? { value: arg.slice(j + 1), nextIndex: index + 1 }
        : index + 1 < words.length
          ? { value: words[index + 1]!, nextIndex: index + 2 }
          : undefined
    }
    if (otherValueChars.has(ch)) return undefined
  }
  return undefined
}

/**
 * Parse an `env -S` / `--split-string` option at `words[index]`, including combined short flags
 * such as `-iS` or attached payloads like `-Scat` (while ignoring `-uSHELL` where `S` belongs to `-u`).
 */
export function extractEnvSplitString(
  words: readonly string[],
  index: number
): { payload: string; nextIndex: number } | undefined {
  const arg = words[index]
  if (!arg) return undefined
  if (arg === '-S' || arg === '--split-string') {
    return { payload: words[index + 1] ?? '', nextIndex: Math.min(index + 2, words.length) }
  }
  if (arg.startsWith('--split-string=')) {
    return { payload: arg.slice('--split-string='.length), nextIndex: index + 1 }
  }
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return undefined
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j]!
    if (ch === 'S') {
      return j + 1 < arg.length
        ? { payload: arg.slice(j + 1), nextIndex: index + 1 }
        : { payload: words[index + 1] ?? '', nextIndex: Math.min(index + 2, words.length) }
    }
    if (ENV_SHORT_VALUE_FLAGS.has(ch)) return undefined
  }
  return undefined
}

const ENV_CHDIR_OTHER_SHORT_FLAGS = new Set(['u', 'P', 'a', 'S'])
const TIME_OUTPUT_OTHER_SHORT_FLAGS = new Set(['f'])

function recordWrapperOptionTarget(
  base: string,
  words: readonly string[],
  index: number,
  targets: { timeOutputTargets: string[]; envChdirTargets: string[] }
): void {
  const arg = words[index]!
  if (base === 'env') {
    if (arg === '--chdir' && index + 1 < words.length) {
      targets.envChdirTargets.push(words[index + 1]!)
    } else if (arg.startsWith('--chdir=')) {
      targets.envChdirTargets.push(arg.slice('--chdir='.length))
    } else {
      const chdir = extractCombinedShortOptionValue(words, index, 'C', ENV_CHDIR_OTHER_SHORT_FLAGS)
      if (chdir) targets.envChdirTargets.push(chdir.value)
    }
    return
  }
  if (base === 'time') {
    if (arg === '--output' && index + 1 < words.length) {
      targets.timeOutputTargets.push(words[index + 1]!)
    } else if (arg.startsWith('--output=')) {
      targets.timeOutputTargets.push(arg.slice('--output='.length))
    } else {
      const out = extractCombinedShortOptionValue(words, index, 'o', TIME_OUTPUT_OTHER_SHORT_FLAGS)
      if (out) targets.timeOutputTargets.push(out.value)
    }
  }
}

function tryStepEnvPrefixOption(
  currentWords: string[],
  index: number,
  prefixWords: string[],
  splitCount: number
):
  | { kind: 'next'; nextIndex: number }
  | { kind: 'splice'; words: string[]; splitCount: number; aborted: boolean }
  | undefined {
  const arg = currentWords[index]!
  if (/^[A-Za-z_]\w*=/.test(arg)) {
    prefixWords.push(arg)
    return { kind: 'next', nextIndex: index + 1 }
  }
  const splitSpec = extractEnvSplitString(currentWords, index)
  if (!splitSpec) return undefined
  const parsed = parseSimpleCommand(splitSpec.payload)
  prefixWords.push(...parsed.outputRedirectionTargets, ...parsed.inputRedirectionTargets)
  const spliced = [...parsed.words, ...currentWords.slice(splitSpec.nextIndex)]
  if (splitCount >= MAX_ENV_SPLIT_EXPANSIONS) {
    return { kind: 'splice', words: spliced, splitCount, aborted: true }
  }
  return { kind: 'splice', words: spliced, splitCount: splitCount + 1, aborted: false }
}

function consumeWrapperOptionPrefix(input: {
  base: string
  words: string[]
  startIndex: number
  prefixWords: string[]
  timeOutputTargets: string[]
  envChdirTargets: string[]
  splitCount: number
}): { words: string[]; nextIndex: number; splitCount: number; aborted: boolean } {
  const { base, prefixWords, timeOutputTargets, envChdirTargets } = input
  const argFlags = WRAPPER_ARG_FLAGS[base]
  let currentWords = input.words
  let i = input.startIndex
  let splitCount = input.splitCount
  while (i < currentWords.length) {
    const arg = currentWords[i]!
    if (arg === '--') {
      prefixWords.push(arg)
      return { words: currentWords, nextIndex: i + 1, splitCount, aborted: false }
    }
    const envStep =
      base === 'env' ? tryStepEnvPrefixOption(currentWords, i, prefixWords, splitCount) : undefined
    if (envStep?.kind === 'next') {
      i = envStep.nextIndex
      continue
    }
    if (envStep?.kind === 'splice') {
      if (envStep.aborted) {
        return { words: envStep.words, nextIndex: 0, splitCount: envStep.splitCount, aborted: true }
      }
      currentWords = envStep.words
      i = 0
      splitCount = envStep.splitCount
      continue
    }
    if (!arg.startsWith('-') || arg === '-') break
    recordWrapperOptionTarget(base, currentWords, i, { timeOutputTargets, envChdirTargets })
    prefixWords.push(arg)
    const consumesNext = Boolean(argFlags?.has(arg) || shortOptionConsumesNextArg(arg, argFlags))
    i++
    if (consumesNext && i < currentWords.length) {
      prefixWords.push(currentWords[i]!)
      i++
    }
  }
  return { words: currentWords, nextIndex: i, splitCount, aborted: false }
}

export function unwrapCommandPrefixWithMetadata(words: string[]): {
  prefixWords: string[]
  commandWords: string[]
  timeOutputTargets: string[]
  envChdirTargets: string[]
} {
  let currentWords = words
  const prefixWords: string[] = []
  const timeOutputTargets: string[] = []
  const envChdirTargets: string[] = []
  let i = 0
  let splitCount = 0
  while (i < currentWords.length) {
    const current = currentWords[i]!
    if (/^[A-Za-z_]\w*=/.test(current)) {
      prefixWords.push(current)
      i++
      continue
    }
    const base = commandBasename(current)
    if (!COMMAND_WRAPPERS.has(base)) break
    prefixWords.push(current)
    const consumed = consumeWrapperOptionPrefix({
      base,
      words: currentWords,
      startIndex: i + 1,
      prefixWords,
      timeOutputTargets,
      envChdirTargets,
      splitCount
    })
    currentWords = consumed.words
    i = consumed.nextIndex
    splitCount = consumed.splitCount
    if (consumed.aborted) break
  }
  return { prefixWords, commandWords: currentWords.slice(i), timeOutputTargets, envChdirTargets }
}

export function unwrapCommandPrefix(words: string[]): string[] {
  return unwrapCommandPrefixWithMetadata(words).commandWords
}

export function collectOperands(args: string[], argFlags?: Set<string>): string[] {
  const operands: string[] = []
  let afterDoubleDash = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!afterDoubleDash) {
      if (arg === '--') {
        afterDoubleDash = true
        continue
      }
      if (argFlags?.has(arg)) {
        i++
        continue
      }
      if (arg.startsWith('-') && arg !== '-') continue
    }
    operands.push(arg)
  }
  return operands
}

export function extractOptionTargets(
  args: string[],
  shortFlags: Set<string>,
  longFlags: Set<string>
): string[] {
  const targets: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    if (longFlags.has(arg) || shortFlags.has(arg)) {
      if (i + 1 < args.length) targets.push(args[++i])
      continue
    }
    const eq = arg.indexOf('=')
    if (eq > 0 && longFlags.has(arg.slice(0, eq))) {
      targets.push(arg.slice(eq + 1))
      continue
    }
    for (const shortFlag of shortFlags) {
      if (arg.startsWith(shortFlag) && arg.length > shortFlag.length && !arg.startsWith('--')) {
        targets.push(arg.slice(shortFlag.length))
        break
      }
    }
  }
  return targets
}

// Standard shell devices such as `2>/dev/null` hold no project data.
const SHELL_DEVICE_RE = /^\/dev\/(?:null|zero|u?random|tty|std(?:in|out|err)|fd\/\d+)$/

const PATTERN_SCRIPT_COMMANDS = new Set([
  'sed',
  'awk',
  'gawk',
  'mawk',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'perl'
])

// Operators such as Python's `//` or `///` are not paths; a lone `/` (cd /) still is.
function looksLikeShellPath(token: string): boolean {
  return !/^\/{2,}$/.test(token) && !SHELL_DEVICE_RE.test(token)
}

function pushShellPathToken(paths: string[], token: string): void {
  if (token.includes(':')) {
    for (const segment of token.split(':')) {
      if (
        (segment.startsWith('/') || segment.startsWith('~/') || segment.startsWith('../')) &&
        looksLikeShellPath(segment)
      ) {
        paths.push(segment)
      }
    }
    return
  }
  if (looksLikeShellPath(token)) paths.push(token)
}

function isPathLikeToken(token: string): boolean {
  return (
    token === '..' ||
    token === '~' ||
    token === '$HOME' ||
    token === '${HOME}' ||
    token.startsWith('/') ||
    token.startsWith('~/') ||
    token.startsWith('$HOME/') ||
    token.startsWith('${HOME}/') ||
    token.startsWith('../')
  )
}

function hasExplicitScriptOption(args: string[]): boolean {
  return args.some(
    (w) => w === '-e' || w === '-f' || w.startsWith('--expression') || w.startsWith('--file')
  )
}

const NESTED_SHELL_COMMANDS = new Set(['bash', 'sh', 'zsh', 'dash'])
const NESTED_SHELL_VALUE_FLAGS = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file'])

function isShortFlagWithC(arg: string): boolean {
  return (
    arg.startsWith('-') && arg.length > 1 && /^[A-Za-z]+$/.test(arg.slice(1)) && arg.includes('c')
  )
}

function findNestedCScriptIndex(words: string[]): number {
  if (!NESTED_SHELL_COMMANDS.has(commandBasename(words[0]))) return -1
  let sawC = false
  for (let i = 1; i < words.length; i++) {
    const arg = words[i]!
    if (arg === '--') return sawC && i + 1 < words.length ? i + 1 : -1
    if (NESTED_SHELL_VALUE_FLAGS.has(arg)) {
      i++
      continue
    }
    if (isShortFlagWithC(arg)) {
      sawC = true
      continue
    }
    if (arg.startsWith('-') || arg.startsWith('+')) continue
    return sawC ? i : -1
  }
  return -1
}

function collectNestedCommandPaths(script: string, paths: string[], depth: number): void {
  for (const nestedPipeline of splitShellPipelines(script)) {
    for (const nestedStage of nestedPipeline) {
      collectParsedStagePaths(nestedStage, paths, depth + 1)
    }
  }
}

const ATTACHED_SHORT_FLAG_PATH_RE = /^-[A-Za-z]+((?:\/|~\/|\.\.\/).+)$/

function pushWordPathCandidate(word: string, paths: string[]): void {
  if (isPathLikeToken(word)) {
    pushShellPathToken(paths, word)
    return
  }
  const attached = ATTACHED_SHORT_FLAG_PATH_RE.exec(word)
  if (attached?.[1]) {
    pushShellPathToken(paths, attached[1])
    return
  }
  const eq = word.indexOf('=')
  if (eq > 0) {
    const rhs = word.slice(eq + 1)
    if (isPathLikeToken(rhs)) pushShellPathToken(paths, rhs)
  }
}

function collectCommandWordPaths(commandWords: string[], paths: string[], depth: number): void {
  const nestedCIndex = findNestedCScriptIndex(commandWords)
  const hasPatternScript = PATTERN_SCRIPT_COMMANDS.has(commandBasename(commandWords[0]))
  let skippedScriptOperand = !hasPatternScript || hasExplicitScriptOption(commandWords.slice(1))
  for (let i = 0; i < commandWords.length; i++) {
    const word = commandWords[i]!
    if (i === nestedCIndex) {
      collectNestedCommandPaths(word, paths, depth)
      continue
    }
    if (i > 0 && hasPatternScript && !skippedScriptOperand && !word.startsWith('-')) {
      skippedScriptOperand = true
      continue
    }
    if (i > 0 && hasPatternScript && (word === '-e' || word === '--expression')) {
      i++
      continue
    }
    pushWordPathCandidate(word, paths)
  }
}

function collectParsedStageWords(words: string[], paths: string[], depth: number): void {
  let start = 0
  while (start < words.length && SHELL_STAGE_KEYWORDS.has(words[start]!)) start++
  const { prefixWords, commandWords } = unwrapCommandPrefixWithMetadata(words.slice(start))
  for (const word of prefixWords) pushWordPathCandidate(word, paths)
  if (commandWords.length === 0) return

  if (commandBasename(commandWords[0]) === 'eval') {
    const evalArgs = evalCommandArgs(commandWords.slice(1))
    if (evalArgs.length > 0) collectNestedCommandPaths(evalArgs.join(' '), paths, depth)
    return
  }
  collectCommandWordPaths(commandWords, paths, depth)
}

function collectParsedStagePaths(stage: string, paths: string[], depth = 0): void {
  if (depth > 8) return
  const { words, outputRedirectionTargets, inputRedirectionTargets } = parseSimpleCommand(stage)
  for (const target of [...outputRedirectionTargets, ...inputRedirectionTargets]) {
    if (isPathLikeToken(target)) pushShellPathToken(paths, target)
  }
  collectParsedStageWords(words, paths, depth)
  for (const sub of extractCommandSubstitutions(stage)) {
    collectNestedCommandPaths(sub, paths, depth)
  }
}

/**
 * Extracts filesystem path candidates from a heredoc-stripped shell command, covering both
 * unquoted/assignment paths and standalone quoted path operands (while skipping regex/script
 * operands of `sed`/`awk`/`grep`/`perl` such as `sed -n '/error/p' output.log`).
 */
export function extractShellCommandPaths(strippedCommand: string): string[] {
  const paths: string[] = []
  if (/(?:^|[\s'"=<>])\.\.(?=$|[\s'"/])/.test(strippedCommand)) paths.push('..')
  for (const match of strippedCommand.matchAll(
    /(?:^|[\s=<>]|=["'])(?:(?:\$\{?[A-Za-z_]\w*\}?|\.)[^:\s'"<>|;&]*:)*((?:\/|~\/|\$HOME\/|\$\{HOME\}\/|\.\.\/)[^\s'"<>|;&]*)/g
  )) {
    pushShellPathToken(paths, match[1])
  }
  for (const pipeline of splitShellPipelines(strippedCommand)) {
    for (const stage of pipeline) collectParsedStagePaths(stage, paths)
  }
  return paths
}
