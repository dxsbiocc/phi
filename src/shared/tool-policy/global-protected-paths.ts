import { stripReadSuffix } from './outside-project'
import type { ToolPolicyCall } from './types'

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
const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash', 'powershell'])
const EVAL_TOOLS: ReadonlySet<string> = new Set(['eval'])
const FILE_PATH_KEYS = ['path', 'file_path', 'filePath', 'target', 'destination', 'cwd'] as const

export interface ScopedTargetPath {
  readonly path: string
  readonly cwd?: string
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizePosixSlashes(value: string): string {
  return value.replace(/\\/g, '/')
}

function expandHomePrefix(rawPath: string, homeDir?: string): string {
  const normalized = normalizePosixSlashes(rawPath.trim())
  if (!homeDir) return normalized
  const normalizedHome = normalizePosixSlashes(homeDir).replace(/\/+$/, '')
  if (!normalizedHome) return normalized
  if (normalized === '~' || normalized === '$HOME' || normalized === '${HOME}') {
    return normalizedHome
  }
  for (const prefix of ['~/', '$HOME/', '${HOME}/']) {
    if (normalized.startsWith(prefix)) {
      return `${normalizedHome}/${normalized.slice(prefix.length)}`
    }
  }
  return normalized
}

function applyPosixSegment(stack: string[], part: string, hasPrefix: boolean): void {
  if (!part || part === '.') return
  if (part !== '..') {
    stack.push(part)
  } else if (stack.length > 0 && stack[stack.length - 1] !== '..') {
    stack.pop()
  } else if (!hasPrefix) {
    stack.push('..')
  }
}

function collapsePosixDots(rawPath: string): string {
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(rawPath)
  const isAbs = rawPath.startsWith('/')
  const prefix = driveMatch ? driveMatch[1] : isAbs ? '/' : ''
  const rest = driveMatch ? (driveMatch[2] ?? '') : isAbs ? rawPath.slice(1) : rawPath
  const stack: string[] = []
  for (const part of rest.split('/')) {
    applyPosixSegment(stack, part, Boolean(prefix))
  }
  if (driveMatch) return `${prefix}/${stack.join('/')}`.replace(/\/+$/, '') || `${prefix}/`
  return isAbs ? `/${stack.join('/')}` : stack.join('/') || '.'
}

function isAbsolutePosixOrWinPath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:\//.test(value)
}

