import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { normalizeHandlerError, writerBusyProtocolError } from '../src/kernel/protocol/errors'
import {
  acquireFromOlderBuild,
  countSiblingLocksForHolder,
  probeOlderBuildLock,
  SUPERSEDE_SIGNAL,
  takeoverFromOlderBuild
} from '../src/kernel/sessions/superseded-writer'
import {
  SessionWriterBusyError,
  writeSessionWriterLockSync
} from '../src/kernel/sessions/writer-lock'
import { getProviderErrorDisplay } from '../src/renderer/src/lib/providerErrors'

const OWN = '/home/u/.phi/runtime/kernel/0.1.0/new/phi-kernel'
const OLDER = '/home/u/.phi/runtime/kernel/0.1.0/old/phi-kernel'
const HOLDER = 424242

function lockedBy(t: test.TestContext, pid = HOLDER): string {
  const directory = mkdtempSync(join(tmpdir(), 'phi-superseded-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'session.lock')
  writeSessionWriterLockSync(path, {
    pid,
    kernelInstanceId: 'old-instance',
    startedAt: 'linux:1',
    hostname: hostname()
  })
  return path
}

function busyUntil(attempts: number): { acquire: () => Promise<string>; calls: () => number } {
  let calls = 0
  return {
    acquire: async () => {
      calls += 1
      if (calls <= attempts) throw new SessionWriterBusyError()
      return 'lock'
    },
    calls: () => calls
  }
}

test('a kernel of an older build is asked to release the session, then the lock is taken', async (t) => {
  const path = lockedBy(t)
  const signalled: number[] = []
  const attempt = busyUntil(2)
  const lock = await acquireFromOlderBuild(path, attempt.acquire, {
    ownExecutable: OWN,
    executableOf: async () => OLDER,
    signal: (pid) => signalled.push(pid),
    pollMs: 1,
    waitMs: 1_000
  })
  assert.equal(lock, 'lock')
  assert.deepEqual(signalled, [HOLDER])
  assert.equal(attempt.calls(), 3)
})

test('a busy older kernel keeps its session and the error names it', async (t) => {
  const path = lockedBy(t)
  const error = await acquireFromOlderBuild(path, busyUntil(Infinity).acquire, {
    ownExecutable: OWN,
    executableOf: async () => OLDER,
    signal: () => undefined,
    pollMs: 1,
    waitMs: 20
  }).catch((caught: unknown) => caught)
  assert.ok(error instanceof SessionWriterBusyError)
  const wire = normalizeHandlerError(writerBusyProtocolError(error))
  assert.equal(wire?.code, 'SESSION_BUSY')
  assert.match(wire?.message ?? '', /older Phi kernel is still running a task/)
  assert.doesNotMatch(wire?.message ?? '', /active run/)
  const display = getProviderErrorDisplay(wire?.message ?? '')
  assert.notEqual(display.description, getProviderErrorDisplay('boom').description)
})

test('a kernel of the same build, or a process that is not a kernel, is never signalled', async (t) => {
  for (const executable of [OWN, '/usr/bin/python3', undefined]) {
    const path = lockedBy(t)
    const signalled: number[] = []
    const attempt = busyUntil(Infinity)
    const error = await acquireFromOlderBuild(path, attempt.acquire, {
      ownExecutable: OWN,
      executableOf: async () => executable,
      signal: (pid) => signalled.push(pid),
      pollMs: 1,
      waitMs: 20
    }).catch((caught: unknown) => caught)
    assert.ok(error instanceof SessionWriterBusyError)
    assert.deepEqual(signalled, [])
    assert.equal(attempt.calls(), 1)
    const wire = normalizeHandlerError(writerBusyProtocolError(error))
    assert.match(wire?.message ?? '', /Another Phi kernel is using this session/)
  }
})

test('an unrelated busy error keeps the generic text', () => {
  const wire = normalizeHandlerError({
    code: 'SESSION_BUSY',
    message: 'x',
    detail: { reason: 'nope' }
  })
  assert.equal(wire?.message, 'The requested session already has an active run.')
})

test('countSiblingLocksForHolder counts only other sessions held by the exact same holder', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-siblings-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const makeLock = (dirName: string, pid: number, startedAt: string): string => {
    const dir = join(root, dirName)
    mkdirSync(dir, { recursive: true })
    const lockPath = join(dir, 'session.lock')
    writeSessionWriterLockSync(lockPath, {
      pid,
      kernelInstanceId: `inst-${dirName}`,
      startedAt,
      hostname: hostname()
    })
    return lockPath
  }
  const currentLock = makeLock('s1', HOLDER, 'linux:10')
  makeLock('s2', HOLDER, 'linux:10')
  makeLock('s3', HOLDER, 'linux:10')
  makeLock('s4', HOLDER, 'linux:99') // different startedAt
  makeLock('s5', HOLDER + 1, 'linux:10') // different pid

  const count = await countSiblingLocksForHolder(currentLock, {
    pid: HOLDER,
    startedAt: 'linux:10',
    hostname: hostname()
  })
  assert.equal(count, 2)
})

test('acquireFromOlderBuild attaches OlderKernelBusyInfo and propagates it into ProtocolError detail', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-detail-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const s1Dir = join(root, 's1')
  const s2Dir = join(root, 's2')
  mkdirSync(s1Dir, { recursive: true })
  mkdirSync(s2Dir, { recursive: true })
  const lock1 = join(s1Dir, 'session.lock')
  const lock2 = join(s2Dir, 'session.lock')
  const body = {
    pid: HOLDER,
    kernelInstanceId: 'old-inst',
    startedAt: 'linux:77',
    hostname: hostname()
  }
  writeSessionWriterLockSync(lock1, body)
  writeSessionWriterLockSync(lock2, body)

  const error = await acquireFromOlderBuild(lock1, busyUntil(Infinity).acquire, {
    ownExecutable: OWN,
    executableOf: async () => OLDER,
    signal: () => undefined,
    pollMs: 1,
    waitMs: 15
  }).catch((caught: unknown) => caught)

  assert.ok(error instanceof SessionWriterBusyError)
  assert.deepEqual(error.olderKernelBusy, {
    holderPid: HOLDER,
    holderStartedAt: 'linux:77',
    otherLockedSessions: 1
  })
  const proto = writerBusyProtocolError(error)
  assert.deepEqual(proto.detail, {
    reason: 'older_kernel_busy',
    holderPid: HOLDER,
    holderStartedAt: 'linux:77',
    otherLockedSessions: 1
  })
})

