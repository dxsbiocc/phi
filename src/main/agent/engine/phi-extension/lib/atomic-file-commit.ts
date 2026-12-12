import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import {
  CanonicalPathLockManager,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_MAX_LOCK_QUEUE,
  ResourceLockTimeoutError,
  normalizeCanonicalPathKey,
  resolveCanonicalFilePath,
  sharedFileCommitLocks,
  type LockAcquireOptions,
  type ResourceLockTimeoutDetails
} from './canonical-path-lock'

export {
  CanonicalPathLockManager,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_MAX_LOCK_QUEUE,
  ResourceLockTimeoutError,
  normalizeCanonicalPathKey,
  resolveCanonicalFilePath,
  sharedFileCommitLocks,
  type LockAcquireOptions,
  type ResourceLockTimeoutDetails
}

export const PHI_RESOURCE_SERIALIZATION_ENV = 'PHI_RESOURCE_SERIALIZATION'
export const DEFAULT_CAS_MAX_RETRIES = 3

export interface ResourceSerializationDiagnostics {
  readonly enabled: boolean
  readonly envVar: typeof PHI_RESOURCE_SERIALIZATION_ENV
  readonly rawValue: string | undefined
}

export interface FileVersionStamp {
  readonly exists: boolean
  readonly mtimeMs: number
  readonly size: number
  readonly sha256: string
}

export interface AtomicCommitConflictDetails {
  readonly code: 'FILE_VERSION_CONFLICT'
  readonly canonicalPath: string
  readonly expectedVersion: FileVersionStamp
  readonly actualVersion: FileVersionStamp
  readonly holderRunId?: string
  readonly runId?: string
  readonly toolCallId?: string
}

export interface AtomicWriteOptions {
  readonly cwd?: string
  readonly mode?: number
  readonly ensureParentDir?: boolean
}

export interface AtomicReadModifyWriteOptions {
  readonly cwd?: string
  readonly expectedVersion?: FileVersionStamp
  readonly maxRetries?: number
  readonly runId?: string
  readonly toolCallId?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly lockManager?: CanonicalPathLockManager
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface AtomicReadModifyWriteResult {
  readonly canonicalPath: string
  readonly previousVersion: FileVersionStamp
  readonly newVersion: FileVersionStamp
  readonly bytes: number
  readonly retries: number
  readonly changed: boolean
}

export interface BatchFileEdit {
  readonly path: string
  readonly expectedVersion?: FileVersionStamp
  readonly apply: (
    currentContent: string,
    currentVersion: FileVersionStamp
  ) => string | Promise<string>
}

export interface AtomicBatchEditOptions {
  readonly cwd?: string
  readonly runId?: string
  readonly toolCallId?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly lockManager?: CanonicalPathLockManager
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface AtomicBatchEditResult {
  readonly files: readonly AtomicReadModifyWriteResult[]
}

const MISSING_VERSION: FileVersionStamp = Object.freeze({
  exists: false,
  mtimeMs: 0,
  size: 0,
  sha256: ''
})

function fsErrorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function sha256Buffer(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

export function isResourceSerializationEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  const raw = env[PHI_RESOURCE_SERIALIZATION_ENV]
  return raw === undefined || raw.trim() !== '0'
}

export function getResourceSerializationDiagnostics(
  env: Readonly<Record<string, string | undefined>> = process.env
): ResourceSerializationDiagnostics {
  const rawValue = env[PHI_RESOURCE_SERIALIZATION_ENV]
  return {
    enabled: isResourceSerializationEnabled(env),
    envVar: PHI_RESOURCE_SERIALIZATION_ENV,
    rawValue
  }
}

export class AtomicCommitConflictError extends Error {
  readonly code = 'FILE_VERSION_CONFLICT' as const
  readonly details: AtomicCommitConflictDetails

