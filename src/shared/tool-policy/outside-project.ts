import type { OutsideProjectGrant } from './types'

export const READ_ONLY_OUTSIDE_PROJECT_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'glob',
  'grep',
  'find',
  'ast_grep'
])

const READ_ONLY_TOOL_LIST = ['read', 'glob', 'grep', 'find', 'ast_grep'] as const

export function isReadOnlyOutsideProjectTool(toolName: string): boolean {
  return READ_ONLY_OUTSIDE_PROJECT_TOOLS.has(toolName)
}

export interface OutsideProjectGrantMatchOptions {
  readonly cwd?: string
  readonly homeDir?: string
  readonly toolName?: string
}

export type OutsidePathStyle = 'posix' | 'win32'

export interface ResolvedOutsideStaticPath {
  readonly style: OutsidePathStyle
  readonly normalized: string
  readonly globTruncated: boolean
}

const READ_SUFFIX_RE = /:(?:raw|\d+(?:-\d+)?)$/i
const EXTGLOB_RE = /[?*+@!]\(/
const GLOB_METACHAR_RE = /[*?[{]|[?*+@!]\(/
const WINDOWS_DRIVE_RE = /^[A-Za-z]:(?:[\\/]|$)/
const WINDOWS_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/]|$)/
const WINDOWS_UNC_RE = /^\\\\/

const POSIX_BLOCKED_PREFIX_SEGMENTS = new Set(['etc', 'proc', 'sys', 'dev', 'system'])
const WINDOWS_BLOCKED_TOP_DIRS = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'users',
  'system volume information'
])

export function isWindowsStylePath(value: string): boolean {
  return WINDOWS_DRIVE_RE.test(value) || WINDOWS_UNC_RE.test(value)
}

export function stripReadSuffix(rawPath: string): { path: string; hadReadSuffix: boolean } {
  const trimmed = rawPath.trim()
  if (!trimmed.includes(':')) return { path: trimmed, hadReadSuffix: false }
  const match = READ_SUFFIX_RE.exec(trimmed)
  if (!match) return { path: trimmed, hadReadSuffix: false }
  const stripped = trimmed.slice(0, match.index)
  if (!stripped || /^[A-Za-z]:$/.test(stripped)) {
    return { path: trimmed, hadReadSuffix: false }
  }
  return { path: stripped, hadReadSuffix: true }
}

/**
 * Fast ASCII check for an already-canonical, metacharacter-free POSIX absolute path
 * (e.g. `/Users/demo/datasets/cohort1/counts.tsv`). Avoids `.split('/')`, `.filter()`,
 * `stack.join('/')`, and regex execution on the 95%+ common path.
 */
function isFastCanonicalPosixStaticPath(value: string): boolean {
  const len = value.length
  if (len <= 1 || value.charCodeAt(0) !== 47 /* / */) return false
  if (value.charCodeAt(len - 1) === 47) return false
  let prev = 47
  for (let i = 1; i < len; i += 1) {
    const code = value.charCodeAt(i)
    if (
      code === 0 ||
      code === 42 /* * */ ||
      code === 63 /* ? */ ||
      code === 91 /* [ */ ||
      code === 123 /* { */ ||
      code === 40 /* ( */
    ) {
      return false
    }
    if (code === 47) {
      if (prev === 47) return false // '//'
    } else if (code === 46 /* . */ && prev === 47) {
      const next = i + 1 < len ? value.charCodeAt(i + 1) : 47
      if (next === 47) return false // '/.' or '/./'
      if (next === 46) {
        const afterNext = i + 2 < len ? value.charCodeAt(i + 2) : 47
        if (afterNext === 47) return false // '/..' or '/../'
      }
    }
    prev = code
  }
  return true
}

function normalizePosixAbsolute(value: string): string {
  if (value === '/') return '/'
  if (isFastCanonicalPosixStaticPath(value)) return value
  const rawSegments = value.split('/')
  const stack: string[] = []
  for (const segment of rawSegments) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  return stack.length === 0 ? '/' : `/${stack.join('/')}`
}