test('probeOlderBuildLock nudges with SIGWINCH when busy and detects released or holder_changed', async (t) => {
  const path = lockedBy(t, HOLDER)
  const signals: Array<{ pid: number; signal?: NodeJS.Signals }> = []

  const busyStatus = await probeOlderBuildLock(
    path,
    { pid: HOLDER, startedAt: 'linux:1' },
    {
      ownExecutable: OWN,
      executableOf: async () => OLDER,
      isHolderDead: async () => false,
      signal: (pid, signal) => signals.push({ pid, signal })
    }
  )
  assert.equal(busyStatus, 'busy')
  assert.deepEqual(signals, [{ pid: HOLDER, signal: SUPERSEDE_SIGNAL }])

  const changedStatus = await probeOlderBuildLock(
    path,
    { pid: HOLDER, startedAt: 'linux:999' },
    {
      ownExecutable: OWN,
      executableOf: async () => OLDER,
      isHolderDead: async () => false
    }
  )
  assert.equal(changedStatus, 'holder_changed')

  unlinkSync(path)
  const releasedStatus = await probeOlderBuildLock(
    path,
    { pid: HOLDER, startedAt: 'linux:1' },
    { ownExecutable: OWN, executableOf: async () => OLDER }
  )
  assert.equal(releasedStatus, 'released')
})

