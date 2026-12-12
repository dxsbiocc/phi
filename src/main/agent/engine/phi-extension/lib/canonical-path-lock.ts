import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

export const DEFAULT_LOCK_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_LOCK_QUEUE = 64
const MAX_DANGLING_SYMLINK_HOPS = 16

export interface ResourceLockTimeoutDetails {
  readonly code: 'RESOURCE_LOCK_TIMEOUT'
  readonly canonicalPath: string
  readonly timeoutMs: number
  readonly holderRunId?: string
  readonly runId?: string
  readonly toolCallId?: string
}

export interface LockAcquireOptions {
  readonly runId?: string
  readonly toolCallId?: string
  readonly timeoutMs?: number
  readonly maxQueueSize?: number
  readonly signal?: AbortSignal
}

function expandHomePrefix(targetPath: string): string {
  if (targetPath === '~') return homedir()
  if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
    return join(homedir(), targetPath.slice(2))
  }
  return targetPath
}

function followDanglingSymlink(initialPath: string): string {
  let current = initialPath
  const seen = new Set<string>([current])
  for (let hop = 0; hop < MAX_DANGLING_SYMLINK_HOPS; hop += 1) {
    try {
      if (!lstatSync(current).isSymbolicLink()) return current
      const linkTarget = readlinkSync(current)
      const next = isAbsolute(linkTarget)
        ? resolve(linkTarget)
        : resolve(dirname(current), linkTarget)
      if (seen.has(next)) return current
      seen.add(next)
      current = next
    } catch {
      return current
    }
  }
  return current
}

function isDanglingSymlink(candidate: string): boolean {
  try {
    return lstatSync(candidate).isSymbolicLink()
  } catch {
    return false
  }
}

function stepNonExistentPath(
  current: string
):
  { readonly done: true; readonly path: string } | { readonly done: false; readonly path: string } {
  if (isDanglingSymlink(current)) {
    const next = followDanglingSymlink(current)
    return next === current ? { done: true, path: current } : { done: false, path: next }
  }
  let ancestor = dirname(current)
  while (!existsSync(ancestor)) {
    if (isDanglingSymlink(ancestor)) {
      const followed = followDanglingSymlink(ancestor)
      if (followed !== ancestor) {
        return { done: false, path: join(followed, relative(ancestor, current)) }
      }
    }
    const parent = dirname(ancestor)
    if (parent === ancestor) return { done: true, path: current }
    ancestor = parent
  }
  try {
    return { done: true, path: join(realpathSync(ancestor), relative(ancestor, current)) }
  } catch {
    return { done: true, path: current }
  }
}

/**
 * Resolves `targetPath` against `cwd`, expanding leading `~` and following
 * symlinks (including dangling leaf and intermediate symlinks) via
 * `realpathSync` on the path itself or its nearest existing ancestor.
 */
export function resolveCanonicalFilePath(targetPath: string, cwd = process.cwd()): string {
  const expanded = expandHomePrefix(targetPath)
  let current = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded)
  for (let hop = 0; hop < MAX_DANGLING_SYMLINK_HOPS; hop += 1) {
    if (existsSync(current)) {
      try {
        return realpathSync(current)
      } catch {
        return current
      }
    }
    const stepped = stepNonExistentPath(current)
    if (stepped.done) return stepped.path
    current = stepped.path
  }
  return current
}

/**
 * Produces a platform-normalized key for locking and version maps.
 * On Windows, normalizes separators, drive letter casing, and case-insensitive
 * matching while preserving UNC prefixes.
 */
export function normalizeCanonicalPathKey(
  canonicalPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== 'win32') return canonicalPath
  const slashed = canonicalPath.replace(/\//g, '\\')
  const trimmed = slashed.length > 3 ? slashed.replace(/\\+$/, '') : slashed
  return trimmed.toLowerCase()
}

export class ResourceLockTimeoutError extends Error {
  readonly code = 'RESOURCE_LOCK_TIMEOUT' as const
  readonly details: ResourceLockTimeoutDetails

  constructor(details: ResourceLockTimeoutDetails, message?: string) {
    const holderNote = details.holderRunId ? ` (held by run "${details.holderRunId}")` : ''
    super(
      message ??
        `Timed out after ${details.timeoutMs}ms waiting for write lock on "${details.canonicalPath}"${holderNote}.`
    )
    this.name = 'ResourceLockTimeoutError'
    this.details = details
  }
}

interface LockWaiter {
  readonly runId?: string
  readonly toolCallId?: string
  readonly resolve: (release: () => void) => void
  readonly reject: (error: Error) => void
  readonly cleanup: () => void
  settled: boolean
}

interface LockBucket {
  held: boolean
  holderRunId?: string
  readonly queue: LockWaiter[]
}

/**
 * In-process per-canonical-path FIFO mutex with bounded queues, timeouts,
 * AbortSignal cancellation, and lexicographical multi-lock ordering to prevent
 * deadlocks across concurrent runs and batch edits.
 */
export class CanonicalPathLockManager {
  private readonly buckets = new Map<string, LockBucket>()
  private readonly lastWriters = new Map<string, string>()

  getLastWriter(canonicalPath: string): string | undefined {
    return this.lastWriters.get(normalizeCanonicalPathKey(canonicalPath))
  }

  recordLastWriter(canonicalPath: string, runId: string | undefined): void {
    const key = normalizeCanonicalPathKey(canonicalPath)
    if (!runId) return
    this.lastWriters.delete(key)
    this.lastWriters.set(key, runId)
    if (this.lastWriters.size > 1024) {
      const oldest = this.lastWriters.keys().next().value
      if (oldest !== undefined) this.lastWriters.delete(oldest)
    }
  }

