import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  encodeFrame,
  parseFrame,
  type HostRequestFrame,
  type HostResponseFrame,
  type JsonValue,
  type KernelHostCapabilityName
} from '../src/shared/kernel-protocol'
import { parseNotebook } from '../src/shared/notebookDocument'
import { AppKernelDesktopServices } from '../src/main/agent/app-kernel-desktop-services'
import { HostServiceRegistry } from '../src/main/agent/engine/host-service-registry'
import {
  KernelProtocolClient,
  type KernelClientTransport
} from '../src/main/agent/engine/kernel-client'
import {
  DuplicateHostRequestError,
  createHostRequestLedger
} from '../src/main/agent/engine/kernel-host/host-request-ledger'
import { describeEnvironment, validateSkill } from '../src/main/agent/content'
import { createSkillHost } from '../src/main/agent/content/skill-host'
import { currentPlatform } from '../src/main/agent/envs'
import {
  buildNotebookCustomTools,
  type NotebookToolDispatchControl,
  type NotebookToolRequest
} from '../src/main/agent/notebook/notebook-tools'
import { buildSessionNotebookTools } from '../src/main/agent/engine/in-process/session-notebook-tools'
import {
  AnalysisNotebookToolExecutor,
  type NotebookDraftChange
} from '../src/main/agent/notebook/notebook-tool-executor'
import type { AnalysisNotebookFile } from '../src/main/agent/notebook/analysis-notebook-files'
import type { NotebookWorkspace } from '../src/main/agent/notebook/notebook-workspace'
import { RemoteRuntimeController } from '../src/main/agent/remote-runtime/controller'
import { RemoteEnvironmentService } from '../src/main/agent/remote-runtime/environment-service'
import {
  RemoteSkillPhaseTimeoutError,
  RemoteSkillService
} from '../src/main/agent/remote-runtime/skill-service'
import type {
  RemoteRuntimeWorkspace,
  RemoteSkillSource
} from '../src/main/agent/remote-runtime/types'
import { copyMinimal, installReady, shell } from './helpers/fakeEnvironment'

class MockKernelTransport implements KernelClientTransport {
  private readonly lineListeners = new Set<(line: string) => void>()
  private readonly closeListeners = new Set<() => void>()
  private readonly responseWaiters = new Map<string, (frame: HostResponseFrame) => void>()
  private closed = false

  send(line: string): void {
    if (this.closed) return
    const frame = parseFrame(line)
    if ('kind' in frame && frame.kind === 'host.response') {
      const waiter = this.responseWaiters.get(frame.id)
      if (waiter) {
        this.responseWaiters.delete(frame.id)
        waiter(frame)
      }
    }
  }

  onLine(callback: (line: string) => void): void {
    this.lineListeners.add(callback)
  }

  onClose(callback: () => void): void {
    this.closeListeners.add(callback)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const listener of this.closeListeners) listener()
  }

  dispatchHostRequest(frame: HostRequestFrame): Promise<HostResponseFrame> {
    return new Promise<HostResponseFrame>((resolve) => {
      this.responseWaiters.set(frame.id, resolve)
      const encoded = encodeFrame(frame)
      for (const listener of this.lineListeners) listener(encoded)
    })
  }

  sendHostRequestFireAndForget(frame: HostRequestFrame): void {
    const encoded = encodeFrame(frame)
    for (const listener of this.lineListeners) listener(encoded)
  }
}

function createConnectedDesktopHarness(): {
  services: HostServiceRegistry
  desktopServices: AppKernelDesktopServices
  connectClient: () => {
    client: KernelProtocolClient
    transport: MockKernelTransport
    cleanup: () => void
  }
} {
  const services = new HostServiceRegistry()
  const bridge = {
    hostServices: services,
    request: async () => ({})
  }
  const desktopServices = new AppKernelDesktopServices({}, bridge as never)

  const resolveSession = (
    kernelSessionId: string
  ):
    | {
        logicalSessionId: string
        params: {
          cwd: string
          agentDir: string
          sessionId: string
          enableToolApproval: boolean
          sessionManager: { kind: 'memory'; cwd: string }
        }
      }
    | undefined => {
    if (kernelSessionId !== 'kernel-sess-1' && kernelSessionId !== 'kernel-sess-2') {
      return undefined
    }
    return {
      logicalSessionId: `logical-${kernelSessionId}`,
      params: {
        cwd: `/tmp/${kernelSessionId}`,
        agentDir: '/tmp/agent',
        sessionId: kernelSessionId,
        enableToolApproval: false,
        sessionManager: { kind: 'memory' as const, cwd: `/tmp/${kernelSessionId}` }
      }
    }
  }

  return {
    services,
    desktopServices,
    connectClient: () => {
      const transport = new MockKernelTransport()
      const client = new KernelProtocolClient(transport)
      const cleanup = desktopServices.configureClient(client as never, {
        resolveSession: resolveSession as never,
        snapshotSession: () => undefined
      })
      return { client, transport, cleanup }
    }
  }
}

function hostFrame(
  id: string,
  capability: KernelHostCapabilityName,
  params: JsonValue,
  sessionId = 'kernel-sess-1'
): HostRequestFrame {
  return {
    kind: 'host.request',
    id,
    capability,
    params,
    sessionId,
    runId: 'run-1'
  }
}

// ============================================================================
// 1. HostRequestLedger State Machine Unit Tests
// ============================================================================

test('HostRequestLedger: pre-aborted entry throws AbortError with zero execution and zero state', async () => {
  const ledger = createHostRequestLedger()
  const controller = new AbortController()
  controller.abort(new Error('cancelled before dispatch'))
  let executions = 0

  await assert.rejects(
    () =>
      ledger.execute({
        sessionId: 's1',
        capability: 'skills.run',
        requestId: 'req-pre-aborted',
        signal: controller.signal,
        execute: async () => {
          executions += 1
          return { ok: true }
        }
      }),
    (error: unknown) => error instanceof Error && error.name === 'AbortError'
  )
  assert.equal(executions, 0)
  assert.equal(ledger.size(), 0)

  // Clean follow-up with same requestId runs normally because nothing polluted the ledger.
  const result = await ledger.execute({
    sessionId: 's1',
    capability: 'skills.run',
    requestId: 'req-pre-aborted',
    execute: async () => {
      executions += 1
      return { ok: true }
    }
  })
  assert.deepEqual(result, { ok: true })
  assert.equal(executions, 1)
  assert.equal(ledger.size(), 1)
})

test('HostRequestLedger: in-flight duplicate is rejected with DUPLICATE_REQUEST and never double-executes', async () => {
  const ledger = createHostRequestLedger()
  let executions = 0
  let finishFirst!: (value: { count: number }) => void
  const firstPromise = ledger.execute({
    sessionId: 's1',
    capability: 'skills.run',
    requestId: 'req-inflight',
    execute: () => {
      executions += 1
      return new Promise<{ count: number }>((resolve) => {
        finishFirst = resolve
      })
    }
  })

  assert.equal(executions, 1)
  await assert.rejects(
    () =>
      ledger.execute({
        sessionId: 's1',
        capability: 'skills.run',
        requestId: 'req-inflight',
        execute: async () => {
          executions += 1
          return { count: 2 }
        }
      }),
    (error: unknown) =>
      error instanceof DuplicateHostRequestError &&
      error.code === 'DUPLICATE_REQUEST' &&
      error.reason === 'host_request_already_in_flight' &&
      error.capability === 'skills.run' &&
      error.requestId === 'req-inflight'
  )
  assert.equal(executions, 1)

  finishFirst({ count: 1 })
  assert.deepEqual(await firstPromise, { count: 1 })
  assert.equal(executions, 1)
})

