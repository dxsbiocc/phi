export type SyntaxLanguage =
  | 'css'
  | 'javascript'
  | 'json'
  | 'markdown'
  | 'python'
  | 'r'
  | 'rust'
  | 'shell'
  | 'toml'
  | 'typescript'
  | 'yaml'
  | 'plain'

export type SyntaxTokenKind =
  | 'boolean'
  | 'comment'
  | 'function'
  | 'keyword'
  | 'number'
  | 'operator'
  | 'plain'
  | 'property'
  | 'punctuation'
  | 'string'
  | 'type'

export type SyntaxToken = {
  kind: SyntaxTokenKind
  value: string
}

const SCRIPT_KEYWORDS = new Set([
  'abstract',
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'constructor',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'finally',
  'for',
  'from',
  'function',
  'get',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'new',
  'of',
  'private',
  'protected',
  'public',
  'readonly',
  'return',
  'set',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'try',
  'type',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield'
])

const SCRIPT_TYPES = new Set([
  'Array',
  'Boolean',
  'Error',
  'Map',
  'Number',
  'Object',
  'Promise',
  'Record',
  'Set',
  'String',
  'React',
  'unknown',
  'never',
  'string',
  'number',
  'boolean',
  'object',
  'undefined'
])

const PYTHON_KEYWORDS = new Set([
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield'
])

const R_KEYWORDS = new Set([
  'break',
  'else',
  'FALSE',
  'for',
  'function',
  'if',
  'in',
  'Inf',
  'NA',
  'NaN',
  'next',
  'NULL',
  'repeat',
  'return',
  'TRUE',
  'while'
])

const SHELL_KEYWORDS = new Set([
  'case',
  'do',
  'done',
  'elif',
  'else',
  'esac',
  'export',
  'fi',
  'for',
  'function',
  'if',
  'in',
  'local',
  'readonly',
  'return',
  'select',
  'set',
  'shift',
  'then',
  'until',
  'while'
])

const RUST_KEYWORDS = new Set([
  'as',
  'async',
  'await',
  'break',
  'const',
  'continue',
  'crate',
  'dyn',
  'else',
  'enum',
  'extern',
  'fn',
  'for',
  'if',
  'impl',
  'in',
  'let',
  'loop',
  'match',
  'mod',
  'move',
  'mut',
  'pub',
  'ref',
  'return',
  'self',
  'Self',
  'static',
  'struct',
  'super',
  'trait',
  'type',
  'unsafe',
  'use',
  'where',
  'while'
])

const RUST_TYPES = new Set([
  'Box',
  'Option',
  'Result',
  'String',
  'Vec',
  'bool',
  'char',
  'f32',
  'f64',
  'i8',
  'i16',
  'i32',
  'i64',
  'i128',
  'isize',
  'str',
  'u8',
  'u16',
  'u32',
  'u64',
  'u128',
  'usize'
])

const TOML_KEYWORDS = new Set(['true', 'false'])
const JSON_KEYWORDS = new Set(['true', 'false', 'null'])

