import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { KernelClientError } from '../src/main/agent/engine/kernel-client'
import { getWrapperTreeDir } from '../src/main/agent/packages/wrapper-tree'
import { createHostJobClient } from '../src/main/agent/wrappers/composition/job-host-client'
import { wrapperJobHostHandlers } from '../src/main/agent/wrappers/composition/job-host-handlers'
import {
  DuplicateWrapperJobRequestError,
  MachinePhaseTimeoutError,
  WrapperJobSubmissionLedger,
  isPreCommitAbortError,
  withMachinePhaseTimeout
} from '../src/main/agent/wrappers/composition/job-helpers'
import { WrapperJobManager } from '../src/main/agent/wrappers/composition/job-manager'
import type { WrapperJobStatus } from '../src/main/agent/wrappers/composition/job-types'
import {
  startRemoteWrapperComposition,
  type RemoteJobSnapshot
} from '../src/main/agent/wrappers/composition/remote-job'
import {
  buildWrapperCompositionRunTool,
  buildWrapperCompositionTools
} from '../src/main/agent/wrappers/composition/tools'
import {
  getWrapperRunsDir,
  listWrapperRuns,
  readWrapperRun
} from '../src/main/agent/wrappers/store'
import { createLocalShellSession, installSetsidShim } from './helpers/localShellSession'
import {
  FAKE_NEXTFLOW,
  FIXTURE_GFF,
  WRAPPER_ID,
  bundledEntry,
  withSandbox,
  type Sandbox
} from './helpers/wrapperSandbox'

function createManager(
  sb: Sandbox,
  options: ConstructorParameters<typeof WrapperJobManager>[0] = {}
): WrapperJobManager {
  return new WrapperJobManager({ agentDir: () => sb.agentDir, progressThrottleMs: 0, ...options })
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => part.text ?? '').join('')
}

// ── 1. Pre-commit abort ───────────────────────────────────────────────────

test('pre-commit abort during shared asset precheck creates 0 jobs, releases ledger, and allows retry with same requestId', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const precheckStarted = deferred<void>()
    let precheckCalls = 0
    const m = createManager(sb, {
      precheckSharedAssets: async ({ control }) => {
        precheckCalls += 1
        if (precheckCalls === 1) {
          precheckStarted.resolve()
          await new Promise<never>((_resolve, reject) => {
            control?.signal?.addEventListener('abort', () => reject(control.signal?.reason), {
              once: true
            })
          })
        }
        return { action: 'proceed' }
      }
    })

    const controller = new AbortController()
    const first = m.start(
      {
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
        profile: 'docker',
        originSessionId: 'session-precheck-abort',
        requestId: 'req-precheck-abort'
      },
      { signal: controller.signal }
    )
    await precheckStarted.promise
    controller.abort(new Error('client disconnected during precheck'))

    let caught: unknown
    try {
      await first
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof Error)
    assert.match(caught.message, /client disconnected during precheck/)
    assert.equal(isPreCommitAbortError(caught), true)
    assert.equal((caught as { isPreCommitAbort?: unknown }).isPreCommitAbort, true)
    assert.equal((caught as { preCommitAbort?: unknown }).preCommitAbort, true)
    assert.equal(Object.keys(caught).includes('isPreCommitAbort'), false)
    assert.equal(Object.keys(caught).includes('preCommitAbort'), false)
    assert.deepEqual(listWrapperRuns(sb.agentDir), [])
    assert.equal(existsSync(sb.pidFile), false)

    // Retry with the exact same requestId after pre-commit abort succeeds cleanly.
    const retried = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      originSessionId: 'session-precheck-abort',
      requestId: 'req-precheck-abort'
    })
    assert.equal(retried.ok, true, JSON.stringify(retried))
    assert.equal(listWrapperRuns(sb.agentDir).length, 1)
    await m.wait(retried.status.runId, 20_000)
  })
})

test('pre-commit abort during human prompt creates 0 jobs, marks isPreCommitAbort, and allows retry', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const promptStarted = deferred<void>()
    let promptCalls = 0
    const m = createManager(sb, {
      checkLocalEnvironment: async ({ signal }) => {
        promptCalls += 1
        if (promptCalls === 1) {
          promptStarted.resolve()
          await new Promise<never>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
        }
      }
    })

    const controller = new AbortController()
    const first = m.start(
      {
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
        profile: 'docker',
        originSessionId: 'session-prompt-abort',
        requestId: 'req-prompt-abort'
      },
      { signal: controller.signal }
    )
    await promptStarted.promise
    controller.abort(new Error('user aborted during local environment prompt'))

    let caught: unknown
    try {
      await first
    } catch (error) {
      caught = error
    }
    assert.equal(isPreCommitAbortError(caught), true)
    assert.deepEqual(listWrapperRuns(sb.agentDir), [])

    // Also verify an already-aborted signal never occupies the ledger.
    const alreadyAborted = new AbortController()
    alreadyAborted.abort(new Error('already aborted'))
    let caughtImmediate: unknown
    try {
      await m.start(
        {
          id: WRAPPER_ID,
          overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
          profile: 'docker',
          originSessionId: 'session-prompt-abort',
          requestId: 'req-prompt-abort'
        },
        { signal: alreadyAborted.signal }
      )
    } catch (error) {
      caughtImmediate = error
    }
    assert.equal(isPreCommitAbortError(caughtImmediate), true)
    assert.deepEqual(listWrapperRuns(sb.agentDir), [])

    const retried = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      originSessionId: 'session-prompt-abort',
      requestId: 'req-prompt-abort'
    })
    assert.equal(retried.ok, true, JSON.stringify(retried))
    assert.equal(listWrapperRuns(sb.agentDir).length, 1)
    await m.wait(retried.status.runId, 20_000)
  })
})

// ── 2. Post-commit cross-connection replay ────────────────────────────────

