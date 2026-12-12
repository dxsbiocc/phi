import assert from 'node:assert/strict'
import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  AtomicCommitConflictError,
  CanonicalPathLockManager,
  FileVersionStore,
  ResourceLockTimeoutError,
  atomicBatchEdit,
  atomicReadModifyWrite,
  atomicWriteFile,
  captureFileVersion,
  captureFileVersionSync,
  getResourceSerializationDiagnostics,
  installAtomicWriteToolWrapper,
  isResourceSerializationEnabled,
  normalizeCanonicalPathKey,
  resolveCanonicalFilePath,
  versionsMatch,
  type AtomicWriteConflictEvent,
  type AtomicWriteToolSession
} from '../src/main/agent/engine/phi-extension'

function withTempDir(run: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'phi-atomic-commit-'))
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true })
    })
}

test('200x deterministic concurrent RMW race produces zero lost updates', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'counter.txt')
    writeFileSync(file, '0', 'utf8')
    const lockManager = new CanonicalPathLockManager()

    const incrementMany = async (runId: string, count: number): Promise<void> => {
      for (let i = 0; i < count; i += 1) {
        await atomicReadModifyWrite(
          file,
          async (current) => {
            const value = Number.parseInt(current.trim(), 10)
            await Promise.resolve()
            return String(value + 1)
          },
          { cwd: dir, runId, lockManager }
        )
      }
    }

    await Promise.all([incrementMany('run-a', 100), incrementMany('run-b', 100)])
    assert.equal(readFileSync(file, 'utf8'), '200')
    assert.equal(lockManager.activeLockCount(), 0)
  })
})

test('stale expectedVersion rejects commit with structured FILE_VERSION_CONFLICT', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'data.txt')
    writeFileSync(file, 'v1\n', 'utf8')
    const lockManager = new CanonicalPathLockManager()
    const v1 = await captureFileVersion(file, dir)

    await atomicReadModifyWrite(file, () => 'v2-from-run-a\n', {
      cwd: dir,
      expectedVersion: v1,
      runId: 'run-a',
      lockManager
    })

    await assert.rejects(
      () =>
        atomicReadModifyWrite(file, () => 'v2-from-run-b\n', {
          cwd: dir,
          expectedVersion: v1,
          runId: 'run-b',
          toolCallId: 'call-b-1',
          lockManager
        }),
      (error: unknown) => {
        assert.ok(error instanceof AtomicCommitConflictError)
        assert.equal(error.code, 'FILE_VERSION_CONFLICT')
        assert.equal(error.details.holderRunId, 'run-a')
        assert.equal(error.details.runId, 'run-b')
        assert.equal(error.details.toolCallId, 'call-b-1')
        assert.equal(versionsMatch(error.details.expectedVersion, v1), true)
        assert.notEqual(error.details.actualVersion.sha256, v1.sha256)
        return true
      }
    )
    assert.equal(readFileSync(file, 'utf8'), 'v2-from-run-a\n')
  })
})

test('external out-of-process write during transform triggers bounded CAS retry and preserves both edits', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'notes.txt')
    writeFileSync(file, 'base\n', 'utf8')
    const lockManager = new CanonicalPathLockManager()
    let injectedExternalWrite = false

    const result = await atomicReadModifyWrite(
      file,
      (current) => {
        if (!injectedExternalWrite) {
          injectedExternalWrite = true
          writeFileSync(file, `${current}external\n`, 'utf8')
        }
        return `${current}ours\n`
      },
      { cwd: dir, runId: 'run-a', maxRetries: 2, lockManager }
    )

    assert.equal(result.retries, 1)
    assert.equal(readFileSync(file, 'utf8'), 'base\nexternal\nours\n')
  })
})

test('continuous external writes exhaust maxRetries and fail explicitly without silent overwrite', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'contended.txt')
    writeFileSync(file, 'init\n', 'utf8')
    const lockManager = new CanonicalPathLockManager()
    let tick = 0

    await assert.rejects(
      () =>
        atomicReadModifyWrite(
          file,
          (current) => {
            tick += 1
            writeFileSync(file, `external-${tick}\n`, 'utf8')
            return `${current}ours-${tick}\n`
          },
          { cwd: dir, maxRetries: 1, lockManager }
        ),
      (error: unknown) => error instanceof AtomicCommitConflictError
    )
    assert.equal(readFileSync(file, 'utf8'), 'external-2\n')
  })
})

