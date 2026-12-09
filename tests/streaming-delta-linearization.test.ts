import assert from 'node:assert/strict'
import test from 'node:test'

import {
  KERNEL_EVENT_RUN_COMPLETED,
  KERNEL_EVENT_SESSION_EVENT,
  PHI_KERNEL_PROTOCOL_VERSION,
  STREAMING_DELTA_PROTOCOL_MINOR,
  StreamingMessageAccumulator,
  StreamingWireEncoder,
  TOOLCALL_PREVIEW_HEAD_CHARS,
  encodeFrame,
  parseFrame,
  type JsonValue,
  type KernelEventFrame
} from '../src/shared/kernel-protocol'

type ParsedFrame = Extract<ReturnType<typeof parseFrame>, { kind: string }>
import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import { bindWorkerOutbound } from '../src/kernel/worker/outbound'
import { sendEvent as emitWorkerEvent } from '../src/main/agent/engine/in-process/ipc'
import { KernelProtocolClient } from '../src/main/agent/engine/kernel-client'
import { projectKernelEvent } from '../src/main/agent/engine/kernel-event-projection'
import { reopenHostSessionsForFactory } from '../src/main/agent/engine/kernel-session-reopen'
import type { SessionBinding } from '../src/main/agent/engine/kernel-session-support'
import type { KernelExecutionHost } from '../src/main/agent/engine/kernel-execution-host'
import type { PhiAgentEvent } from '../src/main/agent/engine/types'
import { StreamingEventCoalescer } from '../src/main/session-runtime/streaming-event-coalescer'
import {
  DEFAULT_AGENT_EVENT_BATCH_WINDOW_MS,
  createAgentEventBatcher,
  isCoalescableAgentEvent
} from '../src/renderer/src/features/chat/lib/agentEventBatcher'
import {
  createAgentEventReducerState,
  reduceAgentEventBatch,
  reduceAgentEventState
} from '../src/renderer/src/lib/agentEventReducer'
import { firstTranscriptContentChange } from '../src/renderer/src/features/chat/lib/agentEventContentRevision'
import {
  TOOL_ARGS_PREVIEW_CHARS,
  formatBytes,
  isToolArgsPreviewTruncated,
  sliceUtf16Safe,
  toolArgsPreviewText,
  toolStreamingArgsPreviewText,
  utf8ByteLength
} from '../src/renderer/src/lib/toolOutputPresentation'
import { chatCopy } from '../src/renderer/src/features/chat/lib/chatCopy'
import { getUiLanguage, setUiLanguage } from '../src/renderer/src/lib/i18n'
import type { AgentEventSummary, ToolCallItem } from '../src/renderer/src/types'

interface PipePair {
  server: FrameTransport
  client: FrameTransport
  serverToClientBytes: () => number
  serverToClientLines: () => string[]
  resetMetrics: () => void
}

function createMeasuredTransportPair(): PipePair {
  const serverLineListeners = new Set<(line: string) => void>()
  const clientLineListeners = new Set<(line: string) => void>()
  const serverCloseListeners = new Set<() => void>()
  const clientCloseListeners = new Set<() => void>()
  let closed = false
  let bytesSentToClient = 0
  const linesSentToClient: string[] = []

  const closeBoth = (): void => {
    if (closed) return
    closed = true
    for (const listener of [...serverCloseListeners]) listener()
    for (const listener of [...clientCloseListeners]) listener()
  }

  const server: FrameTransport = {
    send(line: string) {
      if (closed) return
      bytesSentToClient += Buffer.byteLength(line, 'utf8')
      linesSentToClient.push(line)
      for (const listener of [...clientLineListeners]) listener(line)
    },
    onLine(listener) {
      serverLineListeners.add(listener)
      return () => serverLineListeners.delete(listener)
    },
    onClose(listener) {
      serverCloseListeners.add(listener)
      return () => serverCloseListeners.delete(listener)
    },
    close: closeBoth
  }

  const client: FrameTransport = {
    send(line: string) {
      if (closed) return
      for (const listener of [...serverLineListeners]) listener(line)
    },
    onLine(listener) {
      clientLineListeners.add(listener)
      return () => clientLineListeners.delete(listener)
    },
    onClose(listener) {
      clientCloseListeners.add(listener)
      return () => clientCloseListeners.delete(listener)
    },
    close: closeBoth
  }

  return {
    server,
    client,
    serverToClientBytes: () => bytesSentToClient,
    serverToClientLines: () => linesSentToClient,
    resetMetrics: () => {
      bytesSentToClient = 0
      linesSentToClient.length = 0
    }
  }
}

function makeCore(): KernelProtocolCore {
  return new KernelProtocolCore({
    kernelVersion: '1.0.0',
    ompVersion: '1.0.0',
    disconnectPolicy: 'wait-for-reconnect',
    replayCapacity: 4096,
    handlers: {
      'events.subscribe': () => ({ subscribed: true, lastSeq: 0 }),
      'session.close': () => ({ closed: true })
    }
  })
}

function makeBinding(events: PhiAgentEvent[]): SessionBinding {
  return {
    logicalSessionId: 'phi-1',
    kernelSessionId: 'ks-1',
    hostKey: 'local:/tmp',
    params: {
      sessionId: 'phi-1',
      cwd: '/tmp',
      agentDir: '/tmp/.phi',
      enableToolApproval: false,
      sessionManager: { kind: 'memory', cwd: '/tmp' }
    },
    resources: {},
    sink: {
      event: (event) => events.push(event),
      state: () => undefined
    },
    state: {},
    disposed: false,
    activeAgentRuns: 0,
    activeAgentRunOwners: new Map(),
    streamingAccumulator: new StreamingMessageAccumulator()
  }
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

function splitChunks(text: string, chunkSize: number): string[] {
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize))
  }
  return chunks
}

test('30KB streaming write tool call stays strictly O(n) on wire and reconstructs exact arguments', async () => {
  assert.ok(PHI_KERNEL_PROTOCOL_VERSION.minor >= STREAMING_DELTA_PROTOCOL_MINOR)
  assert.equal(STREAMING_DELTA_PROTOCOL_MINOR, 4)

  const core = makeCore()
  const pair = createMeasuredTransportPair()
  core.attachTransport(pair.server, { trusted: true, connectionId: 'modern-client' })

  const client = new KernelProtocolClient(pair.client)
  const projectedEvents: PhiAgentEvent[] = []
  const binding = makeBinding(projectedEvents)
  client.onEvent((event) => {
    projectKernelEvent(
      binding,
      event,
      event.payload !== null && typeof event.payload === 'object' && !Array.isArray(event.payload)
        ? (event.payload as Record<string, JsonValue>)
        : undefined
    )
  })

  const greeting = await client.hello({ takeover: true })
  assert.equal(greeting.protocol.minor, PHI_KERNEL_PROTOCOL_VERSION.minor)
  await client.subscribe(0)
  pair.resetMetrics()

  const contentBody = '0123456789abcdef_line_payload\n'.repeat(1025)
  assert.ok(Buffer.byteLength(contentBody, 'utf8') >= 30_000)
  const expectedArgs = { path: 'trace.md', content: contentBody }
  const serializedArgs = JSON.stringify(expectedArgs)
  const argBytes = Buffer.byteLength(serializedArgs, 'utf8')
  const chunks = splitChunks(serializedArgs, 320)
  assert.ok(chunks.length >= 90)

  const encoder = new StreamingWireEncoder()
  const header = assistantHeader()
  const emit = (rawPayload: JsonValue): void => {
    core.emitEvent(KERNEL_EVENT_SESSION_EVENT, encoder.encode(rawPayload), {
      sessionId: 'ks-1',
      runId: 'run-1'
    })
  }

  emit({ type: 'message_start', message: header })
  emit({
    type: 'message_update',
    message: header,
    assistantMessageEvent: { type: 'start', partial: header }
  })

  const initialToolCall = { type: 'toolCall', id: 'tc-write-1', name: 'write', arguments: {} }
  const startMsg = { ...header, content: [initialToolCall] }
  emit({
    type: 'message_update',
    message: startMsg,
    assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: startMsg }
  })

  // Simulate OMP's O(n^2) raw event stream carrying growing message + partial + partialJson.
  let accumulated = ''
  for (const chunk of chunks) {
    accumulated += chunk
    const bloatedCall = {
      type: 'toolCall',
      id: 'tc-write-1',
      name: 'write',
      arguments: {},
      partialJson: accumulated
    }
    const bloatedMsg = { ...header, content: [bloatedCall] }
    emit({
      type: 'message_update',
      message: bloatedMsg,
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        delta: chunk,
        partial: bloatedMsg
      }
    })
  }

  const finalToolCall = {
    type: 'toolCall',
    id: 'tc-write-1',
    name: 'write',
    arguments: expectedArgs
  }
  const finalMsg = { ...header, content: [finalToolCall] }
  emit({
    type: 'message_update',
    message: finalMsg,
    assistantMessageEvent: {
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: finalToolCall,
      partial: finalMsg
    }
  })
  emit({
    type: 'message_update',
    message: finalMsg,
    assistantMessageEvent: { type: 'done', reason: 'toolUse', message: finalMsg }
  })
  emit({ type: 'message_end', message: finalMsg })

  const totalWireBytes = pair.serverToClientBytes()
  const wireBudget = 3 * argBytes + 32_768
  assert.ok(
    totalWireBytes <= wireBudget,
    `Expected O(n) wire bytes (${totalWireBytes}) <= 3*argBytes + 32KB (${wireBudget})`
  )

  // Verify every toolcall_delta wire frame stayed tiny and stripped message/partial.
  const deltaLines = pair.serverToClientLines().filter((line) => {
    const parsed = parseFrame(line)
    if (!('kind' in parsed) || parsed.kind !== 'event') return false
    const payload = parsed.payload as Record<string, unknown>
    const ame = payload?.assistantMessageEvent as Record<string, unknown> | undefined
    return payload?.type === 'message_update' && ame?.type === 'toolcall_delta'
  })
  assert.equal(deltaLines.length, chunks.length)
  const firstDeltaBytes = Buffer.byteLength(deltaLines[0], 'utf8')
  const lastDeltaBytes = Buffer.byteLength(deltaLines[deltaLines.length - 1], 'utf8')
  assert.ok(
    Math.abs(lastDeltaBytes - firstDeltaBytes) <= 320,
    `Per-delta wire size must stay O(1), not grow with accumulated content (first=${firstDeltaBytes}, last=${lastDeltaBytes})`
  )
  for (const line of deltaLines) {
    const frame = parseFrame(line) as KernelEventFrame
    const payload = frame.payload as Record<string, unknown>
    assert.equal(payload.message, undefined)
    assert.equal(payload.streamingWire, 1)
    const ame = payload.assistantMessageEvent as Record<string, unknown>
    assert.equal(ame.partial, undefined)
    assert.equal(ame.toolCallId, 'tc-write-1')
    assert.equal(ame.toolName, 'write')
  }

  // Verify projected toolcall_delta events carry bounded previewHead and monotonic receivedBytes.
  const projectedDeltas = projectedEvents.filter(
    (event) =>
      event.type === 'message_update' &&
      (event.assistantMessageEvent as Record<string, unknown> | undefined)?.type ===
        'toolcall_delta'
  )
  assert.equal(projectedDeltas.length, chunks.length)
  const lastDeltaAme = projectedDeltas.at(-1)?.assistantMessageEvent as Record<string, unknown>
  assert.equal(lastDeltaAme.toolCallId, 'tc-write-1')
  assert.equal(lastDeltaAme.toolName, 'write')
  assert.equal(lastDeltaAme.receivedBytes, argBytes)
  assert.equal(lastDeltaAme.previewHead, serializedArgs.slice(0, TOOLCALL_PREVIEW_HEAD_CHARS))
  assert.equal(lastDeltaAme.partial, undefined)

  // Verify reconstructed toolcall_end and message_end carry exact byte-for-byte 30KB arguments.
  const projectedToolCallEnd = projectedEvents.find(
    (event) =>
      event.type === 'message_update' &&
      (event.assistantMessageEvent as Record<string, unknown> | undefined)?.type === 'toolcall_end'
  )
  assert.ok(projectedToolCallEnd)
  const endAme = projectedToolCallEnd.assistantMessageEvent as Record<string, unknown>
  assert.deepEqual((endAme.toolCall as Record<string, unknown>).arguments, expectedArgs)
  assert.deepEqual(
    ((endAme.partial as Record<string, unknown>).content as Array<Record<string, unknown>>)[0]
      .arguments,
    expectedArgs
  )

  const projectedMessageEnd = projectedEvents.find((event) => event.type === 'message_end')
  assert.ok(projectedMessageEnd)
  const endContent = (projectedMessageEnd.message as Record<string, unknown>).content as Array<
    Record<string, unknown>
  >
  assert.deepEqual(endContent[0].arguments, expectedArgs)

  client.close()
})

