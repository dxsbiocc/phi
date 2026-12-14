import { homedir } from 'node:os'
import { join, posix, resolve } from 'node:path'

/**
 * Static lexical path & protected-home scanner for `eval` (Python / JavaScript).
 *
 * Security boundary note:
 * Just like `bash` shell command inspection, static lexical extraction for `eval` catches
 * explicit path literals (including Python raw strings, f-strings, and JS template literals),
 * home-directory interpolations, and home-builder expressions (`~/.ssh/id_rsa`, `/etc/passwd`,
 * `../outside`, `Path.home() / '.ssh'`, `${process.env.HOME}/.zshrc`), while keeping false
 * positives low on relative imports, URLs, HDF5/API/JSON-Pointer slash strings, and in-project
 * paths. Dynamic variable expansion, runtime string assembly, or deliberate obfuscation cannot
 * be exhaustively proven by static regex/lexical inspection alone.
 */

export const EVAL_PROTECTED_HOME_ENTRIES = [
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.cshrc',
  '.tcshrc',
  '.kshrc',
  '.condarc',
  '.mambarc',
  '.netrc',
  '.gitconfig',
  '.npmrc',
  '.Rprofile',
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.config',
  '.phi'
] as const

const PROTECTED_HOME_ENTRY_SET = new Set<string>(EVAL_PROTECTED_HOME_ENTRIES)
const PROTECTED_ENTRY_PATTERN = EVAL_PROTECTED_HOME_ENTRIES.map((e) => e.replace('.', '\\.')).join(
  '|'
)
const HOME_PREFIX_PATTERN = String.raw`(?:~|\$HOME|\$\{HOME\}|/home/[^/\s'"]+|/Users/[^/\s'"]+|/root|[A-Za-z]:/Users/[^/\s'"]+)`
const PROTECTED_HOME_PATH_RE = new RegExp(
  String.raw`^${HOME_PREFIX_PATTERN}/(?:${PROTECTED_ENTRY_PATTERN})(?:/|$)`
)

const SHELL_DEVICE_RE = /^\/dev\/(?:null|zero|u?random|tty|std(?:in|out|err)|fd\/\d+)$/
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//
const NON_FILE_SCHEME_RE = /^(?:mailto|data|javascript):/i
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/
const KNOWN_POSIX_ROOT_RE =
  /^\/(?:etc|Users|home|var|tmp|opt|usr|bin|sbin|root|Volumes|mnt|media|proc|sys|dev|private|Library|System|Applications|srv|run|boot|lib|lib64|nix)(?:\/|$)/

const HOME_INTERPOLATION_RE =
  /(?:\$\{(?:process\.env\.HOME|HOME|os\.homedir\(\)|homedir\(\))\}|\{(?:os\.environ\[['"]HOME['"]\]|os\.environ\.get\(['"]HOME['"]\)|os\.getenv\(['"]HOME['"]\)|Path\.home\(\)|os\.path\.expanduser\(['"]~['"]\))\}|\$HOME)([\\/][^\s'"`<>|;&})]*)/g

const HOME_BUILDER_CODE_RE =
  /\b(?:Path\.home\s*\(|expanduser\s*\(|homedir\s*\(|process\.env\.HOME\b|environ\s*\[\s*['"]HOME['"]\s*\]|environ\.get\s*\(\s*['"]HOME['"]|getenv\s*\(\s*['"]HOME['"])/

const EMBEDDED_PATH_TOKEN_RE =
  /(?:^|[\s=<>'"([{,:])((?:~[\\/]|(?:\.\.[\\/])|\$HOME[\\/]|\$\{HOME\}[\\/]|[A-Za-z]:[\\/]|\/(?:etc|Users|home|var|tmp|opt|usr|bin|sbin|root|Volumes|mnt|media|proc|sys|dev|private|Library|System|Applications|srv|run|boot|lib|lib64|nix)(?:\/|$))[^\s'"`<>|;&)\]},]*)/g