test('symlink, parent-traversal (..), and canonical path spellings share lock and CAS identity', async () => {
  await withTempDir(async (dir) => {
    const subDir = join(dir, 'sub')
    mkdirSync(subDir, { recursive: true })
    const realFile = join(dir, 'target.txt')
    const dotDotPath = join(subDir, '..', 'target.txt')
    const symlinkPath = join(dir, 'link-target.txt')
    writeFileSync(realFile, '0', 'utf8')
    symlinkSync(realFile, symlinkPath)

    const c1 = resolveCanonicalFilePath(realFile, dir)
    const c2 = resolveCanonicalFilePath(dotDotPath, dir)
    const c3 = resolveCanonicalFilePath(symlinkPath, dir)
    assert.equal(c1, c2)
    assert.equal(c1, c3)

    const lockManager = new CanonicalPathLockManager()
    const paths = [realFile, dotDotPath, symlinkPath]
    await Promise.all(
      paths.map((variant, idx) =>
        Promise.all(
          Array.from({ length: 20 }, () =>
            atomicReadModifyWrite(variant, (content) => String(Number(content) + 1), {
              cwd: dir,
              runId: `run-${idx}`,
              lockManager
            })
          )
        )
      )
    )
    assert.equal(readFileSync(realFile, 'utf8'), '60')
  })
})

test('normalizeCanonicalPathKey normalizes Windows drive case, slashes, and UNC paths', () => {
  const a = normalizeCanonicalPathKey('C:\\Work\\Project\\File.ts', 'win32')
  const b = normalizeCanonicalPathKey('c:/work/project/file.ts', 'win32')
  const c = normalizeCanonicalPathKey('C:\\Work\\Project\\File.ts\\', 'win32')
  assert.equal(a, b)
  assert.equal(a, c)

  const uncA = normalizeCanonicalPathKey('\\\\Server\\Share\\Data.csv', 'win32')
  const uncB = normalizeCanonicalPathKey('//server/share/data.csv', 'win32')
  assert.equal(uncA, uncB)

  assert.notEqual(
    normalizeCanonicalPathKey('/tmp/Case.txt', 'darwin'),
    normalizeCanonicalPathKey('/tmp/case.txt', 'darwin')
  )
})

test('atomicBatchEdit aggregates mixed-path edits per file into a single atomic commit and rolls back on error', async () => {
  await withTempDir(async (dir) => {
    const subDir = join(dir, 'nested')
    mkdirSync(subDir, { recursive: true })
    const fileA = join(dir, 'a.txt')
    const fileB = join(dir, 'b.txt')
    const linkA = join(dir, 'a-link.txt')
    writeFileSync(fileA, 'alpha\nbeta\n', 'utf8')
    writeFileSync(fileB, 'one\n', 'utf8')
    symlinkSync(fileA, linkA)
    const lockManager = new CanonicalPathLockManager()

    const result = await atomicBatchEdit(
      [
        { path: fileA, apply: (text) => text.replace('alpha', 'ALPHA') },
        { path: join(subDir, '..', 'a.txt'), apply: (text) => text.replace('beta', 'BETA') },
        { path: linkA, apply: (text) => `${text}gamma\n` },
        { path: fileB, apply: (text) => `${text}two\n` }
      ],
      { cwd: dir, runId: 'batch-1', lockManager }
    )

    assert.equal(result.files.length, 2)
    assert.equal(readFileSync(fileA, 'utf8'), 'ALPHA\nBETA\ngamma\n')
    assert.equal(readFileSync(fileB, 'utf8'), 'one\ntwo\n')

    await assert.rejects(
      () =>
        atomicBatchEdit(
          [
            { path: fileA, apply: () => 'corrupted-partial\n' },
            {
              path: fileB,
              apply: () => {
                throw new Error('syntax check failed')
              }
            }
          ],
          { cwd: dir, runId: 'batch-2', lockManager }
        ),
      /syntax check failed/
    )
    assert.equal(readFileSync(fileA, 'utf8'), 'ALPHA\nBETA\ngamma\n')
    assert.equal(readFileSync(fileB, 'utf8'), 'one\ntwo\n')
  })
})