test('high-chunk-count 30KB vs 60KB toolcall streams scale strictly linearly O(n) via worker outbound', async () => {
  const measureWireForSize = async (
    repeats: number
  ): Promise<{ totalWireBytes: number; reconstructedContent: string; chunkCount: number }> => {
    const core = makeCore()
    const pair = createMeasuredTransportPair()
    core.attachTransport(pair.server, { trusted: true, connectionId: `lin-${repeats}` })
    const client = new KernelProtocolClient(pair.client)
    const projected: PhiAgentEvent[] = []
    const binding = makeBinding(projected)
    client.onEvent((event) => {
      projectKernelEvent(
        binding,
        event,
        event.payload !== null && typeof event.payload === 'object' && !Array.isArray(event.payload)
          ? (event.payload as Record<string, JsonValue>)
          : undefined
      )
    })

    let clearSession: ((sessionId: string) => void) | undefined
    const unbind = bindWorkerOutbound({
      agentDir: '/tmp/.phi',
      core,
      activeRunId: () => 'run-lin',
      persistentSession: () => undefined,
      projectSessionState: () => ({}),
      diagnoseDroppedEvent: () => undefined,
      rejectAuthPrompt: () => undefined,
      registerSessionCleanup: (fn) => {
        clearSession = fn
      }
    })

    try {
      await client.hello({ takeover: true })
      await client.subscribe(0)
      pair.resetMetrics()

      const body = '0123456789abcdef_line_payload\n'.repeat(repeats)
      const args = { path: 'trace.md', content: body }
      const serialized = JSON.stringify(args)
      const chunks = splitChunks(serialized, 30)
      const header = assistantHeader()
      const startMsg = {
        ...header,
        content: [{ type: 'toolCall', id: 'tc-lin', name: 'write', arguments: {} }]
      }
      emitWorkerEvent(
        'sessionEvent',
        { type: 'message_start', message: header },
        { sessionId: 'ks-1' }
      )
      emitWorkerEvent(
        'sessionEvent',
        {
          type: 'message_update',
          message: startMsg,
          assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: startMsg }
        },
        { sessionId: 'ks-1' }
      )
      for (const chunk of chunks) {
        emitWorkerEvent(
          'sessionEvent',
          {
            type: 'message_update',
            message: startMsg,
            assistantMessageEvent: {
              type: 'toolcall_delta',
              contentIndex: 0,
              delta: chunk,
              partial: startMsg
            }
          },
          { sessionId: 'ks-1' }
        )
      }
      const finalToolCall = { type: 'toolCall', id: 'tc-lin', name: 'write', arguments: args }
      const finalMsg = { ...header, content: [finalToolCall] }
      emitWorkerEvent(
        'sessionEvent',
        {
          type: 'message_update',
          message: finalMsg,
          assistantMessageEvent: {
            type: 'toolcall_end',
            contentIndex: 0,
            toolCall: finalToolCall,
            partial: finalMsg
          }
        },
        { sessionId: 'ks-1' }
      )
      emitWorkerEvent(
        'sessionEvent',
        { type: 'message_end', message: finalMsg },
        { sessionId: 'ks-1' }
      )
      clearSession?.('ks-1')

      const toolEnd = projected.find(
        (event) =>
          event.type === 'message_update' &&
          (event.assistantMessageEvent as Record<string, unknown> | undefined)?.type ===
            'toolcall_end'
      )
      assert.ok(toolEnd)
      const endToolCall = (toolEnd.assistantMessageEvent as Record<string, unknown>)
        .toolCall as Record<string, unknown>
      const reconstructedContent = (endToolCall.arguments as { content: string }).content
      assert.equal(reconstructedContent, body)

      return {
        totalWireBytes: pair.serverToClientBytes(),
        reconstructedContent,
        chunkCount: chunks.length
      }
    } finally {
      unbind()
      client.close()
    }
  }

  const run30k = await measureWireForSize(1025)
  const run60k = await measureWireForSize(2050)
  assert.ok(run30k.chunkCount >= 1000)
  assert.ok(run60k.chunkCount >= 2000)
  const ratio = run60k.totalWireBytes / run30k.totalWireBytes
  assert.ok(
    ratio >= 1.9 && ratio <= 2.1,
    `Expected linear ~2.0x scaling from 30KB to 60KB, got ${ratio.toFixed(3)}x (${run30k.totalWireBytes} -> ${run60k.totalWireBytes})`
  )
})

