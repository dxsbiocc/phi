import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionLifecycleRegistry } from '../src/main/app-state/session-lifecycle-registry'
import {
  DEFAULT_MAX_IDLE_SESSIONS,
  DEFAULT_SESSION_IDLE_TTL_MS,
  createSessionIdleReaper,
  type SessionIdleReapReason
} from '../src/main/session-runtime/session-idle-reaper'

interface FakeRemoteKernelHandle {
  id: string
  disposed: boolean
}

function mountSession(
  lifecycles: SessionLifecycleRegistry<FakeRemoteKernelHandle>,
  key: string
): Promise<FakeRemoteKernelHandle> {
  const lifecycle = lifecycles.forKey(key)
  const record = lifecycle.getOrCreate(
    { path: `phi://${key}`, cwd: `/data/${key}`, permissionMode: 'auto' },
    async () => ({ id: key, disposed: false })
  )
  return record.promise
}

test('LRU eviction caps idle mounted sessions to default limit (5) and supports clean remount', async () => {
  let clock = 1_000
  const lifecycles = new SessionLifecycleRegistry<FakeRemoteKernelHandle>((k) => k)
  let activeKey = 'proj-1'
  const disposedIds: string[] = []
  const reapedReasons: Array<{ key: string; reason: SessionIdleReapReason }> = []

  const reaper = createSessionIdleReaper<FakeRemoteKernelHandle>({
    lifecycles,
    canonicalizeKey: (k) => k,
    phiSessionIdForKey: (k) => k,
    getActiveSessionKey: () => activeKey,
    hasSyncInFlightWork: () => false,
    hasInFlightWork: async () => false,
    cleanupSessionRecord: async (record, options) => {
      assert.deepEqual(options, { cancelApprovals: false, abort: false })
      const handle = await record.promise
      handle.disposed = true
      disposedIds.push(handle.id)
    },
    onReaped: ({ sessionKey, reason }) => {
      reapedReasons.push({ key: sessionKey, reason })
    },
    now: () => clock
  })

  // Open 16 remote projects sequentially; proj-16 remains active at the end
  for (let i = 1; i <= 16; i += 1) {
    const key = `proj-${i}`
    activeKey = key
    await mountSession(lifecycles, key)
    clock += 1_000
    reaper.touch(key, { scheduleSweepIfOverCapacity: false })
  }

  assert.equal(reaper.countMountedSessions(), 16)
  const reaped = await reaper.sweep()

  // 1 active (proj-16) + 5 most-recent idle (proj-11..proj-15) = 6 mounted; 10 oldest reaped
  assert.equal(reaped, 10)
  assert.equal(reaper.countMountedSessions(), 1 + DEFAULT_MAX_IDLE_SESSIONS)
  assert.deepEqual(disposedIds, [
    'proj-1',
    'proj-2',
    'proj-3',
    'proj-4',
    'proj-5',
    'proj-6',
    'proj-7',
    'proj-8',
    'proj-9',
    'proj-10'
  ])
  assert.ok(reapedReasons.every((entry) => entry.reason === 'lru'))

  // Re-mounting an evicted session works seamlessly with incremented generation
  const previousGeneration = lifecycles.forKey('proj-1').currentGeneration
  assert.equal(previousGeneration, 1)
  const remounted = await mountSession(lifecycles, 'proj-1')
  assert.equal(remounted.disposed, false)
  assert.equal(lifecycles.forKey('proj-1').currentResolvedResult(), remounted)

  reaper.dispose()
})

test('TTL eviction reaps idle sessions past idleTtlMs while preserving the focused session', async () => {
  let clock = 10_000
  const lifecycles = new SessionLifecycleRegistry<FakeRemoteKernelHandle>((k) => k)
  const activeKey = 'proj-active'
  const disposedIds: string[] = []

  const reaper = createSessionIdleReaper<FakeRemoteKernelHandle>({
    lifecycles,
    canonicalizeKey: (k) => k,
    phiSessionIdForKey: (k) => k,
    getActiveSessionKey: () => activeKey,
    hasSyncInFlightWork: () => false,
    hasInFlightWork: async () => false,
    cleanupSessionRecord: async (record) => {
      const handle = await record.promise
      handle.disposed = true
      disposedIds.push(handle.id)
    },
    now: () => clock
  })

  await mountSession(lifecycles, 'proj-idle-1')
  reaper.touch('proj-idle-1', { scheduleSweepIfOverCapacity: false })
  await mountSession(lifecycles, 'proj-idle-2')
  reaper.touch('proj-idle-2', { scheduleSweepIfOverCapacity: false })
  await mountSession(lifecycles, 'proj-active')
  reaper.touch('proj-active', { scheduleSweepIfOverCapacity: false })

  // Before TTL expires, nothing is reaped (2 idle <= 5)
  clock += DEFAULT_SESSION_IDLE_TTL_MS - 1
  assert.equal(await reaper.sweep(), 0)
  assert.equal(reaper.countMountedSessions(), 3)

  // Past TTL, both idle sessions are reaped; active session stays mounted
  clock += 2
  assert.equal(await reaper.sweep(), 2)
  assert.deepEqual(disposedIds, ['proj-idle-1', 'proj-idle-2'])
  assert.equal(reaper.countMountedSessions(), 1)
  assert.equal(reaper.stats().reapedByTtl, 2)
  assert.ok(lifecycles.forKey('proj-active').currentRecord !== null)

  reaper.dispose()
})

