import assert from 'node:assert/strict'
import fs, { mkdtempSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock } from 'node:test'

import { listSessions } from '../src/main/agent/session/sessions'
import { SessionRunnerRegistry } from '../src/main/agent/session/session-runner-registry'
import {
  clearSessionManifestCache,
  createPhiSession,
  createRunId,
  findPhiSessionById,
  listPhiSessions,
  listPhiSessionsForCwd,
  readSessionEvents
} from '../src/main/agent/session/session-store'

async function withPhiDir<T>(callback: (phiDir: string) => T | Promise<T>): Promise<T> {
  const previous = process.env.PI_CODING_AGENT_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-pool-cache-'))
  process.env.PI_CODING_AGENT_DIR = phiDir
  clearSessionManifestCache()
  try {
    return await callback(phiDir)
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

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function createTestSession(cwd = '/workspace'): string {
  return createPhiSession({
    kind: 'ordinary',
    cwd,
    cwdRealPath: cwd,
    title: 'Pool Test',
    permissionMode: 'auto'
  }).sessionId
}

test('SessionRunnerRegistry pool queues overflow runs in FIFO order and caps concurrent execution', async () => {
  await withPhiDir(async () => {
    const settled: string[] = []
    const registry = new SessionRunnerRegistry({
      maxActiveRuns: 2,
      maxQueuedRuns: 10,
      onRunSettled: (sessionId) => {
        settled.push(sessionId)
      }
    })

    const gates = Array.from({ length: 6 }, () => deferred())
    const startedOrder: number[] = []
    let concurrent = 0
    let peakConcurrent = 0

    const runs = gates.map((gate, index) => {
      const sessionId = createTestSession(`/workspace/p-${index}`)
      return registry.startRun({
        sessionId,
        runId: createRunId(),
        execute: async () => {
          startedOrder.push(index)
          concurrent += 1
          peakConcurrent = Math.max(peakConcurrent, concurrent)
          await gate.promise
          concurrent -= 1
        }
      })
    })

    // First 2 are active, remaining 4 are queued without throwing.
    assert.equal(registry.activeCount, 2)
    assert.equal(registry.queuedCount, 4)
    assert.equal(registry.getActiveRuns().length, 6)

    // Release runs one by one and verify FIFO drain.
    for (const gate of gates) {
      gate.resolve()
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    await Promise.all(runs.map((run) => run.done))
    assert.equal(peakConcurrent, 2)
    assert.deepEqual(startedOrder, [0, 1, 2, 3, 4, 5])
    assert.equal(registry.activeCount, 0)
    assert.equal(registry.queuedCount, 0)
    assert.equal(settled.length, 6)
  })
})

test('stopRun cancels a queued run before execute is ever invoked', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry({
      maxActiveRuns: 1,
      maxQueuedRuns: 4
    })

    const gate1 = deferred()
    const s1 = createTestSession('/workspace/s1')
    const s2 = createTestSession('/workspace/s2')
    const s3 = createTestSession('/workspace/s3')

    const executed: string[] = []
    const run1 = registry.startRun({
      sessionId: s1,
      runId: createRunId(),
      execute: async () => {
        executed.push(s1)
        await gate1.promise
      }
    })
    const run2 = registry.startRun({
      sessionId: s2,
      runId: createRunId(),
      execute: async () => {
        executed.push(s2)
      }
    })
    const run3 = registry.startRun({
      sessionId: s3,
      runId: createRunId(),
      execute: async () => {
        executed.push(s3)
      }
    })

    assert.equal(registry.activeCount, 1)
    assert.equal(registry.queuedCount, 2)

    registry.stopRun(s2)
    await run2.done
    assert.equal(run2.outcome, 'stopped')
    assert.equal(findPhiSessionById(s2)?.lastRunOutcome, 'stopped')
    assert.equal(registry.queuedCount, 1)

    gate1.resolve()
    await Promise.all([run1.done, run3.done])
    assert.deepEqual(executed, [s1, s3])
  })
})

