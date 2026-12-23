import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { PhiSessionManifest } from './session-store'
import { sanitizeContextUsageSnapshot } from '../../../shared/contextUsageTypes'
import { fieldsFromMode, modeFromFields } from '../../../shared/sessionMode'
import {
  manifestStatEquals,
  SessionManifestCache,
  statManifestFile,
  type ManifestStatStamp
} from './manifest-cache'
import {
  assertRuntimeReferenceProject,
  assertKernelRuntimeReferenceProject,
  excludesLocalJournalPath,
  parseKernelRuntimeReference,
  parseRuntimeReference,
  RuntimeReferenceError,
  type KernelRuntimeRef,
  type PhiRuntimeRef
} from './runtime-reference'

// Keep malformed input on disk while exposing only a diagnostic, never an unchecked locator.
const invalidReference = Symbol('invalidRuntimeReference')
type ReadManifest = Omit<PhiSessionManifest, 'runtimeRecoveryError'> & {
  runtimeRecoveryError?: PhiSessionManifest['runtimeRecoveryError']
  [invalidReference]?: unknown
}

export interface PreparedManifestWrite {
  readonly rawJson: string
  readonly parsedRuntimeRef?: PhiRuntimeRef
  readonly parsedKernelRuntimeRef?: KernelRuntimeRef
  readonly hasInvalidRef: boolean
}

const manifestCache = new SessionManifestCache<ReadManifest>()

function cloneManifest(manifest: ReadManifest): ReadManifest {
  const { runtimeRef, kernelRuntimeRef } = manifest
  const cloned = structuredClone(manifest) as ReadManifest
  // parseRuntimeReference / parseKernelRuntimeReference return deeply frozen values;
  // restoring those frozen references preserves Object.isFrozen invariants and prevents mutation.
  if (runtimeRef !== undefined) cloned.runtimeRef = runtimeRef
  if (kernelRuntimeRef !== undefined) cloned.kernelRuntimeRef = kernelRuntimeRef
  if (Object.hasOwn(manifest, invalidReference)) {
    cloned[invalidReference] = structuredClone(manifest[invalidReference])
  }
  return cloned
}

function readKernelReferenceFromRuntimeField(manifest: ReadManifest, raw: unknown): boolean {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    (raw as { kind?: unknown }).kind !== 'phi-kernel'
  ) {
    return false
  }
  try {
    manifest.kernelRuntimeRef = parseKernelRuntimeReference(raw)
    delete manifest.runtimeRef
    assertKernelRuntimeReferenceProject(manifest, manifest.kernelRuntimeRef)
  } catch (error) {
    manifest[invalidReference] = raw
    delete manifest.runtimeRef
    manifest.runtimeRecoveryError = {
      code: error instanceof RuntimeReferenceError ? error.code : 'INVALID_RUNTIME_REFERENCE',
      message: '内核会话定位信息无法验证；本地时间线仍可查看，需要显式恢复'
    }
  }
  return true
}

function validateRuntimeRefField(manifest: ReadManifest, sessionId: string): void {
  const raw = manifest.runtimeRef
  if (readKernelReferenceFromRuntimeField(manifest, raw)) return
  try {
    manifest.runtimeRef = parseRuntimeReference(raw, sessionId)
    assertRuntimeReferenceProject(manifest, manifest.runtimeRef)
  } catch (error) {
    manifest[invalidReference] = raw
    delete manifest.runtimeRef
    manifest.runtimeRecoveryError = {
      code: error instanceof RuntimeReferenceError ? error.code : 'INVALID_RUNTIME_REFERENCE',
      message: '远程会话定位信息无法验证；本地时间线仍可查看，需要显式恢复'
    }
  }
}

function validateKernelRuntimeRefField(manifest: ReadManifest): void {
  try {
    manifest.kernelRuntimeRef = parseKernelRuntimeReference(manifest.kernelRuntimeRef)
    assertKernelRuntimeReferenceProject(manifest, manifest.kernelRuntimeRef)
  } catch (error) {
    delete manifest.kernelRuntimeRef
    manifest.runtimeRecoveryError = {
      code: error instanceof RuntimeReferenceError ? error.code : 'INVALID_RUNTIME_REFERENCE',
      message: '内核会话定位信息无法验证；本地时间线仍可查看，需要显式恢复'
    }
  }
}

