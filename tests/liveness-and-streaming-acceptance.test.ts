import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, test } from 'node:test'

import { IPC } from '../src/shared/ipcChannels'
import {
  KERNEL_EVENT_APPROVAL_REQUESTED,
  PHI_KERNEL_PROTOCOL_VERSION,
  TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
  parseFrame,
  StreamingMessageAccumulator,
  TOOLCALL_PREVIEW_HEAD_CHARS,
  type JsonValue,
  type KernelEventFrame
} from '../src/shared/kernel-protocol'
import { decideToolPolicy, type ToolPolicySnapshot } from '../src/shared/tool-policy'
import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import { createWorkerKernelAdapter } from '../src/kernel/worker'
import { bindWorkerOutbound } from '../src/kernel/worker/outbound'
import { sendEvent as emitWorkerEvent } from '../src/main/agent/engine/in-process/ipc'
import { createInProcessExtensionHost } from '../src/main/agent/engine/in-process/extension-host'
import { pendingToolApprovals } from '../src/main/agent/engine/in-process/state'
import {
  clearSessionPolicySnapshot,
  setSessionPolicyFromParams,
  setSessionPolicySnapshot
} from '../src/main/agent/engine/in-process/tool-policy-store'
import { KernelProtocolClient } from '../src/main/agent/engine/kernel-client'
import { projectKernelEvent } from '../src/main/agent/engine/kernel-event-projection'
import { KernelSessionFactory } from '../src/main/agent/engine/kernel-session-factory'
import type {
  KernelSessionClient,
  KernelSessionConnection,
  SessionBinding
} from '../src/main/agent/engine/kernel-session-support'
import { createBridgeToolApprovalExtension } from '../src/main/agent/engine/phi-extension'
import type {
  PhiAgentEvent,
  PhiEngine,
  PhiSessionCreateParams,
  ToolApprovalRequest
} from '../src/main/agent/engine/types'
import { RuntimeToolApprovalCoordinator } from '../src/main/agent/runtime/runtime-tool-approval'
import { StreamingEventCoalescer } from '../src/main/session-runtime/streaming-event-coalescer'
import {
  DEFAULT_AGENT_EVENT_BATCH_WINDOW_MS,
  createAgentEventBatcher
} from '../src/renderer/src/features/chat/lib/agentEventBatcher'
import {
  createAgentEventReducerState,
  reduceAgentEventBatch,
  reduceAgentEventState
} from '../src/renderer/src/lib/agentEventReducer'
import type { AgentEventSummary, ToolCallItem } from '../src/renderer/src/types'

// ---------------------------------------------------------------------------
// Minimal Electron mock for Desktop approval pipeline tests
// ---------------------------------------------------------------------------

