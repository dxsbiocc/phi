import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import { MAX_CLIENT_RUN_KEY_LENGTH } from '../src/shared/kernel-protocol'
import {
  DEFAULT_MEMORY_JOB_TIMEOUT_MS,
  DEFAULT_PROJECT_MEMORY_IDLE_TTL_MS,
  DEFAULT_PROJECT_MEMORY_SWEEP_INTERVAL_MS,
  DesktopProjectMemoryIdleReaper,
  ProjectMemoryLifecycleController,
  armUnrefTimeout,
  normalizeMemoryJobTimeoutMs,
  type ProjectMemoryIdleTimerAdapter
} from '../src/main/agent/engine/rpc/desktop-project-memory-idle-reaper'
import {
  OmpBridge,
  OmpBridgeAbortError,
  OmpBridgeTimeoutError
} from '../src/main/agent/engine/omp-bridge'
import {
  appendReceipt,
  readManifest,
  readReceipts,
  validateSessionManifest,
  writeManifestAtomic
} from '../src/kernel/sessions/persistence'

const FAKE_WORKER = join(process.cwd(), 'tests/helpers/fakeOmpWorker.mjs')

interface FakeIntervalRecord {
  readonly id: number
  readonly intervalMs: number
  readonly callback: () => void
  unrefCount: number
  cleared: boolean
}

function createFakeIntervalAdapter(): {
  adapter: ProjectMemoryIdleTimerAdapter
  records: FakeIntervalRecord[]
  active: () => FakeIntervalRecord[]
  tick: () => number
} {
  let nextId = 1
  const records: FakeIntervalRecord[] = []
  const byHandle = new Map<object, FakeIntervalRecord>()

  const adapter: ProjectMemoryIdleTimerAdapter = {
    setInterval(callback, intervalMs) {
      const record: FakeIntervalRecord = {
        id: nextId++,
        intervalMs,
        callback,
        unrefCount: 0,
        cleared: false
      }
      const handle = {
        unref() {
          record.unrefCount += 1
          return handle
        }
      }
      records.push(record)
      byHandle.set(handle, record)
      return handle as unknown as ReturnType<typeof setInterval>
    },
    clearInterval(handle) {
      const record = byHandle.get(handle as unknown as object)
      if (record) record.cleared = true
    }
  }

  const active = (): FakeIntervalRecord[] => records.filter((record) => !record.cleared)

  const tick = (): number => {
    const running = active()
    for (const record of running) record.callback()
    return running.length
  }

  return { adapter, records, active, tick }
}

function newFakeWorkerBridge(): OmpBridge {
  return new OmpBridge((_workerPath, agentDir) =>
    spawn(process.execPath, [FAKE_WORKER], {
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      stdio: ['pipe', 'pipe', 'pipe']
    })
  )
}

async function withAgentDir<T>(run: (agentDir: string) => Promise<T>): Promise<T> {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-worker-lifecycle-'))
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    return await run(agentDir)
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(agentDir, { recursive: true, force: true })
  }
}

class MockChildProcess extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  pid = 99999

  kill(signal?: NodeJS.Signals): boolean {
    this.killed = true
    this.signalCode = signal ?? 'SIGTERM'
    return true
  }
}

test('DesktopProjectMemoryIdleReaper defaults, unreffed sweep timer, activity refresh, and auto-stop', () => {
  assert.equal(DEFAULT_PROJECT_MEMORY_IDLE_TTL_MS, 30 * 60 * 1000)
  assert.equal(DEFAULT_PROJECT_MEMORY_SWEEP_INTERVAL_MS, 60 * 1000)
  assert.equal(DEFAULT_MEMORY_JOB_TIMEOUT_MS, 10 * 60 * 1000)
  assert.equal(normalizeMemoryJobTimeoutMs(undefined), DEFAULT_MEMORY_JOB_TIMEOUT_MS)
  assert.equal(normalizeMemoryJobTimeoutMs(0), 0)
  assert.equal(normalizeMemoryJobTimeoutMs(-50), 0)
  assert.equal(normalizeMemoryJobTimeoutMs(1234.9), 1234)

  let now = 1_000
  const timers = createFakeIntervalAdapter()
  const reaper = new DesktopProjectMemoryIdleReaper({
    idleTtlMs: 10_000,
    sweepIntervalMs: 2_500,
    now: () => now,
    timer: timers.adapter
  })

  // No timer is armed when nothing is tracked.
  assert.equal(reaper.stats().timerActive, false)
  assert.equal(timers.active().length, 0)

  const reaped: string[] = []
  reaper.track('scope:s1', {
    onIdle: () => reaped.push('scope:s1')
  })
  assert.equal(reaper.stats().trackedCount, 1)
  assert.equal(reaper.stats().timerActive, true)
  assert.equal(timers.active().length, 1)
  assert.equal(timers.active()[0].intervalMs, 2_500)
  assert.equal(timers.active()[0].unrefCount, 1)

  // Activity refresh extends TTL.
  now += 6_000
  assert.deepEqual(reaper.sweepNow(), [])
  reaper.touch('scope:s1')
  assert.equal(reaper.lastActivityAt('scope:s1'), 7_000)

  now += 6_000
  timers.tick()
  assert.deepEqual(reaped, [])
  assert.equal(reaper.has('scope:s1'), true)

  // Once idle past TTL, periodic sweep evicts entry and auto-stops the sweep timer.
  now += 4_000
  timers.tick()
  assert.deepEqual(reaped, ['scope:s1'])
  assert.equal(reaper.has('scope:s1'), false)
  assert.equal(reaper.stats().trackedCount, 0)
  assert.equal(reaper.stats().timerActive, false)
  assert.equal(timers.active().length, 0)
})

