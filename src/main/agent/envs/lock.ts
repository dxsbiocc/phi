import { randomUUID } from 'node:crypto'
import {
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { systemErrorCode as errorCode } from '../../../shared/errorCodes'

/**
 * Per-environment lock shared by build, repair, and garbage collection:
 * `<root>/state/locks/<envId>.lock` created exclusively and holding `{ pid, startedAt }`.
 * A holder whose pid is no longer alive is stale and may be replaced.
 */

const LOCK_POLL_INTERVAL_MS = 500

export interface EnvironmentLock {
  release(): void
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('environment build aborted')
}

export function environmentLockPath(root: string, envId: string): string {
  return join(root, 'state', 'locks', `${envId}.lock`)
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('environment build aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort(): void {
      clearTimeout(timer)
      reject(new Error('environment build aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

interface LockHolder {
  kind: 'missing' | 'stale' | 'held'
  pid?: number
  token?: string
}

function readLockHolder(lockPath: string): LockHolder {
  let text: string
  try {
    text = readFileSync(lockPath, 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'missing' }
    return { kind: 'stale' }
  }
  try {
    const parsed = JSON.parse(text) as { pid?: unknown; token?: unknown }
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return {
        kind: 'held',
        pid: parsed.pid,
        ...(typeof parsed.token === 'string' ? { token: parsed.token } : {})
      }
    }
  } catch {
    // Unreadable contents cannot be a live holder.
  }
  return { kind: 'stale' }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) === 'EPERM'
  }
}

function removeLockFile(lockPath: string): void {
  try {
    unlinkSync(lockPath)
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }
}

function reclaimStaleLockFile(lockPath: string): void {
  const stalePath = `${lockPath}.stale.${process.pid}.${randomUUID()}`
  try {
    renameSync(lockPath, stalePath)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return
    // Fallback if rename is not supported on a filesystem.
    removeLockFile(lockPath)
    return
  }
  removeLockFile(stalePath)
}

function releaseOwnedLockFile(lockPath: string, token: string): void {
  const holder = readLockHolder(lockPath)
  if (holder.kind === 'missing') return
  if (holder.token !== undefined && holder.token !== token) return
  removeLockFile(lockPath)
}

function tryCreateLock(lockPath: string): string | undefined {
  const token = randomUUID()
  const payload = JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() })
  const tmpPath = `${lockPath}.tmp.${process.pid}.${token}`
  try {
    writeFileSync(tmpPath, payload, { flag: 'wx' })
    linkSync(tmpPath, lockPath)
    return token
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return undefined
    throw error
  } finally {
    removeLockFile(tmpPath)
  }
}

export async function acquireEnvironmentLock(input: {
  root: string
  envId: string
  signal?: AbortSignal
  onWait?: () => void
}): Promise<EnvironmentLock> {
  mkdirSync(join(input.root, 'state', 'locks'), { recursive: true })
  return acquireLockFile(environmentLockPath(input.root, input.envId), input)
}

/**
 * Serialises micromamba operations that write the shared package cache (`create`,
 * `clean`). micromamba itself fails at once with "Could not set lock" when another
 * process holds the cache, and its `lock_timeout` setting is not reliable. The lock file
 * lives inside the (real) pkgs directory, so runtime roots that share one cache through a
 * symlink are serialised too.
 */
export async function acquirePackageCacheLock(input: {
  root: string
  signal?: AbortSignal
  onWait?: () => void
}): Promise<EnvironmentLock> {
  const pkgs = join(input.root, 'pkgs')
  mkdirSync(pkgs, { recursive: true })
  return acquireLockFile(join(realpathSync(pkgs), '.phi-cache.lock'), input)
}

async function acquireLockFile(
  lockPath: string,
  input: { signal?: AbortSignal; onWait?: () => void }
): Promise<EnvironmentLock> {
  let announced = false

  for (;;) {
    throwIfAborted(input.signal)
    const token = tryCreateLock(lockPath)
    if (token !== undefined) {
      return {
        release() {
          releaseOwnedLockFile(lockPath, token)
        }
      }
    }
    const holder = readLockHolder(lockPath)
    if (holder.kind === 'missing') continue
    if (holder.kind === 'stale' || holder.pid === undefined || !isPidAlive(holder.pid)) {
      reclaimStaleLockFile(lockPath)
      continue
    }
    if (!announced) {
      announced = true
      input.onWait?.()
    }
    await delay(LOCK_POLL_INTERVAL_MS, input.signal)
  }
}

/** Non-waiting variant: undefined when a live process holds the lock. */
export function tryAcquireEnvironmentLock(
  root: string,
  envId: string
): EnvironmentLock | undefined {
  mkdirSync(join(root, 'state', 'locks'), { recursive: true })
  const lockPath = environmentLockPath(root, envId)
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const token = tryCreateLock(lockPath)
    if (token !== undefined) {
      return {
        release() {
          releaseOwnedLockFile(lockPath, token)
        }
      }
    }
    const holder = readLockHolder(lockPath)
    if (holder.kind === 'missing') continue
    if (holder.kind === 'stale' || holder.pid === undefined || !isPidAlive(holder.pid)) {
      reclaimStaleLockFile(lockPath)
      continue
    }
    return undefined
  }
  return undefined
}

export function isLockedByLiveProcess(root: string, envId: string): boolean {
  const holder = readLockHolder(environmentLockPath(root, envId))
  return holder.kind === 'held' && holder.pid !== undefined && isPidAlive(holder.pid)
}
