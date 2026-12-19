import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

import { writeAppLog } from './app-logger'
import { isProtectedReadPath, isProtectedWritePath } from './engine/phi-extension/lib/trust-zones'
import { resolveInsideProject } from './engine/phi-extension/lib/project-path'
import { extractReferencedFilePaths } from '../../shared/inputFileReferences'
import {
  READ_ONLY_OUTSIDE_PROJECT_TOOLS,
  expandHomePrefix,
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

export const OUTSIDE_PROJECT_FILE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'ast_edit'
])

export function isOutsideProjectFileWriteTool(toolName: string): boolean {
  return OUTSIDE_PROJECT_FILE_WRITE_TOOLS.has(toolName)
}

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
  private readonly writeGrants = new Map<string, Set<string>>()

  private addDirectoryGrant(
    store: Map<string, Set<string>>,
    sessionId: string,
    directory: string,
    options?: OutsideProjectGrantMatchOptions
  ): boolean {
    if (!sessionId) return false
    const normalized = normalizeGrantedDirectory(directory, options?.homeDir ?? homedir())
    if (!normalized) return false

    let dirs = store.get(sessionId)
    if (dirs) {
      // Refresh LRU position for this session.
      store.delete(sessionId)
    } else {
      dirs = new Set<string>()
      if (store.size >= MAX_GRANT_SESSIONS) {
        const oldestSession = store.keys().next().value
        if (oldestSession !== undefined) store.delete(oldestSession)
      }
    }
    store.set(sessionId, dirs)

    const existed = dirs.has(normalized.normalized)
    if (existed) {
      dirs.delete(normalized.normalized)
    } else if (dirs.size >= MAX_GRANT_DIRS_PER_SESSION) {
      const oldestDir = dirs.values().next().value
      if (oldestDir !== undefined) dirs.delete(oldestDir)
    }
    dirs.add(normalized.normalized)
    return !existed
  }

  grant(sessionId: string, directory: string, options?: OutsideProjectGrantMatchOptions): void {
    this.addDirectoryGrant(this.grants, sessionId, directory, options)
  }

  grantWrite(
    sessionId: string,
    directory: string,
    options?: OutsideProjectGrantMatchOptions
  ): boolean {
    return this.addDirectoryGrant(this.writeGrants, sessionId, directory, options)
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

  isWriteAllowed(
    sessionId: string,
    toolName: string,
    outsidePath: string,
    cwd?: string,
    homeDir?: string
  ): boolean {
    if (!sessionId || !isOutsideProjectFileWriteTool(toolName)) return false
    const grantedPaths = this.writeGrants.get(sessionId)
    if (!grantedPaths || grantedPaths.size === 0) return false
    const resolvedHome = homeDir ?? homedir()
    const resolved = resolveStaticOutsidePath(outsidePath.trim(), cwd, resolvedHome)
    if (!resolved || resolved.globTruncated) return false
    for (const grantedPath of grantedPaths) {
      const grant = normalizeGrantedDirectory(grantedPath, resolvedHome)
      if (!grant || grant.style !== resolved.style) continue
      if (grant.style === 'posix') {
        if (resolved.normalized === grant.normalized) return true
      } else if (resolved.normalized.toLowerCase() === grant.normalized.toLowerCase()) {
        return true
      }
    }
    return false
  }

  clearSession(sessionId: string): void {
    this.grants.delete(sessionId)
    this.writeGrants.delete(sessionId)
  }

  list(sessionId: string): string[] {
    return [...(this.grants.get(sessionId) ?? [])]
  }

  listWrite(sessionId: string): string[] {
    return [...(this.writeGrants.get(sessionId) ?? [])]
  }
}

export type OutsideProjectGrantListener = (sessionId: string) => void | Promise<void>

export const sharedSessionOutsideProjectGrants = new SessionOutsideProjectGrantStore()
const outsideProjectGrantListeners = new Set<OutsideProjectGrantListener>()
const pendingOutsideGrantSyncs = new Map<string, Promise<void>>()
const MAX_GRANT_REQUEST_MAPPINGS = 256
const grantedSessionByRequestId = new Map<string, string>()