test('DesktopProjectMemoryIdleReaper protects active operations and active predicates, and dispose() clears everything', () => {
  let now = 10_000
  const timers = createFakeIntervalAdapter()
  const reaper = new DesktopProjectMemoryIdleReaper({
    idleTtlMs: 5_000,
    sweepIntervalMs: 1_000,
    now: () => now,
    timer: timers.adapter
  })

  const reaped: string[] = []
  let jobRunning = true
  reaper.track('scope:busy', {
    onIdle: () => reaped.push('scope:busy')
  })
  reaper.track('project:job', {
    isActive: () => jobRunning,
    onIdle: () => reaped.push('project:job')
  })

  reaper.beginOperation('scope:busy')
  assert.equal(reaper.activeOperationCount('scope:busy'), 1)

  // Advance well past TTL: neither active operation nor active predicate entry may be reaped.
  now += 20_000
  assert.deepEqual(reaper.sweepNow(), [])
  assert.equal(reaped.length, 0)
  assert.equal(reaper.lastActivityAt('scope:busy'), 30_000)
  assert.equal(reaper.lastActivityAt('project:job'), 30_000)

  // Ending work refreshes activity so reaping waits a full TTL after completion.
  reaper.endOperation('scope:busy')
  jobRunning = false
  assert.equal(reaper.activeOperationCount('scope:busy'), 0)
  assert.deepEqual(reaper.sweepNow(), [])

  now += 4_999
  assert.deepEqual(reaper.sweepNow(), [])

  now += 1
  const evicted = reaper.sweepNow()
  assert.deepEqual(evicted.sort(), ['project:job', 'scope:busy'])
  assert.equal(reaper.stats().timerActive, false)

  // dispose() stops timer and forgets tracked entries immediately.
  reaper.track('scope:disposed', { onIdle: () => reaped.push('scope:disposed') })
  assert.equal(reaper.stats().timerActive, true)
  reaper.dispose()
  assert.equal(reaper.stats().trackedCount, 0)
  assert.equal(reaper.stats().timerActive, false)
  assert.equal(timers.active().length, 0)

  // Disabled TTL (0) never arms timers or reaps.
  reaper.configure({ idleTtlMs: 0, timer: timers.adapter, now: () => now })
  reaper.track('scope:disabled', { onIdle: () => reaped.push('scope:disabled') })
  now += 100_000
  assert.equal(reaper.stats().timerActive, false)
  assert.deepEqual(reaper.sweepNow(), [])
  reaper.dispose()
})