test('N=8 concurrent runs competing on reverse-ordered multi-file sets complete without deadlock', async () => {
  await withTempDir(async (dir) => {
    const fileA = join(dir, 'a.txt')
    const fileB = join(dir, 'b.txt')
    writeFileSync(fileA, '0', 'utf8')
    writeFileSync(fileB, '0', 'utf8')
    const lockManager = new CanonicalPathLockManager()

    await Promise.all(
      Array.from({ length: 8 }, (_, idx) => {
        const order = idx % 2 === 0 ? [fileA, fileB] : [fileB, fileA]
        return (async () => {
          for (let round = 0; round < 10; round += 1) {
            await atomicBatchEdit(
              order.map((path) => ({
                path,
                apply: async (content) => {
                  await Promise.resolve()
                  return String(Number(content) + 1)
                }
              })),
              { cwd: dir, runId: `worker-${idx}`, lockManager, timeoutMs: 5_000 }
            )
          }
        })()
      })
    )

    assert.equal(readFileSync(fileA, 'utf8'), '80')
    assert.equal(readFileSync(fileB, 'utf8'), '80')
    assert.equal(lockManager.activeLockCount(), 0)
  })
})

test('lock manager enforces timeout and AbortSignal without leaking locks', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'locked.txt')
    await atomicWriteFile(file, 'ok\n', { cwd: dir })
    const canonical = resolveCanonicalFilePath(file, dir)
    const lockManager = new CanonicalPathLockManager()

    const releaseHolder = await lockManager.acquire(canonical, { runId: 'holder-1' })
    try {
      await assert.rejects(
        () =>
          lockManager.acquire(canonical, {
            runId: 'waiter-timeout',
            toolCallId: 'tc-timeout',
            timeoutMs: 30
          }),
        (error: unknown) => {
          assert.ok(error instanceof ResourceLockTimeoutError)
          assert.equal(error.code, 'RESOURCE_LOCK_TIMEOUT')
          assert.equal(error.details.holderRunId, 'holder-1')
          assert.equal(error.details.runId, 'waiter-timeout')
          return true
        }
      )

      const controller = new AbortController()
      const waiting = lockManager.acquire(canonical, {
        runId: 'waiter-abort',
        timeoutMs: 5_000,
        signal: controller.signal
      })
      controller.abort()
      await assert.rejects(() => waiting, /Aborted/)
    } finally {
      releaseHolder()
    }

    const releaseNext = await lockManager.acquire(canonical, { runId: 'next-caller' })
    releaseNext()
    assert.equal(lockManager.activeLockCount(), 0)
  })
})

test('PHI_RESOURCE_SERIALIZATION=0 escape hatch disables CAS check and reports diagnostics', async () => {
  assert.equal(isResourceSerializationEnabled({}), true)
  assert.equal(isResourceSerializationEnabled({ PHI_RESOURCE_SERIALIZATION: '1' }), true)
  assert.equal(isResourceSerializationEnabled({ PHI_RESOURCE_SERIALIZATION: '0' }), false)
  assert.deepEqual(getResourceSerializationDiagnostics({ PHI_RESOURCE_SERIALIZATION: '0' }), {
    enabled: false,
    envVar: 'PHI_RESOURCE_SERIALIZATION',
    rawValue: '0'
  })

  await withTempDir(async (dir) => {
    const file = join(dir, 'legacy.txt')
    writeFileSync(file, 'v1\n', 'utf8')
    const v1 = await captureFileVersion(file, dir)
    writeFileSync(file, 'v2\n', 'utf8')

    await atomicReadModifyWrite(file, () => 'overwritten\n', {
      cwd: dir,
      expectedVersion: v1,
      env: { PHI_RESOURCE_SERIALIZATION: '0' }
    })
    assert.equal(readFileSync(file, 'utf8'), 'overwritten\n')
  })
})

function makeFakeSession(cwd: string): {
  session: AtomicWriteToolSession
  readTool: { execute: (id: string, args: unknown) => Promise<unknown> }
  editTool: { execute: (id: string, args: unknown) => Promise<unknown> }
  writeTool: { execute: (id: string, args: unknown) => Promise<unknown> }
} {
  const readTool = {
    execute: async (_id: string, args: unknown) => {
      const raw = (args as { path: string }).path.replace(/:(?:raw|\d+-\d+)$/i, '')
      const target = resolveCanonicalFilePath(raw, cwd)
      return { content: [{ type: 'text', text: readFileSync(target, 'utf8') }] }
    }
  }
  const editTool = {
    execute: async (_id: string, args: unknown) => {
      const record = args as { path: string; old_string: string; new_string: string }
      const target = resolveCanonicalFilePath(record.path, cwd)
      const current = readFileSync(target, 'utf8')
      writeFileSync(target, current.replace(record.old_string, record.new_string), 'utf8')
      return { content: [{ type: 'text', text: 'edited' }] }
    }
  }
  const writeTool = {
    execute: async (_id: string, args: unknown) => {
      const record = args as { path: string; content: string }
      const target = resolveCanonicalFilePath(record.path, cwd)
      writeFileSync(target, record.content, 'utf8')
      return { content: [{ type: 'text', text: 'written' }] }
    }
  }
  const tools: Record<string, unknown> = {
    read: { tool: readTool },
    edit: { tool: editTool },
    write: { tool: writeTool }
  }
  return {
    session: { getToolByName: (name) => tools[name] },
    readTool,
    editTool,
    writeTool
  }
}

