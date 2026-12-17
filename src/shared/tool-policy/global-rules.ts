import { stripReadSuffix } from './outside-project'
import type { ToolPolicyCall, ToolPolicyDecision, ToolPolicySnapshot } from './types'

export interface GlobalSecurityPolicy {
  readonly commandDenylist: readonly string[]
  readonly commandAllowlist: readonly string[]
  readonly protectedPaths: readonly string[]
}

export const DEFAULT_GLOBAL_SECURITY_POLICY: GlobalSecurityPolicy = Object.freeze({
  commandDenylist: Object.freeze([]),
  commandAllowlist: Object.freeze([]),
  protectedPaths: Object.freeze([])
})

const MAX_RULES_PER_LIST = 200
const MAX_RULE_LENGTH = 512

const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash', 'powershell'])
const EVAL_TOOLS: ReadonlySet<string> = new Set(['eval'])
const READ_ONLY_PATH_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'glob',
  'grep',
  'find',
  'ls',
  'search',
  'ast_grep'
])
const FILE_PATH_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'find',
  'ls',
  'search',
  'ast_edit',
  'ast_grep'
])

const DENYLIST_COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
  'sudo',
  'env',
  'command',
  'nohup',
  'time',
  'nice',
  'ionice',
  'exec'
])

const SUBSHELL_INTERPRETERS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash'
])

export function normalizeSecurityRuleList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.length > MAX_RULE_LENGTH || trimmed.includes('\0')) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
    if (result.length >= MAX_RULES_PER_LIST) break
  }
  return result
}

export function normalizeGlobalSecurityPolicy(value: unknown): GlobalSecurityPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      commandDenylist: [],
      commandAllowlist: [],
      protectedPaths: []
    }
  }
  const record = value as Record<string, unknown>
  return {
    commandDenylist: normalizeSecurityRuleList(record.commandDenylist),
    commandAllowlist: normalizeSecurityRuleList(record.commandAllowlist),
    protectedPaths: normalizeSecurityRuleList(record.protectedPaths)
  }
}

export function isValidGlobalSecurityPolicy(value: unknown): value is GlobalSecurityPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const isStringArray = (field: unknown): boolean =>
    Array.isArray(field) && field.every((item) => typeof item === 'string')
  return (
    isStringArray(record.commandDenylist) &&
    isStringArray(record.commandAllowlist) &&
    isStringArray(record.protectedPaths)
  )
}

export function hasGlobalSecurityRules(policy: GlobalSecurityPolicy | undefined): boolean {
  if (!policy) return false
  return (
    policy.commandDenylist.length > 0 ||
    policy.commandAllowlist.length > 0 ||
    policy.protectedPaths.length > 0
  )
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileWildcardRegExp(pattern: string, caseInsensitive = false): RegExp {
  const escaped = pattern.split('*').map(escapeRegExp).join('.*')
  return new RegExp(`^${escaped}$`, caseInsensitive ? 'i' : '')
}

/**
 * Splits a shell command into logical segments on `;`, `&&`, `||`, `|`, `\n`, and `\r`
 * while respecting single quotes, double quotes, and backslash escapes.
 */
export function splitShellCommandSegments(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false

  const flush = (): void => {
    const trimmed = current.trim()
    if (trimmed) segments.push(trimmed)
    current = ''
  }

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      current += ch
      escaped = true
      continue
    }
    if (quote) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '\n' || ch === '\r' || ch === ';') {
      flush()
      continue
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      flush()
      i += 1
      continue
    }
    if (ch === '|') {
      flush()
      continue
    }
    current += ch
  }
  flush()
  return segments
}

function hasUnsafeAllowlistShellConstructs(command: string): boolean {
  let quote: "'" | '"' | null = null
  let escaped = false

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '`') return true
    if (ch === '$' && command[i + 1] === '(') return true
    if (quote === '"') {
      if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    // Redirection, subshells, brace groups, carriage returns, or backgrounding outside quotes
    // can mutate files, read arbitrary files, or execute unchecked commands.
    if (
      ch === '>' ||
      ch === '<' ||
      ch === '(' ||
      ch === ')' ||
      ch === '{' ||
      ch === '}' ||
      ch === '\r'
    ) {
      return true
    }
    if (ch === '&') {
      if (command[i + 1] === '&' || command[i - 1] === '&') continue
      return true
    }
  }
  return false
}

