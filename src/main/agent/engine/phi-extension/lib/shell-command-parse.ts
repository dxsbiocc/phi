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
    const inner = segment.slice(
      i + (isDollar ? 2 : 1),
      segment[subEnd] === closeChar ? subEnd : subEnd + 1
    )
    if (inner.trim()) nested.push(inner)
    i = subEnd
  }
  return nested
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

function recordRedirection(
  segment: string,
  index: number,
  token: { value: string; quoted: boolean },
  words: string[],
  outputRedirectionTargets: string[]
): number {
  const ch = segment[index]
  if (!isRedirectionPrefix(token, ch) && isNonEmptyToken(token)) words.push(token.value)
  const op = consumeRedirectionOperator(segment, index)
  const target = readShellToken(segment, op.nextIndex, true)
  const isFdDup = op.allowFdTarget && (/^\d+$/.test(target.value) || target.value === '-')
  if (op.isOutput && target.value.length > 0 && !isFdDup) {
    outputRedirectionTargets.push(target.value)
  }
  return target.nextIndex
}

/**
 * Parse a single shell command stage into unquoted command words and output/read-write
 * redirection targets (e.g. `>`, `>>`, `>|`, `1>`, `2>`, `&>`, `<>`).
 */
export function parseSimpleCommand(segment: string): {
  words: string[]
  outputRedirectionTargets: string[]
} {
  const words: string[] = []
  const outputRedirectionTargets: string[] = []
  let i = 0

  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i])) i++
    if (i >= segment.length) break
    const token = readShellToken(segment, i, true)
    i = token.nextIndex
    const ch = segment[i] ?? ''
    if (ch === '<' || ch === '>') {
      i = recordRedirection(segment, i, token, words, outputRedirectionTargets)
    } else if (isNonEmptyToken(token)) {
      words.push(token.value)
    }
  }

  return { words, outputRedirectionTargets }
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
  exec: new Set(['-a'])
}

export function unwrapCommandPrefix(words: string[]): string[] {
  let i = 0
  while (i < words.length) {
    const current = words[i]
    if (/^[A-Za-z_]\w*=/.test(current)) {
      i++
      continue
    }
    const base = commandBasename(current)
    if (!COMMAND_WRAPPERS.has(base)) break
    i++
    const argFlags = WRAPPER_ARG_FLAGS[base]
    while (i < words.length) {
      const arg = words[i]
      if (arg === '--') {
        i++
        break
      }
      if (base === 'env' && /^[A-Za-z_]\w*=/.test(arg)) {
        i++
        continue
      }
      if (!arg.startsWith('-') || arg === '-') break
      i++
      if (argFlags?.has(arg) && i < words.length) i++
    }
  }
  return words.slice(i)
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
