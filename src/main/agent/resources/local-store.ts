import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { hostname } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { isRecord } from '../../../shared/guards'
import type {
  ResourceSharingMode,
  SharedAssetRecord,
  SharedAssetRegistry
} from '../../../shared/sharedReferenceTypes'

export const ASSET_KIND_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/
export const ASSET_FINGERPRINT_PATTERN = /^[a-f0-9]{16,64}$/
const DEFAULT_LOCK_STALE_MS = 6 * 60 * 60 * 1000

export interface LocalSharedAssetHit {
  record: SharedAssetRecord
  assetDir: string
  payloadPath: string
}
export interface LocalAssetLock {
  lockDir: string
  release(): void
}
export interface CommitLocalSharedAssetInput {
  writableRoot: string
  sharingMode: ResourceSharingMode
  record: SharedAssetRecord
  sourcePath: string
}
interface LockOwnerInfo {
  pid?: number
  hostname?: string
  createdAt?: string
}

export const isValidAssetKind = (kind: string): boolean => ASSET_KIND_PATTERN.test(kind)
export const isValidAssetFingerprint = (fp: string): boolean => ASSET_FINGERPRINT_PATTERN.test(fp)

export function assertValidAssetKind(kind: string): string {
  if (!isValidAssetKind(kind)) throw new Error(`Invalid shared asset kind: ${kind}`)
  return kind
}

export function assertValidAssetFingerprint(fingerprint: string): string {
  if (!isValidAssetFingerprint(fingerprint)) {
    throw new Error(`Invalid shared asset fingerprint: ${fingerprint}`)
  }
  return fingerprint
}

export function isSafePayloadRelativePath(value: string): boolean {
  if (!value || /[\0\r\n]/.test(value)) return false
  if (value === '.') return true
  if (isAbsolute(value) || value.startsWith('/')) return false
  return value.split(/[\\/]+/).every((segment) => segment.length > 0 && segment !== '..')
}

const isStringRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((item) => typeof item === 'string')

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

function hasValidCoreFields(raw: Record<string, unknown>): boolean {
  const { kind, fingerprint, payloadRelativePath: rel } = raw
  return (
    raw.schemaVersion === 1 &&
    typeof kind === 'string' &&
    isValidAssetKind(kind) &&
    typeof fingerprint === 'string' &&
    isValidAssetFingerprint(fingerprint) &&
    raw.assetId === `${kind}/${fingerprint}` &&
    typeof raw.wrapperId === 'string' &&
    typeof raw.outputId === 'string' &&
    typeof raw.outputType === 'string' &&
    typeof rel === 'string' &&
    isSafePayloadRelativePath(rel)
  )
}

function hasValidMetadataFields(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.toolVersionFingerprint === 'string' &&
    isRecord(raw.platform) &&
    typeof raw.platform.os === 'string' &&
    typeof raw.platform.arch === 'string' &&
    isRecord(raw.keyParams) &&
    typeof raw.createdAt === 'string' &&
    (raw.labels === undefined || isStringRecord(raw.labels)) &&
    (raw.upstreamAssetIds === undefined || isStringArray(raw.upstreamAssetIds)) &&
    (raw.sizeBytes === undefined || typeof raw.sizeBytes === 'number') &&
    (raw.lastUsedAt === undefined || typeof raw.lastUsedAt === 'string')
  )
}

/** Validates an untrusted JSON object as a `SharedAssetRecord`. */
export function parseSharedAssetRecord(raw: unknown): SharedAssetRecord | undefined {
  if (!isRecord(raw) || !hasValidCoreFields(raw) || !hasValidMetadataFields(raw)) return undefined
  return raw as unknown as SharedAssetRecord
}

export const localAssetsRoot = (root: string): string => join(root, 'assets')
export const localRegistryPath = (root: string): string => join(root, 'registry.json')
export const localAssetDir = (root: string, kind: string, fp: string): string =>
  join(localAssetsRoot(root), assertValidAssetKind(kind), assertValidAssetFingerprint(fp))
export const localAssetPayloadDir = (root: string, kind: string, fp: string): string =>
  join(localAssetDir(root, kind, fp), 'payload')
export const localAssetManifestPath = (root: string, kind: string, fp: string): string =>
  join(localAssetDir(root, kind, fp), 'asset.json')