test('HostRequestLedger: post-completion abort still stores settled_ok and returns fresh clones on replay', async () => {
  const ledger = createHostRequestLedger()
  const controller = new AbortController()
  let executions = 0

  const first = await ledger.execute({
    sessionId: 's1',
    capability: 'notebookTool.execute',
    requestId: 'req-post-complete',
    signal: controller.signal,
    execute: async () => {
      executions += 1
      const output = { kind: 'notebook_created', nested: { cells: [1] } }
      // Simulate transport disconnect flipping signal right as execution completes.
      controller.abort(new Error('socket closed after commit'))
      return output
    }
  })
  assert.equal(executions, 1)
  first.nested.cells.push(999)

  const replay = await ledger.execute({
    sessionId: 's1',
    capability: 'notebookTool.execute',
    requestId: 'req-post-complete',
    execute: async () => {
      executions += 1
      return { kind: 'should_not_run', nested: { cells: [2] } }
    }
  })
  assert.equal(executions, 1)
  assert.deepEqual(replay, { kind: 'notebook_created', nested: { cells: [1] } })
})

test('HostRequestLedger: post-dispatch failure fails closed unless explicitly marked pre-commit abort', async () => {
  const ledger = createHostRequestLedger()
  let executions = 0

  await assert.rejects(
    () =>
      ledger.execute({
        sessionId: 's1',
        capability: 'wrapperJob.start',
        requestId: 'req-fail-closed',
        execute: async () => {
          executions += 1
          throw new Error('aborted after dispatch')
        }
      }),
    /aborted after dispatch/
  )
  assert.equal(executions, 1)

  await assert.rejects(
    () =>
      ledger.execute({
        sessionId: 's1',
        capability: 'wrapperJob.start',
        requestId: 'req-fail-closed',
        execute: async () => {
          executions += 1
          return { ok: true }
        }
      }),
    (error: unknown) =>
      error instanceof DuplicateHostRequestError &&
      error.code === 'DUPLICATE_REQUEST' &&
      error.reason === 'host_request_already_attempted'
  )
  assert.equal(executions, 1)

  // Explicit pre-commit abort removes entry so a retry can proceed cleanly.
  let preCommitAttempts = 0
  await assert.rejects(
    () =>
      ledger.execute({
        sessionId: 's1',
        capability: 'wrapperJob.start',
        requestId: 'req-pre-commit',
        isPreCommitAbort: (err) =>
          Boolean(
            err && typeof err === 'object' && (err as { preCommitAbort?: boolean }).preCommitAbort
          ),
        execute: async () => {
          preCommitAttempts += 1
          throw Object.assign(new Error('stopped before commit'), { preCommitAbort: true })
        }
      }),
    /stopped before commit/
  )
  assert.equal(preCommitAttempts, 1)

  const retried = await ledger.execute({
    sessionId: 's1',
    capability: 'wrapperJob.start',
    requestId: 'req-pre-commit',
    execute: async () => {
      preCommitAttempts += 1
      return { ok: true, attempt: preCommitAttempts }
    }
  })
  assert.deepEqual(retried, { ok: true, attempt: 2 })
})

test('HostRequestLedger: enforces bounded LRU eviction across entries and scopes, and clearSession cleans up', async () => {
  const ledger = createHostRequestLedger({ maxScopes: 2, maxEntriesPerScope: 2 })
  let calls = 0

  await ledger.execute({
    sessionId: 's1',
    capability: 'skills.run',
    requestId: 'r1',
    execute: async () => ({ n: ++calls })
  })
  await ledger.execute({
    sessionId: 's1',
    capability: 'skills.run',
    requestId: 'r2',
    execute: async () => ({ n: ++calls })
  })
  // Touch r1 via replay so r2 becomes the least-recently-used entry.
  assert.deepEqual(
    await ledger.execute({
      sessionId: 's1',
      capability: 'skills.run',
      requestId: 'r1',
      execute: async () => ({ n: ++calls })
    }),
    { n: 1 }
  )
  // Inserting r3 evicts r2, keeping r1 and r3.
  await ledger.execute({
    sessionId: 's1',
    capability: 'skills.run',
    requestId: 'r3',
    execute: async () => ({ n: ++calls })
  })
  assert.equal(ledger.size(), 2)
  // r1 is still cached:
  assert.deepEqual(
    await ledger.execute({
      sessionId: 's1',
      capability: 'skills.run',
      requestId: 'r1',
      execute: async () => ({ n: ++calls })
    }),
    { n: 1 }
  )
  // Adding scopes s2 and s3 evicts the oldest scope (s2 after s1 was touched above? No: s1 was touched,
  // then s2 added -> [s1, s2], then s3 added -> evicts s1 -> [s2, s3]).
  await ledger.execute({
    sessionId: 's2',
    capability: 'skills.run',
    requestId: 'x1',
    execute: async () => ({ n: ++calls })
  })
  await ledger.execute({
    sessionId: 's3',
    capability: 'skills.run',
    requestId: 'y1',
    execute: async () => ({ n: ++calls })
  })
  assert.equal(ledger.size(), 2)

  // clearSession removes only s2, and an in-flight call on a cleared session does not repopulate it.
  let finishDisposed!: (value: { done: boolean }) => void
  const inflight = ledger.execute({
    sessionId: 's2',
    capability: 'skills.run',
    requestId: 'x-inflight',
    execute: () =>
      new Promise<{ done: boolean }>((resolve) => {
        finishDisposed = resolve
      })
  })
  ledger.clearSession('s2')
  assert.equal(ledger.size(), 1)
  finishDisposed({ done: true })
  assert.deepEqual(await inflight, { done: true })
  assert.equal(ledger.size(), 1)

  ledger.clear()
  assert.equal(ledger.size(), 0)
})

// ============================================================================
// 2. Cross-Connection AppKernelDesktopServices + Two Sequential Clients
// ============================================================================

test('AppKernelDesktopServices: skills.run and skills.scriptTool deduplicate across reconnect and reject in-flight duplicates', async () => {
  const { services, desktopServices, connectClient } = createConnectedDesktopHarness()
  let runCalls = 0
  let scriptToolCalls = 0
  let releaseInFlight!: (value: unknown) => void
  let notifyInFlightStarted!: () => void
  const inFlightStarted = new Promise<void>((resolve) => {
    notifyInFlightStarted = resolve
  })

  services.register('skills.run', (params) => {
    const req = params as { requestId: string }
    runCalls += 1
    if (req.requestId === 'skill-inflight') {
      notifyInFlightStarted()
      return new Promise((resolve) => {
        releaseInFlight = resolve
      })
    }
    return {
      envId: 'env-1',
      resolvedCommand: '/bin/python echo.py',
      exitCode: 0,
      stdout: `run-${runCalls}`,
      stderr: '',
      truncated: { stdout: false, stderr: false },
      durationMs: 5,
      warnings: []
    }
  })
  services.register('skills.scriptTool', () => {
    scriptToolCalls += 1
    return {
      ok: true,
      output: { invocation: scriptToolCalls },
      envId: 'env-1',
      warnings: []
    }
  })
  services.register('skills.cancel', () => null)

  // Client 1 executes skills.run and skills.scriptTool, then disconnects.
  const conn1 = connectClient()
  const runRes1 = await conn1.transport.dispatchHostRequest(
    hostFrame('f-run-1', 'skills.run', {
      requestId: 'skill-req-1',
      cwd: '/tmp/kernel-sess-1',
      skill: 'echo',
      script: 'echo.py'
    })
  )
  assert.equal(runRes1.ok, true)
  assert.equal(runCalls, 1)

  const toolRes1 = await conn1.transport.dispatchHostRequest(
    hostFrame('f-tool-1', 'skills.scriptTool', {
      requestId: 'tool-req-1',
      cwd: '/tmp/kernel-sess-1',
      tool: 'echo_run',
      args: { message: 'hello' }
    })
  )
  assert.equal(toolRes1.ok, true)
  assert.equal(scriptToolCalls, 1)

  // Start an in-flight skills.run on client 1 while connecting client 2.
  conn1.transport.sendHostRequestFireAndForget(
    hostFrame('f-run-inflight-1', 'skills.run', {
      requestId: 'skill-inflight',
      cwd: '/tmp/kernel-sess-1',
      skill: 'echo',
      script: 'slow.py'
    })
  )
  await inFlightStarted
  assert.equal(runCalls, 2)

  // Client 2 connects on the SAME AppKernelDesktopServices (simulating reconnect/takeover).
  const conn2 = connectClient()

  // Duplicate in-flight on client 2 is rejected with DUPLICATE_REQUEST.
  const dupRes = await conn2.transport.dispatchHostRequest(
    hostFrame('f-run-inflight-2', 'skills.run', {
      requestId: 'skill-inflight',
      cwd: '/tmp/kernel-sess-1',
      skill: 'echo',
      script: 'slow.py'
    })
  )
  assert.equal(dupRes.ok, false)
  if (!dupRes.ok) {
    assert.equal(dupRes.error.code, 'DUPLICATE_REQUEST')
    assert.deepEqual(dupRes.error.detail, {
      reason: 'host_request_already_in_flight',
      capability: 'skills.run',
      requestId: 'skill-inflight'
    })
  }
  assert.equal(runCalls, 2)

  // Finish the in-flight request and close client 1.
  releaseInFlight({
    envId: 'env-1',
    resolvedCommand: '/bin/python slow.py',
    exitCode: 0,
    stdout: 'finished-inflight',
    stderr: '',
    truncated: { stdout: false, stderr: false },
    durationMs: 10,
    warnings: []
  })
  await conn1.client.close()
  conn1.cleanup()

  // Replay completed skills.run and skills.scriptTool on client 2: 0 duplicate executions!
  const runRes2 = await conn2.transport.dispatchHostRequest(
    hostFrame('f-run-2', 'skills.run', {
      requestId: 'skill-req-1',
      cwd: '/tmp/kernel-sess-1',
      skill: 'echo',
      script: 'echo.py'
    })
  )
  assert.equal(runRes2.ok, true)
  if (runRes1.ok && runRes2.ok) {
    assert.deepEqual(runRes2.result, runRes1.result)
  }
  assert.equal(runCalls, 2)

  const toolRes2 = await conn2.transport.dispatchHostRequest(
    hostFrame('f-tool-2', 'skills.scriptTool', {
      requestId: 'tool-req-1',
      cwd: '/tmp/kernel-sess-1',
      tool: 'echo_run',
      args: { message: 'hello' }
    })
  )
  assert.equal(toolRes2.ok, true)
  if (toolRes1.ok && toolRes2.ok) {
    assert.deepEqual(toolRes2.result, toolRes1.result)
  }
  assert.equal(scriptToolCalls, 1)

  await conn2.client.close()
  conn2.cleanup()
  await desktopServices.close()
})