function parseManifestJson(rawJson: string, sessionId: string): ReadManifest {
  const manifest = JSON.parse(rawJson) as ReadManifest
  if (manifest.schemaVersion !== 1 || manifest.sessionId !== sessionId) {
    throw new Error('Invalid session manifest identity')
  }
  manifest.workMode ??= fieldsFromMode(modeFromFields(manifest)).workMode
  delete manifest.runtimeRecoveryError
  if (Object.hasOwn(manifest, 'runtimeRef')) {
    validateRuntimeRefField(manifest, sessionId)
  }
  if (Object.hasOwn(manifest, 'kernelRuntimeRef')) {
    validateKernelRuntimeRefField(manifest)
  }
  if (Object.hasOwn(manifest, 'contextUsage')) {
    const sanitized = sanitizeContextUsageSnapshot(manifest.contextUsage)
    if (sanitized) manifest.contextUsage = sanitized
    else delete manifest.contextUsage
  }
  return manifest
}

function loadValidatedManifestEntry(
  path: string,
  sessionId: string
): { readonly rawJson: string; readonly manifest: ReadManifest } {
  let stat: ManifestStatStamp
  try {
    stat = statManifestFile(path)
  } catch (error) {
    manifestCache.delete(path)
    if (isInCachedCwdIndexDir(path)) {
      unindexSessionCwd(cachedCwdIndex!, sessionId)
    }
    throw error
  }
  const cached = manifestCache.getIfFresh(path, stat)
  if (cached) {
    if (cached.manifest.schemaVersion !== 1 || cached.manifest.sessionId !== sessionId) {
      throw new Error('Invalid session manifest identity')
    }
    return cached
  }
  try {
    const rawJson = readFileSync(path, 'utf8')
    const parsed = parseManifestJson(rawJson, sessionId)
    const entry = { stat, rawJson, manifest: parsed }
    manifestCache.set(path, entry)
    if (isInCachedCwdIndexDir(path)) {
      indexSessionCwd(cachedCwdIndex!, sessionId, parsed.cwd)
    }
    return entry
  } catch (error) {
    manifestCache.delete(path)
    if (isInCachedCwdIndexDir(path)) {
      unindexSessionCwd(cachedCwdIndex!, sessionId)
    }
    throw error
  }
}

export function readManifestFileEntry(
  path: string,
  sessionId: string
): { manifest: PhiSessionManifest; rawJson: string } {
  const entry = loadValidatedManifestEntry(path, sessionId)
  return { manifest: cloneManifest(entry.manifest), rawJson: entry.rawJson }
}

export function readManifestFile(path: string, sessionId: string): PhiSessionManifest {
  return readManifestFileEntry(path, sessionId).manifest
}

/**
 * Reads a stat-validated manifest and clones it only when `predicate` matches,
 * avoiding O(N) structuredClone overhead when listing sessions for a single cwd.
 */
export function readManifestFileIfMatches(
  path: string,
  sessionId: string,
  predicate: (manifest: Readonly<PhiSessionManifest>) => boolean
): PhiSessionManifest | null {
  const entry = loadValidatedManifestEntry(path, sessionId)
  return predicate(entry.manifest) ? cloneManifest(entry.manifest) : null
}

