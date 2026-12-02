import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

export const READ_ONLY_OUTSIDE_PROJECT_TOOLS = new Set(['read', 'glob', 'grep', 'ast_grep'])

export function isReadOnlyOutsideProjectTool(toolName: string): boolean {
  return READ_ONLY_OUTSIDE_PROJECT_TOOLS.has(toolName)
}

export interface InferOutsideProjectDirectoryScopeOptions {
  cwd?: string
  homeDir?: string
  isExistingDirectory?: (targetPath: string) => boolean
  isExistingFile?: (targetPath: string) => boolean
}

export interface OutsideProjectGrantMatchOptions {
  cwd?: string
  homeDir?: string
}

export interface OutsideProjectApprovalMetadata {
  path: string
  directory?: string
  readOnly: boolean
}

export function describeOutsideProjectApproval(
  toolName: string,
  outsidePath: string,
  cwd?: string
): OutsideProjectApprovalMetadata {
  const readOnly = isReadOnlyOutsideProjectTool(toolName)
  const directory = readOnly ? inferOutsideProjectDirectoryScope(outsidePath, { cwd }) : undefined
  return {
    path: outsidePath,
    ...(directory ? { directory } : {}),
    readOnly
  }
}

const MAX_GRANT_SESSIONS = 64
const MAX_GRANT_DIRS_PER_SESSION = 32

const READ_SUFFIX_RE = /:(?:raw|\d+(?:-\d+)?)$/i
const GLOB_METACHAR_RE = /[*?[{]/
const WINDOWS_DRIVE_RE = /^[A-Za-z]:(?:[\\/]|$)/
const WINDOWS_UNC_RE = /^\\\\/

const EXTENSIONLESS_FILENAMES = new Set([
  'Makefile',
  'GNUmakefile',
  'Dockerfile',
  'Containerfile',
  'Vagrantfile',
  'Procfile',
  'Justfile',
  'Rakefile',
  'Gemfile',
  'LICENSE',
  'LICENCE',
  'README',
  'CHANGELOG',
  'CONTRIBUTING',
  'AUTHORS',
  'NOTICE',
  'COPYING',
  '.gitignore',
  '.gitattributes',
  '.dockerignore',
  '.npmrc',
  '.env',
  '.bashrc',
  '.zshrc',
  '.profile'
])

const POSIX_BLOCKED_PREFIX_SEGMENTS = new Set(['etc', 'proc', 'sys', 'dev', 'System'])
const WINDOWS_BLOCKED_TOP_DIRS = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'users',
  'system volume information'
])

function defaultIsExistingDirectory(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory()
  } catch {
    return false
  }
}

function defaultIsExistingFile(targetPath: string): boolean {
  try {
    return statSync(targetPath).isFile()
  } catch {
    return false
  }
}

function isWindowsStylePath(value: string): boolean {
  return WINDOWS_DRIVE_RE.test(value) || WINDOWS_UNC_RE.test(value)
}

function stripReadSuffix(rawPath: string): { path: string; hadReadSuffix: boolean } {
  const trimmed = rawPath.trim()
  const match = READ_SUFFIX_RE.exec(trimmed)
  if (!match) return { path: trimmed, hadReadSuffix: false }
  const stripped = trimmed.slice(0, match.index)
  if (!stripped || /^[A-Za-z]:$/.test(stripped)) {
    return { path: trimmed, hadReadSuffix: false }
  }
  return { path: stripped, hadReadSuffix: true }
}

function expandHomePrefix(targetPath: string, homeDir: string): string {
  if (targetPath === '~') return homeDir
  if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
    const rest = targetPath.slice(2)
    return isWindowsStylePath(homeDir) ? win32.join(homeDir, rest) : posix.join(homeDir, rest)
  }
  return targetPath
}

function stripTrailingSeparatorsPosix(value: string): string {
  const normalized = posix.normalize(value)
  if (normalized === '/') return '/'
  return normalized.replace(/\/+$/, '') || '/'
}