test('AppKernelDesktopServices: notebookTool.execute deduplicates mutating actions across reconnect (requestId & frameId) while leaving reads uncached', async () => {
  const { services, desktopServices, connectClient } = createConnectedDesktopHarness()
  const counts = new Map<string, number>()

  services.register('notebookTool.execute', (params) => {
    const req = params as { action: string; requestId?: string }
    const next = (counts.get(req.action) ?? 0) + 1
    counts.set(req.action, next)
    return { kind: `notebook_${req.action}`, callNumber: next, summary: `${req.action}#${next}` }
  })

  const conn1 = connectClient()

  // Mutating actions with explicit requestId:
  for (const action of ['create', 'insert_cell', 'save', 'run_cell', 'exec', 'run_all'] as const) {
    const res1 = await conn1.transport.dispatchHostRequest(
      hostFrame(`f-${action}-1`, 'notebookTool.execute', {
        action,
        cwd: '/tmp/kernel-sess-1',
        params: { path: 'a.ipynb' },
        requestId: `nb-req-${action}`
      })
    )
    assert.equal(res1.ok, true)
  }

  // Mutating action WITHOUT requestId -> falls back to frameId:
  const frameFallback1 = await conn1.transport.dispatchHostRequest(
    hostFrame('frame-nb-update-1', 'notebookTool.execute', {
      action: 'update_cell',
      cwd: '/tmp/kernel-sess-1',
      params: { path: 'a.ipynb', cellId: 'c1', source: 'x = 1' }
    })
  )
  assert.equal(frameFallback1.ok, true)

  // Read-only actions:
  const list1 = await conn1.transport.dispatchHostRequest(
    hostFrame('frame-nb-list', 'notebookTool.execute', {
      action: 'list',
      cwd: '/tmp/kernel-sess-1',
      params: {},
      requestId: 'nb-req-list'
    })
  )
  const read1 = await conn1.transport.dispatchHostRequest(
    hostFrame('frame-nb-read', 'notebookTool.execute', {
      action: 'read',
      cwd: '/tmp/kernel-sess-1',
      params: { path: 'a.ipynb' },
      requestId: 'nb-req-read'
    })
  )
  assert.equal(list1.ok, true)
  assert.equal(read1.ok, true)

  // Disconnect client 1 and reconnect client 2 on the same AppKernelDesktopServices.
  await conn1.client.close()
  conn1.cleanup()
  const conn2 = connectClient()

  // Replaying mutating actions on client 2 returns cached results with zero extra executions.
  for (const action of ['create', 'insert_cell', 'save', 'run_cell', 'exec', 'run_all'] as const) {
    const res2 = await conn2.transport.dispatchHostRequest(
      hostFrame(`f-${action}-2`, 'notebookTool.execute', {
        action,
        cwd: '/tmp/kernel-sess-1',
        params: { path: 'a.ipynb' },
        requestId: `nb-req-${action}`
      })
    )
    assert.equal(res2.ok, true)
    if (res2.ok) {
      assert.deepEqual(res2.result, {
        kind: `notebook_${action}`,
        callNumber: 1,
        summary: `${action}#1`
      })
    }
    assert.equal(counts.get(action), 1)
  }

  // Replaying update_cell with same frameId (no requestId) also deduplicates!
  const frameFallback2 = await conn2.transport.dispatchHostRequest(
    hostFrame('frame-nb-update-1', 'notebookTool.execute', {
      action: 'update_cell',
      cwd: '/tmp/kernel-sess-1',
      params: { path: 'a.ipynb', cellId: 'c1', source: 'x = 1' }
    })
  )
  assert.equal(frameFallback2.ok, true)
  assert.equal(counts.get('update_cell'), 1)

  // Replaying read-only list and read executes fresh reads (NOT stale-cached!).
  const list2 = await conn2.transport.dispatchHostRequest(
    hostFrame('frame-nb-list', 'notebookTool.execute', {
      action: 'list',
      cwd: '/tmp/kernel-sess-1',
      params: {},
      requestId: 'nb-req-list'
    })
  )
  const read2 = await conn2.transport.dispatchHostRequest(
    hostFrame('frame-nb-read', 'notebookTool.execute', {
      action: 'read',
      cwd: '/tmp/kernel-sess-1',
      params: { path: 'a.ipynb' },
      requestId: 'nb-req-read'
    })
  )
  assert.equal(list2.ok, true)
  assert.equal(read2.ok, true)
  assert.equal(counts.get('list'), 2)
  assert.equal(counts.get('read'), 2)
  if (list2.ok) assert.equal((list2.result as { callNumber: number }).callNumber, 2)
  if (read2.ok) assert.equal((read2.result as { callNumber: number }).callNumber, 2)

  // Disposing the session clears its ledger entries.
  await desktopServices.disposeSession('kernel-sess-1')
  const createAfterDispose = await conn2.transport.dispatchHostRequest(
    hostFrame('f-create-after-dispose', 'notebookTool.execute', {
      action: 'create',
      cwd: '/tmp/kernel-sess-1',
      params: { path: 'a.ipynb' },
      requestId: 'nb-req-create'
    })
  )
  assert.equal(createAfterDispose.ok, true)
  assert.equal(counts.get('create'), 2)

  await conn2.client.close()
  conn2.cleanup()
  await desktopServices.close()
})