export function stripTrailingSeparatorsPosix(value: string): string {
  if (value.startsWith('/')) return normalizePosixAbsolute(value)
  const rawSegments = value.split('/')
  const stack: string[] = []
  for (const segment of rawSegments) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop()
      else stack.push('..')
      continue
    }
    stack.push(segment)
  }
  return stack.join('/') || '.'
}

export function stripTrailingSeparatorsWin32(value: string): string {
  const unified = value.includes('/') ? value.replace(/\//g, '\\') : value
  const match = /^([A-Za-z]:)(?:\\(.*))?$/.exec(unified)
  if (!match) return unified.replace(/\\+$/, '')
  const drive = `${match[1][0].toUpperCase()}:`
  const rest = match[2] ?? ''
  const stack: string[] = []
  for (const segment of rest.split('\\')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  return stack.length === 0 ? `${drive}\\` : `${drive}\\${stack.join('\\')}`
}

export function expandHomePrefix(targetPath: string, homeDir: string): string {
  if (!homeDir || targetPath.charCodeAt(0) !== 126 /* ~ */) return targetPath
  if (targetPath === '~') return homeDir
  if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
    const rest = targetPath.slice(2)
    if (isWindowsStylePath(homeDir)) {
      const base = stripTrailingSeparatorsWin32(homeDir)
      return base.endsWith('\\')
        ? `${base}${rest.replace(/\//g, '\\')}`
        : `${base}\\${rest.replace(/\//g, '\\')}`
    }
    const base = stripTrailingSeparatorsPosix(homeDir)
    return base === '/' ? `/${rest}` : `${base}/${rest}`
  }
  return targetPath
}

function hasBalancedFlatBraces(segment: string): boolean {
  let braceDepth = 0
  for (const ch of segment) {
    if (ch === '{') {
      braceDepth += 1
      if (braceDepth > 1) return false
    } else if (ch === '}') {
      braceDepth -= 1
      if (braceDepth < 0) return false
    }
  }
  return braceDepth === 0
}

function hasUnsafeBraceSegment(segment: string): boolean {
  if (segment.includes('[') || segment.includes(']')) return true
  if (segment.startsWith('.') || segment.endsWith('.') || !hasBalancedFlatBraces(segment)) {
    return true
  }
  for (const match of segment.matchAll(/\{([^{}]*)\}/g)) {
    const body = match[1]
    if (/[./\\]/.test(body)) return true
    if (body.split(',').some((item) => item.length === 0)) return true
  }
  return false
}

function hasUnsafeBracketSegment(segment: string): boolean {
  if (segment.startsWith('.') || segment.endsWith('.')) return true
  let bracketDepth = 0
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth -= 1
    if (bracketDepth < 0) return true
  }
  if (bracketDepth !== 0) return true
  const literalRemainder = segment.replace(/\[[^\]]*\]/g, '').replace(/[*?\\]/g, '')
  return /^\.*$/.test(literalRemainder)
}

function hasUnsafeBraceOrBracketTraversal(segment: string, style: OutsidePathStyle): boolean {
  if (segment.includes('..') || EXTGLOB_RE.test(segment)) return true
  if (style === 'posix' && segment.includes('\\')) return true
  if ((segment.includes('{') || segment.includes('}')) && hasUnsafeBraceSegment(segment)) {
    return true
  }
  if ((segment.includes('[') || segment.includes(']')) && hasUnsafeBracketSegment(segment)) {
    return true
  }
  return false
}

function resolvePosixStaticPath(absolute: string): ResolvedOutsideStaticPath {
  if (isFastCanonicalPosixStaticPath(absolute)) {
    return { style: 'posix', normalized: absolute, globTruncated: false }
  }
  const segments = absolute.split('/').filter((segment) => segment.length > 0)
  const globIndex = segments.findIndex((segment) => GLOB_METACHAR_RE.test(segment))
  if (globIndex >= 0) {
    // Never allow traversal segments (`..`, `{a,..}`, `.[.]`, extglobs) at or after a glob wildcard.
    if (
      segments
        .slice(globIndex)
        .some((segment) => hasUnsafeBraceOrBracketTraversal(segment, 'posix'))
    ) {
      return { style: 'posix', normalized: '', globTruncated: true }
    }
    const prefix = globIndex === 0 ? '/' : `/${segments.slice(0, globIndex).join('/')}`
    return {
      style: 'posix',
      normalized: stripTrailingSeparatorsPosix(prefix),
      globTruncated: true
    }
  }
  return {
    style: 'posix',
    normalized: stripTrailingSeparatorsPosix(absolute),
    globTruncated: false
  }
}

