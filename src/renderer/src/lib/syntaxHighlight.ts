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

const MAX_CACHEABLE_LINE_LENGTH = 512
const MAX_LINE_CACHE_ENTRIES = 2048
const LINE_TOKEN_CACHE = new Map<string, SyntaxToken[]>()
const EMPTY_LINE_TOKENS: SyntaxToken[] = [{ kind: 'plain', value: ' ' }]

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

function isScriptPunctuation(code: number): boolean {
  return (
    code === 40 || // (
    code === 41 || // )
    code === 91 || // [
    code === 93 || // ]
    code === 123 || // {
    code === 125 || // }
    code === 46 || // .
    code === 44 || // ,
    code === 59 // ;
  )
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

function readQuotedString(line: string, start: number, quote: string): number {
  let index = start + 1
  while (index < line.length) {
    if (line.charCodeAt(index) === 92) {
      index += 2
      continue
    }
    if (line[index] === quote) return index + 1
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
  let index = 0
  const wordPattern = scriptWordPattern(language)
  const supportsBlockComment =
    language === 'typescript' ||
    language === 'javascript' ||
    language === 'rust' ||
    language === 'css'

  while (index < line.length) {
    const code = line.charCodeAt(index)
    const char = line[index]!

    // Batch contiguous horizontal whitespace in one slice without regex calls
    if (code === 32 || code === 9) {
      let end = index + 1
      while (end < line.length) {
        const next = line.charCodeAt(end)
        if (next !== 32 && next !== 9) break
        end += 1
      }
      pushToken(tokens, 'plain', line.slice(index, end))
      index = end
      continue
    }

    if (startsLineComment(line, index, language)) {
      pushToken(tokens, 'comment', line.slice(index))
      break
    }

    if (supportsBlockComment && code === 47 && line.charCodeAt(index + 1) === 42) {
      const end = line.indexOf('*/', index + 2)
      const nextIndex = end === -1 ? line.length : end + 2
      pushToken(tokens, 'comment', line.slice(index, nextIndex))
      index = nextIndex
      continue
    }

    if (code === 34 || code === 39 || code === 96) {
      const nextIndex = readQuotedString(line, index, char)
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

    const operatorValue = matchSticky(OPERATOR_STICKY_RE, line, index)
    if (operatorValue) {
      pushToken(tokens, 'operator', operatorValue)
      index += operatorValue.length
      continue
    }

    if (isScriptPunctuation(code)) {
      pushToken(tokens, 'punctuation', char)
      index += 1
      continue
    }

    pushToken(tokens, 'plain', char)
    index += 1
  }

  return tokens
}

function tokenizeJsonLine(line: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = []
  let index = 0

  while (index < line.length) {
    const code = line.charCodeAt(index)
    const char = line[index]!

    if (code === 32 || code === 9) {
      let end = index + 1
      while (end < line.length) {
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

      const nextIndex = readQuotedString(line, index, char)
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
      pushToken(tokens, 'punctuation', char)
    } else {
      pushToken(tokens, 'plain', char)
    }
    index += 1
  }

  return tokens
}

function tokenizeKeyValueLine(line: string, language: SyntaxLanguage): SyntaxToken[] {
  const commentIndex = line.indexOf('#')
  const source = commentIndex >= 0 ? line.slice(0, commentIndex) : line
  const comment = commentIndex >= 0 ? line.slice(commentIndex) : ''
  const separatorMatch = source.match(/^(\s*[^:=#]+?)(\s*[:=]\s*)(.*)$/)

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
  if (/^\s*\/\*/.test(line)) return [{ kind: 'comment', value: line }]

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

  const selectorMatch = line.match(/^(\s*[^{}]+)([{}])(\s*)$/)
  if (selectorMatch) {
    return [
      { kind: 'function', value: selectorMatch[1]! },
      { kind: 'punctuation', value: selectorMatch[2]! },
      { kind: 'plain', value: selectorMatch[3]! }
    ]
  }

  return tokenizeScriptLine(line, 'css')
}

function tokenizeMarkdownLine(line: string): SyntaxToken[] {
  const headingMatch = line.match(/^(\s{0,3}#{1,6})(\s+.*)$/)
  if (headingMatch) {
    return [
      { kind: 'keyword', value: headingMatch[1]! },
      { kind: 'plain', value: headingMatch[2]! }
    ]
  }

  const listMatch = line.match(/^(\s*)([-*+]|\d+\.)(\s+.*)$/)
  if (listMatch) {
    return [
      { kind: 'plain', value: listMatch[1]! },
      { kind: 'operator', value: listMatch[2]! },
      { kind: 'plain', value: listMatch[3]! }
    ]
  }

  const fenceMatch = line.match(/^(\s*`{3,}|~~~)(.*)$/)
  if (fenceMatch) {
    return [
      { kind: 'operator', value: fenceMatch[1]! },
      { kind: 'type', value: fenceMatch[2]! }
    ]
  }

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

  return [{ kind: 'plain', value: line }]
}

export function languageForPath(path: string): SyntaxLanguage {
  const name = path.split(/[\\/]/).pop()?.toLowerCase() ?? path.toLowerCase()
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : ''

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

  const cacheKey = `${language}\0${line}`
  const cached = LINE_TOKEN_CACHE.get(cacheKey)
  if (cached) {
    LINE_TOKEN_CACHE.delete(cacheKey)
    LINE_TOKEN_CACHE.set(cacheKey, cached)
    return cached
  }

  const tokens = tokenizeLineUncached(line, language)
  if (LINE_TOKEN_CACHE.size >= MAX_LINE_CACHE_ENTRIES) {
    const oldestKey = LINE_TOKEN_CACHE.keys().next().value
    if (oldestKey !== undefined) {
      LINE_TOKEN_CACHE.delete(oldestKey)
    }
  }
  LINE_TOKEN_CACHE.set(cacheKey, tokens)
  return tokens
}
