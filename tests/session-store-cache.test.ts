import assert from 'node:assert/strict'
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock } from 'node:test'

import type { PhiAgentEvent } from '../src/main/agent/engine/types'
import {
  MAX_CACHED_SESSION_MANIFESTS,
  SessionManifestCache,
  statManifestFile
} from '../src/main/agent/session/manifest-cache'
import {
  clearSessionManifestCache,
  excludesManifestLocalJournalPath,
  getSessionManifestCacheSize,
  readManifestFile,
  writeManifestFile
} from '../src/main/agent/session/manifest-file'
import {
  persistSessionEvent,
  type SessionEventPersistenceDeps,
  type SessionEventPersistenceRun
} from '../src/main/agent/session/session-event-persistence'
import { SessionRunnerRegistry } from '../src/main/agent/session/session-runner-registry'
import {
  appendSessionEvent,
  createPhiSession,
  createRunId,
  deletePhiSession,
  findPhiSessionById,
  listPhiSessions,
  listPhiSessionsForCwd,
  recordKernelRuntimeReference,
  sessionDisplayTitleFromManifest,
  updateSessionManifest
} from '../src/main/agent/session/session-store'

async function withPhiDir<T>(callback: (phiDir: string) => T | Promise<T>): Promise<T> {
  const previous = process.env.PI_CODING_AGENT_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-session-cache-'))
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

test('stat-validated cache eliminates redundant manifest readFileSync calls across repeated reads', async () => {
  await withPhiDir(() => {
    const first = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      title: 'Session One',
      permissionMode: 'auto'
    })
    const second = createPhiSession({
      kind: 'project',
      projectId: 'project-1',
      cwd: '/workspace/p1',
      cwdRealPath: '/workspace/p1',
      title: 'Session Two',
      permissionMode: 'ask'
    })

    clearSessionManifestCache()
    let manifestReads = 0
    const originalReadFileSync = fs.readFileSync
    const readSpy = mock.method(fs, 'readFileSync', (...args: Parameters<typeof readFileSync>) => {
      if (String(args[0]).endsWith('manifest.json')) manifestReads += 1
      return originalReadFileSync(...args)
    })
    syncBuiltinESMExports()
    try {
      const initialList = listPhiSessions()
      assert.equal(initialList.length, 2)
      assert.equal(manifestReads, 2)

      // Subsequent sidebar refreshes and lookups should hit the stat-validated cache with zero file reads.
      for (let i = 0; i < 5; i += 1) {
        assert.equal(listPhiSessions().length, 2)
        assert.equal(findPhiSessionById(first.sessionId)?.title, 'Session One')
        assert.equal(findPhiSessionById(second.sessionId)?.title, 'Session Two')
      }
      assert.equal(manifestReads, 2)
    } finally {
      readSpy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('write-through cache keeps reads warm across create, update, and append without disk re-reads', async () => {
  await withPhiDir(() => {
    let manifestReads = 0
    const originalReadFileSync = fs.readFileSync
    const readSpy = mock.method(fs, 'readFileSync', (...args: Parameters<typeof readFileSync>) => {
      if (String(args[0]).endsWith('manifest.json')) manifestReads += 1
      return originalReadFileSync(...args)
    })
    syncBuiltinESMExports()
    try {
      const session = createPhiSession({
        kind: 'ordinary',
        cwd: '/workspace',
        cwdRealPath: '/workspace',
        title: 'Initial',
        permissionMode: 'auto'
      })
      assert.equal(findPhiSessionById(session.sessionId)?.title, 'Initial')

      updateSessionManifest(session.sessionId, { title: 'Updated' })
      assert.equal(findPhiSessionById(session.sessionId)?.title, 'Updated')

      appendSessionEvent(session.sessionId, { type: 'user_message', content: 'hello' })
      const afterAppend = findPhiSessionById(session.sessionId)
      assert.equal(afterAppend?.messageCount, 1)
      assert.equal(afterAppend?.lastEventType, 'user_message')
      assert.equal(listPhiSessions()[0]?.sessionId, session.sessionId)
      assert.equal(manifestReads, 0)
    } finally {
      readSpy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('external same-length in-place disk edits immediately invalidate cached manifests', async () => {
  await withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      title: 'AAAA',
      permissionMode: 'auto'
    })
    const manifestPath = join(session.dir, 'manifest.json')
    assert.equal(findPhiSessionById(session.sessionId)?.title, 'AAAA')

    // Overwrite in-place within the same millisecond using the exact same byte length.
    const originalRaw = readFileSync(manifestPath, 'utf8')
    const editedRaw = originalRaw.replace('"title": "AAAA"', '"title": "BBBB"')
    assert.equal(Buffer.byteLength(editedRaw, 'utf8'), Buffer.byteLength(originalRaw, 'utf8'))
    writeFileSync(manifestPath, editedRaw, 'utf8')

    assert.equal(findPhiSessionById(session.sessionId)?.title, 'BBBB')
  })
})

test('defensive cloning isolates cached manifests and preserves frozen refs and invalidReference symbol', async () => {
  await withPhiDir((agentDir) => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      title: 'Protected',
      permissionMode: 'auto',
      model: { providerId: 'openai', modelId: 'gpt-original' },
      autoCompaction: { enabled: true, thresholdPercent: 80 }
    })
    updateSessionManifest(session.sessionId, { openAgentExecutions: ['call-1'] })
    recordKernelRuntimeReference(session.sessionId, {
      kind: 'phi-kernel',
      version: 1,
      kernelSessionId: 'kernel-frozen',
      host: { kind: 'local', agentDir }
    })

    const first = findPhiSessionById(session.sessionId)!
    assert.equal(Object.isFrozen(first.kernelRuntimeRef), true)
    assert.equal(Object.isFrozen(first.kernelRuntimeRef?.host), true)

    // Mutate every mutable field on the returned copy.
    first.title = 'Mutated'
    first.model!.modelId = 'gpt-corrupted'
    first.autoCompaction!.thresholdPercent = 70
    first.openAgentExecutions!.push('call-injected')

    const second = findPhiSessionById(session.sessionId)!
    assert.equal(second.title, 'Protected')
    assert.deepEqual(second.model, { providerId: 'openai', modelId: 'gpt-original' })
    assert.deepEqual(second.autoCompaction, { enabled: true, thresholdPercent: 80 })
    assert.deepEqual(second.openAgentExecutions, ['call-1'])
    assert.equal(Object.isFrozen(second.kernelRuntimeRef), true)
    assert.equal(Object.isFrozen(second.kernelRuntimeRef?.host), true)

    // Verify malformed runtimeRef retains its hidden symbol and exclusion behavior across cache hits.
    const damaged = createPhiSession({
      kind: 'project',
      projectId: 'project-1',
      projectLocation: {
        kind: 'ssh',
        hostProfileId: 'lab',
        remoteRoot: '/srv/project',
        canonicalRoot: '/srv/project'
      },
      cwd: '/desktop/anchor',
      cwdRealPath: '/desktop/anchor',
      permissionMode: 'ask'
    })
    const manifestPath = join(damaged.dir, 'manifest.json')
    const rawRef = {
      kind: 'remote-omp',
      version: 999,
      runtimeRoot: '/srv/runtime',
      durableSessionKey: `${'a'.repeat(64)}/${damaged.sessionId}`,
      journalBasename: 'history.jsonl',
      proxyToken: 'keep-private'
    }
    writeFileSync(manifestPath, JSON.stringify({ ...damaged.manifest, runtimeRef: rawRef }))

    const coldRead = findPhiSessionById(damaged.sessionId)!
    const cachedRead = findPhiSessionById(damaged.sessionId)!
    const excludedPath = `/srv/runtime/omp-sessions/${'a'.repeat(64)}/${damaged.sessionId}/journals/history.jsonl`
    assert.equal(coldRead.runtimeRecoveryError?.code, 'INVALID_RUNTIME_REFERENCE')
    assert.equal(cachedRead.runtimeRecoveryError?.code, 'INVALID_RUNTIME_REFERENCE')
    assert.equal(JSON.stringify(cachedRead).includes('keep-private'), false)
    assert.equal(excludesManifestLocalJournalPath(cachedRead, excludedPath), true)

    updateSessionManifest(damaged.sessionId, { title: 'Still readable' })
    assert.deepEqual(JSON.parse(readFileSync(manifestPath, 'utf8')).runtimeRef, rawRef)
  })
})

test('SessionManifestCache enforces bounded LRU eviction and default capacity', async () => {
  await withPhiDir((dir) => {
    assert.equal(MAX_CACHED_SESSION_MANIFESTS, 512)
    const cache = new SessionManifestCache<{ id: string }>(3)
    const paths = ['a', 'b', 'c', 'd'].map((name) => {
      const filePath = join(dir, `${name}.json`)
      writeFileSync(filePath, `{"id":"${name}"}`)
      return { name, filePath, stat: statManifestFile(filePath) }
    })

    for (const item of paths.slice(0, 3)) {
      cache.set(item.filePath, {
        stat: item.stat,
        rawJson: `{"id":"${item.name}"}`,
        manifest: { id: item.name }
      })
    }
    assert.equal(cache.size, 3)

    // Promote 'a' so 'b' becomes the least-recently-used entry.
    assert.equal(cache.getIfFresh(paths[0].filePath, paths[0].stat)?.manifest.id, 'a')

    // Adding 'd' evicts 'b' while keeping 'a', 'c', and 'd'.
    cache.set(paths[3].filePath, {
      stat: paths[3].stat,
      rawJson: '{"id":"d"}',
      manifest: { id: 'd' }
    })
    assert.equal(cache.size, 3)
    assert.equal(cache.peek(paths[1].filePath), undefined)
    assert.equal(cache.peek(paths[0].filePath)?.manifest.id, 'a')
    assert.equal(cache.peek(paths[2].filePath)?.manifest.id, 'c')
    assert.equal(cache.peek(paths[3].filePath)?.manifest.id, 'd')
  })
})

test('cache evicts entries on deletePhiSession, ENOENT, and parse error while enforcing identity checks', async () => {
  await withPhiDir(() => {
    const first = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const second = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const third = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    assert.equal(getSessionManifestCacheSize(), 3)

    // Wrong sessionId must reject even on a warm cache hit without invalidating the real entry.
    const firstPath = join(first.dir, 'manifest.json')
    assert.throws(
      () => readManifestFile(firstPath, 'wrong-id'),
      /Invalid session manifest identity/
    )
    assert.equal(readManifestFile(firstPath, first.sessionId).sessionId, first.sessionId)

    // deletePhiSession removes the entry immediately.
    deletePhiSession(first.sessionId)
    assert.equal(getSessionManifestCacheSize(), 2)
    assert.equal(findPhiSessionById(first.sessionId), null)

    // External deletion evicts on next read.
    rmSync(join(second.dir, 'manifest.json'))
    assert.equal(findPhiSessionById(second.sessionId), null)
    assert.equal(getSessionManifestCacheSize(), 1)

    // External corruption evicts on parse failure.
    writeFileSync(join(third.dir, 'manifest.json'), '{not-valid-json')
    assert.equal(findPhiSessionById(third.sessionId), null)
    assert.equal(getSessionManifestCacheSize(), 0)
  })
})

test('no-op manifest writes are elided while real changes and stale-disk writes still persist atomically', async () => {
  await withPhiDir((agentDir) => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      title: 'Stable',
      permissionMode: 'auto',
      model: { providerId: 'openai', modelId: 'gpt-test' }
    })
    const manifestPath = join(session.dir, 'manifest.json')
    const initialUpdatedAt = session.manifest.updatedAt

    let renameCount = 0
    const originalRenameSync = fs.renameSync
    const renameSpy = mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
      renameCount += 1
      return originalRenameSync(...args)
    })
    syncBuiltinESMExports()
    try {
      // Primitive no-op patch skips disk write and updatedAt churn.
      const noop1 = updateSessionManifest(session.sessionId, { status: 'idle', unreadKind: null })
      assert.equal(renameCount, 0)
      assert.equal(noop1.updatedAt, initialUpdatedAt)

      // Deep-equal object patch (fresh reference) skips disk write.
      const noop2 = updateSessionManifest(session.sessionId, {
        model: { providerId: 'openai', modelId: 'gpt-test' },
        autoCompaction: undefined
      })
      assert.equal(renameCount, 0)
      assert.equal(noop2.updatedAt, initialUpdatedAt)

      // Direct writeManifestFile with identical content skips disk write.
      writeManifestFile(session.dir, findPhiSessionById(session.sessionId)!)
      assert.equal(renameCount, 0)

      // recordKernelRuntimeReference writes once, then elides repeated identical registration.
      const kernelRef = {
        kind: 'phi-kernel' as const,
        version: 1 as const,
        kernelSessionId: 'kernel-1',
        host: { kind: 'local' as const, agentDir }
      }
      recordKernelRuntimeReference(session.sessionId, kernelRef)
      assert.equal(renameCount, 1)
      recordKernelRuntimeReference(session.sessionId, kernelRef)
      assert.equal(renameCount, 1)

      // Real change persists normally.
      const changed = updateSessionManifest(session.sessionId, { title: 'Changed' })
      assert.equal(renameCount, 2)
      assert.equal(changed.title, 'Changed')
      assert.equal(JSON.parse(readFileSync(manifestPath, 'utf8')).title, 'Changed')

      // External disk change invalidates elision so writing the previous snapshot restores it.
      const snapshotBeforeExternalEdit = findPhiSessionById(session.sessionId)!
      writeFileSync(
        manifestPath,
        readFileSync(manifestPath, 'utf8').replace('"title": "Changed"', '"title": "Outside"')
      )
      writeManifestFile(session.dir, snapshotBeforeExternalEdit)
      assert.equal(renameCount, 3)
      assert.equal(JSON.parse(readFileSync(manifestPath, 'utf8')).title, 'Changed')
    } finally {
      renameSpy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('SessionRunnerRegistry commits run start, approval, and completion in single atomic manifest writes', async () => {
  await withPhiDir(async () => {
    const registry = new SessionRunnerRegistry()
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })

    let renameCount = 0
    const originalRenameSync = fs.renameSync
    const renameSpy = mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
      renameCount += 1
      return originalRenameSync(...args)
    })
    syncBuiltinESMExports()
    try {
      const run = registry.startRun({
        sessionId: session.sessionId,
        runId: createRunId(),
        execute: async () => {
          assert.equal(renameCount, 1)
          registry.markNeedsApproval(session.sessionId, 'approval-1', { toolName: 'bash' })
          assert.equal(renameCount, 2)
          registry.markApprovalApproved(session.sessionId, 'approval-1')
          assert.equal(renameCount, 3)
        }
      })
      await run.done
      // 1 start + 1 approval_requested + 1 approval_approved + 1 completion = 4 writes (was 8).
      assert.equal(renameCount, 4)
      const finalManifest = findPhiSessionById(session.sessionId)
      assert.equal(finalManifest?.status, 'completed_unread')
      assert.equal(finalManifest?.lastRunOutcome, 'completed')
      assert.equal(finalManifest?.messageCount, 4)
    } finally {
      renameSpy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('sessionDisplayTitleFromManifest streams early user_message across UTF-8 chunk boundaries without full-file parse', async () => {
  await withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    // Push the first user_message across an 8KB chunk boundary with multi-byte Chinese characters.
    appendSessionEvent(session.sessionId, {
      type: 'run_started',
      runId: 'run-1',
      padding: 'x'.repeat(8150)
    })
    appendSessionEvent(session.sessionId, {
      type: 'user_message',
      content: '跨块边界中文标题测试：会话持久化优化'
    })
    // Append a trailing corrupted line after the first user_message to prove scanning stops early.
    writeFileSync(
      join(session.dir, 'messages.jsonl'),
      `${readFileSync(join(session.dir, 'messages.jsonl'), 'utf8')}{corrupt-trailing-line\n`
    )

    const manifest = findPhiSessionById(session.sessionId)!
    assert.equal(sessionDisplayTitleFromManifest(manifest), '跨块边界中文标题测试：会话持久化优化')
  })
})

test('persistSessionEvent releases pendingProviderToolCalls as soon as SDK tool execution claims a tool call', () => {
  const appended: Array<{ sessionId: string; event: Record<string, unknown> }> = []
  const deps: SessionEventPersistenceDeps = {
    storage: {
      appendSessionEvent: (sessionId, event) => {
        appended.push({ sessionId, event })
        return {
          ...event,
          eventId: `event-${appended.length}`,
          sessionId,
          createdAt: '2026-10-20T00:00:00.000Z'
        }
      },
      persistToolOutput: (_sessionId, input) => ({
        outputPreview: input.output,
        outputBytes: input.output.length,
        truncated: false
      }),
      toolOutputInlineLimit: 20_000
    },
    shared: {
      createdAtFromSummary: () => ({}),
      extractAssistantText: () => '',
      persistSdkCompactionNotice: () => null,
      persistSdkShakeEvent: () => null,
      redactStructuredValue: (value) => value
    }
  }
  const currentRun: SessionEventPersistenceRun = {
    phiSessionId: 'phi-1',
    runId: 'run-1',
    thinkingBlocks: new Map(),
    thinkingBlockStartedAtMs: new Map(),
    compactionReasons: new Map(),
    agentToolCallIds: new Set(),
    sdkToolCallIds: new Set(),
    browserSdkToolCallIds: new Set(),
    persistedToolCallIds: new Set(),
    pendingProviderToolCalls: new Map()
  }

  persistSessionEvent(
    currentRun,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'sdk-write-1',
            name: 'write',
            arguments: { path: '/tmp/large.txt', content: 'A'.repeat(100_000) }
          }
        ]
      }
    } as unknown as PhiAgentEvent,
    deps
  )
  assert.equal(currentRun.pendingProviderToolCalls.has('sdk-write-1'), true)

  persistSessionEvent(
    currentRun,
    {
      type: 'tool_execution_start',
      toolCallId: 'sdk-write-1',
      toolName: 'write',
      args: { path: '/tmp/large.txt', content: 'A'.repeat(100_000) }
    } as unknown as PhiAgentEvent,
    deps
  )
  assert.equal(currentRun.sdkToolCallIds.has('sdk-write-1'), true)
  assert.equal(currentRun.pendingProviderToolCalls.has('sdk-write-1'), false)
})