export function prepareManifestWrite(manifest: PhiSessionManifest): PreparedManifestWrite {
  const parsedRuntimeRef = manifest.runtimeRef
    ? parseRuntimeReference(manifest.runtimeRef, manifest.sessionId)
    : undefined
  if (parsedRuntimeRef) {
    assertRuntimeReferenceProject(manifest, parsedRuntimeRef)
  }
  const parsedKernelRuntimeRef = manifest.kernelRuntimeRef
    ? parseKernelRuntimeReference(manifest.kernelRuntimeRef)
    : undefined
  if (parsedKernelRuntimeRef) {
    assertKernelRuntimeReferenceProject(manifest, parsedKernelRuntimeRef)
  }
  const document: Record<string | symbol, unknown> = { ...manifest }
  delete document.runtimeRecoveryError
  if (Object.hasOwn(document, 'contextUsage')) {
    const sanitized = sanitizeContextUsageSnapshot(document.contextUsage)
    if (sanitized) document.contextUsage = sanitized
    else delete document.contextUsage
  }
  if (manifest.kernelRuntimeRef?.host.kind === 'ssh') {
    document.runtimeRef = manifest.kernelRuntimeRef
    delete document.kernelRuntimeRef
  }
  const hasInvalidRef = Object.hasOwn(document, invalidReference)
  if (hasInvalidRef) document.runtimeRef = document[invalidReference]
  return {
    rawJson: `${JSON.stringify(document, null, 2)}\n`,
    parsedRuntimeRef,
    parsedKernelRuntimeRef,
    hasInvalidRef
  }
}

function buildCachedManifest(sessionId: string, prepared: PreparedManifestWrite): ReadManifest {
  if (prepared.hasInvalidRef) {
    return parseManifestJson(prepared.rawJson, sessionId)
  }
  const cached = JSON.parse(prepared.rawJson) as ReadManifest
  cached.workMode ??= fieldsFromMode(modeFromFields(cached)).workMode
  delete cached.runtimeRecoveryError
  if (prepared.parsedKernelRuntimeRef?.host.kind === 'ssh') {
    delete cached.runtimeRef
    cached.kernelRuntimeRef = prepared.parsedKernelRuntimeRef
  } else {
    if (prepared.parsedKernelRuntimeRef) cached.kernelRuntimeRef = prepared.parsedKernelRuntimeRef
    if (prepared.parsedRuntimeRef) cached.runtimeRef = prepared.parsedRuntimeRef
  }
  return cached
}

function isPersistedManifestIdentical(manifestPath: string, rawJson: string): boolean {
  const cached = manifestCache.peek(manifestPath)
  if (!cached || cached.rawJson !== rawJson) return false
  try {
    const stat = statManifestFile(manifestPath)
    return manifestCache.getIfFresh(manifestPath, stat) !== undefined
  } catch {
    manifestCache.delete(manifestPath)
    return false
  }
}

function cacheWrittenManifest(
  manifestPath: string,
  manifest: PhiSessionManifest,
  prepared: PreparedManifestWrite
): void {
  if (manifest.schemaVersion !== 1 || typeof manifest.sessionId !== 'string') {
    manifestCache.delete(manifestPath)
    if (isInCachedCwdIndexDir(manifestPath)) {
      cachedCwdIndex = null
    }
    return
  }
  try {
    const stat = statManifestFile(manifestPath)
    const cachedManifest = buildCachedManifest(manifest.sessionId, prepared)
    manifestCache.set(manifestPath, { stat, rawJson: prepared.rawJson, manifest: cachedManifest })
    if (isInCachedCwdIndexDir(manifestPath)) {
      indexSessionCwd(cachedCwdIndex!, manifest.sessionId, cachedManifest.cwd)
    }
  } catch {
    manifestCache.delete(manifestPath)
    if (isInCachedCwdIndexDir(manifestPath)) {
      cachedCwdIndex = null
    }
  }
}

