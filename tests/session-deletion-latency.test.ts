import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  clearSessionManifestCache,
  getSessionManifestCacheSize,
  listSessionDirIds,
  listSessionIdsForCwd
} from '../src/main/agent/session/manifest-file'
import {
  createPhiSession,
  deletePhiSession,
  findPhiSessionById,
  getPhiSessionsDir
} from '../src/main/agent/session/session-store'
import {
  drainPendingTrashRemovals,
  getPhiTrashDir,
  moveToTrashAndScheduleDelete,
  sweepPhiTrashInBackground
} from '../src/main/agent/session/session-trash'
import {
  evictProjectSessionFromCache,
  loadProjectSessionsCached,
  resetProjectSessionLoadCacheForTesting,
  subscribeProjectSessionEviction
} from '../src/renderer/src/components/session-sidebar/projectSessionLoading'
import {
  lookupProjectIdForSession,
  registerSessionProject,
  resetSessionProjectIndexForTesting,
  unregisterSessionProject
} from '../src/renderer/src/lib/projectSessionRefresh'
import { useSessionStore } from '../src/renderer/src/stores/sessionStore'
import type { SessionSummary } from '../src/renderer/src/types'

async function withTempPhiAgentDir(fn: (agentDir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'phi-delete-latency-'))
  const previous = process.env.PHI_AGENT_DIR
  process.env.PHI_AGENT_DIR = dir
  clearSessionManifestCache()
  try {
    await fn(dir)
    await drainPendingTrashRemovals(3000)
  } finally {
    clearSessionManifestCache()
    if (previous === undefined) delete process.env.PHI_AGENT_DIR
    else process.env.PHI_AGENT_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
}

test('moveToTrashAndScheduleDelete atomically hides directory before async unlink and sweeps leftovers on startup', async () => {
  await withTempPhiAgentDir(async (agentDir) => {
    const targetDir = join(agentDir, 'sessions', 'sample-session')
    mkdirSync(join(targetDir, 'nested'), { recursive: true })
    writeFileSync(join(targetDir, 'nested', 'payload.bin'), 'data', 'utf8')

    // Missing path is a safe no-op.
    assert.equal(moveToTrashAndScheduleDelete(join(agentDir, 'sessions', 'missing')), false)

    // Rename detaches the directory synchronously before returning.
    const moved = moveToTrashAndScheduleDelete(targetDir, { agentDir, label: 'sample-session' })
    assert.equal(moved, true)
    assert.equal(existsSync(targetDir), false)

    // Draining waits for the background rm to finish cleaning .trash/.
    await drainPendingTrashRemovals(3000)
    const trashDir = getPhiTrashDir(agentDir)
    assert.equal(existsSync(join(trashDir, 'sample-session')), false)

    // Simulate a leftover crash artifact under .trash/ and verify startup sweep cleans it.
    const staleEntry = join(trashDir, 'crashed-session-123')
    mkdirSync(staleEntry, { recursive: true })
    writeFileSync(join(staleEntry, 'orphan.txt'), 'orphan', 'utf8')
    const swept = await sweepPhiTrashInBackground(agentDir)
    assert.ok(swept >= 1)
    assert.equal(existsSync(staleEntry), false)
  })
})

test('deletePhiSession evicts only the deleted session from caches without invalidating sibling entries', async () => {
  await withTempPhiAgentDir(async () => {
    const first = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace/alpha',
      cwdRealPath: '/workspace/alpha'
    })
    const second = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace/alpha',
      cwdRealPath: '/workspace/alpha'
    })
    const third = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace/beta',
      cwdRealPath: '/workspace/beta'
    })

    const sessionsDir = getPhiSessionsDir()
    assert.equal(listSessionDirIds(sessionsDir).length, 3)
    assert.deepEqual(
      [...listSessionIdsForCwd(sessionsDir, '/workspace/alpha')].sort(),
      [first.sessionId, second.sessionId].sort()
    )
    assert.deepEqual([...listSessionIdsForCwd(sessionsDir, '/workspace/beta')], [third.sessionId])
    assert.equal(getSessionManifestCacheSize(), 3)

    deletePhiSession(first.sessionId)
    assert.equal(findPhiSessionById(first.sessionId), null)
    assert.equal(getSessionManifestCacheSize(), 2)
    assert.deepEqual(
      [...listSessionDirIds(sessionsDir)].sort(),
      [second.sessionId, third.sessionId].sort()
    )
    assert.deepEqual([...listSessionIdsForCwd(sessionsDir, '/workspace/alpha')], [second.sessionId])
    assert.deepEqual([...listSessionIdsForCwd(sessionsDir, '/workspace/beta')], [third.sessionId])
  })
})

function makeSummary(id: string): SessionSummary {
  return {
    id,
    phiSessionId: id,
    path: `phi-session://${id}`,
    name: `Session ${id}`,
    created: '2026-12-22T00:00:00.000Z',
    modified: '2026-12-22T00:00:00.000Z',
    messageCount: 2,
    firstMessage: `Hello ${id}`
  }
}