test('AppKernelDesktopServices: wrapperJob.start reconciles committed runId with live wrapperJob.status across reconnect', async () => {
  const { services, desktopServices, connectClient } = createConnectedDesktopHarness()
  let startCount = 0
  let statusCount = 0
  const forwardedRequestIds: Array<string | undefined> = []
  let liveState = 'running'
  let failStatus = false

  services.register('wrapperJob.start', (params) => {
    const req = params as { requestId?: string; id: string }
    startCount += 1
    forwardedRequestIds.push(req.requestId)
    return {
      ok: true,
      status: {
        runId: `run_${startCount}`,
        wrapperId: req.id,
        state: 'running'
      }
    }
  })
  services.register('wrapperJob.status', (params) => {
    const req = params as { runId: string }
    statusCount += 1
    if (failStatus) throw new Error('temporary status lookup failure')
    return {
      runId: req.runId,
      wrapperId: 'nf-core/modules/fastqc',
      state: liveState
    }
  })

  const conn1 = connectClient()
  const start1 = await conn1.transport.dispatchHostRequest(
    hostFrame('f-wrap-1', 'wrapperJob.start', {
      id: 'nf-core/modules/fastqc',
      overrides: {},
      requestId: 'wrap-req-1'
    })
  )
  assert.equal(start1.ok, true)
  assert.equal(startCount, 1)
  assert.deepEqual(forwardedRequestIds, ['wrap-req-1'])

  await conn1.client.close()
  conn1.cleanup()

  // Job progressed to completed before client 2 replays wrap-req-1.
  liveState = 'completed'
  const conn2 = connectClient()
  const start2 = await conn2.transport.dispatchHostRequest(
    hostFrame('f-wrap-2', 'wrapperJob.start', {
      id: 'nf-core/modules/fastqc',
      overrides: {},
      requestId: 'wrap-req-1'
    })
  )
  assert.equal(start2.ok, true)
  assert.equal(startCount, 1)
  assert.equal(statusCount, 1)
  if (start2.ok) {
    assert.deepEqual(start2.result, {
      ok: true,
      status: {
        runId: 'run_1',
        wrapperId: 'nf-core/modules/fastqc',
        state: 'completed'
      }
    })
  }

  // If live status refresh fails, reconciliation falls back gracefully to the cached start result.
  failStatus = true
  const start3 = await conn2.transport.dispatchHostRequest(
    hostFrame('f-wrap-3', 'wrapperJob.start', {
      id: 'nf-core/modules/fastqc',
      overrides: {},
      requestId: 'wrap-req-1'
    })
  )
  assert.equal(start3.ok, true)
  assert.equal(startCount, 1)
  if (start3.ok) {
    assert.deepEqual(start3.result, {
      ok: true,
      status: {
        runId: 'run_1',
        wrapperId: 'nf-core/modules/fastqc',
        state: 'running'
      }
    })
  }

  // FrameId fallback is also forwarded as requestId to wrapperJob.start when params.requestId is omitted.
  const startFrameFallback = await conn2.transport.dispatchHostRequest(
    hostFrame('frame-wrap-fallback', 'wrapperJob.start', {
      id: 'nf-core/modules/fastqc',
      overrides: {}
    })
  )
  assert.equal(startFrameFallback.ok, true)
  assert.equal(startCount, 2)
  assert.equal(forwardedRequestIds[1], 'frame-wrap-fallback')

  await conn2.client.close()
  conn2.cleanup()
  await desktopServices.close()
})

// ============================================================================
// 3. Bounded Machine-Phase Timeouts vs Unbounded Human Prompts
// ============================================================================

test('AnalysisNotebookToolExecutor: non-run_cell machine actions time out and honor abort while run_cell human approval stays unbounded', async () => {
  const projectCwd = '/tmp/notebook-phases-project'
  const doc = parseNotebook({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {},
    cells: [
      {
        id: 'cell-1',
        cell_type: 'code',
        source: ['print(1)'],
        metadata: {},
        outputs: [],
        execution_count: null
      }
    ]
  })
  const notebookFile: AnalysisNotebookFile = {
    path: `${projectCwd}/analysis.ipynb`,
    relativePath: 'analysis.ipynb',
    document: doc,
    savedRevision: doc.revision
  }

  let hangList = true
  let approvalCompleted = false
  let executeCellCalls = 0
  const fakeWorkspace: NotebookWorkspace = {
    list: () =>
      hangList
        ? new Promise(() => undefined)
        : Promise.resolve({ notebooks: [], truncated: false }),
    create: async () => notebookFile,
    open: async () => notebookFile,
    save: async () => notebookFile
  }

  let sessionReady = false
  const fakeRegistry = {
    executionTarget: () =>
      sessionReady
        ? {
            connection: { baseUrl: 'http://127.0.0.1:8888', token: 'tok' },
            sessionId: 'j-sess-1',
            kernelId: 'j-kern-1',
            kernelName: 'python3'
          }
        : undefined,
    ensureSession: async () =>
      sessionReady
        ? {
            state: 'idle' as const,
            kernelName: 'python3',
            kernelDisplayName: 'Python 3',
            message: 'ready'
          }
        : { state: 'disconnected' as const, message: 'not ready' },
    consumeStartingExecution: () => false,
    updateSessionState: () => ({ state: 'idle' as const }),
    interruptExecutionTarget: async () => undefined
  }
  const fakeNotebookExecutor = {
    isExecuting: () => false,
    executeCell: async () => {
      executeCellCalls += 1
      return {
        state: 'ok' as const,
        executionCount: 1,
        outputs: [{ outputType: 'stream' as const, name: 'stdout', text: '1\n' }],
        startedAt: '2026-01-01T00:00:00.000Z',
        completedAt: '2026-01-01T00:00:00.050Z'
      }
    }
  }

  const executor = new AnalysisNotebookToolExecutor({
    resolveWorkspaceByCwd: () => ({ workingDirectory: projectCwd }),
    resolveNotebookWorkspaceByCwd: () => fakeWorkspace,
    resolveKernelsByCwd: () => ({ kernels: [], defaultKernelName: 'python3' }) as never,
    ensureJupyterServerReady: async () => {
      // Human approval/build wait exceeds machineActionTimeoutMs (40ms): must NOT be cut off!
      await new Promise<void>((resolve) => setTimeout(resolve, 90))
      approvalCompleted = true
      sessionReady = true
    },
    notebookSessionRegistry: fakeRegistry as never,
    notebookExecutor: fakeNotebookExecutor as never,
    machineActionTimeoutMs: 40
  })

  // 1. Non-run_cell machine action times out cleanly at 40ms.
  await assert.rejects(
    () => executor.execute({ action: 'list', cwd: projectCwd, params: {} }),
    /Notebook action 'list' timed out after 40ms/
  )

  // 2. Non-run_cell machine action honors control.signal abort with zero leaked listeners.
  const abortController = new AbortController()
  const aborting = executor.execute(
    { action: 'list', cwd: projectCwd, params: {} },
    { signal: abortController.signal }
  )
  setTimeout(() => abortController.abort(new Error('user aborted list')), 10)
  await assert.rejects(aborting, /user aborted list/)
  assert.equal(getEventListeners(abortController.signal, 'abort').length, 0)

  // 3. run_cell waiting on ensureJupyterServerReady (90ms > 40ms machineActionTimeoutMs) succeeds!
  hangList = false
  const runResult = await executor.execute({
    action: 'run_cell',
    cwd: projectCwd,
    params: { path: 'analysis.ipynb', cellId: 'cell-1' }
  })
  assert.equal(approvalCompleted, true)
  assert.equal(executeCellCalls, 1)
  assert.equal(runResult.kind, 'notebook_cell_executed')
})

