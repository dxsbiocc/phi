import { readdir, readlink } from 'node:fs/promises'
import { hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { WRITER_BUSY_MESSAGES } from '../protocol/errors'
import type { SessionWriterLockBody } from './types'
import {
  acquireSessionWriterLock,
  isWriterLockHolderProvablyDead,
  readSessionWriterLockBody,
  SessionWriterBusyError
} from './writer-lock'

/**
 * Sent to a kernel of an older build that holds a session this kernel needs. Its default action
 * is to ignore, so a build from before this handshake keeps running instead of being killed.
 */
export const SUPERSEDE_SIGNAL = 'SIGWINCH'

const WAIT_MS = 4_000
const TAKEOVER_WAIT_MS = 5_000
const POLL_MS = 250

export type SupersedeOptions = {
  waitMs?: number
  pollMs?: number
  /** The executable a process runs, or undefined when it cannot be read. */
  executableOf?: (pid: number) => Promise<string | undefined>
  signal?: (pid: number, signal?: NodeJS.Signals) => void
  ownExecutable?: string
  /** Override dead-holder check for deterministic tests. */
  isHolderDead?: (body: SessionWriterLockBody) => Promise<boolean>
}

export type OlderBuildProbeStatus = 'released' | 'busy' | 'holder_changed'
export type OlderBuildTakeoverStatus =
  | 'terminated'
  | 'already_released'
  | 'holder_changed'
  | 'not_older_build'
  | 'still_running'
  | 'permission_denied'

const inFlightTakeovers = new Map<string, Promise<OlderBuildTakeoverStatus>>()

async function procExecutable(pid: number): Promise<string | undefined> {
  return readlink(`/proc/${pid}/exe`).catch(() => undefined)
}

function isSameHostOtherProcess(
  body: SessionWriterLockBody | undefined
): body is SessionWriterLockBody {
  return Boolean(body && body.hostname === hostname() && body.pid !== process.pid)
}

async function isOlderBuildExecutable(pid: number, options: SupersedeOptions): Promise<boolean> {
  const own = options.ownExecutable ?? process.execPath
  const executable = await (options.executableOf ?? procExecutable)(pid)
  return Boolean(executable && executable !== own && basename(executable) === basename(own))
}

/** The lock holder body when it is a kernel of another build on this host. */
async function olderBuildHolderBody(
  path: string,
  options: SupersedeOptions
): Promise<SessionWriterLockBody | undefined> {
  const body = await readSessionWriterLockBody(path).catch(() => undefined)
  if (!isSameHostOtherProcess(body)) return undefined
  return (await isOlderBuildExecutable(body.pid, options)) ? body : undefined
}

/**
 * Counts other session `.lock` files in the same sessions root held by the same older kernel
 * process so the UI can warn the user about blast radius before terminating that process.
 */
export async function countSiblingLocksForHolder(
  lockPath: string,
  holder: Pick<SessionWriterLockBody, 'pid' | 'startedAt' | 'hostname'>
): Promise<number> {
  const sessionDir = dirname(lockPath)
  const sessionsRoot = dirname(sessionDir)
  const currentSessionName = basename(sessionDir)
  const lockFileName = basename(lockPath)
  const entries = await readdir(sessionsRoot, { withFileTypes: true }).catch(() => [])
  let count = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === currentSessionName || entry.name.startsWith('.')) {
      continue
    }
    const siblingLockPath = join(sessionsRoot, entry.name, lockFileName)
    const body = await readSessionWriterLockBody(siblingLockPath).catch(() => undefined)
    if (
      body &&
      body.hostname === holder.hostname &&
      body.pid === holder.pid &&
      body.startedAt === holder.startedAt
    ) {
      count += 1
    }
  }
  return count
}

async function retryUntilReleased<T>(
  path: string,
  initialHolder: SessionWriterLockBody,
  acquire: () => Promise<T>,
  options: SupersedeOptions
): Promise<T> {
  const deadline = Date.now() + (options.waitMs ?? WAIT_MS)
  while (Date.now() < deadline) {
    await delay(options.pollMs ?? POLL_MS)
    try {
      return await acquire()
    } catch (error) {
      if (!(error instanceof SessionWriterBusyError)) throw error
    }
  }
  const latestHolder = (await olderBuildHolderBody(path, options)) ?? initialHolder
  const otherLockedSessions = await countSiblingLocksForHolder(path, latestHolder)
  throw new SessionWriterBusyError(WRITER_BUSY_MESSAGES.older_kernel_busy, {
    holderPid: latestHolder.pid,
    holderStartedAt: latestHolder.startedAt,
    otherLockedSessions
  })
}

/**
 * After an upgrade, the kernel of the previous build keeps its sessions for its whole grace
 * period. When it holds a lock this kernel needs, ask it to stand down: it exits only when no
 * desktop is attached and no run is active, so a busy one keeps its session.
 */
