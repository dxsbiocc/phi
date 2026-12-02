import assert from 'node:assert/strict'
import fs, { mkdtempSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock } from 'node:test'

import {
  DEFAULT_REMOTE_DEPLOYMENT_PROGRESS_INTERVAL_MS,
  RemoteDeploymentProgressThrottle,
  type RemoteDeploymentProgressPayload
} from '../src/main/agent/session/remote-deployment-progress-throttle'
import {
  readPendingRemoteAutoPlan,
  writePendingRemoteAutoPlan
} from '../src/main/agent/session/pending-remote-auto-plan'
import { SessionRunnerRegistry } from '../src/main/agent/session/session-runner-registry'
import {
  clearSessionManifestCache,
  createPhiSession,
  createRunId,
  findPhiSessionById,
  getSessionDir,
  readSessionEvents,
  type StoredSessionEvent
} from '../src/main/agent/session/session-store'

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve
    reject = innerReject
  })
  return { promise, resolve, reject }
}

async function withPhiDir<T>(callback: () => Promise<T>): Promise<T> {
  const previous = process.env.PI_CODING_AGENT_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-runner-streaming-perf-'))
  process.env.PI_CODING_AGENT_DIR = phiDir
  clearSessionManifestCache()
  try {
    return await callback()
  } finally {
    clearSessionManifestCache()
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previous
    }
    rmSync(phiDir, { recursive: true, force: true })
  }
}

function createTestSession(): string {
  return createPhiSession({
    kind: 'ordinary',
    cwd: '/workspace',
    cwdRealPath: '/workspace',
    permissionMode: 'auto'
  }).sessionId
}

interface ScheduledTimer {
  id: number
  dueAtMs: number
  callback: () => void
  cancelled: boolean
  unreffed: boolean
}

function createManualClock(): {
  now: () => number
  advanceBy: (ms: number) => void
  setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void
  activeTimers: () => ScheduledTimer[]
} {
  let currentMs = 0
  let nextId = 1
  const timers = new Map<number, ScheduledTimer>()

  const setTimer = (callback: () => void, delayMs: number): ReturnType<typeof setTimeout> => {
    const id = nextId++
    const entry: ScheduledTimer = {
      id,
      dueAtMs: currentMs + Math.max(0, delayMs),
      callback,
      cancelled: false,
      unreffed: false
    }
    timers.set(id, entry)
    return {
      __timerId: id,
      unref() {
        entry.unreffed = true
      }
    } as unknown as ReturnType<typeof setTimeout>
  }

  const clearTimer = (timer: ReturnType<typeof setTimeout>): void => {
    const id = (timer as unknown as { __timerId?: number }).__timerId
    if (id === undefined) return
    const entry = timers.get(id)
    if (entry) {
      entry.cancelled = true
      timers.delete(id)
    }
  }

  const advanceBy = (ms: number): void => {
    const targetMs = currentMs + ms
    while (true) {
      const nextDue = [...timers.values()]
        .filter((timer) => !timer.cancelled && timer.dueAtMs <= targetMs)
        .sort((left, right) => left.dueAtMs - right.dueAtMs || left.id - right.id)[0]
      if (!nextDue) break
      currentMs = nextDue.dueAtMs
      timers.delete(nextDue.id)
      nextDue.callback()
    }
    currentMs = targetMs
  }

  return {
    now: () => currentMs,
    advanceBy,
    setTimer,
    clearTimer,
    activeTimers: () => [...timers.values()].filter((timer) => !timer.cancelled)
  }
}