test('RemoteSkillService: links control.signal cleanly, bounds openWorkspace/prepareBundle, and rejects duplicate active requestId', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-remote-skill-phases-'))
  try {
    const skillDir = join(workDir, 'echo')
    mkdirSync(join(skillDir, 'scripts'), { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: echo',
        'description: Remote phase test skill',
        'phi:',
        '  environment: phi:python@1',
        '---',
        'Test.'
      ].join('\n')
    )
    writeFileSync(join(skillDir, 'scripts', 'echo.py'), 'print("hi")\n')

    const source: RemoteSkillSource = {
      name: 'echo',
      dir: skillDir,
      filePath: join(skillDir, 'SKILL.md')
    }
    const fakeEnvs = {
      micromambaPath: () => '/remote/micromamba',
      resolveInWorkspace: async () => ({
        ref: 'phi:python@1',
        envId: 'env-1',
        prefix: '/remote/env'
      })
    } as unknown as RemoteEnvironmentService

    // 1. Hanging openWorkspace times out at machinePhaseTimeoutMs and closes late-resolved workspace.
    let lateWorkspaceClosed = false
    let releaseLateOpen!: (ws: RemoteRuntimeWorkspace) => void
    const hangingOpenService = new RemoteSkillService({
      openWorkspace: () =>
        new Promise<RemoteRuntimeWorkspace>((resolve) => {
          releaseLateOpen = resolve
        }),
      environments: fakeEnvs,
      listSkills: async () => [source],
      machinePhaseTimeoutMs: 40
    })

    await assert.rejects(
      () =>
        hangingOpenService.run({
          requestId: 'remote-open-timeout',
          runtimeSessionId: 'rt-1',
          cwd: '/remote/proj',
          skill: 'echo',
          script: 'echo.py'
        }),
      /Remote skill phase 'openWorkspace' timed out after 40ms/
    )
    releaseLateOpen({
      projectRoot: '/remote/proj',
      runtimeRoot: '/remote/runtime',
      close: async () => {
        lateWorkspaceClosed = true
      }
    } as unknown as RemoteRuntimeWorkspace)
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    assert.equal(lateWorkspaceClosed, true)

    // 2. Hanging prepareBundle times out at machinePhaseTimeoutMs.
    const hangingBundleWorkspace = {
      projectRoot: '/remote/proj',
      runtimeRoot: '/remote/runtime',
      projectHost: {
        fs: {
          stat: () => new Promise(() => undefined)
        },
        exec: {
          run: () => new Promise(() => undefined)
        }
      },
      runtimeHost: {
        fs: {
          stat: () => new Promise(() => undefined)
        },
        exec: {
          run: () => new Promise(() => undefined)
        }
      },
      execWithInput: () => new Promise(() => undefined),
      close: async () => undefined
    } as unknown as RemoteRuntimeWorkspace

    const hangingBundleService = new RemoteSkillService({
      openWorkspace: async () => hangingBundleWorkspace,
      environments: fakeEnvs,
      listSkills: async () => [source],
      machinePhaseTimeoutMs: 40
    })

    await assert.rejects(
      () =>
        hangingBundleService.run({
          requestId: 'remote-bundle-timeout',
          runtimeSessionId: 'rt-1',
          cwd: '/remote/proj',
          skill: 'echo',
          script: 'echo.py'
        }),
      /Remote skill phase 'prepareBundle' timed out after 40ms/
    )

    // 3. control.signal aborts directly with zero leaked listeners AND duplicate active requestId throws.
    let openStarted!: () => void
    const openStartedPromise = new Promise<void>((resolve) => {
      openStarted = resolve
    })
    const abortService = new RemoteSkillService({
      openWorkspace: (_sessionId, signal) => {
        openStarted()
        return new Promise<RemoteRuntimeWorkspace>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      },
      environments: fakeEnvs,
      listSkills: async () => [source],
      machinePhaseTimeoutMs: 5_000
    })

    const control = new AbortController()
    const running = abortService.run(
      {
        requestId: 'remote-dup-1',
        runtimeSessionId: 'rt-1',
        cwd: '/remote/proj',
        skill: 'echo',
        script: 'echo.py'
      },
      { signal: control.signal }
    )
    await openStartedPromise

    // Duplicate active requestId is rejected instead of aborting/overwriting the active run.
    await assert.rejects(
      () =>
        abortService.run({
          requestId: 'remote-dup-1',
          runtimeSessionId: 'rt-1',
          cwd: '/remote/proj',
          skill: 'echo',
          script: 'echo.py'
        }),
      /Duplicate active remote skill request: remote-dup-1/
    )

    control.abort(new Error('user cancelled remote skill'))
    const aborted = await running
    assert.equal('notReady' in aborted, false)
    if (!('notReady' in aborted)) {
      assert.equal(aborted.terminated, 'aborted')
    }
    assert.equal(getEventListeners(control.signal, 'abort').length, 0)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('createSkillHost: bounds hanging presentArtifacts, rejects duplicate active requestId, and keeps confirmBuild unbounded', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-skill-host-phases-'))
  try {
    const projectDir = join(workDir, 'project')
    const runtimeRoot = join(workDir, 'runtime')
    const environmentsDir = join(workDir, 'environments')
    const skillDir = join(workDir, 'skills', 'echo')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(join(skillDir, 'scripts'), { recursive: true })
    copyMinimal(join(environmentsDir, 'phi-python'))
    const plotPath = join(projectDir, 'plot.png')
    writeFileSync(plotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(
      `${plotPath}.phi-artifact.json`,
      `${JSON.stringify({
        contractVersion: '1.0.0',
        kind: 'figure',
        file: 'plot.png',
        mediaType: 'image/png',
        title: 'Plot',
        provenance: { createdAt: '2026-09-30T09:11:00Z', tool: 'echo_emit' },
        figure: { format: 'png' }
      })}\n`
    )
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: echo',
        'description: Artifact phase test skill',
        'phi:',
        '  environment: phi:python@1',
        '  toolPrefix: echo',
        '  scripts:',
        '    - name: emit',
        '      description: Emit an artifact',
        '      run: [python, ./scripts/emit.py]',
        '      approval: read',
        '      args:',
        '        type: object',
        '        additionalProperties: false',
        '        properties: {}',
        '---',
        'Test skill.'
      ].join('\n')
    )
    writeFileSync(join(skillDir, 'scripts', 'emit.py'), 'print("{}")\n')
    writeFileSync(join(skillDir, 'scripts', 'sleep.sh'), 'sleep 30\n')
    chmodSync(join(skillDir, 'scripts', 'sleep.sh'), 0o755)

    const platform = currentPlatform()
    const validated = validateSkill(skillDir)
    assert.equal(validated.ok, true, JSON.stringify(validated.errors))
    assert.ok(validated.skill)
    const descriptor = describeEnvironment('phi:python@1', {
      skill: validated.skill,
      environmentsDir,
      platform
    })
    const artifactJson = JSON.stringify({ artifacts: ['plot.png'] })
    installReady(runtimeRoot, descriptor, {
      python: shell([`printf '%s\\n' '${artifactJson}'`]),
      bash: shell(['exec sleep 30'])
    })

    // 1. Hanging presentArtifacts is bounded by presentArtifactsTimeoutMs and reported as warning.
    let presentCalls = 0
    const artifactHost = createSkillHost({
      runtimeRoot,
      agentDir: join(workDir, 'agent'),
      environmentsDir,
      platform,
      listSkillDirs: async () => [skillDir],
      presentArtifacts: () => {
        presentCalls += 1
        return new Promise<void>(() => undefined)
      },
      presentArtifactsTimeoutMs: 40
    })
    await artifactHost.scriptTools({ cwd: projectDir })
    const toolResult = await artifactHost.scriptTool({
      requestId: 'art-timeout-1',
      cwd: projectDir,
      tool: 'echo_emit',
      args: {},
      runtimeSessionId: 'sess-1',
      toolCallId: 'call-art-1'
    })
    assert.equal(presentCalls, 1)
    assert.equal(toolResult.ok, true)
    if (toolResult.ok) {
      assert.ok(
        toolResult.warnings.some((warning) =>
          /Timed out after 40ms while presenting skill artifacts/.test(warning)
        ),
        `expected timeout warning, got: ${JSON.stringify(toolResult.warnings)}`
      )
    }

    // 2. Duplicate active requestId throws instead of silently aborting the active run.
    const firstRun = artifactHost.run(
      { requestId: 'active-dup-1', cwd: projectDir, skill: 'echo', script: 'sleep.sh' },
      { timeoutMs: 5_000 }
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 60))
    await assert.rejects(
      () =>
        artifactHost.run({
          requestId: 'active-dup-1',
          cwd: projectDir,
          skill: 'echo',
          script: 'emit.py'
        }),
      /Duplicate active skill request: active-dup-1/
    )
    artifactHost.cancel({ requestId: 'active-dup-1' })
    const firstResult = await firstRun
    assert.equal('notReady' in firstResult, false)
    if (!('notReady' in firstResult)) {
      assert.equal(firstResult.terminated, 'aborted')
    }

    // 3. Human confirmBuild stays unbounded even when presentArtifactsTimeoutMs & timeoutMs are tiny.
    let confirmCompleted = false
    const confirmHost = createSkillHost({
      runtimeRoot: join(workDir, 'missing-runtime'),
      agentDir: join(workDir, 'agent'),
      environmentsDir,
      platform,
      listSkillDirs: async () => [skillDir],
      presentArtifactsTimeoutMs: 30,
      builds: {
        list: () => [],
        start: async () => {
          throw new Error('should not build after decline')
        },
        cancel: () => undefined,
        onChange: () => () => undefined
      } as never,
      confirmBuild: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 90))
        confirmCompleted = true
        return false
      }
    })
    const declined = await confirmHost.run(
      {
        requestId: 'confirm-unbounded-1',
        cwd: projectDir,
        skill: 'echo',
        script: 'emit.py',
        runtimeSessionId: 'sess-1'
      },
      { timeoutMs: 30 }
    )
    assert.equal(confirmCompleted, true)
    assert.equal('notReady' in declined, true)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('buildNotebookCustomTools: forwards bounded toolCallId as requestId, falls back to UUID when empty/oversized, and forwards signal', async () => {
  const observed: Array<{
    request: NotebookToolRequest
    control: NotebookToolDispatchControl | undefined
  }> = []
  const tools = buildNotebookCustomTools(async (request, control) => {
    observed.push({ request, control })
    return { summary: 'ok', kind: 'notebook_created' }
  })
  const createTool = tools.find((tool) => tool.name === 'notebook_create')
  assert.ok(createTool)

  const abortController = new AbortController()
  await createTool.execute(
    '  tool-call-123  ',
    { path: 'a.ipynb' },
    undefined,
    { cwd: '/tmp/proj', recentUserImages: () => [] },
    abortController.signal
  )
  assert.equal(observed[0]?.request.requestId, 'tool-call-123')
  assert.equal(observed[0]?.control?.signal, abortController.signal)

  // Oversized (> 512 chars) and blank toolCallIds fall back to bounded UUIDs.
  await createTool.execute('x'.repeat(600), { path: 'b.ipynb' }, undefined, {
    cwd: '/tmp/proj',
    recentUserImages: () => []
  })
  await createTool.execute('   ', { path: 'c.ipynb' }, undefined, {
    cwd: '/tmp/proj',
    recentUserImages: () => []
  })
  const oversizedId = observed[1]?.request.requestId
  const blankId = observed[2]?.request.requestId
  assert.equal(typeof oversizedId, 'string')
  assert.equal(oversizedId && oversizedId.length > 0 && oversizedId.length <= 512, true)
  assert.notEqual(oversizedId, 'x'.repeat(600))
  assert.equal(typeof blankId, 'string')
  assert.equal(blankId && blankId.length > 0 && blankId.length <= 512, true)
  assert.notEqual(oversizedId, blankId)
  assert.equal(observed[1]?.control, undefined)
})