test('new Kernel (minor 4) expands compact streaming events for legacy minor 3 desktops (live and replay)', async () => {
  const core = makeCore()
  const encoder = new StreamingWireEncoder()
  const header = assistantHeader()
  const toolArgs = { path: 'notes.md', content: 'hello legacy world' }
  const toolArgsJson = JSON.stringify(toolArgs)
  const partA = toolArgsJson.slice(0, 14)
  const partB = toolArgsJson.slice(14)

  const emitCompact = (raw: JsonValue): void => {
    core.emitEvent(KERNEL_EVENT_SESSION_EVENT, encoder.encode(raw), {
      sessionId: 'ks-legacy',
      runId: 'run-legacy'
    })
  }

  // First connect a legacy minor 3 client to receive live events.
  const livePair = createMeasuredTransportPair()
  core.attachTransport(livePair.server, { trusted: true, connectionId: 'legacy-live' })
  const liveFrames: ParsedFrame[] = []
  livePair.client.onLine((line) => {
    const parsed = parseFrame(line)
    if ('kind' in parsed) liveFrames.push(parsed)
  })

  livePair.client.send(
    encodeFrame({
      kind: 'request',
      id: 'hello-1',
      method: 'kernel.hello',
      params: {
        protocol: { major: 1, minor: 3 },
        client: { name: 'legacy-desktop', version: '0.1.0' },
        takeover: true
      },
      generation: 0
    })
  )
  const helloResp = liveFrames.find((f) => f.kind === 'response' && f.id === 'hello-1')
  assert.ok(helloResp && helloResp.kind === 'response' && helloResp.ok)
  const generation = (helloResp.result as { controllerGeneration: number }).controllerGeneration
  assert.equal((helloResp.result as { protocol: { minor: number } }).protocol.minor, 3)

  livePair.client.send(
    encodeFrame({
      kind: 'request',
      id: 'sub-1',
      method: 'events.subscribe',
      params: { afterSeq: 0 },
      generation
    })
  )

  const startMsg = {
    ...header,
    content: [{ type: 'toolCall', id: 'tc-1', name: 'write', arguments: {} }]
  }
  emitCompact({ type: 'message_start', message: header })
  emitCompact({
    type: 'message_update',
    message: header,
    assistantMessageEvent: { type: 'start', partial: header }
  })
  emitCompact({
    type: 'message_update',
    message: startMsg,
    assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: startMsg }
  })
  emitCompact({
    type: 'message_update',
    message: startMsg,
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      delta: partA,
      partial: startMsg
    }
  })

  // Record seq mid-stream to verify replay seeding on a new legacy connection!
  const liveEventsBeforeReconnect = liveFrames.filter(
    (f): f is KernelEventFrame => f.kind === 'event'
  )
  const midStreamSeq = liveEventsBeforeReconnect.at(-1)?.seq ?? 0
  assert.ok(midStreamSeq > 0)

  const liveDelta = liveEventsBeforeReconnect.find((event) => {
    const payload = event.payload as Record<string, unknown>
    return (
      payload.type === 'message_update' &&
      (payload.assistantMessageEvent as Record<string, unknown> | undefined)?.type ===
        'toolcall_delta'
    )
  })
  assert.ok(liveDelta)
  const liveDeltaPayload = liveDelta.payload as Record<string, unknown>
  assert.equal(liveDeltaPayload.streamingWire, undefined)
  assert.ok(liveDeltaPayload.message)
  const liveDeltaAme = liveDeltaPayload.assistantMessageEvent as Record<string, unknown>
  assert.ok(liveDeltaAme.partial)
  const livePartialBlock = (
    (liveDeltaAme.partial as Record<string, unknown>).content as Array<Record<string, unknown>>
  )[0]
  assert.equal(livePartialBlock.partialJson, partA)

  // Emit remaining delta + toolcall_end + done while disconnected, then replay on new minor 3 client.
  livePair.client.close?.()
  emitCompact({
    type: 'message_update',
    message: startMsg,
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      delta: partB,
      partial: startMsg
    }
  })
  const finalToolCall = { type: 'toolCall', id: 'tc-1', name: 'write', arguments: toolArgs }
  const finalMsg = { ...header, content: [finalToolCall] }
  emitCompact({
    type: 'message_update',
    message: finalMsg,
    assistantMessageEvent: {
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: finalToolCall,
      partial: finalMsg
    }
  })
  emitCompact({
    type: 'message_update',
    message: finalMsg,
    assistantMessageEvent: { type: 'done', reason: 'toolUse', message: finalMsg }
  })

  const replayPair = createMeasuredTransportPair()
  core.attachTransport(replayPair.server, { trusted: true, connectionId: 'legacy-replay' })
  const replayFrames: ParsedFrame[] = []
  replayPair.client.onLine((line) => {
    const parsed = parseFrame(line)
    if ('kind' in parsed) replayFrames.push(parsed)
  })

  replayPair.client.send(
    encodeFrame({
      kind: 'request',
      id: 'hello-2',
      method: 'kernel.hello',
      params: {
        protocol: { major: 1, minor: 3 },
        client: { name: 'legacy-desktop', version: '0.1.0' },
        takeover: true
      },
      generation: 0
    })
  )
  const hello2 = replayFrames.find((f) => f.kind === 'response' && f.id === 'hello-2')
  assert.ok(hello2 && hello2.kind === 'response' && hello2.ok)
  const gen2 = (hello2.result as { controllerGeneration: number }).controllerGeneration
  replayPair.client.send(
    encodeFrame({
      kind: 'request',
      id: 'sub-2',
      method: 'events.subscribe',
      params: { afterSeq: midStreamSeq },
      generation: gen2
    })
  )

  const replayedEvents = replayFrames.filter((f): f is KernelEventFrame => f.kind === 'event')
  const replayedEnd = replayedEvents.find((event) => {
    const payload = event.payload as Record<string, unknown>
    return (
      payload.type === 'message_update' &&
      (payload.assistantMessageEvent as Record<string, unknown> | undefined)?.type ===
        'toolcall_end'
    )
  })
  assert.ok(replayedEnd, 'replayed legacy client receives expanded toolcall_end')
  const replayedEndPayload = replayedEnd.payload as Record<string, unknown>
  assert.equal(replayedEndPayload.streamingWire, undefined)
  const replayedEndAme = replayedEndPayload.assistantMessageEvent as Record<string, unknown>
  assert.deepEqual((replayedEndAme.toolCall as Record<string, unknown>).arguments, toolArgs)

  const replayedDone = replayedEvents.find((event) => {
    const payload = event.payload as Record<string, unknown>
    return (
      payload.type === 'message_update' &&
      (payload.assistantMessageEvent as Record<string, unknown> | undefined)?.type === 'done'
    )
  })
  assert.ok(replayedDone, 'replayed legacy client receives expanded done with full message')
  const doneAme = (replayedDone.payload as Record<string, unknown>).assistantMessageEvent as Record<
    string,
    unknown
  >
  const doneMsg = doneAme.message as Record<string, unknown>
  assert.equal(doneMsg.stopReason, 'toolUse')
  assert.deepEqual((doneMsg.content as Array<Record<string, unknown>>)[0].arguments, toolArgs)
})

test('legacy Kernel (minor 3) payloads pass through new Desktop projection untouched', () => {
  const projected: PhiAgentEvent[] = []
  const binding = makeBinding(projected)
  const legacyMsg = {
    ...assistantHeader(),
    content: [{ type: 'text', text: 'hello' }]
  }
  const legacyPayload: JsonValue = {
    type: 'message_update',
    message: legacyMsg,
    assistantMessageEvent: {
      type: 'text_delta',
      contentIndex: 0,
      delta: 'hello',
      partial: legacyMsg
    }
  }
  projectKernelEvent(
    binding,
    {
      kind: 'event',
      seq: 1,
      type: KERNEL_EVENT_SESSION_EVENT,
      sessionId: 'ks-1',
      payload: legacyPayload
    },
    legacyPayload as Record<string, JsonValue>
  )
  assert.equal(projected.length, 1)
  assert.deepEqual(projected[0], legacyPayload)
})

test('lifecycle resets (REPLAY_GAP, run.completed, message_end) prevent stale chunk leakage and non-streaming toolcall_end preserves args', async () => {
  const encoder = new StreamingWireEncoder()
  const projected: PhiAgentEvent[] = []
  const binding = makeBinding(projected)
  const header = assistantHeader()

  const pushCompact = (raw: JsonValue, seq: number): void => {
    const wire = encoder.encode(raw)
    projectKernelEvent(
      binding,
      {
        kind: 'event',
        seq,
        type: KERNEL_EVENT_SESSION_EVENT,
        sessionId: 'ks-1',
        payload: wire
      },
      wire as Record<string, JsonValue>
    )
  }

  // Partial incomplete tool call interrupted by run.completed (no message_end).
  const staleStartMsg = {
    ...header,
    content: [{ type: 'toolCall', id: 'tc-stale', name: 'write', arguments: {} }]
  }
  pushCompact(
    {
      type: 'message_update',
      message: staleStartMsg,
      assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: staleStartMsg }
    },
    1
  )
  pushCompact(
    {
      type: 'message_update',
      message: staleStartMsg,
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        delta: '{"stale":true',
        partial: staleStartMsg
      }
    },
    2
  )

  // Simulate run.completed -> must reset accumulator.
  projectKernelEvent(
    binding,
    {
      kind: 'event',
      seq: 3,
      type: KERNEL_EVENT_RUN_COMPLETED,
      sessionId: 'ks-1',
      runId: 'run-1',
      payload: { runId: 'run-1', status: 'cancelled' }
    },
    { runId: 'run-1', status: 'cancelled' }
  )
  encoder.reset()

  // Simulate REPLAY_GAP via reopenHostSessionsForFactory after another partial chunk.
  pushCompact(
    {
      type: 'message_update',
      message: staleStartMsg,
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        delta: '{"beforeGap":1',
        partial: staleStartMsg
      }
    },
    4
  )

  const fakeClient = {
    request: async () => ({
      sessionId: 'ks-1',
      messages: [],
      cwd: '/tmp'
    }),
    subscribe: async () => ({ subscribed: true, lastSeq: 4 }),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  }
  const fakeHost = {
    isCurrent: () => true,
    currentConnection: () => ({
      client: fakeClient,
      greeting: {
        protocol: PHI_KERNEL_PROTOCOL_VERSION,
        kernel: { version: '1.0.0', ompVersion: '1.0.0' },
        kernelInstanceId: 'inst-1',
        controllerGeneration: 1,
        capabilities: [],
        lastSeq: 4,
        runtime: { home: '/tmp', agentDir: '/tmp/.phi' }
      },
      close: async () => undefined
    }),
    currentWaiterSeq: () => 0,
    settleRunFromSnapshot: () => undefined,
    settleSessionWaiters: () => undefined
  } as unknown as KernelExecutionHost

  await reopenHostSessionsForFactory({
    host: fakeHost,
    client: fakeClient,
    bindings: [binding],
    factoryOptions: {},
    options: { sameInstance: true, replayGap: true }
  })
  encoder.reset()

  // Now emit a clean non-streaming toolcall_end (no deltas seen) and verify arguments survive intact!
  const directArgs = { path: 'clean.txt', content: 'fresh' }
  const directToolCall = { type: 'toolCall', id: 'tc-clean', name: 'write', arguments: directArgs }
  const directMsg = { ...header, content: [directToolCall] }
  pushCompact(
    {
      type: 'message_update',
      message: directMsg,
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: directToolCall,
        partial: directMsg
      }
    },
    5
  )

  const lastProjected = projected.at(-1)
  assert.ok(lastProjected && lastProjected.type === 'message_update')
  const ame = lastProjected.assistantMessageEvent as Record<string, unknown>
  assert.equal(ame.type, 'toolcall_end')
  assert.deepEqual((ame.toolCall as Record<string, unknown>).arguments, directArgs)
})

