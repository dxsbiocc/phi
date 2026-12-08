import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import type { PhiExtensionHost } from '../host'
import { isRecord } from '../lib/common'
import { rewriteBoundBashInput, type EnvironmentBinding } from '../lib/environment'

export const PHI_OWNER_SESSION_ENV = 'PHI_OWNER_SESSION_ID'
export const PHI_OWNER_AGENT_RUN_ENV = 'PHI_OWNER_AGENT_RUN_ID'

export interface ProcessOwnershipOwner {
  sessionId: string
  agentRunId?: string
}

export interface ProcessOwnershipExtensionOptions {
  /**
   * Optional live or static environment binding. OMP's `ExtensionRunner.emitToolCall`
   * passes every handler the original input and keeps the last returned `{ input }`,
   * so composing an active binding here guarantees bash calls keep both environment
   * isolation and process ownership tags.
   */
  environmentBinding?: PhiExtensionHost | EnvironmentBinding
  /**
   * Optional extra environment variables (for example ScientificAudit's isolated
   * scratch directory env when no managed environment binding is active) composed
   * into the same returned `{ input }` so OMP's `emitToolCall` never overwrites them.
   */
  extraEnv?: Readonly<Record<string, string>>
}

interface NormalizedOwner {
  sessionId: string
  agentRunId?: string
}