// ============================================================================
// 4. Adversarial Review Regression Tests (P0-1..P2-3)
// ============================================================================

test('HostRequestLedger: fallible structuredClone, classifyResult, and isPreCommitAbort fail closed without erasing anti-replay', async () => {
  const ledger = createHostRequestLedger()
  let cloneCalls = 0

  await assert.rejects(
    () =>
      ledger.execute({
        sessionId: 's1',
        capability: 'skills.run',
        requestId: 'req-uncloneable',
        execute: async () => {
          cloneCalls += 1
          return { fn: () => undefined }
        }
      }),
    /could not be cloned/i
  )
  assert.equal(cloneCalls, 1)

  // Replay MUST fail closed with DUPLICATE_REQUEST (host_request_already_attempted), never re-run!
  await assert.rejects(
    () =>
      ledger.execute({
        sessionId: 's1',
        capability: 'skills.run',
        requestId: 'req-uncloneable',
        execute: async () => {
          cloneCalls += 1
          return { fn: () => undefined }
        }
      }),
    (error: unknown) =>
      error instanceof DuplicateHostRequestError &&
      error.reason === 'host_request_already_attempted'
  )
  assert.equal(cloneCalls, 1)

  // Throwing classifyResult fails closed to settled_unconfirmed.
  let classifyCalls = 0
  const okVal = await ledger.execute({
    sessionId: 's1',
    capability: 'skills.run',
    requestId: 'req-classify-throws',
    classifyResult: () => {
      throw new Error('classifier bug')
    },
    execute: async () => {
      classifyCalls += 1
      return { ok: true }
    }
  })
  assert.deepEqual(okVal, { ok: true })
  await assert.rejects(
    () =>
      ledger.execute({
        sessionId: 's1',
        capability: 'skills.run',
        requestId: 'req-classify-throws',
        execute: async () => {
          classifyCalls += 1
          return { ok: true }
        }
      }),
    (error: unknown) =>
      error instanceof DuplicateHostRequestError &&
      error.reason === 'host_request_already_attempted'
  )
  assert.equal(classifyCalls, 1)

  // Throwing isPreCommitAbort fails closed to settled_unconfirmed.
  let predicateCalls = 0
  await assert.rejects(
    () =>
      ledger.execute({
        sessionId: 's1',
        capability: 'wrapperJob.start',
        requestId: 'req-predicate-throws',
        isPreCommitAbort: () => {
          throw new Error('predicate bug')
        },
        execute: async () => {
          predicateCalls += 1
          throw new Error('boom')
        }
      }),
    /boom/
  )
  await assert.rejects(
    () =>
      ledger.execute({
        sessionId: 's1',
        capability: 'wrapperJob.start',
        requestId: 'req-predicate-throws',
        execute: async () => {
          predicateCalls += 1
          return { ok: true }
        }
      }),
    (error: unknown) =>
      error instanceof DuplicateHostRequestError &&
      error.reason === 'host_request_already_attempted'
  )
  assert.equal(predicateCalls, 1)
})

test('AppKernelDesktopServices: wrapperJob.start releases ledger on isPreCommitAbort and { ok: false }, and rejects invalid notebook action', async () => {
  const { services, desktopServices, connectClient } = createConnectedDesktopHarness()
  let attempts = 0

  services.register('wrapperJob.start', (params) => {
    const req = params as { requestId?: string }
    attempts += 1
    if (req.requestId === 'wrap-precommit' && attempts === 1) {
      throw Object.assign(new Error('aborted before commit'), { isPreCommitAbort: true })
    }
    if (req.requestId === 'wrap-blocked' && attempts === 3) {
      return { ok: false, error: 'Concurrency limit reached' }
    }
    return {
      ok: true,
      status: { runId: `run_${attempts}`, wrapperId: 'nf-core/fastqc', state: 'running' }
    }
  })

  const conn = connectClient()

  // 1. Track B's isPreCommitAbort: true releases the ledger entry and allows a clean retry.
  const firstPreCommit = await conn.transport.dispatchHostRequest(
    hostFrame('f-pc-1', 'wrapperJob.start', {
      id: 'nf-core/fastqc',
      overrides: {},
      requestId: 'wrap-precommit'
    })
  )
  assert.equal(firstPreCommit.ok, false)
  const retryPreCommit = await conn.transport.dispatchHostRequest(
    hostFrame('f-pc-2', 'wrapperJob.start', {
      id: 'nf-core/fastqc',
      overrides: {},
      requestId: 'wrap-precommit'
    })
  )
  assert.equal(retryPreCommit.ok, true)
  assert.equal(attempts, 2)

  // 2. { ok: false, error } is released (not cached as settled_ok) so retry can succeed.
  const blockedRes = await conn.transport.dispatchHostRequest(
    hostFrame('f-blk-1', 'wrapperJob.start', {
      id: 'nf-core/fastqc',
      overrides: {},
      requestId: 'wrap-blocked'
    })
  )
  assert.equal(blockedRes.ok, true)
  if (blockedRes.ok) {
    assert.deepEqual(blockedRes.result, { ok: false, error: 'Concurrency limit reached' })
  }
  const unblockedRes = await conn.transport.dispatchHostRequest(
    hostFrame('f-blk-2', 'wrapperJob.start', {
      id: 'nf-core/fastqc',
      overrides: {},
      requestId: 'wrap-blocked'
    })
  )
  assert.equal(unblockedRes.ok, true)
  if (unblockedRes.ok) {
    assert.equal((unblockedRes.result as { ok: boolean }).ok, true)
  }
  assert.equal(attempts, 4)

  // 3. Unknown notebookTool.execute action fails protocol schema validation (INVALID_PARAMS).
  const invalidAction = await conn.transport.dispatchHostRequest(
    hostFrame('f-nb-bad', 'notebookTool.execute', {
      action: 'drop_table',
      cwd: '/tmp/kernel-sess-1',
      params: {}
    })
  )
  assert.equal(invalidAction.ok, false)
  if (!invalidAction.ok) {
    assert.equal(invalidAction.error.code, 'INVALID_PARAMS')
  }

  await conn.client.close()
  conn.cleanup()
  await desktopServices.close()
})