function stripTrailingSeparatorsWin32(value: string): string {
  const normalized = win32.normalize(value.replace(/\//g, '\\'))
  if (/^[A-Za-z]:\\?$/.test(normalized)) {
    return `${normalized[0].toUpperCase()}:\\`
  }
  return `${normalized[0].toUpperCase()}${normalized.slice(1).replace(/\\+$/, '')}`
}

type PathStyle = 'posix' | 'win32'

interface ResolvedTarget {
  style: PathStyle
  normalized: string
  globTruncated: boolean
}

function resolvePosixStaticPath(absolute: string): ResolvedTarget {
  const segments = absolute.split('/').filter((segment) => segment.length > 0)
  const globIndex = segments.findIndex((segment) => GLOB_METACHAR_RE.test(segment))
  if (globIndex >= 0) {
    // Never allow traversal segments (`..`) after a glob wildcard to escape the static prefix.
    if (segments.slice(globIndex).some((segment) => segment === '..')) {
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

function resolveWin32StaticPath(absolute: string): ResolvedTarget | undefined {
  if (WINDOWS_UNC_RE.test(absolute)) return undefined
  const driveMatch = /^([A-Za-z]:)[\\/]?(.*)$/.exec(absolute)
  if (!driveMatch) return undefined
  const drive = `${driveMatch[1][0].toUpperCase()}:`
  const segments = driveMatch[2].split(/[\\/]+/).filter((segment) => segment.length > 0)
  const globIndex = segments.findIndex((segment) => GLOB_METACHAR_RE.test(segment))
  if (globIndex >= 0) {
    if (segments.slice(globIndex).some((segment) => segment === '..')) return undefined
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

function resolveStaticPath(
  cleanedPath: string,
  cwd: string | undefined,
  homeDir: string
): ResolvedTarget | undefined {
  if (!cleanedPath) return undefined
  const expanded = expandHomePrefix(cleanedPath, homeDir)

  if (expanded.startsWith('/')) {
    const resolved = resolvePosixStaticPath(expanded)
    return resolved.normalized ? resolved : undefined
  }
  if (isWindowsStylePath(expanded)) {
    return resolveWin32StaticPath(expanded.replace(/\//g, '\\'))
  }
  if (cwd && cwd.startsWith('/')) {
    const resolved = resolvePosixStaticPath(posix.resolve(cwd, expanded))
    return resolved.normalized ? resolved : undefined
  }
  if (cwd && isWindowsStylePath(cwd)) {
    return resolveWin32StaticPath(win32.resolve(cwd, expanded))
  }
  return undefined
}

function basenameLooksLikeFile(name: string): boolean {
  if (!name || name === '.' || name === '..') return false
  if (EXTENSIONLESS_FILENAMES.has(name)) return true
  // Standard file extension with a leading letter (avoids versioned folders like `python3.11` or `v1.0.0`).
  if (/^[^.].*\.[A-Za-z][A-Za-z0-9_-]{0,11}$/.test(name)) return true
  // Compound dotfiles like `.nextflow.log` or `.env.local` (avoids `.git`, `.phi`, `.nextflow`).
  if (/^\.[^.]+\.[A-Za-z][A-Za-z0-9_-]{0,11}$/.test(name)) return true
  return false
}

function normalizeHomeDirForStyle(homeDir: string, style: PathStyle): string | undefined {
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
  if (POSIX_BLOCKED_PREFIX_SEGMENTS.has(first)) return true
  if ((first === 'home' || first === 'Users') && segments.length === 2) return true
  if (first === 'private' && second === 'etc') return true
  return first === 'private' && segments.length === 2 && (second === 'tmp' || second === 'var')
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

function isBlockedDirectoryScope(
  normalizedDir: string,
  style: PathStyle,
  homeDir: string
): boolean {
  if (!normalizedDir) return true
  return style === 'posix'
    ? isBlockedPosixDirectoryScope(normalizedDir, homeDir)
    : isBlockedWin32DirectoryScope(normalizedDir, homeDir)
}

/**
 * Infers a safe parent directory scope for an outside-project read-only path,
 * or returns `undefined` if the resulting scope would be overly broad.
 */
export function inferOutsideProjectDirectoryScope(
  outsidePath: string,
  options: InferOutsideProjectDirectoryScopeOptions = {}
): string | undefined {
  const { path: stripped, hadReadSuffix } = stripReadSuffix(outsidePath)
  if (!stripped) return undefined

  const homeDir = options.homeDir ?? homedir()
  const resolved = resolveStaticPath(stripped, options.cwd, homeDir)
  if (!resolved) return undefined

  const isDir = options.isExistingDirectory ?? defaultIsExistingDirectory
  const isFile = options.isExistingFile ?? defaultIsExistingFile

  let candidate = resolved.normalized
  if (!resolved.globTruncated) {
    if (!isDir(candidate)) {
      const base =
        resolved.style === 'posix' ? posix.basename(candidate) : win32.basename(candidate)
      if (hadReadSuffix || isFile(candidate) || basenameLooksLikeFile(base)) {
        candidate =
          resolved.style === 'posix'
            ? stripTrailingSeparatorsPosix(posix.dirname(candidate))
            : stripTrailingSeparatorsWin32(win32.dirname(candidate))
      }
    }
  }

  if (isBlockedDirectoryScope(candidate, resolved.style, homeDir)) {
    return undefined
  }
  return candidate
}

function normalizeGrantedDirectory(
  grantedDir: string,
  homeDir: string
): { style: PathStyle; normalized: string } | undefined {
  const trimmed = grantedDir.trim()
  if (!trimmed || GLOB_METACHAR_RE.test(trimmed)) return undefined
  const expanded = expandHomePrefix(trimmed, homeDir)

  if (expanded.startsWith('/')) {
    const normalized = stripTrailingSeparatorsPosix(expanded)
    if (isBlockedDirectoryScope(normalized, 'posix', homeDir)) return undefined
    return { style: 'posix', normalized }
  }
  if (WINDOWS_DRIVE_RE.test(expanded)) {
    const normalized = stripTrailingSeparatorsWin32(expanded)
    if (isBlockedDirectoryScope(normalized, 'win32', homeDir)) return undefined
    return { style: 'win32', normalized }
  }
  return undefined
}

/**
 * Checks whether an outside-project path (including glob or `:raw`/`:line` forms)
 * falls strictly within a previously granted directory scope.
 */
export function isPathCoveredByOutsideDirectoryGrant(
  outsidePath: string,
  grantedDir: string,
  options: OutsideProjectGrantMatchOptions = {}
): boolean {
  const homeDir = options.homeDir ?? homedir()
  const grant = normalizeGrantedDirectory(grantedDir, homeDir)
  if (!grant) return false

  const { path: stripped } = stripReadSuffix(outsidePath)
  if (!stripped) return false

  const resolved = resolveStaticPath(stripped, options.cwd, homeDir)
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

/**
 * In-memory, per-session store for read-only outside-project directory grants.
 * Never persisted to disk; bounded to prevent unbounded memory growth.
 */
export class SessionOutsideProjectGrantStore {
  private readonly grants = new Map<string, Set<string>>()

  grant(sessionId: string, directory: string, options?: OutsideProjectGrantMatchOptions): void {
    if (!sessionId) return
    const normalized = normalizeGrantedDirectory(directory, options?.homeDir ?? homedir())
    if (!normalized) return

    let dirs = this.grants.get(sessionId)
    if (dirs) {
      // Refresh LRU position for this session.
      this.grants.delete(sessionId)
    } else {
      dirs = new Set<string>()
      if (this.grants.size >= MAX_GRANT_SESSIONS) {
        const oldestSession = this.grants.keys().next().value
        if (oldestSession !== undefined) this.grants.delete(oldestSession)
      }
    }
    this.grants.set(sessionId, dirs)

    if (dirs.has(normalized.normalized)) {
      dirs.delete(normalized.normalized)
    } else if (dirs.size >= MAX_GRANT_DIRS_PER_SESSION) {
      const oldestDir = dirs.values().next().value
      if (oldestDir !== undefined) dirs.delete(oldestDir)
    }
    dirs.add(normalized.normalized)
  }

  isAllowed(
    sessionId: string,
    toolName: string,
    outsidePath: string,
    cwd?: string,
    homeDir?: string
  ): boolean {
    if (!sessionId || !isReadOnlyOutsideProjectTool(toolName)) return false
    const dirs = this.grants.get(sessionId)
    if (!dirs || dirs.size === 0) return false
    const matchOptions: OutsideProjectGrantMatchOptions = { cwd, homeDir }
    for (const dir of dirs) {
      if (isPathCoveredByOutsideDirectoryGrant(outsidePath, dir, matchOptions)) {
        return true
      }
    }
    return false
  }

  clearSession(sessionId: string): void {
    this.grants.delete(sessionId)
  }

  list(sessionId: string): string[] {
    return [...(this.grants.get(sessionId) ?? [])]
  }
}