test('post-commit replay across fresh host handlers reconciles to the same runId with spawn count 1', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    sb.holdGate()
    const m = createManager(sb)

    // Connection 1
    const handlers1 = wrapperJobHostHandlers(m)
    const client1 = createHostJobClient((method, params) => handlers1[method](params), {
      originSessionId: 'session-reconnect'
    })
    const first = await client1.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      requestId: 'req-1'
    })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(listWrapperRuns(sb.agentDir).length, 1)

    // Simulate reconnect: brand new host handlers + brand new client targeting the same manager.
    const handlers2 = wrapperJobHostHandlers(m)
    const client2 = createHostJobClient((method, params) => handlers2[method](params), {
      originSessionId: 'session-reconnect'
    })
    const replayWhileRunning = await client2.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      requestId: 'req-1'
    })
    assert.equal(replayWhileRunning.ok, true, JSON.stringify(replayWhileRunning))
    assert.equal(replayWhileRunning.status.runId, first.status.runId)
    assert.equal(listWrapperRuns(sb.agentDir).length, 1)

    // Let the single run finish, then replay again — still reconciles to the completed run.
    sb.releaseGate()
    const finished = await m.wait(first.status.runId, 20_000)
    assert.equal(finished?.state, 'completed')

    const replayAfterCompletion = await client2.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      requestId: 'req-1'
    })
    assert.equal(replayAfterCompletion.ok, true, JSON.stringify(replayAfterCompletion))
    assert.equal(replayAfterCompletion.status.runId, first.status.runId)
    assert.equal(replayAfterCompletion.status.state, 'completed')
    assert.equal(listWrapperRuns(sb.agentDir).length, 1)

    // A different originSessionId using the same requestId is scoped separately.
    const otherSessionClient = createHostJobClient((method, params) => handlers2[method](params), {
      originSessionId: 'session-other'
    })
    const otherResult = await otherSessionClient.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      requestId: 'req-1'
    })
    assert.equal(otherResult.ok, true, JSON.stringify(otherResult))
    assert.notEqual(otherResult.status.runId, first.status.runId)
    assert.equal(listWrapperRuns(sb.agentDir).length, 2)
    await m.wait(otherResult.status.runId, 20_000)
  })
})

// ── 3. Concurrent duplicate in-flight request ─────────────────────────────

test('concurrent duplicate in-flight start fails closed with DUPLICATE_REQUEST and spawns only 1 job', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const entered = deferred<void>()
    const release = deferred<void>()
    const m = createManager(sb, {
      checkLocalEnvironment: async () => {
        entered.resolve()
        await release.promise
      }
    })

    const firstPromise = m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      originSessionId: 'session-dup',
      requestId: 'req-dup'
    })
    await entered.promise

    await assert.rejects(
      m.start({
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
        profile: 'docker',
        originSessionId: 'session-dup',
        requestId: 'req-dup'
      }),
      (error: unknown) => {
        assert.ok(error instanceof DuplicateWrapperJobRequestError)
        assert.ok(error instanceof KernelClientError)
        assert.equal(error.code, 'DUPLICATE_REQUEST')
        return true
      }
    )

    release.resolve()
    const first = await firstPromise
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(listWrapperRuns(sb.agentDir).length, 1)
    await m.wait(first.status.runId, 20_000)
  })
})

// ── 4. Machine-phase timeouts ─────────────────────────────────────────────

test('hanging precheckSharedAssets times out at precheckMs, creates 0 jobs, and releases ledger', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    let precheckSignal: AbortSignal | undefined
    let attempts = 0
    const m = createManager(sb, {
      machinePhaseTimeouts: { precheckMs: 30 },
      precheckSharedAssets: ({ control }) => {
        attempts += 1
        precheckSignal = control?.signal
        if (attempts === 1) {
          // Intentionally ignore signal and never settle.
          return new Promise(() => undefined)
        }
        return Promise.resolve({ action: 'proceed' as const })
      }
    })

    const startedAt = Date.now()
    const timedOut = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      originSessionId: 'session-timeout',
      requestId: 'req-timeout-precheck'
    })
    assert.ok(Date.now() - startedAt < 2000)
    assert.equal(timedOut.ok, false)
    assert.match(timedOut.error, /shared asset precheck timed out after 30ms/i)
    assert.equal(precheckSignal?.aborted, true)
    assert.deepEqual(listWrapperRuns(sb.agentDir), [])

    // Because precheck failed pre-commit, retrying with the same requestId succeeds.
    const retry = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      originSessionId: 'session-timeout',
      requestId: 'req-timeout-precheck'
    })
    assert.equal(retry.ok, true, JSON.stringify(retry))
    await m.wait(retry.status.runId, 20_000)
  })
})

test('hanging startRemoteComposition times out at submitMs and marks the persisted run failed', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    let submitSignal: AbortSignal | undefined
    const m = createManager(sb, {
      machinePhaseTimeouts: { submitMs: 30 },
      resolveRemoteTarget: () => ({
        connectionId: 'conn-1',
        projectId: 'proj-1',
        hostProfileId: 'hpc-1',
        target: {
          connection: { host: 'hpc.example.org', username: 'alice' },
          workspaceRoot: '/scratch/phi'
        }
      }),
      startRemoteComposition: (options) => {
        submitSignal = options.signal
        // Intentionally ignore signal and hang.
        return new Promise(() => undefined)
      }
    })

    const startedAt = Date.now()
    const result = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: '/scratch/phi/input.gff', outdir: '/scratch/phi/out' },
      profile: 'singularity',
      target: 'remote',
      originSessionId: 'session-remote-timeout',
      requestId: 'req-remote-timeout'
    })
    assert.ok(Date.now() - startedAt < 2000)
    assert.equal(result.ok, false)
    assert.match(result.error, /remote wrapper submission timed out after 30ms/i)
    assert.equal(submitSignal?.aborted, true)

    const runs = listWrapperRuns(sb.agentDir)
    assert.equal(runs.length, 1)
    assert.equal(readWrapperRun(runs[0].runId, sb.agentDir)?.state, 'failed')
  })
})