test('stopAll cancels queued runs without starting them when active runs abort', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry({
      maxActiveRuns: 1,
      maxQueuedRuns: 4
    })

    const s1 = createTestSession('/workspace/s1')
    const s2 = createTestSession('/workspace/s2')
    let s2Executed = false

    const run1 = registry.startRun({
      sessionId: s1,
      runId: createRunId(),
      execute: ({ signal }) =>
        new Promise((_resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason)
            return
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    })
    const run2 = registry.startRun({
      sessionId: s2,
      runId: createRunId(),
      execute: async () => {
        s2Executed = true
      }
    })

    registry.stopAll()
    await Promise.all([run1.done, run2.done])
    assert.equal(s2Executed, false)
    assert.equal(registry.activeCount, 0)
    assert.equal(registry.queuedCount, 0)
  })
})

test('session directory listing cache eliminates repeated readdirSync and filters by cwd', async () => {
  await withPhiDir(() => {
    createTestSession('/workspace/alpha')
    createTestSession('/workspace/alpha')
    createTestSession('/workspace/beta')

    // Prime directory + manifest caches once.
    assert.equal(listPhiSessions().length, 3)

    let readdirCalls = 0
    const originalReaddirSync = fs.readdirSync
    const spy = mock.method(fs, 'readdirSync', (...args: Parameters<typeof fs.readdirSync>) => {
      readdirCalls += 1
      return originalReaddirSync(...args)
    })
    syncBuiltinESMExports()
    try {
      for (let i = 0; i < 10; i += 1) {
        assert.equal(listPhiSessions().length, 3)
        assert.equal(listPhiSessionsForCwd('/workspace/alpha').length, 2)
        assert.equal(listPhiSessionsForCwd('/workspace/beta').length, 1)
      }
      assert.equal(readdirCalls, 0)
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }

    // Creating a new session invalidates the directory list cache immediately.
    createTestSession('/workspace/beta')
    assert.equal(listPhiSessionsForCwd('/workspace/beta').length, 2)
  })
})

test('SessionRunnerRegistry.setMaxActiveRuns drains queued runs immediately when raised and respects lower limit', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry({ maxActiveRuns: 1, maxQueuedRuns: 8 })
    const s1 = createTestSession('/workspace/dyn1')
    const s2 = createTestSession('/workspace/dyn2')
    const s3 = createTestSession('/workspace/dyn3')
    const s4 = createTestSession('/workspace/dyn4')

    const gates = new Map<string, () => void>()
    const started: string[] = []
    const makeExec = (id: string) => () =>
      new Promise<void>((resolve) => {
        started.push(id)
        gates.set(id, resolve)
      })

    const run1 = registry.startRun({ sessionId: s1, runId: createRunId(), execute: makeExec('s1') })
    const run2 = registry.startRun({ sessionId: s2, runId: createRunId(), execute: makeExec('s2') })
    const run3 = registry.startRun({ sessionId: s3, runId: createRunId(), execute: makeExec('s3') })
    const run4 = registry.startRun({ sessionId: s4, runId: createRunId(), execute: makeExec('s4') })

    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(started, ['s1'])
    assert.equal(registry.activeCount, 1)
    assert.equal(registry.queuedCount, 3)

    // Raising the limit from 1 -> 3 immediately starts s2 and s3 while s4 remains queued.
    registry.setMaxActiveRuns(3)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(registry.getMaxActiveRuns(), 3)
    assert.deepEqual(started, ['s1', 's2', 's3'])
    assert.equal(registry.activeCount, 3)
    assert.equal(registry.queuedCount, 1)

    // Lowering the limit back to 2 lets s1..s3 finish without interruption;
    // completing s1 leaves 2 active (s2, s3) so s4 stays queued until another slot frees up.
    registry.setMaxActiveRuns(2)
    gates.get('s1')?.()
    await run1.done
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(started, ['s1', 's2', 's3'])
    assert.equal(registry.activeCount, 2)
    assert.equal(registry.queuedCount, 1)

    gates.get('s2')?.()
    await run2.done
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(started, ['s1', 's2', 's3', 's4'])
    assert.equal(registry.activeCount, 2)
    assert.equal(registry.queuedCount, 0)

    gates.get('s3')?.()
    gates.get('s4')?.()
    await Promise.all([run3.done, run4.done])
    assert.equal(registry.activeCount, 0)
  })
})