test('RemoteDeploymentProgressThrottle coalesces 100 uploading ticks to <=4Hz while keeping transitions immediate', () => {
  assert.equal(DEFAULT_REMOTE_DEPLOYMENT_PROGRESS_INTERVAL_MS, 250)
  const clock = createManualClock()
  const throttle = new RemoteDeploymentProgressThrottle<{ id: string }>({
    intervalMs: 250,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer
  })
  const key = { id: 'run-1' }
  const emitted: RemoteDeploymentProgressPayload[] = []
  const emit = (payload: RemoteDeploymentProgressPayload): void => {
    emitted.push(payload)
  }

  const totalBytes = 100 * 1024 * 1024
  // 100 ticks over 990 ms (10 ms apart).
  for (let step = 1; step <= 100; step += 1) {
    throttle.report(
      key,
      {
        phase: 'uploading',
        file: 'kernel',
        variant: 'modern',
        bytesTransferred: step * 1024 * 1024,
        totalBytes
      },
      emit
    )
    if (step < 100) clock.advanceBy(10)
  }

  // Leading tick at t=0 (step 1), trailing ticks at t=250 (step 25), t=500 (step 50),
  // t=750 (step 75), and immediate completion at 100% (step 100).
  assert.deepEqual(
    emitted.map((item) => item.bytesTransferred),
    [1 * 1024 * 1024, 25 * 1024 * 1024, 50 * 1024 * 1024, 75 * 1024 * 1024, 100 * 1024 * 1024]
  )
  assert.equal(clock.activeTimers().length, 0)
  assert.equal(throttle.pendingTimerCount, 0)

  // Duplicate payload is suppressed completely.
  throttle.report(
    key,
    {
      phase: 'uploading',
      file: 'kernel',
      variant: 'modern',
      bytesTransferred: totalBytes,
      totalBytes
    },
    emit
  )
  assert.equal(emitted.length, 5)

  // Switching file ('kernel' -> 'native') emits immediately even inside the 250 ms window.
  clock.advanceBy(15)
  throttle.report(
    key,
    {
      phase: 'uploading',
      file: 'native',
      variant: 'modern',
      bytesTransferred: 1024,
      totalBytes: 10 * 1024 * 1024
    },
    emit
  )
  assert.equal(emitted.length, 6)
  assert.equal(emitted[5].file, 'native')

  // Buffering a trailing update arms a single unreffed timer, then verifying supersedes and cancels it.
  clock.advanceBy(20)
  throttle.report(
    key,
    {
      phase: 'uploading',
      file: 'native',
      variant: 'modern',
      bytesTransferred: 2048,
      totalBytes: 10 * 1024 * 1024
    },
    emit
  )
  assert.equal(emitted.length, 6)
  assert.equal(clock.activeTimers().length, 1)
  assert.equal(clock.activeTimers()[0].unreffed, true)

  throttle.report(
    key,
    { phase: 'verifying', variant: 'modern', bytesTransferred: totalBytes, totalBytes },
    emit
  )
  assert.equal(emitted.length, 7)
  assert.equal(emitted[6].phase, 'verifying')
  assert.equal(clock.activeTimers().length, 0)

  throttle.clear(key)
  assert.equal(throttle.trackedCount, 0)
  assert.equal(throttle.pendingTimerCount, 0)
})

