import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import type { PhiExtensionHost } from '../host'
import { isRecord } from '../lib/common'
import { rewriteBoundBashInput, type EnvironmentBinding } from '../lib/environment'
import {
  appendSandboxDenialHint,
  type OsSandboxRuntime,
  type OsSandboxWrapOptions
} from '../lib/os-sandbox'
import {
  PHI_OWNER_AGENT_RUN_ENV,
  PHI_OWNER_SESSION_ENV,
  posixShellQuote,
  powershellQuote,
  stripJsOwnershipHeadersAt,
  stripLeadingBashOwnershipHeaders,
  stripLeadingPowershellOwnershipHeaders,
  stripPythonOwnershipHeadersAt,
  unwrapBoundBashCommand
} from '../lib/process-ownership-headers'

export { PHI_OWNER_AGENT_RUN_ENV, PHI_OWNER_SESSION_ENV }

export interface ProcessOwnershipOwner {
  sessionId: string
  agentRunId?: string
}

export interface ProcessOwnershipExtensionOptions {
  /**
   * Optional live or static environment binding. Composing an active binding
   * here guarantees bash calls keep both environment isolation and process
   * ownership tags without clobbering each other.
   */
  environmentBinding?: PhiExtensionHost | EnvironmentBinding
  /**
   * Optional extra environment variables (for example ScientificAudit's isolated
   * scratch directory env when no managed environment binding is active) composed
   * alongside process ownership tags.
   */
  extraEnv?: Readonly<Record<string, string>>
  /**
   * Optional live resolver returning the session's managed-first shim directory
   * for bash/powershell routing. When `environmentBinding` is also active, the
   * binding's ecosystem takes precedence and `managedShimDir` remains on `PATH`
   * for the non-bound ecosystem so Python expansion never drops R (and vice versa).
   */
  managedShimDir?: () => string | undefined
  /**
   * When false, `PHI_BYPASS_MANAGED_SHIMS=1` inside commands does not disable
   * managed shim PATH injection (§2.2). Defaults to true for legacy callers.
   */
  allowHostBypass?: boolean
  /**
   * Optional pre-compiled OS-level sandbox runtime applied only at execution time
   * (never mutating tool arguments seen by history, approvals, or logs).
   */
  osSandbox?: OsSandboxRuntime
  /**
   * Optional live gate (for example disabling OS sandbox wrapping in `full` permission mode).
   */
  isOsSandboxEnabled?: () => boolean
  /**
   * Optional one-shot per-call override (for example user-approved write to a
   * specific external path or single-call bypass), consumed once per `toolCallId`.
   */
  consumeSandboxOverride?: (toolCallId: string) => OsSandboxWrapOptions | undefined
}

export interface ProcessOwnershipToolSession {
  getToolByName: (name: string) => unknown
}

interface NormalizedOwner {
  sessionId: string
  agentRunId?: string
}

type ShellRewriteKind = 'bash' | 'powershell'
type EvalLanguageGroup = 'python' | 'js'
type OwnershipToolName = 'bash' | 'powershell' | 'eval'

const OWNERSHIP_TOOL_NAMES: readonly OwnershipToolName[] = ['bash', 'powershell', 'eval']

type ExecutionAwareTool = {
  name?: string
  execute: (
    toolCallId: string,
    args: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    context?: unknown
  ) => unknown
}

interface InstalledToolOwnershipState {
  owner: NormalizedOwner
  options: ProcessOwnershipExtensionOptions | undefined
}

interface PreBoundBashSnapshot {
  originalCommand: string
  originalEnv: Record<string, unknown> | undefined
  bindingFingerprint: string
}

interface ShellInjectedOwnershipState {
  kind: ShellRewriteKind
  originalCommand: string
  originalEnv: Record<string, unknown> | undefined
  appliedCommand: string
  appliedEnv: Record<string, unknown> | undefined
  owner: NormalizedOwner
  extraEnv: ReadonlyArray<readonly [string, string]>
  managedShimDir?: string
  preBound?: PreBoundBashSnapshot
}