test('AppKernelDesktopServices: aborted skills.run and skills.scriptTool classify as settled_unconfirmed and fail closed on replay', async () => {
  const { services, desktopServices, connectClient } = createConnectedDesktopHarness()
  let runCalls = 0
  let toolCalls = 0

  services.register('skills.run', () => {
    runCalls += 1
    return {
      envId: '',
      resolvedCommand: '',
      exitCode: null,
      terminated: 'aborted',
      stdout: '',
      stderr: '',
      truncated: { stdout: false, stderr: false },
      durationMs: 0,
      warnings: []
    }
  })
  services.register('skills.scriptTool', () => {
    toolCalls += 1
    return { ok: false, error: 'aborted', warnings: [] }
  })
  services.register('skills.cancel', () => null)

  const conn1 = connectClient()
  const r1 = await conn1.transport.dispatchHostRequest(
    hostFrame('f-abort-run-1', 'skills.run', {
      requestId: 'aborted-run-req',
      cwd: '/tmp/kernel-sess-1',
      skill: 'echo',
      script: 'echo.py'
    })
  )
  assert.equal(r1.ok, true)
  const t1 = await conn1.transport.dispatchHostRequest(
    hostFrame('f-abort-tool-1', 'skills.scriptTool', {
      requestId: 'aborted-tool-req',
      cwd: '/tmp/kernel-sess-1',
      tool: 'echo_run',
      args: {}
    })
  )
  assert.equal(t1.ok, true)
  await conn1.client.close()
  conn1.cleanup()

  // Replay on new client MUST fail closed with DUPLICATE_REQUEST (host_request_already_attempted).
  const conn2 = connectClient()
  const r2 = await conn2.transport.dispatchHostRequest(
    hostFrame('f-abort-run-2', 'skills.run', {
      requestId: 'aborted-run-req',
      cwd: '/tmp/kernel-sess-1',
      skill: 'echo',
      script: 'echo.py'
    })
  )
  assert.equal(r2.ok, false)
  if (!r2.ok) {
    assert.equal(r2.error.code, 'DUPLICATE_REQUEST')
    assert.deepEqual(r2.error.detail, {
      reason: 'host_request_already_attempted',
      capability: 'skills.run',
      requestId: 'aborted-run-req'
    })
  }
  const t2 = await conn2.transport.dispatchHostRequest(
    hostFrame('f-abort-tool-2', 'skills.scriptTool', {
      requestId: 'aborted-tool-req',
      cwd: '/tmp/kernel-sess-1',
      tool: 'echo_run',
      args: {}
    })
  )
  assert.equal(t2.ok, false)
  if (!t2.ok) {
    assert.equal(t2.error.code, 'DUPLICATE_REQUEST')
    assert.deepEqual(t2.error.detail, {
      reason: 'host_request_already_attempted',
      capability: 'skills.scriptTool',
      requestId: 'aborted-tool-req'
    })
  }
  assert.equal(runCalls, 1)
  assert.equal(toolCalls, 1)

  await conn2.client.close()
  conn2.cleanup()
  await desktopServices.close()
})

