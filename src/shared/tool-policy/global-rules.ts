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
 * Splits a shell command into logical segments on `;`, `&&`, `||`, `|`, and `\n`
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
    if (ch === '\n' || ch === ';') {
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
    // Redirection or backgrounding outside quotes can mutate files or spawn unchecked commands.
    if (ch === '>' || ch === '&') {
      if (ch === '&' && (command[i + 1] === '&' || command[i - 1] === '&')) continue
      return true
    }
  }
  return false
}

function stripLeadingEnvAssignments(segment: string): string {
  let rest = segment.trim()
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/.test(rest)) {
    rest = rest.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/, '').trimStart()
  }
  return rest
}

function stripLeadingCommandWrappers(segment: string): string {
  let rest = stripLeadingEnvAssignments(segment)
  for (let i = 0; i < 4; i += 1) {
    const match = /^([^\s]+)\s+([\s\S]+)$/.exec(rest)
    if (!match) break
    const head = match[1]
    if (!DENYLIST_COMMAND_WRAPPERS.has(head)) break
    rest = stripLeadingEnvAssignments(match[2])
    // Skip short wrapper flags like `sudo -u root` or `sudo -n`.
    if (head === 'sudo' || head === 'env' || head === 'nice') {
      while (/^-[A-Za-z]+(?:\s+[^\s]+)?\s+/.test(rest)) {
        const flagMatch = /^(-[A-Za-z]+)\s+([\s\S]+)$/.exec(rest)
        if (!flagMatch) break
        const flag = flagMatch[1]
        rest = flagMatch[2].trimStart()
        if ((flag === '-u' || flag === '-g' || flag === '-n') && /^[^\s-]+\s+/.test(rest)) {
          rest = rest.replace(/^[^\s-]+\s+/, '').trimStart()
        }
      }
      rest = stripLeadingEnvAssignments(rest)
    }
  }
  return rest
}

function isCommandPrefixBoundary(char: string | undefined): boolean {
  return char === undefined || /[\s/=;|&><:]/.test(char)
}

function matchesSingleCommandSegment(
  segment: string,
  rule: string,
  options: { readonly stripWrappers: boolean }
): boolean {
  const normalizedRule = rule.trim()
  if (!normalizedRule) return false
  const candidates = options.stripWrappers
    ? [segment.trim(), stripLeadingCommandWrappers(segment)]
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
  const segments = splitShellCommandSegments(command)
  for (const rawRule of denylist) {
    const rule = rawRule.trim()
    if (!rule) continue
    if (
      segments.some((segment) =>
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
    const base = normalizePosixSlashes(options.cwd).replace(/\/+$/, '')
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

function extractShellTokenPaths(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false

  const flush = (): void => {
    const trimmed = current.trim()
    if (trimmed) tokens.push(trimmed)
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
    if (/[\s;|&<>()\n]/.test(ch)) {
      flush()
      continue
    }
    current += ch
  }
  flush()

  const paths: string[] = []
  for (const token of tokens) {
    if (!token || token.startsWith('http://') || token.startsWith('https://')) continue
    // Handle `--file=/path` or `OUT=/path` style arguments.
    const eqIndex = token.indexOf('=')
    const candidate = eqIndex > 0 && eqIndex < token.length - 1 ? token.slice(eqIndex + 1) : token
    if (
      candidate.startsWith('/') ||
      candidate.startsWith('~') ||
      candidate.startsWith('$HOME') ||
      candidate.startsWith('${HOME}') ||
      candidate.startsWith('./') ||
      candidate.startsWith('../') ||
      candidate.includes('/') ||
      candidate.startsWith('.')
    ) {
      paths.push(candidate)
    }
  }
  return paths
}

function extractToolCallTargetPaths(call: ToolPolicyCall): string[] {
  const paths: string[] = []
  if (typeof call.outsideProject === 'string' && call.outsideProject.trim()) {
    paths.push(call.outsideProject.trim())
  }
  if (typeof call.risk?.targetPath === 'string' && call.risk.targetPath.trim()) {
    paths.push(call.risk.targetPath.trim())
  }
  if (FILE_PATH_TOOLS.has(call.toolName)) {
    for (const key of ['path', 'file_path']) {
      const value = call.input[key]
      if (typeof value === 'string' && value.trim()) {
        paths.push(value.trim())
      }
    }
    if (Array.isArray(call.input.paths)) {
      for (const item of call.input.paths) {
        if (typeof item === 'string' && item.trim()) paths.push(item.trim())
      }
    }
  }
  if (SHELL_TOOLS.has(call.toolName)) {
    if (typeof call.input.cwd === 'string' && call.input.cwd.trim()) {
      paths.push(call.input.cwd.trim())
    }
    if (typeof call.input.command === 'string' && call.input.command.trim()) {
      paths.push(...extractShellTokenPaths(call.input.command))
    }
  }
  return paths
}

/**
 * Evaluates global command denylist and global protected path rules.
 * - Command denylist: ALWAYS denies in every permission mode (including `full`).
 * - Protected paths: ALWAYS denies mutating/shell tools in every mode; requires approval (`ask`)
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
    const cwd = call.cwd ?? snapshot.projectRoot
    const targetPaths = extractToolCallTargetPaths(call)
    for (const targetPath of targetPaths) {
      if (
        matchesGlobalProtectedPath(targetPath, rules.protectedPaths, {
          cwd,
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