test('installAtomicWriteToolWrapper blocks stale edits across concurrent sessions and allows retry after re-read', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'analysis.py')
    writeFileSync(file, 'x = 1\ny = 2\n', 'utf8')
    const lockManager = new CanonicalPathLockManager()
    const conflicts: AtomicWriteConflictEvent[] = []

    const main = makeFakeSession(dir)
    const sub = makeFakeSession(dir)
    const mainStore = new FileVersionStore()
    const subStore = new FileVersionStore()

    installAtomicWriteToolWrapper(main.session, {
      cwd: dir,
      sessionId: 'sess-1',
      runId: 'main-run',
      lockManager,
      versionStore: mainStore,
      onConflict: (event) => conflicts.push(event)
    })
    // Re-installing is idempotent and does not double-wrap.
    const wrapped = installAtomicWriteToolWrapper(main.session, {
      cwd: dir,
      sessionId: 'sess-1',
      runId: 'main-run',
      lockManager,
      versionStore: mainStore,
      onConflict: (event) => conflicts.push(event)
    })
    assert.deepEqual(wrapped, ['read', 'write', 'edit'])

    installAtomicWriteToolWrapper(sub.session, {
      cwd: dir,
      sessionId: 'sess-1',
      runId: 'subagent-1',
      lockManager,
      versionStore: subStore
    })

    // Both read the same file using OMP inline selectors (:1-10 and :raw).
    await main.readTool.execute('r-main-1', { path: 'analysis.py:1-10' })
    await sub.readTool.execute('r-sub-1', { path: 'analysis.py:raw' })

    // Subagent edits first (v1 -> v2) and follows up with a second sequential edit (v2 -> v3).
    const subRes1 = (await sub.editTool.execute('e-sub-1', {
      path: 'analysis.py',
      old_string: 'x = 1',
      new_string: 'x = 10'
    })) as { isError?: boolean }
    assert.notEqual(subRes1.isError, true)

    const subRes2 = (await sub.editTool.execute('e-sub-2', {
      path: 'analysis.py',
      old_string: 'x = 10',
      new_string: 'x = 100'
    })) as { isError?: boolean }
    assert.notEqual(subRes2.isError, true)
    assert.equal(readFileSync(file, 'utf8'), 'x = 100\ny = 2\n')

    // Main tries to edit based on stale v1 -> blocked with FILE_VERSION_CONFLICT.
    const staleResult = (await main.editTool.execute('e-main-1', {
      path: 'analysis.py',
      old_string: 'y = 2',
      new_string: 'y = 20'
    })) as {
      isError?: boolean
      details?: { code?: string; holderRunId?: string; toolCallId?: string }
    }
    assert.equal(staleResult.isError, true)
    assert.equal(staleResult.details?.code, 'FILE_VERSION_CONFLICT')
    assert.equal(staleResult.details?.holderRunId, 'subagent-1')
    assert.equal(staleResult.details?.toolCallId, 'e-main-1')
    assert.equal(conflicts.length, 1)
    assert.equal(conflicts[0]?.toolName, 'edit')
    assert.equal(readFileSync(file, 'utf8'), 'x = 100\ny = 2\n')

    // Main re-reads and retries -> succeeds cleanly.
    await main.readTool.execute('r-main-2', { path: 'analysis.py' })
    const retryResult = (await main.editTool.execute('e-main-2', {
      path: 'analysis.py',
      old_string: 'y = 2',
      new_string: 'y = 20'
    })) as { isError?: boolean }
    assert.notEqual(retryResult.isError, true)
    assert.equal(readFileSync(file, 'utf8'), 'x = 100\ny = 20\n')
  })
})

