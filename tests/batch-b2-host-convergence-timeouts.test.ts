import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  HOST_REQUEST_UNCONFIRMED_AFTER_DISCONNECT_REASON,
  KERNEL_HOST_CAPABILITY_REGISTRY,
  StreamingMessageAccumulator,
  StreamingWireEncoder,
  hostCapabilityReconnectPolicy,
  type JsonValue,
  type KernelHostCapabilityName,
  type ProtocolError
} from '../src/shared/kernel-protocol'
import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import { createWorkerKernelAdapter } from '../src/kernel/worker'
import {
  KernelClientError,
  KernelProtocolClient,
  type KernelClientTransport
} from '../src/main/agent/engine/kernel-client'
import { HostServiceRegistry } from '../src/main/agent/engine/host-service-registry'
import {
  registerKernelDesktopServicesBroker,
  type KernelDesktopMemoryService
} from '../src/main/agent/engine/kernel-host/desktop-services-broker'
import { createHostRequestLedger } from '../src/main/agent/engine/kernel-host/host-request-ledger'
import {
  DEFAULT_KERNEL_RPC_TIMEOUTS,
  DEFAULT_SNAPSHOT_BUSY_RETRY_BACKOFF_MS,
  kernelRpcTimeoutMs,
  snapshotSameInstanceWithRetry,
  type KernelSessionClient
} from '../src/main/agent/engine/kernel-session-support'
import { BrowserToolHostCoordinator } from '../src/main/agent/browser/browser-tool-host'
import { bindAgentSession } from '../src/main/agent/content/environment-gate'
import { buildScriptTools, buildSkillRunTool } from '../src/main/agent/content/skill-tools'
import { executeLibraryAction, localLibraryStore } from '../src/main/agent/library/library-tools'
import { AGENT_RUN_HOST_METHODS, agentRunHostHandlers } from '../src/main/agent/agents/run-host'
import { startRemoteWrapperComposition } from '../src/main/agent/wrappers/composition/remote-job'
import { checkRemoteWrapperInputs } from '../src/main/agent/wrappers/remote-input-check'
import { prepareRemoteSharedAssetRun } from '../src/main/agent/wrappers/composition/shared-assets-remote'
import type { WrapperCompositionEntry } from '../src/main/agent/wrappers/composition/discovery'
import type { RemoteSshSession } from '../src/main/agent/wrappers/remote-ssh-session'
import type { KernelEventFrame } from '../src/shared/kernel-protocol'

class PairedTransport implements FrameTransport, KernelClientTransport {
  peer?: PairedTransport
  private readonly lines = new Set<(line: string) => void>()
  private readonly closes = new Set<() => void>()
  private closed = false
  dropOutgoing?: (line: string) => boolean

  send(line: string): void {
    if (this.closed) return
    if (this.dropOutgoing?.(line)) return
    queueMicrotask(() => {
      if (this.closed) return
      for (const listener of this.peer?.lines ?? []) listener(line)
    })
  }

  onLine(callback: (line: string) => void): void {
    this.lines.add(callback)
  }

  onClose(callback: () => void): void {
    this.closes.add(callback)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const listener of this.closes) listener()
    const peer = this.peer
    if (peer && !peer.closed) {
      peer.closed = true
      for (const listener of peer.closes) listener()
    }
  }
}

function pair(): [PairedTransport, PairedTransport] {
  const client = new PairedTransport()
  const server = new PairedTransport()
  client.peer = server
  server.peer = client
  return [client, server]
}

function isUnconfirmedAfterDisconnectError(error: unknown, capability: string): boolean {
  if (!error || typeof error !== 'object') return false
  const proto = error as ProtocolError
  return (
    proto.code === 'CAPABILITY_UNAVAILABLE' &&
    typeof proto.detail === 'object' &&
    proto.detail !== null &&
    !Array.isArray(proto.detail) &&
    proto.detail.reason === HOST_REQUEST_UNCONFIRMED_AFTER_DISCONNECT_REASON &&
    proto.detail.capability === capability
  )
}

function stubMemoryService(overrides?: {
  learn?: (
    binding: unknown,
    input: { content: string; context?: string },
    signal: AbortSignal
  ) => Promise<{ stored: number }>
}): KernelDesktopMemoryService {
  return {
    read: async () => ({
      snapshot: { summary: '', summaryUpdatedAt: null, lessons: [] }
    }),
    learn: overrides?.learn ?? (async () => ({ stored: 1 })),
    ingest: async () => ({ accepted: true }),
    deleteLesson: async () => ({
      snapshot: { summary: '', summaryUpdatedAt: null, lessons: [] }
    }),
    clear: async () => undefined
  }
}

// ============================================================================
// P1 #10: Replay policies & AbortSignal forwarding
// ============================================================================

test('P1 #10: environments.build and environments.bindSession are fail-if-dispatched even with same hostInstanceId', async () => {
  assert.equal(hostCapabilityReconnectPolicy('environments.build'), 'fail-if-dispatched')
  assert.equal(hostCapabilityReconnectPolicy('environments.bindSession'), 'fail-if-dispatched')

  const cases: Array<{ capability: KernelHostCapabilityName; params: JsonValue }> = [
    {
      capability: 'environments.build',
      params: { runtimeSessionId: 'sess-1', cwd: '/tmp/project', ref: 'phi:python@1' }
    },
    {
      capability: 'environments.bindSession',
      params: {
        runtimeSessionId: 'sess-1',
        cwd: '/tmp/project',
        ref: 'phi:python@1',
        agent: 'coder'
      }
    }
  ]

  for (const { capability, params } of cases) {
    const core = new KernelProtocolCore({
      kernelVersion: 'test',
      ompVersion: 'test',
      disconnectPolicy: 'wait-for-reconnect'
    })
    let executions = 0
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })

    const [t1, s1] = pair()
    core.attachTransport(s1, { trusted: true, connectionId: 'c1' })
    const c1 = new KernelProtocolClient(t1)
    c1.registerHostHandler(capability, () => {
      executions += 1
      markStarted()
      return new Promise<JsonValue>(() => undefined)
    })
    await c1.hello({ hostCapabilities: [capability], hostInstanceId: 'host-same' })

    const pending = core.requestHost(capability, params, { sessionId: 'sess-1', runId: 'run-1' })
    await started
    assert.equal(executions, 1)

    await c1.close()
    await assert.rejects(pending, (err) => isUnconfirmedAfterDisconnectError(err, capability))

    const [t2, s2] = pair()
    core.attachTransport(s2, { trusted: true, connectionId: 'c2' })
    const c2 = new KernelProtocolClient(t2)
    c2.registerHostHandler(capability, () => {
      executions += 1
      return null
    })
    await c2.hello({
      takeover: true,
      hostCapabilities: [capability],
      hostInstanceId: 'host-same'
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
    assert.equal(executions, 1)
    await c2.close()
  }
})