  activeLockCount(): number {
    let count = 0
    for (const bucket of this.buckets.values()) {
      if (bucket.held) count += 1
    }
    return count
  }

  private makeRelease(key: string, bucket: LockBucket): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      while (bucket.queue.length > 0) {
        const next = bucket.queue.shift()!
        if (next.settled) continue
        next.settled = true
        next.cleanup()
        bucket.holderRunId = next.runId
        next.resolve(this.makeRelease(key, bucket))
        return
      }
      bucket.held = false
      bucket.holderRunId = undefined
      if (bucket.queue.length === 0) this.buckets.delete(key)
    }
  }

  private buildTimeoutError(
    canonicalPath: string,
    bucket: LockBucket,
    timeoutMs: number,
    options: LockAcquireOptions,
    message?: string
  ): ResourceLockTimeoutError {
    return new ResourceLockTimeoutError(
      {
        code: 'RESOURCE_LOCK_TIMEOUT',
        canonicalPath,
        timeoutMs,
        ...(bucket.holderRunId ? { holderRunId: bucket.holderRunId } : {}),
        ...(options.runId ? { runId: options.runId } : {}),
        ...(options.toolCallId ? { toolCallId: options.toolCallId } : {})
      },
      message
    )
  }

  acquire(canonicalPath: string, options: LockAcquireOptions = {}): Promise<() => void> {
    if (options.signal?.aborted) {
      return Promise.reject(new Error(`Aborted before acquiring write lock on "${canonicalPath}"`))
    }
    const key = normalizeCanonicalPathKey(canonicalPath)
    const timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? options.timeoutMs
        : DEFAULT_LOCK_TIMEOUT_MS
    const maxQueueSize =
      typeof options.maxQueueSize === 'number' && Number.isFinite(options.maxQueueSize)
        ? Math.max(0, Math.trunc(options.maxQueueSize))
        : DEFAULT_MAX_LOCK_QUEUE
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = { held: false, queue: [] }
      this.buckets.set(key, bucket)
    }
    if (!bucket.held) {
      bucket.held = true
      bucket.holderRunId = options.runId
      return Promise.resolve(this.makeRelease(key, bucket))
    }
    if (timeoutMs <= 0) {
      return Promise.reject(this.buildTimeoutError(canonicalPath, bucket, timeoutMs, options))
    }
    if (bucket.queue.length >= maxQueueSize) {
      return Promise.reject(
        this.buildTimeoutError(
          canonicalPath,
          bucket,
          timeoutMs,
          options,
          `Write lock queue full (${maxQueueSize}) for "${canonicalPath}".`
        )
      )
    }
    return this.enqueueWaiter(key, canonicalPath, bucket, timeoutMs, options)
  }

  private enqueueWaiter(
    key: string,
    canonicalPath: string,
    bucket: LockBucket,
    timeoutMs: number,
    options: LockAcquireOptions
  ): Promise<() => void> {
    return new Promise<() => void>((resolvePromise, rejectPromise) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const removeFromQueue = (): void => {
        const idx = bucket.queue.indexOf(waiter)
        if (idx >= 0) bucket.queue.splice(idx, 1)
        if (!bucket.held && bucket.queue.length === 0) this.buckets.delete(key)
      }
      const onAbort = (): void => {
        if (waiter.settled) return
        waiter.settled = true
        cleanup()
        removeFromQueue()
        rejectPromise(new Error(`Aborted while waiting for write lock on "${canonicalPath}"`))
      }
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
      const waiter: LockWaiter = {
        ...(options.runId ? { runId: options.runId } : {}),
        ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
        resolve: resolvePromise,
        reject: rejectPromise,
        cleanup,
        settled: false
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (waiter.settled) return
          waiter.settled = true
          cleanup()
          removeFromQueue()
          rejectPromise(
            new ResourceLockTimeoutError({
              code: 'RESOURCE_LOCK_TIMEOUT',
              canonicalPath,
              timeoutMs,
              ...(bucket.holderRunId ? { holderRunId: bucket.holderRunId } : {}),
              ...(options.runId ? { runId: options.runId } : {}),
              ...(options.toolCallId ? { toolCallId: options.toolCallId } : {})
            })
          )
        }, timeoutMs)
        timer.unref?.()
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      bucket.queue.push(waiter)
    })
  }

  /**
   * Acquires locks for all `canonicalPaths` in sorted canonical-key order to
   * eliminate circular wait (deadlocks). Releases any acquired locks if a later
   * acquisition fails.
   */
  async acquireMany(
    canonicalPaths: readonly string[],
    options: LockAcquireOptions = {}
  ): Promise<() => void> {
    const uniqueByKey = new Map<string, string>()
    for (const path of canonicalPaths) {
      const key = normalizeCanonicalPathKey(path)
      if (!uniqueByKey.has(key)) uniqueByKey.set(key, path)
    }
    const sortedPaths = [...uniqueByKey.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, path]) => path)
    const totalTimeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? options.timeoutMs
        : DEFAULT_LOCK_TIMEOUT_MS
    const deadline = totalTimeoutMs > 0 ? Date.now() + totalTimeoutMs : 0
    const releases: Array<() => void> = []
    try {
      for (const path of sortedPaths) {
        const remainingMs = deadline > 0 ? Math.max(0, deadline - Date.now()) : totalTimeoutMs
        releases.push(await this.acquire(path, { ...options, timeoutMs: remainingMs }))
      }
    } catch (error) {
      for (let i = releases.length - 1; i >= 0; i -= 1) releases[i]!()
      throw error
    }
    let released = false
    return () => {
      if (released) return
      released = true
      for (let i = releases.length - 1; i >= 0; i -= 1) releases[i]!()
    }
  }
}

export const sharedFileCommitLocks = new CanonicalPathLockManager()