export function resolveLocalPayloadPath(payloadDir: string, payloadRelativePath: string): string {
  if (!isSafePayloadRelativePath(payloadRelativePath)) {
    throw new Error(`Unsafe payloadRelativePath: ${payloadRelativePath}`)
  }
  const resolvedRoot = resolve(payloadDir)
  const target =
    payloadRelativePath === '.' ? resolvedRoot : resolve(resolvedRoot, payloadRelativePath)
  const rel = relative(resolvedRoot, target)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Payload path escapes payload directory: ${payloadRelativePath}`)
  }
  return target
}

export function lookupLocalSharedAsset(
  writableRoot: string,
  kind: string,
  fingerprint: string
): LocalSharedAssetHit | undefined {
  const assetDir = localAssetDir(writableRoot, kind, fingerprint)
  const manifestPath = join(assetDir, 'asset.json')
  const payloadDir = join(assetDir, 'payload')
  if (!fs.existsSync(manifestPath) || !fs.existsSync(payloadDir)) return undefined
  try {
    if (!fs.statSync(payloadDir).isDirectory()) return undefined
    const parsed = parseSharedAssetRecord(JSON.parse(fs.readFileSync(manifestPath, 'utf8')))
    if (!parsed || parsed.kind !== kind || parsed.fingerprint !== fingerprint) return undefined
    const payloadPath = resolveLocalPayloadPath(payloadDir, parsed.payloadRelativePath)
    return fs.existsSync(payloadPath) ? { record: parsed, assetDir, payloadPath } : undefined
  } catch {
    return undefined
  }
}

export function scanLocalSharedAssets(writableRoot: string): SharedAssetRecord[] {
  const assetsRoot = localAssetsRoot(writableRoot)
  if (!fs.existsSync(assetsRoot)) return []
  const records: SharedAssetRecord[] = []
  for (const kindEntry of fs.readdirSync(assetsRoot, { withFileTypes: true })) {
    if (!kindEntry.isDirectory() || !isValidAssetKind(kindEntry.name)) continue
    const kindDir = join(assetsRoot, kindEntry.name)
    for (const fpEntry of fs.readdirSync(kindDir, { withFileTypes: true })) {
      if (!fpEntry.isDirectory() || !isValidAssetFingerprint(fpEntry.name)) continue
      const hit = lookupLocalSharedAsset(writableRoot, kindEntry.name, fpEntry.name)
      if (hit) records.push(hit.record)
    }
  }
  return records.sort((a, b) => a.assetId.localeCompare(b.assetId))
}

export function rebuildLocalRegistry(writableRoot: string): SharedAssetRegistry {
  fs.mkdirSync(writableRoot, { recursive: true })
  const records = scanLocalSharedAssets(writableRoot)
  const registry: SharedAssetRegistry = {
    version: 1,
    updatedAt: new Date().toISOString(),
    assets: Object.fromEntries(records.map((record) => [record.assetId, record]))
  }
  const temp = join(writableRoot, `.registry.${process.pid}.${randomUUID()}.tmp`)
  try {
    fs.writeFileSync(temp, `${JSON.stringify(registry, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx'
    })
    fs.renameSync(temp, localRegistryPath(writableRoot))
  } finally {
    fs.rmSync(temp, { force: true })
  }
  return registry
}