test('P1 #10: AbortSignal forwards into main-session browser.execute, local libraryTool.execute, memory.learn, and environments.bindSession', async () => {
  // 1. Main-session browser.execute (no child BrowserToolDispatchControl)
  let capturedBrowserSignal: AbortSignal | undefined
  let browserStarted!: () => void
  const browserStartedPromise = new Promise<void>((resolve) => {
    browserStarted = resolve
  })
  const browserCoordinator = new BrowserToolHostCoordinator({
    resolveActiveRun: () => ({ runId: 'main-run-1', cancelled: false }),
    executeAgent: (_input, signal) => {
      capturedBrowserSignal = signal
      browserStarted()
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
          once: true
        })
      })
    }
  })

  const preAborted = new AbortController()
  preAborted.abort(new Error('pre-aborted browser'))
  await assert.rejects(
    browserCoordinator.execute(
      {
        originSessionId: 'rt-1',
        requestId: 'req-pre',
        toolCallId: 'tc-pre',
        command: { type: 'snapshot', requestId: 'req-pre', tabId: 'tab-1' }
      },
      undefined,
      preAborted.signal
    ),
    /pre-aborted browser/
  )

  const liveBrowserAbort = new AbortController()
  const liveBrowser = browserCoordinator.execute(
    {
      originSessionId: 'rt-1',
      requestId: 'req-live',
      toolCallId: 'tc-live',
      command: { type: 'snapshot', requestId: 'req-live', tabId: 'tab-1' }
    },
    undefined,
    liveBrowserAbort.signal
  )
  await browserStartedPromise
  assert.ok(capturedBrowserSignal)
  assert.equal(capturedBrowserSignal.aborted, false)
  liveBrowserAbort.abort(new Error('stop browser'))
  await assert.rejects(liveBrowser, /stop browser/)
  assert.equal(capturedBrowserSignal.aborted, true)

  // 2. Local libraryTool.execute respects AbortSignal before touching disk
  const workDir = mkdtempSync(join(tmpdir(), 'phi-b2-lib-'))
  try {
    const abortedLib = new AbortController()
    abortedLib.abort(new Error('library aborted'))
    await assert.rejects(
      executeLibraryAction(
        'save',
        localLibraryStore({ cwd: workDir }, abortedLib.signal),
        { title: 'Should Not Save' },
        abortedLib.signal
      ),
      /library aborted/
    )
    const afterAbortedSave = await executeLibraryAction(
      'list',
      localLibraryStore({ cwd: workDir }),
      {}
    )
    assert.deepEqual((afterAbortedSave.details as { papers: unknown[] }).papers, [])

    // 3. Broker AbortSignal forwarding for memory.learn and environments.bindSession
    const core = new KernelProtocolCore({
      kernelVersion: 'test',
      ompVersion: 'test',
      disconnectPolicy: 'fail-pending'
    })
    const [t, s] = pair()
    core.attachTransport(s, { trusted: true, connectionId: 'c1' })
    const client = new KernelProtocolClient(t)
    const services = new HostServiceRegistry()
    let bindSignalAborted = false
    let bindStarted!: () => void
    const bindStartedPromise = new Promise<void>((resolve) => {
      bindStarted = resolve
    })
    services.register('environments.bindSession', (_params, ctx) => {
      bindStarted()
      return new Promise((_resolve, reject) => {
        ctx.signal?.addEventListener(
          'abort',
          () => {
            bindSignalAborted = true
            reject(ctx.signal?.reason ?? new Error('bind aborted'))
          },
          { once: true }
        )
      })
    })
    let learnSignalAborted = false
    let learnStarted!: () => void
    const learnStartedPromise = new Promise<void>((resolve) => {
      learnStarted = resolve
    })
    const broker = registerKernelDesktopServicesBroker(client, {
      services,
      resolveSession: (kernelSessionId) => ({
        kernelSessionId,
        runtimeSessionId: 'rt-1',
        cwd: workDir,
        executionHost: 'local'
      }),
      evaluateDecision: async () => {
        throw new Error('unused')
      },
      memory: stubMemoryService({
        learn: (_binding, _input, signal) => {
          learnStarted()
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                learnSignalAborted = true
                reject(signal.reason ?? new Error('learn aborted'))
              },
              { once: true }
            )
          })
        }
      })
    })
    await client.hello({
      hostCapabilities: ['memory.learn', 'environments.bindSession', 'libraryTool.execute']
    })

    const learnPromise = core.requestHost(
      'memory.learn',
      { runtimeSessionId: 'sess-1', cwd: workDir, input: { content: 'lesson' } },
      { sessionId: 'sess-1', runId: 'run-learn' }
    )
    await learnStartedPromise
    core.emitEvent(
      'run.completed',
      { runId: 'run-learn', status: 'cancelled' },
      { sessionId: 'sess-1', runId: 'run-learn' }
    )
    await assert.rejects(learnPromise)
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
    assert.equal(learnSignalAborted, true)

    const bindPromise = core.requestHost(
      'environments.bindSession',
      { runtimeSessionId: 'sess-1', cwd: workDir, ref: 'phi:python@1', agent: 'coder' },
      { sessionId: 'sess-1', runId: 'run-bind' }
    )
    await bindStartedPromise
    core.emitEvent(
      'run.completed',
      { runId: 'run-bind', status: 'cancelled' },
      { sessionId: 'sess-1', runId: 'run-bind' }
    )
    await assert.rejects(bindPromise)
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
    assert.equal(bindSignalAborted, true)

    // 4. Direct bindAgentSession pre-aborted signal rejects before touching environment
    const preAbortedBind = new AbortController()
    preAbortedBind.abort(new Error('bind pre-aborted'))
    await assert.rejects(
      bindAgentSession(
        { runtimeSessionId: 'rt-1', cwd: workDir, ref: 'phi:python@1', agent: 'coder' },
        { signal: preAbortedBind.signal }
      ),
      /bind pre-aborted/
    )

    broker.close()
    await client.close()
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

// ============================================================================
// P1 #10: Ledger cross-connection reconciliation, fail-closed on host restart,
//         deterministic skill requestId, and agentRun.* notice dedup
// ============================================================================