test('installAtomicWriteToolWrapper ignores failed reads and honors PHI_RESOURCE_SERIALIZATION=0', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'sample.txt')
    writeFileSync(file, 'hello\n', 'utf8')
    const store = new FileVersionStore()
    const failingReadTool = {
      execute: async () => ({ content: [{ type: 'text', text: 'boom' }], isError: true })
    }
    const writeTool = {
      execute: async (_id: string, args: unknown) => {
        const record = args as { path: string; content: string }
        writeFileSync(resolveCanonicalFilePath(record.path, dir), record.content, 'utf8')
        return { content: [{ type: 'text', text: 'ok' }] }
      }
    }
    const session: AtomicWriteToolSession = {
      getToolByName: (name) =>
        name === 'read' ? failingReadTool : name === 'write' ? writeTool : undefined
    }

    installAtomicWriteToolWrapper(session, {
      cwd: dir,
      versionStore: store,
      env: { PHI_RESOURCE_SERIALIZATION: '1' }
    })
    await failingReadTool.execute('r-fail', { path: 'sample.txt' })
    assert.equal(store.size, 0)

    // With escape hatch enabled, stale version in store does not block write.
    store.record(resolveCanonicalFilePath(file, dir), {
      exists: true,
      mtimeMs: 1,
      size: 1,
      sha256: 'stale-hash'
    })
    installAtomicWriteToolWrapper(session, {
      cwd: dir,
      versionStore: store,
      env: { PHI_RESOURCE_SERIALIZATION: '0' }
    })
    const res = (await writeTool.execute('w-legacy', {
      path: 'sample.txt',
      content: 'legacy-write\n'
    })) as { isError?: boolean }
    assert.notEqual(res.isError, true)
    assert.equal(readFileSync(file, 'utf8'), 'legacy-write\n')
  })
})

test('concurrent write during read records pre-read version so subsequent stale edit is blocked', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'race-read.txt')
    writeFileSync(file, 'v1\n', 'utf8')
    const lockManager = new CanonicalPathLockManager()
    const store = new FileVersionStore()

    const readTool = {
      execute: async (_id: string, args: unknown) => {
        const target = resolveCanonicalFilePath((args as { path: string }).path, dir)
        const snapshot = readFileSync(target, 'utf8')
        // Simulate another run mutating the file before `read` returns.
        writeFileSync(target, 'v2-from-other-run\n', 'utf8')
        return { content: [{ type: 'text', text: snapshot }] }
      }
    }
    const editTool = {
      execute: async (_id: string, args: unknown) => {
        const record = args as { path: string; content: string }
        writeFileSync(resolveCanonicalFilePath(record.path, dir), record.content, 'utf8')
        return { content: [{ type: 'text', text: 'edited' }] }
      }
    }
    const session: AtomicWriteToolSession = {
      getToolByName: (name) => (name === 'read' ? readTool : name === 'edit' ? editTool : undefined)
    }
    installAtomicWriteToolWrapper(session, {
      cwd: dir,
      runId: 'reader-run',
      lockManager,
      versionStore: store
    })

    await readTool.execute('r-race', { path: 'race-read.txt' })
    const editRes = (await editTool.execute('e-stale', {
      path: 'race-read.txt',
      content: 'stale-v1-derived\n'
    })) as { isError?: boolean; details?: { code?: string } }
    assert.equal(editRes.isError, true)
    assert.equal(editRes.details?.code, 'FILE_VERSION_CONFLICT')
    assert.equal(readFileSync(file, 'utf8'), 'v2-from-other-run\n')
  })
})

test('single-character filename with OMP read selector records version and detects conflict', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'a')
    writeFileSync(file, 'line1\nline2\n', 'utf8')
    const lockManager = new CanonicalPathLockManager()
    const main = makeFakeSession(dir)
    installAtomicWriteToolWrapper(main.session, { cwd: dir, runId: 'main', lockManager })

    await main.readTool.execute('r-1', { path: 'a:1-2' })
    writeFileSync(file, 'changed\n', 'utf8')
    const res = (await main.editTool.execute('e-1', {
      path: 'a',
      old_string: 'line1',
      new_string: 'LINE1'
    })) as { isError?: boolean; details?: { code?: string } }
    assert.equal(res.isError, true)
    assert.equal(res.details?.code, 'FILE_VERSION_CONFLICT')
  })
})

test('lock acquire with timeoutMs <= 0 fails immediately when lock is held', async () => {
  await withTempDir(async (dir) => {
    const canonical = resolveCanonicalFilePath(join(dir, 'busy.txt'), dir)
    const lockManager = new CanonicalPathLockManager()
    const release = await lockManager.acquire(canonical, { runId: 'holder' })
    try {
      await assert.rejects(
        () => lockManager.acquire(canonical, { runId: 'try-lock', timeoutMs: 0 }),
        (error: unknown) => {
          assert.ok(error instanceof ResourceLockTimeoutError)
          assert.equal(error.details.timeoutMs, 0)
          return true
        }
      )
    } finally {
      release()
    }
    assert.equal(lockManager.activeLockCount(), 0)
  })
})