function isProcessDead(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

function isLockStale(lockDir: string, staleMs: number): boolean {
  const now = Date.now()
  const ownerPath = join(lockDir, 'owner.json')
  try {
    if (!fs.existsSync(ownerPath)) return now - fs.statSync(lockDir).mtimeMs > staleMs
    const parsed: unknown = JSON.parse(fs.readFileSync(ownerPath, 'utf8'))
    const owner = isRecord(parsed) ? (parsed as LockOwnerInfo) : {}
    const createdMs = owner.createdAt ? Date.parse(owner.createdAt) : Number.NaN
    if (Number.isFinite(createdMs) && now - createdMs > staleMs) return true
    const sameHost = !owner.hostname || owner.hostname === hostname()
    return (
      typeof owner.pid === 'number' &&
      owner.pid > 0 &&
      owner.pid !== process.pid &&
      sameHost &&
      isProcessDead(owner.pid)
    )
  } catch {
    return false
  }
}

function createLockHandle(lockDir: string): LocalAssetLock {
  const owner = { pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() }
  fs.writeFileSync(join(lockDir, 'owner.json'), `${JSON.stringify(owner, null, 2)}\n`, 'utf8')
  let released = false
  return {
    lockDir,
    release() {
      if (released) return
      released = true
      fs.rmSync(lockDir, { recursive: true, force: true })
    }
  }
}

export function acquireLocalAssetLock(
  writableRoot: string,
  fingerprint: string,
  options?: { staleMs?: number }
): LocalAssetLock | undefined {
  const checkedFp = assertValidAssetFingerprint(fingerprint)
  const staleMs = options?.staleMs ?? DEFAULT_LOCK_STALE_MS
  const locksDir = join(writableRoot, '.locks')
  fs.mkdirSync(locksDir, { recursive: true })
  const lockDir = join(locksDir, `${checkedFp}.lock`)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(lockDir)
      return createLockHandle(lockDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (attempt > 0 || !isLockStale(lockDir, staleMs)) return undefined
      const quarantine = join(locksDir, `.stale-${randomUUID()}`)
      try {
        fs.renameSync(lockDir, quarantine)
        fs.rmSync(quarantine, { recursive: true, force: true })
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

function computePathSizeBytes(targetPath: string): number {
  const stat = fs.lstatSync(targetPath)
  if (stat.isSymbolicLink() || stat.isFile()) return stat.size
  if (!stat.isDirectory()) return 0
  return fs
    .readdirSync(targetPath)
    .reduce((sum, entry) => sum + computePathSizeBytes(join(targetPath, entry)), 0)
}

/** Restores owner write permissions top-down so read-only trees can be removed safely. */
export function makeTreeWritable(rootPath: string): void {
  if (!fs.existsSync(rootPath)) return
  const stat = fs.lstatSync(rootPath)
  if (stat.isSymbolicLink()) return
  if (stat.isDirectory()) {
    fs.chmodSync(rootPath, 0o700)
    for (const entry of fs.readdirSync(rootPath)) makeTreeWritable(join(rootPath, entry))
    return
  }
  fs.chmodSync(rootPath, 0o600)
}

const readOnlyDirMode = (mode: number, sharingMode: 'user' | 'group'): number =>
  sharingMode === 'group' ? (mode & 0o2000) | 0o550 : 0o500

function applyReadOnlyPermissions(rootPath: string, sharingMode: 'user' | 'group'): void {
  const stat = fs.lstatSync(rootPath)
  if (stat.isSymbolicLink()) return
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(rootPath)) {
      applyReadOnlyPermissions(join(rootPath, entry), sharingMode)
    }
    fs.chmodSync(rootPath, readOnlyDirMode(stat.mode, sharingMode))
    return
  }
  fs.chmodSync(rootPath, sharingMode === 'group' ? 0o440 : 0o400)
}

function stagePayloadCopy(sourcePath: string, payloadDir: string, payloadRelPath: string): void {
  const canonicalSource = fs.realpathSync(sourcePath)
  // Dereference symlinks so Nextflow `publishDir` symlinks into ephemeral `work/` become
  // real self-contained files inside the immutable shared asset.
  if (payloadRelPath === '.') {
    if (!fs.statSync(canonicalSource).isDirectory()) {
      throw new Error('payloadRelativePath "." requires sourcePath to be a directory')
    }
    fs.cpSync(canonicalSource, payloadDir, { recursive: true, dereference: true })
    return
  }
  const destPath = resolveLocalPayloadPath(payloadDir, payloadRelPath)
  fs.mkdirSync(dirname(destPath), { recursive: true })
  fs.cpSync(canonicalSource, destPath, { recursive: true, dereference: true })
}

function cleanupStagingDir(stagingDir: string): void {
  try {
    makeTreeWritable(stagingDir)
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true })
  }
}