test('P1 #10: wrapperJob.start, skills.run, and notebookTool.execute reconcile via HostRequestLedger across same-host reconnect with 0 duplicate executions and fail closed on host restart', async () => {
  const scenarios: Array<{
    capability: 'wrapperJob.start' | 'skills.run' | 'notebookTool.execute'
    params: JsonValue
    result: JsonValue
  }> = [
    {
      capability: 'wrapperJob.start',
      params: {
        id: 'nf-core/modules/fastqc',
        overrides: {},
        originSessionId: 'sess-1',
        requestId: 'req-wrap-1'
      },
      result: { ok: true, status: { runId: 'run-wrap-1', state: 'running' } }
    },
    {
      capability: 'skills.run',
      params: {
        requestId: 'req-skill-1',
        cwd: '/tmp/project',
        skill: 'echo',
        script: 'run.py',
        runtimeSessionId: 'sess-1'
      },
      result: {
        envId: 'env-1',
        resolvedCommand: '/bin/python run.py',
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        truncated: { stdout: false, stderr: false },
        durationMs: 10,
        warnings: []
      }
    },
    {
      capability: 'notebookTool.execute',
      params: {
        action: 'run_cell',
        cwd: '/tmp/project',
        params: { path: 'a.ipynb', cellId: 'c1' },
        requestId: 'req-nb-1'
      },
      result: { kind: 'notebook_cell_executed', summary: 'done' }
    }
  ]

  for (const { capability, params, result } of scenarios) {
    assert.equal(hostCapabilityReconnectPolicy(capability), 'resume-same-host', capability)

    // --- Case A: Same hostInstanceId reconnects after host.response was lost ---
    const core = new KernelProtocolCore({
      kernelVersion: 'test',
      ompVersion: 'test',
      disconnectPolicy: 'wait-for-reconnect'
    })
    const ledger = createHostRequestLedger()
    const services = new HostServiceRegistry()
    let executions = 0
    let markExecuted!: () => void
    const executed = new Promise<void>((resolve) => {
      markExecuted = resolve
    })
    services.register(capability, async () => {
      executions += 1
      markExecuted()
      return result
    })
    services.register('wrapperJob.status', async () => ({
      runId: 'run-wrap-1',
      state: 'running'
    }))

    const attachDesktopClient = (
      connectionId: string
    ): {
      ct: PairedTransport
      client: KernelProtocolClient
      broker: ReturnType<typeof registerKernelDesktopServicesBroker>
    } => {
      const [ct, st] = pair()
      core.attachTransport(st, { trusted: true, connectionId })
      const client = new KernelProtocolClient(ct)
      const broker = registerKernelDesktopServicesBroker(client, {
        services,
        hostRequestLedger: ledger,
        resolveSession: (kernelSessionId) => ({
          kernelSessionId,
          runtimeSessionId: 'rt-1',
          cwd: '/tmp/project',
          executionHost: 'local'
        }),
        evaluateDecision: async () => {
          throw new Error('unused')
        },
        memory: stubMemoryService()
      })
      return { ct, client, broker }
    }

    const conn1 = attachDesktopClient('conn-1')
    // Simulate transport dropping the host.response frame right after desktop finishes execution!
    conn1.ct.dropOutgoing = (line) => line.includes('"kind":"host.response"')
    await conn1.client.hello({
      hostCapabilities: [capability, 'wrapperJob.status'],
      hostInstanceId: 'desktop-instance-A'
    })

    const requestPromise = core.requestHost(capability, params, {
      sessionId: 'sess-1',
      runId: 'run-1'
    })
    await executed
    // Allow HostRequestLedger to settle the entry before disconnecting.
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
    assert.equal(executions, 1)

    await conn1.client.close()
    conn1.broker.close()

    // Reconnect SAME Desktop process (same hostInstanceId & shared HostRequestLedger).
    const conn2 = attachDesktopClient('conn-2')
    await conn2.client.hello({
      takeover: true,
      hostCapabilities: [capability, 'wrapperJob.status'],
      hostInstanceId: 'desktop-instance-A'
    })

    const reconciled = await requestPromise
    assert.deepEqual(reconciled, result)
    assert.equal(
      executions,
      1,
      `${capability}: must return cached ledger result with 0 duplicate executions`
    )
    conn2.broker.close()
    await conn2.client.close()

    // --- Case B: Desktop host RESTARTS (new hostInstanceId, empty ledger) -> fails closed ---
    const coreRestart = new KernelProtocolCore({
      kernelVersion: 'test',
      ompVersion: 'test',
      disconnectPolicy: 'wait-for-reconnect'
    })
    let restartExecutions = 0
    let markRestartStarted!: () => void
    const restartStarted = new Promise<void>((resolve) => {
      markRestartStarted = resolve
    })
    const [rt1, rs1] = pair()
    coreRestart.attachTransport(rs1, { trusted: true, connectionId: 'old-host' })
    const oldClient = new KernelProtocolClient(rt1)
    oldClient.registerHostHandler(capability, () => {
      restartExecutions += 1
      markRestartStarted()
      return new Promise<JsonValue>(() => undefined)
    })
    await oldClient.hello({ hostCapabilities: [capability], hostInstanceId: 'desktop-old' })

    const restartPromise = coreRestart.requestHost(capability, params, {
      sessionId: 'sess-1',
      runId: 'run-2'
    })
    await restartStarted
    await oldClient.close()

    const [rt2, rs2] = pair()
    coreRestart.attachTransport(rs2, { trusted: true, connectionId: 'new-host' })
    const newClient = new KernelProtocolClient(rt2)
    newClient.registerHostHandler(capability, () => {
      restartExecutions += 1
      return result
    })
    await newClient.hello({
      takeover: true,
      hostCapabilities: [capability],
      hostInstanceId: 'desktop-restarted'
    })

    await assert.rejects(restartPromise, (err) =>
      isUnconfirmedAfterDisconnectError(err, capability)
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
    assert.equal(
      restartExecutions,
      1,
      `${capability}: host restart must fail closed with 0 replay executions`
    )
    await newClient.close()
  }
})

test('P1 #10: skill_run and script tools derive deterministic bounded requestIds from toolCallId', async () => {
  const seenSkillRun: string[] = []
  const seenScriptTool: string[] = []
  const skillTool = buildSkillRunTool(
    async (_method, params) => {
      seenSkillRun.push(String((params as Record<string, unknown>).requestId))
      return {
        envId: 'env-1',
        resolvedCommand: '/bin/python run.py',
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        truncated: { stdout: false, stderr: false },
        durationMs: 1,
        warnings: []
      }
    },
    { runtimeSessionId: 'sess-det' }
  )
  const [scriptTool] = buildScriptTools(
    [
      {
        name: 'my_script',
        skill: 'demo',
        attachTo: ['main'],
        description: 'test',
        parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
        approval: 'read'
      }
    ],
    async (_method, params) => {
      seenScriptTool.push(String((params as Record<string, unknown>).requestId))
      return { ok: true, output: { ok: true }, warnings: [] }
    },
    { runtimeSessionId: 'sess-det' }
  )

  const ctx = { cwd: '/tmp/project', recentUserImages: () => [] }
  await skillTool.execute(
    'tc-same-1',
    { skill: 'echo', script: 'run.py' },
    undefined,
    ctx,
    undefined
  )
  await skillTool.execute(
    'tc-same-1',
    { skill: 'echo', script: 'run.py' },
    undefined,
    ctx,
    undefined
  )
  await skillTool.execute(
    'tc-diff-2',
    { skill: 'echo', script: 'run.py' },
    undefined,
    ctx,
    undefined
  )
  await skillTool.execute('x'.repeat(700), { skill: 'echo', script: 'run.py' }, undefined, ctx)

  assert.equal(seenSkillRun[0], seenSkillRun[1])
  assert.notEqual(seenSkillRun[0], seenSkillRun[2])
  assert.ok(seenSkillRun[3]!.length <= 512)

  await scriptTool!.execute('tc-script-1', {}, undefined, ctx, undefined)
  await scriptTool!.execute('tc-script-1', {}, undefined, ctx, undefined)
  await scriptTool!.execute('tc-script-2', {}, undefined, ctx, undefined)
  assert.equal(seenScriptTool[0], seenScriptTool[1])
  assert.notEqual(seenScriptTool[0], seenScriptTool[2])
})

test('P1 #10: all 11 agentRun.* notifications deduplicate replayed frameIds across reconnect', async () => {
  const allAgentRunMethods = Object.values(AGENT_RUN_HOST_METHODS)
  assert.equal(allAgentRunMethods.length, 11)
  for (const method of allAgentRunMethods) {
    assert.equal(hostCapabilityReconnectPolicy(method), 'resume-same-host', method)
    assert.ok(method in KERNEL_HOST_CAPABILITY_REGISTRY)
  }

  let appendedEvents = 0
  let notifications = 0
  let transcriptStarts = 0
  const handlers = agentRunHostHandlers({
    resolveSession: () => ({ phiSessionId: 'phi-1', cwd: '/tmp/project' }),
    appendToSession: (_id, event) => {
      appendedEvents += 1
      return event
    },
    sendToWindow: () => undefined,
    isAppFocused: () => false,
    showOsNotification: () => {
      notifications += 1
    },
    redact: (text) => text,
    persistStepOutput: () => null,
    redactValue: (value) => value,
    markReported: () => undefined,
    clearReported: () => undefined,
    deliverHostRun: () => false,
    transcript: {
      recordStart: () => {
        transcriptStarts += 1
      },
      recordEvent: () => undefined,
      recordFinish: () => undefined
    }
  })

  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    disconnectPolicy: 'wait-for-reconnect'
  })

  const wireClient = (
    connectionId: string
  ): { ct: PairedTransport; client: KernelProtocolClient } => {
    const [ct, st] = pair()
    core.attachTransport(st, { trusted: true, connectionId })
    const client = new KernelProtocolClient(ct)
    for (const [method, handler] of Object.entries(handlers)) {
      client.registerHostHandler(
        method,
        (params, ctx) => handler(params, { frameId: ctx.frameId }) as Promise<JsonValue>
      )
    }
    return { ct, client }
  }

  const c1 = wireClient('notice-c1')
  c1.ct.dropOutgoing = (line) => line.includes('"kind":"host.response"')
  await c1.client.hello({
    hostCapabilities: [...allAgentRunMethods],
    hostInstanceId: 'desktop-notice-host'
  })

  const finishedPromise = core.requestHost(
    'agentRun.finished',
    {
      originSessionId: 'sess-1',
      run: {
        id: 'ar-1',
        agent: 'researcher',
        task: 'check',
        state: 'done',
        background: true,
        startedAt: 1000,
        completedAt: 2000
      }
    },
    { sessionId: 'sess-1' }
  )
  const transcriptStartPromise = core.requestHost(
    'agentRun.transcriptStart',
    {
      originSessionId: 'sess-1',
      childRunKey: 'child-1',
      runId: 'ar-1',
      task: 'check'
    },
    { sessionId: 'sess-1' }
  )

  await new Promise<void>((resolve) => setTimeout(resolve, 25))
  assert.equal(appendedEvents, 1)
  assert.equal(notifications, 1)
  assert.equal(transcriptStarts, 1)

  await c1.client.close()

  const c2 = wireClient('notice-c2')
  await c2.client.hello({
    takeover: true,
    hostCapabilities: [...allAgentRunMethods],
    hostInstanceId: 'desktop-notice-host'
  })

  assert.deepEqual(await finishedPromise, { ok: true })
  assert.deepEqual(await transcriptStartPromise, { ok: true })
  assert.equal(appendedEvents, 1, 'replayed agentRun.finished must not duplicate timeline events')
  assert.equal(notifications, 1, 'replayed agentRun.finished must not duplicate OS notifications')
  assert.equal(
    transcriptStarts,
    1,
    'replayed agentRun.transcriptStart must not duplicate transcript starts'
  )
  await c2.client.close()
})

