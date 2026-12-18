import assert from 'node:assert/strict'
import fs, { mkdtempSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock } from 'node:test'

import { SessionRunnerRegistry } from '../src/main/agent/session/session-runner-registry'
import {
  clearSessionManifestCache,
  createPhiSession,
  createRunId,
  findPhiSessionById,
  listPhiSessions,
  listPhiSessionsForCwd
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
    const spy = mock.method(
      fs,
      'readdirSync',
      (...args: Parameters<typeof fs.readdirSync>) => {
        readdirCalls += 1
        return originalReaddirSync(...args)
      }
    )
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