export function clearSessionOutsideProjectGrants(sessionId: string): void {
  sharedSessionOutsideProjectGrants.clearSession(sessionId)
}

export function listSessionOutsideProjectGrants(sessionId: string): string[] {
  return sharedSessionOutsideProjectGrants.list(sessionId)
}

export function hasSessionOutsideProjectGrant(
  sessionId: string,
  toolName: string,
  outsidePath: string,
  cwd?: string
): boolean {
  return sharedSessionOutsideProjectGrants.isAllowed(sessionId, toolName, outsidePath, cwd)
}

function resolveReferencedReadScope(
  filePath: string,
  cwd: string,
  resolvedAgentDir: string | undefined,
  home: string
): string | undefined {
  const expandedPath = expandHomePrefix(filePath, home)
  if (isProtectedReadPath(cwd, expandedPath, resolvedAgentDir, home)) return undefined
  try {
    if (resolveInsideProject(cwd, expandedPath, 'Referenced file').ok) return undefined
  } catch {
    return undefined
  }
  // Grant exact file path by default so dragging a single file never widens to its parent folder.
  // Only grant a directory scope when the user explicitly attached an existing directory.
  try {
    if (statSync(expandedPath).isDirectory()) {
      const directory = inferOutsideProjectDirectoryScope(expandedPath, { cwd, homeDir: home })
      if (!directory || isProtectedReadPath(cwd, directory, resolvedAgentDir, home)) {
        return undefined
      }
      return directory
    }
  } catch {
    // Missing or unreadable path: keep exact file scope only.
  }
  return expandedPath
}

export function grantReferencedFilesReadAccess(input: {
  readonly sessionId: string
  readonly message: string
  readonly cwd: string
  readonly agentDir?: string
  readonly homeDir?: string
}): string[] {
  const { sessionId, message, cwd, agentDir, homeDir } = input
  if (!sessionId || !cwd || !message) return []
  const filePaths = extractReferencedFilePaths(message)
  if (filePaths.length === 0) return []
  const home = homeDir ?? homedir()
  const resolvedAgentDir = agentDir ?? (process.env.PI_CODING_AGENT_DIR || undefined)
  const existing = new Set(sharedSessionOutsideProjectGrants.list(sessionId))
  const granted: string[] = []

  for (const filePath of filePaths) {
    const targetScope = resolveReferencedReadScope(filePath, cwd, resolvedAgentDir, home)
    if (!targetScope) continue
    const normalized = normalizeGrantedDirectory(targetScope, home)
    if (!normalized || existing.has(normalized.normalized)) continue
    sharedSessionOutsideProjectGrants.grant(sessionId, normalized.normalized, {
      cwd,
      homeDir: home
    })
    existing.add(normalized.normalized)
    granted.push(normalized.normalized)
  }

  return granted
}

export interface ExternalFileWriteApprovalCandidate {
  toolName: string
  policyReason?: string
  summary: string
  cwd?: string
  outsideProject?: { path?: string; readOnly?: boolean }
}

const REUSABLE_EXTERNAL_WRITE_POLICY_REASONS: ReadonlySet<string> = new Set([
  'external_user_write',
  'outside_project'
])

function isExplicitPathString(value: string): boolean {
  return (
    value.length > 0 &&
    !value.includes('\0') &&
    !value.includes('\n') &&
    !value.includes('\r') &&
    (value.startsWith('/') ||
      value.startsWith('~/') ||
      value.startsWith('~\\') ||
      /^[A-Za-z]:[\\/]/.test(value))
  )
}

function explicitExternalWriteCandidate(
  request: Readonly<ExternalFileWriteApprovalCandidate>
): string | undefined {
  const outsidePath = request.outsideProject?.path?.trim()
  if (outsidePath && isExplicitPathString(outsidePath)) return outsidePath
  if (request.policyReason !== 'external_user_write') return undefined
  const summaryPath = request.summary.trim()
  return isExplicitPathString(summaryPath) ? summaryPath : undefined
}