// ============================================================================
// P1 #11b/c: Worker session.abort convergence + ProtocolCore sendEncoded close
// ============================================================================

test('P1 #11b: session.abort awaits run convergence, bounds wedged runs, and survives childAbort failures', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'phi-b2-abort-'))
  try {
    const context = {
      controllerGeneration: 1,
      connectionId: 'desktop-conn',
      trusted: true,
      protocolMinor: 4,
      hostCapabilities: new Set<string>()
    }
    const req = (
      method: string,
      sessionId?: string
    ): {
      kind: 'request'
      id: string
      method: string
      params: Record<string, never>
      generation: number
      sessionId?: string
    } => ({
      kind: 'request' as const,
      id: `req-${method}-${Math.random()}`,
      method,
      params: {},
      generation: 1,
      ...(sessionId ? { sessionId } : {})
    })

    // Case 1: Normal abort where prompt settles shortly after session.abort worker call.
    let finishNormalPrompt!: () => void
    const adapter1 = createWorkerKernelAdapter({
      agentDir: cwd,
      abortConvergenceTimeoutMs: 500,
      processStartedAt: 'test-proc-1',
      acquireSessionLockGuard: () => ({ acquired: true, release: () => undefined }),
      readSessionState: () => ({ cwd, isStreaming: false, messages: [] }),
      callWorker: async (method) => {
        if (method === 'session.prompt') {
          await new Promise<void>((resolve) => {
            finishNormalPrompt = resolve
          })
          return undefined
        }
        if (method === 'session.abort') {
          setTimeout(() => finishNormalPrompt(), 25)
          return undefined
        }
        return undefined
      }
    })
    const created1 = (await adapter1.handlers['session.create']!(
      {
        cwd,
        model: { provider: 'p', id: 'm' },
        sessionManager: { kind: 'persistent' }
      },
      context,
      req('session.create')
    )) as { sessionId: string }

    const started1 = await adapter1.handlers['session.prompt']!(
      { text: 'work', clientRunKey: 'k1' },
      context,
      req('session.prompt', created1.sessionId)
    )
    assert.ok(started1 && typeof started1 === 'object' && 'runId' in started1)
    const abortRes1 = await adapter1.handlers['session.abort']!(
      {},
      context,
      req('session.abort', created1.sessionId)
    )
    assert.deepEqual(abortRes1, { cancelled: true })
    const snap1 = (await adapter1.handlers['session.snapshot']!(
      {},
      context,
      req('session.snapshot', created1.sessionId)
    )) as { activeRunId?: string; lastRun?: { status: string } }
    assert.equal(
      snap1.activeRunId,
      undefined,
      'immediate snapshot must see converged terminal state'
    )
    assert.equal(snap1.lastRun?.status, 'cancelled')
    await adapter1.closeAll()

    // Case 2: Wedged tool refuses to exit AND child stop throws -> session.abort still converges & returns { cancelled: true }.
    const diagnostics: string[] = []
    const adapter2 = createWorkerKernelAdapter({
      agentDir: cwd,
      abortConvergenceTimeoutMs: 40,
      abortChildrenTimeoutMs: 40,
      processStartedAt: 'test-proc-2',
      acquireSessionLockGuard: () => ({ acquired: true, release: () => undefined }),
      diagnostic: (msg) => diagnostics.push(msg),
      readSessionState: () => ({ cwd, isStreaming: false, messages: [] }),
      callWorker: async (method, params, services) => {
        if (method === 'session.prompt') {
          return new Promise(() => undefined)
        }
        if (method === 'agentRun.start') {
          const p = params as { sessionId: string; requestId: string; task: string }
          const admission = services?.agentRuns?.admission(p.sessionId)
          await admission?.accept('child-1', {
            requestId: p.requestId,
            agent: 'worker',
            task: p.task,
            background: true,
            origin: 'host',
            runner: async () => ({ text: '', toolCalls: 0 })
          })
          await admission?.started('child-1', {
            id: 'child-1',
            agent: 'worker',
            task: p.task,
            state: 'running',
            background: true,
            origin: 'host',
            startedAt: Date.now()
          })
          return { runId: 'child-1' }
        }
        if (method === 'agentRuns.list') {
          return [
            {
              id: 'child-1',
              agent: 'worker',
              task: 'child work',
              state: 'running',
              background: true,
              origin: 'host',
              startedAt: Date.now()
            }
          ]
        }
        if (method === 'agentRun.stop') {
          throw new Error('child stop exploded')
        }
        return undefined
      }
    })
    const created2 = (await adapter2.handlers['session.create']!(
      {
        cwd,
        model: { provider: 'p', id: 'm' },
        sessionManager: { kind: 'persistent' }
      },
      context,
      req('session.create')
    )) as { sessionId: string }

    await adapter2.handlers['session.prompt']!(
      { text: 'wedged', clientRunKey: 'k2' },
      context,
      req('session.prompt', created2.sessionId)
    )
    await adapter2.handlers['agentRuns.start']!(
      { agent: 'worker', task: 'child work', requestId: 'req-child-1' },
      context,
      req('agentRuns.start', created2.sessionId)
    )

    const t0 = performance.now()
    const abortRes2 = await adapter2.handlers['session.abort']!(
      {},
      context,
      req('session.abort', created2.sessionId)
    )
    const elapsed = performance.now() - t0
    assert.deepEqual(abortRes2, { cancelled: true })
    assert.ok(elapsed < 1000, `session.abort must be bounded, took ${elapsed}ms`)
    assert.ok(
      diagnostics.some((line) => line.includes('Child abort during session.abort failed')),
      'child abort failure should be logged via diagnostic'
    )
    const snap2 = (await adapter2.handlers['session.snapshot']!(
      {},
      context,
      req('session.snapshot', created2.sessionId)
    )) as { activeRunId?: string; lastRun?: { status: string } }
    assert.equal(snap2.activeRunId, undefined)
    assert.equal(snap2.lastRun?.status, 'cancelled')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('P1 #11c: KernelProtocolCore.sendEncoded closes and detaches transport when transport.send throws', async () => {
  const detachedGenerations: number[] = []
  let transportClosed = false
  let throwOnNextSend = false

  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    disconnectPolicy: 'wait-for-reconnect',
    controllerLifecycle: {
      onControllerDetached: (gen) => {
        detachedGenerations.push(gen)
      }
    }
  })

  const [ct, st] = pair()
  const originalSend = st.send.bind(st)
  const originalClose = st.close.bind(st)
  st.send = (line: string) => {
    if (throwOnNextSend) throw new Error('EPIPE broken pipe')
    originalSend(line)
  }
  st.close = () => {
    transportClosed = true
    originalClose()
  }

  core.attachTransport(st, { trusted: true, connectionId: 'broken-conn' })
  const client = new KernelProtocolClient(ct)
  await client.hello({ hostCapabilities: [] })

  // Next event write throws EPIPE -> core must detach controller and close transport!
  throwOnNextSend = true
  core.emitEvent('run.completed', { runId: 'r1', status: 'completed' }, { sessionId: 's1' })

  assert.equal(transportClosed, true, 'broken transport must be explicitly closed on send error')
  assert.deepEqual(detachedGenerations, [1], 'controller must be detached on send error')

  // A replacement connection can now connect cleanly without being blocked by the dead socket.
  const [ct2, st2] = pair()
  core.attachTransport(st2, { trusted: true, connectionId: 'fresh-conn' })
  const client2 = new KernelProtocolClient(ct2)
  const greeting = await client2.hello({ hostCapabilities: [] })
  assert.equal(greeting.controllerGeneration, 2)
  await client2.close()
})