export function commitLocalSharedAsset(input: CommitLocalSharedAssetInput): LocalSharedAssetHit {
  const { writableRoot, sharingMode, record, sourcePath } = input
  if (sharingMode === 'disabled') {
    throw new Error('Cannot commit shared asset when sharingMode is "disabled"')
  }
  const checked = parseSharedAssetRecord(record)
  if (!checked) throw new Error('Invalid SharedAssetRecord for local commit')
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Shared asset source does not exist: ${sourcePath}`)
  }
  const existingBefore = lookupLocalSharedAsset(writableRoot, checked.kind, checked.fingerprint)
  if (existingBefore) return existingBefore

  const finalAssetDir = localAssetDir(writableRoot, checked.kind, checked.fingerprint)
  const stagingDir = join(writableRoot, '.staging', randomUUID())
  const stagingPayloadDir = join(stagingDir, 'payload')
  const dirMode = sharingMode === 'group' ? 0o770 : 0o700
  fs.mkdirSync(join(localAssetsRoot(writableRoot), checked.kind), {
    recursive: true,
    mode: dirMode
  })
  fs.mkdirSync(stagingPayloadDir, { recursive: true, mode: dirMode })

  try {
    stagePayloadCopy(sourcePath, stagingPayloadDir, checked.payloadRelativePath)
    const finalRecord: SharedAssetRecord = {
      ...checked,
      sizeBytes: computePathSizeBytes(stagingPayloadDir)
    }
    const manifestPath = join(stagingDir, 'asset.json')
    fs.writeFileSync(manifestPath, `${JSON.stringify(finalRecord, null, 2)}\n`, 'utf8')
    // Lock children read-only before rename; top-level stagingDir keeps u+w for cross-parent rename.
    applyReadOnlyPermissions(stagingPayloadDir, sharingMode)
    applyReadOnlyPermissions(manifestPath, sharingMode)
    try {
      fs.renameSync(stagingDir, finalAssetDir)
      fs.chmodSync(finalAssetDir, readOnlyDirMode(fs.statSync(finalAssetDir).mode, sharingMode))
    } catch (error) {
      const existingAfter = lookupLocalSharedAsset(writableRoot, checked.kind, checked.fingerprint)
      if (existingAfter) {
        cleanupStagingDir(stagingDir)
        return existingAfter
      }
      throw error
    }
    try {
      rebuildLocalRegistry(writableRoot)
    } catch {
      // registry.json is a rebuildable cache; asset.json is the Source of Truth.
    }
    const payloadPath = resolveLocalPayloadPath(
      join(finalAssetDir, 'payload'),
      finalRecord.payloadRelativePath
    )
    return { record: finalRecord, assetDir: finalAssetDir, payloadPath }
  } catch (error) {
    cleanupStagingDir(stagingDir)
    throw error
  }
}

export function linkLocalOutputToSharedAsset(
  targetOutPath: string,
  assetPayloadPath: string
): void {
  if (!fs.existsSync(assetPayloadPath)) {
    throw new Error(`Shared asset payload does not exist: ${assetPayloadPath}`)
  }
  const canonicalPayload = fs.realpathSync(assetPayloadPath)
  fs.mkdirSync(dirname(targetOutPath), { recursive: true })
  try {
    fs.lstatSync(targetOutPath)
    try {
      if (fs.realpathSync(targetOutPath) === canonicalPayload) return
    } catch {
      // Broken symlink at targetOutPath should be replaced.
    }
    fs.rmSync(targetOutPath, { recursive: true, force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const linkType = fs.statSync(canonicalPayload).isDirectory() ? 'dir' : 'file'
  fs.symlinkSync(assetPayloadPath, targetOutPath, linkType)
}

/**
 * Safely deletes a single immutable shared asset directory after verifying `kind` and
 * `fingerprint` and acquiring the asset's lock so concurrent builds are never disrupted.
 */
export function deleteLocalSharedAsset(
  writableRoot: string,
  kind: string,
  fingerprint: string
): boolean {
  if (!writableRoot || !writableRoot.trim()) {
    throw new Error('writableRoot must be a non-empty path')
  }
  const checkedKind = assertValidAssetKind(kind)
  const checkedFp = assertValidAssetFingerprint(fingerprint)
  const assetDir = localAssetDir(writableRoot, checkedKind, checkedFp)
  if (!fs.existsSync(assetDir)) return false

  const lock = acquireLocalAssetLock(writableRoot, checkedFp)
  if (!lock) {
    throw new Error('Asset is currently being built and cannot be deleted')
  }
  try {
    if (!fs.existsSync(assetDir)) return false
    makeTreeWritable(assetDir)
    fs.rmSync(assetDir, { recursive: true, force: true })
    try {
      rebuildLocalRegistry(writableRoot)
    } catch {
      // registry.json is a rebuildable cache; asset.json per asset is the Source of Truth.
    }
    return true
  } finally {
    lock.release()
  }
}