export async function acquireFromOlderBuild<T>(
  path: string,
  acquire: () => Promise<T>,
  options: SupersedeOptions = {}
): Promise<T> {
  try {
    return await acquire()
  } catch (error) {
    if (!(error instanceof SessionWriterBusyError)) throw error
    const holder = await olderBuildHolderBody(path, options)
    if (!holder) throw error
    try {
      ;(options.signal ?? ((pid) => process.kill(pid, SUPERSEDE_SIGNAL)))(
        holder.pid,
        SUPERSEDE_SIGNAL
      )
    } catch {
      throw error
    }
    return retryUntilReleased(path, holder, acquire, options)
  }
}

/**
 * Probes whether an older-build lock holder still owns the session lock. When still held by the
 * exact expected holder, re-sends SIGWINCH so an older kernel that just finished its task exits
 * immediately instead of sitting idle for its full grace period.
 */
export async function probeOlderBuildLock(
  path: string,
  expected: { readonly pid: number; readonly startedAt: string },
  options: SupersedeOptions = {}
): Promise<OlderBuildProbeStatus> {
  const body = await readSessionWriterLockBody(path).catch(() => undefined)
  if (!body) return 'released'
  const checkDead = options.isHolderDead ?? isWriterLockHolderProvablyDead
  if (await checkDead(body)) return 'released'
  if (
    !isSameHostOtherProcess(body) ||
    body.pid !== expected.pid ||
    body.startedAt !== expected.startedAt
  ) {
    return 'holder_changed'
  }
  if (!(await isOlderBuildExecutable(body.pid, options))) {
    return 'holder_changed'
  }
  try {
    ;(options.signal ?? ((pid) => process.kill(pid, SUPERSEDE_SIGNAL)))(body.pid, SUPERSEDE_SIGNAL)
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    if (code === 'ESRCH') return 'released'
  }
  return 'busy'
}

/**
 * Explicitly terminates the verified older-build kernel holding `path` (SIGTERM by default, or
 * SIGKILL when `force: true`), waiting until the lock disappears or the holder is provably dead.
 * Concurrent requests for the same `(pid, startedAt, force)` are coalesced.
 */
async function waitForTakeoverRelease(
  path: string,
  expected: { readonly pid: number; readonly startedAt: string },
  checkDead: (body: SessionWriterLockBody) => Promise<boolean>,
  options: SupersedeOptions
): Promise<OlderBuildTakeoverStatus> {
  const deadline = Date.now() + (options.waitMs ?? TAKEOVER_WAIT_MS)
  while (Date.now() < deadline) {
    await delay(options.pollMs ?? POLL_MS)
    const current = await readSessionWriterLockBody(path).catch(() => undefined)
    if (!current || (await checkDead(current))) return 'terminated'
    if (current.pid !== expected.pid || current.startedAt !== expected.startedAt) {
      return 'holder_changed'
    }
  }
  return 'still_running'
}

function sendTakeoverSignal(
  pid: number,
  force: boolean,
  options: SupersedeOptions
): OlderBuildTakeoverStatus | undefined {
  const sig: NodeJS.Signals = force ? 'SIGKILL' : 'SIGTERM'
  try {
    ;(options.signal ?? ((targetPid, signal) => process.kill(targetPid, signal)))(pid, sig)
    return undefined
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    if (code === 'ESRCH') return 'already_released'
    if (code === 'EPERM') return 'permission_denied'
    throw error
  }
}

async function runTakeoverOnce(
  path: string,
  expected: { readonly pid: number; readonly startedAt: string; readonly force?: boolean },
  options: SupersedeOptions
): Promise<OlderBuildTakeoverStatus> {
  const checkDead = options.isHolderDead ?? isWriterLockHolderProvablyDead
  const body = await readSessionWriterLockBody(path).catch(() => undefined)
  if (!body || (await checkDead(body))) return 'already_released'
  if (
    !isSameHostOtherProcess(body) ||
    body.pid !== expected.pid ||
    body.startedAt !== expected.startedAt
  ) {
    return 'holder_changed'
  }
  if (!(await isOlderBuildExecutable(body.pid, options))) return 'not_older_build'
  const signalFailure = sendTakeoverSignal(body.pid, expected.force === true, options)
  if (signalFailure) return signalFailure
  return waitForTakeoverRelease(path, expected, checkDead, options)
}

export async function takeoverFromOlderBuild(
  path: string,
  expected: { readonly pid: number; readonly startedAt: string; readonly force?: boolean },
  options: SupersedeOptions = {}
): Promise<OlderBuildTakeoverStatus> {
  const dedupeKey = `${expected.pid}:${expected.startedAt}:${expected.force === true ? 'kill' : 'term'}`
  const existing = inFlightTakeovers.get(dedupeKey)
  if (existing) return existing
  const run = runTakeoverOnce(path, expected, options)

  inFlightTakeovers.set(dedupeKey, run)
  try {
    return await run
  } finally {
    if (inFlightTakeovers.get(dedupeKey) === run) {
      inFlightTakeovers.delete(dedupeKey)
    }
  }
}

export function acquireWriterLockFromOlderBuild(
  options: Parameters<typeof acquireSessionWriterLock>[0]
): ReturnType<typeof acquireSessionWriterLock> {
  return acquireFromOlderBuild(options.path, () => acquireSessionWriterLock(options))
}

export { SessionWriterBusyError }