test('StreamingEventCoalescer coalesces toolcall_delta into tiny bounded frames without concatenating delta', () => {
  let nowMs = 0
  const timers: Array<{ due: number; fn: () => void; cancelled: boolean }> = []
  const emitted: Record<string, unknown>[] = []
  const coalescer = new StreamingEventCoalescer({
    intervalMs: 24,
    now: () => nowMs,
    setTimer: (fn, delay) => {
      const entry = { due: nowMs + delay, fn, cancelled: false }
      timers.push(entry)
      return entry as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer: (timer) => {
      ;(timer as unknown as { cancelled: boolean }).cancelled = true
    },
    onEmit: (payload) => emitted.push(payload)
  })

  for (let i = 1; i <= 50; i += 1) {
    coalescer.publish(
      {
        type: 'message_update',
        phiSessionId: 'phi-1',
        runId: 'run-1',
        sessionGeneration: 1,
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-1', name: 'write' }] },
        assistantMessageEvent: {
          type: 'toolcall_delta',
          contentIndex: 0,
          toolCallId: 'tc-1',
          toolName: 'write',
          delta: 'x'.repeat(200),
          receivedBytes: i * 200,
          previewHead: '{"path":"trace.md"}',
          partial: { role: 'assistant', content: [{ huge: 'should-be-stripped' }] }
        }
      },
      'phi-1'
    )
  }

  // Leading emitted immediately + 49 buffered for trailing flush.
  assert.equal(emitted.length, 1)
  assert.equal(coalescer.pendingChunkCount, 49)

  nowMs = 24
  for (const timer of timers) {
    if (!timer.cancelled && timer.due <= nowMs) timer.fn()
  }

  assert.equal(emitted.length, 2)
  const trailing = emitted[1]
  const ame = trailing.assistantMessageEvent as Record<string, unknown>
  assert.equal(ame.type, 'toolcall_delta')
  assert.equal(ame.delta, '')
  assert.equal(ame.partial, undefined)
  assert.equal(ame.toolCallId, 'tc-1')
  assert.equal(ame.toolName, 'write')
  assert.equal(ame.receivedBytes, 10_000)
  assert.equal(ame.previewHead, '{"path":"trace.md"}')
  assert.ok(Buffer.byteLength(JSON.stringify(trailing), 'utf8') < 512)
})

test('renderer agentEventBatcher defaults to 100ms (<=10Hz) and coalesces toolcall_delta without boundary flushes', () => {
  assert.equal(DEFAULT_AGENT_EVENT_BATCH_WINDOW_MS, 100)

  const pendingFlush: { run: (() => void) | null } = { run: null }
  const batches: Array<readonly AgentEventSummary[]> = []
  const immediates: AgentEventSummary[] = []
  const batcher = createAgentEventBatcher({
    scheduleFlush: (cb) => {
      pendingFlush.run = cb
      return () => {
        if (pendingFlush.run === cb) pendingFlush.run = null
      }
    },
    onFlushBatch: (events) => batches.push(events),
    onImmediateEvent: (event) => immediates.push(event)
  })

  const makeToolDelta = (i: number): AgentEventSummary => ({
    type: 'message_update',
    phiSessionId: 'phi-a',
    sessionPath: '/a.jsonl',
    cwd: '/project',
    sessionGeneration: 1,
    createdAt: `2026-12-08T00:00:00.${String(i).padStart(3, '0')}Z`,
    message: { role: 'assistant', content: [] },
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      toolCallId: 'tc-write',
      toolName: 'write',
      delta: `chunk-${i}`,
      receivedBytes: i * 100,
      previewHead: '{"path":"trace.md","content":"abc'
    }
  })

  assert.equal(isCoalescableAgentEvent(makeToolDelta(1)), true)
  for (let i = 1; i <= 50; i += 1) {
    batcher.push(makeToolDelta(i))
  }

  assert.equal(immediates.length, 0, 'toolcall_delta must never flush as a boundary event')
  assert.equal(batches.length, 0, 'deltas stay buffered until frame flush')
  assert.equal(batcher.pendingCount(), 1)

  pendingFlush.run?.()
  assert.equal(batches.length, 1)
  assert.equal(batches[0].length, 1)
  const coalesced = batches[0][0]
  assert.equal(coalesced.createdAt, '2026-12-08T00:00:00.001Z')
  assert.equal(coalesced.assistantMessageEvent?.receivedBytes, 5000)
  assert.equal(coalesced.assistantMessageEvent?.delta, '')
})

test('agentEventReducer tracks streaming tool args preview/bytes, clears on toolcall_end, and formats localized previews', () => {
  let state = createAgentEventReducerState()
  const baseEvent = {
    phiSessionId: 'phi-a',
    runId: 'run-1',
    createdAt: '2026-12-08T00:00:01.000Z'
  }

  state = reduceAgentEventState(state, {
    ...baseEvent,
    type: 'message_update',
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-1', name: 'write', arguments: {} }]
    },
    assistantMessageEvent: {
      type: 'toolcall_start',
      contentIndex: 0,
      toolCallId: 'tc-1',
      toolName: 'write',
      partial: {
        content: [{ type: 'toolCall', id: 'tc-1', name: 'write', arguments: {} }]
      }
    }
  })

  state = reduceAgentEventState(state, {
    ...baseEvent,
    type: 'message_update',
    message: { role: 'assistant', content: [] },
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      toolCallId: 'tc-1',
      toolName: 'write',
      delta: '',
      receivedBytes: 12_288,
      previewHead: '{"path":"trace.md","content":"head'
    }
  })

  let toolItem = state.messages.find((item): item is ToolCallItem => item.role === 'tool')
  assert.ok(toolItem)
  assert.equal(toolItem.streamingArgsBytes, 12_288)
  assert.equal(toolItem.streamingArgsPreview, '{"path":"trace.md","content":"head')

  const largeContent = 'A'.repeat(TOOL_ARGS_PREVIEW_CHARS + 500)
  state = reduceAgentEventState(state, {
    ...baseEvent,
    type: 'message_update',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc-1',
          name: 'write',
          arguments: { path: 'trace.md', content: largeContent }
        }
      ]
    },
    assistantMessageEvent: {
      type: 'toolcall_end',
      contentIndex: 0,
      toolCallId: 'tc-1',
      toolName: 'write',
      toolCall: {
        type: 'toolCall',
        id: 'tc-1',
        name: 'write',
        arguments: { path: 'trace.md', content: largeContent }
      }
    }
  })

  toolItem = state.messages.find((item): item is ToolCallItem => item.role === 'tool')
  assert.ok(toolItem)
  assert.equal(toolItem.streamingArgsBytes, undefined)
  assert.equal(toolItem.streamingArgsPreview, undefined)
  assert.equal(isToolArgsPreviewTruncated(toolItem.argsJson), true)
  assert.ok(utf8ByteLength(toolItem.argsJson) > TOOL_ARGS_PREVIEW_CHARS)

  const originalLanguage = getUiLanguage()
  try {
    setUiLanguage('en')
    assert.equal(chatCopy.valueReceived(formatBytes(12_288)), '12 KB received')
    assert.match(toolStreamingArgsPreviewText('{"path":"trace.md"}', 12_288), /preview truncated/)
    assert.match(toolArgsPreviewText(toolItem.argsJson), /preview truncated/)

    setUiLanguage('zh-CN')
    assert.equal(chatCopy.valueReceived(formatBytes(12_288)), '已接收 12 KB')
    assert.match(toolStreamingArgsPreviewText('{"path":"trace.md"}', 12_288), /预览已截断/)
    assert.match(toolArgsPreviewText(toolItem.argsJson), /预览已截断/)
  } finally {
    setUiLanguage(originalLanguage)
  }
})

test('P0-1: worker outbound compacts message_update BEFORE toJsonSafe so O(n^2) partials are never JSON-serialized', async () => {
  const core = makeCore()
  const pair = createMeasuredTransportPair()
  core.attachTransport(pair.server, { trusted: true, connectionId: 'tojsonsafe-check' })
  const client = new KernelProtocolClient(pair.client)
  const stateEvents: KernelEventFrame[] = []
  client.onEvent((event) => {
    if (event.type === 'session.state') stateEvents.push(event)
  })

  const unbind = bindWorkerOutbound({
    agentDir: '/tmp/.phi',
    core,
    activeRunId: () => 'run-opt',
    persistentSession: () => undefined,
    projectSessionState: () => ({}),
    diagnoseDroppedEvent: () => undefined,
    rejectAuthPrompt: () => undefined
  })

  try {
    await client.hello({ takeover: true })
    await client.subscribe(0)

    let partialSerializationCount = 0
    const makeTrappedMessage = (accumulated: string): Record<string, unknown> => ({
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc-trap',
          name: 'write',
          arguments: {},
          partialJson: accumulated,
          toJSON() {
            partialSerializationCount += 1
            return { type: 'toolCall', id: 'tc-trap', name: 'write', arguments: {} }
          }
        }
      ]
    })

    const header = assistantHeader()
    emitWorkerEvent(
      'sessionEvent',
      { type: 'message_start', message: header },
      { sessionId: 'ks-1' }
    )
    const startMsg = {
      ...header,
      content: [{ type: 'toolCall', id: 'tc-trap', name: 'write', arguments: {} }]
    }
    emitWorkerEvent(
      'sessionEvent',
      {
        type: 'message_update',
        message: startMsg,
        assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: startMsg }
      },
      { sessionId: 'ks-1' }
    )

    let accumulated = ''
    for (let i = 0; i < 1000; i += 1) {
      accumulated += `chunk_${i}_`
      const trapped = makeTrappedMessage(accumulated)
      emitWorkerEvent(
        'sessionEvent',
        {
          type: 'message_update',
          message: trapped,
          assistantMessageEvent: {
            type: 'toolcall_delta',
            contentIndex: 0,
            delta: `chunk_${i}_`,
            partial: trapped
          }
        },
        { sessionId: 'ks-1' }
      )
    }

    assert.equal(
      partialSerializationCount,
      0,
      'toJsonSafe must never serialize stripped message/partial on toolcall_delta'
    )
    assert.equal(
      stateEvents.length,
      0,
      'message_update deltas must not trigger session.state storm'
    )
  } finally {
    unbind()
    client.close()
  }
})

test('P0-2 & P1-4: toolcall_end is lossless after malformed deltas or REPLAY_GAP and toolcall_delta carries toolName', () => {
  const encoder = new StreamingWireEncoder()
  const accumulator = new StreamingMessageAccumulator()
  const header = assistantHeader()
  const startMsg = {
    ...header,
    content: [{ type: 'toolCall', id: 'tc-lossless', name: 'write', arguments: {} }]
  }

  // Encode start + malformed partial delta, then simulate Desktop missing start & earlier deltas (REPLAY_GAP).
  encoder.encode({
    type: 'message_update',
    message: startMsg,
    assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: startMsg }
  })
  const wireDelta = encoder.encode({
    type: 'message_update',
    message: startMsg,
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      delta: '{"unterminated_partial":',
      partial: startMsg
    }
  })

  // Desktop sees delta without prior start (e.g. post-REPLAY_GAP) -> must receive toolName!
  const projectedDelta = accumulator.projectForDesktop(wireDelta) as Record<string, unknown>
  const deltaAme = projectedDelta.assistantMessageEvent as Record<string, unknown>
  assert.equal(deltaAme.toolCallId, 'tc-lossless')
  assert.equal(deltaAme.toolName, 'write')

  // Provider finishes with repaired/authoritative toolCall.arguments -> lossless wire toolcall_end preserves exact args.
  const exactArgs = { path: 'trace.md', content: 'authoritative content' }
  const endToolCall = { type: 'toolCall', id: 'tc-lossless', name: 'write', arguments: exactArgs }
  const endMsg = { ...header, content: [endToolCall] }
  const wireEnd = encoder.encode({
    type: 'message_update',
    message: endMsg,
    assistantMessageEvent: {
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: endToolCall,
      partial: endMsg
    }
  })

  const projectedEnd = accumulator.projectForDesktop(wireEnd) as Record<string, unknown>
  const endAme = projectedEnd.assistantMessageEvent as Record<string, unknown>
  assert.deepEqual((endAme.toolCall as Record<string, unknown>).arguments, exactArgs)
})