test('ProjectMemoryLifecycleController reaps idle scopes then unreferenced projects while protecting jobs and retiring projects', async () => {
  type TestProject = { job?: { owner: string }; retiring: number }
  type TestProjectEntry = { promise: Promise<TestProject>; value?: TestProject }
  type TestScope = {
    id: string
    projectKey: string
    controller: AbortController
    calls: Map<string, unknown>
  }

  let now = 50_000
  const timers = createFakeIntervalAdapter()
  const projects = new Map<string, TestProjectEntry>()
  const scopes = new Map<string, TestScope>()
  const closedScopes: string[] = []

  const lifecycle = new ProjectMemoryLifecycleController<TestProject, TestScope>({
    projects,
    scopes,
    projectKeyOf: (scope) => scope.projectKey,
    closeScope: (scopeId) => {
      closedScopes.push(scopeId)
      const scope = scopes.get(scopeId)
      if (!scope) return
      lifecycle.untrackScope(scopeId)
      scopes.delete(scopeId)
      lifecycle.touchProject(scope.projectKey)
    }
  })

  lifecycle.configure({
    idleTtlMs: 10_000,
    sweepIntervalMs: 5_000,
    now: () => now,
    timer: timers.adapter,
    jobTimeoutMs: 25_000
  })

  const projectState: TestProject = { retiring: 0 }
  const entry: TestProjectEntry = {
    promise: Promise.resolve(projectState),
    value: projectState
  }
  lifecycle.registerProject('proj-A', entry)

  const scope: TestScope = {
    id: 'scope-A',
    projectKey: 'proj-A',
    controller: new AbortController(),
    calls: new Map()
  }
  scopes.set(scope.id, scope)
  lifecycle.beginScopeCreate(scope)

  // Mid-creation scope cannot be reaped.
  now += 20_000
  assert.deepEqual(lifecycle.sweepNow(), [])
  lifecycle.finishScopeCreate(scope)

  // In-flight call protects scope and project.
  scope.calls.set('req-1', {})
  now += 20_000
  assert.deepEqual(lifecycle.sweepNow(), [])
  scope.calls.delete('req-1')
  lifecycle.touchScope(scope)

  // Running job owned by scope protects both scope and project.
  projectState.job = { owner: scope.id }
  now += 20_000
  assert.deepEqual(lifecycle.sweepNow(), [])
  projectState.job = undefined
  lifecycle.touchScope(scope)

  // Idle past TTL: scope is reaped & closed; project stays warm for one more TTL after close touch.
  now += 10_000
  assert.deepEqual(lifecycle.sweepNow(), ['scope:scope-A'])
  assert.deepEqual(closedScopes, ['scope-A'])
  assert.equal(scopes.size, 0)
  assert.equal(projects.size, 1)

  // Project retiring (e.g. UI mutation) protects unreferenced project from reaping.
  projectState.retiring = 1
  now += 20_000
  assert.deepEqual(lifecycle.sweepNow(), [])
  assert.equal(projects.size, 1)
  projectState.retiring = 0
  lifecycle.touchProject('proj-A')

  // After idle TTL with no scopes/job/retiring, project entry is removed and sweep timer stops.
  now += 10_000
  assert.deepEqual(lifecycle.sweepNow(), ['project:proj-A'])
  assert.equal(projects.size, 0)
  assert.equal(lifecycle.stats().tracked, 0)
  assert.equal(lifecycle.stats().timerActive, false)
  assert.equal(lifecycle.stats().jobTimeoutMs, 25_000)

  // Failed project load cleans itself up from projects map and reaper.
  const failedPromise = Promise.reject(new Error('load failed'))
  lifecycle.registerProject('proj-failed', { promise: failedPromise })
  await assert.rejects(failedPromise, /load failed/)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(projects.has('proj-failed'), false)
  assert.equal(lifecycle.stats().tracked, 0)
  assert.equal(lifecycle.stats().timerActive, false)
})

test('armUnrefTimeout unrefs the timer and cancellation prevents firing', async () => {
  let fired = 0
  const cancel = armUnrefTimeout(20, () => {
    fired += 1
  })
  cancel()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(fired, 0)

  let ran = false
  await new Promise<void>((resolve) => {
    armUnrefTimeout(10, () => {
      ran = true
      resolve()
    })
  })
  assert.equal(ran, true)
})

test('OmpBridge clears activeSessions on unexpected exit so subsequent workers still idle-stop', async (t) => {
  await withAgentDir(async () => {
    const bridge = newFakeWorkerBridge()
    try {
      await bridge.request('session.create', { sessionId: 's-crash' })
      assert.equal(bridge.hasSession('s-crash'), true)

      await assert.rejects(bridge.request('crash'), /OMP worker exited \(3\)/)
      assert.equal(bridge.hasSession('s-crash'), false)

      t.mock.timers.enable({ apis: ['setTimeout'] })
      const afterCrash = await bridge.request<{ pid: number }>('inspect')
      // Idle timer must arm (not blocked by dead session 's-crash') and stop the fresh worker.
      t.mock.timers.tick(2200)
      t.mock.timers.reset()
      await new Promise((resolve) => setTimeout(resolve, 50))

      const restarted = await bridge.request<{ pid: number }>('inspect')
      assert.notEqual(restarted.pid, afterCrash.pid)
    } finally {
      t.mock.timers.reset()
      await bridge.stop()
    }
  })
})