test('hanging captureRuntimeProvenance times out gracefully at provenanceMs without blocking launch', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = createManager(sb, {
      machinePhaseTimeouts: { provenanceMs: 25 },
      captureRuntimeProvenance: () => new Promise(() => undefined)
    })

    const startedAt = Date.now()
    const result = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      originSessionId: 'session-prov-timeout',
      requestId: 'req-prov-timeout'
    })
    assert.ok(Date.now() - startedAt < 5000)
    assert.equal(result.ok, true, JSON.stringify(result))
    const done = await m.wait(result.status.runId, 20_000)
    assert.equal(done?.state, 'completed')
  })
})

test('withMachinePhaseTimeout cleans up timers and parentSignal listeners on resolve, timeout, and parent abort', async () => {
  const parent = new AbortController()
  let added = 0
  let removed = 0
  const origAdd = parent.signal.addEventListener.bind(parent.signal)
  const origRemove = parent.signal.removeEventListener.bind(parent.signal)
  parent.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
    added += 1
    return origAdd(...args)
  }) as AbortSignal['addEventListener']
  parent.signal.removeEventListener = ((
    ...args: Parameters<AbortSignal['removeEventListener']>
  ) => {
    removed += 1
    return origRemove(...args)
  }) as AbortSignal['removeEventListener']

  // 1. Normal resolution cleans up listener
  const ok = await withMachinePhaseTimeout(async () => 'done', {
    timeoutMs: 5000,
    parentSignal: parent.signal,
    label: 'ok-phase'
  })
  assert.equal(ok, 'done')
  assert.equal(added, 1)
  assert.equal(removed, 1)

  // 2. Timeout rejects promptly even when operation ignores signal, and cleans up listener
  await assert.rejects(
    withMachinePhaseTimeout(() => new Promise(() => undefined), {
      timeoutMs: 20,
      parentSignal: parent.signal,
      label: 'slow-phase'
    }),
    (error: unknown) => {
      assert.ok(error instanceof MachinePhaseTimeoutError)
      assert.equal(error.phase, 'slow-phase')
      assert.equal(error.timeoutMs, 20)
      return true
    }
  )
  assert.equal(added, 2)
  assert.equal(removed, 2)

  // 3. Parent abort rejects promptly and cleans up listener
  let innerAborted = false
  const pending = withMachinePhaseTimeout(
    (signal) =>
      new Promise<string>(() => {
        signal.addEventListener('abort', () => {
          innerAborted = true
        })
      }),
    {
      timeoutMs: 5000,
      parentSignal: parent.signal,
      label: 'abort-phase'
    }
  )
  parent.abort(new Error('parent cancelled'))
  await assert.rejects(pending, /parent cancelled/)
  assert.equal(innerAborted, true)
  assert.equal(added, 3)
  assert.equal(removed, 3)
})

// ── 5. Unbounded human prompts ────────────────────────────────────────────

test('slow human-interactive prompts exceeding machinePhaseTimeouts still complete cleanly', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = createManager(sb, {
      machinePhaseTimeouts: { precheckMs: 25, provenanceMs: 25, submitMs: 25 },
      checkLocalEnvironment: async () => {
        await delay(80)
      },
      nextflowLaunch: {
        hostNextflowPath: () => process.env.NEXTFLOW_BIN,
        readVersion: async () => {
          await delay(80)
          return '25.04.0'
        }
      },
      captureRuntimeProvenance: async () => ({
        capturedAt: '2026-01-01T00:00:00.000Z',
        host: { platform: process.platform, arch: process.arch, release: 'test' },
        nextflow: { source: 'host', version: '25.04.0', resolvedCommand: FAKE_NEXTFLOW },
        containerRuntime: { engine: 'docker', images: [] }
      })
    })

    const result = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      originSessionId: 'session-human-slow',
      requestId: 'req-human-slow'
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    const done = await m.wait(result.status.runId, 20_000)
    assert.equal(done?.state, 'completed')
  })
})

// ── 6. Worker buildWrapperCompositionRunTool & createHostJobClient ────────

test('wrapper_run forwards toolCallId as bounded requestId, passes signal, and catches transport rejections', async () => {
  const seenInputs: Array<Record<string, unknown>> = []
  const seenSignals: Array<AbortSignal | undefined> = []

  const stubStatus: WrapperJobStatus = {
    runId: 'wrun_tool_1',
    wrapperId: WRAPPER_ID,
    state: 'running',
    profile: 'docker',
    outDir: '/tmp/out',
    elapsedSeconds: 0,
    progress: { started: 0, total: 1 },
    logTail: ''
  }

  let mode: 'ok' | 'result_error' | 'throw_transport' = 'ok'
  const jobs = {
    start: async (input: Record<string, unknown>, control?: { signal?: AbortSignal }) => {
      seenInputs.push(input)
      seenSignals.push(control?.signal)
      if (mode === 'throw_transport') {
        throw new KernelClientError({
          code: 'CAPABILITY_UNAVAILABLE',
          message: 'Host capability transport disconnected'
        })
      }
      if (mode === 'result_error') {
        return { ok: false as const, error: 'Explicit validation failure' }
      }
      return { ok: true as const, status: stubStatus }
    },
    status: async () => undefined,
    list: async () => [],
    cancel: async () => ({ ok: false as const, error: 'unused' }),
    wait: async () => undefined
  }

  const tool = buildWrapperCompositionRunTool(jobs as never)
  const ctx = { cwd: process.cwd(), recentUserImages: () => [] }
  const ac = new AbortController()

  // 1. Trimmed toolCallId forwarded as requestId + signal forwarded
  const okResult = await tool.execute(
    '  toolu_abc_123  ',
    { id: WRAPPER_ID, params: { gff: 'a.gff' } },
    undefined,
    ctx,
    ac.signal
  )
  assert.equal(okResult.isError, undefined)
  assert.equal(seenInputs[0].requestId, 'toolu_abc_123')
  assert.equal(seenSignals[0], ac.signal)

  // 2. Overlong toolCallId truncated to 512 chars; blank toolCallId falls back to UUID
  await tool.execute('x'.repeat(700), { id: WRAPPER_ID }, undefined, ctx)
  assert.equal((seenInputs[1].requestId as string).length, 512)
  await tool.execute('   ', { id: WRAPPER_ID }, undefined, ctx)
  assert.match(
    seenInputs[2].requestId as string,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  )

  // 3. Transport rejection returns structured isError tool result instead of throwing
  mode = 'throw_transport'
  const transportErr = await tool.execute('toolu_err', { id: WRAPPER_ID }, undefined, ctx)
  assert.equal(transportErr.isError, true)
  assert.match(textOf(transportErr), /Host capability transport disconnected/)

  // 4. Structured ok: false result preserves exact formatting
  mode = 'result_error'
  const structuredErr = await tool.execute('toolu_fail', { id: WRAPPER_ID }, undefined, ctx)
  assert.equal(structuredErr.isError, true)
  assert.equal(textOf(structuredErr), 'Explicit validation failure')
})