test('P1-3: legacy minor 3 handles repeat subscribe, re-hello, and ring-buffer eviction before afterSeq without corrupting args', () => {
  const core = new KernelProtocolCore({
    kernelVersion: '1.0.0',
    ompVersion: '1.0.0',
    disconnectPolicy: 'wait-for-reconnect',
    replayCapacity: 4,
    handlers: {
      'events.subscribe': () => ({ subscribed: true, lastSeq: 0 }),
      'session.close': () => ({ closed: true })
    }
  })
  const encoder = new StreamingWireEncoder()
  const header = assistantHeader()
  const startMsg = {
    ...header,
    content: [{ type: 'toolCall', id: 'tc-evict', name: 'write', arguments: {} }]
  }
  const args = { path: 'evict.md', content: 'abcdefghij' }
  const argsJson = JSON.stringify(args)
  const pieces = splitChunks(argsJson, 6)

  const emitCompact = (raw: JsonValue): KernelEventFrame | undefined =>
    core.emitEvent(KERNEL_EVENT_SESSION_EVENT, encoder.encode(raw), {
      sessionId: 'ks-evict',
      runId: 'run-evict'
    })

  // Emit enough events to evict start + early deltas from the 4-entry replay ring buffer.
  emitCompact({ type: 'message_start', message: header })
  emitCompact({
    type: 'message_update',
    message: startMsg,
    assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: startMsg }
  })
  const seqs: number[] = []
  for (const piece of pieces.slice(0, -1)) {
    const ev = emitCompact({
      type: 'message_update',
      message: startMsg,
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        delta: piece,
        partial: startMsg
      }
    })
    if (ev) seqs.push(ev.seq)
  }
  const afterSeq = seqs.at(-1) ?? 0
  // Emit final delta + toolcall_end (both inside the 4-slot window, while earlier deltas were evicted!).
  emitCompact({
    type: 'message_update',
    message: startMsg,
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      delta: pieces.at(-1) ?? '',
      partial: startMsg
    }
  })
  const finalToolCall = { type: 'toolCall', id: 'tc-evict', name: 'write', arguments: args }
  const finalMsg = { ...header, content: [finalToolCall] }
  emitCompact({
    type: 'message_update',
    message: finalMsg,
    assistantMessageEvent: {
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: finalToolCall,
      partial: finalMsg
    }
  })

  const pair = createMeasuredTransportPair()
  core.attachTransport(pair.server, { trusted: true, connectionId: 'legacy-evict' })
  const frames: ParsedFrame[] = []
  pair.client.onLine((line) => {
    const parsed = parseFrame(line)
    if ('kind' in parsed) frames.push(parsed)
  })

  pair.client.send(
    encodeFrame({
      kind: 'request',
      id: 'h1',
      method: 'kernel.hello',
      params: {
        protocol: { major: 1, minor: 3 },
        client: { name: 'legacy', version: '0.1.0' },
        takeover: true
      },
      generation: 0
    })
  )
  const h1 = frames.find((f) => f.kind === 'response' && f.id === 'h1')
  assert.ok(h1 && h1.kind === 'response' && h1.ok)
  const gen1 = (h1.result as { controllerGeneration: number }).controllerGeneration

  // First subscribe replays the final delta + toolcall_end using the rolling evicted baseline.
  pair.client.send(
    encodeFrame({
      kind: 'request',
      id: 's1',
      method: 'events.subscribe',
      params: { afterSeq },
      generation: gen1
    })
  )

  const checkLastDeltaPartial = (expectedPartialJson: string): void => {
    const deltaEvents = frames.filter((f): f is KernelEventFrame => {
      if (f.kind !== 'event') return false
      const payload = f.payload as Record<string, unknown>
      return (
        payload.type === 'message_update' &&
        (payload.assistantMessageEvent as Record<string, unknown> | undefined)?.type ===
          'toolcall_delta'
      )
    })
    assert.ok(deltaEvents.length > 0)
    const lastDelta = deltaEvents.at(-1)!
    const ame = (lastDelta.payload as Record<string, unknown>).assistantMessageEvent as Record<
      string,
      unknown
    >
    const block = (
      (ame.partial as Record<string, unknown>).content as Array<Record<string, unknown>>
    )[0]
    assert.equal(block.partialJson, expectedPartialJson)
  }

  checkLastDeltaPartial(argsJson)

  // Repeat subscribe on the SAME connection must reset legacy accumulators (no duplicated partialJson!).
  frames.length = 0
  pair.client.send(
    encodeFrame({
      kind: 'request',
      id: 's2',
      method: 'events.subscribe',
      params: { afterSeq },
      generation: gen1
    })
  )
  checkLastDeltaPartial(argsJson)
})

test('P1-5 & P1-6: reducer fast paths, segmented batching, and tool state-machine guards work cleanly', () => {
  // 1. Flat fast path records content revision on in-place toolcall_delta and ignores deltas on done cards.
  let state = createAgentEventReducerState()
  const base = { phiSessionId: 'phi-a', runId: 'run-1', createdAt: '2026-12-08T00:00:01.000Z' }
  state = reduceAgentEventState(state, {
    ...base,
    type: 'message_update',
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-fp', name: 'write', arguments: {} }]
    },
    assistantMessageEvent: {
      type: 'toolcall_start',
      contentIndex: 0,
      toolCallId: 'tc-fp',
      toolName: 'write',
      partial: { content: [{ type: 'toolCall', id: 'tc-fp', name: 'write', arguments: {} }] }
    }
  })
  const beforeDelta = state.messages
  state = reduceAgentEventBatch(state, [
    {
      ...base,
      type: 'message_update',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        toolCallId: 'tc-fp',
        toolName: 'write',
        delta: '',
        receivedBytes: 256,
        previewHead: '{"path":"a.md"'
      }
    }
  ])
  assert.equal(
    firstTranscriptContentChange(beforeDelta, state.messages),
    0,
    'in-place toolcall_delta must preserve content revision on flat fast path'
  )

  // tool_execution_start before/without toolcall_end clears streaming fields AND backfills argsJson from event.args.
  state = reduceAgentEventState(state, {
    ...base,
    type: 'tool_execution_start',
    toolCallId: 'tc-fp',
    toolName: 'write',
    args: { path: 'a.md', content: 'from-start' }
  })
  const startedItem = state.messages[0] as ToolCallItem
  assert.equal(startedItem.streamingArgsBytes, undefined)
  assert.equal(startedItem.streamingArgsPreview, undefined)
  assert.match(startedItem.argsJson, /from-start/)

  // provider_tool_call_completed clears streaming fields and late toolcall_delta must NOT resurrect them.
  state = reduceAgentEventState(state, {
    ...base,
    type: 'message_update',
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-prov', name: 'web_search', arguments: {} }]
    },
    assistantMessageEvent: {
      type: 'toolcall_start',
      contentIndex: 1,
      toolCallId: 'tc-prov',
      toolName: 'web_search',
      partial: {
        content: [
          { type: 'text', text: '' },
          { type: 'toolCall', id: 'tc-prov', name: 'web_search', arguments: {} }
        ]
      }
    }
  })
  state = reduceAgentEventState(state, {
    ...base,
    type: 'message_update',
    message: { role: 'assistant', content: [] },
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 1,
      toolCallId: 'tc-prov',
      toolName: 'web_search',
      delta: '',
      receivedBytes: 120,
      previewHead: '{"q":"phi"}'
    }
  })
  state = reduceAgentEventState(state, {
    ...base,
    type: 'provider_tool_call_completed',
    toolCallId: 'tc-prov',
    toolName: 'web_search',
    output: 'done'
  })
  state = reduceAgentEventState(state, {
    ...base,
    type: 'message_update',
    message: { role: 'assistant', content: [] },
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 1,
      toolCallId: 'tc-prov',
      toolName: 'web_search',
      delta: '',
      receivedBytes: 999,
      previewHead: 'late-stale'
    }
  })
  const completedProv = state.messages.find((item): item is ToolCallItem => item.id === 'tc-prov')
  assert.ok(completedProv)
  assert.equal(completedProv.status, 'done')
  assert.equal(completedProv.streamingArgsBytes, undefined)
  assert.equal(completedProv.streamingArgsPreview, undefined)

  // 2. Segmented delta batch (>= 16_384 history items) genuinely executes reduceSegmentedDeltaBatch
  //    and tailStreamingToolCallDeltaEdit + tail tool_execution_start backfill.
  const segCount = 16_384
  const initialHistory = Array.from({ length: segCount }, (_, i) => ({
    id: `user-${i}`,
    role: 'user' as const,
    content: `turn ${i}`
  }))
  let longState = createAgentEventReducerState(initialHistory)
  longState = reduceAgentEventState(longState, {
    ...base,
    type: 'message_update',
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-seg', name: 'write', arguments: {} }]
    },
    assistantMessageEvent: {
      type: 'toolcall_start',
      contentIndex: 0,
      toolCallId: 'tc-seg',
      toolName: 'write',
      partial: { content: [{ type: 'toolCall', id: 'tc-seg', name: 'write', arguments: {} }] }
    }
  })
  const beforeSeg = longState.messages
  longState = reduceAgentEventBatch(longState, [
    {
      ...base,
      type: 'message_update',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        toolCallId: 'tc-seg',
        toolName: 'write',
        delta: '',
        receivedBytes: 512,
        previewHead: '{"path":"seg.md"'
      }
    }
  ])
  assert.equal(
    firstTranscriptContentChange(beforeSeg, longState.messages),
    segCount,
    'segmented batch path must record exact tail content revision for toolcall_delta'
  )
  const segDeltaItem = longState.messages[segCount] as ToolCallItem
  assert.equal(segDeltaItem.streamingArgsBytes, 512)

  longState = reduceAgentEventBatch(longState, [
    {
      ...base,
      type: 'tool_execution_start',
      toolCallId: 'tc-seg',
      toolName: 'write',
      args: { path: 'seg.md', content: 'seg-body' }
    }
  ])
  const segStartedItem = longState.messages[segCount] as ToolCallItem
  assert.equal(segStartedItem.streamingArgsBytes, undefined)
  assert.equal(segStartedItem.streamingArgsPreview, undefined)
  assert.match(segStartedItem.argsJson, /seg-body/)
})