test('listPhiSessionsForCwd uses cwd index to avoid O(projects * totalSessions) statSync scans', async () => {
  await withPhiDir(() => {
    const projectCount = 20
    const sessionsPerProject = 5
    for (let p = 0; p < projectCount; p += 1) {
      for (let s = 0; s < sessionsPerProject; s += 1) {
        createTestSession(`/workspace/proj-${p}`)
      }
    }

    // Prime the cwd index once.
    assert.equal(listPhiSessionsForCwd('/workspace/proj-0').length, sessionsPerProject)

    let statCalls = 0
    const originalStatSync = fs.statSync
    const spy = mock.method(fs, 'statSync', (...args: Parameters<typeof fs.statSync>) => {
      statCalls += 1
      return originalStatSync(...args)
    })
    syncBuiltinESMExports()
    try {
      for (let p = 0; p < projectCount; p += 1) {
        assert.equal(listPhiSessionsForCwd(`/workspace/proj-${p}`).length, sessionsPerProject)
      }
      // Without cwd index: 20 * (1 dir + 100 manifests) = 2020 statSync calls.
      // With cwd index: 20 * (1 dir + 5 manifests) = 120 statSync calls.
      assert.ok(statCalls <= 140, `Expected <=140 statSync calls, got ${statCalls}`)
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('listPhiSessionsForCwd prunes cwd index when a manifest file is removed externally', async () => {
  await withPhiDir(() => {
    const kept = createPhiSession({
      kind: 'project',
      cwd: '/workspace/proj-prune',
      permissionMode: 'auto'
    })
    const removed = createPhiSession({
      kind: 'project',
      cwd: '/workspace/proj-prune',
      permissionMode: 'auto'
    })

    assert.equal(listPhiSessionsForCwd('/workspace/proj-prune').length, 2)

    // Remove only manifest.json (parent sessions/ dir stat does not change).
    rmSync(join(removed.dir, 'manifest.json'))

    // First call detects the missing manifest and prunes removed.sessionId from cachedCwdIndex.
    const afterDelete = listPhiSessionsForCwd('/workspace/proj-prune')
    assert.deepEqual(
      afterDelete.map((m) => m.sessionId),
      [kept.sessionId]
    )

    // Subsequent call should only stat sessions/ + kept's manifest, never removed again.
    const stattedPaths: string[] = []
    const originalStatSync = fs.statSync
    const spy = mock.method(fs, 'statSync', (...args: Parameters<typeof fs.statSync>) => {
      stattedPaths.push(String(args[0]))
      return originalStatSync(...args)
    })
    syncBuiltinESMExports()
    try {
      const secondRead = listPhiSessionsForCwd('/workspace/proj-prune')
      assert.deepEqual(
        secondRead.map((m) => m.sessionId),
        [kept.sessionId]
      )
      assert.equal(
        stattedPaths.some((p) => p.includes(removed.sessionId)),
        false
      )
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('listSessions with skipRuntimeSessions returns phi-managed sessions without scanning runtime', async () => {
  await withPhiDir(async (phiDir) => {
    const projectDir = join(phiDir, 'remote-anchor')
    const session = createPhiSession({
      kind: 'project',
      cwd: projectDir,
      permissionMode: 'auto',
      title: 'SSH session'
    })

    const summaries = await listSessions(projectDir, { skipRuntimeSessions: true })
    assert.equal(summaries.length, 1)
    assert.equal(summaries[0]?.phiSessionId, session.sessionId)
    assert.equal(summaries[0]?.name, 'SSH session')
  })
})

test('queued runs report queued status, live positions, and transition to running on dequeue', async () => {
  await withPhiDir(async () => {
    const emitted: Array<{
      sessionId: string
      type: string
      queued?: unknown
      queuePosition?: unknown
    }> = []
    const queueSnapshots: Array<
      Array<{ sessionId: string; queuePosition: number; maxActiveRuns: number }>
    > = []
    const registry = new SessionRunnerRegistry({
      maxActiveRuns: 1,
      maxQueuedRuns: 4,
      onSessionEvent: (sessionId, event) => {
        emitted.push({
          sessionId,
          type: event.type,
          queued: event.queued,
          queuePosition: event.queuePosition
        })
      },
      onQueueChanged: (entries) => {
        queueSnapshots.push(
          entries.map((entry) => ({
            sessionId: entry.sessionId,
            queuePosition: entry.queuePosition,
            maxActiveRuns: entry.maxActiveRuns
          }))
        )
      }
    })

    const gate1 = deferred()
    const gate2 = deferred()
    const gate3 = deferred()
    const s1 = createTestSession('/workspace/q1')
    const s2 = createTestSession('/workspace/q2')
    const s3 = createTestSession('/workspace/q3')

    const run1 = registry.startRun({
      sessionId: s1,
      runId: createRunId(),
      execute: async () => {
        await gate1.promise
      }
    })
    const run2 = registry.startRun({
      sessionId: s2,
      runId: createRunId(),
      execute: async () => {
        await gate2.promise
      }
    })
    const run3 = registry.startRun({
      sessionId: s3,
      runId: createRunId(),
      execute: async () => {
        await gate3.promise
      }
    })

    assert.equal(run1.status, 'running')
    assert.equal(run2.status, 'queued')
    assert.equal(run3.status, 'queued')
    assert.equal(findPhiSessionById(s1)?.status, 'running')
    assert.equal(findPhiSessionById(s2)?.status, 'queued')
    assert.equal(findPhiSessionById(s3)?.status, 'queued')
    assert.equal(registry.getQueuePosition(s1), undefined)
    assert.equal(registry.getQueuePosition(s2), 1)
    assert.equal(registry.getQueuePosition(s3), 2)

    const s2Start = emitted.find((e) => e.sessionId === s2 && e.type === 'run_started')
    assert.equal(s2Start?.queued, true)
    assert.equal(s2Start?.queuePosition, 1)

    // Completing s1 dequeues s2 -> running and shifts s3 from #2 -> #1.
    gate1.resolve()
    await run1.done
    assert.equal(run2.status, 'running')
    assert.equal(findPhiSessionById(s2)?.status, 'running')
    assert.equal(registry.getQueuePosition(s2), undefined)
    assert.equal(registry.getQueuePosition(s3), 1)
    assert.equal(
      emitted.some((e) => e.sessionId === s2 && e.type === 'run_dequeued'),
      true
    )
    assert.deepEqual(queueSnapshots.at(-1), [{ sessionId: s3, queuePosition: 1, maxActiveRuns: 1 }])

    gate2.resolve()
    gate3.resolve()
    await Promise.all([run2.done, run3.done])
    assert.equal(registry.activeCount, 0)
    assert.equal(registry.queuedCount, 0)
  })
})

test('queued and dequeued callbacks observe consistent registry state and setMaxActiveRuns notifies once', async () => {
  await withPhiDir(async () => {
    const callbackObservations: Array<{
      event: string
      sessionId: string
      activeRunStatus: string | undefined
      queuePosition: number | undefined
    }> = []
    let queueChangeCalls = 0
    const registry = new SessionRunnerRegistry({
      maxActiveRuns: 1,
      maxQueuedRuns: 4,
      onSessionEvent: (sessionId, event) => {
        if (event.type === 'run_started' || event.type === 'run_dequeued') {
          callbackObservations.push({
            event: event.type,
            sessionId,
            activeRunStatus: registry.getActiveRun(sessionId)?.status,
            queuePosition: registry.getQueuePosition(sessionId)
          })
        }
      },
      onQueueChanged: () => {
        queueChangeCalls += 1
      }
    })

    const gate1 = deferred()
    const gate2 = deferred()
    const gate3 = deferred()
    const s1 = createTestSession('/workspace/atomic-1')
    const s2 = createTestSession('/workspace/atomic-2')
    const s3 = createTestSession('/workspace/atomic-3')

    const r1 = registry.startRun({ sessionId: s1, runId: 'r1', execute: () => gate1.promise })
    const r2 = registry.startRun({ sessionId: s2, runId: 'r2', execute: () => gate2.promise })
    const r3 = registry.startRun({ sessionId: s3, runId: 'r3', execute: () => gate3.promise })

    const s2QueuedObs = callbackObservations.find(
      (obs) => obs.sessionId === s2 && obs.event === 'run_started'
    )
    assert.equal(s2QueuedObs?.activeRunStatus, 'queued')
    assert.equal(s2QueuedObs?.queuePosition, 1)

    // Raising maxActiveRuns from 1 -> 2 drains s2 and should fire onQueueChanged exactly once (for s3).
    queueChangeCalls = 0
    registry.setMaxActiveRuns(2)
    assert.equal(queueChangeCalls, 1)

    const s2DequeuedObs = callbackObservations.find(
      (obs) => obs.sessionId === s2 && obs.event === 'run_dequeued'
    )
    assert.equal(s2DequeuedObs?.activeRunStatus, 'running')
    assert.equal(s2DequeuedObs?.queuePosition, undefined)

    gate1.resolve()
    gate2.resolve()
    gate3.resolve()
    await Promise.all([r1.done, r2.done, r3.done])
  })
})

test('stopAll cancels queued runs without broadcasting queue shifts or draining them', async () => {
  await withPhiDir(async () => {
    let queueChangeCalls = 0
    const executed: string[] = []
    const registry = new SessionRunnerRegistry({
      maxActiveRuns: 1,
      maxQueuedRuns: 4,
      onQueueChanged: () => {
        queueChangeCalls += 1
      }
    })

    const gate1 = deferred()
    const s1 = createTestSession('/workspace/stopall-1')
    const s2 = createTestSession('/workspace/stopall-2')
    const s3 = createTestSession('/workspace/stopall-3')
    const s4 = createTestSession('/workspace/stopall-4')

    const r1 = registry.startRun({
      sessionId: s1,
      runId: 'r1',
      execute: async ({ signal }) => {
        executed.push(s1)
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          void gate1.promise.then(resolve)
        })
      }
    })
    const r2 = registry.startRun({
      sessionId: s2,
      runId: 'r2',
      execute: async () => {
        executed.push(s2)
      }
    })
    const r3 = registry.startRun({
      sessionId: s3,
      runId: 'r3',
      execute: async () => {
        executed.push(s3)
      }
    })
    const r4 = registry.startRun({
      sessionId: s4,
      runId: 'r4',
      execute: async () => {
        executed.push(s4)
      }
    })

    // Let r1 enter execute() before stopAll() so we verify only r1 executed and queued runs never start.
    await Promise.resolve()
    queueChangeCalls = 0
    registry.stopAll()
    await Promise.all([r1.done, r2.done, r3.done, r4.done])

    assert.equal(queueChangeCalls, 0)
    assert.deepEqual(executed, [s1])
    assert.equal(registry.activeCount, 0)
    assert.equal(registry.queuedCount, 0)
    const cancelledQueuedEvents = readSessionEvents(s2)
    const cancelledTerminal = cancelledQueuedEvents.find((e) => e.type === 'run_interrupted')
    assert.equal(cancelledTerminal?.durationMs, 0)
  })
})

test('startRun rolls back active and queued slots if event persistence throws', async () => {
  await withPhiDir(async () => {
    let failNextEvent = true
    const registry = new SessionRunnerRegistry({
      maxActiveRuns: 1,
      maxQueuedRuns: 4,
      onSessionEvent: () => {
        if (failNextEvent) {
          failNextEvent = false
          throw new Error('simulated event failure')
        }
      }
    })

    const s1 = createTestSession('/workspace/rollback-1')
    const s2 = createTestSession('/workspace/rollback-2')
    const gate1 = deferred()

    assert.throws(
      () => registry.startRun({ sessionId: s1, runId: 'r1-fail', execute: async () => undefined }),
      /simulated event failure/
    )
    assert.equal(registry.activeCount, 0)
    assert.equal(registry.getActiveRun(s1), null)

    // Session s1 can immediately start after rollback.
    const r1 = registry.startRun({ sessionId: s1, runId: 'r1-ok', execute: () => gate1.promise })
    assert.equal(registry.activeCount, 1)

    // Now simulate failure when queueing s2; queuedRuns must roll back cleanly.
    failNextEvent = true
    assert.throws(
      () => registry.startRun({ sessionId: s2, runId: 'r2-fail', execute: async () => undefined }),
      /simulated event failure/
    )
    assert.equal(registry.queuedCount, 0)
    assert.equal(registry.getActiveRun(s2), null)

    gate1.resolve()
    await r1.done
  })
})
