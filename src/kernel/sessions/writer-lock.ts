import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  accessSync,
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { open, readFile, rename, rm } from 'node:fs/promises'
import { hostname } from 'node:os'
import { promisify } from 'node:util'

import type {
  AcquireProcessLockGuard,
  ProcessLockGuard,
  SessionWriterLock,
  SessionWriterLockBody
} from './types'

const execFileAsync = promisify(execFile)
const MAX_LOCK_BYTES = 4 * 1024
const DARWIN_UNVERIFIED_SELF_PREFIX = 'darwin:unverified-self:'

type DarwinProcessStartProbe = (pid: number) => Promise<string>

export interface OlderKernelBusyInfo {
  readonly holderPid: number
  readonly holderStartedAt: string
  readonly otherLockedSessions: number
}

export class SessionWriterBusyError extends Error {
  readonly olderKernelBusy?: OlderKernelBusyInfo

  constructor(
    message = 'Another kernel owns this session.',
    olderKernelBusy?: OlderKernelBusyInfo
  ) {
    super(message)
    this.name = 'SessionWriterBusyError'
    this.olderKernelBusy = olderKernelBusy
  }
}

function fsCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function linuxStartTime(stat: string): string | undefined {
  const commandEnd = stat.lastIndexOf(')')
  if (commandEnd < 0) return undefined
  const fields = stat
    .slice(commandEnd + 1)
    .trim()
    .split(/\s+/)
  const ticks = fields[19]
  return ticks && /^\d+$/.test(ticks) ? `linux:${ticks}` : undefined
}

function unverifiedDarwinSelfToken(pid: number): string {
  return `${DARWIN_UNVERIFIED_SELF_PREFIX}${pid}:${randomUUID()}`
}

function unverifiedProcessIsProvablyDead(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return fsCode(error) === 'ESRCH'
  }
}

async function defaultDarwinProcessStartProbe(pid: number): Promise<string> {
  const { stdout } = await execFileAsync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
    timeout: 2_000,
    env: { ...process.env, LC_ALL: 'C', LANG: 'C' }
  })
  return stdout
}

async function linuxProcessStartedAt(pid: number): Promise<string | undefined> {
  try {
    return linuxStartTime(await readFile(`/proc/${pid}/stat`, 'utf8'))
  } catch (error) {
    if (fsCode(error) === 'ENOENT') return undefined
    throw error
  }
}

async function darwinProcessStartedAt(
  pid: number,
  darwinProbe: DarwinProcessStartProbe
): Promise<string | undefined> {
  // Our own token comes from ps too: a clock-derived value can differ from
  // ps lstart by a second and make a live holder look like a reused PID.
  if (pid !== process.pid && unverifiedProcessIsProvablyDead(pid)) return undefined
  try {
    // lstart follows the caller's locale (e.g. "二 10月/27 ..." under zh_CN),
    // which Date.parse cannot read; pin it to C.
    const stdout = await darwinProbe(pid)
    const startedAt = stdout.trim()
    const epochSeconds = Date.parse(startedAt) / 1_000
    if (startedAt && Number.isFinite(epochSeconds)) {
      return `darwin:${Math.floor(epochSeconds)}`
    }
    return pid === process.pid ? unverifiedDarwinSelfToken(pid) : undefined
  } catch (error) {
    // Some packaged/sandboxed hosts permit the kernel subprocess but deny spawning ps.
    // A fresh self-only token is sufficient to own and release the new lock. It is
    // deliberately never comparable with a later verified process-start timestamp.
    if (pid === process.pid) return unverifiedDarwinSelfToken(pid)
    const code = (error as { code?: unknown }).code
    if (typeof code === 'number' && code !== 0) return undefined
    throw error
  }
}

async function processStartedAt(
  pid: number,
  darwinProbe: DarwinProcessStartProbe = defaultDarwinProcessStartProbe
): Promise<string | undefined> {
  if (process.platform === 'linux') return linuxProcessStartedAt(pid)
  if (process.platform === 'darwin') return darwinProcessStartedAt(pid, darwinProbe)
  try {
    process.kill(pid, 0)
    return pid === process.pid ? `pid:${pid}` : `live:${pid}`
  } catch (error) {
    if (fsCode(error) === 'ESRCH') return undefined
    return `live:${pid}`
  }
}

export async function currentProcessStartedAt(
  options: {
    darwinProbe?: DarwinProcessStartProbe
  } = {}
): Promise<string> {
  const startedAt = await processStartedAt(process.pid, options.darwinProbe)
  if (!startedAt) throw new Error('Could not identify the kernel process start time')
  return startedAt
}

function parseLockBody(value: string): SessionWriterLockBody | undefined {
  try {
    const body = JSON.parse(value) as Partial<SessionWriterLockBody>
    if (
      !Number.isSafeInteger(body.pid) ||
      (body.pid as number) < 1 ||
      typeof body.kernelInstanceId !== 'string' ||
      !body.kernelInstanceId ||
      typeof body.startedAt !== 'string' ||
      !body.startedAt ||
      typeof body.hostname !== 'string' ||
      !body.hostname
    ) {
      return undefined
    }
    return body as SessionWriterLockBody
  } catch {
    return undefined
  }
}

export async function readSessionWriterLockBody(
  path: string
): Promise<SessionWriterLockBody | undefined> {
  try {
    const content = await readFile(path, 'utf8')
    return Buffer.byteLength(content) <= MAX_LOCK_BYTES ? parseLockBody(content) : undefined
  } catch (error) {
    if (fsCode(error) === 'ENOENT') return undefined
    throw error
  }
}