test('P1-re-audit: LegacyStreamingBridge preserves evictedBaselines across run.completed and resets on replayed run.completed', async () => {
  const core = new KernelProtocolCore({
    kernelVersion: '1.0.0',
    ompVersion: '1.0.0',
    disconnectPolicy: 'wait-for-reconnect',
    replayCapacity: 8,
    handlers: {
      'events.subscribe': () => ({ subscribed: true, lastSeq: 0 }),
      'session.close': () => ({ closed: true })
    }
  })
  const encoder = new StreamingWireEncoder()
  const header = {
    role: 'assistant',
    content: [],
    timestamp: 99,
    provider: 'anthropic',
    model: 'm1'
  }
  const emit = (payload: JsonValue): void => {
    core.emitEvent('session.event', encoder.encode(payload), { sessionId: 's1', runId: 'r1' })
  }

  // Emit 12 frames into capacity-8 ring buffer so prefix (seq 1..4) is evicted into evictedBaselines,
  // and seq 12 is run.completed (still in replay!).
  emit({ type: 'message_start', message: header }) // seq 1 (evicted)
  emit({
    type: 'message_update',
    message: header,
    assistantMessageEvent: { type: 'start', partial: header }
  }) // seq 2 (evicted)
  emit({
    type: 'message_update',
    message: header,
    assistantMessageEvent: { type: 'text_start', contentIndex: 0, partial: header }
  }) // seq 3 (evicted)
  for (let i = 0; i < 6; i += 1) {
    emit({
      type: 'message_update',
      message: header,
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta: `c${i}-`,
        partial: header
      }
    }) // seq 4..9 (seq 4 evicted)
  }
  emit({
    type: 'message_update',
    message: header,
    assistantMessageEvent: {
      type: 'text_end',
      contentIndex: 0,
      content: 'c0-c1-c2-c3-c4-c5-',
      partial: header
    }
  }) // seq 10
  emit({
    type: 'message_update',
    message: header,
    assistantMessageEvent: { type: 'done', reason: 'stop', message: header }
  }) // seq 11
  core.emitEvent(
    'run.completed',
    { runId: 'r1', status: 'completed' },
    { sessionId: 's1', runId: 'r1' }
  ) // seq 12

  // Legacy minor 3 client reconnects at afterSeq=6 (>= oldestSeq-1 = 4 -> no REPLAY_GAP).
  const legacyFrames: KernelEventFrame[] = []
  const transport = createMeasuredTransportPair()
  core.attachTransport(transport.server, { trusted: true, connectionId: 'legacy-evict-run' })
  const parsedFrames: ParsedFrame[] = []
  transport.client.onLine((line) => {
    const parsed = parseFrame(line)
    if ('kind' in parsed) {
      parsedFrames.push(parsed)
      if (parsed.kind === 'event') legacyFrames.push(parsed)
    }
  })

  transport.client.send(
    encodeFrame({
      kind: 'request',
      id: 'h-evict',
      method: 'kernel.hello',
      params: {
        protocol: { major: 1, minor: 3 },
        client: { name: 'legacy-desktop', version: '0.1.0' },
        takeover: true
      },
      generation: 0
    })
  )
  const helloResp = parsedFrames.find((f) => f.kind === 'response' && f.id === 'h-evict')
  assert.ok(helloResp && helloResp.kind === 'response' && helloResp.ok)
  const generation = (helloResp.result as { controllerGeneration: number }).controllerGeneration
  transport.client.send(
    encodeFrame({
      kind: 'request',
      id: 'sub-evict',
      method: 'events.subscribe',
      params: { afterSeq: 6 },
      generation
    })
  )

  const textEndFrame = legacyFrames.find(
    (f) =>
      f.type === 'session.event' &&
      (f.payload as { assistantMessageEvent?: { type?: string } }).assistantMessageEvent?.type ===
        'text_end'
  )
  assert.ok(textEndFrame, 'legacy replay must deliver text_end')
  const textEndPayload = textEndFrame.payload as {
    message?: { provider?: string }
    assistantMessageEvent?: { content?: string }
  }
  assert.equal(textEndPayload.assistantMessageEvent?.content, 'c0-c1-c2-c3-c4-c5-')
  assert.equal(textEndPayload.message?.provider, 'anthropic')

  // Next run (without message_start) must not inherit chunks from the replayed completed run.
  encoder.reset()
  core.emitEvent(
    'session.event',
    encoder.encode({
      type: 'message_update',
      message: { role: 'assistant', content: [], timestamp: 200 },
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta: 'fresh',
        partial: { role: 'assistant', content: [], timestamp: 200 }
      }
    }),
    { sessionId: 's1', runId: 'r2' }
  )
  const freshFrame = legacyFrames.at(-1)
  assert.ok(freshFrame)
  const freshPartial = (
    freshFrame.payload as {
      assistantMessageEvent?: { partial?: { content?: Array<{ text?: string }> } }
    }
  ).assistantMessageEvent?.partial
  assert.equal(freshPartial?.content?.[0]?.text, 'fresh')
  transport.client.close()
})

test('P1-7: StreamingEventCoalescer isolates toolcall_delta streams by toolCallId when contentIndex collides', () => {
  let nowMs = 0
  const emitted: Record<string, unknown>[] = []
  const coalescer = new StreamingEventCoalescer({
    intervalMs: 24,
    now: () => nowMs,
    setTimer: () => ({ unref: () => undefined }) as unknown as ReturnType<typeof setTimeout>,
    clearTimer: () => undefined,
    onEmit: (payload) => emitted.push(payload)
  })

  coalescer.publish(
    {
      type: 'message_update',
      phiSessionId: 'phi-1',
      runId: 'run-1',
      sessionGeneration: 1,
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        toolCallId: 'tc-A',
        toolName: 'write',
        delta: 'a',
        receivedBytes: 10,
        previewHead: 'A'
      }
    },
    'phi-1'
  )
  nowMs = 5
  coalescer.publish(
    {
      type: 'message_update',
      phiSessionId: 'phi-1',
      runId: 'run-1',
      sessionGeneration: 1,
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        toolCallId: 'tc-A',
        delta: 'b',
        receivedBytes: 20,
        previewHead: 'AB'
      }
    },
    'phi-1'
  )
  // Different toolCallId at same contentIndex must flush tc-A and emit tc-B without leaking toolName.
  coalescer.publish(
    {
      type: 'message_update',
      phiSessionId: 'phi-1',
      runId: 'run-1',
      sessionGeneration: 1,
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        toolCallId: 'tc-B',
        toolName: 'edit',
        delta: 'c',
        receivedBytes: 30,
        previewHead: 'C'
      }
    },
    'phi-1'
  )

  assert.equal(emitted.length, 3)
  const flushedA = emitted[1].assistantMessageEvent as Record<string, unknown>
  const emittedB = emitted[2].assistantMessageEvent as Record<string, unknown>
  assert.equal(flushedA.toolCallId, 'tc-A')
  assert.equal(flushedA.toolName, 'write')
  assert.equal(flushedA.receivedBytes, 20)
  assert.equal(emittedB.toolCallId, 'tc-B')
  assert.equal(emittedB.toolName, 'edit')
  assert.equal(emittedB.receivedBytes, 30)
})

test('P2-8: split UTF-16 surrogate pairs count exact 4 UTF-8 bytes and preview truncation never emits lone surrogates', () => {
  const accumulator = new StreamingMessageAccumulator()
  const emoji = '😀' // \uD83D\uDE00 (4 UTF-8 bytes, 2 UTF-16 code units)
  const high = emoji.slice(0, 1)
  const low = emoji.slice(1, 2)

  // Split the emoji across two toolcall_delta chunks right near the 512-char preview boundary!
  const prefix = 'a'.repeat(TOOLCALL_PREVIEW_HEAD_CHARS - 1)
  accumulator.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_start',
      contentIndex: 0,
      toolCallId: 'tc-utf16',
      toolName: 'write'
    }
  })
  const d1 = accumulator.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      toolCallId: 'tc-utf16',
      toolName: 'write',
      delta: `${prefix}${high}`
    }
  }) as Record<string, unknown>
  const d1Ame = d1.assistantMessageEvent as Record<string, unknown>
  assert.equal((d1Ame.previewHead as string).length, TOOLCALL_PREVIEW_HEAD_CHARS - 1)

  const d2 = accumulator.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      toolCallId: 'tc-utf16',
      toolName: 'write',
      delta: `${low}tail`
    }
  }) as Record<string, unknown>
  const d2Ame = d2.assistantMessageEvent as Record<string, unknown>
  const expectedBytes = Buffer.byteLength(`${prefix}${emoji}tail`, 'utf8')
  assert.equal(d2Ame.receivedBytes, expectedBytes)
  // Preview stopped cleanly before the emoji (at 511 chars) and did NOT append 'tail' out of order!
  assert.equal(d2Ame.previewHead, prefix)

  // Also verify sliceUtf16Safe on renderer presentation never leaves a trailing high surrogate.
  const rendererPrefix = 'x'.repeat(TOOL_ARGS_PREVIEW_CHARS - 1)
  const safeSlice = sliceUtf16Safe(`${rendererPrefix}${emoji}z`, TOOL_ARGS_PREVIEW_CHARS)
  assert.equal(safeSlice, rendererPrefix)
  assert.equal(utf8ByteLength(emoji), 4)
})