test('SessionRunnerRegistry coalesces rapid remote kernel upload bursts into minimal disk writes and broadcasts', async () => {
  await withPhiDir(async () => {
    const emitted: StoredSessionEvent[] = []
    const registry = new SessionRunnerRegistry({
      remoteDeploymentProgressIntervalMs: 250,
      onSessionEvent: (_sessionId, event) => emitted.push(event)
    })
    const sessionId = createTestSession()
    const gate = deferred()

    let appendCount = 0
    let manifestRenameCount = 0
    const originalAppendFileSync = fs.appendFileSync
    const originalRenameSync = fs.renameSync
    const appendSpy = mock.method(
      fs,
      'appendFileSync',
      (...args: Parameters<typeof fs.appendFileSync>) => {
        if (String(args[0]).endsWith('messages.jsonl')) appendCount += 1
        return originalAppendFileSync(...args)
      }
    )
    const renameSpy = mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
      if (String(args[1]).endsWith('manifest.json')) manifestRenameCount += 1
      return originalRenameSync(...args)
    })
    syncBuiltinESMExports()

    try {
      const run = registry.startRun({
        sessionId,
        runId: createRunId(),
        execute: () => gate.promise
      })

      registry.reportRemoteKernelDeployment(sessionId, { phase: 'checking' })
      // 99 rapid uploading ticks (1%..99%) inside one throttle window.
      const totalBytes = 256 * 1024 * 1024
      for (let pct = 1; pct <= 99; pct += 1) {
        registry.reportRemoteKernelDeployment(sessionId, {
          phase: 'uploading',
          file: 'kernel',
          variant: 'modern',
          bytesTransferred: Math.floor((totalBytes * pct) / 100),
          totalBytes
        })
      }
      // Phase transitions must never be delayed and must cancel stale intermediate upload ticks.
      registry.reportRemoteKernelDeployment(sessionId, {
        phase: 'verifying',
        variant: 'modern',
        bytesTransferred: totalBytes,
        totalBytes
      })
      registry.reportRemoteKernelDeployment(sessionId, { phase: 'ready', variant: 'modern' })

      gate.resolve()
      await run.done

      const deploymentEvents = readSessionEvents(sessionId).filter(
        (event) => event.type === 'remote_kernel_deployment_progress'
      )
      assert.deepEqual(
        deploymentEvents.map((event) => event.phase),
        ['checking', 'uploading', 'verifying', 'ready']
      )
      assert.deepEqual(
        emitted
          .filter((event) => event.type === 'remote_kernel_deployment_progress')
          .map((event) => event.phase),
        ['checking', 'uploading', 'verifying', 'ready']
      )
      // 1 run_started + 4 deployment events + 1 run_completed = 6 writes (was 104).
      assert.equal(appendCount, 6)
      assert.equal(manifestRenameCount, 6)
    } finally {
      appendSpy.mock.restore()
      renameSpy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('SessionRunnerRegistry flushes buffered deployment progress before run completion, failure, and approval', async () => {
  await withPhiDir(async () => {
    const emittedBySession = new Map<string, StoredSessionEvent[]>()
    const registry = new SessionRunnerRegistry({
      remoteDeploymentProgressIntervalMs: 60_000,
      onSessionEvent: (sessionId, event) => {
        const list = emittedBySession.get(sessionId) ?? []
        list.push(event)
        emittedBySession.set(sessionId, list)
      }
    })

    // 1) Normal completion flushes the final buffered upload bytes before run_completed.
    const completedSession = createTestSession()
    const completeGate = deferred()
    const completedRun = registry.startRun({
      sessionId: completedSession,
      runId: createRunId(),
      execute: () => completeGate.promise
    })
    registry.reportRemoteKernelDeployment(completedSession, {
      phase: 'uploading',
      file: 'kernel',
      bytesTransferred: 10,
      totalBytes: 100
    })
    registry.reportRemoteKernelDeployment(completedSession, {
      phase: 'uploading',
      file: 'kernel',
      bytesTransferred: 42,
      totalBytes: 100
    })
    registry.reportRemoteKernelDeployment(completedSession, {
      phase: 'uploading',
      file: 'kernel',
      bytesTransferred: 88,
      totalBytes: 100
    })
    completeGate.resolve()
    await completedRun.done

    const completedEvents = readSessionEvents(completedSession)
    assert.deepEqual(
      completedEvents.map((event) => `${event.type}:${event.bytesTransferred ?? ''}`),
      [
        'run_started:',
        'remote_kernel_deployment_progress:10',
        'remote_kernel_deployment_progress:88',
        'run_completed:'
      ]
    )

    // 2) Failure flushes buffered upload bytes before run_failed.
    const failedSession = createTestSession()
    const failGate = deferred()
    const failedRun = registry.startRun({
      sessionId: failedSession,
      runId: createRunId(),
      execute: () => failGate.promise
    })
    registry.reportRemoteKernelDeployment(failedSession, {
      phase: 'uploading',
      file: 'kernel',
      bytesTransferred: 5,
      totalBytes: 100
    })
    registry.reportRemoteKernelDeployment(failedSession, {
      phase: 'uploading',
      file: 'kernel',
      bytesTransferred: 60,
      totalBytes: 100
    })
    failGate.reject(new Error('network reset'))
    await failedRun.done

    const failedEvents = readSessionEvents(failedSession)
    assert.deepEqual(
      failedEvents.map((event) => `${event.type}:${event.bytesTransferred ?? ''}`),
      [
        'run_started:',
        'remote_kernel_deployment_progress:5',
        'remote_kernel_deployment_progress:60',
        'run_failed:'
      ]
    )

    // 3) Approval request flushes buffered upload bytes before approval_requested without delaying it.
    const approvalSession = createTestSession()
    const approvalGate = deferred()
    const approvalRun = registry.startRun({
      sessionId: approvalSession,
      runId: createRunId(),
      execute: () => approvalGate.promise
    })
    registry.reportRemoteKernelDeployment(approvalSession, {
      phase: 'uploading',
      file: 'kernel',
      bytesTransferred: 12,
      totalBytes: 100
    })
    registry.reportRemoteKernelDeployment(approvalSession, {
      phase: 'uploading',
      file: 'kernel',
      bytesTransferred: 75,
      totalBytes: 100
    })
    registry.markNeedsApproval(approvalSession, 'approval-1', { toolName: 'bash' })
    registry.markApprovalApproved(approvalSession, 'approval-1')
    approvalGate.resolve()
    await approvalRun.done

    assert.deepEqual(
      readSessionEvents(approvalSession).map(
        (event) => `${event.type}:${event.bytesTransferred ?? ''}`
      ),
      [
        'run_started:',
        'remote_kernel_deployment_progress:12',
        'remote_kernel_deployment_progress:75',
        'approval_requested:',
        'approval_approved:',
        'run_completed:'
      ]
    )
    assert.equal(emittedBySession.get(approvalSession)?.at(-1)?.type, 'run_completed')
  })
})

test('SessionRunnerRegistry cancels pending deployment timers cleanly on stopRun and stopAll', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry({
      remoteDeploymentProgressIntervalMs: 30
    })
    const firstSession = createTestSession()
    const secondSession = createTestSession()
    const firstGate = deferred()
    const secondGate = deferred()

    const firstRun = registry.startRun({
      sessionId: firstSession,
      runId: createRunId(),
      execute: () => firstGate.promise
    })
    const secondRun = registry.startRun({
      sessionId: secondSession,
      runId: createRunId(),
      execute: () => secondGate.promise
    })

    for (const sessionId of [firstSession, secondSession]) {
      registry.reportRemoteKernelDeployment(sessionId, {
        phase: 'uploading',
        file: 'kernel',
        bytesTransferred: 10,
        totalBytes: 100
      })
      registry.reportRemoteKernelDeployment(sessionId, {
        phase: 'uploading',
        file: 'kernel',
        bytesTransferred: 50,
        totalBytes: 100
      })
    }

    registry.stopRun(firstSession)
    firstGate.resolve()
    await firstRun.done

    registry.stopAll()
    secondGate.resolve()
    await secondRun.done

    // Wait past the throttle window to prove no leaked timer fires post-stop.
    await new Promise((resolve) => setTimeout(resolve, 60))

    for (const sessionId of [firstSession, secondSession]) {
      assert.deepEqual(
        readSessionEvents(sessionId).map(
          (event) => `${event.type}:${event.bytesTransferred ?? ''}`
        ),
        ['run_started:', 'remote_kernel_deployment_progress:10', 'run_interrupted:']
      )
    }
  })
})