test('sessionStore optimistic local deletion clears active identity, suppresses stale refresh flicker, and rolls back atomically', async () => {
  const s1 = makeSummary('s1')
  const s2 = makeSummary('s2')
  const initialState = useSessionStore.getState()
  useSessionStore.setState({
    sessions: [s1, s2],
    activeSessionPath: s1.path,
    activePhiSessionId: s1.phiSessionId ?? null,
    activeSessionName: s1.name ?? null,
    deletingSessionsByPath: new Map()
  })

  const previousWindow = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = {
    api: {
      listSessions: async () => [s1, s2]
    }
  }

  try {
    const { removedSummary, previousActive } = useSessionStore
      .getState()
      .beginSessionDeletion(s1.path, 'local')
    assert.equal(removedSummary?.path, s1.path)
    assert.equal(previousActive?.activeSessionPath, s1.path)
    assert.equal(useSessionStore.getState().activeSessionPath, null)
    assert.equal(useSessionStore.getState().activePhiSessionId, null)
    assert.deepEqual(
      useSessionStore.getState().sessions.map((s) => s.path),
      [s2.path]
    )

    // Concurrent refreshSessions returning stale snapshot must NOT resurrect s1.
    await useSessionStore.getState().refreshSessions()
    assert.deepEqual(
      useSessionStore.getState().sessions.map((s) => s.path),
      [s2.path]
    )

    // Failure rollback restores both list entry and active session identity.
    useSessionStore.getState().finishSessionDeletion(s1.path, {
      restore: removedSummary,
      restoreActive: previousActive
    })
    assert.equal(useSessionStore.getState().deletingSessionsByPath.has(s1.path), false)
    assert.equal(useSessionStore.getState().activeSessionPath, s1.path)
    assert.equal(useSessionStore.getState().activePhiSessionId, s1.phiSessionId)
    assert.deepEqual(
      useSessionStore
        .getState()
        .sessions.map((s) => s.path)
        .sort(),
      [s1.path, s2.path].sort()
    )

    // Remote deletion keeps the row visible (marked deleting) until confirmed.
    useSessionStore.getState().beginSessionDeletion(s1.path, 'remote')
    assert.equal(useSessionStore.getState().deletingSessionsByPath.get(s1.path), 'remote')
    assert.equal(
      useSessionStore.getState().sessions.some((s) => s.path === s1.path),
      true
    )
    useSessionStore.getState().finishSessionDeletion(s1.path, { removeFromList: true })
    assert.equal(useSessionStore.getState().deletingSessionsByPath.has(s1.path), false)
    assert.deepEqual(
      useSessionStore.getState().sessions.map((s) => s.path),
      [s2.path]
    )
  } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = previousWindow
    useSessionStore.setState({
      sessions: initialState.sessions,
      activeSessionPath: initialState.activeSessionPath,
      activePhiSessionId: initialState.activePhiSessionId,
      activeSessionName: initialState.activeSessionName,
      deletingSessionsByPath: new Map()
    })
  }
})

test('projectSessionLoading evicts deleted session from resolved and in-flight caches without extra fetches', async () => {
  resetProjectSessionLoadCacheForTesting()
  resetSessionProjectIndexForTesting()
  try {
    const s1 = makeSummary('p1')
    const s2 = makeSummary('p2')
    let fetchCalls = 0
    let resolveLoad!: (list: SessionSummary[]) => void
    const pendingLoad = new Promise<SessionSummary[]>((resolve) => {
      resolveLoad = resolve
    })

    const evictedNotifications: string[] = []
    const unsubscribe = subscribeProjectSessionEviction('proj-1', (path) => {
      evictedNotifications.push(path)
    })

    const firstPromise = loadProjectSessionsCached('proj-1', 1, () => {
      fetchCalls += 1
      return pendingLoad
    })

    // Evict s1 while load is still in flight.
    evictProjectSessionFromCache('proj-1', s1.path)
    assert.deepEqual(evictedNotifications, [s1.path])

    resolveLoad([s1, s2])
    const resolved = await firstPromise
    assert.deepEqual(
      resolved.map((s) => s.path),
      [s2.path]
    )

    // Evict s2 after load has resolved and verify cache hit without refetch.
    evictProjectSessionFromCache('proj-1', s2.path)
    const cachedAfterEvict = await loadProjectSessionsCached('proj-1', 1, () => {
      fetchCalls += 1
      return Promise.resolve([s1, s2])
    })
    assert.deepEqual(cachedAfterEvict, [])
    assert.equal(fetchCalls, 1)

    // Verify project session index cleanup.
    registerSessionProject({ sessionPath: s1.path, phiSessionId: s1.phiSessionId }, 'proj-1')
    assert.equal(lookupProjectIdForSession({ sessionPath: s1.path }), 'proj-1')
    unregisterSessionProject({ sessionPath: s1.path, phiSessionId: s1.phiSessionId })
    assert.equal(lookupProjectIdForSession({ sessionPath: s1.path }), null)

    unsubscribe()
  } finally {
    resetProjectSessionLoadCacheForTesting()
    resetSessionProjectIndexForTesting()
  }
})
