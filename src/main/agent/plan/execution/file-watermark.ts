/**
 * Lightweight file watermark sampling and mutable deliverable content-digest
 * verification (§3.2 / §5.1 P3 / §5.2 I/O observability).
 *
 * Avoids rescanning large files on every unrelated tool call: during execution
 * only `statSync`/`lstatSync` metadata (existence, dev, ino, size, mtimeMs,
 * ctimeMs, symlink identity) is sampled, and full SHA-256 content hashing is
 * performed only when registering or verifying final deliverables or when a
 * watermark change is detected.
 */

import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readlinkSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

export interface FileWatermarkSample {
  readonly path: string
  readonly exists: boolean
  readonly dev?: number
  readonly ino?: number
  readonly sizeBytes?: number
  readonly mtimeMs?: number
  readonly ctimeMs?: number
  readonly isSymlink?: boolean
  readonly linkTarget?: string
}

export interface DeliverableDigestVerification {
  readonly path: string
  readonly exists: boolean
  readonly changedSinceBaseline: boolean
  readonly mutatedDuringRead?: boolean
  readonly sha256?: string
  readonly digestMatchesExpected?: boolean
  readonly bytesRead: number
  readonly durationMs: number
}

export function sampleFileWatermark(filePath: string): FileWatermarkSample {
  const canonicalPath = resolve(filePath)
  try {
    const lst = lstatSync(canonicalPath)
    const isSymlink = lst.isSymbolicLink()
    const linkTarget = isSymlink ? readlinkSync(canonicalPath) : undefined
    const st = statSync(canonicalPath)
    if (!st.isFile()) return { path: canonicalPath, exists: false }
    return {
      path: canonicalPath,
      exists: true,
      dev: st.dev,
      ino: st.ino,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      isSymlink,
      ...(linkTarget !== undefined ? { linkTarget } : {})
    }
  } catch {
    return { path: canonicalPath, exists: false }
  }
}

export function watermarkChanged(
  before: FileWatermarkSample,
  after: FileWatermarkSample
): boolean {
  if (resolve(before.path) !== resolve(after.path)) return true
  if (before.exists !== after.exists) return true
  if (!before.exists) return false
  return (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.sizeBytes !== after.sizeBytes ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs ||
    before.isSymlink !== after.isSymlink ||
    before.linkTarget !== after.linkTarget
  )
}

export async function verifyDeliverableDigest(options: {
  readonly path: string
  readonly baseline?: FileWatermarkSample
  readonly expectedSha256?: string
  /** If set and watermark is unchanged, skip re-hashing an already-verified immutable artifact. */
  readonly immutableVerifiedSha256?: string
}): Promise<DeliverableDigestVerification> {
  const startMs = performance.now()
  const expectedNormalized =
    options.expectedSha256 !== undefined ? options.expectedSha256.trim().toLowerCase() : undefined
  const current = sampleFileWatermark(options.path)
  const changedSinceBaseline = options.baseline
    ? watermarkChanged(options.baseline, current)
    : current.exists

  if (!current.exists) {
    return {
      path: options.path,
      exists: false,
      changedSinceBaseline,
      ...(expectedNormalized !== undefined ? { digestMatchesExpected: false } : {}),
      bytesRead: 0,
      durationMs: performance.now() - startMs
    }
  }

  const immutableNormalized = options.immutableVerifiedSha256?.trim().toLowerCase() ?? ''
  // Immutable already-verified artifact whose full watermark (dev/ino/size/mtime/ctime/symlink)
  // did not change can reuse its digest (§3.2).
  if (
    immutableNormalized.length > 0 &&
    options.baseline &&
    !changedSinceBaseline &&
    (expectedNormalized === undefined || expectedNormalized === immutableNormalized)
  ) {
    return {
      path: options.path,
      exists: true,
      changedSinceBaseline: false,
      sha256: immutableNormalized,
      ...(expectedNormalized !== undefined
        ? { digestMatchesExpected: immutableNormalized === expectedNormalized }
        : {}),
      bytesRead: 0,
      durationMs: performance.now() - startMs
    }
  }

  // Mutable deliverables are always content-hashed at final verification (size+mtime alone is insufficient).
  let bytesRead = 0
  const hash = createHash('sha256')
  try {
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(options.path)
      stream.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        bytesRead += buf.byteLength
        hash.update(buf)
      })
      stream.on('error', reject)
      stream.on('end', resolve)
    })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
      return {
        path: options.path,
        exists: false,
        changedSinceBaseline: true,
        ...(expectedNormalized !== undefined ? { digestMatchesExpected: false } : {}),
        bytesRead,
        durationMs: performance.now() - startMs
      }
    }
    throw error
  }
  const afterRead = sampleFileWatermark(options.path)
  const mutatedDuringRead = watermarkChanged(current, afterRead)
  const sha256 = hash.digest('hex').toLowerCase()
  return {
    path: options.path,
    exists: afterRead.exists,
    changedSinceBaseline: changedSinceBaseline || mutatedDuringRead,
    mutatedDuringRead,
    ...(!mutatedDuringRead ? { sha256 } : {}),
    ...(expectedNormalized !== undefined
      ? { digestMatchesExpected: !mutatedDuringRead && sha256 === expectedNormalized }
      : {}),
    bytesRead,
    durationMs: performance.now() - startMs
  }
}