test('finalizeRun skips remote auto-plan lock and directory fsync on normal runs while clearing real markers', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const normalSession = createTestSession()
    const markerSession = createTestSession()
    const otherRunSession = createTestSession()

    let lockMkdirCount = 0
    let lockRmdirCount = 0
    let fsyncCount = 0
    const originalMkdirSync = fs.mkdirSync
    const originalRmdirSync = fs.rmdirSync
    const originalFsyncSync = fs.fsyncSync
    const mkdirSpy = mock.method(fs, 'mkdirSync', (...args: Parameters<typeof fs.mkdirSync>) => {
      if (String(args[0]).includes('.pending-remote-auto-plan.lock')) lockMkdirCount += 1
      return originalMkdirSync(...args)
    })
    const rmdirSpy = mock.method(fs, 'rmdirSync', (...args: Parameters<typeof fs.rmdirSync>) => {
      if (String(args[0]).includes('.pending-remote-auto-plan.lock')) lockRmdirCount += 1
      return originalRmdirSync(...args)
    })
    const fsyncSpy = mock.method(fs, 'fsyncSync', (...args: Parameters<typeof fs.fsyncSync>) => {
      fsyncCount += 1
      return originalFsyncSync(...args)
    })
    syncBuiltinESMExports()

    try {
      // 1) Ordinary run with no pending remote auto-plan marker: zero lock/fsync syscalls.
      await registry.startRun({
        sessionId: normalSession,
        runId: createRunId(),
        execute: async () => undefined
      }).done
      assert.equal(lockMkdirCount, 0)
      assert.equal(lockRmdirCount, 0)
      assert.equal(fsyncCount, 0)

      // 2) Session with a marker for a DIFFERENT runId: fast-path skips lock/fsync and retains marker.
      const foreignDir = getSessionDir(otherRunSession)
      writePendingRemoteAutoPlan(foreignDir, {
        version: 1,
        phiSessionId: otherRunSession,
        runId: 'different-run-id',
        sessionGeneration: 1,
        mode: 'plan'
      })
      const mkdirsBeforeForeign = lockMkdirCount
      const fsyncsBeforeForeign = fsyncCount
      await registry.startRun({
        sessionId: otherRunSession,
        runId: createRunId(),
        execute: async () => undefined
      }).done
      assert.equal(lockMkdirCount, mkdirsBeforeForeign)
      assert.equal(fsyncCount, fsyncsBeforeForeign)
      assert.equal(readPendingRemoteAutoPlan(foreignDir).state, 'pending')

      // 3) Session with a matching marker for (sessionId, runId): full locked fsync'd cleanup runs.
      const matchingRunId = createRunId()
      const markerGate = deferred()
      const markerRun = registry.startRun({
        sessionId: markerSession,
        runId: matchingRunId,
        execute: () => markerGate.promise
      })
      const markerDir = getSessionDir(markerSession)
      writePendingRemoteAutoPlan(markerDir, {
        version: 1,
        phiSessionId: markerSession,
        runId: matchingRunId,
        sessionGeneration: 2,
        mode: 'plan_execute'
      })
      const mkdirsBeforeMatch = lockMkdirCount
      const fsyncsBeforeMatch = fsyncCount
      markerGate.resolve()
      await markerRun.done
      assert.equal(readPendingRemoteAutoPlan(markerDir).state, 'none')
      assert.equal(lockMkdirCount, mkdirsBeforeMatch + 1)
      assert.ok(fsyncCount > fsyncsBeforeMatch)
    } finally {
      mkdirSpy.mock.restore()
      rmdirSpy.mock.restore()
      fsyncSpy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('setChildApprovalState elides redundant manifest reads and writes across overlapping child approvals', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const sessionId = createTestSession()
    const gate = deferred()
    const run = registry.startRun({
      sessionId,
      runId: createRunId(),
      execute: () => gate.promise
    })

    let manifestStatCount = 0
    let manifestRenameCount = 0
    const originalStatSync = fs.statSync
    const originalRenameSync = fs.renameSync
    const statSpy = mock.method(fs, 'statSync', (...args: Parameters<typeof fs.statSync>) => {
      if (String(args[0]).endsWith('manifest.json')) manifestStatCount += 1
      return originalStatSync(...args)
    })
    const renameSpy = mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
      if (String(args[1]).endsWith('manifest.json')) manifestRenameCount += 1
      return originalRenameSync(...args)
    })
    syncBuiltinESMExports()

    try {
      // Transition running -> needs_approval writes manifest once.
      registry.setChildApprovalState(run, 'child-1', 'approval_requested')
      assert.equal(run.status, 'needs_approval')
      assert.equal(manifestRenameCount, 1)

      const statsAfterFirst = manifestStatCount
      // Duplicate request, overlapping second request, and resolving 1 of 2 keep status needs_approval
      // without touching manifest.json at all.
      registry.setChildApprovalState(run, 'child-1', 'approval_requested')
      registry.setChildApprovalState(run, 'child-2', 'approval_requested')
      registry.setChildApprovalState(run, 'child-1', 'approval_approved')
      assert.equal(run.status, 'needs_approval')
      assert.equal(manifestRenameCount, 1)
      assert.equal(manifestStatCount, statsAfterFirst)

      // Resolving the final pending child approval transitions needs_approval -> running once.
      registry.setChildApprovalState(run, 'child-2', 'approval_approved')
      assert.equal(run.status, 'running')
      assert.equal(manifestRenameCount, 2)
    } finally {
      statSpy.mock.restore()
      renameSpy.mock.restore()
      syncBuiltinESMExports()
    }

    assert.equal(findPhiSessionById(sessionId)?.status, 'running')
    gate.resolve()
    await run.done
    assert.equal(findPhiSessionById(sessionId)?.status, 'completed_unread')
  })
})
