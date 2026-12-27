import { sameElementRefs } from '../guards'
import { escapeRegExp } from '../textEscaping'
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

function normalizePosixSlashes(value: string): string {
  return value.includes('\\') ? value.replace(/\\/g, '/') : value
}

function expandHomePrefix(rawPath: string, homeDir?: string): string {
  const normalized = normalizePosixSlashes(rawPath.trim())
  if (!homeDir) return normalized
  const first = normalized.charCodeAt(0)
  if (first !== 126 /* ~ */ && first !== 36 /* $ */) return normalized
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

function isFastCollapsedPosixPath(value: string): boolean {
  const len = value.length
  if (len <= 1 || value.charCodeAt(0) !== 47 /* / */) return false
  if (value.charCodeAt(len - 1) === 47) return false
  let prev = 47
  for (let i = 1; i < len; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 47) {
      if (prev === 47) return false
    } else if (code === 46 && prev === 47) {
      const next = i + 1 < len ? value.charCodeAt(i + 1) : 47
      if (next === 47) return false
      if (next === 46 && (i + 2 === len || value.charCodeAt(i + 2) === 47)) return false
    }
    prev = code
  }
  return true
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
  if (rawPath === '/') return '/'
  if (isFastCollapsedPosixPath(rawPath)) return rawPath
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
  const primary = collapsePosixDots(expanded)
  if (options?.cwd && !isAbsolutePosixOrWinPath(expanded) && !expanded.startsWith('~')) {
    const base = normalizePosixSlashes(expandHomePrefix(options.cwd, options?.homeDir)).replace(
      /\/+$/,
      ''
    )
    if (base) {
      const secondary = collapsePosixDots(`${base}/${expanded}`)
      if (secondary !== primary) return [primary, secondary]
    }
  }
  return [primary]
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

type CompiledProtectedRule =
  | {
      readonly kind: 'glob'
      readonly rawRule: string
      readonly forceCi: boolean
      readonly hasSlash: boolean
      readonly csRegex: RegExp
      readonly ciRegex: RegExp
    }
  | {
      readonly kind: 'basename'
      readonly rawRule: string
      readonly forceCi: boolean
      readonly exact: string
      readonly lower: string
    }
  | {
      readonly kind: 'prefix'
      readonly rawRule: string
      readonly forceCi: boolean
      readonly collapsed: string
      readonly collapsedSlash: string
      readonly collapsedLower: string
      readonly collapsedLowerSlash: string
    }

interface CompiledProtectedRuleSet {
  readonly frozen: boolean
  readonly snapshot: readonly string[]
  readonly rules: readonly CompiledProtectedRule[]
  hotResults: Map<string, string | null>
  warmResults: Map<string, string | null>
}

const WIN_DRIVE_SLASH_RE = /^[A-Za-z]:\//
const MAX_PROTECTED_HOME_SCOPES = 8
const MAX_PROTECTED_RESULT_CACHE = 256

const PROTECTED_RULE_SET_CACHE = new WeakMap<
  readonly string[],
  Map<string, CompiledProtectedRuleSet>
>()

function compileSingleProtectedRule(
  rawInput: string,
  homeDir?: string
): CompiledProtectedRule | undefined {
  const rawRule = rawInput.trim()
  if (!rawRule) return undefined
  const expandedRule = expandHomePrefix(rawRule, homeDir)
  const normalizedRule = expandedRule.replace(/\/+$/, '') || expandedRule
  const forceCi = WIN_DRIVE_SLASH_RE.test(normalizedRule)

  if (normalizedRule.includes('*') || normalizedRule.includes('?')) {
    return {
      kind: 'glob',
      rawRule,
      forceCi,
      hasSlash: normalizedRule.includes('/'),
      csRegex: compilePathGlobRegExp(normalizedRule, false),
      ciRegex: compilePathGlobRegExp(normalizedRule, true)
    }
  }

  if (!normalizedRule.includes('/') && !rawRule.startsWith('~')) {
    return {
      kind: 'basename',
      rawRule,
      forceCi,
      exact: normalizedRule,
      lower: normalizedRule.toLowerCase()
    }
  }

  const collapsed = collapsePosixDots(normalizedRule)
  const collapsedLower = collapsed.toLowerCase()
  return {
    kind: 'prefix',
    rawRule,
    forceCi,
    collapsed,
    collapsedSlash: collapsed === '/' ? '/' : `${collapsed}/`,
    collapsedLower,
    collapsedLowerSlash: collapsedLower === '/' ? '/' : `${collapsedLower}/`
  }
}

function getCompiledProtectedRuleSet(
  protectedPaths: readonly string[],
  homeDir: string
): CompiledProtectedRuleSet {
  let byHome = PROTECTED_RULE_SET_CACHE.get(protectedPaths)
  if (!byHome) {
    byHome = new Map()
    PROTECTED_RULE_SET_CACHE.set(protectedPaths, byHome)
  }
  const existing = byHome.get(homeDir)
  if (existing && (existing.frozen || sameElementRefs(existing.snapshot, protectedPaths))) {
    return existing
  }
  if (byHome.size >= MAX_PROTECTED_HOME_SCOPES) {
    byHome.clear()
  }
  const rules: CompiledProtectedRule[] = []
  for (let i = 0; i < protectedPaths.length; i += 1) {
    const compiled = compileSingleProtectedRule(protectedPaths[i]!, homeDir || undefined)
    if (compiled) rules.push(compiled)
  }
  const created: CompiledProtectedRuleSet = {
    frozen: Object.isFrozen(protectedPaths),
    snapshot: Object.isFrozen(protectedPaths) ? protectedPaths : protectedPaths.slice(),
    rules,
    hotResults: new Map(),
    warmResults: new Map()
  }
  byHome.set(homeDir, created)
  return created
}

function candidateHasSegmentMatchingRegex(candidate: string, regex: RegExp): boolean {
  let start = 0
  const len = candidate.length
  while (start < len) {
    const end = candidate.indexOf('/', start)
    const segEnd = end === -1 ? len : end
    if (segEnd > start && regex.test(candidate.slice(start, segEnd))) {
      return true
    }
    if (end === -1) break
    start = end + 1
  }
  return false
}

function candidateHasExactSegment(
  candidate: string,
  target: string,
  caseInsensitive: boolean
): boolean {
  const source = caseInsensitive ? candidate.toLowerCase() : candidate
  let start = 0
  const len = source.length
  const targetLen = target.length
  while (start < len) {
    const end = source.indexOf('/', start)
    const segEnd = end === -1 ? len : end
    if (segEnd - start === targetLen && source.startsWith(target, start)) {
      return true
    }
    if (end === -1) break
    start = end + 1
  }
  return false
}

function matchesCompiledProtectedRule(
  candidate: string,
  candidateIsWin: boolean,
  rule: CompiledProtectedRule
): boolean {
  const ci = candidateIsWin || rule.forceCi
  if (rule.kind === 'glob') {
    const regex = ci ? rule.ciRegex : rule.csRegex
    if (regex.test(candidate)) return true
    return !rule.hasSlash ? candidateHasSegmentMatchingRegex(candidate, regex) : false
  }
  if (rule.kind === 'basename') {
    return candidateHasExactSegment(candidate, ci ? rule.lower : rule.exact, ci)
  }
  if (ci) {
    const candLower = candidate.toLowerCase()
    if (rule.collapsedLower === '/') return candLower.startsWith('/')
    return candLower === rule.collapsedLower || candLower.startsWith(rule.collapsedLowerSlash)
  }
  if (rule.collapsed === '/') return candidate.startsWith('/')
  return candidate === rule.collapsed || candidate.startsWith(rule.collapsedSlash)
}

export function matchesGlobalProtectedPath(
  targetPath: string,
  protectedPaths: readonly string[],
  options?: { readonly cwd?: string; readonly homeDir?: string }
): string | undefined {
  if (!targetPath || protectedPaths.length === 0 || !targetPath.trim()) return undefined
  const homeDir = options?.homeDir ?? ''
  const cwd = options?.cwd ?? ''
  const compiled = getCompiledProtectedRuleSet(protectedPaths, homeDir)
  if (compiled.rules.length === 0) return undefined

  const cacheable = targetPath.length <= 512 && cwd.length <= 512
  const cacheKey = cacheable ? `${cwd}\0${targetPath}` : ''
  if (cacheable) {
    const hot = compiled.hotResults.get(cacheKey)
    if (hot !== undefined) return hot ?? undefined
    const warm = compiled.warmResults.get(cacheKey)
    if (warm !== undefined) {
      if (compiled.hotResults.size >= MAX_PROTECTED_RESULT_CACHE) {
        compiled.warmResults = compiled.hotResults
        compiled.hotResults = new Map()
      }
      compiled.hotResults.set(cacheKey, warm)
      return warm ?? undefined
    }
  }

  const candidates = resolveCandidatePaths(targetPath, options)
  const candWinFlags = candidates.map((c) => WIN_DRIVE_SLASH_RE.test(c))
  let matchedRule: string | null = null
  for (let r = 0; r < compiled.rules.length; r += 1) {
    const rule = compiled.rules[r]!
    for (let c = 0; c < candidates.length; c += 1) {
      if (matchesCompiledProtectedRule(candidates[c]!, candWinFlags[c]!, rule)) {
        matchedRule = rule.rawRule
        break
      }
    }
    if (matchedRule !== null) break
  }

  if (cacheable) {
    if (compiled.hotResults.size >= MAX_PROTECTED_RESULT_CACHE) {
      compiled.warmResults = compiled.hotResults
      compiled.hotResults = new Map()
    }
    compiled.hotResults.set(cacheKey, matchedRule)
  }
  return matchedRule ?? undefined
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