test('createPhiSession updates directory list and cwd index caches in O(1) without readdirSync rebuild', async () => {
  await withPhiDir(() => {
    createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace/a',
      cwdRealPath: '/workspace/a',
      title: 'Existing A',
      permissionMode: 'auto'
    })
    createPhiSession({
      kind: 'project',
      projectId: 'proj-1',
      cwd: '/workspace/b',
      cwdRealPath: '/workspace/b',
      title: 'Existing B',
      permissionMode: 'ask'
    })

    // Warm both directory list cache and cwd index cache.
    assert.equal(listPhiSessionsForCwd('/workspace/a').length, 1)
    assert.equal(listPhiSessionsForCwd('/workspace/b').length, 1)

    let readdirCalls = 0
    const originalReaddirSync = fs.readdirSync
    const readdirSpy = mock.method(
      fs,
      'readdirSync',
      (...args: Parameters<typeof fs.readdirSync>) => {
        readdirCalls += 1
        return originalReaddirSync(...args)
      }
    )
    syncBuiltinESMExports()
    try {
      const created = createPhiSession({
        kind: 'ordinary',
        cwd: '/workspace/a',
        cwdRealPath: '/workspace/a',
        title: 'Created A2',
        permissionMode: 'auto'
      })
      const sessionsInA = listPhiSessionsForCwd('/workspace/a')
      assert.equal(sessionsInA.length, 2)
      assert.ok(sessionsInA.some((entry) => entry.sessionId === created.sessionId))
      assert.equal(listPhiSessionsForCwd('/workspace/b').length, 1)
      assert.equal(readdirCalls, 0)
    } finally {
      readdirSpy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})