const EVAL_WRITE_NON_OPEN_RE =
  /(?:\.|\b)(?:write_text|write_bytes|writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|unlink(?:Sync)?|remove|rmdir(?:Sync)?|rm(?:Sync)?|rmtree|rename(?:Sync)?|replace|chmod(?:Sync)?|chown(?:Sync)?|truncate(?:Sync)?|mkdir(?:Sync)?|makedirs|copyfile|copyFile(?:Sync)?|copy2?|move)\s*\(/

const EVAL_WRITE_HINT_RE =
  /(?:\bopen\s*\(|(?:\.|\b)(?:write_text|write_bytes|writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|unlink(?:Sync)?|remove|rmdir(?:Sync)?|rm(?:Sync)?|rmtree|rename(?:Sync)?|replace|chmod(?:Sync)?|chown(?:Sync)?|truncate(?:Sync)?|mkdir(?:Sync)?|makedirs|copyfile|copyFile(?:Sync)?|copy2?|move)\s*\()/

const READ_ONLY_RESULT_RE =
  /(?:\.read(?:_text|_bytes|lines|line)?\s*\(|\breadFile(?:Sync)?\s*\(|\bstat(?:Sync)?\s*\(|\bexists(?:Sync)?\s*\()/

const REGEX_START_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'typeof',
  'void',
  'delete',
  'in',
  'of',
  'new',
  'yield',
  'await',
  'else',
  'do'
])
const REGEX_START_PUNCT = new Set([
  '=',
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '!',
  '?',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
  '\n'
])
const PYTHON_PREFIX_RE = /^(?:[rR][bBfF]?|[bBfF][rR]?|[uU])$/
const MAX_SCAN_DEPTH = 16

function skipLineComment(code: string, start: number): number {
  const nl = code.indexOf('\n', start)
  return nl === -1 ? code.length : nl + 1
}

function skipBlockComment(code: string, start: number): number {
  const end = code.indexOf('*/', start + 2)
  return end === -1 ? code.length : end + 2
}

function canStartJsRegexLiteral(code: string, slashIndex: number): boolean {
  let prev = slashIndex - 1
  while (prev >= 0 && (code[prev] === ' ' || code[prev] === '\t' || code[prev] === '\r')) {
    prev -= 1
  }
  if (prev < 0) return true
  const ch = code[prev]
  if (REGEX_START_PUNCT.has(ch)) return true
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let start = prev
    while (start > 0 && /[A-Za-z0-9_$]/.test(code[start - 1])) start -= 1
    return REGEX_START_KEYWORDS.has(code.slice(start, prev + 1))
  }
  return false
}

function trySkipJsRegexLiteral(code: string, start: number): number {
  if (!canStartJsRegexLiteral(code, start)) return -1
  let i = start + 1
  let inCharClass = false
  while (i < code.length) {
    const ch = code[i]
    if (ch === '\n' || ch === '\r') return -1
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '[') {
      inCharClass = true
    } else if (ch === ']') {
      inCharClass = false
    } else if (ch === '/' && !inCharClass) {
      let end = i + 1
      while (end < code.length && /[a-z]/i.test(code[end])) end += 1
      return end
    }
    i += 1
  }
  return -1
}

function detectPythonStringPrefix(
  code: string,
  quoteIndex: number,
  quote: string
): { isRaw: boolean; isFString: boolean } {
  if (quote === '`') return { isRaw: false, isFString: false }
  let start = quoteIndex
  while (start > 0 && quoteIndex - start < 2 && /[A-Za-z]/.test(code[start - 1])) {
    start -= 1
  }
  if (start === quoteIndex) return { isRaw: false, isFString: false }
  if (start > 0 && /[A-Za-z0-9_$]/.test(code[start - 1])) {
    return { isRaw: false, isFString: false }
  }
  const prefix = code.slice(start, quoteIndex)
  if (!PYTHON_PREFIX_RE.test(prefix)) return { isRaw: false, isFString: false }
  return { isRaw: /[rR]/.test(prefix), isFString: /[fF]/.test(prefix) }
}

function decodeStringEscape(next: string, quote: string, isRaw: boolean): string {
  if (isRaw) return next === quote ? quote : `\\${next}`
  if (next === quote || next === '\\' || next === "'" || next === '"' || next === '`') return next
  if (next === 'n') return '\n'
  if (next === 'r') return '\r'
  if (next === 't') return '\t'
  // Preserve unrecognized escapes (e.g. `\.`, `\U`, `\s`, `\o`) matching Python literal semantics.
  return `\\${next}`
}

function skipNestedQuotedInExpr(code: string, start: number, quote: string): number {
  let i = start + 1
  while (i < code.length) {
    if (code[i] === '\\') {
      i += 2
      continue
    }
    if (code[i] === quote) return i + 1
    i += 1
  }
  return code.length
}

function extractBalancedBraceExpr(
  code: string,
  openBraceIndex: number
): { expr: string; nextIndex: number } {
  let i = openBraceIndex + 1
  let depth = 1
  while (i < code.length && depth > 0) {
    const ch = code[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipNestedQuotedInExpr(code, i, ch)
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') depth -= 1
    i += 1
  }
  const exprEnd = depth === 0 ? i - 1 : i
  return { expr: code.slice(openBraceIndex + 1, exprEnd), nextIndex: i }
}

function tryReadInterpolation(
  code: string,
  index: number,
  quote: string,
  isFString: boolean
): { text: string; expr?: string; nextIndex: number } | undefined {
  const ch = code[index]
  if (quote === '`' && ch === '$' && code[index + 1] === '{') {
    const { expr, nextIndex } = extractBalancedBraceExpr(code, index + 1)
    return { text: `\${${expr}}`, expr, nextIndex }
  }
  if (!isFString || ch !== '{') return undefined
  if (code[index + 1] === '{') return { text: '{', nextIndex: index + 2 }
  const { expr, nextIndex } = extractBalancedBraceExpr(code, index)
  return { text: `{${expr}}`, expr, nextIndex }
}

function readStringLiteral(
  code: string,
  start: number,
  quote: string,
  options: { readonly triple: boolean; readonly isRaw: boolean; readonly isFString: boolean }
): { content: string; expressions: string[]; nextIndex: number } {
  const { triple, isRaw, isFString } = options
  const delim = triple ? quote.repeat(3) : quote
  let i = start + delim.length
  let out = ''
  const expressions: string[] = []
  while (i < code.length) {
    if (triple ? code.startsWith(delim, i) : code[i] === quote) {
      return { content: out, expressions, nextIndex: i + delim.length }
    }
    const ch = code[i]
    if (ch === '\\' && i + 1 < code.length) {
      out += decodeStringEscape(code[i + 1], quote, isRaw)
      i += 2
      continue
    }
    const interp = tryReadInterpolation(code, i, quote, isFString)
    if (interp) {
      if (interp.expr !== undefined) expressions.push(interp.expr)
      out += interp.text
      i = interp.nextIndex
      continue
    }
    if (ch === '\n' && !triple && quote !== '`') {
      return { content: out, expressions, nextIndex: i + 1 }
    }
    out += ch
    i += 1
  }
  return { content: out, expressions, nextIndex: code.length }
}

function trySkipCommentOrRegex(code: string, index: number): number {
  const ch = code[index]
  if (ch === '/' && code[index + 1] === '/') return skipLineComment(code, index + 2)
  if (ch === '/' && code[index + 1] === '*') return skipBlockComment(code, index)
  if (ch === '#' && (index === 0 || /\s/.test(code[index - 1]))) {
    return skipLineComment(code, index + 1)
  }
  return ch === '/' ? trySkipJsRegexLiteral(code, index) : -1
}

function scanEvalLiterals(code: string, out: string[], depth: number): void {
  if (depth > MAX_SCAN_DEPTH) return
  let i = 0
  while (i < code.length) {
    const skipped = trySkipCommentOrRegex(code, i)
    if (skipped > i) {
      i = skipped
      continue
    }
    const ch = code[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const triple = ch !== '`' && code[i + 1] === ch && code[i + 2] === ch
      const prefix = detectPythonStringPrefix(code, i, ch)
      const parsed = readStringLiteral(code, i, ch, { triple, ...prefix })
      out.push(parsed.content)
      for (const expr of parsed.expressions) {
        scanEvalLiterals(expr, out, depth + 1)
      }
      i = parsed.nextIndex
      continue
    }
    i += 1
  }
}

/**
 * Linear-time lexical extractor for Python and JS string literals (skipping comments and JS
 * regex literals, preserving Python raw-string backslashes, and recursing into f-string /
 * template-literal interpolation expressions).
 */
export function extractEvalStringLiterals(code: string): string[] {
  const literals: string[] = []
  scanEvalLiterals(code, literals, 0)
  return literals
}

function collectExtraTopLevelSegments(knownRoots?: readonly string[]): ReadonlySet<string> {
  const segments = new Set<string>()
  for (const root of knownRoots ?? []) {
    if (!root || !root.startsWith('/')) continue
    const first = root.split('/')[1]
    if (first) segments.add(first)
  }
  const home = homedir()
  if (home.startsWith('/')) {
    const first = home.split('/')[1]
    if (first) segments.add(first)
  }
  return segments
}

function looksLikeEvalPosixPath(value: string, extraTopSegments: ReadonlySet<string>): boolean {
  if (value.length < 2 || !value.startsWith('/')) return false
  if (value.startsWith('//') || SHELL_DEVICE_RE.test(value)) return false
  if (/[<>?\n\r#]/.test(value)) return false
  if (KNOWN_POSIX_ROOT_RE.test(value)) return true
  const firstSegment = value.split('/')[1]
  return Boolean(firstSegment && extraTopSegments.has(firstSegment))
}

function normalizeCandidateFromLiteral(
  raw: string,
  extraTopSegments: ReadonlySet<string>
): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0')) return undefined
  if (trimmed.startsWith('file:///')) {
    const filePath = trimmed.slice('file://'.length)
    return looksLikeEvalPosixPath(filePath, extraTopSegments) ? filePath : undefined
  }
  if (URL_SCHEME_RE.test(trimmed) || NON_FILE_SCHEME_RE.test(trimmed)) return undefined
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return trimmed
  if (trimmed === '..' || trimmed.startsWith('../') || trimmed.startsWith('..\\')) return trimmed
  if (WINDOWS_ABS_RE.test(trimmed)) return trimmed
  if (looksLikeEvalPosixPath(trimmed, extraTopSegments)) return trimmed
  return undefined
}

function pushUnique(target: string[], seen: Set<string>, value: string): void {
  if (!value || seen.has(value)) return
  seen.add(value)
  target.push(value)
}

function extractHomeInterpolations(literal: string, out: string[], seen: Set<string>): void {
  HOME_INTERPOLATION_RE.lastIndex = 0
  for (const match of literal.matchAll(HOME_INTERPOLATION_RE)) {
    const suffix = match[1]
    if (suffix) pushUnique(out, seen, `~${suffix}`)
  }
}

function normalizeEmbeddedToken(
  token: string,
  extraTopSegments: ReadonlySet<string>
): string | undefined {
  if (token.startsWith('$HOME/') || token.startsWith('$HOME\\')) {
    return `~/${token.slice('$HOME/'.length)}`
  }
  if (token.startsWith('${HOME}/') || token.startsWith('${HOME}\\')) {
    return `~/${token.slice('${HOME}/'.length)}`
  }
  if (
    token.startsWith('~/') ||
    token.startsWith('~\\') ||
    token.startsWith('../') ||
    token.startsWith('..\\') ||
    WINDOWS_ABS_RE.test(token) ||
    looksLikeEvalPosixPath(token, extraTopSegments)
  ) {
    return token
  }
  return undefined
}

function extractEmbeddedPathTokens(
  literal: string,
  extraTopSegments: ReadonlySet<string>,
  out: string[],
  seen: Set<string>
): void {
  if (URL_SCHEME_RE.test(literal.trim())) return
  EMBEDDED_PATH_TOKEN_RE.lastIndex = 0
  for (const match of literal.matchAll(EMBEDDED_PATH_TOKEN_RE)) {
    const token = match[1]
    if (!token) continue
    const normalized = normalizeEmbeddedToken(token, extraTopSegments)
    if (normalized) pushUnique(out, seen, normalized)
  }
}

function extractHomeBuilderEntries(
  code: string,
  literals: readonly string[],
  out: string[],
  seen: Set<string>
): void {
  if (!HOME_BUILDER_CODE_RE.test(code)) return
  for (const literal of literals) {
    const cleaned = literal.trim().replace(/^[\\/]+/, '')
    if (!cleaned) continue
    const firstSegment = cleaned.split(/[\\/]/)[0]
    if (PROTECTED_HOME_ENTRY_SET.has(firstSegment)) {
      pushUnique(out, seen, `~/${cleaned}`)
    }
  }
}

/** Extract filesystem path references from `eval` source code (Python / JS). */
export function extractEvalPathCandidates(code: string, knownRoots?: readonly string[]): string[] {
  const literals = extractEvalStringLiterals(code)
  const extraTopSegments = collectExtraTopLevelSegments(knownRoots)
  const paths: string[] = []
  const seen = new Set<string>()
  for (const literal of literals) {
    extractHomeInterpolations(literal, paths, seen)
    const direct = normalizeCandidateFromLiteral(literal, extraTopSegments)
    if (direct) {
      pushUnique(paths, seen, direct)
      continue
    }
    if (literal.includes('/') || literal.includes('\\')) {
      extractEmbeddedPathTokens(literal, extraTopSegments, paths, seen)
    }
  }
  extractHomeBuilderEntries(code, literals, paths, seen)
  return paths
}

function expandHomeForEval(candidate: string): string {
  if (candidate === '~') return homedir()
  if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    return join(homedir(), candidate.slice(2))
  }
  return candidate
}

function isProtectedLexicalHomePath(candidate: string): boolean {
  const normalized = candidate.replace(/\\/g, '/')
  if (PROTECTED_HOME_PATH_RE.test(normalized)) return true
  if (normalized.startsWith('~/')) {
    const clean = posix.normalize(normalized.slice(2))
    const first = clean.split('/')[0]
    if (PROTECTED_HOME_ENTRY_SET.has(first)) return true
  }
  return false
}

function statementReferencesPath(statement: string, candidate: string): boolean {
  if (statement.includes(candidate)) return true
  const slashNorm = candidate.replace(/\\/g, '/')
  if (slashNorm !== candidate && statement.includes(slashNorm)) return true
  const backslashNorm = candidate.replace(/\//g, '\\')
  return backslashNorm !== candidate && statement.includes(backslashNorm)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const EVAL_READ_HINT_RE =
  /\b(?:open|read_text|read_bytes|readFile(?:Sync)?|createReadStream|readlink(?:Sync)?|copyfile|copy2?|copyFile(?:Sync)?|load_source|getlines)\s*\(/

const METHOD_WRITE_NAMES = new Set([
  'write_text',
  'write_bytes',
  'unlink',
  'rmdir',
  'rename',
  'replace',
  'chmod',
  'mkdir'
])
const SINGLE_TARGET_WRITE_NAMES = new Set([
  'writeFile',
  'writeFileSync',
  'appendFile',
  'appendFileSync',
  'createWriteStream',
  'unlink',
  'unlinkSync',
  'remove',
  'rmdir',
  'rmdirSync',
  'rm',
  'rmSync',
  'rmtree',
  'chmod',
  'chmodSync',
  'chown',
  'chownSync',
  'truncate',
  'truncateSync',
  'mkdir',
  'mkdirSync',
  'makedirs'
])
const EITHER_ARG_WRITE_NAMES = new Set(['rename', 'renameSync', 'replace', 'move'])
const COPY_DEST_WRITE_NAMES = new Set(['copyfile', 'copyFile', 'copyFileSync', 'copy', 'copy2'])
const METHOD_READ_NAMES = new Set(['read_text', 'read_bytes', 'open'])
const CALL_READ_NAMES = new Set([
  'open',
  'readFile',
  'readFileSync',
  'createReadStream',
  'readlink',
  'readlinkSync',
  'copyfile',
  'copy',
  'copy2',
  'copyFile',
  'copyFileSync',
  'load_source',
  'getlines'
])
const CALL_IDENT_RE = /\b([A-Za-z_]\w*)\s*\(/g
const WRITABLE_MODE_LITERAL_RE = /['"][^'"]*[wax+]/

interface ParsedEvalCall {
  readonly fnName: string
  readonly receiver: string
  readonly args: readonly string[]
  readonly fullArgs: string
}

function advanceEvalQuote(
  text: string,
  index: number,
  quote: "'" | '"' | null
): {
  quote: "'" | '"' | null
  nextIndex: number
} {
  const ch = text[index]
  if (quote !== null) {
    if (ch === '\\') return { quote, nextIndex: index + 1 }
    if (ch === quote) return { quote: null, nextIndex: index }
    return { quote, nextIndex: index }
  }
  if (ch === "'" || ch === '"') return { quote: ch, nextIndex: index }
  return { quote: null, nextIndex: index }
}

function splitEvalStatements(code: string): string[] {
  const statements: string[] = []
  let start = 0
  let depth = 0
  let quote: "'" | '"' | null = null
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    const nextQ = advanceEvalQuote(code, i, quote)
    quote = nextQ.quote
    i = nextQ.nextIndex
    if (quote !== null) continue
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth--
    else if ((ch === '\n' || ch === ';') && depth === 0) {
      const part = code.slice(start, i).trim()
      if (part) statements.push(part)
      start = i + 1
    }
  }
  const tail = code.slice(start).trim()
  if (tail) statements.push(tail)
  return statements
}

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 1
  let quote: "'" | '"' | null = null
  for (let i = openIndex + 1; i < text.length; i++) {
    const ch = text[i]
    const nextQ = advanceEvalQuote(text, i, quote)
    quote = nextQ.quote
    i = nextQ.nextIndex
    if (quote !== null) continue
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return text.length
}

function splitCallArgs(argText: string): string[] {
  const args: string[] = []
  let start = 0
  let depth = 0
  let quote: "'" | '"' | null = null
  for (let i = 0; i < argText.length; i++) {
    const ch = argText[i]
    const nextQ = advanceEvalQuote(argText, i, quote)
    quote = nextQ.quote
    i = nextQ.nextIndex
    if (quote !== null) continue
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth--
    else if (ch === ',' && depth === 0) {
      args.push(argText.slice(start, i).trim())
      start = i + 1
    }
  }
  const last = argText.slice(start).trim()
  if (last) args.push(last)
  return args
}

function stepReceiverChar(
  statement: string,
  index: number,
  state: { depth: number; quote: "'" | '"' | null }
): boolean {
  const ch = statement[index]!
  if (state.quote !== null) {
    if (ch === state.quote && statement[index - 1] !== '\\') state.quote = null
    return true
  }
  if (ch === "'" || ch === '"') {
    state.quote = ch
    return true
  }
  if (ch === ')' || ch === ']') {
    state.depth++
    return true
  }
  if (ch === '(' || ch === '[') {
    if (state.depth === 0) return false
    state.depth--
    return true
  }
  return state.depth > 0 || /[A-Za-z0-9_$.]/.test(ch)
}

function extractReceiverBeforeDot(statement: string, dotIndex: number): string {
  let i = dotIndex - 1
  while (i >= 0 && /\s/.test(statement[i]!)) i--
  const end = i + 1
  const state: { depth: number; quote: "'" | '"' | null } = { depth: 0, quote: null }
  for (; i >= 0; i--) {
    if (!stepReceiverChar(statement, i, state)) break
  }
  return statement.slice(i + 1, end).trim()
}

function parseEvalCalls(statement: string): ParsedEvalCall[] {
  const calls: ParsedEvalCall[] = []
  for (const match of statement.matchAll(CALL_IDENT_RE)) {
    const fnName = match[1]!
    const matchStart = match.index ?? 0
    const openIndex = statement.indexOf('(', matchStart + fnName.length)
    if (openIndex < 0) continue
    const closeIndex = findMatchingParen(statement, openIndex)
    const fullArgs = statement.slice(openIndex + 1, closeIndex)
    let prev = matchStart - 1
    while (prev >= 0 && /\s/.test(statement[prev]!)) prev--
    const receiver =
      prev >= 0 && statement[prev] === '.' ? extractReceiverBeforeDot(statement, prev) : ''
    calls.push({ fnName, receiver, args: splitCallArgs(fullArgs), fullArgs })
  }
  return calls
}

function isKeywordArg(arg: string): boolean {
  return /^[A-Za-z_]\w*\s*=/.test(arg)
}

function keywordArgValue(args: readonly string[], key: string): string | undefined {
  const re = new RegExp(`^${key}\\s*=\\s*(.+)$`, 's')
  for (const arg of args) {
    const m = re.exec(arg)
    if (m?.[1]) return m[1].trim()
  }
  return undefined
}

function openCallIsWritable(args: readonly string[], isMethod: boolean): boolean {
  const modeKwarg = keywordArgValue(args, 'mode')
  if (modeKwarg !== undefined) return WRITABLE_MODE_LITERAL_RE.test(modeKwarg)
  const modeIndex = isMethod ? 0 : 1
  const modePositional = args[modeIndex]
  return Boolean(
    modePositional && !isKeywordArg(modePositional) && WRITABLE_MODE_LITERAL_RE.test(modePositional)
  )
}

function openCallMutatesTarget(
  call: ParsedEvalCall,
  matchesTarget: (expr: string) => boolean
): boolean {
  if (call.receiver && openCallIsWritable(call.args, true) && matchesTarget(call.receiver)) {
    return true
  }
  const targetArg = keywordArgValue(call.args, 'file') ?? call.args[0]
  return Boolean(targetArg && openCallIsWritable(call.args, false) && matchesTarget(targetArg))
}

function callMutatesTarget(
  call: ParsedEvalCall,
  matchesTarget: (expr: string) => boolean
): boolean {
  const { fnName, receiver, args, fullArgs } = call
  if (receiver && METHOD_WRITE_NAMES.has(fnName) && matchesTarget(receiver)) return true
  if (fnName === 'open') return openCallMutatesTarget(call, matchesTarget)
  if (COPY_DEST_WRITE_NAMES.has(fnName)) {
    const destArg = keywordArgValue(args, 'dst') ?? args[1]
    return Boolean(destArg && matchesTarget(destArg))
  }
  if (EITHER_ARG_WRITE_NAMES.has(fnName)) return matchesTarget(fullArgs)
  return SINGLE_TARGET_WRITE_NAMES.has(fnName) && Boolean(args[0] && matchesTarget(args[0]))
}

function callReadsTarget(call: ParsedEvalCall, matchesTarget: (expr: string) => boolean): boolean {
  const { fnName, receiver, fullArgs } = call
  if (receiver && METHOD_READ_NAMES.has(fnName) && matchesTarget(receiver)) return true
  if (CALL_READ_NAMES.has(fnName) && matchesTarget(fullArgs)) return true
  return false
}

function hasWordReference(text: string, varName: string): boolean {
  return new RegExp(`\\b${escapeRegExp(varName)}\\b`).test(text)
}

function assignedPathVariable(stmt: string): string | undefined {
  if (READ_ONLY_RESULT_RE.test(stmt)) return undefined
  return /^(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=/.exec(stmt)?.[1]
}

function buildTargetMatcher(
  candidate: string,
  pathVars: ReadonlySet<string>
): (expr: string) => boolean {
  return (expr: string): boolean => {
    if (statementReferencesPath(expr, candidate)) return true
    for (const varName of pathVars) {
      if (hasWordReference(expr, varName)) return true
    }
    return false
  }
}

function trackAssignedPathAlias(
  stmt: string,
  matchesTarget: (expr: string) => boolean,
  pathVars: Set<string>
): void {
  const assigned = assignedPathVariable(stmt)
  if (!assigned) return
  const eqIndex = stmt.indexOf('=')
  if (eqIndex < 0) return
  const rhs = stmt.slice(eqIndex + 1)
  if (matchesTarget(rhs)) pathVars.add(assigned)
}

/**
 * Target-scoped static check for whether `eval` code reads/copies `candidate` as a file
 * (rather than executing it via `subprocess`/`spawn`), preventing data reads of `$PATH` bins.
 */
export function evalReadsPath(code: string, candidate: string): boolean {
  if (!EVAL_READ_HINT_RE.test(code)) return false
  const pathVars = new Set<string>()
  const matchesTarget = buildTargetMatcher(candidate, pathVars)
  for (const stmt of splitEvalStatements(code)) {
    if (!matchesTarget(stmt)) continue
    for (const call of parseEvalCalls(stmt)) {
      if (callReadsTarget(call, matchesTarget)) return true
    }
    trackAssignedPathAlias(stmt, matchesTarget, pathVars)
  }
  return false
}

/**
 * Target-scoped static check for whether `eval` code mutates `candidate` (directly, across
 * multi-line calls, or via transitive path variables), avoiding false positives when copying
 * from a read-only shared reference into the workspace.
 */
export function evalMutatesPath(code: string, candidate: string): boolean {
  if (!EVAL_WRITE_HINT_RE.test(code)) return false
  const pathVars = new Set<string>()
  const matchesTarget = buildTargetMatcher(candidate, pathVars)
  for (const stmt of splitEvalStatements(code)) {
    if (!matchesTarget(stmt)) continue
    for (const call of parseEvalCalls(stmt)) {
      if (callMutatesTarget(call, matchesTarget)) return true
    }
    trackAssignedPathAlias(stmt, matchesTarget, pathVars)
  }
  return false
}

/**
 * Returns the first protected-home path referenced by `eval` (`input.cwd` or `input.code`),
 * exempting explicitly allowed read-only managed-runtime / shared-reference paths under `~/.phi`.
 */
export function protectedEvalHomeTarget(input: {
  readonly code?: string
  readonly requestedCwd?: string
  readonly projectCwd?: string
  readonly knownRoots?: readonly string[]
  readonly isProtectedHomePath: (resolvedCandidate: string) => boolean
  readonly isAllowedPhiSubpath?: (candidate: string, isRequestedCwd: boolean) => boolean
}): string | undefined {
  const candidates: Array<{ path: string; isCwd: boolean }> = []
  if (input.requestedCwd) candidates.push({ path: input.requestedCwd, isCwd: true })
  if (input.code) {
    for (const path of extractEvalPathCandidates(input.code, input.knownRoots)) {
      candidates.push({ path, isCwd: false })
    }
  }

  for (const { path: candidate, isCwd } of candidates) {
    if (input.isAllowedPhiSubpath?.(candidate, isCwd)) continue
    if (isProtectedLexicalHomePath(candidate)) return candidate
    try {
      const resolved = input.projectCwd
        ? resolve(input.projectCwd, expandHomeForEval(candidate))
        : resolve(expandHomeForEval(candidate))
      if (input.isProtectedHomePath(resolved)) return candidate
    } catch {
      // Fall through on unresolvable syntax.
    }
  }
  return undefined
}

/** Best-effort static check for whether `eval` code contains filesystem mutation calls. */
export function evalCodeLooksMutating(code: string): boolean {
  if (EVAL_WRITE_NON_OPEN_RE.test(code)) return true
  if (!/\bopen\s*\(/.test(code)) return false
  for (const stmt of splitEvalStatements(code)) {
    for (const call of parseEvalCalls(stmt)) {
      if (call.fnName === 'open' && openCallIsWritable(call.args, Boolean(call.receiver))) {
        return true
      }
    }
  }
  return false
}

export function evalInputCode(input: Record<string, unknown>): string | undefined {
  if (typeof input.code === 'string') return input.code
  return typeof input.source === 'string' ? input.source : undefined
}

export function evaluateEvalProtectedHome(input: {
  readonly record: Record<string, unknown>
  readonly cwd?: string
  readonly knownRoots?: readonly string[]
  readonly isProtectedHomePath: (resolvedCandidate: string) => boolean
  readonly isAllowedPhiSubpath: (candidate: string) => boolean
  readonly isImmutableReadOnlySubpath?: (candidate: string) => boolean
}): { allowed: true } | { allowed: false; reason: string; approvable: false; outsidePath: string } {
  const code = evalInputCode(input.record)
  const requestedCwd = typeof input.record.cwd === 'string' ? input.record.cwd : undefined
  const candidates: Array<{ path: string; isCwd: boolean }> = []
  if (requestedCwd) candidates.push({ path: requestedCwd, isCwd: true })
  if (code) {
    for (const path of extractEvalPathCandidates(code, input.knownRoots)) {
      candidates.push({ path, isCwd: false })
    }
  }
  if (input.isImmutableReadOnlySubpath) {
    for (const { path, isCwd } of candidates) {
      if (
        input.isImmutableReadOnlySubpath(path) &&
        (isCwd || (code && evalMutatesPath(code, path)))
      ) {
        return {
          allowed: false,
          reason: `The eval code would mutate immutable runtime, installed package, or shared reference path ${path}.`,
          approvable: false,
          outsidePath: path
        }
      }
    }
  }
  const target = protectedEvalHomeTarget({
    code,
    requestedCwd,
    projectCwd: input.cwd,
    knownRoots: input.knownRoots,
    isProtectedHomePath: input.isProtectedHomePath,
    isAllowedPhiSubpath: (candidate, isCwd) => {
      if (isCwd) return false
      if (!input.isAllowedPhiSubpath(candidate)) return false
      return !code || !evalMutatesPath(code, candidate)
    }
  })
  if (!target) return { allowed: true }
  return {
    allowed: false,
    reason: `The eval code references protected home path ${target}. Phi never lets code access shell profiles, credentials or tool configuration in the home directory; ask the user to handle this path themselves.`,
    approvable: false,
    outsidePath: target
  }
}

export function evaluateEvalPathsBoundary<TDecision>(input: {
  readonly record: Record<string, unknown>
  readonly knownRoots?: readonly string[]
  readonly checkCwd: (requestedCwd: string) => TDecision | undefined
  readonly isSharedReference: (path: string) => boolean
  readonly denySharedReference: (path: string) => TDecision
  readonly outsideReason: (path: string) => string | undefined
  readonly isExtraWriteAllowed: (path: string) => boolean
  readonly isReadOnlyRuntimeOrSystem: (path: string) => boolean
  readonly isReadOnlyExecutable?: (path: string) => boolean
  readonly denyOutside: (reason: string, path: string) => TDecision
  readonly allow: TDecision
}): TDecision {
  if (typeof input.record.cwd === 'string') {
    const cwdDecision = input.checkCwd(input.record.cwd)
    if (cwdDecision) return cwdDecision
  }
  const code = evalInputCode(input.record)
  if (!code) return input.allow
  for (const path of extractEvalPathCandidates(code, input.knownRoots)) {
    const mutatesThisPath = evalMutatesPath(code, path)
    if (input.isSharedReference(path)) {
      if (mutatesThisPath) return input.denySharedReference(path)
      continue
    }
    const reason = input.outsideReason(path)
    if (!reason) continue
    if (input.isExtraWriteAllowed(path)) continue
    if (!mutatesThisPath && input.isReadOnlyRuntimeOrSystem(path)) continue
    if (
      !mutatesThisPath &&
      !evalReadsPath(code, path) &&
      input.isReadOnlyExecutable?.(path) === true
    ) {
      continue
    }
    return input.denyOutside(reason, path)
  }
  return input.allow
}