test('OmpBridge unrefs idleTimer, clears it on unexpected exit, and preserves it on pre-aborted requests', async () => {
  await withAgentDir(async () => {
    const originalSetTimeout = globalThis.setTimeout
    const originalClearTimeout = globalThis.clearTimeout
    const idleTimers: Array<{ unrefCalls: number; cleared: boolean }> = []
    const timerMeta = new Map<object, { unrefCalls: number; cleared: boolean }>()

    globalThis.setTimeout = ((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = originalSetTimeout(callback, ms, ...args)
      if (ms === 2000) {
        const meta = { unrefCalls: 0, cleared: false }
        idleTimers.push(meta)
        timerMeta.set(handle as unknown as object, meta)
        const originalUnref = handle.unref.bind(handle)
        handle.unref = () => {
          meta.unrefCalls += 1
          return originalUnref()
        }
      }
      return handle
    }) as typeof setTimeout

    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      const meta = handle ? timerMeta.get(handle as unknown as object) : undefined
      if (meta) meta.cleared = true
      return originalClearTimeout(handle)
    }) as typeof clearTimeout

    const bridge = newFakeWorkerBridge()
    try {
      await bridge.request('inspect')
      assert.equal(idleTimers.length, 1)
      assert.equal(idleTimers[0].unrefCalls, 1)
      assert.equal(idleTimers[0].cleared, false)

      // An already-aborted request must NOT cancel the armed idle stop timer.
      await assert.rejects(
        bridge.request('inspect', undefined, { signal: AbortSignal.abort() }),
        OmpBridgeAbortError
      )
      assert.equal(idleTimers[0].cleared, false)

      // Unexpected crash while idle timer was armed clears the stale idle timer.
      await assert.rejects(bridge.request('crash'), /OMP worker exited \(3\)/)
      assert.equal(
        idleTimers.every((timer) => timer.cleared),
        true
      )
    } finally {
      await bridge.stop()
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
    }
  })
})

test('OmpBridge isolates stderrTail across worker generations and recovers from child error events', async () => {
  await withAgentDir(async () => {
    const children: MockChildProcess[] = []
    const bridge = new OmpBridge(() => {
      const child = new MockChildProcess()
      children.push(child)
      return child as unknown as ChildProcessWithoutNullStreams
    })

    try {
      // Worker 1 creates a session, then fails via child 'error' event (e.g. ENOENT).
      const createPromise = bridge.request('session.create', { sessionId: 'err-session' })
      const createReq = await new Promise<{ id: string }>((resolve) => {
        children[0].stdin.once('data', (chunk: Buffer) => {
          resolve(JSON.parse(chunk.toString('utf8').trim()) as { id: string })
        })
      })
      children[0].stdout.write(
        `${JSON.stringify({ id: createReq.id, ok: true, result: { sessionId: 'err-session' } })}\n`
      )
      await createPromise
      assert.equal(bridge.hasSession('err-session'), true)

      children[0].stderr.write('stale worker-1 stderr\n')
      const pending = bridge.request('test.hang', undefined, { timeoutMs: 30_000 })
      children[0].emit('error', new Error('spawn ENOENT'))
      await assert.rejects(pending, /spawn ENOENT/)
      assert.equal(bridge.hasSession('err-session'), false)

      // Worker 2 spawns cleanly; late stderr from worker 1 cannot bleed into worker 2.
      const second = bridge.request('inspect')
      assert.equal(children.length, 2)
      children[0].stderr.write('late worker-1 noise\n')
      children[1].stderr.write('worker-2 crash detail\n')
      children[1].emit('exit', 9, null)
      await assert.rejects(second, (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /worker-2 crash detail/)
        assert.doesNotMatch(error.message, /worker-1/)
        return true
      })

      // Request timeout still rejects with typed error and cleans up abort listeners.
      const controller = new AbortController()
      const timedOut = bridge.request('test.hang', undefined, {
        timeoutMs: 25,
        signal: controller.signal
      })
      await assert.rejects(timedOut, OmpBridgeTimeoutError)
      // Aborting after timeout must not throw or double-reject.
      controller.abort()
    } finally {
      await bridge.stop()
    }
  })
})

