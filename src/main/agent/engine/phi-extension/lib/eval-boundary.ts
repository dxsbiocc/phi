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

const EVAL_WRITE_HINT_RE =
  /(?:\bopen\s*\([^)]*,\s*['"][^'"]*[wax+]|(?:\.|\b)(?:write_text|write_bytes|writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|unlink(?:Sync)?|remove|rmdir(?:Sync)?|rm(?:Sync)?|rmtree|rename(?:Sync)?|replace|chmod(?:Sync)?|chown(?:Sync)?|truncate(?:Sync)?|mkdir(?:Sync)?|makedirs|copyfile|copy2?|move)\s*\()/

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

function statementMutatesVariable(statement: string, varName: string): boolean {
  const escaped = escapeRegExp(varName)
  const methodWrite = new RegExp(
    `\\b${escaped}\\.(?:write_text|write_bytes|unlink|rmdir|rename|replace|chmod|mkdir)\\s*\\(`
  )
  if (methodWrite.test(statement)) return true
  const callWrite = new RegExp(
    `(?:\\bopen\\s*\\(\\s*${escaped}\\b[^)]*,\\s*['"][^'"]*[wax+]|\\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|unlink(?:Sync)?|remove|rmdir(?:Sync)?|rm(?:Sync)?|rmtree|rename(?:Sync)?|replace|chmod(?:Sync)?|chown(?:Sync)?|truncate(?:Sync)?|mkdir(?:Sync)?|makedirs)\\s*\\(\\s*${escaped}\\b)`
  )
  return callWrite.test(statement)
}

/**
 * Target-scoped static check for whether `eval` code mutates `candidate` (directly in the same
 * statement or via a path variable assigned from `candidate`), avoiding false positives when a
 * script reads `candidate` in one statement and writes an unrelated in-project file in another.
 */
function assignedPathVariable(stmt: string): string | undefined {
  if (READ_ONLY_RESULT_RE.test(stmt)) return undefined
  return /^(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=/.exec(stmt)?.[1]
}

const EVAL_READ_HINT_RE =
  /\b(?:open|read_text|read_bytes|readFile(?:Sync)?|createReadStream|readlink(?:Sync)?|copyfile|copy2?|copyFile(?:Sync)?|load_source|getlines)\s*\(/

function statementReadsVariable(statement: string, varName: string): boolean {
  const escaped = escapeRegExp(varName)
  const methodRead = new RegExp(`\\b${escaped}\\.(?:read_text|read_bytes|open)\\s*\\(`)
  if (methodRead.test(statement)) return true
  const callRead = new RegExp(
    `\\b(?:open|readFile(?:Sync)?|createReadStream|copyfile|copy2?|copyFile(?:Sync)?)\\s*\\(\\s*${escaped}\\b`
  )
  return callRead.test(statement)
}

/**
 * Target-scoped static check for whether `eval` code reads/copies `candidate` as a file
 * (rather than executing it via `subprocess`/`spawn`), preventing data reads of `$PATH` bins.
 */
export function evalReadsPath(code: string, candidate: string): boolean {
  if (!EVAL_READ_HINT_RE.test(code)) return false
  const statements = code
    .split(/[\n;]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  const pathVars = new Set<string>()
  for (const stmt of statements) {
    if (statementReferencesPath(stmt, candidate)) {
      if (EVAL_READ_HINT_RE.test(stmt)) return true
      const assigned = assignedPathVariable(stmt)
      if (assigned) pathVars.add(assigned)
      continue
    }
    for (const varName of pathVars) {
      if (statementReadsVariable(stmt, varName)) return true
    }
  }
  return false
}

export function evalMutatesPath(code: string, candidate: string): boolean {
  if (!EVAL_WRITE_HINT_RE.test(code)) return false
  const statements = code
    .split(/[\n;]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  const pathVars = new Set<string>()
  for (const stmt of statements) {
    if (statementReferencesPath(stmt, candidate)) {
      if (EVAL_WRITE_HINT_RE.test(stmt)) return true
      const assigned = assignedPathVariable(stmt)
      if (assigned) pathVars.add(assigned)
      continue
    }
    for (const varName of pathVars) {
      if (statementMutatesVariable(stmt, varName)) return true
    }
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
  return EVAL_WRITE_HINT_RE.test(code)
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
          reason: `The eval code would mutate immutable runtime or shared reference path ${path}.`,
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