test('takeoverFromOlderBuild sends SIGTERM/SIGKILL, verifies CAS, and coalesces concurrent calls', async (t) => {
  const path = lockedBy(t, HOLDER)
  const signals: Array<{ pid: number; signal?: NodeJS.Signals }> = []

  // CAS mismatch -> holder_changed without signalling
  const mismatch = await takeoverFromOlderBuild(
    path,
    { pid: HOLDER, startedAt: 'linux:wrong' },
    {
      ownExecutable: OWN,
      executableOf: async () => OLDER,
      isHolderDead: async () => false,
      signal: (pid, signal) => signals.push({ pid, signal })
    }
  )
  assert.equal(mismatch, 'holder_changed')
  assert.deepEqual(signals, [])

  // Non-older-build executable -> not_older_build without signalling
  const notOlder = await takeoverFromOlderBuild(
    path,
    { pid: HOLDER, startedAt: 'linux:1' },
    {
      ownExecutable: OWN,
      executableOf: async () => OWN,
      isHolderDead: async () => false,
      signal: (pid, signal) => signals.push({ pid, signal })
    }
  )
  assert.equal(notOlder, 'not_older_build')
  assert.deepEqual(signals, [])

  // EPERM -> permission_denied
  const permDenied = await takeoverFromOlderBuild(
    path,
    { pid: HOLDER, startedAt: 'linux:1' },
    {
      ownExecutable: OWN,
      executableOf: async () => OLDER,
      isHolderDead: async () => false,
      signal: () => {
        const err = new Error('EPERM') as NodeJS.ErrnoException
        err.code = 'EPERM'
        throw err
      }
    }
  )
  assert.equal(permDenied, 'permission_denied')

  // Timeout while still alive -> still_running (SIGTERM sent once)
  const stillRunning = await takeoverFromOlderBuild(
    path,
    { pid: HOLDER, startedAt: 'linux:1' },
    {
      ownExecutable: OWN,
      executableOf: async () => OLDER,
      isHolderDead: async () => false,
      signal: (pid, signal) => signals.push({ pid, signal }),
      pollMs: 1,
      waitMs: 15
    }
  )
  assert.equal(stillRunning, 'still_running')
  assert.deepEqual(signals, [{ pid: HOLDER, signal: 'SIGTERM' }])

  // Concurrent force: true -> coalesced single SIGKILL and returns terminated when lock is removed
  signals.length = 0
  let dead = false
  const [r1, r2] = await Promise.all([
    takeoverFromOlderBuild(
      path,
      { pid: HOLDER, startedAt: 'linux:1', force: true },
      {
        ownExecutable: OWN,
        executableOf: async () => OLDER,
        isHolderDead: async () => dead,
        signal: (pid, signal) => {
          signals.push({ pid, signal })
          setTimeout(() => {
            dead = true
          }, 5)
        },
        pollMs: 2,
        waitMs: 200
      }
    ),
    takeoverFromOlderBuild(
      path,
      { pid: HOLDER, startedAt: 'linux:1', force: true },
      {
        ownExecutable: OWN,
        executableOf: async () => OLDER,
        isHolderDead: async () => dead,
        signal: (pid, signal) => signals.push({ pid, signal }),
        pollMs: 2,
        waitMs: 200
      }
    )
  ])
  assert.equal(r1, 'terminated')
  assert.equal(r2, 'terminated')
  assert.deepEqual(signals, [{ pid: HOLDER, signal: 'SIGKILL' }])

  // Already dead/released before takeover -> already_released without signalling
  signals.length = 0
  unlinkSync(path)
  const already = await takeoverFromOlderBuild(
    path,
    { pid: HOLDER, startedAt: 'linux:1' },
    {
      ownExecutable: OWN,
      executableOf: async () => OLDER,
      signal: (pid, signal) => signals.push({ pid, signal })
    }
  )
  assert.equal(already, 'already_released')
  assert.deepEqual(signals, [])
})