function unquoteShellWord(word: string): string {
  let out = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < word.length; i += 1) {
    const ch = word[i]
    if (escaped) {
      out += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else out += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    out += ch
  }
  return out
}

function unwrapLeadingGroupBraces(segment: string): string {
  let rest = segment.trim()
  for (let i = 0; i < 4; i += 1) {
    if (rest.startsWith('(') && rest.endsWith(')')) {
      rest = rest.slice(1, -1).trim()
      continue
    }
    if (rest.startsWith('{') && rest.endsWith('}')) {
      rest = rest.slice(1, -1).trim().replace(/;$/, '').trim()
      continue
    }
    if (rest.startsWith('(') || rest.startsWith('{')) {
      rest = rest.slice(1).trim()
      continue
    }
    break
  }
  return rest.replace(/[)}]+$/, '').trim()
}

function normalizeLeadingExecutable(segment: string): string {
  const match = /^([^\s]+)([\s\S]*)$/.exec(segment.trim())
  if (!match) return segment.trim()
  const rawHead = unquoteShellWord(match[1])
  const rest = match[2] ?? ''
  const slashIdx = Math.max(rawHead.lastIndexOf('/'), rawHead.lastIndexOf('\\'))
  const base =
    slashIdx >= 0 && slashIdx < rawHead.length - 1 ? rawHead.slice(slashIdx + 1) : rawHead
  return `${base}${rest}`.trim()
}

function stripLeadingEnvAssignments(segment: string): string {
  let rest = segment.trim()
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/.test(rest)) {
    rest = rest.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/, '').trimStart()
  }
  return rest
}

function stripWrapperFlags(head: string, input: string): string {
  let rest = input
  if (head !== 'sudo' && head !== 'env' && head !== 'nice' && head !== 'command') return rest
  while (/^--(?:\s+|$)|^-[A-Za-z]+(?:\s+|$)/.test(rest)) {
    if (/^--(?:\s+|$)/.test(rest)) {
      rest = rest.replace(/^--\s*/, '').trimStart()
      break
    }
    const flagMatch = /^(-[A-Za-z]+)\s+([\s\S]+)$/.exec(rest)
    if (!flagMatch) break
    const flag = flagMatch[1]
    rest = flagMatch[2].trimStart()
    if ((flag === '-u' || flag === '-g' || flag === '-n') && /^[^\s-]+\s+/.test(rest)) {
      rest = rest.replace(/^[^\s-]+\s+/, '').trimStart()
    }
  }
  return stripLeadingEnvAssignments(rest)
}

function stripLeadingCommandWrappers(segment: string): string {
  let rest = stripLeadingEnvAssignments(unwrapLeadingGroupBraces(segment))
  for (let i = 0; i < 6; i += 1) {
    const normalized = normalizeLeadingExecutable(rest)
    const match = /^([^\s]+)\s+([\s\S]+)$/.exec(normalized)
    if (!match) return normalized
    const head = match[1]
    if (!DENYLIST_COMMAND_WRAPPERS.has(head)) return normalized
    rest = stripWrapperFlags(head, stripLeadingEnvAssignments(match[2]))
  }
  return normalizeLeadingExecutable(rest)
}

function collapseUnquotedWhitespace(text: string): string {
  let out = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  let pendingSpace = false

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (escaped) {
      if (pendingSpace) {
        out += ' '
        pendingSpace = false
      }
      out += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      if (pendingSpace) {
        out += ' '
        pendingSpace = false
      }
      out += ch
      escaped = true
      continue
    }
    if (quote) {
      out += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      if (pendingSpace) {
        out += ' '
        pendingSpace = false
      }
      quote = ch
      out += ch
      continue
    }
    if (/\s/.test(ch)) {
      if (out.length > 0) pendingSpace = true
      continue
    }
    if (pendingSpace) {
      out += ' '
      pendingSpace = false
    }
    out += ch
  }
  return out.trim()
}

/**
 * Extracts nested command strings from `sh -c "..."`, `bash -e -c '...'`, `eval "..."`,
 * or `$(...)` / backtick substitutions for denylist inspection (up to 3 levels deep).
 */