test('resolveCanonicalFilePath expands leading tilde (~) and rejects non-regular files in captureFileVersion', async () => {
  await withTempDir(async (dir) => {
    assert.equal(
      resolveCanonicalFilePath('~/phi-tilde-probe.txt', dir),
      resolveCanonicalFilePath(join(homedir(), 'phi-tilde-probe.txt'), dir)
    )
    await assert.rejects(() => captureFileVersion(dir), { code: 'EISDIR' })
    assert.throws(() => captureFileVersionSync(dir), { code: 'EISDIR' })
  })
})

test('acquireMany shares total timeout budget across files and releases earlier locks on failure', async () => {
  await withTempDir(async (dir) => {
    const fileA = resolveCanonicalFilePath(join(dir, 'a.txt'), dir)
    const fileB = resolveCanonicalFilePath(join(dir, 'b.txt'), dir)
    const lockManager = new CanonicalPathLockManager()
    const releaseB = await lockManager.acquire(fileB, { runId: 'holder-b' })
    try {
      const started = Date.now()
      await assert.rejects(
        () => lockManager.acquireMany([fileA, fileB], { runId: 'waiter', timeoutMs: 40 }),
        (error: unknown) => {
          assert.ok(error instanceof ResourceLockTimeoutError)
          assert.equal(error.details.holderRunId, 'holder-b')
          return true
        }
      )
      assert.ok(Date.now() - started < 500)
      // Lock on fileA must have been rolled back when fileB timed out.
      assert.equal(lockManager.activeLockCount(), 1)
    } finally {
      releaseB()
    }
    assert.equal(lockManager.activeLockCount(), 0)
  })
})

test('NaN maxRetries falls back to default and sessionId-only wrapper attributes lock holder', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'nan.txt')
    writeFileSync(file, '0', 'utf8')
    const res = await atomicReadModifyWrite(file, () => '1', {
      cwd: dir,
      maxRetries: Number.NaN
    })
    assert.equal(res.changed, true)
    assert.equal(readFileSync(file, 'utf8'), '1')

    const lockManager = new CanonicalPathLockManager()
    let releaseSlowWrite!: () => void
    const slowWriteStarted = new Promise<void>((r) => {
      releaseSlowWrite = r
    })
    let finishSlowWrite!: () => void
    const slowWriteGate = new Promise<void>((r) => {
      finishSlowWrite = r
    })
    const mainWrite = {
      execute: async (toolCallId: string, args: unknown) => {
        void toolCallId
        void args
        releaseSlowWrite()
        await slowWriteGate
        return { content: [{ type: 'text', text: 'ok' }] }
      }
    }
    const subWrite = {
      execute: async (toolCallId: string, args: unknown) => {
        void toolCallId
        void args
        return { content: [{ type: 'text', text: 'ok' }] }
      }
    }
    installAtomicWriteToolWrapper(
      { getToolByName: (name) => (name === 'write' ? mainWrite : undefined) },
      { cwd: dir, sessionId: 'main-session-id', lockManager }
    )
    installAtomicWriteToolWrapper(
      { getToolByName: (name) => (name === 'write' ? subWrite : undefined) },
      { cwd: dir, sessionId: 'main-session-id', runId: 'sub-1', lockManager, timeoutMs: 25 }
    )

    const inFlight = mainWrite.execute('tc-main', { path: 'nan.txt', content: '2' })
    await slowWriteStarted
    const subRes = (await subWrite.execute('tc-sub', {
      path: 'nan.txt',
      content: 'x'
    })) as { isError?: boolean; details?: { code?: string; holderRunId?: string } }
    finishSlowWrite()
    await inFlight

    assert.equal(subRes.isError, true)
    assert.equal(subRes.details?.code, 'RESOURCE_LOCK_TIMEOUT')
    assert.equal(subRes.details?.holderRunId, 'main-session-id')
  })
})