test('createHostJobClient forwards requestId in payload and aborts promptly on control.signal', async () => {
  const sentPayloads: Array<Record<string, unknown>> = []
  const client = createHostJobClient(
    async (_method, params) => {
      sentPayloads.push(params as Record<string, unknown>)
      if ((params as { requestId?: string }).requestId === 'req-hang') {
        return new Promise(() => undefined)
      }
      return { ok: false, error: 'stub' }
    },
    { originSessionId: 'session-host-client' }
  )

  await client.start({ id: WRAPPER_ID, overrides: {}, requestId: '  req-fwd  ' })
  assert.equal(sentPayloads[0].requestId, 'req-fwd')
  assert.equal(sentPayloads[0].originSessionId, 'session-host-client')

  // Aborting while request is pending rejects promptly.
  const ac = new AbortController()
  const hanging = client.start(
    { id: WRAPPER_ID, overrides: {}, requestId: 'req-hang' },
    { signal: ac.signal }
  )
  ac.abort(new Error('tool call cancelled'))
  await assert.rejects(hanging, /tool call cancelled/)
})

// ── 7. Bounded WrapperJobSubmissionLedger LRU eviction ────────────────────

test('WrapperJobSubmissionLedger enforces maxEntries with LRU eviction, never evicts in_flight, and enforces token safety', () => {
  const ledger = new WrapperJobSubmissionLedger(3)

  const c1 = ledger.claim('s1', 'req-1')
  assert.equal(c1.kind, 'acquired')
  assert.equal(ledger.markCommitted(c1.key, c1.token, 'wrun_1'), true)

  const c2 = ledger.claim('s1', 'req-2')
  assert.equal(c2.kind, 'acquired')
  assert.equal(ledger.markCommitted(c2.key, c2.token, 'wrun_2'), true)

  const c3 = ledger.claim('s1', 'req-3')
  assert.equal(c3.kind, 'acquired')
  assert.equal(ledger.markCommitted(c3.key, c3.token, 'wrun_3'), true)
  assert.equal(ledger.size, 3)

  // Touch req-1 -> promotes req-1 to MRU, making req-2 the LRU victim.
  const hit1 = ledger.claim('s1', 'req-1')
  assert.deepEqual(hit1, { kind: 'committed', key: 's1::req-1', runId: 'wrun_1' })

  // Inserting req-4 evicts req-2 (LRU), keeping req-3, req-1, req-4.
  const c4 = ledger.claim('s1', 'req-4')
  assert.equal(c4.kind, 'acquired')
  assert.equal(ledger.size, 3)
  assert.equal(ledger.get('s1::req-2'), undefined)
  assert.deepEqual(ledger.get('s1::req-1'), { state: 'committed', runId: 'wrun_1' })
  assert.deepEqual(ledger.get('s1::req-3'), { state: 'committed', runId: 'wrun_3' })
  assert.equal(ledger.get('s1::req-4')?.state, 'in_flight')

  // Never evicts in_flight entries even when active in_flight count exceeds maxEntries.
  const c5 = ledger.claim('s1', 'req-5')
  const c6 = ledger.claim('s1', 'req-6')
  const c7 = ledger.claim('s1', 'req-7')
  assert.equal(c5.kind, 'acquired')
  assert.equal(c6.kind, 'acquired')
  assert.equal(c7.kind, 'acquired')
  assert.equal(ledger.size, 4)
  assert.equal(ledger.get('s1::req-4')?.state, 'in_flight')
  assert.equal(ledger.get('s1::req-5')?.state, 'in_flight')
  assert.equal(ledger.get('s1::req-6')?.state, 'in_flight')
  assert.equal(ledger.get('s1::req-7')?.state, 'in_flight')

  // Once an in_flight entry settles, excess settled entries are trimmed back toward maxEntries.
  assert.equal(ledger.markFailed(c4.key, c4.token, 'boom'), true)
  assert.equal(ledger.size, 3)
  assert.equal(ledger.get('s1::req-4'), undefined)

  // Stale token from a released claim cannot mutate or release a newer claim for the same key.
  assert.equal(ledger.releasePreCommit(c5.key, c5.token), true)
  const c5New = ledger.claim('s1', 'req-5')
  assert.equal(c5New.kind, 'acquired')
  assert.equal(ledger.releasePreCommit(c5.key, c5.token), false)
  assert.equal(ledger.markCommitted(c5.key, c5.token, 'wrun_stale'), false)
  assert.equal(ledger.markFailed(c5.key, c5.token, 'stale'), false)
  assert.equal(ledger.get('s1::req-5')?.state, 'in_flight')

  // Valid token settles cleanly, and releasePreCommit never removes settled entries.
  assert.equal(ledger.markCommitted(c5New.key, c5New.token, 'wrun_5'), true)
  assert.equal(ledger.releasePreCommit(c5New.key, c5New.token), false)
  assert.deepEqual(ledger.get('s1::req-5'), { state: 'committed', runId: 'wrun_5' })
})