// ============================================================================
// P2 #14: remote-job.ts launch-phase preflight cancellation
// ============================================================================

test('P2 #14: startRemoteWrapperComposition aborts runPreflight promptly on cancel()', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-b2-remote-job-'))
  try {
    const wrapperDir = join(workDir, 'wrappers', 'demo')
    mkdirSync(wrapperDir, { recursive: true })
    writeFileSync(join(wrapperDir, 'main.nf'), 'workflow {}\n')
    const entry = {
      manifest: {
        id: 'demo/wrapper',
        name: 'Demo',
        description: 'Demo',
        version: '1.0.0',
        params: {}
      },
      wrapperDir,
      componentDir: wrapperDir
    } as unknown as WrapperCompositionEntry

    let preflightSignal: AbortSignal | undefined
    let preflightStarted!: () => void
    const preflightStartedPromise = new Promise<void>((resolve) => {
      preflightStarted = resolve
    })
    const outputs: string[] = []

    const fakeSession = {
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      execBounded: async (_cmd: string, options: { signal?: AbortSignal }) => {
        preflightSignal = options.signal
        preflightStarted()
        return new Promise<never>((_resolve, reject) => {
          const onAbort = (): void => reject(new Error('preflight aborted'))
          if (options.signal?.aborted) onAbort()
          else options.signal?.addEventListener('abort', onAbort, { once: true })
        })
      },
      exists: async () => false,
      readTextFile: async () => '',
      writeTextFile: async () => undefined,
      mkdirp: async () => undefined,
      close: async () => undefined
    } as unknown as RemoteSshSession

    const proc = startRemoteWrapperComposition({
      runId: 'run-preflight-cancel',
      entry,
      params: {},
      profile: 'singularity',
      wrappersRoot: join(workDir, 'wrappers'),
      onOutput: (chunk) => outputs.push(chunk),
      target: {
        connection: { host: 'hpc.example.org', username: 'user' } as never,
        workspaceRoot: '/work/phi',
        connectImpl: async () => fakeSession
      }
    })

    await preflightStartedPromise
    assert.ok(preflightSignal, 'runPreflight must forward control.signal to session.execBounded')
    assert.equal(preflightSignal.aborted, false)

    const t0 = performance.now()
    proc.cancel()
    const result = await proc.done
    const elapsed = performance.now() - t0

    assert.equal(preflightSignal.aborted, true)
    assert.equal(result.success, false)
    assert.equal(result.cancelled, true)
    assert.ok(elapsed < 1000, `preflight cancel must finish promptly, took ${elapsed}ms`)
    assert.equal(
      outputs.some((line) => line.includes('cluster check failed')),
      false,
      'cancelled preflight must not log false cluster check failure'
    )
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

// ============================================================================
// P2 #15: SESSION_BUSY retry window, session.compact timeout, toolcall_end partialJson
// ============================================================================

test('P2 #15: SESSION_BUSY retry window retries 5 times (1550ms schedule) and respects AbortSignal', async () => {
  assert.deepEqual(DEFAULT_SNAPSHOT_BUSY_RETRY_BACKOFF_MS, [50, 100, 200, 400, 800])

  const recordedSleeps: number[] = []
  let attempts = 0
  const fakeClient: KernelSessionClient = {
    request: async () => {
      attempts += 1
      if (attempts <= 5) {
        throw new KernelClientError({ code: 'SESSION_BUSY', message: 'busy' })
      }
      return { sessionId: 's1', messages: [] }
    },
    subscribe: async () => ({}),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  }

  const snapshot = await snapshotSameInstanceWithRetry({
    isCurrent: () => true,
    client: fakeClient,
    kernelSessionId: 's1',
    sleep: async (ms) => {
      recordedSleeps.push(ms)
    }
  })
  assert.deepEqual(snapshot, { sessionId: 's1', messages: [] })
  assert.equal(attempts, 6)
  assert.deepEqual(recordedSleeps, [50, 100, 200, 400, 800])

  // Respects caller AbortSignal during backoff.
  const abortController = new AbortController()
  let abortAttempts = 0
  await assert.rejects(
    snapshotSameInstanceWithRetry({
      isCurrent: () => true,
      client: {
        ...fakeClient,
        request: async () => {
          abortAttempts += 1
          throw new KernelClientError({ code: 'SESSION_BUSY', message: 'busy' })
        }
      },
      kernelSessionId: 's1',
      signal: abortController.signal,
      sleep: async (_ms, signal) => {
        abortController.abort(new Error('caller cancelled retry'))
        signal.throwIfAborted()
      }
    }),
    /caller cancelled retry/
  )
  assert.equal(abortAttempts, 1)
})

test('P2 #15: session.compact uses dedicated 300s compactMs bucket instead of 90s lifecycle bucket', () => {
  assert.equal(DEFAULT_KERNEL_RPC_TIMEOUTS.controlMs, 20_000)
  assert.equal(DEFAULT_KERNEL_RPC_TIMEOUTS.sessionLifecycleMs, 90_000)
  assert.equal(DEFAULT_KERNEL_RPC_TIMEOUTS.compactMs, 300_000)

  assert.equal(kernelRpcTimeoutMs('session.compact'), 300_000)
  assert.equal(kernelRpcTimeoutMs('session.compact', { compactMs: 420_000 }), 420_000)
  assert.equal(kernelRpcTimeoutMs('session.open'), 90_000)
  assert.equal(kernelRpcTimeoutMs('session.snapshot'), 20_000)
  assert.equal(kernelRpcTimeoutMs('agentRuns.wait'), undefined)
})

test('P2 #15: StreamingWireEncoder strips partialJson from toolcall_end while preserving arguments and round-trip reconstruction', () => {
  const encoder = new StreamingWireEncoder()
  const largePayload = 'x'.repeat(20_000)
  const rawArgs = { content: largePayload, partialJson: 'user-arg-must-survive' }
  const inputToolCall = {
    type: 'toolCall',
    id: 'tc-1',
    name: 'write',
    arguments: rawArgs,
    partialJson: JSON.stringify(rawArgs),
    intent: 'write file'
  }

  encoder.encode({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'start',
      partial: { role: 'assistant', content: [] }
    }
  })
  encoder.encode({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_start',
      contentIndex: 0,
      toolCallId: 'tc-1',
      toolName: 'write'
    }
  })
  const encodedEnd = encoder.encode({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: inputToolCall
    }
  }) as {
    assistantMessageEvent: {
      type: string
      toolCall: Record<string, JsonValue>
    }
  }

  assert.equal(encodedEnd.assistantMessageEvent.type, 'toolcall_end')
  assert.equal('partialJson' in encodedEnd.assistantMessageEvent.toolCall, false)
  assert.deepEqual(encodedEnd.assistantMessageEvent.toolCall.arguments, rawArgs)
  // Original caller object must not be mutated.
  assert.equal(typeof inputToolCall.partialJson, 'string')

  // Also test fallback path where toolCall comes from payload.message.content[contentIndex].
  const fallbackEnd = encoder.encode({
    type: 'message_update',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc-2',
          name: 'edit',
          arguments: { path: 'a.ts' },
          partialJson: '{"path":"a.ts"}'
        }
      ]
    },
    assistantMessageEvent: {
      type: 'toolcall_end',
      contentIndex: 0
    }
  }) as {
    assistantMessageEvent: {
      toolCall: Record<string, JsonValue>
    }
  }
  assert.equal('partialJson' in fallbackEnd.assistantMessageEvent.toolCall, false)
  assert.deepEqual(fallbackEnd.assistantMessageEvent.toolCall.arguments, { path: 'a.ts' })

  // Decoder reconstructs cleanly without partialJson on toolcall_end.
  const acc = new StreamingMessageAccumulator()
  const projected = acc.projectForDesktop(encodedEnd) as {
    assistantMessageEvent: { toolCall: { arguments: unknown } }
  }
  assert.deepEqual(projected.assistantMessageEvent.toolCall.arguments, rawArgs)
})