test('repeated blind stale edits stay blocked until re-read, and observing deletion via read unblocks recreate', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'retry-guard.txt')
    writeFileSync(file, 'v1\n', 'utf8')
    const lockManager = new CanonicalPathLockManager()
    const readTool = {
      execute: async (_id: string, args: unknown) => {
        const target = resolveCanonicalFilePath((args as { path: string }).path, dir)
        try {
          return { content: [{ type: 'text', text: readFileSync(target, 'utf8') }] }
        } catch {
          return { content: [{ type: 'text', text: 'ENOENT' }], isError: true }
        }
      }
    }
    const writeTool = {
      execute: async (_id: string, args: unknown) => {
        const record = args as { path: string; content: string }
        writeFileSync(resolveCanonicalFilePath(record.path, dir), record.content, 'utf8')
        return { content: [{ type: 'text', text: 'written' }] }
      }
    }
    const session: AtomicWriteToolSession = {
      getToolByName: (name) =>
        name === 'read' ? readTool : name === 'write' ? writeTool : undefined
    }
    installAtomicWriteToolWrapper(session, { cwd: dir, runId: 'main', lockManager })

    await readTool.execute('r-1', { path: 'retry-guard.txt' })
    writeFileSync(file, 'v2-external\n', 'utf8')

    // First stale write is blocked.
    const attempt1 = (await writeTool.execute('w-1', {
      path: 'retry-guard.txt',
      content: 'stale-1\n'
    })) as { isError?: boolean; details?: { code?: string } }
    assert.equal(attempt1.isError, true)
    assert.equal(attempt1.details?.code, 'FILE_VERSION_CONFLICT')

    // Second blind retry WITHOUT re-reading must ALSO stay blocked!
    const attempt2 = (await writeTool.execute('w-2', {
      path: 'retry-guard.txt',
      content: 'stale-2\n'
    })) as { isError?: boolean; details?: { code?: string } }
    assert.equal(attempt2.isError, true)
    assert.equal(attempt2.details?.code, 'FILE_VERSION_CONFLICT')
    assert.equal(readFileSync(file, 'utf8'), 'v2-external\n')

    // External writer deletes the file; agent observes ENOENT via read -> can recreate cleanly.
    rmSync(file)
    const missingRead = (await readTool.execute('r-missing', {
      path: 'retry-guard.txt'
    })) as { isError?: boolean }
    assert.equal(missingRead.isError, true)

    const recreate = (await writeTool.execute('w-recreate', {
      path: 'retry-guard.txt',
      content: 'recreated\n'
    })) as { isError?: boolean }
    assert.notEqual(recreate.isError, true)
    assert.equal(readFileSync(file, 'utf8'), 'recreated\n')
  })
})

test('dangling symlink resolves to target, pre-aborted signal beats timeoutMs<=0, and read.paths records all files', async () => {
  await withTempDir(async (dir) => {
    // 1. Dangling symlink resolves to target path and atomicWriteFile preserves symlink.
    const target = join(dir, 'future-target.txt')
    const link = join(dir, 'dangling-link.txt')
    symlinkSync(target, link)
    assert.equal(resolveCanonicalFilePath(link, dir), resolveCanonicalFilePath(target, dir))
    await atomicWriteFile(link, 'via-symlink\n', { cwd: dir })
    assert.equal(lstatSync(link).isSymbolicLink(), true)
    assert.equal(readFileSync(target, 'utf8'), 'via-symlink\n')

    // 2. Pre-aborted AbortSignal rejects as Aborted even when lock is held and timeoutMs <= 0.
    const lockManager = new CanonicalPathLockManager()
    const canonicalTarget = resolveCanonicalFilePath(target, dir)
    const release = await lockManager.acquire(canonicalTarget, { runId: 'holder' })
    try {
      const controller = new AbortController()
      controller.abort()
      await assert.rejects(
        () =>
          lockManager.acquire(canonicalTarget, {
            runId: 'aborted-caller',
            timeoutMs: 0,
            signal: controller.signal
          }),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.equal(error instanceof ResourceLockTimeoutError, false)
          assert.match(error.message, /Aborted/)
          return true
        }
      )
    } finally {
      release()
    }

    // 3. Multi-path read (`args.paths`) records version stamps for every file.
    const fileA = join(dir, 'multi-a.txt')
    const fileB = join(dir, 'multi-b.txt')
    writeFileSync(fileA, 'A1\n', 'utf8')
    writeFileSync(fileB, 'B1\n', 'utf8')
    const readTool = {
      execute: async () => ({ content: [{ type: 'text', text: 'A1\nB1\n' }] })
    }
    const writeTool = {
      execute: async (_id: string, args: unknown) => {
        const record = args as { path: string; content: string }
        writeFileSync(resolveCanonicalFilePath(record.path, dir), record.content, 'utf8')
        return { content: [{ type: 'text', text: 'ok' }] }
      }
    }
    installAtomicWriteToolWrapper(
      {
        getToolByName: (name) =>
          name === 'read' ? readTool : name === 'write' ? writeTool : undefined
      },
      { cwd: dir, runId: 'multi-reader', lockManager }
    )
    await readTool.execute('r-multi', { paths: ['multi-a.txt', 'multi-b.txt'] })
    writeFileSync(fileB, 'B2-external\n', 'utf8')
    const conflictRes = (await writeTool.execute('w-multi-b', {
      path: 'multi-b.txt',
      content: 'B-stale\n'
    })) as { isError?: boolean; details?: { code?: string } }
    assert.equal(conflictRes.isError, true)
    assert.equal(conflictRes.details?.code, 'FILE_VERSION_CONFLICT')
    assert.equal(readFileSync(fileB, 'utf8'), 'B2-external\n')
  })
})