  constructor(details: AtomicCommitConflictDetails, message?: string) {
    const holderNote = details.holderRunId ? ` (last updated by run "${details.holderRunId}")` : ''
    super(
      message ??
        `File version conflict on "${details.canonicalPath}"${holderNote}: ` +
          'the file changed on disk since it was last read. Re-read the file before retrying.'
    )
    this.name = 'AtomicCommitConflictError'
    this.details = details
  }
}

export function versionsMatch(a: FileVersionStamp, b: FileVersionStamp): boolean {
  if (a.exists !== b.exists) return false
  if (!a.exists) return true
  return (
    a.size === b.size && a.sha256 === b.sha256 && Math.trunc(a.mtimeMs) === Math.trunc(b.mtimeMs)
  )
}

async function readRegularFileFromFd(
  canonicalPath: string
): Promise<{ data: Buffer; version: FileVersionStamp }> {
  const handle = await open(canonicalPath, 'r')
  try {
    const preInfo = await handle.stat()
    if (!preInfo.isFile()) {
      throw Object.assign(new Error(`Not a regular file: ${canonicalPath}`), { code: 'EISDIR' })
    }
    const data = await handle.readFile()
    const postInfo = await handle.stat()
    return {
      data,
      version: {
        exists: true,
        mtimeMs: postInfo.mtimeMs,
        size: data.length,
        sha256: sha256Buffer(data)
      }
    }
  } finally {
    await handle.close()
  }
}

export async function captureFileVersion(
  targetPath: string,
  cwd?: string
): Promise<FileVersionStamp> {
  const canonical = resolveCanonicalFilePath(targetPath, cwd)
  try {
    const { version } = await readRegularFileFromFd(canonical)
    return version
  } catch (error) {
    if (fsErrorCode(error) === 'ENOENT') return MISSING_VERSION
    throw error
  }
}

export function captureFileVersionSync(targetPath: string, cwd?: string): FileVersionStamp {
  const canonical = resolveCanonicalFilePath(targetPath, cwd)
  let fd: number | undefined
  try {
    fd = openSync(canonical, 'r')
    const preInfo = fstatSync(fd)
    if (!preInfo.isFile()) {
      throw Object.assign(new Error(`Not a regular file: ${canonical}`), { code: 'EISDIR' })
    }
    const data = readFileSync(fd)
    const postInfo = fstatSync(fd)
    return {
      exists: true,
      mtimeMs: postInfo.mtimeMs,
      size: data.length,
      sha256: sha256Buffer(data)
    }
  } catch (error) {
    if (fsErrorCode(error) === 'ENOENT') return MISSING_VERSION
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

async function resolveTargetFileMode(
  canonicalPath: string,
  explicitMode?: number
): Promise<number> {
  if (explicitMode !== undefined) return explicitMode
  try {
    const info = await stat(canonicalPath)
    return info.mode & 0o777
  } catch (error) {
    if (fsErrorCode(error) === 'ENOENT') return 0o644
    throw error
  }
}

/**
 * Atomically writes `content` to `targetPath` via a sibling temporary file +
 * `fsync` + `rename`, preserving existing permissions when overwriting.
 */
export async function atomicWriteFile(
  targetPath: string,
  content: string | Buffer,
  options: AtomicWriteOptions = {}
): Promise<FileVersionStamp> {
  const canonicalPath = options.cwd
    ? resolveCanonicalFilePath(targetPath, options.cwd)
    : resolveCanonicalFilePath(targetPath)
  const parentDir = dirname(canonicalPath)
  if (options.ensureParentDir !== false) {
    await mkdir(parentDir, { recursive: true })
  }
  const mode = await resolveTargetFileMode(canonicalPath, options.mode)
  const payload = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  const tempPath = join(parentDir, `.phi-atomic.${process.pid}.${randomUUID()}.tmp`)
  const handle = await open(tempPath, 'wx', 0o600)
  let committed = false
  try {
    await handle.writeFile(payload)
    await handle.sync()
    if (process.platform !== 'win32') {
      await handle.chmod(mode)
    }
    const info = await handle.stat()
    await handle.close()
    await rename(tempPath, canonicalPath)
    committed = true
    return {
      exists: true,
      mtimeMs: info.mtimeMs,
      size: payload.length,
      sha256: sha256Buffer(payload)
    }
  } finally {
    await handle.close().catch(() => undefined)
    if (!committed) {
      await rm(tempPath, { force: true }).catch(() => undefined)
    }
  }
}

async function readTextAndVersion(
  canonicalPath: string
): Promise<{ content: string; version: FileVersionStamp }> {
  try {
    const { data, version } = await readRegularFileFromFd(canonicalPath)
    return { content: data.toString('utf8'), version }
  } catch (error) {
    if (fsErrorCode(error) === 'ENOENT') {
      return { content: '', version: MISSING_VERSION }
    }
    throw error
  }
}

function buildConflictError(
  canonicalPath: string,
  expectedVersion: FileVersionStamp,
  actualVersion: FileVersionStamp,
  locks: CanonicalPathLockManager,
  options: { runId?: string; toolCallId?: string }
): AtomicCommitConflictError {
  const holderRunId = locks.getLastWriter(canonicalPath)
  return new AtomicCommitConflictError({
    code: 'FILE_VERSION_CONFLICT',
    canonicalPath,
    expectedVersion,
    actualVersion,
    ...(holderRunId ? { holderRunId } : {}),
    ...(options.runId ? { runId: options.runId } : {}),
    ...(options.toolCallId ? { toolCallId: options.toolCallId } : {})
  })
}

function buildLockOptions(options: {
  runId?: string
  toolCallId?: string
  timeoutMs?: number
  signal?: AbortSignal
}): LockAcquireOptions {
  return {
    ...(options.runId ? { runId: options.runId } : {}),
    ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {})
  }
}

async function legacyReadModifyWrite(
  canonicalPath: string,
  transform: (currentContent: string, currentVersion: FileVersionStamp) => string | Promise<string>
): Promise<AtomicReadModifyWriteResult> {
  const { content, version } = await readTextAndVersion(canonicalPath)
  const next = await transform(content, version)
  if (version.exists && next === content) {
    return {
      canonicalPath,
      previousVersion: version,
      newVersion: version,
      bytes: Buffer.byteLength(next, 'utf8'),
      retries: 0,
      changed: false
    }
  }
  const newVersion = await atomicWriteFile(canonicalPath, next)
  return {
    canonicalPath,
    previousVersion: version,
    newVersion,
    bytes: Buffer.byteLength(next, 'utf8'),
    retries: 0,
    changed: true
  }
}

async function attemptCasCommit(params: {
  canonicalPath: string
  transform: (currentContent: string, currentVersion: FileVersionStamp) => string | Promise<string>
  options: AtomicReadModifyWriteOptions
  locks: CanonicalPathLockManager
  attempt: number
  maxRetries: number
}): Promise<AtomicReadModifyWriteResult | undefined> {
  const { canonicalPath, transform, options, locks, attempt, maxRetries } = params
  const { content, version } = await readTextAndVersion(canonicalPath)
  if (options.expectedVersion && !versionsMatch(options.expectedVersion, version)) {
    throw buildConflictError(canonicalPath, options.expectedVersion, version, locks, options)
  }
  const next = await transform(content, version)
  const latestVersion = await captureFileVersion(canonicalPath)
  if (!versionsMatch(version, latestVersion)) {
    if (options.expectedVersion || attempt >= maxRetries) {
      throw buildConflictError(
        canonicalPath,
        options.expectedVersion ?? version,
        latestVersion,
        locks,
        options
      )
    }
    return undefined
  }
  if (version.exists && next === content) {
    return {
      canonicalPath,
      previousVersion: version,
      newVersion: version,
      bytes: Buffer.byteLength(next, 'utf8'),
      retries: attempt,
      changed: false
    }
  }
  const newVersion = await atomicWriteFile(canonicalPath, next)
  locks.recordLastWriter(canonicalPath, options.runId)
  return {
    canonicalPath,
    previousVersion: version,
    newVersion,
    bytes: Buffer.byteLength(next, 'utf8'),
    retries: attempt,
    changed: true
  }
}

/**
 * Performs a CAS-checked atomic read-modify-write on `targetPath`:
 * 1. Canonicalizes path (resolving symlinks, `..`, `/var` -> `/private/var`).
 * 2. Acquires the per-canonical-path commit lock.
 * 3. Reads current content + `(mtimeMs, size, sha256)` version stamp.
 * 4. Fails explicitly with `AtomicCommitConflictError` if caller's `expectedVersion`
 *    does not match disk.
 * 5. Re-checks version immediately before atomic temp-file + `rename` commit;
 *    retries bounded times if an out-of-process writer raced during `transform`.
 */
export async function atomicReadModifyWrite(
  targetPath: string,
  transform: (currentContent: string, currentVersion: FileVersionStamp) => string | Promise<string>,
  options: AtomicReadModifyWriteOptions = {}
): Promise<AtomicReadModifyWriteResult> {
  const canonicalPath = resolveCanonicalFilePath(targetPath, options.cwd)
  if (!isResourceSerializationEnabled(options.env)) {
    return legacyReadModifyWrite(canonicalPath, transform)
  }
  const locks = options.lockManager ?? sharedFileCommitLocks
  const rawRetries = options.maxRetries
  const maxRetries =
    typeof rawRetries === 'number' && Number.isFinite(rawRetries)
      ? Math.max(0, Math.trunc(rawRetries))
      : DEFAULT_CAS_MAX_RETRIES
  const release = await locks.acquire(canonicalPath, buildLockOptions(options))
  try {
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const committed = await attemptCasCommit({
        canonicalPath,
        transform,
        options,
        locks,
        attempt,
        maxRetries
      })
      if (committed) return committed
    }
    throw new Error(`Unexpected retry exhaustion for "${canonicalPath}"`)
  } finally {
    release()
  }
}

interface GroupedFileEdits {
  readonly canonicalPath: string
  readonly edits: BatchFileEdit[]
}

interface PlannedFileEdit {
  readonly canonicalPath: string
  readonly previousVersion: FileVersionStamp
  readonly originalContent: string
  readonly nextContent: string
}

function groupEditsByCanonicalPath(
  edits: readonly BatchFileEdit[],
  cwd?: string
): GroupedFileEdits[] {
  const byKey = new Map<string, GroupedFileEdits>()
  for (const edit of edits) {
    const canonicalPath = resolveCanonicalFilePath(edit.path, cwd)
    const key = normalizeCanonicalPathKey(canonicalPath)
    let group = byKey.get(key)
    if (!group) {
      group = { canonicalPath, edits: [] }
      byKey.set(key, group)
    }
    group.edits.push(edit)
  }
  return [...byKey.values()]
}

async function computeGroupedEditPlan(
  groups: readonly GroupedFileEdits[],
  locks: CanonicalPathLockManager,
  options: AtomicBatchEditOptions,
  checkExpectedVersion: boolean
): Promise<PlannedFileEdit[]> {
  const planned: PlannedFileEdit[] = []
  for (const group of groups) {
    const { content, version } = await readTextAndVersion(group.canonicalPath)
    let working = content
    for (const edit of group.edits) {
      if (
        checkExpectedVersion &&
        edit.expectedVersion &&
        !versionsMatch(edit.expectedVersion, version)
      ) {
        throw buildConflictError(group.canonicalPath, edit.expectedVersion, version, locks, options)
      }
      working = await edit.apply(working, version)
    }
    planned.push({
      canonicalPath: group.canonicalPath,
      previousVersion: version,
      originalContent: content,
      nextContent: working
    })
  }
  return planned
}

async function verifyPlannedVersions(
  planned: readonly PlannedFileEdit[],
  locks: CanonicalPathLockManager,
  options: AtomicBatchEditOptions
): Promise<void> {
  for (const item of planned) {
    const latest = await captureFileVersion(item.canonicalPath)
    if (!versionsMatch(item.previousVersion, latest)) {
      throw buildConflictError(item.canonicalPath, item.previousVersion, latest, locks, options)
    }
  }
}

async function commitPlannedEdits(
  planned: readonly PlannedFileEdit[],
  locks: CanonicalPathLockManager,
  enabled: boolean,
  runId?: string
): Promise<AtomicReadModifyWriteResult[]> {
  const results: AtomicReadModifyWriteResult[] = []
  for (const item of planned) {
    if (item.previousVersion.exists && item.nextContent === item.originalContent) {
      results.push({
        canonicalPath: item.canonicalPath,
        previousVersion: item.previousVersion,
        newVersion: item.previousVersion,
        bytes: Buffer.byteLength(item.nextContent, 'utf8'),
        retries: 0,
        changed: false
      })
      continue
    }
    const newVersion = await atomicWriteFile(item.canonicalPath, item.nextContent)
    if (enabled) locks.recordLastWriter(item.canonicalPath, runId)
    results.push({
      canonicalPath: item.canonicalPath,
      previousVersion: item.previousVersion,
      newVersion,
      bytes: Buffer.byteLength(item.nextContent, 'utf8'),
      retries: 0,
      changed: true
    })
  }
  return results
}

/**
 * Aggregates batch edits by canonical path so each target file is committed
 * once via `atomicWriteFile`. All edits are validated and computed in memory
 * before any file is written, and multi-file locks are acquired in sorted
 * canonical-key order to prevent deadlocks.
 */
export async function atomicBatchEdit(
  edits: readonly BatchFileEdit[],
  options: AtomicBatchEditOptions = {}
): Promise<AtomicBatchEditResult> {
  if (edits.length === 0) return { files: [] }
  const groups = groupEditsByCanonicalPath(edits, options.cwd)
  const locks = options.lockManager ?? sharedFileCommitLocks
  const enabled = isResourceSerializationEnabled(options.env)
  const release = enabled
    ? await locks.acquireMany(
        groups.map((group) => group.canonicalPath),
        buildLockOptions(options)
      )
    : () => undefined
  try {
    const planned = await computeGroupedEditPlan(groups, locks, options, enabled)
    if (enabled) await verifyPlannedVersions(planned, locks, options)
    const files = await commitPlannedEdits(planned, locks, enabled, options.runId)
    return { files }
  } finally {
    release()
  }
}