function extractNestedDenylistCommands(segment: string, depth = 0): string[] {
  if (depth >= 3) return []
  const nested: string[] = []
  const unwrapped = collapseUnquotedWhitespace(stripLeadingCommandWrappers(segment))

  // Match `bash -c "..."`, `bash -e -c '...'`, `sh --login -lc ...`
  const shMatch = /^([^\s]+)\s+(?:--?[A-Za-z0-9-]+\s+)*(-[A-Za-z]*c[A-Za-z]*)\s+([\s\S]+)$/.exec(
    unwrapped
  )
  if (shMatch && SUBSHELL_INTERPRETERS.has(shMatch[1])) {
    const inner = unquoteShellWord(shMatch[3].trim())
    if (inner) {
      for (const innerSeg of splitShellCommandSegments(inner)) {
        nested.push(innerSeg, ...extractNestedDenylistCommands(innerSeg, depth + 1))
      }
    }
  }

  // Match `eval "..."` / `eval '...'`
  const evalMatch = /^eval\s+([\s\S]+)$/.exec(unwrapped)
  if (evalMatch) {
    const inner = unquoteShellWord(evalMatch[1].trim())
    if (inner) {
      for (const innerSeg of splitShellCommandSegments(inner)) {
        nested.push(innerSeg, ...extractNestedDenylistCommands(innerSeg, depth + 1))
      }
    }
  }

  // Extract `$(...)` and backtick command substitutions for denylist scanning.
  for (const match of segment.matchAll(/\$\(([^()]+)\)/g)) {
    const inner = match[1]?.trim()
    if (inner) {
      for (const innerSeg of splitShellCommandSegments(inner)) {
        nested.push(innerSeg, ...extractNestedDenylistCommands(innerSeg, depth + 1))
      }
    }
  }
  for (const match of segment.matchAll(/`([^`]+)`/g)) {
    const inner = match[1]?.trim()
    if (inner) {
      for (const innerSeg of splitShellCommandSegments(inner)) {
        nested.push(innerSeg, ...extractNestedDenylistCommands(innerSeg, depth + 1))
      }
    }
  }
  return nested
}

function isCommandPrefixBoundary(char: string | undefined): boolean {
  return char === undefined || /[\s/=;|&><:]/.test(char)
}

function matchesSingleCommandSegment(
  segment: string,
  rule: string,
  options: { readonly stripWrappers: boolean }
): boolean {
  const normalizedRule = options.stripWrappers ? collapseUnquotedWhitespace(rule) : rule.trim()
  if (!normalizedRule) return false
  const candidates = options.stripWrappers
    ? [
        collapseUnquotedWhitespace(segment),
        collapseUnquotedWhitespace(unwrapLeadingGroupBraces(segment)),
        collapseUnquotedWhitespace(normalizeLeadingExecutable(unwrapLeadingGroupBraces(segment))),
        collapseUnquotedWhitespace(stripLeadingCommandWrappers(segment))
      ]
    : [segment.trim()]

  if (normalizedRule.includes('*')) {
    const regex = compileWildcardRegExp(normalizedRule)
    return candidates.some((candidate) => regex.test(candidate))
  }

  return candidates.some(
    (candidate) =>
      candidate.startsWith(normalizedRule) &&
      isCommandPrefixBoundary(candidate[normalizedRule.length])
  )
}

export function matchesGlobalCommandDenylist(
  command: string,
  denylist: readonly string[]
): string | undefined {
  if (!command.trim() || denylist.length === 0) return undefined
  const baseSegments = splitShellCommandSegments(command)
  const allSegments = [...baseSegments]
  for (const seg of baseSegments) {
    allSegments.push(...extractNestedDenylistCommands(seg))
  }
  for (const rawRule of denylist) {
    const rule = rawRule.trim()
    if (!rule) continue
    if (
      allSegments.some((segment) =>
        matchesSingleCommandSegment(segment, rule, { stripWrappers: true })
      )
    ) {
      return rule
    }
  }
  return undefined
}

export function matchesGlobalCommandAllowlist(
  command: string,
  allowlist: readonly string[]
): string | undefined {
  if (!command.trim() || allowlist.length === 0) return undefined
  if (hasUnsafeAllowlistShellConstructs(command)) return undefined
  const segments = splitShellCommandSegments(command)
  if (segments.length === 0) return undefined

  let firstMatchedRule: string | undefined
  for (const segment of segments) {
    const matched = allowlist.find((rule) =>
      matchesSingleCommandSegment(segment, rule, { stripWrappers: false })
    )
    if (!matched) return undefined
    firstMatchedRule ??= matched.trim()
  }
  return firstMatchedRule
}

function normalizePosixSlashes(rawPath: string): string {
  return rawPath.replace(/\\/g, '/')
}

function expandHomePrefix(rawPath: string, homeDir?: string): string {
  const normalized = normalizePosixSlashes(rawPath.trim())
  if (!homeDir) return normalized
  const normalizedHome = normalizePosixSlashes(homeDir).replace(/\/+$/, '')
  if (!normalizedHome) return normalized
  if (normalized === '~' || normalized === '$HOME' || normalized === '${HOME}') {
    return normalizedHome
  }
  if (normalized.startsWith('~/')) return `${normalizedHome}/${normalized.slice(2)}`
  if (normalized.startsWith('$HOME/')) return `${normalizedHome}/${normalized.slice(6)}`
  if (normalized.startsWith('${HOME}/')) return `${normalizedHome}/${normalized.slice(8)}`
  return normalized
}

function collapsePosixDots(rawPath: string): string {
  const isAbs = rawPath.startsWith('/')
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(rawPath)
  const prefix = driveMatch ? driveMatch[1] : isAbs ? '/' : ''
  const rest = driveMatch ? (driveMatch[2] ?? '') : isAbs ? rawPath.slice(1) : rawPath
  const parts = rest.split('/')
  const stack: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop()
      } else if (!prefix) {
        stack.push('..')
      }
    } else {
      stack.push(part)
    }
  }
  if (driveMatch) return `${prefix}/${stack.join('/')}`.replace(/\/+$/, '') || `${prefix}/`
  if (isAbs) return `/${stack.join('/')}`
  return stack.join('/') || '.'
}

function isAbsolutePosixOrWinPath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:\//.test(value)
}

function resolveCandidatePaths(
  targetPath: string,
  options?: { readonly cwd?: string; readonly homeDir?: string }
): string[] {
  const expanded = expandHomePrefix(targetPath, options?.homeDir)
  const candidates = new Set<string>()
  const collapsed = collapsePosixDots(expanded)
  candidates.add(collapsed)
  if (options?.cwd && !isAbsolutePosixOrWinPath(expanded) && !expanded.startsWith('~')) {
    const base = normalizePosixSlashes(expandHomePrefix(options.cwd, options?.homeDir)).replace(
      /\/+$/,
      ''
    )
    if (base) {
      candidates.add(collapsePosixDots(`${base}/${expanded}`))
    }
  }
  return [...candidates]
}

function compilePathGlobRegExp(pattern: string, caseInsensitive = false): RegExp {
  let source = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        source += '.*'
        i += 1
      } else {
        source += '[^/]*'
      }
    } else if (ch === '?') {
      source += '[^/]'
    } else {
      source += escapeRegExp(ch)
    }
  }
  source += '$'
  return new RegExp(source, caseInsensitive ? 'i' : '')
}

function matchesSingleProtectedPathRule(
  candidate: string,
  rawRule: string,
  homeDir?: string
): boolean {
  const trimmedRule = rawRule.trim()
  if (!trimmedRule) return false
  const expandedRule = expandHomePrefix(trimmedRule, homeDir)
  const normalizedRule = expandedRule.replace(/\/+$/, '') || expandedRule
  const caseInsensitive = /^[A-Za-z]:\//.test(candidate) || /^[A-Za-z]:\//.test(normalizedRule)

  if (normalizedRule.includes('*') || normalizedRule.includes('?')) {
    const regex = compilePathGlobRegExp(normalizedRule, caseInsensitive)
    if (regex.test(candidate)) return true
    if (!normalizedRule.includes('/')) {
      const segments = candidate.split('/').filter(Boolean)
      return segments.some((segment) => regex.test(segment))
    }
    return false
  }

  // Bare filename / segment rule (e.g. `.env`, `id_rsa`, `secrets`) matches any path segment.
  if (!normalizedRule.includes('/') && !trimmedRule.startsWith('~')) {
    const ruleCmp = caseInsensitive ? normalizedRule.toLowerCase() : normalizedRule
    return candidate
      .split('/')
      .filter(Boolean)
      .some((segment) => (caseInsensitive ? segment.toLowerCase() : segment) === ruleCmp)
  }

  const collapsedRule = collapsePosixDots(normalizedRule)
  const candCmp = caseInsensitive ? candidate.toLowerCase() : candidate
  const ruleCmp = caseInsensitive ? collapsedRule.toLowerCase() : collapsedRule
  if (ruleCmp === '/') return candCmp.startsWith('/')
  return candCmp === ruleCmp || candCmp.startsWith(`${ruleCmp}/`)
}

export function matchesGlobalProtectedPath(
  targetPath: string,
  protectedPaths: readonly string[],
  options?: { readonly cwd?: string; readonly homeDir?: string }
): string | undefined {
  if (!targetPath.trim() || protectedPaths.length === 0) return undefined
  const candidates = resolveCandidatePaths(targetPath, options)
  for (const rawRule of protectedPaths) {
    const rule = rawRule.trim()
    if (!rule) continue
    if (
      candidates.some((candidate) =>
        matchesSingleProtectedPathRule(candidate, rule, options?.homeDir)
      )
    ) {
      return rule
    }
  }
  return undefined
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false

  const flush = (): void => {
    const trimmed = current.trim()
    if (trimmed) tokens.push(trimmed)
    current = ''
  }

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/[\s<>()\n\r]/.test(ch)) {
      flush()
      continue
    }
    current += ch
  }
  flush()
  return tokens
}

interface ScopedTargetPath {
  readonly path: string
  readonly cwd?: string
}

function extractShellTokenPaths(
  command: string,
  initialCwd?: string,
  homeDir?: string
): ScopedTargetPath[] {
  const results: ScopedTargetPath[] = []
  let activeCwd = initialCwd
  const segments = splitShellCommandSegments(command)

  for (const segment of segments) {
    const tokens = tokenizeShellSegment(segment)
    if (tokens.length === 0) continue

    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]
      if (!token || token.startsWith('http://') || token.startsWith('https://')) continue
      // Handle `--file=/path` or `OUT=/path` style arguments.
      const eqIndex = token.indexOf('=')
      const candidate = eqIndex > 0 && eqIndex < token.length - 1 ? token.slice(eqIndex + 1) : token
      if (!candidate || candidate.startsWith('-')) continue
      // Include both explicit paths and bare filenames (skipping command verb at index 0 unless it's a path).
      if (
        i > 0 ||
        candidate.startsWith('/') ||
        candidate.startsWith('~') ||
        candidate.startsWith('$HOME') ||
        candidate.startsWith('${HOME}') ||
        candidate.startsWith('./') ||
        candidate.startsWith('../') ||
        candidate.includes('/') ||
        candidate.startsWith('.')
      ) {
        results.push({ path: candidate, ...(activeCwd ? { cwd: activeCwd } : {}) })
      }
    }

    // Track `cd <dir>` across chained shell segments so `cd /data/raw && rm file.csv` resolves accurately.
    const normalizedHead = normalizeLeadingExecutable(unwrapLeadingGroupBraces(tokens[0]))
    if (normalizedHead === 'cd' && tokens[1] && !tokens[1].startsWith('-')) {
      const nextDir = expandHomePrefix(tokens[1], homeDir)
      if (isAbsolutePosixOrWinPath(nextDir)) {
        activeCwd = collapsePosixDots(nextDir)
      } else if (activeCwd) {
        const base = normalizePosixSlashes(expandHomePrefix(activeCwd, homeDir)).replace(/\/+$/, '')
        activeCwd = collapsePosixDots(`${base}/${nextDir}`)
      } else {
        activeCwd = collapsePosixDots(nextDir)
      }
    }
  }
  return results
}

function extractEvalStringPaths(code: string, cwd?: string): ScopedTargetPath[] {
  const results: ScopedTargetPath[] = []
  for (const match of code.matchAll(/(?:'([^'\n\r]{1,512})'|"([^"\n\r]{1,512})")/g)) {
    const literal = (match[1] ?? match[2] ?? '').trim()
    if (!literal || literal.startsWith('http://') || literal.startsWith('https://')) continue
    if (
      literal.startsWith('/') ||
      literal.startsWith('~') ||
      literal.startsWith('$HOME') ||
      literal.startsWith('${HOME}') ||
      literal.startsWith('./') ||
      literal.startsWith('../') ||
      literal.includes('/') ||
      literal.startsWith('.') ||
      /\.[A-Za-z0-9]{1,10}$/.test(literal)
    ) {
      results.push({ path: literal, ...(cwd ? { cwd } : {}) })
    }
  }
  return results
}

export function extractToolCallTargetPaths(
  call: ToolPolicyCall,
  defaultCwd?: string
): readonly ScopedTargetPath[] {
  const paths: ScopedTargetPath[] = []
  const effectiveCwd =
    (typeof call.input.cwd === 'string' && call.input.cwd.trim()
      ? call.input.cwd.trim()
      : undefined) ?? defaultCwd
  const pushPath = (raw: string, cwd = effectiveCwd): void => {
    const cleaned = call.toolName === 'read' ? stripReadSuffix(raw).path : raw.trim()
    if (cleaned) paths.push({ path: cleaned, ...(cwd ? { cwd } : {}) })
  }

  if (typeof call.outsideProject === 'string' && call.outsideProject.trim()) {
    pushPath(call.outsideProject)
  }
  if (typeof call.risk?.targetPath === 'string' && call.risk.targetPath.trim()) {
    pushPath(call.risk.targetPath)
  }
  if (FILE_PATH_TOOLS.has(call.toolName)) {
    for (const key of ['path', 'file_path', 'filePath', 'target', 'destination', 'cwd']) {
      const value = call.input[key]
      if (typeof value === 'string' && value.trim()) pushPath(value)
    }
    if (Array.isArray(call.input.paths)) {
      for (const item of call.input.paths) {
        if (typeof item === 'string' && item.trim()) pushPath(item)
      }
    }
  }
  if (SHELL_TOOLS.has(call.toolName)) {
    if (typeof call.input.cwd === 'string' && call.input.cwd.trim()) {
      pushPath(call.input.cwd, defaultCwd)
    }
    if (typeof call.input.command === 'string' && call.input.command.trim()) {
      paths.push(...extractShellTokenPaths(call.input.command, effectiveCwd, call.homeDir))
    }
  }
  if (EVAL_TOOLS.has(call.toolName)) {
    if (typeof call.input.cwd === 'string' && call.input.cwd.trim()) {
      pushPath(call.input.cwd, defaultCwd)
    }
    if (typeof call.input.code === 'string' && call.input.code.trim()) {
      paths.push(...extractEvalStringPaths(call.input.code, effectiveCwd))
    }
  }
  return paths
}

/**
 * Evaluates global command denylist and global protected path rules.
 * - Command denylist: ALWAYS denies in every permission mode (including `full`).
 * - Protected paths: ALWAYS denies mutating/shell/eval tools in every mode; requires approval (`ask`)
 *   for read-only file tools in `ask` and `auto` modes.
 */
export function evaluateGlobalDenyAndProtectedPathRules(
  snapshot: ToolPolicySnapshot,
  call: ToolPolicyCall
): ToolPolicyDecision | undefined {
  const rules = snapshot.globalRules
  if (!rules) return undefined

  if (
    SHELL_TOOLS.has(call.toolName) &&
    typeof call.input.command === 'string' &&
    rules.commandDenylist.length > 0
  ) {
    if (matchesGlobalCommandDenylist(call.input.command, rules.commandDenylist)) {
      return { action: 'deny', reason: 'global_command_denylist' }
    }
  }

  if (rules.protectedPaths.length > 0) {
    const baseCwd = call.cwd ?? snapshot.projectRoot
    const targetPaths = extractToolCallTargetPaths(call, baseCwd)
    for (const target of targetPaths) {
      if (
        matchesGlobalProtectedPath(target.path, rules.protectedPaths, {
          cwd: target.cwd ?? baseCwd,
          homeDir: call.homeDir
        })
      ) {
        const isReadOnlyTool = READ_ONLY_PATH_TOOLS.has(call.toolName)
        if (!isReadOnlyTool) {
          return { action: 'deny', reason: 'global_protected_path' }
        }
        if (snapshot.permissionMode !== 'full') {
          return {
            action: 'ask',
            kind: 'high_risk',
            reason: 'global_protected_path'
          }
        }
      }
    }
  }

  return undefined
}

/**
 * Evaluates the global command allowlist for shell tools in `ask` mode.
 * Must only be called AFTER hard_deny, global denylist/protected paths, high-risk,
 * and outside-project checks have already passed.
 */
export function evaluateGlobalCommandAllowlist(
  snapshot: ToolPolicySnapshot,
  call: ToolPolicyCall
): ToolPolicyDecision | undefined {
  if (snapshot.permissionMode !== 'ask') return undefined
  const allowlist = snapshot.globalRules?.commandAllowlist
  if (!allowlist || allowlist.length === 0) return undefined
  if (!SHELL_TOOLS.has(call.toolName) || typeof call.input.command !== 'string') return undefined
  if (matchesGlobalCommandAllowlist(call.input.command, allowlist)) {
    return { action: 'allow', reason: 'global_command_allowlist' }
  }
  return undefined
}