const electronMockUrl = 'phi-test:liveness-streaming-acceptance-electron'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: electronMockUrl, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url !== electronMockUrl) {
      return nextLoad(url, context)
    }
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        const state = { focusedWindow: null, windows: [] };
        export const BrowserWindow = {
          getFocusedWindow() { return state.focusedWindow; },
          getAllWindows() { return state.windows; }
        };
        export const app = {
          getPath() { return ${JSON.stringify(tmpdir())}; }
        };
        export const dialog = {};
        export const __electronMock = {
          reset() { state.focusedWindow = null; state.windows = []; },
          setFocusedWindow(win) { state.focusedWindow = win; }
        };
      `
    }
  }
})

type ElectronMockModule = {
  __electronMock: {
    reset: () => void
    setFocusedWindow: (window: FakeWindow | null) => void
  }
}

class FakeWebContents extends EventEmitter {
  destroyed = false
  readonly sent: Array<{ channel: string; payload: unknown; atMs: number }> = []

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload, atMs: performance.now() })
  }
}

class FakeWindow extends EventEmitter {
  destroyed = false
  readonly webContents = new FakeWebContents()

  isDestroyed(): boolean {
    return this.destroyed
  }
}

const { __electronMock } = (await import('electron')) as unknown as ElectronMockModule
const {
  TOOL_DENIED_REASON,
  cancelToolApprovals,
  clearSessionOutsideProjectGrants,
  createApprovalExtension,
  hasPendingToolApprovals,
  resolveToolApproval
} = await import('../src/main/agent/tool-approval')

// ---------------------------------------------------------------------------
// Shared harness utilities + strict per-test cleanup
// ---------------------------------------------------------------------------

type ToolCallHook = (
  event: Record<string, unknown>,
  ctx?: { signal?: AbortSignal; markCancelled?: () => void }
) => Promise<unknown>

interface MeasuredTransportPair {
  readonly server: FrameTransport
  readonly client: FrameTransport
  serverToClientBytes: () => number
  serverToClientLines: () => string[]
  resetMetrics: () => void
}

const tempDirs: string[] = []
const activeSessionIds: string[] = []
const activeCleanups: Array<() => void | Promise<void>> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createMeasuredTransportPair(asyncDelivery = false): MeasuredTransportPair {
  const serverLines = new Set<(line: string) => void>()
  const clientLines = new Set<(line: string) => void>()
  const serverCloses = new Set<() => void>()
  const clientCloses = new Set<() => void>()
  let closed = false
  let bytesSentToClient = 0
  const linesSentToClient: string[] = []

  const closeBoth = (): void => {
    if (closed) return
    closed = true
    for (const listener of [...serverCloses]) listener()
    for (const listener of [...clientCloses]) listener()
  }

  const deliver = (listeners: Set<(line: string) => void>, line: string): void => {
    const emit = (): void => {
      if (closed) return
      for (const listener of [...listeners]) listener(line)
    }
    if (asyncDelivery) queueMicrotask(emit)
    else emit()
  }

  return {
    server: {
      send(line: string) {
        if (closed) return
        bytesSentToClient += Buffer.byteLength(line, 'utf8')
        linesSentToClient.push(line)
        deliver(clientLines, line)
      },
      onLine(listener) {
        serverLines.add(listener)
        return () => serverLines.delete(listener)
      },
      onClose(listener) {
        serverCloses.add(listener)
        return () => serverCloses.delete(listener)
      },
      close: closeBoth
    },
    client: {
      send(line: string) {
        if (closed) return
        deliver(serverLines, line)
      },
      onLine(listener) {
        clientLines.add(listener)
        return () => clientLines.delete(listener)
      },
      onClose(listener) {
        clientCloses.add(listener)
        return () => clientCloses.delete(listener)
      },
      close: closeBoth
    },
    serverToClientBytes: () => bytesSentToClient,
    serverToClientLines: () => linesSentToClient,
    resetMetrics: () => {
      bytesSentToClient = 0
      linesSentToClient.length = 0
    }
  }
}

async function collectToolHooks(
  factories: ReadonlyArray<ReturnType<typeof createBridgeToolApprovalExtension>>
): Promise<ToolCallHook[]> {
  const hooks: ToolCallHook[] = []
  const pi = {
    on(eventName: string, handler: ToolCallHook) {
      if (eventName === 'tool_call') hooks.push(handler)
    }
  }
  for (const factory of factories) {
    await factory(pi as never)
  }
  return hooks
}

async function runToolHooks(
  hooks: readonly ToolCallHook[],
  event: Record<string, unknown>
): Promise<unknown> {
  let current = event
  for (const hook of hooks) {
    const result = await hook(current, {})
    if (result && typeof result === 'object') {
      const record = result as Record<string, unknown>
      if (record.block === true) return record
      if ('input' in record) current = { ...current, input: record.input }
    }
  }
  return current === event ? undefined : { input: current.input }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5)
      timer.unref?.()
    })
  }
}

function splitChunks(text: string, chunkSize: number): string[] {
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize))
  }
  return chunks
}

function assistantHeader(timestamp = 1_700_000_000_000): Record<string, JsonValue> {
  return {
    role: 'assistant',
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet',
    content: [],
    stopReason: 'toolUse',
    timestamp,
    usage: {
      input: 10,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 30,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    }
  }
}

function makeWorkerKernelStack(
  projectDir: string,
  agentDir: string
): {
  core: KernelProtocolCore
  pair: MeasuredTransportPair
  client: KernelProtocolClient
  getSessionId: () => string
} {
  let createdSessionId = ''
  const adapter = createWorkerKernelAdapter({
    agentDir,
    callWorker: async (method, params) => {
      const rec = params as Record<string, unknown>
      if (method === 'session.create') {
        createdSessionId = String(rec.sessionId)
        activeSessionIds.push(createdSessionId)
        if (rec.policySnapshot) setSessionPolicySnapshot(createdSessionId, rec.policySnapshot)
        return { sessionId: createdSessionId, state: { cwd: projectDir, messages: [] } }
      }
      if (method === 'session.policy.set') {
        return setSessionPolicyFromParams(params)
      }
      if (method === 'toolApproval.result') {
        const requestId = String(rec.requestId)
        const resolve = pendingToolApprovals.get(requestId)
        if (!resolve) return false
        pendingToolApprovals.delete(requestId)
        resolve(rec.result ?? null)
        return true
      }
      if (method === 'session.dispose') {
        clearSessionPolicySnapshot(String(rec.sessionId))
        return undefined
      }
      return true
    },
    readSessionState: () => ({ cwd: projectDir, messages: [] })
  })
  const core = new KernelProtocolCore({
    kernelVersion: 'acceptance-test',
    ompVersion: 'acceptance-test',
    handlers: adapter.handlers
  })
  const unbind = adapter.bind(core)
  const pair = createMeasuredTransportPair(true)
  core.attachTransport(pair.server, { trusted: true, connectionId: 'desktop-acceptance' })
  const client = new KernelProtocolClient(pair.client)
  activeCleanups.push(async () => {
    client.close()
    unbind()
    await adapter.closeAll()
  })
  return { core, pair, client, getSessionId: () => createdSessionId }
}

afterEach(async () => {
  cancelToolApprovals()
  __electronMock.reset()
  for (const cleanup of activeCleanups.splice(0).reverse()) {
    await Promise.resolve(cleanup()).catch(() => undefined)
  }
  for (const sessionId of activeSessionIds.splice(0)) {
    clearSessionPolicySnapshot(sessionId)
    clearSessionOutsideProjectGrants(sessionId)
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Test 1 — 30KB write tool call O(n) wire linearity + zero silent round-trips (auto & full)
// ---------------------------------------------------------------------------

test('§8.6 acceptance: 30KB write streams O(n) end-to-end with zero silent approval round-trips in auto & full', async (t) => {
  assert.equal(PHI_KERNEL_PROTOCOL_VERSION.minor, 5)
  assert.equal(TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR, 5)
  assert.equal(DEFAULT_AGENT_EVENT_BATCH_WINDOW_MS, 100)

  const projectDir = makeTempDir('phi-acc-stream-project-')
  const agentDir = makeTempDir('phi-acc-stream-agent-')

  // Generate realistic 30KB+ write payload (>= 30,753 bytes from §8.1 incident) split into ~200+ chunks.
  const contentBody = '0123456789abcdef_trace_line_payload_\n'.repeat(850)
  const expectedArgs = { path: 'trace.md', content: contentBody }
  const serializedArgs = JSON.stringify(expectedArgs)
  const payloadBytes = Buffer.byteLength(serializedArgs, 'utf8')
  assert.ok(payloadBytes >= 30_753, `expected >= 30753 bytes, got ${payloadBytes}`)
  const chunks = splitChunks(serializedArgs, 160)
  assert.ok(chunks.length >= 200, `expected >= 200 chunks, got ${chunks.length}`)

  for (const mode of ['auto', 'full'] as const) {
    const sessionId = `ks-stream-${mode}`
    activeSessionIds.push(sessionId)

    const core = new KernelProtocolCore({
      kernelVersion: 'acceptance-test',
      ompVersion: 'acceptance-test',
      disconnectPolicy: 'wait-for-reconnect',
      replayCapacity: 4096,
      handlers: {
        'events.subscribe': () => ({ subscribed: true, lastSeq: 0 }),
        'session.close': () => ({ closed: true })
      }
    })
    const pair = createMeasuredTransportPair(false)
    core.attachTransport(pair.server, { trusted: true, connectionId: `desktop-${mode}` })
    const client = new KernelProtocolClient(pair.client)

    let clearOutboundSession: ((id: string) => void) | undefined
    const unbindOutbound = bindWorkerOutbound({
      agentDir,
      core,
      activeRunId: () => `run-${mode}`,
      persistentSession: () => undefined,
      projectSessionState: () => ({ cwd: projectDir, messages: [] }),
      diagnoseDroppedEvent: () => undefined,
      rejectAuthPrompt: () => undefined,
      registerSessionCleanup: (fn) => {
        clearOutboundSession = fn
      }
    })
    activeCleanups.push(() => {
      clearOutboundSession?.(sessionId)
      unbindOutbound()
      client.close()
    })

    const greeting = await client.hello({ takeover: true })
    assert.equal(greeting.protocol.minor, 5)
    await client.subscribe(0)
    pair.resetMetrics()

    // Wire Worker execution-point policy snapshot (auto / full)
    setSessionPolicySnapshot(sessionId, {
      version: mode === 'auto' ? 1 : 2,
      permissionMode: mode,
      projectRoot: projectDir,
      toolClassifications: {}
    })
    const extHost = createInProcessExtensionHost({ cwd: projectDir })
    const hooks = await collectToolHooks([
      createBridgeToolApprovalExtension(
        {
          cwd: projectDir,
          agentDir,
          projectBound: true,
          enableToolApproval: true,
          sessionId,
          useBrowserTextVault: false,
          phiAgents: []
        },
        extHost
      )
    ])

    // Desktop projection -> StreamingEventCoalescer -> Renderer AgentEventBatcher -> Reducer
    let nowMs = 0
    const coalescerTimers: Array<{ due: number; fn: () => void; cancelled: boolean }> = []
    let pendingBatchFlush: (() => void) | null = null
    let coalescedEmitCount = 0
    let rendererBatchFlushes = 0
    let reducerState = createAgentEventReducerState()
    let maxObservedStreamingBytes = 0
    let observedStreamingPreview = ''

    const batcher = createAgentEventBatcher({
      windowMs: DEFAULT_AGENT_EVENT_BATCH_WINDOW_MS,
      scheduleFlush: (cb) => {
        pendingBatchFlush = cb
        return () => {
          if (pendingBatchFlush === cb) pendingBatchFlush = null
        }
      },
      onFlushBatch: (events) => {
        rendererBatchFlushes += 1
        reducerState = reduceAgentEventBatch(reducerState, events)
        const item = reducerState.messages.find((m): m is ToolCallItem => m.role === 'tool')
        if (item?.streamingArgsBytes) {
          maxObservedStreamingBytes = Math.max(maxObservedStreamingBytes, item.streamingArgsBytes)
        }
        if (item?.streamingArgsPreview) {
          observedStreamingPreview = item.streamingArgsPreview
        }
      },
      onImmediateEvent: (event) => {
        reducerState = reduceAgentEventState(reducerState, event)
      }
    })

    const coalescer = new StreamingEventCoalescer({
      intervalMs: 24,
      now: () => nowMs,
      setTimer: (fn, delay) => {
        const entry = { due: nowMs + delay, fn, cancelled: false }
        coalescerTimers.push(entry)
        return entry as unknown as ReturnType<typeof setTimeout>
      },
      clearTimer: (timer) => {
        ;(timer as unknown as { cancelled: boolean }).cancelled = true
      },
      onEmit: (payload) => {
        coalescedEmitCount += 1
        batcher.push({
          ...(payload as unknown as AgentEventSummary),
          phiSessionId: sessionId,
          sessionPath: `/tmp/${sessionId}.jsonl`,
          cwd: projectDir,
          sessionGeneration: 1,
          createdAt: new Date(1_700_000_000_000 + nowMs).toISOString()
        })
      }
    })

    const projectedEvents: PhiAgentEvent[] = []
    let desktopApprovalHandlerCalls = 0
    let approvalFramesOnWire = 0
    const binding: SessionBinding = {
      logicalSessionId: sessionId,
      kernelSessionId: sessionId,
      hostKey: `local:${projectDir}`,
      params: {
        sessionId,
        cwd: projectDir,
        agentDir,
        enableToolApproval: true,
        sessionManager: { kind: 'memory', cwd: projectDir }
      },
      resources: {},
      protocolMinor: 5,
      sink: {
        event: (event) => {
          projectedEvents.push(event)
          coalescer.publish(
            {
              ...(event as unknown as Record<string, unknown>),
              phiSessionId: sessionId,
              runId: `run-${mode}`,
              sessionGeneration: 1
            },
            sessionId
          )
        },
        state: () => undefined,
        approval: () => {
          desktopApprovalHandlerCalls += 1
        }
      },
      state: {},
      disposed: false,
      activeAgentRuns: 0,
      activeAgentRunOwners: new Map(),
      streamingAccumulator: new StreamingMessageAccumulator()
    }

    client.onEvent((event) => {
      if (event.type === KERNEL_EVENT_APPROVAL_REQUESTED) approvalFramesOnWire += 1
      const payload =
        event.payload !== null && typeof event.payload === 'object' && !Array.isArray(event.payload)
          ? (event.payload as Record<string, JsonValue>)
          : undefined
      projectKernelEvent(binding, event, payload)
    })

    const emitSessionEvent = (payload: Record<string, unknown>): void => {
      emitWorkerEvent('sessionEvent', payload, { sessionId })
    }

    const header = assistantHeader()
    const toolCallId = `tc-write-${mode}`
    emitSessionEvent({ type: 'message_start', message: header })
    emitSessionEvent({
      type: 'message_update',
      message: header,
      assistantMessageEvent: { type: 'start', partial: header }
    })

    const startCall = { type: 'toolCall', id: toolCallId, name: 'write', arguments: {} }
    const startMsg = { ...header, content: [startCall] }
    emitSessionEvent({
      type: 'message_update',
      message: startMsg,
      assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: startMsg }
    })

    // Stream 300+ chunks reproducing OMP's O(n^2) raw message/partial bloat on Worker input
    let accumulated = ''
    for (let i = 0; i < chunks.length; i += 1) {
      accumulated += chunks[i]
      const bloatedCall = {
        type: 'toolCall',
        id: toolCallId,
        name: 'write',
        arguments: {},
        partialJson: accumulated
      }
      const bloatedMsg = { ...header, content: [bloatedCall] }
      emitSessionEvent({
        type: 'message_update',
        message: bloatedMsg,
        assistantMessageEvent: {
          type: 'toolcall_delta',
          contentIndex: 0,
          delta: chunks[i],
          partial: bloatedMsg
        }
      })

      // Advance simulated clock gently (1ms/chunk) and flush coalescer/renderer frames periodically.
      nowMs += 1
      for (const timer of coalescerTimers) {
        if (!timer.cancelled && timer.due <= nowMs) {
          timer.cancelled = true
          timer.fn()
        }
      }
      if (nowMs % 100 === 0 && pendingBatchFlush) {
        const flush = pendingBatchFlush
        pendingBatchFlush = null
        flush()
      }
    }

    const finalCall = { type: 'toolCall', id: toolCallId, name: 'write', arguments: expectedArgs }
    const finalMsg = { ...header, content: [finalCall] }
    const tToolCallEnd = performance.now()
    emitSessionEvent({
      type: 'message_update',
      message: finalMsg,
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: finalCall,
        partial: finalMsg
      }
    })
    emitSessionEvent({
      type: 'message_update',
      message: finalMsg,
      assistantMessageEvent: { type: 'done', reason: 'toolUse', message: finalMsg }
    })
    emitSessionEvent({ type: 'message_end', message: finalMsg })
    const streamWireBytes = pair.serverToClientBytes()

    // Synchronous execution-point policy check directly transitions toolcall_end -> tool_execution_start!
    const hookResult = await runToolHooks(hooks, {
      toolCallId,
      toolName: 'write',
      input: { path: join(projectDir, 'trace.md'), content: contentBody }
    })
    assert.equal(hookResult, undefined, `write must be synchronously allowed in ${mode} mode`)

    emitSessionEvent({
      type: 'tool_execution_start',
      toolCallId,
      toolName: 'write',
      args: expectedArgs
    })
    const toolcallEndToExecStartMs = performance.now() - tToolCallEnd
    emitSessionEvent({
      type: 'tool_execution_end',
      toolCallId,
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'Wrote trace.md' }] },
      isError: false
    })
    coalescer.flush()
    batcher.flush()

    // 1. O(n) wire linearity assertion (streaming turn: message_start .. message_end)
    const wireBytes = streamWireBytes
    const wireBudget = 3 * payloadBytes + 64 * 1024
    assert.ok(
      wireBytes <= wireBudget,
      `[${mode}] streamWireBytes (${wireBytes}) exceeded O(n) budget 3*payload+64KB (${wireBudget})`
    )

    // Verify every wire toolcall_delta frame stripped message & partial and stayed O(1)
    const deltaLines = pair.serverToClientLines().filter((line) => {
      const parsed = parseFrame(line)
      if (!('kind' in parsed) || parsed.kind !== 'event') return false
      const payload = parsed.payload as Record<string, unknown>
      const ame = payload?.assistantMessageEvent as Record<string, unknown> | undefined
      return payload?.type === 'message_update' && ame?.type === 'toolcall_delta'
    })
    assert.equal(deltaLines.length, chunks.length)
    const firstDeltaLen = Buffer.byteLength(deltaLines[0], 'utf8')
    const maxDeltaLen = Math.max(...deltaLines.map((line) => Buffer.byteLength(line, 'utf8')))
    assert.ok(
      maxDeltaLen <= firstDeltaLen + 64,
      `[${mode}] delta frame grew with content (first=${firstDeltaLen}, max=${maxDeltaLen})`
    )

    // 2. Coalescer & renderer batcher reduced 300+ deltas dramatically while showing previewHead
    assert.ok(
      coalescedEmitCount < chunks.length / 4,
      `expected coalesced emits << ${chunks.length}`
    )
    assert.ok(
      rendererBatchFlushes <= 10,
      `expected bounded renderer batches, got ${rendererBatchFlushes}`
    )
    assert.ok(maxObservedStreamingBytes > 0)
    assert.equal(observedStreamingPreview, serializedArgs.slice(0, TOOLCALL_PREVIEW_HEAD_CHARS))

    // 3. Exact reconstructed write path + 30KB content at toolcall_end and message_end
    const projectedEnd = projectedEvents.find(
      (event) =>
        event.type === 'message_update' &&
        (event.assistantMessageEvent as Record<string, unknown> | undefined)?.type ===
          'toolcall_end'
    )
    assert.ok(projectedEnd)
    const endAme = projectedEnd.assistantMessageEvent as Record<string, unknown>
    const reconstructedToolCall = endAme.toolCall as {
      arguments: { path: string; content: string }
    }
    assert.equal(reconstructedToolCall.arguments.path, 'trace.md')
    assert.equal(reconstructedToolCall.arguments.content, contentBody)

    const projectedMessageEnd = projectedEvents.find((event) => event.type === 'message_end')
    assert.ok(projectedMessageEnd)
    const endBlocks = (projectedMessageEnd.message as Record<string, unknown>).content as Array<{
      arguments: { path: string; content: string }
    }>
    assert.equal(endBlocks[0].arguments.path, 'trace.md')
    assert.equal(endBlocks[0].arguments.content, contentBody)

    const finalToolItem = reducerState.messages.find((m): m is ToolCallItem => m.role === 'tool')
    assert.ok(finalToolItem)
    assert.equal(finalToolItem.status, 'done')
    assert.equal(finalToolItem.streamingArgsBytes, undefined)

    // 4. Zero silent approval round-trips
    assert.equal(approvalFramesOnWire, 0, `[${mode}] expected 0 approval.requested frames`)
    assert.equal(
      desktopApprovalHandlerCalls,
      0,
      `[${mode}] expected 0 Desktop approval handler calls`
    )
    assert.equal(pendingToolApprovals.size, 0, `[${mode}] expected 0 Worker pending approvals`)
    assert.equal(core.pendingApprovalIdsForSession(sessionId).length, 0)
    assert.equal(hasPendingToolApprovals(sessionId), false)

    t.diagnostic(
      `[Test 1/${mode}] payloadBytes=${payloadBytes} chunks=${chunks.length} wireBytes=${wireBytes} ` +
        `ratio=${(wireBytes / payloadBytes).toFixed(2)}x coalescedEmits=${coalescedEmitCount} ` +
        `rendererBatches=${rendererBatchFlushes} approvalFrames=${approvalFramesOnWire} ` +
        `desktopHandlers=${desktopApprovalHandlerCalls} toolcallEndToExecStartMs=${toolcallEndToExecStartMs.toFixed(2)}`
    )
  }

  // Fine-grained 300+ vs 600+ chunk scaling check (30KB vs 60KB) proves strict O(n) ~2.0x slope
  // even when Worker receives realistic growing O(n^2) message + partial + partialJson payloads.
  const measureFineGrainedStream = async (
    repeats: number
  ): Promise<{ bytes: number; rawInputBytes: number; chunks: number }> => {
    const sid = `ks-scale-${repeats}`
    const scaleCore = new KernelProtocolCore({
      kernelVersion: 'acceptance-test',
      ompVersion: 'acceptance-test',
      replayCapacity: 4096,
      handlers: {
        'events.subscribe': () => ({ subscribed: true, lastSeq: 0 }),
        'session.close': () => ({ closed: true })
      }
    })
    const scalePair = createMeasuredTransportPair(false)
    scaleCore.attachTransport(scalePair.server, { trusted: true, connectionId: `scale-${repeats}` })
    const scaleClient = new KernelProtocolClient(scalePair.client)
    let clearScale: ((id: string) => void) | undefined
    const unbindScale = bindWorkerOutbound({
      agentDir,
      core: scaleCore,
      activeRunId: () => `run-scale-${repeats}`,
      persistentSession: () => undefined,
      projectSessionState: () => ({ cwd: projectDir, messages: [] }),
      diagnoseDroppedEvent: () => undefined,
      rejectAuthPrompt: () => undefined,
      registerSessionCleanup: (fn) => {
        clearScale = fn
      }
    })
    try {
      await scaleClient.hello({ takeover: true })
      await scaleClient.subscribe(0)
      scalePair.resetMetrics()

      const body = '0123456789abcdef_trace_line_payload_\n'.repeat(repeats)
      const args = { path: 'trace.md', content: body }
      const rawJson = JSON.stringify(args)
      const fineChunks = splitChunks(rawJson, 96)
      const hdr = assistantHeader()
      const startMsg = {
        ...hdr,
        content: [{ type: 'toolCall', id: 'tc-s', name: 'write', arguments: {} }]
      }
      emitWorkerEvent('sessionEvent', { type: 'message_start', message: hdr }, { sessionId: sid })
      emitWorkerEvent(
        'sessionEvent',
        {
          type: 'message_update',
          message: startMsg,
          assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: startMsg }
        },
        { sessionId: sid }
      )
      let scaleAccumulated = ''
      let rawInputBytes = 0
      for (const chunk of fineChunks) {
        scaleAccumulated += chunk
        const bloatedCall = {
          type: 'toolCall',
          id: 'tc-s',
          name: 'write',
          arguments: {},
          partialJson: scaleAccumulated
        }
        const bloatedMsg = { ...hdr, content: [bloatedCall] }
        // Uncompacted OMP event carries both `message` and `assistantMessageEvent.partial`.
        rawInputBytes += 2 * Buffer.byteLength(scaleAccumulated, 'utf8')
        emitWorkerEvent(
          'sessionEvent',
          {
            type: 'message_update',
            message: bloatedMsg,
            assistantMessageEvent: {
              type: 'toolcall_delta',
              contentIndex: 0,
              delta: chunk,
              partial: bloatedMsg
            }
          },
          { sessionId: sid }
        )
      }
      const endCall = { type: 'toolCall', id: 'tc-s', name: 'write', arguments: args }
      const endMsg = { ...hdr, content: [endCall] }
      emitWorkerEvent(
        'sessionEvent',
        {
          type: 'message_update',
          message: endMsg,
          assistantMessageEvent: {
            type: 'toolcall_end',
            contentIndex: 0,
            toolCall: endCall,
            partial: endMsg
          }
        },
        { sessionId: sid }
      )
      emitWorkerEvent('sessionEvent', { type: 'message_end', message: endMsg }, { sessionId: sid })
      clearScale?.(sid)
      return {
        bytes: scalePair.serverToClientBytes(),
        rawInputBytes,
        chunks: fineChunks.length
      }
    } finally {
      unbindScale()
      scaleClient.close()
    }
  }

  const s30 = await measureFineGrainedStream(850)
  const s60 = await measureFineGrainedStream(1700)
  assert.ok(s30.chunks >= 300, `expected >= 300 fine-grained chunks, got ${s30.chunks}`)
  assert.ok(s60.chunks >= 600, `expected >= 600 fine-grained chunks, got ${s60.chunks}`)
  const rawInputRatio = s60.rawInputBytes / s30.rawInputBytes
  assert.ok(
    rawInputRatio >= 3.8 && rawInputRatio <= 4.2,
    `expected O(n^2) ~4.0x uncompacted raw input growth, got ${rawInputRatio.toFixed(3)}x`
  )
  const scaleRatio = s60.bytes / s30.bytes
  assert.ok(
    scaleRatio >= 1.9 && scaleRatio <= 2.1,
    `expected linear ~2.0x wire scaling (30KB->60KB), got ${scaleRatio.toFixed(3)}x (${s30.bytes} -> ${s60.bytes})`
  )
  assert.ok(
    s60.bytes < s60.rawInputBytes / 50,
    `expected >=50x wire compaction vs raw O(n^2) input (wire=${s60.bytes}, raw=${s60.rawInputBytes})`
  )
  t.diagnostic(
    `[Test 1/scaling] rawInput=${s30.rawInputBytes}B->${s60.rawInputBytes}B (${rawInputRatio.toFixed(2)}x O(n^2)) ` +
      `wire=${s30.bytes}B(${s30.chunks}ch)->${s60.bytes}B(${s60.chunks}ch) (${scaleRatio.toFixed(3)}x O(n))`
  )
})

// ---------------------------------------------------------------------------
// Test 2 — ask mode 1:1 prompt invariant + live ask -> auto Kernel settlement + §5 metrics
// ---------------------------------------------------------------------------

test('§5 & §8.6 acceptance: ask mode 1:1 prompt invariant, live ask->auto Kernel settlement, and zero pending leaks', async (t) => {
  const projectDir = makeTempDir('phi-acc-ask-project-')
  const agentDir = makeTempDir('phi-acc-ask-agent-')
  const { core, client } = makeWorkerKernelStack(projectDir, agentDir)

  const greeting = await client.hello({ takeover: true })
  assert.equal(greeting.protocol.minor, 5)
  await client.subscribe(0)

  const created = (await client.request('session.create', {
    cwd: projectDir,
    model: { provider: 'openai', id: 'gpt-4.1' },
    sessionManager: { kind: 'memory' },
    enableToolApproval: true,
    projectBound: true,
    policySnapshot: {
      version: 1,
      permissionMode: 'ask',
      projectRoot: projectDir,
      toolClassifications: {}
    }
  })) as { sessionId: string }
  const sessionId = created.sessionId

  // Desktop approval extension with shouldGate: () => false proves NO auto-approve branch triggers on ask!
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  let shouldGateCalls = 0
  const approvalExtension = createApprovalExtension({
    shouldGate: () => {
      shouldGateCalls += 1
      return false
    },
    getWindow: () => window as never,
    getContext: () => ({ sessionId, runId: 'run-ask', cwd: projectDir })
  })
  let desktopHandler: ToolCallHook | undefined
  if (typeof approvalExtension !== 'function') {
    await approvalExtension.factory({
      on(name: string, fn: ToolCallHook) {
        if (name === 'tool_call') desktopHandler = fn
      }
    } as never)
  }
  assert.ok(desktopHandler)

  const desktopRespondCalls: string[] = []
  const confirmedApprovals = new Map<string, number>()
  const fakeEngine = {
    events: {
      respondToolApproval: async (requestId: string, result: unknown) => {
        desktopRespondCalls.push(requestId)
        const blocked =
          result && typeof result === 'object' && (result as { block?: unknown }).block === true
        await client.request(
          'approval.respond',
          { approvalId: requestId, decision: blocked ? 'denied' : 'approved' },
          { sessionId }
        )
        confirmedApprovals.set(requestId, performance.now())
      }
    }
  } as unknown as PhiEngine

  const coordinator = new RuntimeToolApprovalCoordinator(
    fakeEngine,
    sessionId,
    [desktopHandler as never],
    new AbortController().signal
  )
  activeCleanups.push(() => coordinator.dispose())

  let approvalRequestedFrames = 0
  const projectedApprovals: ToolApprovalRequest[] = []
  const cancelledEvents: Array<{ id?: string; reason?: string; atMs: number }> = []
  const binding: SessionBinding = {
    logicalSessionId: sessionId,
    kernelSessionId: sessionId,
    hostKey: `local:${projectDir}`,
    params: {
      sessionId,
      cwd: projectDir,
      agentDir,
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    },
    resources: {},
    protocolMinor: 5,
    sink: {
      event(event) {
        coordinator.handleSessionEvent(event)
        if (event.type === 'interaction_cancelled') {
          cancelledEvents.push({
            id: typeof event.id === 'string' ? event.id : undefined,
            reason: typeof event.reason === 'string' ? event.reason : undefined,
            atMs: performance.now()
          })
        }
      },
      state() {
        return undefined
      },
      approval(request) {
        const req = request as ToolApprovalRequest
        projectedApprovals.push(req)
        void coordinator.resolve(req)
      }
    },
    state: {},
    disposed: false,
    activeAgentRuns: 0,
    activeAgentRunOwners: new Map()
  }

  client.onEvent((event) => {
    if (event.type === KERNEL_EVENT_APPROVAL_REQUESTED) approvalRequestedFrames += 1
    const payload =
      event.payload !== null && typeof event.payload === 'object' && !Array.isArray(event.payload)
        ? (event.payload as Record<string, JsonValue>)
        : undefined
    projectKernelEvent(binding, event, payload)
  })

  const extHost = createInProcessExtensionHost({ cwd: projectDir })
  const hooks = await collectToolHooks([
    createBridgeToolApprovalExtension(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        sessionId,
        useBrowserTextVault: false,
        phiAgents: []
      },
      extHost
    )
  ])

  // --- Phase A: Explicit user approval in ask mode ---
  let phaseAExecutions = 0
  const tPublishA = performance.now()
  const writeA = runToolHooks(hooks, {
    toolCallId: 'tc-ask-1',
    toolName: 'write',
    input: { path: join(projectDir, 'a.md'), content: 'ask-phase-a' }
  }).then((res) => {
    if (!res || (res as { block?: boolean }).block !== true) phaseAExecutions += 1
    return res
  })

  await waitFor(
    () =>
      window.webContents.sent.filter((m) => m.channel === IPC.tool.approvalRequested).length === 1
  )
  const visibleMsgA = window.webContents.sent.find((m) => m.channel === IPC.tool.approvalRequested)!
  const publishToVisibleMs = visibleMsgA.atMs - tPublishA

  assert.equal(approvalRequestedFrames, 1)
  assert.equal(projectedApprovals.length, 1)
  assert.equal(shouldGateCalls, 0, 'kernel-authoritative ask must NEVER invoke local shouldGate')
  assert.equal(phaseAExecutions, 0)
  assert.equal(core.pendingApprovalIdsForSession(sessionId).length, 1)
  assert.equal(hasPendingToolApprovals(sessionId), true)

  const approvalIdA = projectedApprovals[0].requestId
  const tDecisionA = performance.now()
  assert.equal(resolveToolApproval(approvalIdA, true, window.webContents), true)
  assert.equal(await writeA, undefined)
  await waitFor(() => confirmedApprovals.has(approvalIdA))
  const decisionToConfirmMs = confirmedApprovals.get(approvalIdA)! - tDecisionA

  assert.equal(phaseAExecutions, 1)
  assert.equal(desktopRespondCalls.length, 1)
  assert.equal(core.pendingApprovalIdsForSession(sessionId).length, 0)
  assert.equal(pendingToolApprovals.size, 0)
  assert.equal(hasPendingToolApprovals(sessionId), false)

  // --- Phase B: Live ask -> auto switch settled authoritatively by Kernel ---
  let phaseBExecutions = 0
  const writeB = runToolHooks(hooks, {
    toolCallId: 'tc-ask-2',
    toolName: 'write',
    input: { path: join(projectDir, 'b.md'), content: 'ask-to-auto' }
  }).then((res) => {
    if (!res || (res as { block?: boolean }).block !== true) phaseBExecutions += 1
    return res
  })

  await waitFor(
    () =>
      window.webContents.sent.filter((m) => m.channel === IPC.tool.approvalRequested).length === 2
  )
  const approvalIdB = projectedApprovals[1].requestId
  assert.equal(approvalRequestedFrames, 2)
  assert.equal(phaseBExecutions, 0)
  assert.equal(core.pendingApprovalIdsForSession(sessionId).length, 1)
  assert.equal(hasPendingToolApprovals(sessionId), true)

  const tSwitchStart = performance.now()
  const switchOutcome = (await client.request(
    'session.policy.set',
    {
      snapshot: {
        version: 2,
        permissionMode: 'auto',
        projectRoot: projectDir,
        toolClassifications: {}
      }
    },
    { sessionId }
  )) as { accepted: boolean; version: number; resolvedApprovalIds?: string[] }

  assert.deepEqual(switchOutcome, {
    accepted: true,
    version: 2,
    resolvedApprovalIds: [approvalIdB]
  })

  // Tool unblocks and executes EXACTLY ONCE.
  assert.equal(await writeB, undefined)
  assert.equal(phaseBExecutions, 1)

  // Kernel emits interaction.cancelled and Desktop removes pending card without racing approval.respond.
  await waitFor(
    () =>
      cancelledEvents.some((e) => e.id === approvalIdB) &&
      window.webContents.sent.some(
        (m) => m.channel === IPC.tool.approvalCancelled && m.payload === approvalIdB
      ) &&
      !hasPendingToolApprovals(sessionId)
  )
  const cancelCleanupMs = performance.now() - tSwitchStart

  assert.equal(cancelledEvents.find((e) => e.id === approvalIdB)?.reason, 'policy_updated_allow')
  assert.equal(
    desktopRespondCalls.length,
    1,
    'Desktop must NOT send approval.respond after Kernel settlement'
  )
  assert.equal(shouldGateCalls, 0)
  assert.equal(core.pendingApprovalIdsForSession(sessionId).length, 0)
  assert.equal(pendingToolApprovals.size, 0)
  assert.equal(hasPendingToolApprovals(sessionId), false)

  // Late stale approval.respond is rejected with CANCELLED.
  await assert.rejects(
    client.request(
      'approval.respond',
      { approvalId: approvalIdB, decision: 'approved' },
      { sessionId }
    ),
    /cancelled/i
  )

  t.diagnostic(
    `[Test 2/ask] publishToVisibleMs=${publishToVisibleMs.toFixed(2)} ` +
      `decisionToConfirmMs=${decisionToConfirmMs.toFixed(2)} ` +
      `cancelCleanupMs=${cancelCleanupMs.toFixed(2)} ` +
      `approvalFrames=${approvalRequestedFrames} desktopPrompts=${
        window.webContents.sent.filter((m) => m.channel === IPC.tool.approvalRequested).length
      } phaseBExecutions=${phaseBExecutions} kernelPending=0 desktopPending=0`
  )
})

// ---------------------------------------------------------------------------
// Test 3 — abort() + snapshot terminal convergence (§8.5 C & §8.6)
// ---------------------------------------------------------------------------

test('§8.5C & §8.6 acceptance: abort() and snapshot convergence settle waitForRun when run.completed is missing', async (t) => {
  const projectDir = makeTempDir('phi-acc-converge-project-')
  const agentDir = makeTempDir('phi-acc-converge-agent-')

  let launchCount = 0
  let activeRunId: string | undefined
  let lastRun: { runId: string; status: 'completed' | 'cancelled' } | undefined
  let closeCurrentTransport: (() => void) | undefined
  let nextRun = 0

  const factory = new KernelSessionFactory({
    reconnectMaxAttempts: 2,
    reconnectBackoffMs: [0],
    sleep: async () => undefined,
    launchLocal: async () => {
      launchCount += 1
      const eventListeners = new Set<(event: KernelEventFrame) => void>()
      const closeListeners = new Set<() => void>()
      closeCurrentTransport = () => {
        for (const listener of [...closeListeners]) listener()
      }
      const client: KernelSessionClient = {
        request: async (method) => {
          if (method === 'session.create' || method === 'session.open') {
            return { sessionId: 'ks-converge' } as JsonValue
          }
          if (method === 'session.prompt') {
            const runId = `run-converge-${++nextRun}`
            activeRunId = runId
            lastRun = undefined
            // Deliberately emit NO run.completed event to simulate lost/delayed completion!
            return { accepted: true, runId } as JsonValue
          }
          if (method === 'session.abort') {
            if (activeRunId) {
              lastRun = { runId: activeRunId, status: 'cancelled' }
              activeRunId = undefined
            }
            return { cancelled: true } as JsonValue
          }
          if (method === 'session.snapshot') {
            return {
              sessionId: 'ks-converge',
              cwd: projectDir,
              messages: [],
              ...(activeRunId ? { activeRunId } : {}),
              ...(lastRun ? { lastRun } : {})
            } as JsonValue
          }
          if (method === 'session.close') return { closed: true } as JsonValue
          return {} as JsonValue
        },
        subscribe: async () => ({ subscribed: true, lastSeq: 0, replayGap: launchCount > 1 }),
        onEvent: (listener) => {
          eventListeners.add(listener)
          return () => eventListeners.delete(listener)
        },
        onClose: (listener) => {
          closeListeners.add(listener)
          return () => closeListeners.delete(listener)
        },
        registerHostHandler: () => () => undefined
      }
      const connection: KernelSessionConnection = {
        client,
        greeting: {
          protocol: { major: 1, minor: 5 },
          kernel: { version: 'acceptance-test', ompVersion: 'acceptance-test' },
          kernelInstanceId: 'inst-converge-1',
          controllerGeneration: launchCount,
          capabilities: [
            'session.create',
            'session.open',
            'session.prompt',
            'session.abort',
            'session.snapshot'
          ],
          lastSeq: 0,
          runtime: { home: tmpdir(), agentDir }
        },
        close: async () => undefined
      }
      return connection
    }
  })
  activeCleanups.push(() => factory.stop())

  const params: PhiSessionCreateParams = {
    sessionId: 'logical-converge',
    cwd: projectDir,
    agentDir,
    model: { provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1', reasoning: false },
    sessionManager: { kind: 'memory', cwd: projectDir },
    enableToolApproval: false
  }
  const driver = await factory.create(params, new AbortController().signal, {
    event: () => undefined,
    state: () => undefined
  })

  // --- Path A: abort() -> refreshState() -> settleRunFromSnapshot converges cancelled run ---
  const promptA = driver.prompt('start long write')
  await waitFor(() => activeRunId === 'run-converge-1')

  const tAbort = performance.now()
  const abortedState = await driver.abort()
  const promptAResult = await promptA
  const abortConvergeMs = performance.now() - tAbort

  assert.equal(
    promptAResult.runStatus,
    'cancelled',
    'prompt() must converge to cancelled via snapshot'
  )
  assert.equal(abortedState.cwd, projectDir)

  // --- Path B: Remote completes without run.completed -> snapshot read on reconnect converges completed run ---
  const promptB = driver.prompt('finish remotely')
  await waitFor(() => activeRunId === 'run-converge-2')

  // Remote finishes run silently (no run.completed frame), then transport drops & reconnects with replayGap.
  lastRun = { runId: 'run-converge-2', status: 'completed' }
  activeRunId = undefined
  const tSnapshot = performance.now()
  closeCurrentTransport?.()

  const promptBResult = await promptB
  const snapshotConvergeMs = performance.now() - tSnapshot
  assert.equal(promptBResult.runStatus, undefined, 'completed run resolves cleanly without hanging')

  // Verify host has 0 pending run waiters left after both convergences!
  const hostMap = (factory as unknown as { hosts: Map<string, { activeWaiterCount: number }> })
    .hosts
  for (const host of hostMap.values()) {
    assert.equal(host.activeWaiterCount, 0, 'expected 0 pending run waiters after convergence')
  }

  t.diagnostic(
    `[Test 3/convergence] abortConvergeMs=${abortConvergeMs.toFixed(2)} ` +
      `snapshotConvergeMs=${snapshotConvergeMs.toFixed(2)} activeWaiters=0`
  )
})

// ---------------------------------------------------------------------------
// Test 4 — Fail-closed & deny timeline semantics (§8.6)
// ---------------------------------------------------------------------------

test('§8.6 acceptance: missing snapshot, unknown tool, minor < 5 fail closed to ask, and user deny blocks cleanly', async (t) => {
  const projectDir = makeTempDir('phi-acc-failclosed-project-')
  const agentDir = makeTempDir('phi-acc-failclosed-agent-')

  // 1. Pure function fail-closed invariants: missing snapshot & fail-closed unknown tool NEVER allow
  assert.deepEqual(
    decideToolPolicy(null, { toolName: 'read', input: { path: 'a.txt' }, cwd: projectDir }),
    { action: 'ask', kind: 'unknown_policy', reason: 'missing_or_invalid_policy_snapshot' }
  )
  assert.deepEqual(
    decideToolPolicy(undefined, { toolName: 'write', input: { path: 'a.txt' }, cwd: projectDir }),
    { action: 'ask', kind: 'unknown_policy', reason: 'missing_or_invalid_policy_snapshot' }
  )
  const askSnapshotWithUnknown: ToolPolicySnapshot = {
    version: 1,
    permissionMode: 'ask',
    projectRoot: projectDir,
    toolClassifications: {},
    failClosedUnknownTools: ['custom_mystery']
  }
  assert.equal(
    decideToolPolicy(askSnapshotWithUnknown, {
      toolName: 'custom_mystery',
      input: {},
      cwd: projectDir
    }).action,
    'ask'
  )
  assert.equal(
    decideToolPolicy(askSnapshotWithUnknown, {
      toolName: 'mcp__custom__mystery',
      input: {},
      cwd: projectDir
    }).action,
    'ask'
  )
  assert.equal(
    decideToolPolicy(askSnapshotWithUnknown, {
      toolName: 'skill_run',
      input: { skill: 'unknown', script: 'mutate.py' },
      cwd: projectDir
    }).action,
    'ask'
  )

  // 2. Protocol minor < 5 (minor: 4) omits policySnapshot, disables session.policy.set, and fails closed on new Kernel
  {
    const recordedMethods: Array<{ method: string; params: JsonValue }> = []
    const legacyClient: KernelSessionClient = {
      request: async (method, params) => {
        recordedMethods.push({ method, params })
        if (method === 'session.create') {
          assert.equal('policySnapshot' in (params as Record<string, unknown>), false)
          return { sessionId: 'ks-minor-4' } as JsonValue
        }
        if (method === 'session.snapshot') {
          return { sessionId: 'ks-minor-4', cwd: projectDir, messages: [] } as JsonValue
        }
        if (method === 'session.close') return { closed: true } as JsonValue
        throw new Error(`Unexpected minor:4 method: ${method}`)
      },
      subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
      onEvent: () => () => undefined,
      onClose: () => () => undefined,
      registerHostHandler: () => () => undefined
    }
    const factory = new KernelSessionFactory({
      launchLocal: async () => ({
        client: legacyClient,
        greeting: {
          protocol: { major: 1, minor: 4 },
          kernel: { version: 'old', ompVersion: 'old' },
          kernelInstanceId: 'inst-minor-4',
          controllerGeneration: 1,
          capabilities: ['session.create', 'session.snapshot', 'session.close'],
          lastSeq: 0,
          runtime: { home: tmpdir(), agentDir }
        },
        close: async () => undefined
      }),
      buildPolicySnapshot: () => ({
        version: 1,
        permissionMode: 'auto',
        projectRoot: projectDir,
        toolClassifications: {}
      })
    })
    activeCleanups.push(() => factory.stop())
    const driver = await factory.create(
      {
        sessionId: 'logical-minor-4',
        cwd: projectDir,
        agentDir,
        model: { provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1', reasoning: false },
        sessionManager: { kind: 'memory', cwd: projectDir },
        enableToolApproval: true
      },
      new AbortController().signal,
      { event: () => undefined, state: () => undefined }
    )
    const setRes = await driver.setToolPolicy!({
      version: 2,
      permissionMode: 'auto',
      projectRoot: projectDir,
      toolClassifications: {}
    })
    assert.deepEqual(setRes, { accepted: false, version: 0 })
    assert.equal(
      recordedMethods.some((r) => r.method === 'session.policy.set'),
      false
    )
  }

  // 3. Live Worker+Kernel fail-closed (no snapshot) + Desktop user DENY blocks execution & records timeline denial
  const { core, client } = makeWorkerKernelStack(projectDir, agentDir)
  await client.hello({ takeover: true })
  await client.subscribe(0)

  // Deliberately create session WITHOUT policySnapshot -> Kernel/Worker MUST fail closed to ask!
  const created = (await client.request('session.create', {
    cwd: projectDir,
    model: { provider: 'openai', id: 'gpt-4.1' },
    sessionManager: { kind: 'memory' },
    enableToolApproval: true,
    projectBound: true
  })) as { sessionId: string }
  const sessionId = created.sessionId

  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  const approvalExtension = createApprovalExtension({
    getWindow: () => window as never,
    getContext: () => ({ sessionId, runId: 'run-deny', cwd: projectDir })
  })
  let desktopHandler: ToolCallHook | undefined
  if (typeof approvalExtension !== 'function') {
    await approvalExtension.factory({
      on(name: string, fn: ToolCallHook) {
        if (name === 'tool_call') desktopHandler = fn
      }
    } as never)
  }
  assert.ok(desktopHandler)

  const confirmedDenies = new Set<string>()
  const fakeEngine = {
    events: {
      respondToolApproval: async (requestId: string, result: unknown) => {
        const blocked =
          result && typeof result === 'object' && (result as { block?: unknown }).block === true
        const reason =
          blocked && typeof (result as { reason?: unknown }).reason === 'string'
            ? (result as { reason: string }).reason
            : undefined
        await client.request(
          'approval.respond',
          {
            approvalId: requestId,
            decision: blocked ? 'denied' : 'approved',
            ...(reason ? { reason } : {})
          },
          { sessionId }
        )
        confirmedDenies.add(requestId)
      }
    }
  } as unknown as PhiEngine

  const coordinator = new RuntimeToolApprovalCoordinator(
    fakeEngine,
    sessionId,
    [desktopHandler as never],
    new AbortController().signal
  )
  activeCleanups.push(() => coordinator.dispose())

  const receivedApprovals: ToolApprovalRequest[] = []
  const binding: SessionBinding = {
    logicalSessionId: sessionId,
    kernelSessionId: sessionId,
    hostKey: `local:${projectDir}`,
    params: {
      sessionId,
      cwd: projectDir,
      agentDir,
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    },
    resources: {},
    protocolMinor: 5,
    sink: {
      event: (event) => coordinator.handleSessionEvent(event),
      state: () => undefined,
      approval: (request) => {
        const req = request as ToolApprovalRequest
        receivedApprovals.push(req)
        void coordinator.resolve(req)
      }
    },
    state: {},
    disposed: false,
    activeAgentRuns: 0,
    activeAgentRunOwners: new Map()
  }

  client.onEvent((event) => {
    const payload =
      event.payload !== null && typeof event.payload === 'object' && !Array.isArray(event.payload)
        ? (event.payload as Record<string, JsonValue>)
        : undefined
    projectKernelEvent(binding, event, payload)
  })

  const extHost = createInProcessExtensionHost({ cwd: projectDir })
  const hooks = await collectToolHooks([
    createBridgeToolApprovalExtension(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        sessionId,
        useBrowserTextVault: false,
        phiAgents: []
      },
      extHost
    )
  ])

  let toolExecutions = 0
  const writeCall = runToolHooks(hooks, {
    toolCallId: 'tc-deny-1',
    toolName: 'write',
    input: { path: join(projectDir, 'blocked.md'), content: 'should-not-write' }
  }).then((res) => {
    if (!res || (res as { block?: boolean }).block !== true) toolExecutions += 1
    return res
  })

  // Must fail closed to ask -> visible Desktop prompt!
  await waitFor(
    () =>
      receivedApprovals.length === 1 &&
      window.webContents.sent.some((m) => m.channel === IPC.tool.approvalRequested)
  )
  const approvalId = receivedApprovals[0].requestId

  // User clicks Deny
  assert.equal(resolveToolApproval(approvalId, false, window.webContents), true)
  const hookOutcome = (await writeCall) as { block?: boolean; reason?: string } | undefined
  await waitFor(() => confirmedDenies.has(approvalId))

  assert.equal(hookOutcome?.block, true, 'denied tool call MUST be blocked')
  assert.equal(toolExecutions, 0, 'denied tool call MUST NEVER execute')
  assert.ok(
    typeof hookOutcome?.reason === 'string' && hookOutcome.reason.length > 0,
    'denial must carry a non-empty reason'
  )

  // Verify denial reduces cleanly into timeline ToolCallItem with error status
  let timeline = createAgentEventReducerState()
  const denialText = hookOutcome?.reason ?? TOOL_DENIED_REASON
  timeline = reduceAgentEventState(timeline, {
    type: 'tool_execution_start',
    phiSessionId: sessionId,
    runId: 'run-deny',
    toolCallId: 'tc-deny-1',
    toolName: 'write',
    args: { path: 'blocked.md', content: 'should-not-write' }
  })
  timeline = reduceAgentEventState(timeline, {
    type: 'tool_execution_end',
    phiSessionId: sessionId,
    runId: 'run-deny',
    toolCallId: 'tc-deny-1',
    toolName: 'write',
    result: { content: [{ type: 'text', text: denialText }] },
    isError: true
  })

  const deniedItem = timeline.messages.find((m): m is ToolCallItem => m.role === 'tool')
  assert.ok(deniedItem)
  assert.equal(deniedItem.status, 'error')
  assert.ok(
    (deniedItem.output ?? '').includes(denialText),
    `expected timeline output to include denial reason "${denialText}", got "${deniedItem.output ?? ''}"`
  )

  // Zero pending leaks on Kernel and Desktop
  assert.equal(core.pendingApprovalIdsForSession(sessionId).length, 0)
  assert.equal(pendingToolApprovals.size, 0)
  assert.equal(hasPendingToolApprovals(sessionId), false)

  t.diagnostic(
    `[Test 4/fail-closed+deny] missingSnapshot=ask unknownTool=ask minor<5=fail-closed ` +
      `deniedExecutions=${toolExecutions} timelineStatus=${deniedItem.status} kernelPending=0 desktopPending=0`
  )
})