test('intermediate dangling symlink directory resolves to target, and ENOENT read guards against concurrent creation', async () => {
  await withTempDir(async (dir) => {
    // 1. Intermediate dangling symlink directory resolves to target directory and atomicWriteFile succeeds.
    const futureDir = join(dir, 'future-dir')
    const linkDir = join(dir, 'link-dir')
    symlinkSync(futureDir, linkDir)
    const viaLink = join(linkDir, 'nested.txt')
    const direct = join(futureDir, 'nested.txt')
    assert.equal(resolveCanonicalFilePath(viaLink, dir), resolveCanonicalFilePath(direct, dir))
    await atomicWriteFile(viaLink, 'created-through-link-dir\n', { cwd: dir })
    assert.equal(lstatSync(linkDir).isSymbolicLink(), true)
    assert.equal(readFileSync(direct, 'utf8'), 'created-through-link-dir\n')

    // 2. Observing ENOENT via read records MISSING_VERSION so concurrent creation is blocked instead of overwritten.
    const lockManager = new CanonicalPathLockManager()
    const readTool = {
      execute: async () => ({ content: [{ type: 'text', text: 'ENOENT' }], isError: true })
    }
    const writeTool = {
      execute: async (_id: string, args: unknown) => {
        const record = args as { path: string; content: string }
        writeFileSync(resolveCanonicalFilePath(record.path, dir), record.content, 'utf8')
        return { content: [{ type: 'text', text: 'ok' }] }
      }
    }
    installAtomicWriteToolWrapper(
      {
        getToolByName: (name) =>
          name === 'read' ? readTool : name === 'write' ? writeTool : undefined
      },
      { cwd: dir, runId: 'creator-a', lockManager }
    )
    const racedFile = join(dir, 'raced-new.txt')
    await readTool.execute('r-absent', { path: 'raced-new.txt' })
    // Another run creates the file before creator-a writes.
    writeFileSync(racedFile, 'from-creator-b\n', 'utf8')
    const res = (await writeTool.execute('w-race', {
      path: 'raced-new.txt',
      content: 'from-creator-a\n'
    })) as { isError?: boolean; details?: { code?: string } }
    assert.equal(res.isError, true)
    assert.equal(res.details?.code, 'FILE_VERSION_CONFLICT')
    assert.equal(readFileSync(racedFile, 'utf8'), 'from-creator-b\n')
  })
})

test('symlink cycle terminates cleanly and throwing onConflict hook does not mask FILE_VERSION_CONFLICT', async () => {
  await withTempDir(async (dir) => {
    // 1. Mutual symlink cycle resolves without hanging or throwing.
    const cycleA = join(dir, 'cycle-a')
    const cycleB = join(dir, 'cycle-b')
    symlinkSync(cycleB, cycleA)
    symlinkSync(cycleA, cycleB)
    assert.equal(typeof resolveCanonicalFilePath(cycleA, dir), 'string')

    // 2. A throwing onConflict callback must not break structured conflict reporting.
    const file = join(dir, 'hook-throw.txt')
    writeFileSync(file, 'v1\n', 'utf8')
    const lockManager = new CanonicalPathLockManager()
    const main = makeFakeSession(dir)
    installAtomicWriteToolWrapper(main.session, {
      cwd: dir,
      runId: 'main',
      lockManager,
      onConflict: () => {
        throw new Error('telemetry sink offline')
      }
    })
    await main.readTool.execute('r-1', { path: 'hook-throw.txt' })
    writeFileSync(file, 'v2\n', 'utf8')
    const res = (await main.editTool.execute('e-1', {
      path: 'hook-throw.txt',
      old_string: 'v1',
      new_string: 'v3'
    })) as { isError?: boolean; details?: { code?: string } }
    assert.equal(res.isError, true)
    assert.equal(res.details?.code, 'FILE_VERSION_CONFLICT')
    assert.equal(readFileSync(file, 'utf8'), 'v2\n')
  })
})