const SCRIPT_WORD_STICKY_RE = /[A-Za-z_$][\w$]*/y
const PYTHON_WORD_STICKY_RE = /[A-Za-z_]\w*/y
const R_WORD_STICKY_RE = /[A-Za-z.][\w.]*/y
const SHELL_WORD_STICKY_RE = /[A-Za-z_$][\w$.-]*/y
const NUMBER_STICKY_RE = /-?(?:0x[\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/y
const NUMBER_PREFIX_RE = /^-?(?:0x[\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/
const OPERATOR_STICKY_RE =
  /(?:=>|->|<-|\|>|:::|::|==={0,1}|!==?|<=|>=|\+\+|--|\|\||&&|[+\-*/%=&|!<>~^$@?:]+)/y
const JSON_PROPERTY_STICKY_RE = /"(?:[^"\\]|\\.)*"\s*:/y
const JSON_WORD_STICKY_RE = /[A-Za-z]+/y

/**
 * 128-entry ASCII bitmask table eliminating futile sticky-RegExp `.exec()` invocations
 * on punctuation (`(`, `)`, `[`, `]`, `{`, `}`, `,`, `;`, `.`) and operators.
 */
const FLAG_WORD_START = 1 // [A-Za-z_$]
const FLAG_OPERATOR_START = 2 // [+\-*/%=&|!<>~^$@?:]
const FLAG_SCRIPT_PUNCT = 4 // ()[]{}. , ;

const ASCII_CLASS_TABLE = (() => {
  const table = new Uint8Array(128)
  for (let c = 65; c <= 90; c += 1) table[c] |= FLAG_WORD_START
  for (let c = 97; c <= 122; c += 1) table[c] |= FLAG_WORD_START
  table[95] |= FLAG_WORD_START // _
  table[36] |= FLAG_WORD_START | FLAG_OPERATOR_START // $
  for (const ch of '+-*/%=&|!<>~^@?:') {
    table[ch.charCodeAt(0)] |= FLAG_OPERATOR_START
  }
  for (const ch of '()[]{}.,;') {
    table[ch.charCodeAt(0)] |= FLAG_SCRIPT_PUNCT
  }
  return table
})()

interface LanguageCacheBucket {
  hot: Map<string, SyntaxToken[]>
  warm: Map<string, SyntaxToken[]>
}

const MAX_CACHEABLE_LINE_LENGTH = 512
const MAX_HOT_LINES_PER_LANG = 1024
const EMPTY_LINE_TOKENS: SyntaxToken[] = [{ kind: 'plain', value: ' ' }]

function createBucket(): LanguageCacheBucket {
  return { hot: new Map(), warm: new Map() }
}

/**
 * Per-language two-generation token cache:
 * - Zero `${language}\0${line}` composite key string allocations on lookup.
 * - Zero `Map.delete` + `Map.set` hash-table churn on hot hits.
 */
const LINE_CACHE_BY_LANGUAGE: Record<SyntaxLanguage, LanguageCacheBucket> = {
  css: createBucket(),
  javascript: createBucket(),
  json: createBucket(),
  markdown: createBucket(),
  python: createBucket(),
  r: createBucket(),
  rust: createBucket(),
  shell: createBucket(),
  toml: createBucket(),
  typescript: createBucket(),
  yaml: createBucket(),
  plain: createBucket()
}

function matchSticky(pattern: RegExp, line: string, index: number): string | null {
  pattern.lastIndex = index
  const match = pattern.exec(line)
  return match ? match[0] : null
}

function hasCallParenAhead(line: string, from: number): boolean {
  let i = from
  while (i < line.length) {
    const code = line.charCodeAt(i)
    if (code === 40) return true // '('
    if (code === 32 || code === 9 || (code >= 10 && code <= 13) || code === 160) {
      i += 1
      continue
    }
    if (code > 127 && /^\s$/.test(line[i]!)) {
      i += 1
      continue
    }
    return false
  }
  return false
}

function isJsonPunctuation(code: number): boolean {
  return (
    code === 123 || // {
    code === 125 || // }
    code === 91 || // [
    code === 93 || // ]
    code === 44 || // ,
    code === 58 // :
  )
}

function pushToken(tokens: SyntaxToken[], kind: SyntaxTokenKind, value: string): void {
  if (!value) return
  const previous = tokens[tokens.length - 1]
  if (previous?.kind === kind) {
    previous.value += value
    return
  }
  tokens.push({ kind, value })
}

function readQuotedString(line: string, start: number, quoteCode: number): number {
  let index = start + 1
  while (index < line.length) {
    const c = line.charCodeAt(index)
    if (c === 92 /* \ */) {
      index += 2
      continue
    }
    if (c === quoteCode) return index + 1
    index += 1
  }
  return line.length
}

function startsLineComment(line: string, index: number, language: SyntaxLanguage): boolean {
  if (language === 'typescript' || language === 'javascript' || language === 'rust') {
    return line.charCodeAt(index) === 47 && line.charCodeAt(index + 1) === 47
  }
  if (language === 'python' || language === 'r' || language === 'shell') {
    return line.charCodeAt(index) === 35
  }
  return false
}

function keywordKind(word: string, language: SyntaxLanguage): SyntaxTokenKind | null {
  if (language === 'typescript' || language === 'javascript') {
    if (word === 'true' || word === 'false') return 'boolean'
    if (word === 'null' || word === 'undefined') return 'type'
    if (SCRIPT_KEYWORDS.has(word)) return 'keyword'
    if (SCRIPT_TYPES.has(word)) return 'type'
    return null
  }

  if (language === 'python') {
    if (word === 'True' || word === 'False') return 'boolean'
    if (word === 'None') return 'type'
    if (PYTHON_KEYWORDS.has(word)) return 'keyword'
    return null
  }

  if (language === 'r') {
    if (word === 'TRUE' || word === 'FALSE') return 'boolean'
    if (word === 'NULL' || word === 'NA' || word === 'NaN' || word === 'Inf') return 'type'
    if (R_KEYWORDS.has(word)) return 'keyword'
    return null
  }

  if (language === 'shell') {
    if (SHELL_KEYWORDS.has(word)) return 'keyword'
    return null
  }

  if (language === 'rust') {
    if (word === 'true' || word === 'false') return 'boolean'
    if (RUST_KEYWORDS.has(word)) return 'keyword'
    if (RUST_TYPES.has(word)) return 'type'
    return null
  }

  return null
}

function scriptWordPattern(language: SyntaxLanguage): RegExp {
  if (language === 'python') return PYTHON_WORD_STICKY_RE
  if (language === 'r') return R_WORD_STICKY_RE
  if (language === 'shell') return SHELL_WORD_STICKY_RE
  return SCRIPT_WORD_STICKY_RE
}

function isScriptMemberToken(line: string, index: number, language: SyntaxLanguage): boolean {
  if (index <= 0) return false
  if (
    language === 'python' ||
    language === 'typescript' ||
    language === 'javascript' ||
    language === 'rust'
  ) {
    return line.charCodeAt(index - 1) === 46 // '.'
  }
  if (language === 'r') {
    const prev = line.charCodeAt(index - 1)
    if (prev === 36 || prev === 64) return true // '$' or '@'
    return index >= 2 && prev === 58 && line.charCodeAt(index - 2) === 58 // '::' or ':::'
  }
  return false
}

function tokenizeScriptLine(line: string, language: SyntaxLanguage): SyntaxToken[] {
  const tokens: SyntaxToken[] = []
  const len = line.length
  let index = 0
  const wordPattern = scriptWordPattern(language)
  const isR = language === 'r'
  const supportsBlockComment =
    language === 'typescript' ||
    language === 'javascript' ||
    language === 'rust' ||
    language === 'css'

  while (index < len) {
    const code = line.charCodeAt(index)

    // Batch contiguous horizontal whitespace in one slice without regex calls
    if (code === 32 || code === 9) {
      let end = index + 1
      while (end < len) {
        const next = line.charCodeAt(end)
        if (next !== 32 && next !== 9) break
        end += 1
      }
      pushToken(tokens, 'plain', line.slice(index, end))
      index = end
      continue
    }

    if ((code === 47 || code === 35) && startsLineComment(line, index, language)) {
      pushToken(tokens, 'comment', line.slice(index))
      break
    }

    if (supportsBlockComment && code === 47 && line.charCodeAt(index + 1) === 42) {
      const end = line.indexOf('*/', index + 2)
      const nextIndex = end === -1 ? len : end + 2
      pushToken(tokens, 'comment', line.slice(index, nextIndex))
      index = nextIndex
      continue
    }

    if (code === 34 || code === 39 || code === 96) {
      const nextIndex = readQuotedString(line, index, code)
      pushToken(tokens, 'string', line.slice(index, nextIndex))
      index = nextIndex
      continue
    }

    if ((code >= 48 && code <= 57) || code === 45) {
      const numberValue = matchSticky(NUMBER_STICKY_RE, line, index)
      if (numberValue) {
        pushToken(tokens, 'number', numberValue)
        index += numberValue.length
        continue
      }
    }

    const flags = code < 128 ? ASCII_CLASS_TABLE[code]! : 0

    if ((flags & FLAG_WORD_START) !== 0 || (isR && code === 46) /* . */) {
      const word = matchSticky(wordPattern, line, index)
      if (word) {
        const afterWord = index + word.length
        const kind = keywordKind(word, language)
        if (kind) {
          pushToken(tokens, kind, word)
        } else if (isScriptMemberToken(line, index, language)) {
          pushToken(tokens, hasCallParenAhead(line, afterWord) ? 'function' : 'property', word)
        } else if (hasCallParenAhead(line, afterWord)) {
          pushToken(tokens, 'function', word)
        } else {
          pushToken(tokens, 'plain', word)
        }
        index = afterWord
        continue
      }
    }

    if ((flags & FLAG_OPERATOR_START) !== 0) {
      const operatorValue = matchSticky(OPERATOR_STICKY_RE, line, index)
      if (operatorValue) {
        pushToken(tokens, 'operator', operatorValue)
        index += operatorValue.length
        continue
      }
    }

    if ((flags & FLAG_SCRIPT_PUNCT) !== 0) {
      pushToken(tokens, 'punctuation', line[index]!)
      index += 1
      continue
    }

    pushToken(tokens, 'plain', line[index]!)
    index += 1
  }

  return tokens
}

function tokenizeJsonLine(line: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = []
  const len = line.length
  let index = 0

  while (index < len) {
    const code = line.charCodeAt(index)

    if (code === 32 || code === 9) {
      let end = index + 1
      while (end < len) {
        const next = line.charCodeAt(end)
        if (next !== 32 && next !== 9) break
        end += 1
      }
      pushToken(tokens, 'plain', line.slice(index, end))
      index = end
      continue
    }

    if (code === 34) {
      const propertyValue = matchSticky(JSON_PROPERTY_STICKY_RE, line, index)
      if (propertyValue) {
        const propertyEnd = propertyValue.lastIndexOf(':')
        pushToken(tokens, 'property', propertyValue.slice(0, propertyEnd))
        pushToken(tokens, 'punctuation', propertyValue.slice(propertyEnd))
        index += propertyValue.length
        continue
      }

      const nextIndex = readQuotedString(line, index, code)
      pushToken(tokens, 'string', line.slice(index, nextIndex))
      index = nextIndex
      continue
    }

    if ((code >= 48 && code <= 57) || code === 45) {
      const numberValue = matchSticky(NUMBER_STICKY_RE, line, index)
      if (numberValue) {
        pushToken(tokens, 'number', numberValue)
        index += numberValue.length
        continue
      }
    }

    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      const word = matchSticky(JSON_WORD_STICKY_RE, line, index)
      if (word && JSON_KEYWORDS.has(word)) {
        pushToken(tokens, word === 'true' || word === 'false' ? 'boolean' : 'type', word)
        index += word.length
        continue
      }
    }

    if (isJsonPunctuation(code)) {
      pushToken(tokens, 'punctuation', line[index]!)
    } else {
      pushToken(tokens, 'plain', line[index]!)
    }
    index += 1
  }

  return tokens
}

function tokenizeKeyValueLine(line: string, language: SyntaxLanguage): SyntaxToken[] {
  const commentIndex = line.indexOf('#')
  const source = commentIndex >= 0 ? line.slice(0, commentIndex) : line
  const comment = commentIndex >= 0 ? line.slice(commentIndex) : ''
  const hasSep = source.includes(':') || source.includes('=')
  const separatorMatch = hasSep ? source.match(/^(\s*[^:=#]+?)(\s*[:=]\s*)(.*)$/) : null

  if (!separatorMatch) {
    const tokens = tokenizeScriptLine(source, language)
    if (comment) pushToken(tokens, 'comment', comment)
    return tokens
  }

  const [, key, separator, value] = separatorMatch
  const tokens: SyntaxToken[] = []
  pushToken(tokens, 'property', key!)
  pushToken(tokens, 'operator', separator!)
  pushToken(tokens, 'plain', value!)

  const normalized = value!.trim()
  if (TOML_KEYWORDS.has(normalized)) {
    tokens[tokens.length - 1] = { kind: 'boolean', value: value! }
  } else if (normalized.startsWith('"') || normalized.startsWith("'")) {
    tokens[tokens.length - 1] = { kind: 'string', value: value! }
  } else if (NUMBER_PREFIX_RE.test(normalized)) {
    tokens[tokens.length - 1] = { kind: 'number', value: value! }
  }

  if (comment) pushToken(tokens, 'comment', comment)
  return tokens
}

function tokenizeCssLine(line: string): SyntaxToken[] {
  let firstNonWs = 0
  while (
    firstNonWs < line.length &&
    (line.charCodeAt(firstNonWs) === 32 || line.charCodeAt(firstNonWs) === 9)
  ) {
    firstNonWs += 1
  }
  if (line.charCodeAt(firstNonWs) === 47 && line.charCodeAt(firstNonWs + 1) === 42) {
    return [{ kind: 'comment', value: line }]
  }

  if (line.includes(':')) {
    const propertyMatch = line.match(/^(\s*[-\w]+\s*)(:)(.*?)(;?\s*)$/)
    if (propertyMatch) {
      const [, property, separator, value, suffix] = propertyMatch
      return [
        { kind: 'property', value: property! },
        { kind: 'operator', value: separator! },
        ...tokenizeScriptLine(value!, 'css'),
        { kind: 'punctuation', value: suffix! }
      ]
    }
  }

  if (line.includes('{') || line.includes('}')) {
    const selectorMatch = line.match(/^(\s*[^{}]+)([{}])(\s*)$/)
    if (selectorMatch) {
      return [
        { kind: 'function', value: selectorMatch[1]! },
        { kind: 'punctuation', value: selectorMatch[2]! },
        { kind: 'plain', value: selectorMatch[3]! }
      ]
    }
  }

  return tokenizeScriptLine(line, 'css')
}

function tokenizeMarkdownLine(line: string): SyntaxToken[] {
  let p = 0
  while (p < line.length && line.charCodeAt(p) === 32) p += 1
  const leadCode = p < line.length ? line.charCodeAt(p) : 0

  if (p <= 3 && leadCode === 35 /* # */) {
    const headingMatch = line.match(/^(\s{0,3}#{1,6})(\s+.*)$/)
    if (headingMatch) {
      return [
        { kind: 'keyword', value: headingMatch[1]! },
        { kind: 'plain', value: headingMatch[2]! }
      ]
    }
  }

  if (
    leadCode === 45 /* - */ ||
    leadCode === 42 /* * */ ||
    leadCode === 43 /* + */ ||
    (leadCode >= 48 && leadCode <= 57)
  ) {
    const listMatch = line.match(/^(\s*)([-*+]|\d+\.)(\s+.*)$/)
    if (listMatch) {
      return [
        { kind: 'plain', value: listMatch[1]! },
        { kind: 'operator', value: listMatch[2]! },
        { kind: 'plain', value: listMatch[3]! }
      ]
    }
  }

  if (leadCode === 96 /* ` */ || (p === 0 && leadCode === 126) /* ~ */) {
    const fenceMatch = line.match(/^(\s*`{3,}|~~~)(.*)$/)
    if (fenceMatch) {
      return [
        { kind: 'operator', value: fenceMatch[1]! },
        { kind: 'type', value: fenceMatch[2]! }
      ]
    }
  }

  if (line.includes('[') && line.includes('](')) {
    const linkMatch = line.match(/^(.*?)(!?)(\[[^\]]+\])(\([^)]+\))(.*)$/)
    if (linkMatch) {
      return [
        { kind: 'plain', value: linkMatch[1]! },
        { kind: 'operator', value: linkMatch[2]! },
        { kind: 'property', value: linkMatch[3]! },
        { kind: 'string', value: linkMatch[4]! },
        { kind: 'plain', value: linkMatch[5]! }
      ]
    }
  }

  return [{ kind: 'plain', value: line }]
}

export function languageForPath(path: string): SyntaxLanguage {
  const slash = path.lastIndexOf('/')
  const backslash = path.lastIndexOf('\\')
  const cut = slash > backslash ? slash : backslash
  const name = (cut >= 0 ? path.slice(cut + 1) : path).toLowerCase()
  const dotIdx = name.lastIndexOf('.')
  const extension = dotIdx >= 0 ? name.slice(dotIdx + 1) : ''

  if (extension === 'ts' || extension === 'tsx') return 'typescript'
  if (extension === 'js' || extension === 'jsx' || extension === 'mjs' || extension === 'cjs') {
    return 'javascript'
  }
  if (extension === 'py' || name === '.python-version') return 'python'
  if (extension === 'r') return 'r'
  if (extension === 'rs') return 'rust'
  if (extension === 'sh' || extension === 'bash' || extension === 'zsh') return 'shell'
  if (extension === 'json' || extension === 'jsonc') return 'json'
  if (extension === 'yaml' || extension === 'yml') return 'yaml'
  if (extension === 'toml') return 'toml'
  if (extension === 'css' || extension === 'scss' || extension === 'sass') return 'css'
  if (extension === 'md' || extension === 'markdown') return 'markdown'
  if (name === 'dockerfile' || name.endsWith('.dockerfile')) return 'shell'

  return 'plain'
}

function tokenizeLineUncached(line: string, language: SyntaxLanguage): SyntaxToken[] {
  if (language === 'json') return tokenizeJsonLine(line)
  if (language === 'yaml' || language === 'toml') return tokenizeKeyValueLine(line, language)
  if (language === 'css') return tokenizeCssLine(line)
  if (language === 'markdown') return tokenizeMarkdownLine(line)
  if (
    language === 'typescript' ||
    language === 'javascript' ||
    language === 'python' ||
    language === 'r' ||
    language === 'rust' ||
    language === 'shell'
  ) {
    return tokenizeScriptLine(line, language)
  }

  return [{ kind: 'plain', value: line }]
}

export function highlightLine(line: string, language: SyntaxLanguage): SyntaxToken[] {
  if (!line) return EMPTY_LINE_TOKENS
  if (language === 'plain') return [{ kind: 'plain', value: line }]

  if (line.length > MAX_CACHEABLE_LINE_LENGTH) {
    return tokenizeLineUncached(line, language)
  }

  const bucket = LINE_CACHE_BY_LANGUAGE[language]
  const hot = bucket.hot.get(line)
  if (hot !== undefined) return hot

  const warm = bucket.warm.get(line)
  if (warm !== undefined) {
    if (bucket.hot.size >= MAX_HOT_LINES_PER_LANG) {
      bucket.warm = bucket.hot
      bucket.hot = new Map()
    }
    bucket.hot.set(line, warm)
    return warm
  }

  const tokens = tokenizeLineUncached(line, language)
  if (bucket.hot.size >= MAX_HOT_LINES_PER_LANG) {
    bucket.warm = bucket.hot
    bucket.hot = new Map()
  }
  bucket.hot.set(line, tokens)
  return tokens
}

interface BlockCacheBucket {
  hot: Map<string, readonly SyntaxToken[][]>
  warm: Map<string, readonly SyntaxToken[][]>
}

const MAX_CACHEABLE_BLOCK_LENGTH = 65_536
const MAX_HOT_BLOCKS_PER_LANG = 32

function createBlockBucket(): BlockCacheBucket {
  return { hot: new Map(), warm: new Map() }
}

const BLOCK_CACHE_BY_LANGUAGE: Record<SyntaxLanguage, BlockCacheBucket> = {
  css: createBlockBucket(),
  javascript: createBlockBucket(),
  json: createBlockBucket(),
  markdown: createBlockBucket(),
  python: createBlockBucket(),
  r: createBlockBucket(),
  rust: createBlockBucket(),
  shell: createBlockBucket(),
  toml: createBlockBucket(),
  typescript: createBlockBucket(),
  yaml: createBlockBucket(),
  plain: createBlockBucket()
}

/**
 * Highlights an entire multi-line code block or diff hunk in one cached lookup,
 * eliminating per-render `code.split('\n')` + $L$ map lookups across re-renders.
 */
export function highlightCodeBlock(
  code: string,
  language: SyntaxLanguage
): readonly SyntaxToken[][] {
  if (!code) return [EMPTY_LINE_TOKENS]
  if (code.length <= MAX_CACHEABLE_BLOCK_LENGTH) {
    const bucket = BLOCK_CACHE_BY_LANGUAGE[language]
    const hot = bucket.hot.get(code)
    if (hot !== undefined) return hot
    const warm = bucket.warm.get(code)
    if (warm !== undefined) {
      if (bucket.hot.size >= MAX_HOT_BLOCKS_PER_LANG) {
        bucket.warm = bucket.hot
        bucket.hot = new Map()
      }
      bucket.hot.set(code, warm)
      return warm
    }
    const lines = code.split('\n')
    const result = new Array<SyntaxToken[]>(lines.length)
    for (let i = 0; i < lines.length; i += 1) {
      result[i] = highlightLine(lines[i]!, language)
    }
    if (bucket.hot.size >= MAX_HOT_BLOCKS_PER_LANG) {
      bucket.warm = bucket.hot
      bucket.hot = new Map()
    }
    bucket.hot.set(code, result)
    return result
  }

  const lines = code.split('\n')
  const result = new Array<SyntaxToken[]>(lines.length)
  for (let i = 0; i < lines.length; i += 1) {
    result[i] = highlightLine(lines[i]!, language)
  }
  return result
}