function resolveCandidatePaths(
  targetPath: string,
  options?: { readonly cwd?: string; readonly homeDir?: string }
): string[] {
  const expanded = expandHomePrefix(targetPath, options?.homeDir)
  const candidates = new Set<string>([collapsePosixDots(expanded)])
  if (options?.cwd && !isAbsolutePosixOrWinPath(expanded) && !expanded.startsWith('~')) {
    const base = normalizePosixSlashes(expandHomePrefix(options.cwd, options?.homeDir)).replace(
      /\/+$/,
      ''
    )
    if (base) candidates.add(collapsePosixDots(`${base}/${expanded}`))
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
  return new RegExp(`${source}$`, caseInsensitive ? 'i' : '')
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
    return !normalizedRule.includes('/')
      ? candidate
          .split('/')
          .filter(Boolean)
          .some((segment) => regex.test(segment))
      : false
  }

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
    if (candidates.some((c) => matchesSingleProtectedPathRule(c, rule, options?.homeDir))) {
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

function isUrlLike(value: string): boolean {
  return value.startsWith('http://') || value.startsWith('https://')
}

function looksLikePathToken(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('~') ||
    value.startsWith('$HOME') ||
    value.startsWith('${HOME}') ||
    value.startsWith('.') ||
    value.includes('/')
  )
}

function resolveNextCd(target: string, activeCwd?: string, homeDir?: string): string {
  const nextDir = expandHomePrefix(target, homeDir)
  if (isAbsolutePosixOrWinPath(nextDir) || !activeCwd) return collapsePosixDots(nextDir)
  const base = normalizePosixSlashes(expandHomePrefix(activeCwd, homeDir)).replace(/\/+$/, '')
  return collapsePosixDots(`${base}/${nextDir}`)
}

function extractShellCandidate(token: string, index: number): string | undefined {
  if (!token || isUrlLike(token)) return undefined
  const eqIndex = token.indexOf('=')
  const candidate = eqIndex > 0 && eqIndex < token.length - 1 ? token.slice(eqIndex + 1) : token
  if (!candidate || candidate.startsWith('-')) return undefined
  return index > 0 || looksLikePathToken(candidate) ? candidate : undefined
}

export function extractShellTokenPaths(
  command: string,
  helpers: {
    readonly splitSegments: (cmd: string) => string[]
    readonly normalizeHead: (token: string) => string
  },
  initialCwd?: string,
  homeDir?: string
): ScopedTargetPath[] {
  const results: ScopedTargetPath[] = []
  let activeCwd = initialCwd
  for (const segment of helpers.splitSegments(command)) {
    const tokens = tokenizeShellSegment(segment)
    if (tokens.length === 0) continue
    for (let i = 0; i < tokens.length; i += 1) {
      const candidate = extractShellCandidate(tokens[i], i)
      if (candidate) results.push({ path: candidate, ...(activeCwd ? { cwd: activeCwd } : {}) })
    }
    if (helpers.normalizeHead(tokens[0]) === 'cd' && tokens[1] && !tokens[1].startsWith('-')) {
      activeCwd = resolveNextCd(tokens[1], activeCwd, homeDir)
    }
  }
  return results
}

function extractEvalStringPaths(code: string, cwd?: string): ScopedTargetPath[] {
  const results: ScopedTargetPath[] = []
  for (const match of code.matchAll(/(?:'([^'\n\r]{1,512})'|"([^"\n\r]{1,512})")/g)) {
    const literal = (match[1] ?? match[2] ?? '').trim()
    if (!literal || isUrlLike(literal)) continue
    if (looksLikePathToken(literal) || /\.[A-Za-z0-9]{1,10}$/.test(literal)) {
      results.push({ path: literal, ...(cwd ? { cwd } : {}) })
    }
  }
  return results
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function collectFileToolPaths(
  input: Record<string, unknown>,
  pushPath: (raw: string) => void
): void {
  for (const key of FILE_PATH_KEYS) {
    const value = nonEmptyString(input[key])
    if (value) pushPath(value)
  }
  if (!Array.isArray(input.paths)) return
  for (const item of input.paths) {
    const value = nonEmptyString(item)
    if (value) pushPath(value)
  }
}

export function extractToolCallTargetPathsWithShell(
  call: ToolPolicyCall,
  shellHelpers: {
    readonly splitSegments: (cmd: string) => string[]
    readonly normalizeHead: (token: string) => string
  },
  defaultCwd?: string
): readonly ScopedTargetPath[] {
  const paths: ScopedTargetPath[] = []
  const inputCwd = nonEmptyString(call.input.cwd)
  const effectiveCwd = inputCwd ?? defaultCwd
  const pushPath = (raw: string, cwd = effectiveCwd): void => {
    const cleaned = call.toolName === 'read' ? stripReadSuffix(raw).path : raw.trim()
    if (cleaned) paths.push({ path: cleaned, ...(cwd ? { cwd } : {}) })
  }

  const outside = nonEmptyString(call.outsideProject)
  if (outside) pushPath(outside)
  const riskTarget = nonEmptyString(call.risk?.targetPath)
  if (riskTarget) pushPath(riskTarget)

  if (FILE_PATH_TOOLS.has(call.toolName)) collectFileToolPaths(call.input, pushPath)
  if (SHELL_TOOLS.has(call.toolName)) {
    if (inputCwd) pushPath(inputCwd, defaultCwd)
    const command = nonEmptyString(call.input.command)
    if (command) {
      paths.push(...extractShellTokenPaths(command, shellHelpers, effectiveCwd, call.homeDir))
    }
  }
  if (EVAL_TOOLS.has(call.toolName)) {
    if (inputCwd) pushPath(inputCwd, defaultCwd)
    const code = nonEmptyString(call.input.code)
    if (code) paths.push(...extractEvalStringPaths(code, effectiveCwd))
  }
  return paths
}