test('active prompts, background jobs, connecting sessions, and TOCTOU races are never evicted', async () => {
  let clock = 1_000
  const lifecycles = new SessionLifecycleRegistry<FakeRemoteKernelHandle>((k) => k)
  const activeKey = 'proj-focus'
  const syncBusy = new Set<string>(['proj-running'])
  const backgroundBusy = new Set<string>(['proj-bg-job'])
  const disposedIds: string[] = []

  const reaper = createSessionIdleReaper<FakeRemoteKernelHandle>({
    lifecycles,
    canonicalizeKey: (k) => k,
    phiSessionIdForKey: (k) => k,
    getActiveSessionKey: () => activeKey,
    hasSyncInFlightWork: (key) => syncBusy.has(key),
    hasInFlightWork: async (key) => {
      // Simulate TOCTOU: proj-toctou becomes busy while async probe is in flight
      if (key === 'proj-toctou') {
        await Promise.resolve()
        syncBusy.add('proj-toctou')
      }
      return false
    },
    hasActiveBackgroundWork: async (id) => backgroundBusy.has(id),
    cleanupSessionRecord: async (record) => {
      const handle = await record.promise
      disposedIds.push(handle.id)
    },
    maxIdleSessions: 0,
    now: () => clock
  })

  await mountSession(lifecycles, 'proj-focus')
  await mountSession(lifecycles, 'proj-running')
  await mountSession(lifecycles, 'proj-bg-job')
  await mountSession(lifecycles, 'proj-toctou')
  await mountSession(lifecycles, 'proj-evictable')

  // Mount one session that is still connecting (unresolved promise)
  let releaseConnect!: (h: FakeRemoteKernelHandle) => void
  lifecycles.forKey('proj-connecting').getOrCreate(
    { path: 'phi://proj-connecting', cwd: '/data/connecting', permissionMode: 'auto' },
    () =>
      new Promise<FakeRemoteKernelHandle>((resolve) => {
        releaseConnect = resolve
      })
  )

  for (const key of [
    'proj-focus',
    'proj-running',
    'proj-bg-job',
    'proj-toctou',
    'proj-evictable',
    'proj-connecting'
  ]) {
    reaper.touch(key, { scheduleSweepIfOverCapacity: false })
  }

  clock += DEFAULT_SESSION_IDLE_TTL_MS + 1_000
  const reaped = await reaper.sweep()
  assert.equal(reaped, 1)
  assert.deepEqual(disposedIds, ['proj-evictable'])
  assert.equal(reaper.countMountedSessions(), 5)

  releaseConnect({ id: 'proj-connecting', disposed: false })
  reaper.dispose()
})

test('20-project concurrent GPU stress test keeps mounted handles strictly bounded', async () => {
  let clock = 0
  const lifecycles = new SessionLifecycleRegistry<FakeRemoteKernelHandle>((k) => k)
  let activeKey = 'gpu-1'
  const running = new Set<string>(['gpu-1', 'gpu-2', 'gpu-3', 'gpu-4'])
  let maxMountedObserved = 0

  const reaper = createSessionIdleReaper<FakeRemoteKernelHandle>({
    lifecycles,
    canonicalizeKey: (k) => k,
    phiSessionIdForKey: (k) => k,
    getActiveSessionKey: () => activeKey,
    hasSyncInFlightWork: (key) => running.has(key),
    hasInFlightWork: async (key) => running.has(key),
    cleanupSessionRecord: async (record) => {
      const handle = await record.promise
      handle.disposed = true
    },
    now: () => clock
  })

  // Start 4 concurrent GPU tasks
  for (const key of running) {
    await mountSession(lifecycles, key)
    clock += 1_000
    reaper.touch(key, { scheduleSweepIfOverCapacity: false })
  }

  // User hops across 16 additional GPU projects while 4 remain running
  for (let i = 5; i <= 20; i += 1) {
    const key = `gpu-${i}`
    activeKey = key
    await mountSession(lifecycles, key)
    clock += 1_000
    reaper.touch(key, { scheduleSweepIfOverCapacity: false })
    await reaper.sweep()
    maxMountedObserved = Math.max(maxMountedObserved, reaper.countMountedSessions())
  }

  // At peak: 4 running + 1 focused + 5 idle LRU = 10 (instead of 20 unbounded!)
  assert.ok(maxMountedObserved <= 10, `expected <= 10 mounted, got ${maxMountedObserved}`)
  assert.equal(reaper.countMountedSessions(), 10)
  for (const key of running) {
    assert.ok(
      lifecycles.forKey(key).currentRecord !== null,
      `${key} must stay mounted while running`
    )
  }

  // Once the 4 GPU runs finish, next sweep trims total mounted down to 1 focused + 5 idle = 6
  running.clear()
  clock += 1_000
  await reaper.sweep()
  assert.equal(reaper.countMountedSessions(), 1 + DEFAULT_MAX_IDLE_SESSIONS)

  // After idle TTL, only the focused session stays mounted (1)
  clock += DEFAULT_SESSION_IDLE_TTL_MS + 1_000
  await reaper.sweep()
  assert.equal(reaper.countMountedSessions(), 1)
  assert.equal(reaper.stats().totalReaped, 19)

  reaper.dispose()
})