test('createSkillHost: post-execution abort during presentArtifacts preserves ok=true result with warning', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-skill-post-abort-'))
  try {
    const projectDir = join(workDir, 'project')
    const runtimeRoot = join(workDir, 'runtime')
    const environmentsDir = join(workDir, 'environments')
    const skillDir = join(workDir, 'skills', 'echo')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(join(skillDir, 'scripts'), { recursive: true })
    copyMinimal(join(environmentsDir, 'phi-python'))
    const plotPath = join(projectDir, 'plot.png')
    writeFileSync(plotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(
      `${plotPath}.phi-artifact.json`,
      `${JSON.stringify({
        contractVersion: '1.0.0',
        kind: 'figure',
        file: 'plot.png',
        mediaType: 'image/png',
        title: 'Plot',
        provenance: { createdAt: '2026-09-30T09:11:00Z', tool: 'echo_emit' },
        figure: { format: 'png' }
      })}\n`
    )
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: echo',
        'description: Post-abort test skill',
        'phi:',
        '  environment: phi:python@1',
        '  toolPrefix: echo',
        '  scripts:',
        '    - name: emit',
        '      description: Emit artifact',
        '      run: [python, ./scripts/emit.py]',
        '      approval: read',
        '      args:',
        '        type: object',
        '        additionalProperties: false',
        '        properties: {}',
        '---',
        'Test.'
      ].join('\n')
    )
    writeFileSync(join(skillDir, 'scripts', 'emit.py'), 'print("{}")\n')
    const platform = currentPlatform()
    const validated = validateSkill(skillDir)
    assert.equal(validated.ok, true)
    const descriptor = describeEnvironment('phi:python@1', {
      skill: validated.skill!,
      environmentsDir,
      platform
    })
    installReady(runtimeRoot, descriptor, {
      python: shell([`printf '%s\\n' '${JSON.stringify({ artifacts: ['plot.png'], value: 42 })}'`])
    })

    const abortController = new AbortController()
    const host = createSkillHost({
      runtimeRoot,
      agentDir: join(workDir, 'agent'),
      environmentsDir,
      platform,
      listSkillDirs: async () => [skillDir],
      presentArtifacts: () => {
        abortController.abort(new Error('disconnected after script finished'))
        return new Promise<void>(() => undefined)
      }
    })
    await host.scriptTools({ cwd: projectDir })
    const result = await host.scriptTool(
      {
        requestId: 'post-exec-abort-1',
        cwd: projectDir,
        tool: 'echo_emit',
        args: {},
        runtimeSessionId: 'sess-1',
        toolCallId: 'call-1'
      },
      { signal: abortController.signal }
    )
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.deepEqual(result.output, { artifacts: ['plot.png'], value: 42 })
      assert.ok(result.warnings.includes('artifacts were not presented: aborted'))
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('AnalysisNotebookToolExecutor: late-resolving open/save after timeout does NOT mutate live draft or emit onDraftChanged', async () => {
  const projectCwd = '/tmp/notebook-late-mutation-project'
  const initialDoc = parseNotebook({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {},
    cells: [
      {
        id: 'cell-1',
        cell_type: 'code',
        source: ['x = 1'],
        metadata: {},
        outputs: [],
        execution_count: null
      }
    ]
  })
  const initialFile: AnalysisNotebookFile = {
    path: `${projectCwd}/nb.ipynb`,
    relativePath: 'nb.ipynb',
    document: initialDoc,
    savedRevision: initialDoc.revision
  }
  const savedDoc = parseNotebook({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {},
    cells: [
      {
        id: 'cell-1',
        cell_type: 'code',
        source: ['x = 999'],
        metadata: {},
        outputs: [],
        execution_count: null
      }
    ]
  })

  let releaseLateOpen!: (file: AnalysisNotebookFile) => void
  let releaseLateSave!: (file: AnalysisNotebookFile) => void
  let openShouldHang = true
  const draftChanges: NotebookDraftChange[] = []

  const workspace: NotebookWorkspace = {
    list: async () => ({ notebooks: [], truncated: false }),
    create: async () => initialFile,
    open: () =>
      openShouldHang
        ? new Promise<AnalysisNotebookFile>((resolve) => {
            releaseLateOpen = resolve
          })
        : Promise.resolve(initialFile),
    save: () =>
      new Promise<AnalysisNotebookFile>((resolve) => {
        releaseLateSave = resolve
      })
  }

  const executor = new AnalysisNotebookToolExecutor({
    resolveWorkspaceByCwd: () => ({ workingDirectory: projectCwd }),
    resolveNotebookWorkspaceByCwd: () => workspace,
    ensureJupyterServerReady: async () => undefined,
    notebookSessionRegistry: {} as never,
    notebookExecutor: {} as never,
    onDraftChanged: (change) => draftChanges.push(change),
    machineActionTimeoutMs: 30
  })

  // 1. insert_cell times out while workspace.open hangs; late resolution must NOT mutate or emit!
  await assert.rejects(
    () =>
      executor.execute({
        action: 'insert_cell',
        cwd: projectCwd,
        params: { path: 'nb.ipynb', source: 'x = 2' }
      }),
    /Notebook action 'insert_cell' timed out after 30ms/
  )
  releaseLateOpen(initialFile)
  await new Promise<void>((resolve) => setTimeout(resolve, 15))
  assert.equal(draftChanges.length, 0)

  // 2. Open cleanly, then save times out while workspace.save hangs; late save must NOT mutate or emit!
  openShouldHang = false
  const readBefore = await executor.execute({
    action: 'read',
    cwd: projectCwd,
    params: { path: 'nb.ipynb' }
  })
  assert.equal((readBefore.cells as Array<{ source: string }>).length, 1)

  await assert.rejects(
    () =>
      executor.execute({
        action: 'save',
        cwd: projectCwd,
        params: { path: 'nb.ipynb' }
      }),
    /Notebook action 'save' timed out after 30ms/
  )
  releaseLateSave({
    ...initialFile,
    document: savedDoc,
    savedRevision: 'late-saved-rev'
  })
  await new Promise<void>((resolve) => setTimeout(resolve, 15))
  assert.equal(draftChanges.length, 0)

  const readAfter = await executor.execute({
    action: 'read',
    cwd: projectCwd,
    params: { path: 'nb.ipynb' }
  })
  assert.equal(readAfter.savedRevision, initialDoc.revision)
  assert.equal((readAfter.cells as Array<{ source: string }>)[0]?.source, 'x = 1')
})

test('RemoteRuntimeController forwards control.signal to RemoteSkillService and RemoteSkillService.scriptTool rethrows phase timeouts', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-remote-controller-abort-'))
  try {
    const skillDir = join(workDir, 'echo')
    mkdirSync(join(skillDir, 'scripts'), { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: echo',
        'description: Controller abort test skill',
        'phi:',
        '  environment: phi:python@1',
        '  toolPrefix: echo',
        '  scripts:',
        '    - name: ping',
        '      description: Ping',
        '      run: [python, ./scripts/ping.py]',
        '      approval: read',
        '      args:',
        '        type: object',
        '        additionalProperties: false',
        '        properties: {}',
        '---',
        'Test.'
      ].join('\n')
    )
    writeFileSync(join(skillDir, 'scripts', 'ping.py'), 'print("{}")\n')

    const source: RemoteSkillSource = {
      name: 'echo',
      dir: skillDir,
      filePath: join(skillDir, 'SKILL.md')
    }

    // 1. RemoteRuntimeController.runSkill propagates control.signal abort cleanly.
    let openStarted!: () => void
    const openStartedPromise = new Promise<void>((resolve) => {
      openStarted = resolve
    })
    let receivedAbort = false
    const controller = new RemoteRuntimeController({
      micromambaVersion: '2.0.0',
      resolveTarget: () => ({
        runtimeSessionId: 'rt-ctrl-1',
        sessionId: 'phi-1',
        projectId: 'proj-1',
        configuredRoot: '/remote/runtime'
      }),
      listSkills: async () => [source],
      confirmEnvironment: async () => false,
      openWorkspace: (_target, signal) => {
        openStarted()
        return new Promise<RemoteRuntimeWorkspace>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              receivedAbort = true
              reject(signal.reason)
            },
            { once: true }
          )
        })
      }
    })

    const abortController = new AbortController()
    const runPromise = controller.runSkill(
      {
        requestId: 'ctrl-abort-1',
        runtimeSessionId: 'rt-ctrl-1',
        cwd: '/remote/proj',
        skill: 'echo',
        script: 'ping.py'
      },
      {
        signal: abortController.signal,
        beforeDispatch: () => undefined
      }
    )
    await openStartedPromise
    abortController.abort(new Error('stopped via controller'))
    const aborted = await runPromise
    assert.equal(receivedAbort, true)
    assert.equal('notReady' in aborted, false)
    if (!('notReady' in aborted)) {
      assert.equal(aborted.terminated, 'aborted')
    }
    assert.equal(getEventListeners(abortController.signal, 'abort').length, 0)

    // 2. RemoteSkillService.scriptTool rethrows RemoteSkillPhaseTimeoutError (consistent with run).
    const fakeEnvs = {
      micromambaPath: () => '/remote/micromamba',
      resolveInWorkspace: async () => ({
        ref: 'phi:python@1',
        envId: 'env-1',
        prefix: '/remote/env'
      })
    } as unknown as RemoteEnvironmentService
    const timeoutService = new RemoteSkillService({
      openWorkspace: () => new Promise<RemoteRuntimeWorkspace>(() => undefined),
      environments: fakeEnvs,
      listSkills: async () => [source],
      machinePhaseTimeoutMs: 30
    })
    await timeoutService.scriptTools({ runtimeSessionId: 'rt-timeout-1' })
    await assert.rejects(
      () =>
        timeoutService.scriptTool({
          requestId: 'script-tool-timeout-1',
          runtimeSessionId: 'rt-timeout-1',
          cwd: '/remote/proj',
          tool: 'echo_ping',
          args: {}
        }),
      (error: unknown) =>
        error instanceof RemoteSkillPhaseTimeoutError &&
        error.phase === 'openWorkspace' &&
        error.timeoutMs === 30
    )
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('buildSessionNotebookTools: honors pre-aborted and mid-flight AbortSignal with zero leaked listeners', async () => {
  let hostCalls = 0
  const tools = buildSessionNotebookTools(async () => {
    hostCalls += 1
    return new Promise(() => undefined)
  }, 'runtime-abort-1')
  const listTool = tools.find((tool) => tool.name === 'notebook_list')
  assert.ok(listTool)

  // 1. Pre-aborted signal never invokes requestHost.
  const preAborted = new AbortController()
  preAborted.abort(new Error('already aborted'))
  const preResult = await listTool.execute(
    'call-pre-abort',
    {},
    undefined,
    { cwd: '/proj', recentUserImages: () => [] },
    preAborted.signal
  )
  assert.equal(preResult.isError, true)
  assert.equal(hostCalls, 0)

  // 2. Mid-flight abort unblocks raceWithAbort and removes abort listener.
  const midFlight = new AbortController()
  const running = listTool.execute(
    'call-mid-abort',
    {},
    undefined,
    { cwd: '/proj', recentUserImages: () => [] },
    midFlight.signal
  )
  setTimeout(() => midFlight.abort(new Error('cancelled mid-flight')), 10)
  const midResult = await running
  assert.equal(midResult.isError, true)
  assert.equal(hostCalls, 1)
  assert.equal(getEventListeners(midFlight.signal, 'abort').length, 0)
})