export function resolveReusableExternalFileWriteTarget(
  request: Readonly<ExternalFileWriteApprovalCandidate>
): string | undefined {
  if (!isOutsideProjectFileWriteTool(request.toolName)) return undefined
  if (!request.policyReason || !REUSABLE_EXTERNAL_WRITE_POLICY_REASONS.has(request.policyReason)) {
    return undefined
  }
  if (request.outsideProject?.readOnly === true) return undefined
  const candidate = explicitExternalWriteCandidate(request)
  if (!candidate) return undefined
  const agentDir = process.env.PI_CODING_AGENT_DIR || undefined
  return isProtectedWritePath(request.cwd ?? '', candidate, agentDir) ? undefined : candidate
}

export function isReusableExternalFileWriteAllowed(
  request: Readonly<ExternalFileWriteApprovalCandidate & { sessionId?: string }>
): boolean {
  if (!request.sessionId) return false
  const writeTarget = resolveReusableExternalFileWriteTarget(request)
  return Boolean(
    writeTarget &&
    sharedSessionOutsideProjectGrants.isWriteAllowed(
      request.sessionId,
      request.toolName,
      writeTarget,
      request.cwd
    )
  )
}

export function onSessionOutsideProjectGrantChanged(
  listener: OutsideProjectGrantListener
): () => void {
  outsideProjectGrantListeners.add(listener)
  return () => {
    outsideProjectGrantListeners.delete(listener)
  }
}

export function sessionIdForOutsideGrantRequest(requestId: string): string | undefined {
  const sessionId = grantedSessionByRequestId.get(requestId)
  if (sessionId !== undefined) grantedSessionByRequestId.delete(requestId)
  return sessionId
}

export async function waitForOutsideProjectGrantSync(sessionId?: string): Promise<void> {
  if (sessionId) {
    await pendingOutsideGrantSyncs.get(sessionId)
    return
  }
  if (pendingOutsideGrantSyncs.size === 0) return
  await Promise.allSettled([...pendingOutsideGrantSyncs.values()])
}

export function notifyOutsideProjectGrantChanged(
  sessionId: string,
  requestId?: string
): Promise<void> {
  if (requestId) {
    grantedSessionByRequestId.delete(requestId)
    grantedSessionByRequestId.set(requestId, sessionId)
    if (grantedSessionByRequestId.size > MAX_GRANT_REQUEST_MAPPINGS) {
      const oldest = grantedSessionByRequestId.keys().next().value
      if (oldest !== undefined) grantedSessionByRequestId.delete(oldest)
    }
  }
  const pending: Promise<unknown>[] = []
  for (const listener of outsideProjectGrantListeners) {
    try {
      const result = listener(sessionId)
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        pending.push(
          Promise.resolve(result).catch((error) => {
            writeAppLog({
              level: 'warn',
              event: 'outside_project_grant_policy_push_failed',
              sessionId,
              metadata: { reason: error instanceof Error ? error.message : String(error) }
            })
          })
        )
      }
    } catch (error) {
      writeAppLog({
        level: 'warn',
        event: 'outside_project_grant_policy_push_failed',
        sessionId,
        metadata: { reason: error instanceof Error ? error.message : String(error) }
      })
    }
  }
  if (pending.length === 0) return Promise.resolve()
  const tracked = Promise.allSettled(pending).then(() => undefined)
  pendingOutsideGrantSyncs.set(sessionId, tracked)
  void tracked.finally(() => {
    if (pendingOutsideGrantSyncs.get(sessionId) === tracked) {
      pendingOutsideGrantSyncs.delete(sessionId)
    }
    if (requestId && grantedSessionByRequestId.get(requestId) === sessionId) {
      grantedSessionByRequestId.delete(requestId)
    }
  })
  return tracked
}