test('Wave1-1: REPLAY_GAP and immediate-live kernel.hello seed legacy streaming accumulators at lastSeq', () => {
  const header = assistantHeader()

  // 1. REPLAY_GAP on legacy minor 3 client preserves pre-gap evicted + replay streaming state.
  {
    const core = new KernelProtocolCore({
      kernelVersion: '1.0.0',
      ompVersion: '1.0.0',
      disconnectPolicy: 'wait-for-reconnect',
      replayCapacity: 4,
      handlers: {
        'events.subscribe': () => ({ subscribed: true, lastSeq: 0 }),
        'session.close': () => ({ closed: true })
      }
    })
    const encoder = new StreamingWireEncoder()
    const emit = (payload: JsonValue): void => {
      core.emitEvent(KERNEL_EVENT_SESSION_EVENT, encoder.encode(payload), {
        sessionId: 'ks-gap',
        runId: 'run-gap'
      })
    }

    emit({ type: 'message_start', message: header })
    emit({
      type: 'message_update',
      message: header,
      assistantMessageEvent: { type: 'start', partial: header }
    })
    emit({
      type: 'message_update',
      message: header,
      assistantMessageEvent: { type: 'text_start', contentIndex: 0, partial: header }
    })
    for (let i = 0; i < 5; i += 1) {
      emit({
        type: 'message_update',
        message: header,
        assistantMessageEvent: {
          type: 'text_delta',
          contentIndex: 0,
          delta: `a${i}-`,
          partial: header
        }
      })
    }

    const pair = createMeasuredTransportPair()
    core.attachTransport(pair.server, { trusted: true, connectionId: 'legacy-gap' })
    const frames: ParsedFrame[] = []
    pair.client.onLine((line) => {
      const parsed = parseFrame(line)
      if ('kind' in parsed) frames.push(parsed)
    })

    pair.client.send(
      encodeFrame({
        kind: 'request',
        id: 'h-gap',
        method: 'kernel.hello',
        params: {
          protocol: { major: 1, minor: 3 },
          client: { name: 'legacy', version: '0.1.0' },
          takeover: true
        },
        generation: 0
      })
    )
    const helloResp = frames.find((f) => f.kind === 'response' && f.id === 'h-gap')
    assert.ok(helloResp && helloResp.kind === 'response' && helloResp.ok)
    const generation = (helloResp.result as { controllerGeneration: number }).controllerGeneration

    pair.client.send(
      encodeFrame({
        kind: 'request',
        id: 'sub-gap',
        method: 'events.subscribe',
        params: { afterSeq: 0 },
        generation
      })
    )
    const subResp = frames.find((f) => f.kind === 'response' && f.id === 'sub-gap')
    assert.ok(subResp && subResp.kind === 'response' && !subResp.ok)
    assert.equal(subResp.error.code, 'REPLAY_GAP')

    // Live delta after REPLAY_GAP must expand with full pre-gap prefix + header.
    emit({
      type: 'message_update',
      message: header,
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta: 'a5-',
        partial: header
      }
    })
    const liveEvent = frames.filter((f): f is KernelEventFrame => f.kind === 'event').at(-1)
    assert.ok(liveEvent)
    const payload = liveEvent.payload as {
      message?: { provider?: string; content?: Array<{ text?: string }> }
      assistantMessageEvent?: { partial?: { content?: Array<{ text?: string }> } }
    }
    assert.equal(payload.message?.provider, 'anthropic')
    assert.equal(payload.assistantMessageEvent?.partial?.content?.[0]?.text, 'a0-a1-a2-a3-a4-a5-')
    pair.client.close?.()
  }

  // 2. Immediate-live kernel.hello (fail-pending) seeds legacy accumulators at lastSeq.
  {
    const core = new KernelProtocolCore({
      kernelVersion: '1.0.0',
      ompVersion: '1.0.0',
      disconnectPolicy: 'fail-pending',
      replayCapacity: 4,
      handlers: {
        'events.subscribe': () => ({ subscribed: true, lastSeq: 0 }),
        'session.close': () => ({ closed: true })
      }
    })
    const encoder = new StreamingWireEncoder()
    const emit = (payload: JsonValue): void => {
      core.emitEvent(KERNEL_EVENT_SESSION_EVENT, encoder.encode(payload), {
        sessionId: 'ks-live',
        runId: 'run-live'
      })
    }

    emit({ type: 'message_start', message: header })
    emit({
      type: 'message_update',
      message: header,
      assistantMessageEvent: { type: 'start', partial: header }
    })
    emit({
      type: 'message_update',
      message: header,
      assistantMessageEvent: { type: 'text_start', contentIndex: 0, partial: header }
    })
    for (let i = 0; i < 5; i += 1) {
      emit({
        type: 'message_update',
        message: header,
        assistantMessageEvent: {
          type: 'text_delta',
          contentIndex: 0,
          delta: `b${i}-`,
          partial: header
        }
      })
    }

    const pair = createMeasuredTransportPair()
    core.attachTransport(pair.server, { trusted: true, connectionId: 'legacy-immediate' })
    const frames: ParsedFrame[] = []
    pair.client.onLine((line) => {
      const parsed = parseFrame(line)
      if ('kind' in parsed) frames.push(parsed)
    })

    pair.client.send(
      encodeFrame({
        kind: 'request',
        id: 'h-imm',
        method: 'kernel.hello',
        params: {
          protocol: { major: 1, minor: 3 },
          client: { name: 'legacy', version: '0.1.0' }
        },
        generation: 0
      })
    )
    const helloResp = frames.find((f) => f.kind === 'response' && f.id === 'h-imm')
    assert.ok(helloResp && helloResp.kind === 'response' && helloResp.ok)

    // Without events.subscribe, live events are immediately enabled and must include pre-hello state.
    emit({
      type: 'message_update',
      message: header,
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta: 'b5-',
        partial: header
      }
    })
    const liveEvent = frames.filter((f): f is KernelEventFrame => f.kind === 'event').at(-1)
    assert.ok(liveEvent)
    const payload = liveEvent.payload as {
      message?: { provider?: string }
      assistantMessageEvent?: { partial?: { content?: Array<{ text?: string }> } }
    }
    assert.equal(payload.message?.provider, 'anthropic')
    assert.equal(payload.assistantMessageEvent?.partial?.content?.[0]?.text, 'b0-b1-b2-b3-b4-b5-')
    pair.client.close?.()
  }
})

test('Wave1-2: reopenHostSessionsForFactory resets all streaming accumulators synchronously before awaiting snapshots', async () => {
  const events1: PhiAgentEvent[] = []
  const events2: PhiAgentEvent[] = []
  const binding1 = makeBinding(events1)
  const binding2: SessionBinding = {
    ...makeBinding(events2),
    logicalSessionId: 'phi-2',
    kernelSessionId: 'ks-2',
    params: {
      sessionId: 'phi-2',
      cwd: '/tmp',
      agentDir: '/tmp/.phi',
      enableToolApproval: false,
      sessionManager: { kind: 'memory', cwd: '/tmp' }
    },
    streamingAccumulator: new StreamingMessageAccumulator()
  }

  // Seed stale pre-gap partial state on both sessions.
  const staleDelta: JsonValue = {
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      toolCallId: 'tc-stale',
      toolName: 'write',
      delta: '{"stale":true'
    }
  }
  binding1.streamingAccumulator?.projectForDesktop(staleDelta)
  binding2.streamingAccumulator?.projectForDesktop(staleDelta)

  let resolveFirstSnapshot!: () => void
  const firstSnapshotGate = new Promise<void>((resolve) => {
    resolveFirstSnapshot = resolve
  })
  let firstSnapshotStarted!: () => void
  const firstSnapshotStartedPromise = new Promise<void>((resolve) => {
    firstSnapshotStarted = resolve
  })

  const fakeClient = {
    request: async (
      _method: string,
      _params: unknown,
      target?: { sessionId?: string }
    ): Promise<JsonValue> => {
      if (target?.sessionId === 'ks-1') {
        firstSnapshotStarted()
        await firstSnapshotGate
        return { sessionId: 'ks-1', messages: [], cwd: '/tmp' }
      }
      return { sessionId: target?.sessionId ?? 'ks-2', messages: [], cwd: '/tmp' }
    },
    subscribe: async () => ({ subscribed: true, lastSeq: 10 }),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  }
  const fakeHost = {
    isCurrent: () => true,
    currentConnection: () => ({
      client: fakeClient,
      greeting: {
        protocol: PHI_KERNEL_PROTOCOL_VERSION,
        kernel: { version: '1.0.0', ompVersion: '1.0.0' },
        kernelInstanceId: 'inst-1',
        controllerGeneration: 1,
        capabilities: [],
        lastSeq: 10,
        runtime: { home: '/tmp', agentDir: '/tmp/.phi' }
      },
      close: async () => undefined
    }),
    currentWaiterSeq: () => 0,
    settleRunFromSnapshot: () => undefined,
    settleSessionWaiters: () => undefined
  } as unknown as KernelExecutionHost

  const reopenPromise = reopenHostSessionsForFactory({
    host: fakeHost,
    client: fakeClient,
    bindings: [binding1, binding2],
    factoryOptions: {},
    options: { sameInstance: true, replayGap: true }
  })

  await firstSnapshotStartedPromise
  // Both accumulators must ALREADY be reset synchronously before the first snapshot resolves.
  assert.equal(binding1.streamingAccumulator?.isEmpty(), true)
  assert.equal(binding2.streamingAccumulator?.isEmpty(), true)

  // Live post-gap delta arrives on session #2 while session #1 snapshot is in-flight.
  binding2.streamingAccumulator?.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      toolCallId: 'tc-live-2',
      toolName: 'write',
      delta: '{"path":"live.txt",'
    }
  })

  resolveFirstSnapshot()
  await reopenPromise

  // Live post-gap chunk on session #2 must survive reopening session #2!
  binding2.streamingAccumulator?.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      toolCallId: 'tc-live-2',
      toolName: 'write',
      delta: '"content":"ok"}'
    }
  })
  const projectedEnd = binding2.streamingAccumulator?.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_end',
      contentIndex: 0,
      toolCallId: 'tc-live-2',
      toolName: 'write',
      toolCall: { type: 'toolCall', id: 'tc-live-2', name: 'write', arguments: {} }
    }
  }) as Record<string, unknown>
  const endAme = projectedEnd.assistantMessageEvent as Record<string, unknown>
  assert.deepEqual((endAme.toolCall as Record<string, unknown>).arguments, {
    path: 'live.txt',
    content: 'ok'
  })
})