// ============================================================================
// Adversarial Review Fixes (#1-#6)
// ============================================================================

test('Review Fix #1 & #6: wedged session.prompt converges KernelProtocolCore on abort timeout, emits run.completed, allows follow-up prompt, and never clobbers already-terminal memory runs', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'phi-b2-wedged-core-'))
  try {
    let releaseWedgedPrompt!: () => void
    let promptCalls = 0
    const adapter = createWorkerKernelAdapter({
      agentDir: cwd,
      abortConvergenceTimeoutMs: 40,
      abortChildrenTimeoutMs: 40,
      processStartedAt: 'test-proc-wedged',
      acquireSessionLockGuard: () => ({ acquired: true, release: () => undefined }),
      readSessionState: () => ({ cwd, isStreaming: false, messages: [] }),
      callWorker: async (method) => {
        if (method === 'session.prompt') {
          promptCalls += 1
          if (promptCalls === 1) {
            await new Promise<void>((resolve) => {
              releaseWedgedPrompt = resolve
            })
          }
          return undefined
        }
        return undefined
      }
    })
    const core = new KernelProtocolCore({
      kernelVersion: 'test',
      ompVersion: 'test',
      disconnectPolicy: 'wait-for-reconnect',
      handlers: adapter.handlers
    })
    const unbind = adapter.bind(core)
    const [ct, st] = pair()
    core.attachTransport(st, { trusted: true, connectionId: 'desktop-1' })
    const client = new KernelProtocolClient(ct)
    const runCompletedEvents: Array<{ runId: string; status: string }> = []
    client.onEvent((event: KernelEventFrame) => {
      if (event.type === 'run.completed' && event.payload && typeof event.payload === 'object') {
        const payload = event.payload as { runId?: string; status?: string }
        if (payload.runId && payload.status) {
          runCompletedEvents.push({ runId: payload.runId, status: payload.status })
        }
      }
    })
    await client.hello({ hostCapabilities: [] })

    const created = (await client.request('session.create', {
      cwd,
      model: { provider: 'p', id: 'm' },
      sessionManager: { kind: 'persistent' }
    })) as { sessionId: string }

    // 1. Start a wedged prompt that ignores session.abort.
    const started1 = (await client.request(
      'session.prompt',
      { text: 'wedged run', clientRunKey: 'key-wedged-1' },
      { sessionId: created.sessionId }
    )) as { accepted: true; runId: string }
    assert.equal(core.hasActiveRuns(), true)

    // 2. Abort triggers bounded convergence timeout -> must force-complete in KernelProtocolCore!
    const aborted = await client.request('session.abort', {}, { sessionId: created.sessionId })
    assert.deepEqual(aborted, { cancelled: true })
    await new Promise<void>((resolve) => setTimeout(resolve, 15))

    assert.equal(
      core.hasActiveRuns(),
      false,
      'KernelProtocolCore.activeRuns must clear after abort convergence timeout'
    )
    assert.deepEqual(runCompletedEvents, [{ runId: started1.runId, status: 'cancelled' }])

    const snapshot = (await client.request(
      'session.snapshot',
      {},
      { sessionId: created.sessionId }
    )) as { activeRunId?: string; lastRun?: { runId: string; status: string } }
    assert.equal(snapshot.activeRunId, undefined)
    assert.deepEqual(snapshot.lastRun, { runId: started1.runId, status: 'cancelled' })

    const waitForRunCompletedCount = async (expected: number, timeoutMs = 2_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (runCompletedEvents.length < expected) {
        if (Date.now() > deadline) {
          throw new Error(
            `Timed out waiting for ${expected} run.completed events (got ${runCompletedEvents.length})`
          )
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
      }
    }

    // 3. Follow-up session.prompt on the SAME session succeeds (no permanent SESSION_BUSY!).
    const started2 = (await client.request(
      'session.prompt',
      { text: 'next prompt', clientRunKey: 'key-followup-2' },
      { sessionId: created.sessionId }
    )) as { accepted: true; runId: string }
    await waitForRunCompletedCount(2)
    assert.equal(core.hasActiveRuns(), false)
    assert.deepEqual(runCompletedEvents, [
      { runId: started1.runId, status: 'cancelled' },
      { runId: started2.runId, status: 'completed' }
    ])

    // 4. Late resolution of the original wedged prompt is safely deduplicated.
    releaseWedgedPrompt()
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    assert.equal(runCompletedEvents.length, 2)

    // 5. Fix #6: memory session already-terminal run is NOT overwritten by a late session.abort.
    const memCreated = (await client.request('session.create', {
      cwd,
      model: { provider: 'p', id: 'm' },
      sessionManager: { kind: 'memory' }
    })) as { sessionId: string }
    await client.request(
      'session.prompt',
      { text: 'fast mem prompt', clientRunKey: 'mem-key-1' },
      { sessionId: memCreated.sessionId }
    )
    await waitForRunCompletedCount(3)
    await client.request('session.abort', {}, { sessionId: memCreated.sessionId })
    // Re-submitting same clientRunKey must still report status='completed', not 'cancelled'.
    await assert.rejects(
      client.request(
        'session.prompt',
        { text: 'fast mem prompt', clientRunKey: 'mem-key-1' },
        { sessionId: memCreated.sessionId }
      ),
      (error: unknown) =>
        error instanceof KernelClientError &&
        error.code === 'DUPLICATE_REQUEST' &&
        typeof error.detail === 'object' &&
        error.detail !== null &&
        !Array.isArray(error.detail) &&
        error.detail.status === 'completed'
    )

    unbind()
    await adapter.closeAll()
    await client.close()
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('Review Fix #2: remote launch aborts in-flight connect (closing late session), input probe, and shared-asset storage probe', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-b2-launch-cancel-'))
  try {
    const wrapperDir = join(workDir, 'wrappers', 'demo')
    mkdirSync(wrapperDir, { recursive: true })
    writeFileSync(join(wrapperDir, 'main.nf'), 'workflow {}\n')
    const entry = {
      manifest: {
        id: 'demo/wrapper',
        name: 'Demo',
        description: 'Demo',
        version: '1.0.0',
        params: {},
        outputs: {
          idx: {
            path: 'index.out',
            primary: true,
            sharedAsset: { kind: 'demo_index', keyParams: [] }
          }
        }
      },
      wrapperDir,
      componentDir: wrapperDir
    } as unknown as WrapperCompositionEntry

    // 2a. Cancel while connect() is pending -> resolves cancelled immediately & closes late session.
    let resolveLateConnect!: (session: RemoteSshSession) => void
    let lateClosed = false
    const lateSession = {
      close: async () => {
        lateClosed = true
      }
    } as unknown as RemoteSshSession

    const proc = startRemoteWrapperComposition({
      runId: 'run-connect-cancel',
      entry,
      params: {},
      profile: 'singularity',
      wrappersRoot: join(workDir, 'wrappers'),
      target: {
        connection: { host: 'hpc.example.org', username: 'user' } as never,
        workspaceRoot: '/work/phi',
        connectImpl: () =>
          new Promise<RemoteSshSession>((resolve) => {
            resolveLateConnect = resolve
          })
      }
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    const t0 = performance.now()
    proc.cancel()
    const result = await proc.done
    assert.equal(result.cancelled, true)
    assert.ok(performance.now() - t0 < 500)
    resolveLateConnect(lateSession)
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
    assert.equal(lateClosed, true, 'late-resolved SSH session after cancel must be closed')

    // 2b. Cancel while checkRemoteWrapperInputs probe is in flight.
    let probeSignal: AbortSignal | undefined
    const probeAbort = new AbortController()
    const probeSession = {
      exec: async () => new Promise(() => undefined),
      execBounded: async (_cmd: string, opts: { signal?: AbortSignal }) => {
        probeSignal = opts.signal
        return new Promise<never>((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('probe aborted')), {
            once: true
          })
        })
      }
    } as unknown as RemoteSshSession
    const probePromise = checkRemoteWrapperInputs(
      probeSession,
      [
        {
          id: 'reads',
          kind: 'path',
          source: 'remote',
          userValue: '/data/a.fq',
          localPaths: [],
          remotePaths: ['/data/a.fq']
        }
      ],
      { signal: probeAbort.signal }
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    assert.ok(probeSignal)
    probeAbort.abort(new Error('cancel input probe'))
    await assert.rejects(probePromise, /probe aborted|cancel input probe/)

    // 2c. Cancel while prepareRemoteSharedAssetRun storage probe is in flight.
    const sharedAbort = new AbortController()
    const hangingSession = {
      exec: async () => new Promise(() => undefined)
    } as unknown as RemoteSshSession
    const sharedPromise = prepareRemoteSharedAssetRun({
      session: hangingSession,
      entry,
      params: {},
      profile: 'singularity',
      hostProfileId: 'unconfigured-host',
      remoteTarget: {
        connection: { host: 'hpc.example.org', username: 'user' } as never,
        workspaceRoot: '/work/phi'
      },
      agentDir: workDir,
      signal: sharedAbort.signal
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    sharedAbort.abort(new Error('cancel shared asset prep'))
    await assert.rejects(sharedPromise, /cancel shared asset prep/)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('Review Fix #4: BrowserToolHostCoordinator.execute honors both control.signal and distinct external signal', async () => {
  let agentSignal: AbortSignal | undefined
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  const coordinator = new BrowserToolHostCoordinator({
    resolveActiveRun: () => ({ runId: 'main-run', cancelled: false }),
    executeAgent: (_input, signal) => {
      agentSignal = signal
      markStarted()
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
          once: true
        })
      })
    }
  })
  const childControlAbort = new AbortController()
  const hostRequestAbort = new AbortController()

  const execution = coordinator.execute(
    {
      originSessionId: 'rt-1',
      requestId: 'req-both',
      toolCallId: 'tc-both',
      command: { type: 'snapshot', requestId: 'req-both', tabId: 'tab-1' }
    },
    {
      runId: 'child-run-1',
      signal: childControlAbort.signal,
      allowTypeText: false,
      assertCurrent: () => undefined
    },
    hostRequestAbort.signal
  )
  await started
  assert.ok(agentSignal)
  assert.equal(agentSignal.aborted, false)

  // Aborting ONLY the external host-request signal while childControlAbort stays live must still abort!
  hostRequestAbort.abort(new Error('host request cancelled'))
  await assert.rejects(execution, /host request cancelled/)
  assert.equal(childControlAbort.signal.aborted, false)
  assert.equal(agentSignal.aborted, true)
})

test('Review Fix #5: synchronous transport.send throw during resume of offline fail-if-dispatched request does NOT prematurely fail it', async () => {
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    disconnectPolicy: 'wait-for-reconnect'
  })

  // Connect and disconnect initial client so kernel enters offline grace with no controller.
  const [t0, s0] = pair()
  core.attachTransport(s0, { trusted: true, connectionId: 'c0' })
  const c0 = new KernelProtocolClient(t0)
  await c0.hello({ hostCapabilities: ['environments.build'] })
  await c0.close()

  // Queue a fail-if-dispatched request while offline (dispatched === false).
  const offlinePending = core.requestHost(
    'environments.build',
    { runtimeSessionId: 'sess-1', cwd: '/tmp/project', ref: 'phi:python@1' },
    { sessionId: 'sess-1', runId: 'run-1' }
  )

  // Reconnect client 1 whose server transport throws synchronously on host.request send!
  const [t1, s1] = pair()
  const origSend1 = s1.send.bind(s1)
  s1.send = (line: string) => {
    if (line.includes('"kind":"host.request"')) {
      throw new Error('EPIPE on resume send')
    }
    origSend1(line)
  }
  core.attachTransport(s1, { trusted: true, connectionId: 'c1-broken' })
  const c1 = new KernelProtocolClient(t1)
  // Broken transport closes synchronously during resume -> hello may reject with transport closed.
  await c1
    .hello({ takeover: true, hostCapabilities: ['environments.build'] })
    .catch(() => undefined)

  // The offline request was NEVER dispatched -> must still be pending, NOT rejected as unconfirmed!
  let settledEarly = false
  void offlinePending.then(
    () => {
      settledEarly = true
    },
    () => {
      settledEarly = true
    }
  )
  await new Promise<void>((resolve) => setTimeout(resolve, 15))
  assert.equal(settledEarly, false, 'failed resume send must not mark offline request dispatched')

  // Healthy client 2 reconnects and executes the queued request cleanly.
  const [t2, s2] = pair()
  core.attachTransport(s2, { trusted: true, connectionId: 'c2-healthy' })
  const c2 = new KernelProtocolClient(t2)
  c2.registerHostHandler('environments.build', () => ({
    status: 'ready',
    ref: 'phi:python@1',
    envId: 'env-1',
    message: 'ready'
  }))
  await c2.hello({ takeover: true, hostCapabilities: ['environments.build'] })

  const result = await offlinePending
  assert.deepEqual(result, {
    status: 'ready',
    ref: 'phi:python@1',
    envId: 'env-1',
    message: 'ready'
  })
  await c1.close()
  await c2.close()
})