function resolveWin32StaticPath(absolute: string): ResolvedOutsideStaticPath | undefined {
  if (WINDOWS_UNC_RE.test(absolute)) return undefined
  const driveMatch = /^([A-Za-z]:)[\\/]?(.*)$/.exec(absolute)
  if (!driveMatch) return undefined
  const drive = `${driveMatch[1][0].toUpperCase()}:`
  const segments = driveMatch[2].split(/[\\/]+/).filter((segment) => segment.length > 0)
  const globIndex = segments.findIndex((segment) => GLOB_METACHAR_RE.test(segment))
  if (globIndex >= 0) {
    if (
      segments
        .slice(globIndex)
        .some((segment) => hasUnsafeBraceOrBracketTraversal(segment, 'win32'))
    ) {
      return undefined
    }
    const prefix =
      globIndex === 0 ? `${drive}\\` : `${drive}\\${segments.slice(0, globIndex).join('\\')}`
    return {
      style: 'win32',
      normalized: stripTrailingSeparatorsWin32(prefix),
      globTruncated: true
    }
  }
  return {
    style: 'win32',
    normalized: stripTrailingSeparatorsWin32(absolute),
    globTruncated: false
  }
}

function resolveNonEmptyPosixStaticPath(absolute: string): ResolvedOutsideStaticPath | undefined {
  const resolved = resolvePosixStaticPath(absolute)
  return resolved.normalized ? resolved : undefined
}