// ── 8. Adversarial review regressions ─────────────────────────────────────

test('post-commit launch failure replay returns the exact { ok: false, error } and blocks late callbacks & cancels late WrapperProcess', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const lateProc = deferred<{
      pid: undefined
      done: Promise<{ success: false; exitCode: number; output: string }>
      cancel: () => void
    }>()
    let lateCancelled = false
    let capturedOnOutput: ((chunk: string) => void) | undefined
    let capturedOnSnapshot: ((snapshot: RemoteJobSnapshot) => void) | undefined
    let submitCalls = 0

    const m = createManager(sb, {
      machinePhaseTimeouts: { submitMs: 30 },
      resolveRemoteTarget: () => ({
        connectionId: 'conn-1',
        projectId: 'proj-1',
        hostProfileId: 'hpc-1',
        target: {
          connection: { host: 'hpc.example.org', username: 'alice' },
          workspaceRoot: '/scratch/phi'
        }
      }),
      startRemoteComposition: (options) => {
        submitCalls += 1
        capturedOnOutput = options.onOutput
        capturedOnSnapshot = options.onSnapshot
        return lateProc.promise
      }
    })

    const first = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: '/scratch/phi/input.gff', outdir: '/scratch/phi/out' },
      profile: 'singularity',
      target: 'remote',
      originSessionId: 'session-fail-replay',
      requestId: 'req-fail-replay'
    })
    assert.equal(first.ok, false)
    assert.match(first.error, /remote wrapper submission timed out after 30ms/i)
    assert.equal(submitCalls, 1)

    const runs = listWrapperRuns(sb.agentDir)
    assert.equal(runs.length, 1)
    const runId = runs[0].runId
    const runDir = join(getWrapperRunsDir(sb.agentDir), runId)
    const logBefore = readFileSync(join(runDir, 'nextflow.log'), 'utf8')

    // Late callbacks fired after launch failure must not mutate nextflow.log or remote.json.
    capturedOnOutput?.('LATE_MUTATION_SHOULD_BE_IGNORED\n')
    capturedOnSnapshot?.({
      runId,
      remoteRunDir: `/scratch/phi/wrappers/runs/${runId}`,
      pid: 99999,
      params: {},
      componentDir: '/scratch/phi/comp',
      logOffset: 0
    })
    assert.equal(readFileSync(join(runDir, 'nextflow.log'), 'utf8'), logBefore)
    assert.equal(existsSync(join(runDir, 'remote.json')), false)

    // Late-resolving WrapperProcess after timeout is immediately cancelled.
    lateProc.resolve({
      pid: undefined,
      done: new Promise(() => undefined),
      cancel: () => {
        lateCancelled = true
      }
    })
    await delay(20)
    assert.equal(lateCancelled, true)

    // Replay with the exact same requestId returns the exact same { ok: false, error } without respawning.
    const replay = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: '/scratch/phi/input.gff', outdir: '/scratch/phi/out' },
      profile: 'singularity',
      target: 'remote',
      originSessionId: 'session-fail-replay',
      requestId: 'req-fail-replay'
    })
    assert.deepEqual(replay, first)
    assert.equal(submitCalls, 1)
    assert.equal(listWrapperRuns(sb.agentDir).length, 1)
  })
})

test('post-commit transport disconnect does not abort accepted remote submission and keeps ledger in_flight until trackJob', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const submitEntered = deferred<void>()
    const releaseSubmit = deferred<void>()
    let receivedSignal: AbortSignal | undefined

    const m = createManager(sb, {
      machinePhaseTimeouts: { submitMs: 5000 },
      resolveRemoteTarget: () => ({
        connectionId: 'conn-1',
        projectId: 'proj-1',
        hostProfileId: 'hpc-1',
        target: {
          connection: { host: 'hpc.example.org', username: 'alice' },
          workspaceRoot: '/scratch/phi'
        }
      }),
      startRemoteComposition: async (options) => {
        receivedSignal = options.signal
        submitEntered.resolve()
        await releaseSubmit.promise
        return {
          pid: undefined,
          done: new Promise(() => undefined),
          cancel: () => undefined,
          detach: () => undefined
        }
      }
    })

    const controller = new AbortController()
    const firstPromise = m.start(
      {
        id: WRAPPER_ID,
        overrides: { gff: '/scratch/phi/input.gff', outdir: '/scratch/phi/out' },
        profile: 'singularity',
        target: 'remote',
        originSessionId: 'session-post-commit-abort',
        requestId: 'req-post-commit-abort'
      },
      { signal: controller.signal }
    )
    await submitEntered.promise

    // Transport disconnects AFTER startCompositionRun committed: submission signal must stay active.
    controller.abort(new Error('transient transport drop after commit'))
    assert.equal(receivedSignal?.aborted, false)

    // While startRemoteComposition is still in progress, ledger stays in_flight -> DUPLICATE_REQUEST.
    await assert.rejects(
      m.start({
        id: WRAPPER_ID,
        overrides: { gff: '/scratch/phi/input.gff', outdir: '/scratch/phi/out' },
        profile: 'singularity',
        target: 'remote',
        originSessionId: 'session-post-commit-abort',
        requestId: 'req-post-commit-abort'
      }),
      (error: unknown) =>
        error instanceof DuplicateWrapperJobRequestError && error.code === 'DUPLICATE_REQUEST'
    )

    releaseSubmit.resolve()
    const first = await firstPromise
    assert.equal(first.ok, true, JSON.stringify(first))

    // Once startRun finishes, replay reconciles to the live committed runId.
    const replay = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: '/scratch/phi/input.gff', outdir: '/scratch/phi/out' },
      profile: 'singularity',
      target: 'remote',
      originSessionId: 'session-post-commit-abort',
      requestId: 'req-post-commit-abort'
    })
    assert.equal(replay.ok, true, JSON.stringify(replay))
    assert.equal(replay.status.runId, first.status.runId)
    m.shutdown()
  })
})