test('persistence.ts hoisted validation accepts valid manifests/receipts and rejects unknown fields identically', async () => {
  const cwd = '/tmp/phi-persistence-validation'
  const validV2 = {
    schemaVersion: 2,
    sessionId: 'sess-1',
    cwd,
    createdAt: '2026-10-25T01:02:03.000Z',
    updatedAt: '2026-10-25T01:02:04.000Z',
    model: { provider: 'openai', id: 'gpt-5' },
    thinkingLevel: 'high',
    title: 'Phase 5 check',
    policy: {
      projectBound: true,
      requiresTrustedResources: false,
      sessionPolicy: {
        noTools: 'all' as const,
        workMode: 'plan' as const,
        enableToolApproval: true,
        resourceVersion: 'a'.repeat(64),
        autoCompaction: { enabled: false }
      }
    },
    journal: 'journal.jsonl' as const,
    lastRun: { runId: 'run-1', status: 'completed' as const }
  }

  const validated = validateSessionManifest(validV2, 'sess-1')
  assert.deepEqual(validated, validV2)

  // Returned policy is isolated from subsequent caller mutations on candidate input.
  validV2.policy.sessionPolicy.autoCompaction.enabled = true
  assert.equal(validated.policy?.sessionPolicy?.autoCompaction?.enabled, false)

  // Unknown top-level and nested persisted policy fields fail closed.
  assert.throws(
    () => validateSessionManifest({ ...validV2, rogue: true }, 'sess-1'),
    /unknown fields/
  )
  assert.throws(
    () =>
      validateSessionManifest(
        {
          ...validV2,
          policy: {
            ...validV2.policy,
            sessionPolicy: { ...validV2.policy.sessionPolicy, extraPolicyKey: 1 }
          }
        },
        'sess-1'
      ),
    /persisted policy is invalid/
  )
  assert.throws(
    () =>
      validateSessionManifest(
        {
          ...validV2,
          policy: {
            ...validV2.policy,
            sessionPolicy: { ...validV2.policy.sessionPolicy, resourceVersion: 'not-sha256' }
          }
        },
        'sess-1'
      ),
    /persisted policy is invalid/
  )

  // Atomic manifest write & receipt validation parity (valid + unknown fields rejected).
  const dir = mkdtempSync(join(tmpdir(), 'phi-persistence-parity-'))
  try {
    const manifestPath = join(dir, 'session.json')
    await writeManifestAtomic(manifestPath, validated)
    assert.equal(statSync(manifestPath).mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(dir), ['session.json'])
    assert.deepEqual(await readManifest(manifestPath, 'sess-1'), validated)

    const receiptsPath = join(dir, 'runs.jsonl')
    await appendReceipt(receiptsPath, {
      runId: 'run-1',
      clientRunKey: 'client-1',
      state: 'accepted',
      at: '2026-10-25T01:02:03.000Z'
    })
    await appendReceipt(receiptsPath, {
      runId: 'run-1',
      state: 'terminal',
      status: 'completed',
      at: '2026-10-25T01:02:05.000Z',
      reason: 'done'
    })
    const receipts = await readReceipts(receiptsPath)
    assert.equal(receipts.length, 2)
    assert.equal(receipts[0].state, 'accepted')
    assert.equal(receipts[1].state, 'terminal')

    // Unknown field on accepted receipt is rejected as corrupt.
    const badAcceptedPath = join(dir, 'bad-accepted.jsonl')
    writeFileSync(
      badAcceptedPath,
      `${JSON.stringify({
        runId: 'run-2',
        state: 'accepted',
        at: '2026-10-25T01:02:03.000Z',
        unknownField: true
      })}\n`,
      { mode: 0o600 }
    )
    await assert.rejects(readReceipts(badAcceptedPath), /corrupt/)

    // Unknown field on terminal receipt is rejected as corrupt.
    const badTerminalPath = join(dir, 'bad-terminal.jsonl')
    writeFileSync(
      badTerminalPath,
      `${JSON.stringify({
        runId: 'run-2',
        state: 'terminal',
        status: 'failed',
        at: '2026-10-25T01:02:04.000Z',
        clientRunKey: 'not-allowed-on-terminal'
      })}\n`,
      { mode: 0o600 }
    )
    await assert.rejects(readReceipts(badTerminalPath), /corrupt/)

    // Overlong clientRunKey is rejected as corrupt.
    const badKeyPath = join(dir, 'bad-key.jsonl')
    writeFileSync(
      badKeyPath,
      `${JSON.stringify({
        runId: 'run-3',
        clientRunKey: 'x'.repeat(MAX_CLIENT_RUN_KEY_LENGTH + 1),
        state: 'accepted',
        at: '2026-10-25T01:02:03.000Z'
      })}\n`,
      { mode: 0o600 }
    )
    await assert.rejects(readReceipts(badKeyPath), /corrupt/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