function resolveRelativeOutsidePath(
  expanded: string,
  cwd: string | undefined
): ResolvedOutsideStaticPath | undefined {
  if (!cwd) return undefined
  if (cwd.startsWith('/')) return resolveNonEmptyPosixStaticPath(`${cwd}/${expanded}`)
  if (!isWindowsStylePath(cwd) || WINDOWS_UNC_RE.test(cwd)) return undefined
  const base = stripTrailingSeparatorsWin32(cwd)
  const suffix = expanded.replace(/\//g, '\\')
  const combined = base.endsWith('\\') ? `${base}${suffix}` : `${base}\\${suffix}`
  return resolveWin32StaticPath(combined)
}

export function resolveStaticOutsidePath(
  cleanedPath: string,
  cwd: string | undefined,
  homeDir: string
): ResolvedOutsideStaticPath | undefined {
  if (!cleanedPath || cleanedPath.includes('\0') || cwd?.includes('\0')) return undefined
  const expanded = expandHomePrefix(cleanedPath, homeDir)
  if (expanded.includes('\0')) return undefined

  if (expanded.startsWith('/')) return resolveNonEmptyPosixStaticPath(expanded)
  // Check UNC (`\\server\share`, bare `\\`, `\\server`) before rejecting root-relative (`\...`)
  // and drive-relative (`D:foo`) paths so none of them can fall through as relative to `cwd`.
  if (
    WINDOWS_UNC_RE.test(expanded) ||
    WINDOWS_DRIVE_RELATIVE_RE.test(expanded) ||
    expanded.startsWith('\\')
  ) {
    return undefined
  }
  if (isWindowsStylePath(expanded)) {
    return resolveWin32StaticPath(expanded.replace(/\//g, '\\'))
  }
  return resolveRelativeOutsidePath(expanded, cwd)
}

function normalizeHomeDirForStyle(homeDir: string, style: OutsidePathStyle): string | undefined {
  if (!homeDir) return undefined
  if (style === 'posix' && homeDir.startsWith('/')) {
    return stripTrailingSeparatorsPosix(homeDir)
  }
  if (style === 'win32' && WINDOWS_DRIVE_RE.test(homeDir)) {
    return stripTrailingSeparatorsWin32(homeDir).toLowerCase()
  }
  return undefined
}

function isBlockedPosixDirectoryScope(normalizedDir: string, homeDir: string): boolean {
  const normalizedHome = normalizeHomeDirForStyle(homeDir, 'posix')
  if (normalizedHome && normalizedDir === normalizedHome) return true

  const segments = normalizedDir.split('/').filter(Boolean)
  // Reject `/` and all single-segment top-level roots (`/etc`, `/var`, `/usr`, `/tmp`, `/home`, `/Users`, `/data2`, etc.).
  if (segments.length < 2) return true

  const [first, second] = segments
  const firstLower = first.toLowerCase()
  const secondLower = second?.toLowerCase()
  if (POSIX_BLOCKED_PREFIX_SEGMENTS.has(firstLower)) return true
  if ((firstLower === 'home' || firstLower === 'users') && segments.length === 2) return true
  if (firstLower === 'private' && secondLower === 'etc') return true
  return (
    firstLower === 'private' &&
    segments.length === 2 &&
    (secondLower === 'tmp' || secondLower === 'var')
  )
}

function isBlockedWin32DirectoryScope(normalizedDir: string, homeDir: string): boolean {
  const lower = normalizedDir.toLowerCase()
  const normalizedHome = normalizeHomeDirForStyle(homeDir, 'win32')
  if (normalizedHome && lower === normalizedHome) return true

  const match = /^[a-z]:\\(.*)$/.exec(lower)
  if (!match) return true
  const segments = match[1].split('\\').filter(Boolean)
  if (segments.length === 0) return true

  const [first] = segments
  if (first === 'windows') return true
  if (segments.length === 1 && WINDOWS_BLOCKED_TOP_DIRS.has(first)) return true
  return first === 'users' && segments.length <= 2
}

export function isBlockedDirectoryScope(
  normalizedDir: string,
  style: OutsidePathStyle,
  homeDir: string
): boolean {
  if (!normalizedDir) return true
  return style === 'posix'
    ? isBlockedPosixDirectoryScope(normalizedDir, homeDir)
    : isBlockedWin32DirectoryScope(normalizedDir, homeDir)
}

export function normalizeGrantedDirectory(
  grantedDir: string,
  homeDir: string
): { style: OutsidePathStyle; normalized: string } | undefined {
  if (typeof grantedDir !== 'string') return undefined
  const trimmed = grantedDir.trim()
  if (!trimmed || trimmed.includes('\0') || GLOB_METACHAR_RE.test(trimmed)) return undefined
  const expanded = expandHomePrefix(trimmed, homeDir)
  if (expanded.includes('\0')) return undefined

  if (expanded.startsWith('/')) {
    const resolved = resolvePosixStaticPath(expanded)
    if (!resolved.normalized || resolved.globTruncated) return undefined
    if (isBlockedDirectoryScope(resolved.normalized, 'posix', homeDir)) return undefined
    return { style: 'posix', normalized: resolved.normalized }
  }
  if (WINDOWS_DRIVE_RE.test(expanded)) {
    const resolved = resolveWin32StaticPath(expanded.replace(/\//g, '\\'))
    if (!resolved || resolved.globTruncated) return undefined
    if (isBlockedDirectoryScope(resolved.normalized, 'win32', homeDir)) return undefined
    return { style: 'win32', normalized: resolved.normalized }
  }
  return undefined
}

export function isValidOutsideProjectGrant(value: unknown): value is OutsideProjectGrant {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.toolName === 'string' &&
    typeof record.directory === 'string' &&
    record.readOnly === true
  )
}

/**
 * Pure check for whether an outside-project path (including glob or `:raw`/`:line` forms)
 * falls strictly within a previously granted directory scope.
 */
export function isPathCoveredByOutsideDirectoryGrant(
  outsidePath: string,
  grantedDir: string,
  options: OutsideProjectGrantMatchOptions = {}
): boolean {
  if (typeof outsidePath !== 'string' || typeof grantedDir !== 'string') return false
  const homeDir = options.homeDir ?? ''
  const grant = normalizeGrantedDirectory(grantedDir, homeDir)
  if (!grant) return false

  const cleaned =
    options.toolName === undefined || options.toolName === 'read'
      ? stripReadSuffix(outsidePath).path
      : outsidePath.trim()
  if (!cleaned) return false

  const resolved = resolveStaticOutsidePath(cleaned, options.cwd, homeDir)
  if (!resolved || resolved.style !== grant.style) return false

  if (grant.style === 'posix') {
    return (
      resolved.normalized === grant.normalized ||
      resolved.normalized.startsWith(`${grant.normalized}/`)
    )
  }

  const targetLower = resolved.normalized.toLowerCase()
  const grantLower = grant.normalized.toLowerCase()
  return targetLower === grantLower || targetLower.startsWith(`${grantLower}\\`)
}

interface ToolDirectoryBuckets {
  readonly posixDirs: Set<string>
  readonly win32Dirs: Set<string>
}

interface GrantSnapshotEntry {
  readonly ref: unknown
  readonly toolName: unknown
  readonly directory: unknown
  readonly readOnly: unknown
}

interface CompiledOutsideGrantSet {
  readonly frozen: boolean
  readonly snapshot: readonly GrantSnapshotEntry[]
  readonly byTool: ReadonlyMap<string, ToolDirectoryBuckets>
  hotResults: Map<string, boolean>
  warmResults: Map<string, boolean>
}

const MAX_HOME_SCOPES_PER_GRANTS = 8
const MAX_CACHED_RESULTS_PER_SCOPE = 256
const MAX_CACHEABLE_PATH_LENGTH = 512

const COMPILED_GRANT_CACHE = new WeakMap<
  readonly OutsideProjectGrant[],
  Map<string, CompiledOutsideGrantSet>
>()

function matchesGrantSnapshot(
  grants: readonly OutsideProjectGrant[],
  compiled: CompiledOutsideGrantSet
): boolean {
  if (compiled.frozen) return true
  const snap = compiled.snapshot
  if (grants.length !== snap.length) return false
  for (let i = 0; i < snap.length; i += 1) {
    const g = grants[i] as unknown
    const s = snap[i]!
    if (g === s.ref) {
      if (g && typeof g === 'object') {
        const rec = g as Record<string, unknown>
        if (
          rec.toolName !== s.toolName ||
          rec.directory !== s.directory ||
          rec.readOnly !== s.readOnly
        ) {
          return false
        }
      }
      continue
    }
    return false
  }
  return true
}

function compileOutsideGrantSet(
  grants: readonly OutsideProjectGrant[],
  homeDir: string
): CompiledOutsideGrantSet {
  const byTool = new Map<string, ToolDirectoryBuckets>()
  for (const tool of READ_ONLY_TOOL_LIST) {
    byTool.set(tool, { posixDirs: new Set<string>(), win32Dirs: new Set<string>() })
  }

  const snapshot: GrantSnapshotEntry[] = new Array(grants.length)
  for (let i = 0; i < grants.length; i += 1) {
    const raw = grants[i] as unknown
    if (raw && typeof raw === 'object') {
      const rec = raw as Record<string, unknown>
      snapshot[i] = {
        ref: raw,
        toolName: rec.toolName,
        directory: rec.directory,
        readOnly: rec.readOnly
      }
    } else {
      snapshot[i] = { ref: raw, toolName: undefined, directory: undefined, readOnly: undefined }
    }

    if (!isValidOutsideProjectGrant(raw)) continue
    if (raw.toolName !== '*' && !READ_ONLY_OUTSIDE_PROJECT_TOOLS.has(raw.toolName)) continue
    const normalized = normalizeGrantedDirectory(raw.directory, homeDir)
    if (!normalized) continue

    const dirValue =
      normalized.style === 'win32' ? normalized.normalized.toLowerCase() : normalized.normalized
    if (raw.toolName === '*') {
      for (const tool of READ_ONLY_TOOL_LIST) {
        const bucket = byTool.get(tool)!
        if (normalized.style === 'posix') bucket.posixDirs.add(dirValue)
        else bucket.win32Dirs.add(dirValue)
      }
    } else {
      const bucket = byTool.get(raw.toolName)!
      if (normalized.style === 'posix') bucket.posixDirs.add(dirValue)
      else bucket.win32Dirs.add(dirValue)
    }
  }

  return {
    frozen: Object.isFrozen(grants) && snapshot.every((s) => !s.ref || Object.isFrozen(s.ref)),
    snapshot,
    byTool,
    hotResults: new Map(),
    warmResults: new Map()
  }
}

function getCompiledOutsideGrantSet(
  grants: readonly OutsideProjectGrant[],
  homeDir: string
): CompiledOutsideGrantSet {
  let byHome = COMPILED_GRANT_CACHE.get(grants)
  if (!byHome) {
    byHome = new Map()
    COMPILED_GRANT_CACHE.set(grants, byHome)
  }
  const existing = byHome.get(homeDir)
  if (existing && matchesGrantSnapshot(grants, existing)) {
    return existing
  }
  if (byHome.size >= MAX_HOME_SCOPES_PER_GRANTS) {
    byHome.clear()
  }
  const compiled = compileOutsideGrantSet(grants, homeDir)
  byHome.set(homeDir, compiled)
  return compiled
}

function matchesAncestorInPosixSet(normalizedPath: string, dirs: ReadonlySet<string>): boolean {
  if (dirs.size === 0) return false
  if (dirs.has(normalizedPath)) return true
  let slashIdx = normalizedPath.indexOf('/', 1)
  while (slashIdx !== -1) {
    if (dirs.has(normalizedPath.slice(0, slashIdx))) return true
    slashIdx = normalizedPath.indexOf('/', slashIdx + 1)
  }
  return false
}

function matchesAncestorInWin32Set(normalizedPath: string, dirs: ReadonlySet<string>): boolean {
  if (dirs.size === 0) return false
  const lower = normalizedPath.toLowerCase()
  if (dirs.has(lower)) return true
  let slashIdx = lower.indexOf('\\', 3)
  while (slashIdx !== -1) {
    if (dirs.has(lower.slice(0, slashIdx))) return true
    slashIdx = lower.indexOf('\\', slashIdx + 1)
  }
  return false
}

export function matchesOutsideProjectGrants(
  grants: readonly OutsideProjectGrant[] | undefined,
  toolName: string,
  outsidePath: string,
  options: OutsideProjectGrantMatchOptions = {}
): boolean {
  if (
    !Array.isArray(grants) ||
    grants.length === 0 ||
    typeof outsidePath !== 'string' ||
    !isReadOnlyOutsideProjectTool(toolName)
  ) {
    return false
  }

  const homeDir = options.homeDir ?? ''
  const cwd = options.cwd ?? ''
  const compiled = getCompiledOutsideGrantSet(grants, homeDir)
  const bucket = compiled.byTool.get(toolName)
  if (!bucket || (bucket.posixDirs.size === 0 && bucket.win32Dirs.size === 0)) {
    return false
  }

  const cacheable = outsidePath.length <= MAX_CACHEABLE_PATH_LENGTH && cwd.length <= 512
  const cacheKey = cacheable ? `${toolName}\0${cwd}\0${outsidePath}` : ''
  if (cacheable) {
    const hot = compiled.hotResults.get(cacheKey)
    if (hot !== undefined) return hot
    const warm = compiled.warmResults.get(cacheKey)
    if (warm !== undefined) {
      if (compiled.hotResults.size >= MAX_CACHED_RESULTS_PER_SCOPE) {
        compiled.warmResults = compiled.hotResults
        compiled.hotResults = new Map()
      }
      compiled.hotResults.set(cacheKey, warm)
      return warm
    }
  }

  const cleaned = toolName === 'read' ? stripReadSuffix(outsidePath).path : outsidePath.trim()
  let matched = false
  if (cleaned) {
    const resolved = resolveStaticOutsidePath(cleaned, options.cwd, homeDir)
    if (resolved) {
      matched =
        resolved.style === 'posix'
          ? matchesAncestorInPosixSet(resolved.normalized, bucket.posixDirs)
          : matchesAncestorInWin32Set(resolved.normalized, bucket.win32Dirs)
    }
  }

  if (cacheable) {
    if (compiled.hotResults.size >= MAX_CACHED_RESULTS_PER_SCOPE) {
      compiled.warmResults = compiled.hotResults
      compiled.hotResults = new Map()
    }
    compiled.hotResults.set(cacheKey, matched)
  }
  return matched
}