test('real startRemoteWrapperComposition enforces launchTimeoutMs on wedged handshake without cutting off watch()', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const entry = bundledEntry()
    const wrappersRoot = getWrapperTreeDir(sb.agentDir)

    // 1. Wedged SSH connect during handshake times out cleanly at launchTimeoutMs.
    const lateSession = deferred<{ close: () => Promise<void> }>()
    let lateSessionClosed = false
    const wedgedProc = startRemoteWrapperComposition({
      runId: 'wrun_wedged_handshake',
      entry,
      params: { gff: FIXTURE_GFF, outdir: 'results' },
      profile: 'docker',
      wrappersRoot,
      agentDir: sb.agentDir,
      launchTimeoutMs: 35,
      target: {
        connection: { host: 'wedged.example.org' },
        workspaceRoot: '/scratch/phi',
        agentDir: sb.agentDir,
        skipPreflight: true,
        connectImpl: () => lateSession.promise as never
      }
    })
    const startedAt = Date.now()
    const wedgedOutcome = await wedgedProc.done
    assert.ok(Date.now() - startedAt < 2000)
    assert.equal(wedgedOutcome.success, false)
    assert.match(wedgedOutcome.output, /remote launch handshake timed out after 35ms/i)
    lateSession.resolve({
      close: async () => {
        lateSessionClosed = true
      }
    })
    await delay(20)
    assert.equal(lateSessionClosed, true)

    // 2. Fast handshake followed by slow watch() exceeding launchTimeoutMs completes cleanly.
    const restore = installSetsidShim(mkdtempSync(join(tmpdir(), 'phi-shim-')))
    const remoteRoot = mkdtempSync(join(tmpdir(), 'phi-remote-root-'))
    const session = createLocalShellSession(remoteRoot)
    const launchedSnapshot = deferred<RemoteJobSnapshot>()
    try {
      sb.holdGate()
      const runningProc = startRemoteWrapperComposition({
        runId: 'wrun_watch_unbounded',
        entry,
        params: { gff: FIXTURE_GFF, outdir: 'results' },
        profile: 'docker',
        wrappersRoot,
        agentDir: sb.agentDir,
        launchTimeoutMs: 5000,
        onSnapshot: (snapshot) => {
          if (snapshot.pid !== undefined) launchedSnapshot.resolve(snapshot)
        },
        target: {
          connection: { host: 'h' },
          workspaceRoot: remoteRoot,
          agentDir: sb.agentDir,
          hpc: { scheduler: 'local', nextflowBin: process.env.NEXTFLOW_BIN },
          connectImpl: async () => session,
          pollIntervalMs: 30,
          skipPreflight: true
        }
      })
      const snap = await launchedSnapshot.promise
      assert.ok(typeof snap.pid === 'number')

      // Even a short launchTimeoutMs test: verify a completed handshake never aborts watch().
      sb.releaseGate()
      const done = await runningProc.done
      assert.equal(done.success, true, done.output)
    } finally {
      sb.releaseGate()
      restore()
      rmSync(remoteRoot, { recursive: true, force: true })
    }
  })
})

test('real startRemoteWrapperComposition disarms short launchTimeoutMs once watch() starts', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const entry = bundledEntry()
    const wrappersRoot = getWrapperTreeDir(sb.agentDir)
    const restore = installSetsidShim(mkdtempSync(join(tmpdir(), 'phi-shim-')))
    const remoteRoot = mkdtempSync(join(tmpdir(), 'phi-remote-root-'))
    const session = createLocalShellSession(remoteRoot)
    const launchedSnapshot = deferred<RemoteJobSnapshot>()
    let finishedEarly = false
    try {
      sb.holdGate()
      // Handshake on local shell finishes well within 2000ms; hold watch() for 250ms past launch
      // with a second short-timeout run to confirm timer does not fire after watch() begins.
      const proc = startRemoteWrapperComposition({
        runId: 'wrun_watch_survives_timer',
        entry,
        params: { gff: FIXTURE_GFF, outdir: 'results' },
        profile: 'docker',
        wrappersRoot,
        agentDir: sb.agentDir,
        launchTimeoutMs: 1500,
        onSnapshot: (snapshot) => {
          if (snapshot.pid !== undefined) launchedSnapshot.resolve(snapshot)
        },
        target: {
          connection: { host: 'h' },
          workspaceRoot: remoteRoot,
          agentDir: sb.agentDir,
          hpc: { scheduler: 'local', nextflowBin: process.env.NEXTFLOW_BIN },
          connectImpl: async () => session,
          pollIntervalMs: 25,
          skipPreflight: true
        }
      })
      void proc.done.then(() => {
        finishedEarly = true
      })
      await launchedSnapshot.promise
      // Wait longer than launchTimeoutMs (1600ms > 1500ms) while job is still running in watch().
      await delay(1600)
      assert.equal(finishedEarly, false, 'watch() must not be cut off by launchTimeoutMs')
      sb.releaseGate()
      const done = await proc.done
      assert.equal(done.success, true, done.output)
    } finally {
      sb.releaseGate()
      restore()
      rmSync(remoteRoot, { recursive: true, force: true })
    }
  })
})

test('precheck.action === reused with missing stored run returns { ok: false } without committing missing run', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    let calls = 0
    const m = createManager(sb, {
      precheckSharedAssets: async () => {
        calls += 1
        if (calls === 1) return { action: 'reused', runId: 'wrun_missing_reused' }
        return { action: 'proceed' }
      }
    })

    const missing = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      originSessionId: 'session-reused-missing',
      requestId: 'req-reused-missing'
    })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /wrun_missing_reused.*no longer available/i)

    // Because missing reused run was NOT committed, retry with the same requestId succeeds cleanly.
    const retried = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      originSessionId: 'session-reused-missing',
      requestId: 'req-reused-missing'
    })
    assert.equal(retried.ok, true, JSON.stringify(retried))
    await m.wait(retried.status.runId, 20_000)
  })
})

