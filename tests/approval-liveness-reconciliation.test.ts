import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'

// Stub Electron so tool-approval.ts can be exercised directly inside Node's test runner.
const electronMockUrl = 'phi-test:approval-liveness-electron'
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: electronMockUrl, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url !== electronMockUrl) return nextLoad(url, context)
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        const state = { focusedWindow: null, windows: [] };
        export const BrowserWindow = {
          getFocusedWindow() { return state.focusedWindow; },
          getAllWindows() { return state.windows; }
        };
        export const __electronMock = state;
      `
    }
  }
})

import { IPC } from '../src/shared/ipcChannels'
import {
  APPROVAL_RECONCILIATION_PROTOCOL_MINOR,
  PHI_KERNEL_PROTOCOL_VERSION,
  encodeFrame,
  parseFrame,
  type JsonValue,
  type KernelEventFrame,
  type KernelRequestFrame,
  type KernelResponseFrame,
  type ParsedFrame
} from '../src/shared/kernel-protocol'
import { KernelApprovalTracker } from '../src/kernel/host/approval-tracker'
import {
  KernelProtocolCore,
  type FrameTransport,
  type KernelMethodHandlers
} from '../src/kernel/protocol'
import { KernelClientError } from '../src/main/agent/engine/kernel-client'
import { KernelSessionFactory } from '../src/main/agent/engine/kernel-session-factory'
import {
  approvalFromEvent,
  type KernelSessionClient,
  type SessionBinding
} from '../src/main/agent/engine/kernel-session-support'
import { projectKernelEvent } from '../src/main/agent/engine/kernel-event-projection'
import {
  SessionRoutingEngine,
  type RoutedSessionDriver,
  type RoutedSessionFactory,
  type RoutedSessionSink
} from '../src/main/agent/engine/session-routing-engine'
import type { PhiEngine, PhiSessionCreateParams } from '../src/main/agent/engine/types'
import { RuntimeToolApprovalCoordinator } from '../src/main/agent/runtime/runtime-tool-approval'
import { SessionRunnerRegistry } from '../src/main/agent/session/session-runner-registry'
import { createPhiSession, readSessionEvents } from '../src/main/agent/session/session-store'

const {
  cancelPendingApprovalById,
  cancelToolApprovals,
  createApprovalExtension,
  resolveToolApproval
} = await import('../src/main/agent/tool-approval')
const { createSessionCreationApprovalDependencies, createSessionCreationExtensionFactories } =
  await import('../src/main/agent/session/session-creation-approvals')
const { getPhiLogDir } = await import('../src/main/agent/app-logger')

class FakeWebContents extends EventEmitter {
  readonly sent: Array<{ channel: string; payload: unknown }> = []
  private destroyed = false

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
  }
}

class FakeWindow extends EventEmitter {
  readonly webContents = new FakeWebContents()
  private destroyed = false

  isDestroyed(): boolean {
    return this.destroyed
  }
}

class MemoryTransport implements FrameTransport {
  readonly sent: string[] = []
  private readonly lineListeners = new Set<(line: string) => void>()
  private readonly closeListeners = new Set<() => void>()
  closed = false

  send(line: string): void {
    if (this.closed) throw new Error('transport closed')
    this.sent.push(line)
  }

  onLine(callback: (line: string) => void): void {
    this.lineListeners.add(callback)
  }

  onClose(callback: () => void): void {
    this.closeListeners.add(callback)
  }

  receive(frame: ParsedFrame): void {
    const line = encodeFrame(frame)
    for (const listener of this.lineListeners) listener(line)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const listener of this.closeListeners) listener()
  }
}

function decode(line: string): ParsedFrame {
  const parsed = parseFrame(line)
  if (!('kind' in parsed)) assert.fail(`expected frame, got ${parsed.code}`)
  return parsed
}

function request(
  id: string,
  method: string,
  generation: number,
  params: JsonValue,
  correlation: Pick<KernelRequestFrame, 'sessionId' | 'runId'> = {}
): KernelRequestFrame {
  return { kind: 'request', id, method, generation, params, ...correlation }
}

async function sendRequest(
  transport: MemoryTransport,
  frame: KernelRequestFrame
): Promise<KernelResponseFrame> {
  const after = transport.sent.length
  transport.receive(frame)
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = transport.sent
      .slice(after)
      .map(decode)
      .find(
        (candidate): candidate is KernelResponseFrame =>
          candidate.kind === 'response' && candidate.id === frame.id
      )
    if (response) return response
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error(`Timed out waiting for response to ${frame.id}`)
}

async function hello(
  transport: MemoryTransport,
  options: { minor?: number; takeover?: boolean } = {}
): Promise<number> {
  const response = await sendRequest(
    transport,
    request(`hello-${Math.random().toString(36).slice(2)}`, 'kernel.hello', 0, {
      protocol: {
        major: PHI_KERNEL_PROTOCOL_VERSION.major,
        minor: options.minor ?? PHI_KERNEL_PROTOCOL_VERSION.minor
      },
      client: { name: 'approval-liveness-test', version: '1.0.0' },
      ...(options.takeover ? { takeover: true } : {})
    })
  )
  assert.equal(response.ok, true)
  return (response.result as { controllerGeneration: number }).controllerGeneration
}

function makeCore(
  handlers: KernelMethodHandlers = {},
  options: {
    replayCapacity?: number
    disconnectPolicy?: 'fail-pending' | 'wait-for-reconnect'
  } = {}
): KernelProtocolCore {
  return new KernelProtocolCore({
    kernelVersion: 'test-kernel',
    ompVersion: 'test-omp',
    kernelInstanceId: 'kernel-instance-1',
    disconnectPolicy: options.disconnectPolicy ?? 'wait-for-reconnect',
    replayCapacity: options.replayCapacity ?? 64,
    handlers,
    log: {}
  })
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

function legacyEngine(): PhiEngine {
  return {
    sessions: {
      create: async () => {
        throw new Error('legacy unused')
      },
      prompt: async () => {
        throw new Error('legacy unused')
      },
      abort: async () => ({}),
      dispose: async () => undefined,
      has: () => false,
      setModel: async () => ({}),
      setThinkingLevel: async () => ({}),
      rename: async () => ({}),
      contextUsage: async () => null,
      compact: async () => {
        throw new Error('legacy unused')
      },
      setAutoCompactionSettings: async () => {
        throw new Error('legacy unused')
      },
      enterPlanMode: async () => ({}),
      cancelPlanMode: async () => false
    },
    history: {
      list: async () => [],
      open: async () => ({}),
      fork: async () => {
        throw new Error('legacy unused')
      },
      discardFork: async () => undefined,
      rename: async () => undefined
    },
    events: {
      onSessionEvent: () => () => undefined,
      onSessionState: () => () => undefined,
      onToolApproval: () => () => undefined,
      respondToolApproval: async () => undefined
    },
    models: {},
    decisions: {},
    resources: {},
    mcp: {},
    memory: {},
    settings: {},
    host: {
      register: () => () => undefined
    },
    agentRuns: {},
    shellJobs: {},
    stop: async () => undefined
  } as unknown as PhiEngine
}

function createParams(sessionId: string): PhiSessionCreateParams {
  return {
    sessionId,
    cwd: '/project',
    agentDir: '/agent',
    model: { provider: 'openai', id: 'gpt-4.1', name: 'gpt-4.1', reasoning: false },
    sessionManager: { kind: 'persistent', cwd: '/project' },
    enableToolApproval: true
  }
}

afterEach(() => {
  cancelToolApprovals()
})

// ---------------------------------------------------------------------------
// 1. Kernel 3-State Tracker & Idempotent approval.respond
// ---------------------------------------------------------------------------

test('KernelApprovalTracker 3-state machine blocks concurrent delivery, rolls back on failure, and stays cancelled if cancelled while delivering', () => {
  const tracker = new KernelApprovalTracker(16)
  const event: KernelEventFrame = {
    kind: 'event',
    seq: 1,
    type: 'approval.requested',
    sessionId: 'sess-1',
    runId: 'run-1',
    payload: {
      approvalId: 'appr-1',
      toolCallId: 'tc-1',
      toolName: 'bash',
      input: {}
    }
  }
  tracker.add('appr-1', event, 1)
  assert.deepEqual(tracker.pendingIdsForSession('sess-1'), ['appr-1'])

  // pending -> delivering
  const first = tracker.beginAnswer('appr-1', 'approved', { sessionId: 'sess-1', generation: 1 })
  assert.ok('kind' in first && first.kind === 'deliver')

  // Concurrent second answer while delivering is rejected without double delivery
  const concurrent = tracker.beginAnswer('appr-1', 'approved', {
    sessionId: 'sess-1',
    generation: 1
  })
  assert.ok('code' in concurrent && concurrent.code === 'DUPLICATE_REQUEST')

  // Rollback delivering -> pending when handler fails
  assert.equal(tracker.rollbackAnswer('appr-1', first.token), true)
  assert.deepEqual(tracker.pendingIdsForSession('sess-1'), ['appr-1'])

  // Re-enter delivering, then cancel while delivering
  const second = tracker.beginAnswer('appr-1', 'approved', { sessionId: 'sess-1', generation: 1 })
  assert.ok('kind' in second && second.kind === 'deliver')
  const cancelled = tracker.cancelRun('sess-1', 'run-1')
  assert.equal(cancelled.length, 1)
  // Rollback after cancel must NOT restore to pending
  assert.equal(tracker.rollbackAnswer('appr-1', second.token), false)
  assert.deepEqual(tracker.pendingIdsForSession('sess-1'), [])
  const afterCancel = tracker.beginAnswer('appr-1', 'approved', {
    sessionId: 'sess-1',
    generation: 2
  })
  assert.ok('code' in afterCancel && afterCancel.code === 'CANCELLED')
})

test('KernelProtocolCore approval.respond prevents concurrent handler runs, rolls back on throw, and is idempotent across reconnects for same decision only', async () => {
  const gate = deferred<{ accepted: true }>()
  let workerInvocations = 0
  let failNext = false
  const core = makeCore({
    'events.subscribe': () => ({ subscribed: true, lastSeq: 0 }),
    'session.snapshot': (_params, _ctx, frame) => ({
      sessionId: frame.sessionId ?? 'sess-1',
      messages: [],
      cwd: '/project'
    }),
    'approval.respond': async () => {
      workerInvocations += 1
      if (failNext) {
        failNext = false
        throw new Error('transient worker error')
      }
      return gate.promise
    }
  })

  const first = new MemoryTransport()
  core.attachTransport(first, { trusted: true, connectionId: 'c1' })
  const gen1 = await hello(first)
  core.emitEvent(
    'approval.requested',
    { approvalId: 'appr-retry', toolCallId: 'tc-1', toolName: 'write', input: {} },
    { sessionId: 'sess-1', runId: 'run-1' }
  )

  // Snapshot for minor >= 3 exposes pendingApprovalIds
  const snapWithPending = await sendRequest(
    first,
    request('snap-1', 'session.snapshot', gen1, {}, { sessionId: 'sess-1' })
  )
  assert.equal(snapWithPending.ok, true)
  assert.deepEqual(
    (snapWithPending.result as { pendingApprovalIds?: string[] }).pendingApprovalIds,
    ['appr-retry']
  )

  // First attempt fails inside worker handler -> rolls back to pending
  failNext = true
  const failedResp = await sendRequest(
    first,
    request(
      'resp-fail',
      'approval.respond',
      gen1,
      { approvalId: 'appr-retry', decision: 'approved' },
      { sessionId: 'sess-1' }
    )
  )
  assert.equal(failedResp.ok, false)
  assert.equal(workerInvocations, 1)

  // Retry enters delivering; a concurrent request must be rejected while delivering
  first.receive(
    request(
      'resp-ok',
      'approval.respond',
      gen1,
      { approvalId: 'appr-retry', decision: 'approved' },
      { sessionId: 'sess-1' }
    )
  )
  await flushMicrotasks()
  const concurrentResp = await sendRequest(
    first,
    request(
      'resp-concurrent',
      'approval.respond',
      gen1,
      { approvalId: 'appr-retry', decision: 'approved' },
      { sessionId: 'sess-1' }
    )
  )
  assert.equal(concurrentResp.ok, false)
  assert.equal(concurrentResp.error.code, 'DUPLICATE_REQUEST')
  assert.equal(workerInvocations, 2)

  // Simulate ack lost on disconnect: transport closes right as worker resolves
  first.close()
  gate.resolve({ accepted: true })
  await flushMicrotasks()

  // New connection (generation 2) reconnects and replays same decision -> idempotent { accepted: true } without re-invoking worker
  const second = new MemoryTransport()
  core.attachTransport(second, { trusted: true, connectionId: 'c2' })
  const gen2 = await hello(second, { takeover: true })
  assert.notEqual(gen2, gen1)

  const idempotentResp = await sendRequest(
    second,
    request(
      'resp-reconcile-same',
      'approval.respond',
      gen2,
      { approvalId: 'appr-retry', decision: 'approved' },
      { sessionId: 'sess-1' }
    )
  )
  assert.equal(idempotentResp.ok, true)
  assert.deepEqual(idempotentResp.result, { accepted: true })
  assert.equal(workerInvocations, 2)

  // Conflicting decision on reconnect MUST be rejected with DUPLICATE_REQUEST
  const conflictingResp = await sendRequest(
    second,
    request(
      'resp-reconcile-conflict',
      'approval.respond',
      gen2,
      { approvalId: 'appr-retry', decision: 'denied' },
      { sessionId: 'sess-1' }
    )
  )
  assert.equal(conflictingResp.ok, false)
  assert.equal(conflictingResp.error.code, 'DUPLICATE_REQUEST')
  assert.equal(workerInvocations, 2)

  // Legacy minor <= 2 client calling session.snapshot must NOT receive pendingApprovalIds
  const legacy = new MemoryTransport()
  core.attachTransport(legacy, { trusted: true, connectionId: 'c-legacy' })
  const genLegacy = await hello(legacy, { takeover: true, minor: 2 })
  core.emitEvent(
    'approval.requested',
    { approvalId: 'appr-legacy', toolCallId: 'tc-2', toolName: 'bash', input: {} },
    { sessionId: 'sess-1', runId: 'run-1' }
  )
  const legacySnap = await sendRequest(
    legacy,
    request('snap-legacy', 'session.snapshot', genLegacy, {}, { sessionId: 'sess-1' })
  )
  assert.equal(legacySnap.ok, true)
  assert.equal('pendingApprovalIds' in (legacySnap.result as Record<string, unknown>), false)
})

// ---------------------------------------------------------------------------
// 2. Single Canonical approvalId Primary Key, UI Dedup & Cancel Dismissal
// ---------------------------------------------------------------------------

test('Canonical approvalId deduplicates replayed approvals to one UI prompt and interaction_cancelled dismisses it immediately', async () => {
  const window = new FakeWindow()
  const requestedIds: string[] = []
  const cancelledIds: string[] = []
  const responded: Array<{ requestId: string; result: unknown }> = []

  const extension = createApprovalExtension({
    getWindow: () => window as never,
    getContext: (event) => ({
      sessionId: 'phi-sess-1',
      runId: event.runId ?? 'run-1',
      cwd: '/project'
    }),
    onApprovalRequested: (req) => requestedIds.push(req.requestId),
    onApprovalCancelled: (req) => cancelledIds.push(req.requestId)
  })
  const handlers: Array<(event: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>> = []
  const factoryFn = typeof extension === 'function' ? extension : extension.factory
  await factoryFn({
    on: (name: string, fn: (event: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>) => {
      if (name === 'tool_call') handlers.push(fn)
    }
  } as never)

  const engine = legacyEngine()
  engine.events.respondToolApproval = async (requestId, result) => {
    responded.push({ requestId, result })
  }
  const sessionAbort = new AbortController()
  const coordinator = new RuntimeToolApprovalCoordinator(
    engine,
    'phi-sess-1',
    handlers as never,
    sessionAbort.signal
  )

  // Project approval from Kernel frame preserving runId and canonical approvalId
  const projected = approvalFromEvent(
    {
      approvalId: 'proto-approval-42',
      toolCallId: 'tc-42',
      toolName: 'bash',
      input: { command: 'echo secret-not-logged' }
    },
    'run-42'
  )
  assert.ok(projected)
  assert.equal(projected.requestId, 'proto-approval-42')
  assert.equal(projected.runId, 'run-42')

  // Deliver the same approval TWICE (simulating replay + reannounce)
  const p1 = coordinator.resolve(projected)
  const p2 = coordinator.resolve(projected)
  await flushMicrotasks()

  assert.deepEqual(requestedIds, ['proto-approval-42'])
  const shownPrompts = window.webContents.sent.filter(
    (entry) => entry.channel === IPC.tool.approvalRequested
  )
  assert.equal(shownPrompts.length, 1)
  assert.equal((shownPrompts[0]?.payload as { requestId: string }).requestId, 'proto-approval-42')

  // Kernel emits interaction.cancelled -> UI prompt dismissed with canonical ID, no respondToolApproval sent
  coordinator.handleSessionEvent({
    type: 'interaction_cancelled',
    kind: 'approval',
    id: 'proto-approval-42',
    reason: 'run ended'
  })
  await Promise.all([p1, p2])

  const dismissed = window.webContents.sent.filter(
    (entry) => entry.channel === IPC.tool.approvalCancelled
  )
  assert.deepEqual(
    dismissed.map((entry) => entry.payload),
    ['proto-approval-42']
  )
  assert.deepEqual(cancelledIds, ['proto-approval-42'])
  assert.equal(responded.length, 0)

  // Late duplicate arrival after cancellation must be suppressed (no new dialog)
  await coordinator.resolve(projected)
  assert.equal(requestedIds.length, 1)
  assert.equal(
    window.webContents.sent.filter((entry) => entry.channel === IPC.tool.approvalRequested).length,
    1
  )

  // Direct cancelPendingApprovalById works on canonical ID
  const projected2 = approvalFromEvent(
    {
      approvalId: 'proto-approval-99',
      toolCallId: 'tc-99',
      toolName: 'write',
      input: { path: '/project/a.txt', content: 'x' }
    },
    'run-42'
  )!
  const p3 = coordinator.resolve(projected2)
  await flushMicrotasks()
  const cancelledDirect = cancelPendingApprovalById('proto-approval-99')
  assert.equal(cancelledDirect?.requestId, 'proto-approval-99')
  await p3
})

// ---------------------------------------------------------------------------
// 3. Desktop Reconciliation: Disconnect Before Delivery, Ack Lost, Stop During Disconnect,
//    Cross-Instance Reconnect, and Legacy Kernel (minor <= 2) Graceful Degradation
// ---------------------------------------------------------------------------

class ReconnectableFakeClient implements KernelSessionClient {
  private readonly eventListeners = new Set<(event: KernelEventFrame) => void>()
  private readonly closeListeners = new Set<() => void>()
  readonly requests: Array<{ method: string; params: JsonValue; sessionId?: string }> = []

  constructor(
    private readonly handler: (
      method: string,
      params: JsonValue,
      context?: { sessionId?: string; runId?: string }
    ) => Promise<JsonValue> | JsonValue
  ) {}

  async request(
    method: string,
    params: JsonValue,
    context?: { sessionId?: string; runId?: string }
  ): Promise<JsonValue> {
    this.requests.push({ method, params, sessionId: context?.sessionId })
    return this.handler(method, params, context)
  }

  async subscribe(): Promise<JsonValue> {
    return { subscribed: true, lastSeq: 0 }
  }

  onEvent(listener: (event: KernelEventFrame) => void): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  registerHostHandler(): () => void {
    return () => undefined
  }

  emit(event: KernelEventFrame): void {
    for (const listener of this.eventListeners) listener(event)
  }

  closeTransport(): void {
    for (const listener of this.closeListeners) listener()
  }
}

test('Desktop retains decision on transport disconnect, reconciles on same-instance reconnect, and applies side effect once when ack was lost', async () => {
  let launchCount = 0
  let workerAppliedCount = 0
  let dropAckOnce = true
  const clients: ReconnectableFakeClient[] = []

  const factory = new KernelSessionFactory({
    launchLocal: async () => {
      launchCount += 1
      const generation = launchCount
      const client = new ReconnectableFakeClient((method, params): JsonValue => {
        if (method === 'session.create') {
          return { sessionId: 'k-sess-1', sessionFile: '/agent/k-sess-1.jsonl' }
        }
        if (method === 'session.snapshot') {
          return { sessionId: 'k-sess-1', messages: [], cwd: '/project' }
        }
        if (method === 'approval.respond') {
          const p = params as { approvalId: string; decision: string }
          if (p.approvalId === 'appr-ack-lost') {
            if (dropAckOnce) {
              dropAckOnce = false
              // Worker applies the decision, then transport closes before ack reaches desktop
              workerAppliedCount += 1
              throw new KernelClientError({ code: 'INTERNAL', message: 'Kernel transport closed.' })
            }
            // Same-decision idempotent replay on generation 2 returns accepted without re-running side effect
            return { accepted: true }
          }
        }
        return { ok: true }
      })
      clients.push(client)
      return {
        client,
        greeting: {
          protocol: {
            major: PHI_KERNEL_PROTOCOL_VERSION.major,
            minor: APPROVAL_RECONCILIATION_PROTOCOL_MINOR
          },
          kernel: { version: 'test', ompVersion: 'test' },
          kernelInstanceId: 'inst-same',
          controllerGeneration: generation,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/home/test', agentDir: '/agent' }
        },
        close: async () => undefined
      }
    }
  })

  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  const receivedApprovals: unknown[] = []
  engine.events.onToolApproval('sess-ack-lost', (req) => receivedApprovals.push(req))
  await engine.sessions.create(createParams('sess-ack-lost'))

  clients[0].emit({
    kind: 'event',
    seq: 1,
    type: 'approval.requested',
    sessionId: 'k-sess-1',
    runId: 'run-1',
    payload: { approvalId: 'appr-ack-lost', toolCallId: 'tc-1', toolName: 'write', input: {} }
  })
  assert.equal(receivedApprovals.length, 1)

  // User approves; worker applies it, but transport closes before ack returns
  await engine.events.respondToolApproval('appr-ack-lost', undefined)
  assert.equal(workerAppliedCount, 1)

  // Trigger transport close -> KernelExecutionHost reconnects to same kernelInstanceId
  clients[0].closeTransport()
  await flushMicrotasks()
  // Wait for reconnect + reconciliation
  for (let i = 0; i < 40 && clients.length < 2; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  await flushMicrotasks()

  assert.equal(clients.length, 2)
  // Re-announcing the approval during reconnect while pending decision exists must NOT reopen UI dialog
  clients[1].emit({
    kind: 'event',
    seq: 1,
    type: 'approval.requested',
    sessionId: 'k-sess-1',
    runId: 'run-1',
    payload: { approvalId: 'appr-ack-lost', toolCallId: 'tc-1', toolName: 'write', input: {} }
  })
  assert.equal(receivedApprovals.length, 1)

  const reconcileCalls = clients[1].requests.filter((r) => r.method === 'approval.respond')
  assert.equal(reconcileCalls.length, 1)
  assert.deepEqual(reconcileCalls[0]?.params, {
    approvalId: 'appr-ack-lost',
    decision: 'approved'
  })
  assert.equal(workerAppliedCount, 1)
  await factory.stop()
})

test('Stop during disconnect discards pending approved decision so same-instance reconnect never replays it', async () => {
  const delivered: Array<{ requestId: string; result: unknown }> = []
  let sink!: RoutedSessionSink
  let live = true

  const driver: RoutedSessionDriver = {
    get isLive() {
      return live
    },
    kernelInstanceId: () => 'inst-A',
    protocolMinor: () => APPROVAL_RECONCILIATION_PROTOCOL_MINOR,
    state: () => ({}),
    prompt: async () => ({}),
    followUp: async () => ({}),
    contextUsage: async () => null,
    rename: async () => ({}),
    respondToolApproval: async (requestId, result) => {
      delivered.push({ requestId, result })
      return { status: 'confirmed' }
    },
    abort: async () => ({}),
    dispose: async () => undefined
  }

  const factory: RoutedSessionFactory = {
    create: async (_p, _sig, createdSink) => {
      sink = createdSink
      return driver
    }
  }
  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  await engine.sessions.create(createParams('sess-stop'))

  sink.approval?.({ requestId: 'appr-stop-1', toolName: 'bash' })
  // Disconnect before user clicks Approve -> decision is queued in pendingDecisions
  live = false
  await engine.events.respondToolApproval('appr-stop-1', undefined)
  assert.equal(delivered.length, 0)

  // User clicks Stop while disconnected
  await engine.sessions.abort({ sessionId: 'sess-stop' })

  // Connection recovers to the SAME kernelInstanceId -> MUST NOT re-send approved!
  live = true
  sink.reconnected?.({
    sameInstance: true,
    kernelInstanceId: 'inst-A',
    protocolMinor: APPROVAL_RECONCILIATION_PROTOCOL_MINOR
  })
  await flushMicrotasks()
  assert.equal(delivered.length, 0)
})

test('interaction_cancelled arriving on reconnect discards pending decision before reconciliation', async () => {
  const delivered: string[] = []
  let sink!: RoutedSessionSink
  let live = true

  const driver: RoutedSessionDriver = {
    get isLive() {
      return live
    },
    kernelInstanceId: () => 'inst-B',
    protocolMinor: () => APPROVAL_RECONCILIATION_PROTOCOL_MINOR,
    state: () => ({}),
    prompt: async () => ({}),
    followUp: async () => ({}),
    contextUsage: async () => null,
    rename: async () => ({}),
    respondToolApproval: async (requestId) => {
      delivered.push(requestId)
      return { status: 'confirmed' }
    },
    abort: async () => ({}),
    dispose: async () => undefined
  }

  const factory: RoutedSessionFactory = {
    create: async (_p, _sig, createdSink) => {
      sink = createdSink
      return driver
    }
  }
  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  await engine.sessions.create(createParams('sess-cancel-before-reconcile'))

  sink.approval?.({ requestId: 'appr-cancel-during-disconnect', toolName: 'bash' })
  live = false
  await engine.events.respondToolApproval('appr-cancel-during-disconnect', undefined)
  assert.equal(delivered.length, 0)

  // Reconnect replays interaction_cancelled before reconnected() reconciliation runs
  live = true
  sink.event({
    type: 'interaction_cancelled',
    kind: 'approval',
    id: 'appr-cancel-during-disconnect',
    reason: 'run ended'
  } as never)
  sink.reconnected?.({
    sameInstance: true,
    kernelInstanceId: 'inst-B',
    protocolMinor: APPROVAL_RECONCILIATION_PROTOCOL_MINOR
  })
  await flushMicrotasks()
  assert.equal(delivered.length, 0)
})

test('Cross-kernelInstanceId reconnect discards stale pending decisions and cancels stale open prompts', async () => {
  const delivered: string[] = []
  const events: unknown[] = []
  let sink!: RoutedSessionSink
  let live = true
  let currentInstance = 'inst-old'

  const driver: RoutedSessionDriver = {
    get isLive() {
      return live
    },
    kernelInstanceId: () => currentInstance,
    protocolMinor: () => APPROVAL_RECONCILIATION_PROTOCOL_MINOR,
    state: () => ({}),
    prompt: async () => ({}),
    followUp: async () => ({}),
    contextUsage: async () => null,
    rename: async () => ({}),
    respondToolApproval: async (requestId) => {
      delivered.push(requestId)
      return { status: 'confirmed' }
    },
    abort: async () => ({}),
    dispose: async () => undefined
  }

  const factory: RoutedSessionFactory = {
    create: async (_p, _sig, createdSink) => {
      sink = createdSink
      return driver
    }
  }
  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  engine.events.onSessionEvent('sess-cross-inst', (ev) => events.push(ev))
  await engine.sessions.create(createParams('sess-cross-inst'))

  // Approval 1: decided during disconnect (pending decision)
  sink.approval?.({ requestId: 'appr-old-decided', toolName: 'write' })
  // Approval 2: still open in UI (not yet decided)
  sink.approval?.({ requestId: 'appr-old-open', toolName: 'bash' })

  live = false
  await engine.events.respondToolApproval('appr-old-decided', undefined)

  // Reconnect to a DIFFERENT kernelInstanceId (kernel restarted); a fresh approval from inst-new
  // may arrive after subscribe/open and before reconnected() fires and must survive!
  live = true
  currentInstance = 'inst-new'
  sink.approval?.({ requestId: 'appr-new-open', toolName: 'edit' })
  sink.reconnected?.({
    sameInstance: false,
    kernelInstanceId: 'inst-new',
    protocolMinor: APPROVAL_RECONCILIATION_PROTOCOL_MINOR
  })
  await flushMicrotasks()

  // Old pending decision MUST NOT be replayed to inst-new
  assert.equal(delivered.length, 0)
  // Stale open UI prompt MUST receive interaction_cancelled, while appr-new-open survives
  const cancelled = events.filter(
    (ev): ev is { type: string; kind: string; id: string } =>
      typeof ev === 'object' &&
      ev !== null &&
      (ev as { type?: unknown }).type === 'interaction_cancelled'
  )
  assert.deepEqual(
    cancelled.map((ev) => ev.id),
    ['appr-old-open']
  )

  // Answering the surviving new-instance approval must succeed cleanly
  await engine.events.respondToolApproval('appr-new-open', undefined)
  assert.deepEqual(delivered, ['appr-new-open'])
})

test('New desktop talking to an older Kernel (minor <= 2) degrades gracefully without throwing or infinitely retrying', async () => {
  let attempts = 0
  let sink!: RoutedSessionSink
  const live = true

  const driver: RoutedSessionDriver = {
    get isLive() {
      return live
    },
    kernelInstanceId: () => 'inst-legacy',
    protocolMinor: () => 2,
    state: () => ({}),
    prompt: async () => ({}),
    followUp: async () => ({}),
    contextUsage: async () => null,
    rename: async () => ({}),
    respondToolApproval: async () => {
      attempts += 1
      if (attempts === 1) {
        return { status: 'transient', reason: 'Kernel transport closed.' }
      }
      // Legacy minor 2 kernel returns DUPLICATE_REQUEST when worker already applied it
      return {
        status: 'terminal',
        code: 'DUPLICATE_REQUEST',
        reason: 'The approval request was already answered.'
      }
    },
    abort: async () => ({}),
    dispose: async () => undefined
  }

  const factory: RoutedSessionFactory = {
    create: async (_p, _sig, createdSink) => {
      sink = createdSink
      return driver
    }
  }
  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  await engine.sessions.create(createParams('sess-legacy-compat'))

  sink.approval?.({ requestId: 'appr-legacy-1', toolName: 'bash' })
  await engine.events.respondToolApproval('appr-legacy-1', undefined)
  assert.equal(attempts, 1)

  // First reconnect reconciles once, receives terminal DUPLICATE_REQUEST, settles cleanly
  sink.reconnected?.({
    sameInstance: true,
    kernelInstanceId: 'inst-legacy',
    protocolMinor: 2
  })
  await flushMicrotasks()
  assert.equal(attempts, 2)

  // Subsequent reconnect must NOT retry infinitely
  sink.reconnected?.({
    sameInstance: true,
    kernelInstanceId: 'inst-legacy',
    protocolMinor: 2
  })
  await flushMicrotasks()
  assert.equal(attempts, 2)
})

// ---------------------------------------------------------------------------
// 4. Run Attribution Validation, Background Subagent Routing & Safe Diagnostics
// ---------------------------------------------------------------------------

test('Run attribution rejects stale-run approvals, skips absent active run with safe diagnostics, and preserves background subagent attribution', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-approval-attr-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  try {
    const created = createPhiSession({
      kind: 'ordinary',
      cwd: '/project',
      cwdRealPath: '/project',
      permissionMode: 'ask',
      title: 'Attribution Test'
    })
    const manifest = created.manifest
    const registry = new SessionRunnerRegistry()
    const hold = deferred<void>()
    const activeRun = registry.startRun({
      sessionId: manifest.sessionId,
      runId: 'run-active',
      execute: () => hold.promise
    })

    // 1. Stale runId mismatch is NOT attributed to active run
    registry.markNeedsApproval(manifest.sessionId, 'appr-stale', {
      toolName: 'bash',
      summary: 'SENSITIVE_SECRET_TOKEN_XYZ',
      runId: 'run-old'
    })
    assert.equal(activeRun.status, 'running')
    assert.equal(
      readSessionEvents(manifest.sessionId).some((ev) => ev.type === 'approval_requested'),
      false
    )

    // 2. Matching active runId IS attributed properly
    registry.markNeedsApproval(manifest.sessionId, 'appr-valid', {
      toolName: 'bash',
      summary: 'echo ok',
      runId: 'run-active'
    })
    assert.equal(activeRun.status, 'needs_approval')
    registry.markApprovalApproved(manifest.sessionId, 'appr-valid', { runId: 'run-active' })
    assert.equal(activeRun.status, 'running')

    // 3. Stale resolution against wrong runId is ignored
    registry.markNeedsApproval(manifest.sessionId, 'appr-valid-2', {
      toolName: 'write',
      summary: '/project/f.txt',
      runId: 'run-active'
    })
    assert.equal(activeRun.status, 'needs_approval')
    registry.markApprovalApproved(manifest.sessionId, 'appr-valid-2', { runId: 'run-old' })
    assert.equal(activeRun.status, 'needs_approval')
    registry.markApprovalCancelled(manifest.sessionId, 'appr-valid-2', { runId: 'run-active' })
    assert.equal(activeRun.status, 'running')

    // 4. End active run -> absent active run logs diagnostic without mutating ledger
    hold.resolve()
    await activeRun.done
    registry.markNeedsApproval(manifest.sessionId, 'appr-after-end', {
      toolName: 'bash',
      summary: 'SECRET_BODY_SHOULD_NOT_BE_IN_DIAGNOSTIC',
      runId: 'run-active'
    })
    const persistedApprovalIds = readSessionEvents(manifest.sessionId)
      .filter((ev) => ev.type === 'approval_requested')
      .map((ev) => ev.approvalId)
    assert.deepEqual(persistedApprovalIds, ['appr-valid', 'appr-valid-2'])

    // Verify diagnostics logged IDs/stage/reason WITHOUT leaking tool body/secrets
    const logDir = getPhiLogDir()
    const logFiles = readdirSync(logDir).filter((name) => name.endsWith('.jsonl'))
    assert.ok(logFiles.length > 0, 'expected diagnostic app log file')
    const logContent = logFiles.map((name) => readFileSync(join(logDir, name), 'utf8')).join('\n')
    assert.match(logContent, /approval_attribution_mismatch/)
    assert.match(logContent, /appr-stale/)
    assert.match(logContent, /approval_attribution_skipped/)
    assert.match(logContent, /appr-after-end/)
    assert.equal(logContent.includes('SENSITIVE_SECRET_TOKEN_XYZ'), false)
    assert.equal(logContent.includes('SECRET_BODY_SHOULD_NOT_BE_IN_DIAGNOSTIC'), false)

    // 5. session-creation-approvals: stale main-run event rejected pre-display; detached subagent uses background path
    const window = new FakeWindow()
    const bgRequested: Array<{ approvalId: string; agentRunId: string }> = []
    const bgResolved: Array<{ approvalId: string; decision: string }> = []
    const mainRequested: string[] = []

    const deps = createSessionCreationApprovalDependencies({
      classifyLocal: () => undefined,
      permissionMode: () => 'ask',
      activeRun: () => ({
        phiSessionId: manifest.sessionId,
        sessionGeneration: 1,
        runId: 'run-current'
      }),
      sessionPath: (id) => `/sessions/${id}`,
      background: {
        backgroundRequested: (req) =>
          bgRequested.push({ approvalId: req.approvalId, agentRunId: req.agentRunId }),
        backgroundResolved: (approvalId, decision) => bgResolved.push({ approvalId, decision })
      },
      runner: {
        requested: (_sid, approvalId) => mainRequested.push(approvalId),
        approved: () => undefined,
        denied: () => undefined,
        cancelled: () => undefined
      }
    })
    const abortController = new AbortController()
    const factories = createSessionCreationExtensionFactories(
      {
        useRpc: false,
        signal: abortController.signal,
        sessionKey: 'sess-key-1',
        snapshot: {
          path: `/sessions/${manifest.sessionId}`,
          cwd: '/project',
          permissionMode: 'ask'
        },
        generation: 1,
        sessionManifestId: manifest.sessionId
      },
      deps
    )
    const handlers: Array<(ev: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>> = []
    const factoryFn = typeof factories[0] === 'function' ? factories[0] : factories[0].factory
    await factoryFn({
      on: (name: string, fn: (ev: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>) => {
        if (name === 'tool_call') handlers.push(fn)
      }
    } as never)

    // Stale main-run request is rejected immediately without opening a dialog or recording on run-current
    const staleResult = await handlers[0](
      {
        approvalId: 'appr-old-main',
        runId: 'run-previous',
        toolCallId: 'tc-old',
        toolName: 'bash',
        input: { command: 'rm -rf /tmp/x' }
      },
      { signal: abortController.signal }
    )
    assert.deepEqual(staleResult, {
      block: true,
      reason: 'Approval request belongs to an inactive run.'
    })
    assert.deepEqual(mainRequested, [])

    // Detached subagent (agentRunId set) uses background attribution and canonical approvalId
    const { __electronMock } = (await import('electron')) as unknown as {
      __electronMock: { focusedWindow: FakeWindow | null; windows: FakeWindow[] }
    }
    __electronMock.focusedWindow = window
    __electronMock.windows = [window]
    const subagentPromise = handlers[0](
      {
        approvalId: 'appr-subagent-1',
        agentRunId: 'agent-run-7',
        runId: 'agent-run-7',
        toolCallId: 'tc-sub',
        toolName: 'write',
        input: { path: '/project/out.txt', content: 'hello' }
      },
      { signal: abortController.signal }
    )
    await flushMicrotasks()
    assert.deepEqual(bgRequested, [{ approvalId: 'appr-subagent-1', agentRunId: 'agent-run-7' }])
    assert.equal(resolveToolApproval('appr-subagent-1', true, window.webContents), true)
    assert.equal(await subagentPromise, undefined)
    assert.deepEqual(bgResolved, [{ approvalId: 'appr-subagent-1', decision: 'approved' }])
    __electronMock.focusedWindow = null
    __electronMock.windows = []
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    rmSync(root, { recursive: true, force: true })
  }
})

test('projectKernelEvent maps kernel runId through binding.runIdMap onto ProjectedToolApprovalRequest', () => {
  const projectedApprovals: unknown[] = []
  const binding: SessionBinding = {
    logicalSessionId: 'logical-1',
    kernelSessionId: 'kernel-1',
    hostKey: 'local:/agent',
    params: createParams('logical-1'),
    resources: {},
    sink: {
      event: () => undefined,
      state: () => undefined,
      approval: (req) => projectedApprovals.push(req)
    },
    state: {},
    disposed: false,
    activeAgentRuns: 0,
    activeAgentRunOwners: new Map(),
    runIdMap: new Map([['kernel-run-1', 'host-run-1']])
  }

  projectKernelEvent(
    binding,
    {
      kind: 'event',
      seq: 5,
      type: 'approval.requested',
      sessionId: 'kernel-1',
      runId: 'kernel-run-1',
      payload: {
        approvalId: 'appr-mapped-1',
        toolCallId: 'tc-mapped-1',
        toolName: 'bash',
        input: { command: 'ls' }
      }
    },
    {
      approvalId: 'appr-mapped-1',
      toolCallId: 'tc-mapped-1',
      toolName: 'bash',
      input: { command: 'ls' }
    }
  )

  assert.equal(projectedApprovals.length, 1)
  assert.deepEqual(projectedApprovals[0], {
    requestId: 'appr-mapped-1',
    runId: 'host-run-1',
    toolCallId: 'tc-mapped-1',
    kernelSessionId: 'kernel-1',
    toolName: 'bash',
    input: { command: 'ls' }
  })
})

// ---------------------------------------------------------------------------
// 5. Review Regression Tests (P0 #1, P0 #2, P1 #3-#6, P2 #7-#8)
// ---------------------------------------------------------------------------

test('P0 #1: prompt/approval microtask race and reconnect-before-ack map kernelRunId to hostRunId without falsely denying live approvals', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-approval-race-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  try {
    const window = new FakeWindow()
    const { __electronMock } = (await import('electron')) as unknown as {
      __electronMock: { focusedWindow: FakeWindow | null; windows: FakeWindow[] }
    }
    __electronMock.focusedWindow = window
    __electronMock.windows = [window]

    const created = createPhiSession({
      kind: 'ordinary',
      cwd: '/project',
      cwdRealPath: '/project',
      permissionMode: 'ask',
      title: 'Race Test'
    })
    const activeRunRef: {
      current?: { phiSessionId: string; sessionGeneration: number; runId: string }
    } = {}
    const mainRequested: string[] = []
    const mainApproved: string[] = []

    const deps = createSessionCreationApprovalDependencies({
      classifyLocal: () => undefined,
      permissionMode: () => 'ask',
      activeRun: () => activeRunRef.current,
      sessionPath: (id) => `/sessions/${id}`,
      background: {
        backgroundRequested: () => undefined,
        backgroundResolved: () => undefined
      },
      runner: {
        requested: (_sid, approvalId) => mainRequested.push(approvalId),
        approved: (_sid, approvalId) => mainApproved.push(approvalId),
        denied: () => undefined,
        cancelled: () => undefined
      }
    })
    const abortController = new AbortController()
    const factories = createSessionCreationExtensionFactories(
      {
        useRpc: false,
        signal: abortController.signal,
        sessionKey: 'race-session-key',
        snapshot: {
          path: `/sessions/${created.manifest.sessionId}`,
          cwd: '/project',
          permissionMode: 'ask'
        },
        generation: 1,
        sessionManifestId: created.manifest.sessionId
      },
      deps
    )
    const handlers: Array<(ev: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>> = []
    const factoryFn = typeof factories[0] === 'function' ? factories[0] : factories[0].factory
    await factoryFn({
      on: (name: string, fn: (ev: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>) => {
        if (name === 'tool_call') handlers.push(fn)
      }
    } as never)

    // Sub-case A: Same-chunk microtask race (approval.requested fires synchronously before acceptPrompt microtask resumes)
    let launchCount = 0
    const clients: ReconnectableFakeClient[] = []
    const respondedDecisions: Array<{ approvalId: string; decision: string }> = []
    let promptGate = deferred<JsonValue>()

    const factory = new KernelSessionFactory({
      launchLocal: async () => {
        launchCount += 1
        const clientIndex = launchCount
        const client = new ReconnectableFakeClient(async (method, params): Promise<JsonValue> => {
          if (method === 'session.create') {
            return { sessionId: 'k-race', sessionFile: '/agent/k-race.jsonl' }
          }
          if (method === 'session.snapshot') {
            return {
              sessionId: 'k-race',
              messages: [],
              cwd: '/project',
              ...(clientIndex === 2 ? { activeRunId: 'kernel-run-reconn' } : {}),
              pendingApprovalIds: clientIndex === 2 ? ['appr-reconn-race'] : []
            }
          }
          if (method === 'session.prompt') {
            if (clientIndex === 1) {
              const p = params as { text?: string }
              if (p.text === 'microtask-race') {
                // Emit approval.requested synchronously BEFORE session.prompt promise resolves!
                client.emit({
                  kind: 'event',
                  seq: 1,
                  type: 'approval.requested',
                  sessionId: 'k-race',
                  runId: 'kernel-run-microtask',
                  payload: {
                    approvalId: 'appr-microtask-race',
                    toolCallId: 'tc-micro',
                    toolName: 'bash',
                    input: { command: 'echo ok' }
                  }
                })
                return { accepted: true, runId: 'kernel-run-microtask' }
              }
              return promptGate.promise
            }
            // On client 2 retry, kernel returns DUPLICATE_REQUEST with runId
            throw new KernelClientError({
              code: 'DUPLICATE_REQUEST',
              message: 'already accepted',
              detail: { runId: 'kernel-run-reconn', status: 'running' }
            })
          }
          if (method === 'approval.respond') {
            const p = params as { approvalId: string; decision: string }
            respondedDecisions.push(p)
            client.emit({
              kind: 'event',
              seq: 99,
              type: 'run.completed',
              sessionId: 'k-race',
              runId:
                p.approvalId === 'appr-microtask-race'
                  ? 'kernel-run-microtask'
                  : 'kernel-run-reconn',
              payload: {
                runId:
                  p.approvalId === 'appr-microtask-race'
                    ? 'kernel-run-microtask'
                    : 'kernel-run-reconn',
                status: 'completed'
              }
            })
            return { accepted: true }
          }
          return { ok: true }
        })
        if (clientIndex === 2) {
          // On reconnect, subscribe replays approval.requested before acceptPrompt retry completes
          client.subscribe = async () => {
            client.emit({
              kind: 'event',
              seq: 2,
              type: 'approval.requested',
              sessionId: 'k-race',
              runId: 'kernel-run-reconn',
              payload: {
                approvalId: 'appr-reconn-race',
                toolCallId: 'tc-reconn',
                toolName: 'write',
                input: { path: '/project/f.txt', content: 'hi' }
              }
            })
            return { subscribed: true, lastSeq: 2 }
          }
        }
        clients.push(client)
        return {
          client,
          greeting: {
            protocol: {
              major: PHI_KERNEL_PROTOCOL_VERSION.major,
              minor: APPROVAL_RECONCILIATION_PROTOCOL_MINOR
            },
            kernel: { version: 'test', ompVersion: 'test' },
            kernelInstanceId: 'inst-race',
            controllerGeneration: clientIndex,
            capabilities: [],
            lastSeq: 0,
            runtime: { home: '/home/test', agentDir: '/agent' }
          },
          close: async () => undefined
        }
      }
    })

    const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
    const coordinator = new RuntimeToolApprovalCoordinator(
      engine,
      'sess-race',
      handlers as never,
      abortController.signal
    )
    engine.events.onToolApproval('sess-race', (req) => {
      void coordinator.resolve(req as never)
    })
    await engine.sessions.create(createParams('sess-race'))

    // Run 1: Same-chunk microtask race
    activeRunRef.current = {
      phiSessionId: created.manifest.sessionId,
      sessionGeneration: 1,
      runId: 'host-run-microtask'
    }
    const prompt1 = engine.sessions.prompt({
      sessionId: 'sess-race',
      text: 'microtask-race',
      options: { hostRunId: 'host-run-microtask' }
    })
    await flushMicrotasks()
    assert.deepEqual(mainRequested, ['appr-microtask-race'])
    assert.equal(resolveToolApproval('appr-microtask-race', true, window.webContents), true)
    await prompt1
    assert.deepEqual(mainApproved, ['appr-microtask-race'])
    assert.deepEqual(respondedDecisions, [
      { approvalId: 'appr-microtask-race', decision: 'approved' }
    ])

    // Run 2: Reconnect-before-ack race
    activeRunRef.current = {
      phiSessionId: created.manifest.sessionId,
      sessionGeneration: 1,
      runId: 'host-run-reconn'
    }
    promptGate = deferred<JsonValue>()
    const prompt2 = engine.sessions.prompt({
      sessionId: 'sess-race',
      text: 'reconnect-race',
      options: { hostRunId: 'host-run-reconn' }
    })
    await flushMicrotasks()
    // Drop transport while session.prompt ack is still in flight
    clients[0].closeTransport()
    promptGate.reject(
      new KernelClientError({ code: 'INTERNAL', message: 'Kernel transport closed.' })
    )
    for (let i = 0; i < 40 && clients.length < 2; i += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
    await flushMicrotasks()
    assert.deepEqual(mainRequested, ['appr-microtask-race', 'appr-reconn-race'])
    assert.equal(resolveToolApproval('appr-reconn-race', true, window.webContents), true)
    await prompt2
    assert.deepEqual(mainApproved, ['appr-microtask-race', 'appr-reconn-race'])
    assert.deepEqual(respondedDecisions[1], {
      approvalId: 'appr-reconn-race',
      decision: 'approved'
    })

    __electronMock.focusedWindow = null
    __electronMock.windows = []
    await factory.stop()
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    rmSync(root, { recursive: true, force: true })
  }
})

test('P0 #2: real KernelRoutedSessionDriver + KernelExecutionHost never parks respondToolApproval on connecting or sends approved after Stop during disconnect', async () => {
  let launchCount = 0
  const reconnectGate = deferred<void>()
  const clients: ReconnectableFakeClient[] = []

  const factory = new KernelSessionFactory({
    launchLocal: async () => {
      launchCount += 1
      const idx = launchCount
      if (idx === 2) {
        await reconnectGate.promise
      }
      const client = new ReconnectableFakeClient((method): JsonValue => {
        if (method === 'session.create') {
          return { sessionId: 'k-stop-dc', sessionFile: '/agent/k-stop-dc.jsonl' }
        }
        if (method === 'session.snapshot') {
          return { sessionId: 'k-stop-dc', messages: [], cwd: '/project', pendingApprovalIds: [] }
        }
        if (method === 'session.abort') {
          return { cancelled: true }
        }
        if (method === 'approval.respond') {
          return { accepted: true }
        }
        return { ok: true }
      })
      clients.push(client)
      return {
        client,
        greeting: {
          protocol: {
            major: PHI_KERNEL_PROTOCOL_VERSION.major,
            minor: APPROVAL_RECONCILIATION_PROTOCOL_MINOR
          },
          kernel: { version: 'test', ompVersion: 'test' },
          kernelInstanceId: 'inst-stop-dc',
          controllerGeneration: idx,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/home/test', agentDir: '/agent' }
        },
        close: async () => undefined
      }
    }
  })

  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  await engine.sessions.create(createParams('sess-stop-dc'))

  clients[0].emit({
    kind: 'event',
    seq: 1,
    type: 'approval.requested',
    sessionId: 'k-stop-dc',
    runId: 'run-1',
    payload: { approvalId: 'appr-stop-dc', toolCallId: 'tc-1', toolName: 'bash', input: {} }
  })

  // Disconnect: KernelExecutionHost starts recovery and parks on reconnectGate
  clients[0].closeTransport()
  await flushMicrotasks()

  // User clicks Approve while disconnected -> MUST settle immediately (not park on this.connecting!)
  await engine.events.respondToolApproval('appr-stop-dc', undefined)

  // User clicks Stop while still disconnected
  const abortPromise = engine.sessions.abort({ sessionId: 'sess-stop-dc' })

  // Now reconnect finishes on the same kernelInstanceId
  reconnectGate.resolve()
  await abortPromise
  await flushMicrotasks()

  assert.equal(clients.length, 2)
  const approvalCalls = clients[1].requests.filter((r) => r.method === 'approval.respond')
  assert.equal(approvalCalls.length, 0)
  await factory.stop()
})

test('P1 #4a: cross-generation retry while delivering awaits settlement and delivers cleanly after Gen 1 rollback (and returns idempotent if Gen 1 succeeds)', async () => {
  // Case A: Gen 1 rolls back -> Gen 2 wakes up and delivers
  const gen1Gate = deferred<{ accepted: true }>()
  let calls = 0
  const core = makeCore({
    'approval.respond': async () => {
      calls += 1
      if (calls === 1) return gen1Gate.promise
      return { accepted: true }
    }
  })
  const t1 = new MemoryTransport()
  core.attachTransport(t1, { trusted: true, connectionId: 'rb-1' })
  const g1 = await hello(t1)
  core.emitEvent(
    'approval.requested',
    { approvalId: 'appr-wait-rb', toolCallId: 'tc-1', toolName: 'write', input: {} },
    { sessionId: 'sess-rb', runId: 'run-rb' }
  )
  t1.receive(
    request(
      'g1-resp',
      'approval.respond',
      g1,
      { approvalId: 'appr-wait-rb', decision: 'approved' },
      { sessionId: 'sess-rb' }
    )
  )
  await flushMicrotasks()
  assert.equal(calls, 1)

  // Disconnect Gen 1 and reconnect Gen 2 while Gen 1 is still delivering
  t1.close()
  const t2 = new MemoryTransport()
  core.attachTransport(t2, { trusted: true, connectionId: 'rb-2' })
  const g2 = await hello(t2, { takeover: true })
  const g2Promise = sendRequest(
    t2,
    request(
      'g2-resp',
      'approval.respond',
      g2,
      { approvalId: 'appr-wait-rb', decision: 'approved' },
      { sessionId: 'sess-rb' }
    )
  )
  await flushMicrotasks()
  // Gen 2 is waiting on Gen 1's delivery settlement (not invoking worker concurrently)
  assert.equal(calls, 1)

  // Gen 1 fails and rolls back -> Gen 2 wakes up and delivers cleanly
  gen1Gate.reject(new Error('worker transient failure'))
  const g2Resp = await g2Promise
  assert.equal(g2Resp.ok, true)
  assert.deepEqual(g2Resp.result, { accepted: true })
  assert.equal(calls, 2)

  // Case B: Gen 1 succeeds while Gen 2 waits -> Gen 2 receives idempotent { accepted: true } without re-calling worker
  const gen1OkGate = deferred<{ accepted: true }>()
  let okCalls = 0
  const core2 = makeCore({
    'approval.respond': async () => {
      okCalls += 1
      return gen1OkGate.promise
    }
  })
  const c1 = new MemoryTransport()
  core2.attachTransport(c1, { trusted: true, connectionId: 'ok-1' })
  const cg1 = await hello(c1)
  core2.emitEvent(
    'approval.requested',
    { approvalId: 'appr-wait-ok', toolCallId: 'tc-2', toolName: 'write', input: {} },
    { sessionId: 'sess-ok', runId: 'run-ok' }
  )
  c1.receive(
    request(
      'c1-resp',
      'approval.respond',
      cg1,
      { approvalId: 'appr-wait-ok', decision: 'approved' },
      { sessionId: 'sess-ok' }
    )
  )
  await flushMicrotasks()
  c1.close()
  const c2 = new MemoryTransport()
  core2.attachTransport(c2, { trusted: true, connectionId: 'ok-2' })
  const cg2 = await hello(c2, { takeover: true })
  const c2Promise = sendRequest(
    c2,
    request(
      'c2-resp',
      'approval.respond',
      cg2,
      { approvalId: 'appr-wait-ok', decision: 'approved' },
      { sessionId: 'sess-ok' }
    )
  )
  await flushMicrotasks()
  gen1OkGate.resolve({ accepted: true })
  const c2Resp = await c2Promise
  assert.equal(c2Resp.ok, true)
  assert.deepEqual(c2Resp.result, { accepted: true })
  assert.equal(okCalls, 1)
})

test('P1 #4b: cancellation while delivering causes handleMethodSuccess to return CANCELLED instead of accepted', async () => {
  const workerGate = deferred<{ accepted: true }>()
  let calls = 0
  const core = makeCore({
    'session.abort': () => ({ cancelled: true }),
    'approval.respond': async () => {
      calls += 1
      if (calls === 1) return workerGate.promise
      return { accepted: true }
    }
  })
  const transport = new MemoryTransport()
  core.attachTransport(transport, { trusted: true, connectionId: 'cancel-deliv' })
  const gen = await hello(transport)
  core.emitEvent(
    'approval.requested',
    { approvalId: 'appr-cancel-deliv', toolCallId: 'tc-1', toolName: 'bash', input: {} },
    { sessionId: 'sess-cd', runId: 'run-cd' }
  )

  const respondPromise = sendRequest(
    transport,
    request(
      'resp-cd',
      'approval.respond',
      gen,
      { approvalId: 'appr-cancel-deliv', decision: 'approved' },
      { sessionId: 'sess-cd' }
    )
  )
  await flushMicrotasks()

  // Abort session while approval.respond is delivering
  const abortResp = await sendRequest(
    transport,
    request('abort-cd', 'session.abort', gen, {}, { sessionId: 'sess-cd' })
  )
  assert.equal(abortResp.ok, true)

  // Now the in-flight worker handler resolves { accepted: true } -> core must report CANCELLED!
  workerGate.resolve({ accepted: true })
  const resp = await respondPromise
  assert.equal(resp.ok, false)
  assert.equal(resp.error.code, 'CANCELLED')
})

test('P1 #5: same-instance reconnect after REPLAY_GAP dismisses stale open approval via snapshot pendingApprovalIds without cancelling fresh post-snapshot approvals', async () => {
  let launchCount = 0
  const clients: ReconnectableFakeClient[] = []
  const snapshotGate = deferred<JsonValue>()

  const factory = new KernelSessionFactory({
    launchLocal: async () => {
      launchCount += 1
      const idx = launchCount
      const client = new ReconnectableFakeClient(async (method): Promise<JsonValue> => {
        if (method === 'session.create') {
          return { sessionId: 'k-gap', sessionFile: '/agent/k-gap.jsonl' }
        }
        if (method === 'session.snapshot') {
          if (idx === 2) return snapshotGate.promise
          return { sessionId: 'k-gap', messages: [], cwd: '/project', pendingApprovalIds: [] }
        }
        return { ok: true }
      })
      if (idx === 2) {
        client.subscribe = async () => {
          throw new KernelClientError({ code: 'REPLAY_GAP', message: 'gap' })
        }
      }
      clients.push(client)
      return {
        client,
        greeting: {
          protocol: {
            major: PHI_KERNEL_PROTOCOL_VERSION.major,
            minor: APPROVAL_RECONCILIATION_PROTOCOL_MINOR
          },
          kernel: { version: 'test', ompVersion: 'test' },
          kernelInstanceId: 'inst-gap',
          controllerGeneration: idx,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/home/test', agentDir: '/agent' }
        },
        close: async () => undefined
      }
    }
  })

  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  const sessionEvents: unknown[] = []
  engine.events.onSessionEvent('sess-gap-reconcile', (ev) => sessionEvents.push(ev))
  await engine.sessions.create(createParams('sess-gap-reconcile'))

  // Two open approvals before disconnect
  clients[0].emit({
    kind: 'event',
    seq: 1,
    type: 'approval.requested',
    sessionId: 'k-gap',
    runId: 'run-1',
    payload: {
      approvalId: 'appr-offline-cancelled',
      toolCallId: 'tc-1',
      toolName: 'bash',
      input: {}
    }
  })
  clients[0].emit({
    kind: 'event',
    seq: 2,
    type: 'approval.requested',
    sessionId: 'k-gap',
    runId: 'run-1',
    payload: { approvalId: 'appr-still-pending', toolCallId: 'tc-2', toolName: 'write', input: {} }
  })

  // Disconnect and reconnect with REPLAY_GAP
  clients[0].closeTransport()
  for (let i = 0; i < 40 && clients.length < 2; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  await flushMicrotasks()

  // While session.snapshot is in flight (after beginReconnect bumped epoch), a fresh approval arrives!
  clients[1].emit({
    kind: 'event',
    seq: 50,
    type: 'approval.requested',
    sessionId: 'k-gap',
    runId: 'run-1',
    payload: {
      approvalId: 'appr-fresh-post-snapshot',
      toolCallId: 'tc-3',
      toolName: 'edit',
      input: {}
    }
  })

  // Snapshot returns only appr-still-pending (offline-cancelled is gone; fresh wasn't in snapshot yet)
  snapshotGate.resolve({
    sessionId: 'k-gap',
    messages: [],
    cwd: '/project',
    pendingApprovalIds: ['appr-still-pending']
  })
  await flushMicrotasks()

  const cancelledIds = sessionEvents
    .filter(
      (ev): ev is { type: string; kind: string; id: string } =>
        typeof ev === 'object' &&
        ev !== null &&
        (ev as { type?: unknown }).type === 'interaction_cancelled'
    )
    .map((ev) => ev.id)

  // Only the offline-cancelled pre-reconnect approval is dismissed; still-pending and fresh survive!
  assert.deepEqual(cancelledIds, ['appr-offline-cancelled'])
  await factory.stop()
})

test('P1 #3: Kernel client closed / Kernel client is closed / NOT_CONTROLLER errors defer decision for reconnect reconciliation', async () => {
  const errorCases: Array<{ name: string; error: Error }> = [
    { name: 'client-is-closed', error: new Error('Kernel client is closed.') },
    { name: 'client-closed', error: new Error('Kernel client closed.') },
    {
      name: 'not-controller',
      error: new KernelClientError({
        code: 'NOT_CONTROLLER',
        message: 'The connection is not the active controller.'
      })
    }
  ]

  for (const testCase of errorCases) {
    let launchCount = 0
    const clients: ReconnectableFakeClient[] = []
    const factory = new KernelSessionFactory({
      launchLocal: async () => {
        launchCount += 1
        const idx = launchCount
        const client = new ReconnectableFakeClient((method): JsonValue => {
          if (method === 'session.create') {
            return {
              sessionId: `k-${testCase.name}`,
              sessionFile: `/agent/k-${testCase.name}.jsonl`
            }
          }
          if (method === 'session.snapshot') {
            return {
              sessionId: `k-${testCase.name}`,
              messages: [],
              cwd: '/project',
              pendingApprovalIds: [`appr-${testCase.name}`]
            }
          }
          if (method === 'approval.respond') {
            if (idx === 1) throw testCase.error
            return { accepted: true }
          }
          return { ok: true }
        })
        clients.push(client)
        return {
          client,
          greeting: {
            protocol: {
              major: PHI_KERNEL_PROTOCOL_VERSION.major,
              minor: APPROVAL_RECONCILIATION_PROTOCOL_MINOR
            },
            kernel: { version: 'test', ompVersion: 'test' },
            kernelInstanceId: `inst-${testCase.name}`,
            controllerGeneration: idx,
            capabilities: [],
            lastSeq: 0,
            runtime: { home: '/home/test', agentDir: `/agent-${testCase.name}` }
          },
          close: async () => undefined
        }
      }
    })

    const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
    const params = { ...createParams(`sess-${testCase.name}`), agentDir: `/agent-${testCase.name}` }
    await engine.sessions.create(params)

    clients[0].emit({
      kind: 'event',
      seq: 1,
      type: 'approval.requested',
      sessionId: `k-${testCase.name}`,
      runId: 'run-1',
      payload: {
        approvalId: `appr-${testCase.name}`,
        toolCallId: 'tc-1',
        toolName: 'bash',
        input: {}
      }
    })

    // First attempt hits transient error -> must NOT throw, must retain in pendingDecisions
    await assert.doesNotReject(
      engine.events.respondToolApproval(`appr-${testCase.name}`, undefined)
    )

    // Trigger same-instance reconnect -> must reconcile and deliver once on clients[1]
    clients[0].closeTransport()
    for (let i = 0; i < 40 && clients.length < 2; i += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
    await flushMicrotasks()

    const reconciled = clients[1].requests.filter((r) => r.method === 'approval.respond')
    assert.equal(reconciled.length, 1, `expected reconciliation for ${testCase.name}`)
    await factory.stop()
  }
})

test('P2 #7: cancelPendingApprovalById suppresses spurious respondToolApproval and ctx.signal abort yields 操作已取消 when options.signal is live', async () => {
  const window = new FakeWindow()
  const responded: Array<{ requestId: string; result: unknown }> = []
  const sessionSignal = new AbortController()

  const extension = createApprovalExtension({
    signal: sessionSignal.signal,
    getWindow: () => window as never,
    getContext: (event) => ({
      sessionId: 'phi-p2-7',
      runId: event.runId ?? 'run-1',
      cwd: '/project'
    })
  })
  const handlers: Array<(ev: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>> = []
  const factoryFn = typeof extension === 'function' ? extension : extension.factory
  await factoryFn({
    on: (name: string, fn: (ev: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>) => {
      if (name === 'tool_call') handlers.push(fn)
    }
  } as never)

  // 1. ctx.signal abort while options.signal is NOT aborted must produce '操作已取消'
  const perCallAbort = new AbortController()
  const directPending = handlers[0](
    {
      approvalId: 'appr-ctx-abort',
      toolCallId: 'tc-ctx',
      toolName: 'bash',
      input: { command: 'echo hi' }
    },
    { signal: perCallAbort.signal }
  )
  await flushMicrotasks()
  perCallAbort.abort()
  assert.deepEqual(await directPending, { block: true, reason: '操作已取消' })

  // 2. cancelPendingApprovalById via RuntimeToolApprovalCoordinator must NOT send spurious respondToolApproval
  const engine = legacyEngine()
  engine.events.respondToolApproval = async (requestId, result) => {
    responded.push({ requestId, result })
  }
  const coordinator = new RuntimeToolApprovalCoordinator(
    engine,
    'phi-p2-7',
    handlers as never,
    sessionSignal.signal
  )
  const p = coordinator.resolve({
    requestId: 'appr-local-cancel',
    toolCallId: 'tc-local',
    toolName: 'write',
    input: { path: '/project/x.txt', content: 'x' }
  })
  await flushMicrotasks()
  assert.equal(cancelPendingApprovalById('appr-local-cancel')?.requestId, 'appr-local-cancel')
  await p
  assert.equal(responded.length, 0)
})

test('P1 #6: main/index.ts runner wiring forwards { runId } options on approved, denied, and cancelled to SessionRunnerRegistry', async () => {
  const indexSource = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf8')
  assert.match(indexSource, /runnerRegistry\.markApprovalApproved\([^)]+,\s*[^)]+,\s*\w+\)/)
  assert.match(indexSource, /runnerRegistry\.markApprovalDenied\([^)]+,\s*[^)]+,\s*\w+\)/)
  assert.match(indexSource, /runnerRegistry\.markApprovalCancelled\([^)]+,\s*[^)]+,\s*\w+\)/)

  const root = mkdtempSync(join(tmpdir(), 'phi-p1-6-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  try {
    const created = createPhiSession({
      kind: 'ordinary',
      cwd: '/project',
      cwdRealPath: '/project',
      permissionMode: 'ask',
      title: 'Wiring Test'
    })
    const registry = new SessionRunnerRegistry()
    const hold = deferred<void>()
    const activeRun = registry.startRun({
      sessionId: created.manifest.sessionId,
      runId: 'run-wire-1',
      execute: () => hold.promise
    })

    const deps = createSessionCreationApprovalDependencies({
      classifyLocal: () => undefined,
      permissionMode: () => 'ask',
      activeRun: () => ({
        phiSessionId: created.manifest.sessionId,
        sessionGeneration: 1,
        runId: 'run-wire-1'
      }),
      sessionPath: (id) => `/sessions/${id}`,
      background: {
        backgroundRequested: () => undefined,
        backgroundResolved: () => undefined
      },
      runner: {
        requested: (sessionId, approvalId, metadata) =>
          registry.markNeedsApproval(sessionId, approvalId, metadata),
        approved: (id, approvalId, opts) => registry.markApprovalApproved(id, approvalId, opts),
        denied: (id, approvalId, opts) => registry.markApprovalDenied(id, approvalId, opts),
        cancelled: (id, approvalId, opts) => registry.markApprovalCancelled(id, approvalId, opts)
      }
    })

    // Forwarding matching runId settles ledger normally
    deps.runs.requested(created.manifest.sessionId, 'appr-wire-1', {
      toolName: 'bash',
      summary: 'echo ok',
      runId: 'run-wire-1'
    })
    assert.equal(activeRun.status, 'needs_approval')
    // Stale runId forwarded through deps.runs.approved is rejected by SessionRunnerRegistry
    deps.runs.approved(created.manifest.sessionId, 'appr-wire-1', { runId: 'run-stale' })
    assert.equal(activeRun.status, 'needs_approval')
    // Matching runId succeeds
    deps.runs.approved(created.manifest.sessionId, 'appr-wire-1', { runId: 'run-wire-1' })
    assert.equal(activeRun.status, 'running')

    // Denied & cancelled also forward runId
    deps.runs.requested(created.manifest.sessionId, 'appr-wire-2', {
      toolName: 'write',
      summary: '/project/f.txt',
      runId: 'run-wire-1'
    })
    deps.runs.denied(created.manifest.sessionId, 'appr-wire-2', { runId: 'run-stale' })
    assert.equal(activeRun.status, 'needs_approval')
    deps.runs.denied(created.manifest.sessionId, 'appr-wire-2', { runId: 'run-wire-1' })
    assert.equal(activeRun.status, 'running')

    deps.runs.requested(created.manifest.sessionId, 'appr-wire-3', {
      toolName: 'edit',
      summary: '/project/f.txt',
      runId: 'run-wire-1'
    })
    deps.runs.cancelled(created.manifest.sessionId, 'appr-wire-3', { runId: 'run-stale' })
    assert.equal(activeRun.status, 'needs_approval')
    deps.runs.cancelled(created.manifest.sessionId, 'appr-wire-3', { runId: 'run-wire-1' })
    assert.equal(activeRun.status, 'running')

    hold.resolve()
    await activeRun.done
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    rmSync(root, { recursive: true, force: true })
  }
})

test('Bug 11: cancelInFlight aborts only in-flight approvals without poisoning session signal, and pre-aborted tool-approval calls markCancelled', async () => {
  const sessionAbort = new AbortController()
  const responded: Array<{ id: string; result: unknown }> = []
  const fakeEngine = {
    events: {
      respondToolApproval: async (id: string, result: unknown) => {
        responded.push({ id, result })
      }
    }
  } as unknown as PhiEngine

  const handlerSignals: AbortSignal[] = []
  const handler = async (
    event: { approvalId?: string },
    ctx: { signal?: AbortSignal; markCancelled?: () => void }
  ): Promise<{ block: true; reason: string } | undefined> => {
    handlerSignals.push(ctx.signal!)
    if (event.approvalId === 'appr-turn-1') {
      await new Promise<void>((resolve) => {
        ctx.signal?.addEventListener('abort', () => {
          ctx.markCancelled?.()
          resolve()
        })
      })
      return { block: true, reason: 'cancelled' }
    }
    return undefined
  }

  const coordinator = new RuntimeToolApprovalCoordinator(
    fakeEngine,
    'sess-abort-reuse',
    [handler],
    sessionAbort.signal
  )

  const turn1 = coordinator.resolve({
    requestId: 'appr-turn-1',
    toolCallId: 'tc-1',
    toolName: 'bash',
    input: { command: 'echo 1' }
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  // Simulate RuntimeAgentSessionProxy.abort(): cancels in-flight approvals without aborting sessionAbort.
  coordinator.cancelInFlight('Session aborted')
  await turn1
  assert.equal(
    sessionAbort.signal.aborted,
    false,
    'session signal must stay live after cancelInFlight'
  )
  assert.equal(handlerSignals[0]?.aborted, true)
  assert.deepEqual(responded, [], 'cancelled turn 1 approval must not send respondToolApproval')

  // Turn 2 on the same session must still approve normally!
  await coordinator.resolve({
    requestId: 'appr-turn-2',
    toolCallId: 'tc-2',
    toolName: 'bash',
    input: { command: 'echo 2' }
  })
  assert.equal(handlerSignals[1]?.aborted, false)
  assert.deepEqual(responded, [{ id: 'appr-turn-2', result: undefined }])

  // Verify pre-aborted tool-approval extension invokes ctx.markCancelled?.() before returning blocked.
  const aborted = new AbortController()
  aborted.abort(new Error('already aborted'))
  let markedCancelled = false
  let toolCallHandler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined
  const ext = createApprovalExtension({ signal: aborted.signal })
  const factoryFn = typeof ext === 'function' ? ext : ext.factory
  factoryFn({
    on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => {
      if (name === 'tool_call') toolCallHandler = fn
    }
  } as never)
  const preAbortedResult = await toolCallHandler?.(
    { toolName: 'bash', input: { command: 'ls' }, toolCallId: 'tc-pre' },
    {
      signal: aborted.signal,
      markCancelled: () => {
        markedCancelled = true
      }
    }
  )
  assert.equal(
    markedCancelled,
    true,
    'pre-aborted approval extension must invoke ctx.markCancelled'
  )
  assert.deepEqual(preAbortedResult, { block: true, reason: '操作已取消' })
})

test('Bug 12, 13, 15, 16: stdio transport-closed classification, interruptHost cancels open dialogs, abort preserves unanswered owners, and in-flight reconnect race reconciles', async () => {
  // 1. Bug 12: KernelRoutedSessionDriver classifies 'Kernel stdio transport is closed' and 'Remote kernel stdio transport is closed' as transient.
  {
    const closeMessages = [
      'Kernel stdio transport is closed.',
      'Remote kernel stdio transport is closed.'
    ]
    for (const msg of closeMessages) {
      const client: KernelSessionClient = {
        request: async (method) => {
          if (method === 'session.create') return { sessionId: 'ks-stdio-err' } as JsonValue
          if (method === 'session.snapshot') {
            return { sessionId: 'ks-stdio-err', cwd: '/project', messages: [] } as JsonValue
          }
          if (method === 'approval.respond') throw new Error(msg)
          return {} as JsonValue
        },
        subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
        onEvent: () => () => undefined,
        onClose: () => () => undefined,
        registerHostHandler: () => () => undefined
      }
      const factory = new KernelSessionFactory({
        launchLocal: async () => ({
          client,
          greeting: {
            protocol: { major: 1, minor: 3 },
            kernel: { version: 'test', ompVersion: 'test' },
            kernelInstanceId: 'inst-stdio-err',
            controllerGeneration: 1,
            capabilities: [],
            lastSeq: 0,
            runtime: { home: '/home/test', agentDir: '/agent' }
          },
          close: async () => undefined
        })
      })
      const driver = await factory.create(
        {
          sessionId: 's-stdio',
          cwd: '/project',
          agentDir: '/agent',
          model: { provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1', reasoning: false },
          sessionManager: { kind: 'memory', cwd: '/project' },
          noTools: true,
          enableToolApproval: true
        },
        new AbortController().signal,
        { event: () => undefined, state: () => undefined }
      )
      const outcome = await driver.respondToolApproval?.('appr-stdio', undefined)
      assert.equal(outcome?.status, 'transient', `expected transient for "${msg}"`)
      await driver.dispose()
      await factory.stop()
    }
  }

  // 2. Bug 13: interruptHost interrupts driver, cancels pending decisions, AND emits interaction_cancelled for open approvals.
  {
    const eventListeners = new Set<(event: KernelEventFrame) => void>()
    const client: KernelSessionClient = {
      request: async (method) => {
        if (method === 'session.create') return { sessionId: 'ks-int' } as JsonValue
        if (method === 'session.snapshot') {
          return { sessionId: 'ks-int', cwd: '/project', messages: [] } as JsonValue
        }
        return {} as JsonValue
      },
      subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
      onEvent: (listener) => {
        eventListeners.add(listener)
        return () => eventListeners.delete(listener)
      },
      onClose: () => () => undefined,
      registerHostHandler: () => () => undefined
    }
    const factory = new KernelSessionFactory({
      launchLocal: async () => ({
        client,
        greeting: {
          protocol: { major: 1, minor: 3 },
          kernel: { version: 'test', ompVersion: 'test' },
          kernelInstanceId: 'inst-int',
          controllerGeneration: 1,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/home/test', agentDir: '/agent' }
        },
        close: async () => undefined
      })
    })
    const engine = new SessionRoutingEngine(
      {
        models: {} as never,
        decisions: {} as never,
        resources: {} as never,
        mcp: {} as never,
        memory: {} as never,
        settings: {} as never,
        host: { register: () => () => undefined },
        sessions: { has: () => false } as never,
        history: {} as never,
        events: {
          onSessionEvent: () => () => undefined,
          onSessionState: () => () => undefined,
          onToolApproval: () => () => undefined,
          respondToolApproval: async () => undefined
        },
        agentRuns: {} as never,
        shellJobs: {} as never,
        stop: async () => undefined
      },
      () => factory
    )
    const receivedEvents: Array<Record<string, unknown>> = []
    engine.events.onSessionEvent('s-int', (ev) =>
      receivedEvents.push(ev as Record<string, unknown>)
    )
    await engine.sessions.create({
      sessionId: 's-int',
      cwd: '/project',
      agentDir: '/agent',
      model: { provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1', reasoning: false },
      sessionManager: { kind: 'memory', cwd: '/project' },
      enableToolApproval: true
    })
    for (const listener of eventListeners) {
      listener({
        kind: 'event',
        seq: 1,
        type: 'approval.requested',
        sessionId: 'ks-int',
        payload: {
          approvalId: 'appr-open-on-interrupt',
          toolCallId: 'tc-open',
          toolName: 'bash',
          input: { command: 'ls' }
        }
      })
    }
    factory.interruptHost('local:/agent', new Error('recovery exhausted'))
    assert.equal(engine.sessions.has('s-int'), false)
    assert.ok(engine.sessions.interruption?.('s-int'))
    assert.ok(
      receivedEvents.some(
        (ev) =>
          ev.type === 'interaction_cancelled' &&
          ev.kind === 'approval' &&
          ev.id === 'appr-open-on-interrupt'
      ),
      'interruptHost must emit interaction_cancelled for open UI approval dialogs'
    )
    await engine.stop()
  }

  // 3. Bug 15 & Bug 16: sessions.abort preserves unanswered live approvalOwners while clearing deferred decisions;
  // and onReconnected arriving while respond() is inFlight reconciles immediately when transient outcome arrives.
  {
    let sink!: RoutedSessionSink
    const respondGate = Promise.withResolvers<void>()
    let respondCalls = 0
    const answered: string[] = []
    const driver: RoutedSessionDriver = {
      isLive: true,
      kernelInstanceId: () => 'inst-race-1',
      protocolMinor: () => APPROVAL_RECONCILIATION_PROTOCOL_MINOR,
      state: () => ({}),
      prompt: async () => ({}),
      followUp: async () => ({}),
      contextUsage: async () => null,
      rename: async () => ({}),
      abort: async () => ({}),
      dispose: async () => undefined,
      respondToolApproval: async (requestId) => {
        respondCalls += 1
        if (requestId === 'appr-inflight' && respondCalls === 1) {
          await respondGate.promise
          return { status: 'transient', reason: 'transport closed' }
        }
        answered.push(requestId)
        return { status: 'confirmed' }
      }
    }
    const factory: RoutedSessionFactory = {
      create: async (_params, _signal, providedSink) => {
        sink = providedSink
        return driver
      }
    }
    const engine = new SessionRoutingEngine(
      {
        models: {} as never,
        decisions: {} as never,
        resources: {} as never,
        mcp: {} as never,
        memory: {} as never,
        settings: {} as never,
        host: { register: () => () => undefined },
        sessions: { has: () => false } as never,
        history: {} as never,
        events: {
          onSessionEvent: () => () => undefined,
          onSessionState: () => () => undefined,
          onToolApproval: () => () => undefined,
          respondToolApproval: async () => undefined
        },
        agentRuns: {} as never,
        shellJobs: {} as never,
        stop: async () => undefined
      },
      () => factory
    )
    const events: Array<Record<string, unknown>> = []
    engine.events.onSessionEvent('s-abort-race', (ev) => events.push(ev as Record<string, unknown>))
    await engine.sessions.create({
      sessionId: 's-abort-race',
      cwd: '/project',
      agentDir: '/agent',
      model: { provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1', reasoning: false },
      sessionManager: { kind: 'memory', cwd: '/project' },
      enableToolApproval: true
    })

    // Bug 15: emit an unanswered approval, call sessions.abort -> live unanswered approval must NOT be blacklisted!
    sink.approval?.({ requestId: 'appr-unanswered', toolName: 'bash', input: {} })
    await engine.sessions.abort({ sessionId: 's-abort-race' })
    await engine.events.respondToolApproval('appr-unanswered', undefined)
    assert.ok(
      answered.includes('appr-unanswered'),
      'sessions.abort must not blacklist live unanswered approvalOwners'
    )

    // Bug 16: respond() is inFlight when onReconnected arrives -> once respond() settles transient, queued reconcile delivers immediately!
    sink.approval?.({ requestId: 'appr-inflight', toolName: 'bash', input: {} })
    respondCalls = 0
    const firstRespond = engine.events.respondToolApproval('appr-inflight', undefined)
    await new Promise<void>((resolve) => setImmediate(resolve))
    sink.reconnected?.({
      sameInstance: true,
      kernelInstanceId: 'inst-race-1',
      protocolMinor: APPROVAL_RECONCILIATION_PROTOCOL_MINOR,
      pendingApprovalIds: ['appr-inflight']
    })
    respondGate.resolve()
    await firstRespond
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
    assert.ok(
      answered.includes('appr-inflight'),
      'queued onReconnected during inFlight respond must trigger immediate reconciliation'
    )

    // retireSession via dispose must cancel remaining open owners and emit interaction_cancelled.
    sink.approval?.({ requestId: 'appr-open-retire', toolName: 'bash', input: {} })
    await engine.sessions.dispose({ sessionId: 's-abort-race' })
    assert.ok(
      events.some(
        (ev) =>
          ev.type === 'interaction_cancelled' &&
          ev.kind === 'approval' &&
          ev.id === 'appr-open-retire'
      ),
      'retireSession must emit interaction_cancelled for open approvals'
    )
  }
})

test('Bug 17: KernelApprovalTracker.pendingIdsForSession includes delivering approvals, and resolveApprovalRunId does not double-claim pendingHostRunId', () => {
  // 1. pendingIdsForSession includes delivering status.
  const tracker = new KernelApprovalTracker(16)
  tracker.add(
    'appr-deliv',
    {
      kind: 'event',
      seq: 1,
      type: 'approval.requested',
      sessionId: 'ks-1',
      payload: { approvalId: 'appr-deliv' }
    },
    1
  )
  const begun = tracker.beginAnswer('appr-deliv', 'approved', {
    sessionId: 'ks-1',
    generation: 1
  })
  assert.equal('kind' in begun && begun.kind === 'deliver', true)
  assert.deepEqual(tracker.pendingIdsForSession('ks-1'), ['appr-deliv'])

  // 2. resolveApprovalRunId clears pendingHostRunId once claimed so another kernel runId cannot hijack it.
  const approvals: Array<{ requestId: string; runId?: string }> = []
  const binding: SessionBinding = {
    logicalSessionId: 'log-1',
    kernelSessionId: 'ks-1',
    hostKey: 'local:/agent',
    params: {
      sessionId: 'log-1',
      cwd: '/project',
      agentDir: '/agent',
      enableToolApproval: true,
      sessionManager: { kind: 'memory', cwd: '/project' }
    },
    resources: {},
    sink: {
      event: () => undefined,
      state: () => undefined,
      approval: (req) => approvals.push(req as { requestId: string; runId?: string })
    },
    state: {},
    disposed: false,
    activeAgentRuns: 0,
    activeAgentRunOwners: new Map(),
    runIdMap: new Map(),
    pendingHostRunId: 'host-run-1'
  }
  projectKernelEvent(
    binding,
    {
      kind: 'event',
      seq: 1,
      type: 'approval.requested',
      sessionId: 'ks-1',
      runId: 'kernel-run-1',
      payload: { approvalId: 'a1', toolName: 'bash', input: {} }
    },
    { approvalId: 'a1', toolName: 'bash', input: {} }
  )
  projectKernelEvent(
    binding,
    {
      kind: 'event',
      seq: 2,
      type: 'approval.requested',
      sessionId: 'ks-1',
      runId: 'kernel-run-2',
      payload: { approvalId: 'a2', toolName: 'bash', input: {} }
    },
    { approvalId: 'a2', toolName: 'bash', input: {} }
  )
  assert.equal(approvals[0]?.runId, 'host-run-1')
  assert.equal(
    approvals[1]?.runId,
    'kernel-run-2',
    'second distinct kernel run must not hijack host-run-1'
  )
})
