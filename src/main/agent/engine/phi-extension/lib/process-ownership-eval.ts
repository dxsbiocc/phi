import {
  PHI_OWNER_AGENT_RUN_ENV,
  PHI_OWNER_SESSION_ENV,
  stripJsOwnershipHeadersAt,
  stripPythonOwnershipHeadersAt
} from './process-ownership-headers'

export type EvalLanguageGroup = 'python' | 'js'

export interface NormalizedEvalOwner {
  sessionId: string
  agentRunId?: string
}

export const STANDALONE_EVAL_MAGIC = /^%(?:load|pip|bun|environment)(?:[ \t]+|$)/
const PYTHON_FUTURE_IMPORT = /^from[ \t]+__future__[ \t]+import(?=[ \t(])/
const PYTHON_TRIPLE_QUOTE = /^(?:[rRuU]{1,2})?("""|''')/
const JS_USE_STRICT_LINE =
  /^(?:'use strict'|"use strict")[ \t]*(?:;[ \t]*)?(?:\/\/[^\r\n]*)?(?:\r?\n|$)/
const JS_USE_STRICT_INLINE = /^(?:'use strict'|"use strict")[ \t]*;[ \t]*/

function skipPythonBlankAndCommentLines(code: string, start: number): number {
  let pos = start
  while (pos < code.length) {
    const rest = code.slice(pos)
    const match = /^[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/.exec(rest)
    if (!match || match[0].length === 0) break
    pos += match[0].length
  }
  return pos
}

function skipLineTailIfEmpty(code: string, start: number): number | undefined {
  const match = /^[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/.exec(code.slice(start))
  if (!match) return undefined
  return start + match[0].length
}

function skipPythonDocstringTail(code: string, start: number): number | undefined {
  const emptyTail = skipLineTailIfEmpty(code, start)
  if (emptyTail !== undefined) return emptyTail
  const semi = /^[ \t]*;[ \t]*/.exec(code.slice(start))
  if (!semi) return undefined
  const afterSemi = start + semi[0].length
  return skipLineTailIfEmpty(code, afterSemi) ?? afterSemi
}

function scanPythonTripleQuotedDocstring(code: string, start: number): number | undefined {
  const open = PYTHON_TRIPLE_QUOTE.exec(code.slice(start))
  if (!open) return undefined
  const delimiter = open[1]!
  let pos = start + open[0].length
  while (pos < code.length) {
    if (code[pos] === '\\') {
      pos += 2
      continue
    }
    if (code.startsWith(delimiter, pos)) {
      return skipPythonDocstringTail(code, pos + delimiter.length)
    }
    pos += 1
  }
  return undefined
}

function scanPythonSingleLineString(code: string, start: number): number | undefined {
  const open = /^(?:[rRuU]{1,2})?(["'])/.exec(code.slice(start))
  if (!open) return undefined
  const quote = open[1]!
  let pos = start + open[0].length
  while (pos < code.length) {
    const ch = code[pos]
    if (ch === '\r' || ch === '\n') return undefined
    if (ch === '\\') {
      pos += 2
      continue
    }
    if (ch === quote) {
      return skipPythonDocstringTail(code, pos + 1)
    }
    pos += 1
  }
  return undefined
}

function lineContinuationWidth(code: string, pos: number): number {
  if (code[pos] !== '\\') return 0
  if (code[pos + 1] === '\n') return 2
  if (code[pos + 1] === '\r' && code[pos + 2] === '\n') return 3
  return 0
}

function scanPythonFutureImport(code: string, start: number): number | undefined {
  if (!PYTHON_FUTURE_IMPORT.test(code.slice(start))) return undefined
  let pos = start
  let parenDepth = 0
  while (pos < code.length) {
    const ch = code[pos]
    if (ch === '#') {
      const nl = code.indexOf('\n', pos)
      pos = nl === -1 ? code.length : nl
      continue
    }
    const contWidth = lineContinuationWidth(code, pos)
    if (contWidth > 0) {
      pos += contWidth
      continue
    }
    if (ch === '(') parenDepth += 1
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1
    else if (ch === ';' && parenDepth === 0) {
      pos += 1
      while (pos < code.length && (code[pos] === ' ' || code[pos] === '\t')) pos += 1
      const next = code[pos]
      if (next === undefined || next === '#' || next === '\r' || next === '\n') {
        return skipLineTailIfEmpty(code, pos) ?? pos
      }
      return pos
    } else if (ch === '\r' || ch === '\n') {
      pos += ch === '\r' && code[pos + 1] === '\n' ? 2 : 1
      if (parenDepth === 0) return pos
      continue
    }
    pos += 1
  }
  return pos
}

export function findPythonHeaderInsertionOffset(code: string): number {
  let pos = code.startsWith('\uFEFF') ? 1 : 0
  pos = skipPythonBlankAndCommentLines(code, pos)

  const afterTripleDoc = scanPythonTripleQuotedDocstring(code, pos)
  if (afterTripleDoc !== undefined) {
    if (skipPythonBlankAndCommentLines(code, afterTripleDoc) < code.length) {
      pos = afterTripleDoc
    }
  } else {
    // Only treat a single-line string literal as a module docstring when followed
    // by a `from __future__ import`; otherwise leave it untouched so a REPL cell
    // containing a bare string expression still returns that string value.
    const afterSingleDoc = scanPythonSingleLineString(code, pos)
    if (afterSingleDoc !== undefined) {
      const peek = skipPythonBlankAndCommentLines(code, afterSingleDoc)
      if (PYTHON_FUTURE_IMPORT.test(code.slice(peek))) {
        pos = afterSingleDoc
      }
    }
  }

  while (pos < code.length) {
    const next = skipPythonBlankAndCommentLines(code, pos)
    const afterFuture = scanPythonFutureImport(code, next)
    if (afterFuture === undefined) {
      pos = next
      break
    }
    pos = afterFuture
  }
  return pos
}

function skipJsTrivia(code: string, start: number): number {
  let pos = start
  while (pos < code.length) {
    const ch = code[pos]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      pos += 1
      continue
    }
    if (ch === '/' && code[pos + 1] === '/') {
      pos += 2
      while (pos < code.length && code[pos] !== '\n') pos += 1
      continue
    }
    if (ch === '/' && code[pos + 1] === '*') {
      const end = code.indexOf('*/', pos + 2)
      if (end === -1) return code.length
      pos = end + 2
      continue
    }
    break
  }
  return pos
}

export function findJsHeaderInsertionOffset(code: string): number {
  let pos = code.startsWith('\uFEFF') ? 1 : 0
  if (code.startsWith('#!', pos)) {
    const nl = code.indexOf('\n', pos)
    pos = nl === -1 ? code.length : nl + 1
  }
  pos = skipJsTrivia(code, pos)
  const rest = code.slice(pos)
  const strictLine = JS_USE_STRICT_LINE.exec(rest)
  if (strictLine) return pos + strictLine[0].length
  const strictInline = JS_USE_STRICT_INLINE.exec(rest)
  if (strictInline) return pos + strictInline[0].length
  return pos
}

export function insertEvalHeaderAt(code: string, offset: number, header: string): string {
  const prefix = code.slice(0, offset)
  const suffix = code.slice(offset)
  if (prefix.length > 0 && !prefix.endsWith('\n')) {
    return `${prefix}\n${header}${suffix}`
  }
  return `${prefix}${header}${suffix}`
}

export function buildPythonOwnershipHeader(owner: NormalizedEvalOwner): string {
  const lines = [
    'import os as __phi_owner_os',
    `__phi_owner_os.environ[${JSON.stringify(PHI_OWNER_SESSION_ENV)}] = ${JSON.stringify(owner.sessionId)}`,
    owner.agentRunId !== undefined
      ? `__phi_owner_os.environ[${JSON.stringify(PHI_OWNER_AGENT_RUN_ENV)}] = ${JSON.stringify(owner.agentRunId)}`
      : `__phi_owner_os.environ.pop(${JSON.stringify(PHI_OWNER_AGENT_RUN_ENV)}, None)`
  ]
  return `${lines.join('\n')}\n`
}

export function buildJsOwnershipHeader(owner: NormalizedEvalOwner): string {
  const runStatement =
    owner.agentRunId !== undefined
      ? `process.env.${PHI_OWNER_AGENT_RUN_ENV} = ${JSON.stringify(owner.agentRunId)};`
      : `delete process.env.${PHI_OWNER_AGENT_RUN_ENV};`
  return `if (typeof process !== 'undefined' && process.env) { process.env.${PHI_OWNER_SESSION_ENV} = ${JSON.stringify(owner.sessionId)}; ${runStatement} }\n`
}

export function resolveEvalLanguageGroup(languageField: unknown): EvalLanguageGroup | undefined {
  const language = typeof languageField === 'string' ? languageField.trim().toLowerCase() : 'py'
  if (language === 'py' || language === 'python') return 'python'
  if (
    language === 'js' ||
    language === 'javascript' ||
    language === 'ts' ||
    language === 'typescript'
  ) {
    return 'js'
  }
  return undefined
}

export function stripEvalHeadersStatelessly(
  code: string,
  languageGroup: EvalLanguageGroup
): string {
  const initialOffset =
    languageGroup === 'python'
      ? findPythonHeaderInsertionOffset(code)
      : findJsHeaderInsertionOffset(code)
  return languageGroup === 'python'
    ? stripPythonOwnershipHeadersAt(code, initialOffset)
    : stripJsOwnershipHeadersAt(code, initialOffset)
}