test('wrapper_run formats already-terminal replayed runs via formatJobStatus and arms delegation failure guard', async () => {
  const completedStatus: WrapperJobStatus = {
    runId: 'wrun_terminal_done',
    wrapperId: WRAPPER_ID,
    state: 'completed',
    profile: 'docker',
    outDir: '/tmp/out',
    elapsedSeconds: 4,
    exitCode: 0,
    progress: { started: 1, total: 1 },
    logTail: '[SUCCESS]'
  }
  const failedStatus: WrapperJobStatus = {
    runId: 'wrun_terminal_fail',
    wrapperId: 'nf-core/modules/fastqc',
    state: 'failed',
    profile: 'docker',
    outDir: '/tmp/out-fail',
    elapsedSeconds: 2,
    exitCode: 1,
    progress: { started: 1, total: 1 },
    logTail: 'boom'
  }
  let startCount = 0
  const fakeJobs = {
    start: async (input: { id: string }) => {
      startCount += 1
      return {
        ok: true as const,
        status: input.id === WRAPPER_ID ? completedStatus : failedStatus
      }
    },
    status: async () => undefined,
    list: async () => [],
    cancel: async () => ({ ok: false as const, error: 'unused' }),
    wait: async () => undefined
  }
  const runTool = buildWrapperCompositionTools(fakeJobs as never).find(
    (tool) => tool.name === 'wrapper_run'
  )!
  const ctx = { cwd: process.cwd(), recentUserImages: () => [] }

  const completedResult = await runTool.execute('call-done', { id: WRAPPER_ID }, undefined, ctx)
  assert.equal(completedResult.isError, undefined)
  assert.doesNotMatch(textOf(completedResult), /in the background/i)
  assert.doesNotMatch(textOf(completedResult), /wakes the main agent/i)
  assert.match(textOf(completedResult), /wrun_terminal_done/)
  assert.match(textOf(completedResult), /completed/)

  // Failed terminal replay arms guardState so subsequent automatic retry is blocked.
  const failedResult = await runTool.execute(
    'call-fail-1',
    { id: 'nf-core/modules/fastqc' },
    undefined,
    ctx
  )
  assert.doesNotMatch(textOf(failedResult), /in the background/i)
  assert.match(textOf(failedResult), /failed/)
  assert.equal(startCount, 2)

  const blockedRetry = await runTool.execute(
    'call-fail-2',
    { id: 'nf-core/modules/fastqc' },
    undefined,
    ctx
  )
  assert.equal(blockedRetry.isError, true)
  assert.match(textOf(blockedRetry), /already failed in this delegation/)
  assert.equal(startCount, 2)
})

test('remote handshake timeout during handleObserved (readMatchingLaunchMeta) emits no snapshot, no watch(), and no second SSH connect', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const entry = bundledEntry()
    const wrappersRoot = getWrapperTreeDir(sb.agentDir)
    const remoteRoot = mkdtempSync(join(tmpdir(), 'phi-remote-obs-'))
    const baseSession = createLocalShellSession(remoteRoot)
    const runId = 'wrun_obs_timeout'
    const remoteRunDir = `${remoteRoot}/wrappers/runs/${runId}`
    const releaseMetaRead = deferred<void>()
    let connectCalls = 0
    let postMetaExecs = 0
    let metaReadResolved = false
    const snapshots: RemoteJobSnapshot[] = []
    try {
      // Seed an already-started remote claim + receipt + launch-meta so observeRemoteLaunch returns 'started'.
      await baseSession.mkdirp(remoteRunDir)
      await baseSession.writeTextFile(
        `${remoteRunDir}/launch.claim.json`,
        JSON.stringify({ runId, claimedAt: '2026-01-01T00:00:00.000Z' })
      )
      await baseSession.writeTextFile(`${remoteRunDir}/nextflow.pid`, String(process.pid))
      const expectedOutDir = `${remoteRunDir}/out`
      await baseSession.writeTextFile(
        `${remoteRunDir}/launch-meta.json`,
        JSON.stringify({
          runId,
          wrapperId: entry.manifest.id,
          profile: 'docker',
          componentDir: `${remoteRoot}/comp`,
          params: { gff: FIXTURE_GFF, outdir: expectedOutDir },
          launchKind: 'detached'
        })
      )

      const wrappedSession = {
        ...baseSession,
        readTextFile: async (path: string) => {
          if (path.endsWith('/launch-meta.json')) {
            await releaseMetaRead.promise
            const content = await baseSession.readTextFile(path)
            metaReadResolved = true
            return content
          }
          return baseSession.readTextFile(path)
        },
        exec: async (command: string, opts?: Parameters<typeof baseSession.exec>[1]) => {
          if (metaReadResolved) postMetaExecs += 1
          return baseSession.exec(command, opts)
        }
      }

      const proc = startRemoteWrapperComposition({
        runId,
        entry,
        params: { gff: FIXTURE_GFF, outdir: 'results' },
        profile: 'docker',
        wrappersRoot,
        agentDir: sb.agentDir,
        launchTimeoutMs: 40,
        onSnapshot: (snap) => snapshots.push(snap),
        target: {
          connection: { host: 'h' },
          workspaceRoot: remoteRoot,
          agentDir: sb.agentDir,
          hpc: { scheduler: 'local', nextflowBin: process.env.NEXTFLOW_BIN },
          connectImpl: async () => {
            connectCalls += 1
            return wrappedSession
          },
          pollIntervalMs: 20,
          skipPreflight: true
        }
      })

      const outcome = await proc.done
      assert.equal(outcome.success, false)
      assert.match(outcome.output, /remote launch handshake timed out after 40ms/i)

      // Now let the stalled launch-meta.json read finish — must NOT emit snapshot, watch(), or reconnect.
      releaseMetaRead.resolve()
      await delay(50)
      assert.equal(snapshots.length, 0)
      assert.equal(connectCalls, 1)
      assert.equal(postMetaExecs, 0)
    } finally {
      rmSync(remoteRoot, { recursive: true, force: true })
    }
  })
})