/** The process that holds a session lock on this host, when the lock names one. */
export async function sessionWriterLockHolder(path: string): Promise<number | undefined> {
  const body = await readSessionWriterLockBody(path).catch(() => undefined)
  return body && body.hostname === hostname() && body.pid !== process.pid ? body.pid : undefined
}

export async function isWriterLockHolderProvablyDead(
  body: SessionWriterLockBody
): Promise<boolean> {
  if (body.hostname !== hostname()) return false
  if (body.startedAt.startsWith(DARWIN_UNVERIFIED_SELF_PREFIX)) {
    // Without a verified start timestamp, a different token cannot prove PID reuse. Only
    // an OS-level absent PID is strong enough evidence to take over this fail-closed lock.
    return unverifiedProcessIsProvablyDead(body.pid)
  }
  let actual: string | undefined
  try {
    actual = await processStartedAt(body.pid)
  } catch {
    return false
  }
  if (!actual) return true
  if (process.platform === 'linux' || process.platform === 'darwin') {
    return actual !== body.startedAt
  }
  return false
}

async function createLock(path: string, body: SessionWriterLockBody): Promise<void> {
  const handle = await open(path, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(body)}\n`, 'utf8')
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => undefined)
    await rm(path, { force: true }).catch(() => undefined)
    throw error
  }
  await handle.close()
}

function ownedBy(path: string, body: SessionWriterLockBody): boolean {
  try {
    const content = readFileSync(path, 'utf8')
    const current =
      Buffer.byteLength(content) <= MAX_LOCK_BYTES ? parseLockBody(content) : undefined
    return (
      current?.pid === body.pid &&
      current.kernelInstanceId === body.kernelInstanceId &&
      current.startedAt === body.startedAt &&
      current.hostname === body.hostname
    )
  } catch {
    return false
  }
}

async function acquireProcessGuard(options: {
  path: string
  guardPath?: string
  acquireGuard?: AcquireProcessLockGuard
}): Promise<ProcessLockGuard | undefined> {
  if (!options.acquireGuard) return undefined
  const guard = await options.acquireGuard(options.guardPath ?? `${options.path}.guard`)
  if (guard.acquired) return guard
  guard.release()
  throw new SessionWriterBusyError()
}

async function tryCreateLock(path: string, body: SessionWriterLockBody): Promise<boolean> {
  try {
    await createLock(path, body)
    return true
  } catch (error) {
    if (fsCode(error) === 'EEXIST') return false
    throw error
  }
}

function lockFileDisappeared(path: string): boolean {
  try {
    accessSync(path)
    return false
  } catch (error) {
    return fsCode(error) === 'ENOENT'
  }
}

async function renameLockToQuarantine(path: string, quarantined: string): Promise<boolean> {
  try {
    await rename(path, quarantined)
    return true
  } catch (error) {
    if (fsCode(error) === 'ENOENT') return false
    throw error
  }
}

function buildSessionWriterLock(
  path: string,
  body: SessionWriterLockBody,
  releaseGuard: () => void
): SessionWriterLock {
  let released = false
  return {
    body: Object.freeze({ ...body }),
    path,
    async release() {
      if (released) return
      released = true
      try {
        if (ownedBy(path, body)) await rm(path, { force: true })
      } finally {
        releaseGuard()
      }
    },
    releaseSync() {
      if (released) return
      released = true
      if (ownedBy(path, body)) {
        try {
          unlinkSync(path)
        } catch {
          // Teardown is best effort; stale detection handles an interrupted release.
        }
      }
      releaseGuard()
    }
  }
}

export async function acquireSessionWriterLock(options: {
  path: string
  kernelInstanceId: string
  startedAt?: string
  acquireGuard?: AcquireProcessLockGuard
  guardPath?: string
}): Promise<SessionWriterLock> {
  let guard = await acquireProcessGuard(options)
  try {
    const body: SessionWriterLockBody = {
      pid: process.pid,
      kernelInstanceId: options.kernelInstanceId,
      startedAt: options.startedAt ?? (await currentProcessStartedAt()),
      hostname: hostname()
    }
    let quarantined: string | undefined
    const clearQuarantine = async (): Promise<void> => {
      if (!quarantined) return
      await rm(quarantined, { force: true }).catch(() => undefined)
      quarantined = undefined
    }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (await tryCreateLock(options.path, body)) {
        await clearQuarantine()
        return buildSessionWriterLock(options.path, body, () => {
          guard?.release()
          guard = undefined
        })
      }

      const incumbent = await readSessionWriterLockBody(options.path)
      if (!incumbent && lockFileDisappeared(options.path)) continue
      if (!incumbent) {
        // An incomplete lock is fail-closed unless it disappeared during the read.
        await clearQuarantine()
        throw new SessionWriterBusyError('The session writer lock cannot be verified.')
      }
      if (!(await isWriterLockHolderProvablyDead(incumbent))) {
        await clearQuarantine()
        throw new SessionWriterBusyError()
      }

      quarantined = `${options.path}.stale.${options.kernelInstanceId}.${randomUUID()}`
      if (!(await renameLockToQuarantine(options.path, quarantined))) continue
    }
    await clearQuarantine()
    throw new SessionWriterBusyError('The session writer lock changed during takeover.')
  } catch (error) {
    guard?.release()
    throw error
  }
}

/** Test helper for constructing a fully-synced lock without exporting internal parsing. */
export function writeSessionWriterLockSync(path: string, body: SessionWriterLockBody): void {
  const fd = openSync(path, 'wx', 0o600)
  try {
    writeSync(fd, `${JSON.stringify(body)}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
