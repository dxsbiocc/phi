import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

import {
  READ_ONLY_OUTSIDE_PROJECT_TOOLS,
  isBlockedDirectoryScope,
  isPathCoveredByOutsideDirectoryGrant as isPathCoveredByOutsideDirectoryGrantPure,
  isReadOnlyOutsideProjectTool,
  normalizeGrantedDirectory,
  resolveStaticOutsidePath,
  stripReadSuffix,
  stripTrailingSeparatorsPosix,
  stripTrailingSeparatorsWin32,
  type OutsideProjectGrantMatchOptions
} from '../../shared/tool-policy'

export { READ_ONLY_OUTSIDE_PROJECT_TOOLS, isReadOnlyOutsideProjectTool }
export type { OutsideProjectGrantMatchOptions }

export interface InferOutsideProjectDirectoryScopeOptions {
  cwd?: string
  homeDir?: string
  isExistingDirectory?: (targetPath: string) => boolean
  isExistingFile?: (targetPath: string) => boolean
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

function basenameLooksLikeFile(name: string): boolean {
  if (!name || name === '.' || name === '..') return false
  if (EXTENSIONLESS_FILENAMES.has(name)) return true
  // Standard file extension with a leading letter (avoids versioned folders like `python3.11` or `v1.0.0`).
  if (/^[^.].*\.[A-Za-z][A-Za-z0-9_-]{0,11}$/.test(name)) return true
  // Compound dotfiles like `.nextflow.log` or `.env.local` (avoids `.git`, `.phi`, `.nextflow`).
  if (/^\.[^.]+\.[A-Za-z][A-Za-z0-9_-]{0,11}$/.test(name)) return true
  return false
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
  const resolved = resolveStaticOutsidePath(stripped, options.cwd, homeDir)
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

/**
 * Checks whether an outside-project path (including glob or `:raw`/`:line` forms)
 * falls strictly within a previously granted directory scope.
 */
export function isPathCoveredByOutsideDirectoryGrant(
  outsidePath: string,
  grantedDir: string,
  options: OutsideProjectGrantMatchOptions = {}
): boolean {
  return isPathCoveredByOutsideDirectoryGrantPure(outsidePath, grantedDir, {
    cwd: options.cwd,
    homeDir: options.homeDir ?? homedir(),
    ...(options.toolName !== undefined ? { toolName: options.toolName } : {})
  })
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
    const matchOptions: OutsideProjectGrantMatchOptions = { cwd, homeDir, toolName }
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