export function writeManifestFile(directory: string, manifest: PhiSessionManifest): void {
  const prepared = prepareManifestWrite(manifest)
  const manifestPath = join(directory, 'manifest.json')
  if (isPersistedManifestIdentical(manifestPath, prepared.rawJson)) {
    return
  }
  const temporary = join(directory, `.manifest.${process.pid}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, prepared.rawJson, {
      flag: 'wx',
      mode: 0o600,
      encoding: 'utf8'
    })
    renameSync(temporary, manifestPath)
  } finally {
    rmSync(temporary, { force: true })
  }
  cacheWrittenManifest(manifestPath, manifest, prepared)
}

export function invalidateManifestFileCache(manifestPath: string): void {
  manifestCache.delete(manifestPath)
  if (isInCachedCwdIndexDir(manifestPath)) {
    cachedCwdIndex = null
  }
}

let cachedSessionDirList: {
  dir: string
  stat: ManifestStatStamp
  sessionIds: readonly string[]
} | null = null

interface SessionCwdIndex {
  readonly dir: string
  readonly stat: ManifestStatStamp
  readonly cwdBySessionId: Map<string, string>
  readonly sessionIdsByCwd: Map<string, Set<string>>
}

let cachedCwdIndex: SessionCwdIndex | null = null

function isInCachedCwdIndexDir(manifestPath: string): boolean {
  return cachedCwdIndex !== null && resolve(dirname(dirname(manifestPath))) === cachedCwdIndex.dir
}

function unindexSessionCwd(index: SessionCwdIndex, sessionId: string): void {
  const previousCwd = index.cwdBySessionId.get(sessionId)
  if (previousCwd === undefined) return
  index.cwdBySessionId.delete(sessionId)
  const previousBucket = index.sessionIdsByCwd.get(previousCwd)
  previousBucket?.delete(sessionId)
  if (previousBucket && previousBucket.size === 0) {
    index.sessionIdsByCwd.delete(previousCwd)
  }
}

function indexSessionCwd(index: SessionCwdIndex, sessionId: string, cwd: string): void {
  const previousCwd = index.cwdBySessionId.get(sessionId)
  if (previousCwd === cwd) return
  if (previousCwd !== undefined) {
    unindexSessionCwd(index, sessionId)
  }
  index.cwdBySessionId.set(sessionId, cwd)
  let bucket = index.sessionIdsByCwd.get(cwd)
  if (!bucket) {
    bucket = new Set<string>()
    index.sessionIdsByCwd.set(cwd, bucket)
  }
  bucket.add(sessionId)
}

export function invalidateSessionDirListCache(): void {
  cachedSessionDirList = null
  cachedCwdIndex = null
}

/**
 * Registers a newly created session in the directory-list and cwd-index caches
 * in place and refreshes the directory stat stamp so subsequent cwd queries
 * remain O(1) cache hits instead of forcing a full cold disk rescan.
 */
export function registerCreatedSessionInCaches(
  sessionsDir: string,
  sessionId: string,
  cwd: string
): void {
  const resolvedDir = resolve(sessionsDir)
  const hasDirList = cachedSessionDirList !== null && cachedSessionDirList.dir === resolvedDir
  const hasCwdIndex = cachedCwdIndex !== null && cachedCwdIndex.dir === resolvedDir
  if (!hasDirList && !hasCwdIndex) return

  let nextDirStat: ManifestStatStamp
  try {
    nextDirStat = statManifestFile(resolvedDir)
  } catch {
    invalidateSessionDirListCache()
    return
  }

  if (hasDirList && cachedSessionDirList) {
    const nextIds = cachedSessionDirList.sessionIds.includes(sessionId)
      ? cachedSessionDirList.sessionIds
      : [...cachedSessionDirList.sessionIds, sessionId]
    cachedSessionDirList = {
      dir: resolvedDir,
      stat: nextDirStat,
      sessionIds: nextIds
    }
  }
  if (hasCwdIndex && cachedCwdIndex) {
    indexSessionCwd(cachedCwdIndex, sessionId, cwd)
    cachedCwdIndex = {
      dir: cachedCwdIndex.dir,
      stat: nextDirStat,
      cwdBySessionId: cachedCwdIndex.cwdBySessionId,
      sessionIdsByCwd: cachedCwdIndex.sessionIdsByCwd
    }
  }
}

/**
 * Evicts a single deleted session from the manifest, directory-list, and cwd-index
 * caches in place and refreshes the directory stat stamp so subsequent reads remain
 * O(1) cache hits instead of forcing a full cold disk rescan.
 */
export function evictDeletedSessionFromCaches(sessionsDir: string, sessionId: string): void {
  const resolvedDir = resolve(sessionsDir)
  manifestCache.delete(join(resolvedDir, sessionId, 'manifest.json'))

  const hasDirList = cachedSessionDirList !== null && cachedSessionDirList.dir === resolvedDir
  const hasCwdIndex = cachedCwdIndex !== null && cachedCwdIndex.dir === resolvedDir
  if (!hasDirList && !hasCwdIndex) return

  let nextDirStat: ManifestStatStamp
  try {
    nextDirStat = statManifestFile(resolvedDir)
  } catch {
    invalidateSessionDirListCache()
    return
  }

  if (hasDirList && cachedSessionDirList) {
    const nextIds =
      cachedSessionDirList.sessionIds.indexOf(sessionId) === -1
        ? cachedSessionDirList.sessionIds
        : cachedSessionDirList.sessionIds.filter((id) => id !== sessionId)
    cachedSessionDirList = {
      dir: resolvedDir,
      stat: nextDirStat,
      sessionIds: nextIds
    }
  }
  if (hasCwdIndex && cachedCwdIndex) {
    unindexSessionCwd(cachedCwdIndex, sessionId)
    cachedCwdIndex = {
      dir: cachedCwdIndex.dir,
      stat: nextDirStat,
      cwdBySessionId: cachedCwdIndex.cwdBySessionId,
      sessionIdsByCwd: cachedCwdIndex.sessionIdsByCwd
    }
  }
}

export function listSessionDirIds(sessionsDir: string): readonly string[] {
  const resolvedDir = resolve(sessionsDir)
  let dirStat: ManifestStatStamp
  try {
    dirStat = statManifestFile(resolvedDir)
  } catch {
    cachedSessionDirList = null
    cachedCwdIndex = null
    return []
  }
  if (
    cachedSessionDirList &&
    cachedSessionDirList.dir === resolvedDir &&
    manifestStatEquals(cachedSessionDirList.stat, dirStat)
  ) {
    return cachedSessionDirList.sessionIds
  }
  const sessionIds = readdirSync(resolvedDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  cachedSessionDirList = { dir: resolvedDir, stat: dirStat, sessionIds }
  cachedCwdIndex = null
  return sessionIds
}

/**
 * Returns only the session IDs belonging to `cwd` using a directory-stat-validated
 * in-memory cwd index, avoiding O(projects * totalSessions) statSync scans at startup.
 */
export function listSessionIdsForCwd(sessionsDir: string, cwd: string): readonly string[] {
  const resolvedDir = resolve(sessionsDir)
  const sessionIds = listSessionDirIds(resolvedDir)
  if (sessionIds.length === 0 || !cachedSessionDirList) return []
  if (
    !cachedCwdIndex ||
    cachedCwdIndex.dir !== resolvedDir ||
    !manifestStatEquals(cachedCwdIndex.stat, cachedSessionDirList.stat)
  ) {
    cachedCwdIndex = null
    const nextIndex: SessionCwdIndex = {
      dir: resolvedDir,
      stat: cachedSessionDirList.stat,
      cwdBySessionId: new Map<string, string>(),
      sessionIdsByCwd: new Map<string, Set<string>>()
    }
    for (const sessionId of sessionIds) {
      try {
        readManifestFileIfMatches(join(resolvedDir, sessionId, 'manifest.json'), sessionId, (m) => {
          indexSessionCwd(nextIndex, sessionId, m.cwd)
          return false
        })
      } catch {
        // Skip malformed or concurrently removed session directories.
      }
    }
    cachedCwdIndex = nextIndex
  }
  const bucket = cachedCwdIndex.sessionIdsByCwd.get(cwd)
  return bucket ? [...bucket] : []
}

export function clearSessionManifestCache(): void {
  manifestCache.clear()
  invalidateSessionDirListCache()
}

export function getSessionManifestCacheSize(): number {
  return manifestCache.size
}

/** A private disk exclusion survives failed validation; it is never an executable runtime reference. */
export function excludesManifestLocalJournalPath(
  manifest: PhiSessionManifest,
  path: string
): boolean {
  const raw = (manifest as ReadManifest)[invalidReference]
  return excludesLocalJournalPath(manifest.runtimeRef ?? raw, path)
}