test('remote handshake timeout during stageImagesForRun suppresses warning, launchUnknown snapshot, and controller.start', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const entry = bundledEntry()
    const wrappersRoot = getWrapperTreeDir(sb.agentDir)
    const remoteRoot = mkdtempSync(join(tmpdir(), 'phi-remote-stage-'))
    const baseSession = createLocalShellSession(remoteRoot)
    const runId = 'wrun_stage_timeout'
    const output: string[] = []
    const snapshots: RemoteJobSnapshot[] = []
    let connectCalls = 0
    try {
      const proc = startRemoteWrapperComposition({
        runId,
        entry,
        params: { gff: FIXTURE_GFF, outdir: 'results' },
        profile: 'singularity',
        wrappersRoot,
        agentDir: sb.agentDir,
        launchTimeoutMs: 40,
        onOutput: (chunk) => output.push(chunk),
        onSnapshot: (snap) => snapshots.push(snap),
        target: {
          connection: { host: 'h' },
          workspaceRoot: remoteRoot,
          agentDir: sb.agentDir,
          hpc: {
            scheduler: 'local',
            nextflowBin: process.env.NEXTFLOW_BIN,
            singularityCacheDir: `${remoteRoot}/cache`
          },
          connectImpl: async () => {
            connectCalls += 1
            return baseSession
          },
          stageImagesImpl: async (_session, stageOpts) => {
            await new Promise<void>((resolve) => {
              if (stageOpts.signal?.aborted) resolve()
              else stageOpts.signal?.addEventListener('abort', () => resolve(), { once: true })
            })
            throw new Error('image staging aborted by handshake timeout')
          },
          skipPreflight: true
        }
      })

      const outcome = await proc.done
      await delay(30)
      assert.equal(outcome.success, false)
      assert.match(outcome.output, /remote launch handshake timed out after 40ms/i)
      assert.doesNotMatch(output.join(''), /警告：检查镜像缓存/)
      assert.equal(snapshots.length, 0)
      assert.equal(existsSync(join(remoteRoot, 'wrappers', 'runs', runId, 'launch.sh')), false)
      assert.equal(connectCalls, 1)
    } finally {
      rmSync(remoteRoot, { recursive: true, force: true })
    }
  })
})

test('remote handshake timeout before controller.start (beforeStart) aborts launch without entering recover()', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const entry = bundledEntry()
    const wrappersRoot = getWrapperTreeDir(sb.agentDir)
    const remoteRoot = mkdtempSync(join(tmpdir(), 'phi-remote-beforestart-'))
    const baseSession = createLocalShellSession(remoteRoot)
    const runId = 'wrun_beforestart_timeout'
    const releaseLaunchShWrite = deferred<void>()
    let connectCalls = 0
    try {
      const wrappedSession = {
        ...baseSession,
        writeTextFile: async (path: string, content: string) => {
          if (path.endsWith('/launch.sh')) {
            await releaseLaunchShWrite.promise
          }
          return baseSession.writeTextFile(path, content)
        }
      }
      const proc = startRemoteWrapperComposition({
        runId,
        entry,
        params: { gff: FIXTURE_GFF, outdir: 'results' },
        profile: 'docker',
        wrappersRoot,
        agentDir: sb.agentDir,
        launchTimeoutMs: 45,
        target: {
          connection: { host: 'h' },
          workspaceRoot: remoteRoot,
          agentDir: sb.agentDir,
          hpc: { scheduler: 'local', nextflowBin: process.env.NEXTFLOW_BIN },
          connectImpl: async () => {
            connectCalls += 1
            return wrappedSession
          },
          skipPreflight: true
        }
      })

      const outcome = await proc.done
      assert.equal(outcome.success, false)
      assert.match(outcome.output, /remote launch handshake timed out after 45ms/i)

      releaseLaunchShWrite.resolve()
      await delay(40)
      // Must NOT have started nextflow or opened a recovery SSH connection.
      assert.equal(existsSync(join(remoteRoot, 'wrappers', 'runs', runId, 'nextflow.pid')), false)
      assert.equal(connectCalls, 1)
    } finally {
      rmSync(remoteRoot, { recursive: true, force: true })
    }
  })
})

test('pre-aborted scope.signal in wrapperJobHostHandlers wrapperJob.start tags error as pre-commit abort and allows retry', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = createManager(sb)
    const abortedController = new AbortController()
    abortedController.abort(new Error('session scope disconnected'))

    let activeSignal: AbortSignal = abortedController.signal
    const handlers = wrapperJobHostHandlers(m, {
      scopeFor: () => ({
        executionHost: 'local',
        originSessionId: 'session-scope-abort',
        signal: activeSignal,
        ownsRun: () => true
      })
    })

    let caught: unknown
    try {
      await handlers['wrapperJob.start']({
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
        profile: 'docker',
        requestId: 'req-scope-abort'
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof Error)
    assert.match(caught.message, /session scope disconnected/)
    assert.equal(isPreCommitAbortError(caught), true)
    assert.equal((caught as { isPreCommitAbort?: unknown }).isPreCommitAbort, true)
    assert.equal((caught as { preCommitAbort?: unknown }).preCommitAbort, true)
    assert.deepEqual(listWrapperRuns(sb.agentDir), [])

    // Retry with an active scope and the exact same requestId succeeds cleanly.
    activeSignal = new AbortController().signal
    const retried = (await handlers['wrapperJob.start']({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      requestId: 'req-scope-abort'
    })) as { ok: true; status: WrapperJobStatus }
    assert.equal(retried.ok, true, JSON.stringify(retried))
    assert.equal(listWrapperRuns(sb.agentDir).length, 1)
    await m.wait(retried.status.runId, 20_000)
  })
})
