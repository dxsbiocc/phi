import {
  extractToolCallTargetPathsWithShell,
  matchesGlobalProtectedPath,
  type ScopedTargetPath
} from './global-protected-paths'
import type { ToolPolicyCall, ToolPolicyDecision, ToolPolicySnapshot } from './types'

export { matchesGlobalProtectedPath }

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
const READ_ONLY_PATH_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'glob',
  'grep',
  'find',
  'ls',
  'search',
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

const SINGLE_CHAR_SEPARATORS = new Set(['\n', '\r', ';', '|'])
const UNSAFE_OUTSIDE_QUOTE_CHARS = new Set(['>', '<', '(', ')', '{', '}', '\r'])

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
    const next = command[i + 1]
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      flush()
      i += 1
      continue
    }
    if (SINGLE_CHAR_SEPARATORS.has(ch)) {
      flush()
      continue
    }
    current += ch
  }
  flush()
  return segments
}

function isUnsafeUnquotedChar(command: string, index: number): boolean {
  const ch = command[index]
  if (UNSAFE_OUTSIDE_QUOTE_CHARS.has(ch)) return true
  return ch === '&' && command[index + 1] !== '&' && command[index - 1] !== '&'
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
    if (ch === '`' || (ch === '$' && command[i + 1] === '(')) return true
    if (quote === '"') {
      if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (isUnsafeUnquotedChar(command, i)) return true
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

function collectNestedSegments(inner: string | undefined, depth: number, out: string[]): void {
  if (!inner) return
  for (const innerSeg of splitShellCommandSegments(inner)) {
    out.push(innerSeg, ...extractNestedDenylistCommands(innerSeg, depth + 1))
  }
}

/**
 * Extracts nested command strings from `sh -c "..."`, `bash -e -c '...'`, `eval "..."`,
 * or `$(...)` / backtick substitutions for denylist inspection (up to 3 levels deep).
 */
function extractNestedDenylistCommands(segment: string, depth = 0): string[] {
  if (depth >= 3) return []
  const nested: string[] = []
  const unwrapped = collapseUnquotedWhitespace(stripLeadingCommandWrappers(segment))

  const shMatch = /^([^\s]+)\s+(?:--?[A-Za-z0-9-]+\s+)*(-[A-Za-z]*c[A-Za-z]*)\s+([\s\S]+)$/.exec(
    unwrapped
  )
  if (shMatch && SUBSHELL_INTERPRETERS.has(shMatch[1])) {
    collectNestedSegments(unquoteShellWord(shMatch[3].trim()), depth, nested)
  }

  const evalMatch = /^eval\s+([\s\S]+)$/.exec(unwrapped)
  if (evalMatch) {
    collectNestedSegments(unquoteShellWord(evalMatch[1].trim()), depth, nested)
  }

  for (const match of segment.matchAll(/\$\(([^()]+)\)/g)) {
    collectNestedSegments(match[1]?.trim(), depth, nested)
  }
  for (const match of segment.matchAll(/`([^`]+)`/g)) {
    collectNestedSegments(match[1]?.trim(), depth, nested)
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

export function extractToolCallTargetPaths(
  call: ToolPolicyCall,
  defaultCwd?: string
): readonly ScopedTargetPath[] {
  return extractToolCallTargetPathsWithShell(
    call,
    {
      splitSegments: splitShellCommandSegments,
      normalizeHead: (token) => normalizeLeadingExecutable(unwrapLeadingGroupBraces(token))
    },
    defaultCwd
  )
}

function evaluateGlobalProtectedPathRules(
  snapshot: ToolPolicySnapshot,
  call: ToolPolicyCall,
  protectedPaths: readonly string[]
): ToolPolicyDecision | undefined {
  const baseCwd = call.cwd ?? snapshot.projectRoot
  const isReadOnlyTool = READ_ONLY_PATH_TOOLS.has(call.toolName)
  for (const target of extractToolCallTargetPaths(call, baseCwd)) {
    const matched = matchesGlobalProtectedPath(target.path, protectedPaths, {
      cwd: target.cwd ?? baseCwd,
      homeDir: call.homeDir
    })
    if (!matched) continue
    if (!isReadOnlyTool) return { action: 'deny', reason: 'global_protected_path' }
    if (snapshot.permissionMode !== 'full') {
      return { action: 'ask', kind: 'high_risk', reason: 'global_protected_path' }
    }
  }
  return undefined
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
    rules.commandDenylist.length > 0 &&
    matchesGlobalCommandDenylist(call.input.command, rules.commandDenylist)
  ) {
    return { action: 'deny', reason: 'global_command_denylist' }
  }

  if (rules.protectedPaths.length > 0) {
    return evaluateGlobalProtectedPathRules(snapshot, call, rules.protectedPaths)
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