const STANDALONE_EVAL_MAGIC = /^%(?:load|pip|bun|environment)(?:[ \t]+|$)/
const PYTHON_FUTURE_IMPORT = /^from[ \t]+__future__[ \t]+import(?=[ \t(])/
const PYTHON_TRIPLE_QUOTE = /^(?:[rRuU]{1,2})?("""|''')/
const JS_USE_STRICT_LINE =
  /^(?:'use strict'|"use strict")[ \t]*(?:;[ \t]*)?(?:\/\/[^\r\n]*)?(?:\r?\n|$)/
const JS_USE_STRICT_INLINE = /^(?:'use strict'|"use strict")[ \t]*;[ \t]*/

function isSafeOwnerToken(value: string): boolean {
  if (value.length === 0) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) return false
    if (/\s/.test(value[index]!)) return false
  }
  return true
}

function normalizeOwner(owner: ProcessOwnershipOwner): NormalizedOwner {
  if (typeof owner.sessionId !== 'string' || !isSafeOwnerToken(owner.sessionId)) {
    throw new Error(
      'process ownership requires a non-empty single-line sessionId without whitespace'
    )
  }
  if (owner.agentRunId !== undefined) {
    if (typeof owner.agentRunId !== 'string' || !isSafeOwnerToken(owner.agentRunId)) {
      throw new Error(
        'process ownership agentRunId must be a non-empty single-line token without whitespace'
      )
    }
    return { sessionId: owner.sessionId, agentRunId: owner.agentRunId }
  }
  return { sessionId: owner.sessionId }
}

function posixShellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

function powershellQuote(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'"
}

const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

function validExtraEnvEntries(
  extraEnv?: Readonly<Record<string, string>>
): Array<[string, string]> {
  if (!extraEnv) return []
  const entries: Array<[string, string]> = []
  for (const [key, value] of Object.entries(extraEnv)) {
    if (!SAFE_ENV_KEY.test(key) || typeof value !== 'string') continue
    if (key.startsWith('PHI_OWNER_')) continue
    entries.push([key, value])
  }
  return entries
}

function withOwnedEnvRecord(
  input: Record<string, unknown>,
  owner: NormalizedOwner,
  extraEnv?: Readonly<Record<string, string>>
): Record<string, unknown> {
  if (!isRecord(input.env)) return input
  const env: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input.env)) {
    if (key.startsWith('PHI_OWNER_')) continue
    env[key] = value
  }
  for (const [key, value] of validExtraEnvEntries(extraEnv)) {
    env[key] = value
  }
  env[PHI_OWNER_SESSION_ENV] = owner.sessionId
  if (owner.agentRunId !== undefined) {
    env[PHI_OWNER_AGENT_RUN_ENV] = owner.agentRunId
  }
  return { ...input, env }
}

export function rewriteBashWithOwnership(
  input: unknown,
  owner: ProcessOwnershipOwner,
  extraEnv?: Readonly<Record<string, string>>
): Record<string, unknown> | undefined {
  const normalized = normalizeOwner(owner)
  if (!isRecord(input) || typeof input.command !== 'string') return undefined
  const headerLines = [
    ...validExtraEnvEntries(extraEnv).map(
      ([key, value]) => `export ${key}=${posixShellQuote(value)}`
    ),
    `export ${PHI_OWNER_SESSION_ENV}=${posixShellQuote(normalized.sessionId)}`,
    normalized.agentRunId !== undefined
      ? `export ${PHI_OWNER_AGENT_RUN_ENV}=${posixShellQuote(normalized.agentRunId)}`
      : `unset ${PHI_OWNER_AGENT_RUN_ENV}`
  ]
  const base = withOwnedEnvRecord(input, normalized, extraEnv)
  return {
    ...base,
    command: `${headerLines.join('\n')}\n${input.command}`
  }
}

export function rewritePowershellWithOwnership(
  input: unknown,
  owner: ProcessOwnershipOwner,
  extraEnv?: Readonly<Record<string, string>>
): Record<string, unknown> | undefined {
  const normalized = normalizeOwner(owner)
  if (!isRecord(input) || typeof input.command !== 'string') return undefined
  const headerLines = [
    ...validExtraEnvEntries(extraEnv).map(
      ([key, value]) => `$env:${key} = ${powershellQuote(value)}`
    ),
    `$env:${PHI_OWNER_SESSION_ENV} = ${powershellQuote(normalized.sessionId)}`,
    normalized.agentRunId !== undefined
      ? `$env:${PHI_OWNER_AGENT_RUN_ENV} = ${powershellQuote(normalized.agentRunId)}`
      : `Remove-Item Env:${PHI_OWNER_AGENT_RUN_ENV} -ErrorAction SilentlyContinue`
  ]
  const base = withOwnedEnvRecord(input, normalized, extraEnv)
  return {
    ...base,
    command: `${headerLines.join('\n')}\n${input.command}`
  }
}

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
      return skipLineTailIfEmpty(code, pos + delimiter.length)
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
      return skipLineTailIfEmpty(code, pos + 1)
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
    else if (ch === '\r' || ch === '\n') {
      pos += ch === '\r' && code[pos + 1] === '\n' ? 2 : 1
      if (parenDepth === 0) return pos
      continue
    }
    pos += 1
  }
  return pos
}

function findPythonHeaderInsertionOffset(code: string): number {
  let pos = code.startsWith('\uFEFF') ? 1 : 0
  pos = skipPythonBlankAndCommentLines(code, pos)

  const afterTripleDoc = scanPythonTripleQuotedDocstring(code, pos)
  if (afterTripleDoc !== undefined) {
    pos = afterTripleDoc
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

function findJsHeaderInsertionOffset(code: string): number {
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

function insertHeaderAt(code: string, offset: number, header: string): string {
  const prefix = code.slice(0, offset)
  const suffix = code.slice(offset)
  if (prefix.length > 0 && !prefix.endsWith('\n')) {
    return `${prefix}\n${header}${suffix}`
  }
  return `${prefix}${header}${suffix}`
}

function buildPythonOwnershipHeader(owner: NormalizedOwner): string {
  const lines = [
    'import os as __phi_owner_os',
    `__phi_owner_os.environ[${JSON.stringify(PHI_OWNER_SESSION_ENV)}] = ${JSON.stringify(owner.sessionId)}`,
    owner.agentRunId !== undefined
      ? `__phi_owner_os.environ[${JSON.stringify(PHI_OWNER_AGENT_RUN_ENV)}] = ${JSON.stringify(owner.agentRunId)}`
      : `__phi_owner_os.environ.pop(${JSON.stringify(PHI_OWNER_AGENT_RUN_ENV)}, None)`
  ]
  return `${lines.join('\n')}\n`
}

function buildJsOwnershipHeader(owner: NormalizedOwner): string {
  const runStatement =
    owner.agentRunId !== undefined
      ? `process.env.${PHI_OWNER_AGENT_RUN_ENV} = ${JSON.stringify(owner.agentRunId)};`
      : `delete process.env.${PHI_OWNER_AGENT_RUN_ENV};`
  return `if (typeof process !== 'undefined' && process.env) { process.env.${PHI_OWNER_SESSION_ENV} = ${JSON.stringify(owner.sessionId)}; ${runStatement} }\n`
}

export function rewriteEvalWithOwnership(
  input: unknown,
  owner: ProcessOwnershipOwner
): Record<string, unknown> | undefined {
  const normalized = normalizeOwner(owner)
  if (!isRecord(input) || typeof input.code !== 'string') return undefined
  const language = typeof input.language === 'string' ? input.language.trim().toLowerCase() : 'py'
  const trimmed = input.code.trim()
  if (STANDALONE_EVAL_MAGIC.test(trimmed)) return undefined

  if (language === 'py' || language === 'python') {
    if (trimmed.startsWith('%%')) return undefined
    const offset = findPythonHeaderInsertionOffset(input.code)
    return {
      ...input,
      code: insertHeaderAt(input.code, offset, buildPythonOwnershipHeader(normalized))
    }
  }

  if (
    language === 'js' ||
    language === 'javascript' ||
    language === 'ts' ||
    language === 'typescript'
  ) {
    const offset = findJsHeaderInsertionOffset(input.code)
    return {
      ...input,
      code: insertHeaderAt(input.code, offset, buildJsOwnershipHeader(normalized))
    }
  }

  return undefined
}

function isExtensionHost(value: PhiExtensionHost | EnvironmentBinding): value is PhiExtensionHost {
  return typeof (value as Partial<PhiExtensionHost>).environmentBinding === 'function'
}

function resolveEnvironmentBinding(source: PhiExtensionHost | EnvironmentBinding): {
  binding: EnvironmentBinding | undefined
  hostEnvironment: Readonly<Record<string, string | undefined>> | undefined
} {
  if (isExtensionHost(source)) {
    return {
      binding: source.environmentBinding(),
      hostEnvironment: source.hostEnvironment()
    }
  }
  return {
    binding: source,
    hostEnvironment: source.hostEnv
  }
}

export function createProcessOwnershipExtension(
  owner: ProcessOwnershipOwner,
  options?: ProcessOwnershipExtensionOptions
): ExtensionFactory {
  const normalized = normalizeOwner(owner)
  return (pi) => {
    pi.on('tool_call', (event) => {
      if (event.toolName === 'bash') {
        let baseInput: unknown = event.input
        if (options?.environmentBinding) {
          const { binding, hostEnvironment } = resolveEnvironmentBinding(options.environmentBinding)
          if (binding) {
            baseInput = rewriteBoundBashInput(event.input, binding, hostEnvironment) ?? event.input
          }
        }
        const input = rewriteBashWithOwnership(baseInput, normalized, options?.extraEnv)
        return input ? { input } : undefined
      }
      if (event.toolName === 'powershell') {
        const input = rewritePowershellWithOwnership(event.input, normalized, options?.extraEnv)
        return input ? { input } : undefined
      }
      if (event.toolName === 'eval') {
        const input = rewriteEvalWithOwnership(event.input, normalized)
        return input ? { input } : undefined
      }
      return undefined
    })
  }
}