interface EvalInjectedOwnershipState {
  kind: 'eval'
  language: EvalLanguageGroup
  originalCode: string
  appliedCode: string
  owner: NormalizedOwner
}

type InjectedOwnershipState = ShellInjectedOwnershipState | EvalInjectedOwnershipState

/**
 * Fast-path metadata for objects already rewritten in this process (enabling
 * lossless owner/extraEnv/binding transitions on the same object or after
 * `Object.assign`). When an input is cloned, serialized, or replayed from
 * history (so WeakMap identity does not match), stateless header normalization
 * strips any leading Phi ownership header block so rewrites remain strictly
 * content-idempotent and authoritative.
 */
const directOwnershipState = new WeakMap<object, InjectedOwnershipState>()
const derivedOwnershipState = new WeakMap<object, InjectedOwnershipState>()
const installedToolOwnership = new WeakMap<object, InstalledToolOwnershipState>()

const STANDALONE_EVAL_MAGIC = /^%(?:load|pip|bun|environment)(?:[ \t]+|$)/
const PYTHON_FUTURE_IMPORT = /^from[ \t]+__future__[ \t]+import(?=[ \t(])/
const PYTHON_TRIPLE_QUOTE = /^(?:[rRuU]{1,2})?("""|''')/
const JS_USE_STRICT_LINE =
  /^(?:'use strict'|"use strict")[ \t]*(?:;[ \t]*)?(?:\/\/[^\r\n]*)?(?:\r?\n|$)/
const JS_USE_STRICT_INLINE = /^(?:'use strict'|"use strict")[ \t]*;[ \t]*/
const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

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

function isPhiOwnerEnvKey(key: string): boolean {
  return key.toUpperCase().startsWith('PHI_OWNER_')
}

function validExtraEnvEntries(
  extraEnv?: Readonly<Record<string, string>>
): Array<[string, string]> {
  if (!extraEnv) return []
  return Object.entries(extraEnv).filter(
    ([key, value]) => SAFE_ENV_KEY.test(key) && typeof value === 'string' && !isPhiOwnerEnvKey(key)
  )
}

function snapshotEnvRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? { ...value } : undefined
}

function envMatchesApplied(
  currentEnv: unknown,
  appliedEnv: Record<string, unknown> | undefined
): boolean {
  if (appliedEnv === undefined) return !isRecord(currentEnv)
  if (!isRecord(currentEnv)) return false
  const keys = Object.keys(currentEnv)
  if (keys.length !== Object.keys(appliedEnv).length) return false
  return keys.every(
    (key) => Object.hasOwn(appliedEnv, key) && Object.is(currentEnv[key], appliedEnv[key])
  )
}

function sameOwner(a: NormalizedOwner, b: NormalizedOwner): boolean {
  return a.sessionId === b.sessionId && a.agentRunId === b.agentRunId
}

function sameKeyValueEntries(
  a: ReadonlyArray<readonly [string, string]>,
  b: ReadonlyArray<readonly [string, string]>
): boolean {
  return a.length === b.length && a.every(([k, v], i) => k === b[i]![0] && v === b[i]![1])
}

function fingerprintBoundBash(
  binding: EnvironmentBinding,
  hostEnvironment?: Readonly<Record<string, string | undefined>>,
  extraEntries: ReadonlyArray<readonly [string, string]> = []
): string {
  const hostEnv = hostEnvironment ?? binding.hostEnv ?? process.env
  const variables = Object.entries(binding.variables).sort(([a], [b]) => a.localeCompare(b))
  const sortedExtra = [...extraEntries].sort(([a], [b]) => a.localeCompare(b))
  const hostEnvKeys = Object.keys(hostEnv)
    .filter((key) => SAFE_ENV_KEY.test(key) && !isPhiOwnerEnvKey(key))
    .sort()
  return JSON.stringify([binding.ref, variables, sortedExtra, hostEnvKeys])
}

function findTrackedState<T extends InjectedOwnershipState>(
  input: Record<string, unknown>,
  matches: (state: InjectedOwnershipState) => state is T
): T | undefined {
  const derived = derivedOwnershipState.get(input)
  if (derived && matches(derived)) return derived
  const direct = directOwnershipState.get(input)
  return direct && matches(direct) ? direct : undefined
}

function findTrustedShellState(
  input: Record<string, unknown>,
  kind: ShellRewriteKind,
  command: string
): ShellInjectedOwnershipState | undefined {
  let commandMatch: ShellInjectedOwnershipState | undefined
  for (const candidate of [derivedOwnershipState.get(input), directOwnershipState.get(input)]) {
    if (!candidate || candidate.kind !== kind || candidate.appliedCommand !== command) continue
    if (envMatchesApplied(input.env, candidate.appliedEnv)) return candidate
    commandMatch ??= candidate
  }
  return commandMatch
}

function recordOwnershipState(
  source: Record<string, unknown>,
  result: Record<string, unknown>,
  state: InjectedOwnershipState
): void {
  directOwnershipState.set(result, state)
  derivedOwnershipState.set(source, state)
}

function withOwnedEnvRecord(
  input: Record<string, unknown>,
  owner: NormalizedOwner,
  extraEntries: ReadonlyArray<readonly [string, string]>
): Record<string, unknown> {
  if (!isRecord(input.env)) return input
  const env: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input.env)) {
    if (!isPhiOwnerEnvKey(key)) env[key] = value
  }
  for (const [key, value] of extraEntries) env[key] = value
  env[PHI_OWNER_SESSION_ENV] = owner.sessionId
  if (owner.agentRunId !== undefined) env[PHI_OWNER_AGENT_RUN_ENV] = owner.agentRunId
  return { ...input, env }
}

function buildShellHeaderLines(
  kind: ShellRewriteKind,
  normalized: NormalizedOwner,
  extraEntries: ReadonlyArray<readonly [string, string]>,
  managedShimDir?: string,
  allowHostBypass = true
): string[] {
  if (kind === 'bash') {
    const shimLines = managedShimDir
      ? allowHostBypass
        ? [
            `[ "\${PHI_BYPASS_MANAGED_SHIMS:-0}" = "1" ] || case ":$PATH:" in *:${posixShellQuote(managedShimDir)}:*) ;; *) export PATH=${posixShellQuote(managedShimDir)}:"$PATH" ;; esac`
          ]
        : [
            'unset PHI_BYPASS_MANAGED_SHIMS',
            `case ":$PATH:" in *:${posixShellQuote(managedShimDir)}:*) ;; *) export PATH=${posixShellQuote(managedShimDir)}:"$PATH" ;; esac`
          ]
      : []
    return [
      ...shimLines,
      ...extraEntries.map(([key, value]) => `export ${key}=${posixShellQuote(value)}`),
      `export ${PHI_OWNER_SESSION_ENV}=${posixShellQuote(normalized.sessionId)}`,
      normalized.agentRunId !== undefined
        ? `export ${PHI_OWNER_AGENT_RUN_ENV}=${posixShellQuote(normalized.agentRunId)}`
        : `unset ${PHI_OWNER_AGENT_RUN_ENV}`
    ]
  }
  const psShimLines = managedShimDir
    ? allowHostBypass
      ? [
          `if ($env:PHI_BYPASS_MANAGED_SHIMS -ne '1' -and -not (($env:PATH -split ';') -contains ${powershellQuote(managedShimDir)})) { $env:PATH = ${powershellQuote(`${managedShimDir};`)} + $env:PATH }`
        ]
      : [
          'Remove-Item Env:PHI_BYPASS_MANAGED_SHIMS -ErrorAction SilentlyContinue',
          `if (-not (($env:PATH -split ';') -contains ${powershellQuote(managedShimDir)})) { $env:PATH = ${powershellQuote(`${managedShimDir};`)} + $env:PATH }`
        ]
    : []
  return [
    ...psShimLines,
    ...extraEntries.map(([key, value]) => `$env:${key} = ${powershellQuote(value)}`),
    `$env:${PHI_OWNER_SESSION_ENV} = ${powershellQuote(normalized.sessionId)}`,
    normalized.agentRunId !== undefined
      ? `$env:${PHI_OWNER_AGENT_RUN_ENV} = ${powershellQuote(normalized.agentRunId)}`
      : `Remove-Item Env:${PHI_OWNER_AGENT_RUN_ENV} -ErrorAction SilentlyContinue`
  ]
}

function isReusableShellState(
  trusted: ShellInjectedOwnershipState | undefined,
  envIntact: boolean,
  normalized: NormalizedOwner,
  extraEntries: ReadonlyArray<readonly [string, string]>,
  preBound?: PreBoundBashSnapshot,
  managedShimDir?: string
): boolean {
  if (!trusted || !envIntact) return false
  if (!sameOwner(trusted.owner, normalized)) return false
  if (!sameKeyValueEntries(trusted.extraEnv, extraEntries)) return false
  if (trusted.managedShimDir !== managedShimDir) return false
  return (
    preBound === undefined || trusted.preBound?.bindingFingerprint === preBound.bindingFingerprint
  )
}

function stripShellHeadersStatelessly(
  kind: ShellRewriteKind,
  command: string,
  extraEntries: ReadonlyArray<readonly [string, string]>
): string {
  const extraKeys = extraEntries.length > 0 ? new Set(extraEntries.map(([k]) => k)) : undefined
  return kind === 'bash'
    ? stripLeadingBashOwnershipHeaders(command, extraKeys)
    : stripLeadingPowershellOwnershipHeaders(command, extraKeys)
}

function rewriteShellWithOwnership(
  kind: ShellRewriteKind,
  input: unknown,
  owner: ProcessOwnershipOwner,
  extraEnv?: Readonly<Record<string, string>>,
  preBound?: PreBoundBashSnapshot,
  managedShimDir?: string,
  allowHostBypass = true
): Record<string, unknown> | undefined {
  const normalized = normalizeOwner(owner)
  if (!isRecord(input) || typeof input.command !== 'string') return undefined
  const extraEntries = validExtraEnvEntries(extraEnv)
  const trusted = findTrustedShellState(input, kind, input.command)
  const envIntact = Boolean(trusted && envMatchesApplied(input.env, trusted.appliedEnv))
  if (
    isReusableShellState(trusted, envIntact, normalized, extraEntries, preBound, managedShimDir)
  ) {
    return input
  }

  const originalCommand = trusted
    ? trusted.originalCommand
    : stripShellHeadersStatelessly(kind, input.command, extraEntries)
  const originalEnv = envIntact ? trusted!.originalEnv : snapshotEnvRecord(input.env)
  const sourceForEnv =
    envIntact && originalEnv !== undefined ? { ...input, env: originalEnv } : input
  const base = withOwnedEnvRecord(sourceForEnv, normalized, extraEntries)
  const appliedCommand = `${buildShellHeaderLines(kind, normalized, extraEntries, managedShimDir, allowHostBypass).join('\n')}\n${originalCommand}`
  const result: Record<string, unknown> = { ...base, command: appliedCommand }
  const nextPreBound = preBound ?? trusted?.preBound
  recordOwnershipState(input, result, {
    kind,
    originalCommand,
    originalEnv,
    appliedCommand,
    appliedEnv: snapshotEnvRecord(result.env),
    owner: normalized,
    extraEnv: extraEntries,
    ...(managedShimDir ? { managedShimDir } : {}),
    ...(nextPreBound ? { preBound: nextPreBound } : {})
  })
  return result
}

export function rewriteBashWithOwnership(
  input: unknown,
  owner: ProcessOwnershipOwner,
  extraEnv?: Readonly<Record<string, string>>
): Record<string, unknown> | undefined {
  return rewriteShellWithOwnership('bash', input, owner, extraEnv)
}

export function rewritePowershellWithOwnership(
  input: unknown,
  owner: ProcessOwnershipOwner,
  extraEnv?: Readonly<Record<string, string>>
): Record<string, unknown> | undefined {
  return rewriteShellWithOwnership('powershell', input, owner, extraEnv)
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

function findPythonHeaderInsertionOffset(code: string): number {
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

function resolveEvalLanguageGroup(languageField: unknown): EvalLanguageGroup | undefined {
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

function stripEvalHeadersStatelessly(code: string, languageGroup: EvalLanguageGroup): string {
  const initialOffset =
    languageGroup === 'python'
      ? findPythonHeaderInsertionOffset(code)
      : findJsHeaderInsertionOffset(code)
  return languageGroup === 'python'
    ? stripPythonOwnershipHeadersAt(code, initialOffset)
    : stripJsOwnershipHeadersAt(code, initialOffset)
}

export function rewriteEvalWithOwnership(
  input: unknown,
  owner: ProcessOwnershipOwner
): Record<string, unknown> | undefined {
  const normalized = normalizeOwner(owner)
  if (!isRecord(input) || typeof input.code !== 'string') return undefined
  const languageGroup = resolveEvalLanguageGroup(input.language)
  if (!languageGroup) return undefined

  const trusted = findTrackedState(
    input,
    (s): s is EvalInjectedOwnershipState =>
      s.kind === 'eval' && s.language === languageGroup && s.appliedCode === input.code
  )
  if (trusted && sameOwner(trusted.owner, normalized)) return input

  const originalCode = trusted
    ? trusted.originalCode
    : stripEvalHeadersStatelessly(input.code, languageGroup)
  const trimmed = originalCode.trim()
  if (STANDALONE_EVAL_MAGIC.test(trimmed)) return undefined
  if (languageGroup === 'python' && trimmed.startsWith('%%')) return undefined

  const offset =
    languageGroup === 'python'
      ? findPythonHeaderInsertionOffset(originalCode)
      : findJsHeaderInsertionOffset(originalCode)
  const header =
    languageGroup === 'python'
      ? buildPythonOwnershipHeader(normalized)
      : buildJsOwnershipHeader(normalized)
  const appliedCode = insertHeaderAt(originalCode, offset, header)
  const result: Record<string, unknown> = { ...input, code: appliedCode }
  recordOwnershipState(input, result, {
    kind: 'eval',
    language: languageGroup,
    originalCode,
    appliedCode,
    owner: normalized
  })
  return result
}

function isExtensionHost(value: PhiExtensionHost | EnvironmentBinding): value is PhiExtensionHost {
  return typeof (value as Partial<PhiExtensionHost>).environmentBinding === 'function'
}

function linkDerivedState(
  source: Record<string, unknown>,
  rewritten: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  const state = rewritten ? directOwnershipState.get(rewritten) : undefined
  if (state) derivedOwnershipState.set(source, state)
  return rewritten
}

function resolveBindingContext(
  options: ProcessOwnershipExtensionOptions | undefined,
  extraEntries: ReadonlyArray<readonly [string, string]>
): {
  binding: EnvironmentBinding | undefined
  hostEnvironment: Readonly<Record<string, string | undefined>> | undefined
  fingerprint: string | undefined
} {
  const source = options?.environmentBinding
  if (!source) {
    return { binding: undefined, hostEnvironment: undefined, fingerprint: undefined }
  }
  const binding = isExtensionHost(source) ? source.environmentBinding() : source
  const hostEnvironment = isExtensionHost(source) ? source.hostEnvironment() : source.hostEnv
  return {
    binding,
    hostEnvironment,
    fingerprint: binding ? fingerprintBoundBash(binding, hostEnvironment, extraEntries) : undefined
  }
}

function resolveBashSource(
  eventInput: Record<string, unknown>,
  command: string,
  trusted: ShellInjectedOwnershipState | undefined,
  envIntact: boolean,
  extraEntries: ReadonlyArray<readonly [string, string]>
): {
  sourceInput: Record<string, unknown>
  originalCommand: string
  originalEnv: Record<string, unknown> | undefined
} {
  if (!trusted) {
    const stripped = stripShellHeadersStatelessly('bash', command, extraEntries)
    const unwrapped = unwrapBoundBashCommand(stripped)
    const originalCommand = unwrapped ?? stripped
    const sourceInput =
      originalCommand === command ? eventInput : { ...eventInput, command: originalCommand }
    return {
      sourceInput,
      originalCommand,
      originalEnv: snapshotEnvRecord(eventInput.env)
    }
  }
  const originalCommand = trusted.preBound?.originalCommand ?? trusted.originalCommand
  const savedEnv = trusted.preBound ? trusted.preBound.originalEnv : trusted.originalEnv
  const originalEnv = envIntact ? savedEnv : snapshotEnvRecord(eventInput.env)
  const sourceInput: Record<string, unknown> = { ...eventInput, command: originalCommand }
  if (originalEnv !== undefined) sourceInput.env = { ...originalEnv }
  else if (Object.hasOwn(eventInput, 'env')) sourceInput.env = undefined
  else delete sourceInput.env
  return { sourceInput, originalCommand, originalEnv }
}

function rewriteExtensionBashInput(
  eventInput: unknown,
  normalized: NormalizedOwner,
  options?: ProcessOwnershipExtensionOptions
): Record<string, unknown> | undefined {
  if (!isRecord(eventInput) || typeof eventInput.command !== 'string') return undefined
  const extraEntries = validExtraEnvEntries(options?.extraEnv)
  const { binding, hostEnvironment, fingerprint } = resolveBindingContext(options, extraEntries)
  const trusted = findTrustedShellState(eventInput, 'bash', eventInput.command)
  const envIntact = Boolean(trusted && envMatchesApplied(eventInput.env, trusted.appliedEnv))

  const allowHostBypass = options?.allowHostBypass ?? true
  const activeShimDir = options?.managedShimDir?.()
  if (
    trusted &&
    envIntact &&
    trusted.preBound?.bindingFingerprint === fingerprint &&
    trusted.managedShimDir === activeShimDir
  ) {
    return rewriteShellWithOwnership(
      'bash',
      eventInput,
      normalized,
      options?.extraEnv,
      trusted.preBound,
      binding ? undefined : activeShimDir,
      allowHostBypass
    )
  }

  const { sourceInput, originalCommand, originalEnv } = resolveBashSource(
    eventInput,
    eventInput.command,
    trusted,
    envIntact,
    extraEntries
  )
  if (!binding) {
    return linkDerivedState(
      eventInput,
      rewriteShellWithOwnership(
        'bash',
        sourceInput,
        normalized,
        options?.extraEnv,
        undefined,
        activeShimDir,
        allowHostBypass
      )
    )
  }
  const mergedVariables: Record<string, string> = {
    ...binding.variables,
    ...(extraEntries.length > 0 ? Object.fromEntries(extraEntries) : {})
  }
  // Preserve cross-ecosystem managed shims when a single ecosystem binding is active:
  // insert activeShimDir right after the bound environment's own prefix PATH entries
  // and BEFORE host/system PATH entries so the bound ecosystem wins while the non-bound
  // ecosystem still routes through its managed shim instead of falling back to host.
  if (activeShimDir) {
    const existingPath = mergedVariables.PATH
    if (existingPath) {
      const segments = existingPath.split(':').filter((s) => s.length > 0)
      if (!segments.includes(activeShimDir)) {
        const boundPrefixes = [mergedVariables.CONDA_PREFIX, mergedVariables.VIRTUAL_ENV].filter(
          (p): p is string => typeof p === 'string' && p.length > 0
        )
        let insertIdx = 0
        if (boundPrefixes.length > 0) {
          while (
            insertIdx < segments.length &&
            boundPrefixes.some(
              (prefix) =>
                segments[insertIdx] === prefix || segments[insertIdx]!.startsWith(`${prefix}/`)
            )
          ) {
            insertIdx += 1
          }
        }
        // Fallback: if no CONDA_PREFIX/VIRTUAL_ENV matched, keep the first bound bin dir ahead.
        if (insertIdx === 0 && segments.length > 0) insertIdx = 1
        segments.splice(insertIdx, 0, activeShimDir)
        mergedVariables.PATH = segments.join(':')
      }
    } else {
      mergedVariables.PATH = activeShimDir
    }
  }
  const effectiveBinding: EnvironmentBinding = { ...binding, variables: mergedVariables }
  const boundInput =
    rewriteBoundBashInput(sourceInput, effectiveBinding, hostEnvironment) ?? sourceInput
  return linkDerivedState(
    eventInput,
    rewriteShellWithOwnership(
      'bash',
      boundInput,
      normalized,
      options?.extraEnv,
      {
        originalCommand,
        originalEnv,
        bindingFingerprint: fingerprint!
      },
      undefined,
      allowHostBypass
    )
  )
}

function rewriteToolInputForExecution(
  toolName: OwnershipToolName,
  args: unknown,
  owner: NormalizedOwner,
  options?: ProcessOwnershipExtensionOptions
): Record<string, unknown> | undefined {
  if (toolName === 'bash') return rewriteExtensionBashInput(args, owner, options)
  if (toolName === 'powershell') {
    const activeShimDir = options?.managedShimDir?.()
    return rewriteShellWithOwnership(
      'powershell',
      args,
      owner,
      options?.extraEnv,
      undefined,
      activeShimDir,
      options?.allowHostBypass ?? true
    )
  }
  return rewriteEvalWithOwnership(args, owner)
}

function resolveExecutionTarget(tool: unknown): ExecutionAwareTool | undefined {
  let current: unknown = tool
  for (let depth = 0; depth < 4; depth += 1) {
    if (!isRecord(current)) return undefined
    const inner = (current as { tool?: unknown }).tool
    if (isRecord(inner) && typeof inner.execute === 'function') {
      current = inner
      continue
    }
    break
  }
  return isRecord(current) && typeof current.execute === 'function'
    ? (current as unknown as ExecutionAwareTool)
    : undefined
}

/**
 * Wraps the registered `bash`, `powershell`, and `eval` tools at the execution
 * boundary (unwrapping OMP's `ExtensionToolWrapper` when present) so process
 * ownership tags, `extraEnv`, and active `environmentBinding` are injected only
 * on a fresh execution-time copy of `args`.
 *
 * Because this runs after `beforeToolCall` / `tool_call` hooks and never
 * returns `{ input }` to OMP's agent loop, assistant history (`toolCall.arguments`),
 * persisted `messages.jsonl`, approval prompts, `tool_execution_start`, and
 * `tool_result` hooks remain completely free of injected `export PHI_OWNER_*` or
 * `__phi_bound_bash_` headers.
 */
function extractSandboxShellCommand(
  toolName: OwnershipToolName,
  executionArgs: unknown,
  options?: ProcessOwnershipExtensionOptions
): string | undefined {
  if (toolName !== 'bash' && toolName !== 'powershell') return undefined
  if (!options?.osSandbox?.available || options.isOsSandboxEnabled?.() === false) return undefined
  if (!isRecord(executionArgs) || typeof executionArgs.command !== 'string') return undefined
  return executionArgs.command.length > 0 ? executionArgs.command : undefined
}

function applyOsSandboxToShellExecution(
  toolName: OwnershipToolName,
  toolCallId: string,
  executionArgs: unknown,
  options?: ProcessOwnershipExtensionOptions
): { args: unknown; sandboxApplied: boolean } {
  const command = extractSandboxShellCommand(toolName, executionArgs, options)
  const osSandbox = options?.osSandbox
  if (!command || !osSandbox || !isRecord(executionArgs)) {
    return { args: executionArgs, sandboxApplied: false }
  }
  const wrapOptions = options?.consumeSandboxOverride?.(toolCallId)
  const wrapped =
    toolName === 'powershell'
      ? osSandbox.wrapPowershellCommand?.(command, wrapOptions)
      : osSandbox.wrapBashCommand(command, wrapOptions)
  if (!wrapped) return { args: executionArgs, sandboxApplied: false }
  return { args: { ...executionArgs, command: wrapped.command }, sandboxApplied: true }
}

function attachSandboxDenialDiagnostics(result: unknown): unknown {
  if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
    return (result as PromiseLike<unknown>).then((resolved) => appendSandboxDenialHint(resolved))
  }
  return appendSandboxDenialHint(result)
}

export function installProcessOwnershipToolWrapper(
  session: ProcessOwnershipToolSession,
  owner: ProcessOwnershipOwner,
  options?: ProcessOwnershipExtensionOptions
): OwnershipToolName[] {
  const normalized = normalizeOwner(owner)
  const wrappedNames: OwnershipToolName[] = []
  for (const toolName of OWNERSHIP_TOOL_NAMES) {
    const registered = session.getToolByName(toolName)
    const target = resolveExecutionTarget(registered)
    if (!target) continue
    wrappedNames.push(toolName)
    const existing = installedToolOwnership.get(target)
    if (existing) {
      existing.owner = normalized
      existing.options = options
      continue
    }
    const state: InstalledToolOwnershipState = { owner: normalized, options }
    const originalExecute = target.execute.bind(target)
    target.execute = (toolCallId, args, signal, onUpdate, context) => {
      const rewritten = rewriteToolInputForExecution(toolName, args, state.owner, state.options)
      const sandboxed = applyOsSandboxToShellExecution(
        toolName,
        toolCallId,
        rewritten ?? args,
        state.options
      )
      const result = originalExecute(toolCallId, sandboxed.args, signal, onUpdate, context)
      return sandboxed.sandboxApplied ? attachSandboxDenialDiagnostics(result) : result
    }
    installedToolOwnership.set(target, state)
  }
  return wrappedNames
}

export interface OsSandboxToolWrapperOptions {
  readonly osSandbox?: OsSandboxRuntime
  readonly isOsSandboxEnabled?: () => boolean
  readonly consumeSandboxOverride?: (toolCallId: string) => OsSandboxWrapOptions | undefined
}

const installedOsSandboxTools = new WeakMap<
  ExecutionAwareTool,
  { options: OsSandboxToolWrapperOptions }
>()

/**
 * Idempotently wraps registered `bash` and `powershell` tools at the execution
 * boundary with OS-level sandboxing only (without injecting process-ownership
 * shell headers). Used by the remote SSH RPC extension where `tool_call` hooks
 * must keep arguments untouched for signed execution/approval verification.
 */
export function installOsSandboxToolWrapper(
  session: ProcessOwnershipToolSession,
  options: OsSandboxToolWrapperOptions
): OwnershipToolName[] {
  if (!options.osSandbox?.available) return []
  const wrappedNames: OwnershipToolName[] = []
  for (const toolName of ['bash', 'powershell'] as const) {
    const registered = session.getToolByName(toolName)
    const target = resolveExecutionTarget(registered)
    if (!target) continue
    wrappedNames.push(toolName)
    const existing = installedOsSandboxTools.get(target)
    if (existing) {
      existing.options = options
      continue
    }
    const state = { options }
    const originalExecute = target.execute.bind(target)
    target.execute = (toolCallId, args, signal, onUpdate, context) => {
      const sandboxed = applyOsSandboxToShellExecution(toolName, toolCallId, args, state.options)
      const result = originalExecute(toolCallId, sandboxed.args, signal, onUpdate, context)
      return sandboxed.sandboxApplied ? attachSandboxDenialDiagnostics(result) : result
    }
    installedOsSandboxTools.set(target, state)
  }
  return wrappedNames
}

export function createProcessOwnershipExtension(
  owner: ProcessOwnershipOwner,
  options?: ProcessOwnershipExtensionOptions
): ExtensionFactory {
  const normalized = normalizeOwner(owner)
  return (pi) => {
    pi.on('tool_call', (event) => {
      if (event.toolName === 'bash') {
        const input = rewriteExtensionBashInput(event.input, normalized, options)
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