test('Wave1-3: StreamingWireEncoder and StreamingMessageAccumulator isolate reused contentIndex and mid-stream toolCallId switches', () => {
  const header = assistantHeader()

  // 1. Reused contentIndex after toolcall_end without a new toolcall_start.
  {
    const encoder = new StreamingWireEncoder()
    const accumulator = new StreamingMessageAccumulator()
    const call1 = { type: 'toolCall', id: 'tc-1', name: 'write', arguments: {} }
    const call1Final = { type: 'toolCall', id: 'tc-1', name: 'write', arguments: { a: 1 } }
    const msg1Start = { ...header, content: [call1] }
    const msg1End = { ...header, content: [call1Final] }

    accumulator.projectForDesktop(
      encoder.encode({
        type: 'message_update',
        message: msg1Start,
        assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: msg1Start }
      })
    )
    accumulator.projectForDesktop(
      encoder.encode({
        type: 'message_update',
        message: msg1Start,
        assistantMessageEvent: {
          type: 'toolcall_delta',
          contentIndex: 0,
          delta: '{"a":1}',
          partial: msg1Start
        }
      })
    )
    accumulator.projectForDesktop(
      encoder.encode({
        type: 'message_update',
        message: msg1End,
        assistantMessageEvent: {
          type: 'toolcall_end',
          contentIndex: 0,
          toolCall: call1Final,
          partial: msg1End
        }
      })
    )

    // New tool call reuses contentIndex 0 directly via toolcall_delta (no toolcall_start).
    const call2 = { type: 'toolCall', id: 'tc-2', name: 'edit', arguments: {} }
    const msg2 = { ...header, content: [call2] }
    const wireDelta2 = encoder.encode({
      type: 'message_update',
      message: msg2,
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        delta: '{"b":2}',
        partial: msg2
      }
    }) as Record<string, unknown>
    const wireAme2 = wireDelta2.assistantMessageEvent as Record<string, unknown>
    assert.equal(wireAme2.toolCallId, 'tc-2')
    assert.equal(wireAme2.toolName, 'edit')

    const projDelta2 = accumulator.projectForDesktop(wireDelta2) as Record<string, unknown>
    const projAme2 = projDelta2.assistantMessageEvent as Record<string, unknown>
    assert.equal(projAme2.toolCallId, 'tc-2')
    assert.equal(projAme2.toolName, 'edit')
    assert.equal(projAme2.receivedBytes, Buffer.byteLength('{"b":2}', 'utf8'))
    assert.equal(projAme2.previewHead, '{"b":2}')

    const wireEnd2 = encoder.encode({
      type: 'message_update',
      message: msg2,
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: call2,
        partial: msg2
      }
    })
    const projEnd2 = accumulator.projectForDesktop(wireEnd2) as Record<string, unknown>
    const endAme2 = projEnd2.assistantMessageEvent as Record<string, unknown>
    assert.deepEqual((endAme2.toolCall as Record<string, unknown>).arguments, { b: 2 })
  }

  // 2. toolCallId switches mid-stream without toolcall_start or toolcall_end.
  {
    const encoder = new StreamingWireEncoder()
    const accumulator = new StreamingMessageAccumulator()
    const callA = { type: 'toolCall', id: 'tc-A', name: 'write', arguments: {} }
    const msgA = { ...header, content: [callA] }
    accumulator.projectForDesktop(
      encoder.encode({
        type: 'message_update',
        message: msgA,
        assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial: msgA }
      })
    )
    accumulator.projectForDesktop(
      encoder.encode({
        type: 'message_update',
        message: msgA,
        assistantMessageEvent: {
          type: 'toolcall_delta',
          contentIndex: 0,
          delta: '{"stale":',
          partial: msgA
        }
      })
    )

    const callB = { type: 'toolCall', id: 'tc-B', name: 'bash', arguments: {} }
    const msgB = { ...header, content: [callB] }
    const wireDeltaB = encoder.encode({
      type: 'message_update',
      message: msgB,
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 0,
        toolCallId: 'tc-B',
        delta: '{"cmd":"ls"}',
        partial: msgB
      }
    }) as Record<string, unknown>
    const wireAmeB = wireDeltaB.assistantMessageEvent as Record<string, unknown>
    assert.equal(wireAmeB.toolCallId, 'tc-B')
    assert.equal(wireAmeB.toolName, 'bash')

    const projDeltaB = accumulator.projectForDesktop(wireDeltaB) as Record<string, unknown>
    const projAmeB = projDeltaB.assistantMessageEvent as Record<string, unknown>
    assert.equal(projAmeB.toolCallId, 'tc-B')
    assert.equal(projAmeB.toolName, 'bash')
    assert.equal(projAmeB.receivedBytes, Buffer.byteLength('{"cmd":"ls"}', 'utf8'))
    assert.equal(projAmeB.previewHead, '{"cmd":"ls"}')

    const wireEndB = encoder.encode({
      type: 'message_update',
      message: msgB,
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: callB,
        partial: msgB
      }
    })
    const projEndB = accumulator.projectForDesktop(wireEndB) as Record<string, unknown>
    const endAmeB = projEndB.assistantMessageEvent as Record<string, unknown>
    assert.deepEqual((endAmeB.toolCall as Record<string, unknown>).arguments, { cmd: 'ls' })
  }
})

test('Wave1-4: StreamingWireEncoder.encodeTextEnd preserves content when contentIndex previously held a different slot kind', () => {
  const encoder = new StreamingWireEncoder()
  const header = assistantHeader()

  // Thinking deltas at index 0 -> text_end at index 0 must keep content.
  encoder.encode({
    type: 'message_update',
    message: header,
    assistantMessageEvent: {
      type: 'thinking_delta',
      contentIndex: 0,
      delta: 'reasoning...',
      partial: header
    }
  })
  const textEndWire = encoder.encode({
    type: 'message_update',
    message: header,
    assistantMessageEvent: {
      type: 'text_end',
      contentIndex: 0,
      content: 'final answer',
      partial: header
    }
  }) as Record<string, unknown>
  assert.equal(
    (textEndWire.assistantMessageEvent as Record<string, unknown>).content,
    'final answer'
  )

  // Same-kind text_delta -> text_end still omits redundant content.
  encoder.encode({
    type: 'message_update',
    message: header,
    assistantMessageEvent: {
      type: 'text_delta',
      contentIndex: 1,
      delta: 'hello',
      partial: header
    }
  })
  const sameKindEndWire = encoder.encode({
    type: 'message_update',
    message: header,
    assistantMessageEvent: {
      type: 'text_end',
      contentIndex: 1,
      content: 'hello',
      partial: header
    }
  }) as Record<string, unknown>
  assert.equal(
    (sameKindEndWire.assistantMessageEvent as Record<string, unknown>).content,
    undefined
  )

  // Text delta at index 1 -> thinking_end at index 1 must keep content.
  const thinkingEndWire = encoder.encode({
    type: 'message_update',
    message: header,
    assistantMessageEvent: {
      type: 'thinking_end',
      contentIndex: 1,
      content: 'deep thought',
      partial: header
    }
  }) as Record<string, unknown>
  assert.equal(
    (thinkingEndWire.assistantMessageEvent as Record<string, unknown>).content,
    'deep thought'
  )
})

test('Wave1-5: StreamingMessageAccumulator.resolveToolCallArguments prefers valid streamed jsonChunks over empty {} wire arguments', () => {
  const accumulator = new StreamingMessageAccumulator()
  accumulator.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_start',
      contentIndex: 0,
      toolCallId: 'tc-empty-wire',
      toolName: 'write'
    }
  })
  accumulator.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      toolCallId: 'tc-empty-wire',
      toolName: 'write',
      delta: '{"path":"out.ts","content":'
    }
  })
  accumulator.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 0,
      toolCallId: 'tc-empty-wire',
      toolName: 'write',
      delta: '"hello"}'
    }
  })

  const projectedEnd = accumulator.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_end',
      contentIndex: 0,
      toolCallId: 'tc-empty-wire',
      toolName: 'write',
      toolCall: {
        type: 'toolCall',
        id: 'tc-empty-wire',
        name: 'write',
        arguments: {}
      }
    }
  }) as Record<string, unknown>
  const endAme = projectedEnd.assistantMessageEvent as Record<string, unknown>
  assert.deepEqual((endAme.toolCall as Record<string, unknown>).arguments, {
    path: 'out.ts',
    content: 'hello'
  })

  // Non-empty wire arguments still win over malformed streamed chunks.
  accumulator.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_start',
      contentIndex: 1,
      toolCallId: 'tc-nonempty-wire',
      toolName: 'write'
    }
  })
  accumulator.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 1,
      toolCallId: 'tc-nonempty-wire',
      toolName: 'write',
      delta: '{"broken":'
    }
  })
  const projectedNonEmpty = accumulator.projectForDesktop({
    type: 'message_update',
    streamingWire: 1,
    assistantMessageEvent: {
      type: 'toolcall_end',
      contentIndex: 1,
      toolCallId: 'tc-nonempty-wire',
      toolName: 'write',
      toolCall: {
        type: 'toolCall',
        id: 'tc-nonempty-wire',
        name: 'write',
        arguments: { path: 'authoritative.ts' }
      }
    }
  }) as Record<string, unknown>
  const nonEmptyAme = projectedNonEmpty.assistantMessageEvent as Record<string, unknown>
  assert.deepEqual((nonEmptyAme.toolCall as Record<string, unknown>).arguments, {
    path: 'authoritative.ts'
  })
})
