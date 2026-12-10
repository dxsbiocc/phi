import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  ImageContent,
  Model,
  ToolCall
} from '@oh-my-pi/pi-ai'
import { getStreamingPartialJson } from '@oh-my-pi/pi-ai/utils/block-symbols'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import {
  boundedGatewayStream,
  GATEWAY_STREAM_LIMITS
} from '../src/main/agent/engine/in-process/model-gateway-stream'
import {
  PHI_STREAM_WIRE_COMPACT_V1,
  PHI_STREAM_WIRE_HEADER,
  projectCompactPiNativeEvent,
  reconstructCompactPiNativeStream
} from '../src/main/agent/engine/in-process/pi-native-compact-wire'
import {
  inflateCompactPiNativeSseStream,
  withNativeWireProjection
} from '../src/main/agent/engine/in-process/native-wire-stream'
import { NativeSseCapture } from '../src/main/agent/engine/phi-extension/lib/rpc-native-sse'
import {
  startModelGatewaySdkFixture,
  MODEL_GATEWAY_FIXTURE_REFS as refs
} from './helpers/model-gateway-sdk-fixture'

const BUN_CHILD_TEST_ENV = 'PHI_COMPACT_WIRE_BUN_TEST'
const bunRuntime = 'Bun' in globalThis
const selectedBunTest = bunRuntime ? process.env[BUN_CHILD_TEST_ENV] : undefined

function bunTest(name: string, body: (context: TestContext) => void | Promise<void>): void {
  if (bunRuntime) {
    if (!selectedBunTest || selectedBunTest === name) test(name, body)
    return
  }
  const escapedPattern = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  test(name, () => {
    execFileSync(
      resolveBunExecutable(),
      [
        'test',
        '--timeout',
        '60000',
        fileURLToPath(import.meta.url),
        '--test-name-pattern',
        escapedPattern
      ],
      {
        cwd: resolve('.'),
        env: { ...process.env, [BUN_CHILD_TEST_ENV]: name },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
  })
}

function nodeTest(
  name: string,
  optionsOrBody: test.TestOptions | ((context: TestContext) => void | Promise<void>),
  maybeBody?: (context: TestContext) => void | Promise<void>
): void {
  if (bunRuntime && selectedBunTest && selectedBunTest !== name) return
  if (typeof optionsOrBody === 'function') {
    test(name, optionsOrBody)
  } else if (maybeBody) {
    test(name, optionsOrBody, maybeBody)
  }
}

const eventStreamModule = bunRuntime
  ? await import('@oh-my-pi/pi-ai/utils/event-stream')
  : undefined
const piAiStreamModule = bunRuntime ? await import('@oh-my-pi/pi-ai') : undefined
const reconnectModule = bunRuntime
  ? await import('../src/main/agent/engine/in-process/cursor-stream-reconnect')
  : undefined
const { createAssistantMessageEventStream } =
  eventStreamModule ?? ({} as typeof import('@oh-my-pi/pi-ai/utils/event-stream'))
const { streamSimple } = piAiStreamModule ?? ({} as typeof import('@oh-my-pi/pi-ai'))
const { createModelAccessStreamFn } =
  reconnectModule ??
  ({} as typeof import('../src/main/agent/engine/in-process/cursor-stream-reconnect'))

const encoder = new TextEncoder()
const identity = { provider: 'anthropic', id: 'claude-sonnet-4-5', api: 'anthropic-messages' }
const testModel = {
  provider: 'anthropic',
  id: 'claude-sonnet-4-5',
  name: 'Claude Sonnet 4.5',
  api: 'anthropic-messages',
  baseUrl: 'http://127.0.0.1:9',
  transport: 'pi-native',
  reasoning: true,
  input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 16_384
} as unknown as Model<Api>

function sseFrame(event: unknown): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
}

const sseDone = encoder.encode('data: [DONE]\n\n')

function baseAssistant(content: AssistantMessage['content'] = []): AssistantMessage {
  return {
    role: 'assistant',
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    content,
    usage: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: 'stop',
    timestamp: 1_700_000_000_000
  }
}

function parseSsePayloads(sseText: string): Array<Record<string, unknown>> {
  return sseText
    .trim()
    .split('\n\n')
    .map((part) => part.slice(6))
    .filter((part) => part !== '[DONE]')
    .map((part) => JSON.parse(part) as Record<string, unknown>)
}

/**
 * Generates a realistic token-sized upstream `toolcall_delta` SSE stream whose
 * verbatim upstream frames include growing `partial` snapshots (O(n²) upstream),
 * passes it through `boundedGatewayStream(..., projectCompactPiNativeEvent)`,
 * measures total wire bytes, and reconstructs via `reconstructCompactPiNativeStream`.
 */
async function runToolCallWireBenchmark(targetPayloadBytes: number): Promise<{
  wireBytes: number
  deltaFramesSentUpstream: number
  reconstructedArguments: Record<string, unknown>
  finalMessage: AssistantMessage
  sawStreamingPartialJson: boolean
  maxStreamingPartialJsonLen: number
  clearedPartialJsonAtEnd: boolean
}> {
  const tokenChunkSize = 6
  const bodyContent = 'abcdef'
    .repeat(Math.ceil(targetPayloadBytes / 6))
    .slice(0, targetPayloadBytes)
  const fullJson = JSON.stringify({ path: 'src/large-output.txt', content: bodyContent })
  const chunks: string[] = []
  for (let offset = 0; offset < fullJson.length; offset += tokenChunkSize) {
    chunks.push(fullJson.slice(offset, offset + tokenChunkSize))
  }

  const finalToolCall: ToolCall = {
    type: 'toolCall',
    id: 'call_write_large',
    name: 'write',
    arguments: { path: 'src/large-output.txt', content: bodyContent }
  }
  const doneMessage: AssistantMessage = {
    ...baseAssistant([finalToolCall]),
    stopReason: 'toolUse'
  }

  // Simulate upstream pi-native server sending growing partial snapshots per delta.
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      const startPartial = baseAssistant([])
      controller.enqueue(sseFrame({ type: 'start', partial: startPartial }))

      const startBlock = {
        type: 'toolCall',
        id: finalToolCall.id,
        name: finalToolCall.name,
        arguments: {},
        partialJson: ''
      }
      controller.enqueue(
        sseFrame({
          type: 'toolcall_start',
          contentIndex: 0,
          partial: { ...startPartial, content: [startBlock] }
        })
      )

      // Emit verbatim upstream frames (growing partial snapshot on each delta).
      let acc = ''
      for (const delta of chunks) {
        acc += delta
        controller.enqueue(
          sseFrame({
            type: 'toolcall_delta',
            contentIndex: 0,
            delta,
            partial: {
              ...startPartial,
              content: [
                {
                  type: 'toolCall',
                  id: finalToolCall.id,
                  name: finalToolCall.name,
                  arguments: { path: 'src/large-output.txt', content: acc }
                }
              ]
            }
          })
        )
      }

      controller.enqueue(
        sseFrame({
          type: 'toolcall_end',
          contentIndex: 0,
          toolCall: { ...finalToolCall, partialJson: fullJson },
          partial: doneMessage
        })
      )
      controller.enqueue(sseFrame({ type: 'done', reason: 'toolUse', message: doneMessage }))
      controller.enqueue(sseDone)
      controller.close()
    }
  })

  const controller = new AbortController()
  const gatewayStream = boundedGatewayStream(
    upstream,
    controller,
    identity,
    () => undefined,
    GATEWAY_STREAM_LIMITS,
    projectCompactPiNativeEvent,
    { coalesceCompactDeltas: false }
  )

  const wireBytesBuf = Buffer.from(await new Response(gatewayStream).arrayBuffer())
  assert.equal(controller.signal.aborted, false)

  const wireEvents = parseSsePayloads(wireBytesBuf.toString('utf8'))
  const inner = createAssistantMessageEventStream()
  const reconstructed = reconstructCompactPiNativeStream(inner, testModel)

  // Drive events asynchronously so the consumer observes each delta live before toolcall_end.
  const pump = (async () => {
    for (const ev of wireEvents) {
      inner.push(ev as unknown as AssistantMessageEvent)
      await Promise.resolve()
    }
    inner.end()
  })()

  let sawStreamingPartialJson = false
  let maxStreamingPartialJsonLen = 0
  let clearedPartialJsonAtEnd = false
  let reconstructedArguments: Record<string, unknown> = {}

  for await (const event of reconstructed) {
    if (event.type === 'toolcall_delta') {
      const block = event.partial.content[event.contentIndex]
      assert.equal(block?.type, 'toolCall')
      const streamed = getStreamingPartialJson(block)
      if (typeof streamed === 'string' && streamed.length > 0) {
        sawStreamingPartialJson = true
        if (streamed.length > maxStreamingPartialJsonLen) {
          maxStreamingPartialJsonLen = streamed.length
        }
      }
    } else if (event.type === 'toolcall_end') {
      reconstructedArguments = event.toolCall.arguments
      clearedPartialJsonAtEnd = getStreamingPartialJson(event.toolCall) === undefined
    }
  }
  await pump
  const finalMessage = await reconstructed.result()

  return {
    wireBytes: wireBytesBuf.byteLength,
    deltaFramesSentUpstream: chunks.length,
    reconstructedArguments,
    finalMessage,
    sawStreamingPartialJson,
    maxStreamingPartialJsonLen,
    clearedPartialJsonAtEnd
  }
}

bunTest(
  '30KB and 60KB token-sized toolcall_delta streams scale linearly O(n) on the compact wire with full fidelity',
  async () => {
    const run30 = await runToolCallWireBenchmark(30_000)
    const run60 = await runToolCallWireBenchmark(60_000)

    assert.ok(
      run60.deltaFramesSentUpstream >= 10_000,
      'expected >= 10,000 token-sized deltas for 60KB'
    )

    const ratio = run60.wireBytes / run30.wireBytes
    assert.ok(
      ratio <= 2.1,
      `expected O(n) wire scaling (60KB/30KB ratio <= 2.1), got ${ratio.toFixed(3)} (${run60.wireBytes} / ${run30.wireBytes})`
    )
    assert.ok(
      run60.wireBytes < 4 * 1024 * 1024,
      `expected 60KB compact wire bytes well below 64 MiB, got ${run60.wireBytes}`
    )

    assert.equal(run60.sawStreamingPartialJson, true)
    assert.ok(run60.maxStreamingPartialJsonLen > 60_000)
    assert.equal(run60.clearedPartialJsonAtEnd, true)
    assert.equal(run60.reconstructedArguments.path, 'src/large-output.txt')
    assert.equal((run60.reconstructedArguments.content as string).length, 60_000)
    assert.equal(run60.finalMessage.stopReason, 'toolUse')
    assert.equal(run60.finalMessage.content[0]?.type, 'toolCall')
    assert.deepEqual(
      (run60.finalMessage.content[0] as ToolCall).arguments,
      run60.reconstructedArguments
    )
  }
)

nodeTest(
  'projectCompactPiNativeEvent strips partial and preserves required metadata across all event types',
  () => {
    const image: ImageContent = {
      type: 'image',
      data: 'iVBORw0KGgo=',
      mimeType: 'image/png',
      detail: 'high'
    }
    const startPartial = baseAssistant([])
    assert.deepEqual(projectCompactPiNativeEvent({ type: 'start', partial: startPartial }), {
      type: 'start',
      partial: startPartial
    })

    assert.deepEqual(
      projectCompactPiNativeEvent({
        type: 'text_start',
        contentIndex: 0,
        partial: baseAssistant([{ type: 'text', text: '' }])
      }),
      { type: 'text_start', contentIndex: 0 }
    )

    assert.deepEqual(
      projectCompactPiNativeEvent({
        type: 'text_delta',
        contentIndex: 0,
        delta: 'hello',
        partial: baseAssistant([{ type: 'text', text: 'hello' }])
      }),
      { type: 'text_delta', contentIndex: 0, delta: 'hello' }
    )

    assert.deepEqual(
      projectCompactPiNativeEvent({
        type: 'text_end',
        contentIndex: 0,
        content: 'hello',
        partial: baseAssistant([{ type: 'text', text: 'hello', textSignature: 'sig-text' }])
      }),
      { type: 'text_end', contentIndex: 0, content: 'hello', contentSignature: 'sig-text' }
    )

    assert.deepEqual(
      projectCompactPiNativeEvent({
        type: 'thinking_start',
        contentIndex: 1,
        partial: baseAssistant([
          { type: 'text', text: 'hello' },
          { type: 'thinking', thinking: '', itemId: 'rs_1', summary: true }
        ])
      }),
      { type: 'thinking_start', contentIndex: 1, itemId: 'rs_1', summary: true }
    )

    assert.deepEqual(
      projectCompactPiNativeEvent({
        type: 'thinking_delta',
        contentIndex: 1,
        delta: 'reasoning...',
        partial: baseAssistant([{ type: 'thinking', thinking: 'reasoning...' }])
      }),
      { type: 'thinking_delta', contentIndex: 1, delta: 'reasoning...' }
    )

    assert.deepEqual(
      projectCompactPiNativeEvent({
        type: 'thinking_end',
        contentIndex: 1,
        content: 'reasoning...',
        partial: baseAssistant([
          { type: 'text', text: 'hello' },
          {
            type: 'thinking',
            thinking: 'reasoning...',
            thinkingSignature: 'sig-think',
            itemId: 'rs_1',
            summary: false
          }
        ])
      }),
      {
        type: 'thinking_end',
        contentIndex: 1,
        content: 'reasoning...',
        contentSignature: 'sig-think',
        itemId: 'rs_1',
        summary: false
      }
    )

    const toolStartProjected = projectCompactPiNativeEvent({
      type: 'toolcall_start',
      contentIndex: 2,
      partial: baseAssistant([
        { type: 'text', text: 'huge earlier text'.repeat(100) },
        { type: 'thinking', thinking: 'earlier thinking' },
        {
          type: 'toolCall',
          id: 'tc_1',
          name: 'edit',
          arguments: { ignored: 'initial' },
          thoughtSignature: 'ts_1',
          intent: 'patch file',
          customWireName: 'apply_patch',
          providerMetadata: {
            type: 'computer',
            providerItemId: 'item_1',
            actions: [{ type: 'screenshot' }],
            pendingSafetyChecks: []
          },
          partialJson: '{"stale":true}'
        } as unknown as ToolCall
      ])
    })
    assert.equal('partial' in toolStartProjected, false)
    assert.deepEqual(toolStartProjected.toolCall, {
      type: 'toolCall',
      id: 'tc_1',
      name: 'edit',
      arguments: {},
      thoughtSignature: 'ts_1',
      intent: 'patch file',
      customWireName: 'apply_patch',
      providerMetadata: {
        type: 'computer',
        providerItemId: 'item_1',
        actions: [{ type: 'screenshot' }],
        pendingSafetyChecks: []
      }
    })

    assert.deepEqual(
      projectCompactPiNativeEvent({
        type: 'toolcall_delta',
        contentIndex: 2,
        delta: '{"a":1}',
        partial: baseAssistant([])
      }),
      { type: 'toolcall_delta', contentIndex: 2, delta: '{"a":1}' }
    )

    assert.deepEqual(
      projectCompactPiNativeEvent({
        type: 'toolcall_end',
        contentIndex: 2,
        toolCall: {
          type: 'toolCall',
          id: 'tc_1',
          name: 'edit',
          arguments: { a: 1 },
          partialJson: '{"a":1}'
        },
        partial: baseAssistant([])
      }),
      {
        type: 'toolcall_end',
        contentIndex: 2,
        toolCall: { type: 'toolCall', id: 'tc_1', name: 'edit', arguments: { a: 1 } }
      }
    )

    // image_end extracts image from partial.content[contentIndex] when not already present on event
    assert.deepEqual(
      projectCompactPiNativeEvent({
        type: 'image_end',
        contentIndex: 0,
        partial: baseAssistant([image])
      }),
      { type: 'image_end', contentIndex: 0, image }
    )

    // image_end preserves existing `content` without duplicating base64 into `image`
    assert.deepEqual(
      projectCompactPiNativeEvent({
        type: 'image_end',
        contentIndex: 0,
        content: image,
        partial: baseAssistant([image])
      }),
      { type: 'image_end', contentIndex: 0, content: image }
    )

    // done / error stay intact
    const doneEvent = { type: 'done', reason: 'stop', message: baseAssistant([]) }
    const errEvent = { type: 'error', reason: 'error', error: baseAssistant([]) }
    assert.equal(projectCompactPiNativeEvent(doneEvent), doneEvent)
    assert.equal(projectCompactPiNativeEvent(errEvent), errEvent)
  }
)

bunTest(
  'reconstructCompactPiNativeStream handles mixed blocks, legacy partial events, local work forwarding, and error propagation',
  async () => {
    // 1. Mixed compact stream: thinking + text + image + toolCall
    const image: ImageContent = { type: 'image', data: 'AAAA', mimeType: 'image/png' }
    const finalMessage = baseAssistant([
      {
        type: 'thinking',
        thinking: 'step 1 step 2',
        thinkingSignature: 'sig-t',
        itemId: 'item-1',
        summary: true
      },
      { type: 'text', text: 'hello world', textSignature: 'sig-x' },
      image,
      {
        type: 'toolCall',
        id: 'call_1',
        name: 'read',
        arguments: { path: 'README.md' },
        thoughtSignature: 'sig-tc'
      }
    ])

    const inner = createAssistantMessageEventStream()
    const outer = reconstructCompactPiNativeStream(inner, testModel)

    // Verify forwardLocalWorkFrom delegates pending local work
    let resolveWork!: () => void
    const localWorkPromise = new Promise<void>((resolve) => {
      resolveWork = resolve
    })
    const tracked = inner.trackLocalWork(localWorkPromise)
    assert.equal(outer.hasPendingLocalWork, true)
    resolveWork()
    await tracked
    assert.equal(outer.hasPendingLocalWork, false)

    const rawCompactEvents: Array<Record<string, unknown>> = [
      { type: 'start', partial: baseAssistant([]) },
      { type: 'thinking_start', contentIndex: 0, itemId: 'item-1', summary: true },
      { type: 'thinking_delta', contentIndex: 0, delta: 'step 1 ' },
      { type: 'thinking_delta', contentIndex: 0, delta: 'step 2' },
      {
        type: 'thinking_end',
        contentIndex: 0,
        content: 'step 1 step 2',
        contentSignature: 'sig-t',
        itemId: 'item-1',
        summary: true
      },
      { type: 'text_start', contentIndex: 1 },
      { type: 'text_delta', contentIndex: 1, delta: 'hello ' },
      { type: 'text_delta', contentIndex: 1, delta: 'world' },
      { type: 'text_end', contentIndex: 1, content: 'hello world', contentSignature: 'sig-x' },
      { type: 'image_end', contentIndex: 2, image },
      {
        type: 'toolcall_start',
        contentIndex: 3,
        toolCall: {
          type: 'toolCall',
          id: 'call_1',
          name: 'read',
          arguments: {},
          thoughtSignature: 'sig-tc'
        }
      },
      { type: 'toolcall_delta', contentIndex: 3, delta: '{"path":"README' },
      { type: 'toolcall_delta', contentIndex: 3, delta: '.md"}' },
      {
        type: 'toolcall_end',
        contentIndex: 3,
        toolCall: finalMessage.content[3]
      },
      { type: 'done', reason: 'toolUse', message: finalMessage }
    ]

    const pump = (async () => {
      for (const ev of rawCompactEvents) {
        inner.push(ev as unknown as AssistantMessageEvent)
        // Yield a macrotask between events so the live consumer observes each
        // streamed delta before the subsequent delta or toolcall_end mutates partial.
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      inner.end()
    })()

    const seenPartialJson: string[] = []
    let sawImageContent: ImageContent | undefined
    for await (const event of outer) {
      if (event.type === 'toolcall_delta') {
        const tc = event.partial.content[event.contentIndex]
        assert.equal(tc?.type, 'toolCall')
        assert.equal(tc.id, 'call_1')
        assert.equal(tc.thoughtSignature, 'sig-tc')
        seenPartialJson.push(getStreamingPartialJson(tc) ?? '')
      } else if (event.type === 'image_end') {
        sawImageContent = event.content
        assert.deepEqual(event.partial.content[2], image)
      } else if (event.type === 'thinking_end') {
        assert.equal(event.content, 'step 1 step 2')
        const block = event.partial.content[0]
        assert.equal(block?.type, 'thinking')
        assert.equal(block.thinkingSignature, 'sig-t')
        assert.equal(block.itemId, 'item-1')
        assert.equal(block.summary, true)
      } else if (event.type === 'text_end') {
        assert.equal(event.content, 'hello world')
        const block = event.partial.content[1]
        assert.equal(block?.type, 'text')
        assert.equal(block.textSignature, 'sig-x')
      }
    }
    await pump
    assert.deepEqual(seenPartialJson, ['{"path":"README', '{"path":"README.md"}'])
    assert.deepEqual(sawImageContent, image)
    assert.deepEqual(await outer.result(), finalMessage)

    // 2. Legacy gateway events (already carrying `partial`) pass through unchanged
    const legacyInner = createAssistantMessageEventStream()
    const legacyOuter = reconstructCompactPiNativeStream(legacyInner, testModel)
    const legacyPartial = baseAssistant([{ type: 'text', text: 'legacy' }])
    const legacyDelta: AssistantMessageEvent = {
      type: 'text_delta',
      contentIndex: 0,
      delta: 'legacy',
      partial: legacyPartial
    }
    legacyInner.push({ type: 'start', partial: baseAssistant([]) })
    legacyInner.push(legacyDelta)
    legacyInner.push({ type: 'done', reason: 'stop', message: legacyPartial })
    legacyInner.end()

    const legacySeen: AssistantMessageEvent[] = []
    for await (const ev of legacyOuter) legacySeen.push(ev)
    assert.equal(legacySeen[1], legacyDelta)
    assert.equal(await legacyOuter.result(), legacyPartial)

    // 3. Error propagation (`inner.fail`) and result-only `inner.end(message)`
    const failingInner = createAssistantMessageEventStream()
    const failingOuter = reconstructCompactPiNativeStream(failingInner, testModel)
    failingInner.fail(new Error('transport dropped'))
    await assert.rejects(failingOuter.result(), /transport dropped/)

    const resultOnlyInner = createAssistantMessageEventStream()
    const resultOnlyOuter = reconstructCompactPiNativeStream(resultOnlyInner, testModel)
    resultOnlyInner.end(legacyPartial)
    assert.equal(await resultOnlyOuter.result(), legacyPartial)
  }
)

nodeTest(
  'boundedGatewayStream compact coalescing splits at maxEventBytes, enforces maxQueuedBytes, and delivers immediately when consumer is caught up',
  async () => {
    // 1. Respect maxEventBytes by splitting into multiple coalesced frames instead of failing
    const smallEventLimit = 100
    const splitInput = new ReadableStream<Uint8Array>({
      start(upstream) {
        upstream.enqueue(sseFrame({ type: 'start', partial: { role: 'assistant', content: [] } }))
        for (let i = 0; i < 6; i++) {
          upstream.enqueue(
            sseFrame({ type: 'toolcall_delta', contentIndex: 0, delta: `${i}${'x'.repeat(20)}` })
          )
        }
        upstream.enqueue(
          sseFrame({ type: 'done', reason: 'stop', message: { role: 'assistant', content: [] } })
        )
        upstream.enqueue(sseDone)
        upstream.close()
      }
    })
    const splitController = new AbortController()
    const splitOut = boundedGatewayStream(
      splitInput,
      splitController,
      identity,
      () => undefined,
      { maxEventBytes: smallEventLimit, maxQueuedBytes: 4096, maxQueuedEvents: 64 },
      undefined,
      { coalesceCompactDeltas: true }
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    const splitText = await new Response(splitOut).text()
    assert.equal(splitController.signal.aborted, false)
    const splitRawFrames = splitText.trim().split('\n\n')
    for (const raw of splitRawFrames) {
      assert.ok(
        encoder.encode(`${raw}\n\n`).byteLength <= smallEventLimit,
        `coalesced frame exceeded maxEventBytes: ${raw}`
      )
    }
    const splitEvents = parseSsePayloads(splitText).filter((e) => e.type === 'toolcall_delta')
    assert.ok(splitEvents.length >= 2)
    assert.equal(
      splitEvents.map((e) => e.delta).join(''),
      Array.from({ length: 6 }, (_, i) => `${i}${'x'.repeat(20)}`).join('')
    )

    // 2. Consumer caught up (this.demand waiting): zero coalescing delay, delivered immediately
    let liveUpstream!: ReadableStreamDefaultController<Uint8Array>
    const liveInput = new ReadableStream<Uint8Array>({
      start(ctrl) {
        liveUpstream = ctrl
      }
    })
    const liveController = new AbortController()
    const liveOut = boundedGatewayStream(
      liveInput,
      liveController,
      identity,
      () => undefined,
      GATEWAY_STREAM_LIMITS,
      undefined,
      { coalesceCompactDeltas: true }
    )
    const reader = liveOut.getReader()
    const firstRead = reader.read()
    liveUpstream.enqueue(sseFrame({ type: 'toolcall_delta', contentIndex: 0, delta: 'first' }))
    const firstChunk = await firstRead
    assert.equal(firstChunk.done, false)
    assert.match(new TextDecoder().decode(firstChunk.value), /"delta":"first"/)

    const secondRead = reader.read()
    liveUpstream.enqueue(sseFrame({ type: 'toolcall_delta', contentIndex: 0, delta: 'second' }))
    const secondChunk = await secondRead
    assert.equal(secondChunk.done, false)
    assert.match(new TextDecoder().decode(secondChunk.value), /"delta":"second"/)
    await reader.cancel()

    // 3. maxQueuedBytes still bounds coalesced delta bytes under slow consumer
    const overflowInput = new ReadableStream<Uint8Array>({
      start(upstream) {
        for (let i = 0; i < 20; i++) {
          upstream.enqueue(
            sseFrame({ type: 'toolcall_delta', contentIndex: 0, delta: 'z'.repeat(64) })
          )
        }
      }
    })
    const overflowController = new AbortController()
    const overflowOut = boundedGatewayStream(
      overflowInput,
      overflowController,
      identity,
      () => undefined,
      { maxEventBytes: 4096, maxQueuedBytes: 300, maxQueuedEvents: 64 },
      undefined,
      { coalesceCompactDeltas: true }
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(overflowController.signal.aborted, true)
    await assert.rejects(new Response(overflowOut).text(), /Model stream stopped/)
  }
)

nodeTest(
  'withNativeWireProjection injects x-phi-stream-wire without mutating caller headers',
  async () => {
    const captured: Array<Headers> = []
    const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured.push(new Headers(init?.headers))
      return new Response('ok', { status: 200 })
    }) as typeof fetch

    const body = JSON.stringify({
      modelId: `${testModel.provider}/${testModel.id}`,
      context: { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
      options: {},
      stream: true
    })

    // Plain object headers — must not mutate
    const plainHeaders: Record<string, string> = { authorization: 'Bearer tok' }
    await withNativeWireProjection(fakeFetch, testModel, { compactWire: true })(
      'http://127.0.0.1:9/v1/pi/stream',
      { method: 'POST', headers: plainHeaders, body }
    )
    assert.equal(plainHeaders[PHI_STREAM_WIRE_HEADER], undefined)
    assert.equal(captured.at(-1)?.get(PHI_STREAM_WIRE_HEADER), PHI_STREAM_WIRE_COMPACT_V1)
    assert.equal(captured.at(-1)?.get('authorization'), 'Bearer tok')

    // Headers instance — must not mutate
    const headersObj = new Headers({ authorization: 'Bearer tok2' })
    await withNativeWireProjection(fakeFetch, testModel, { compactWire: true })(
      'http://127.0.0.1:9/v1/pi/stream',
      { method: 'POST', headers: headersObj, body }
    )
    assert.equal(headersObj.has(PHI_STREAM_WIRE_HEADER), false)
    assert.equal(captured.at(-1)?.get(PHI_STREAM_WIRE_HEADER), PHI_STREAM_WIRE_COMPACT_V1)
    assert.equal(captured.at(-1)?.get('authorization'), 'Bearer tok2')

    // Tuple array headers — must not mutate
    const tupleHeaders: [string, string][] = [['authorization', 'Bearer tok3']]
    await withNativeWireProjection(fakeFetch, testModel, { compactWire: true })(
      'http://127.0.0.1:9/v1/pi/stream',
      { method: 'POST', headers: tupleHeaders, body }
    )
    assert.equal(tupleHeaders.length, 1)
    assert.equal(captured.at(-1)?.get(PHI_STREAM_WIRE_HEADER), PHI_STREAM_WIRE_COMPACT_V1)
    assert.equal(captured.at(-1)?.get('authorization'), 'Bearer tok3')

    // Without compactWire option — header must NOT be added
    await withNativeWireProjection(fakeFetch, testModel)('http://127.0.0.1:9/v1/pi/stream', {
      method: 'POST',
      headers: { authorization: 'Bearer tok4' },
      body
    })
    assert.equal(captured.at(-1)?.has(PHI_STREAM_WIRE_HEADER), false)
  }
)

bunTest(
  'createModelAccessStreamFn negotiates compactWire and reconstructs pi-native streams for sync and async upstreams',
  async () => {
    const body = JSON.stringify({
      modelId: `${testModel.provider}/${testModel.id}`,
      context: { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
      options: {},
      stream: true
    })

    for (const isAsync of [false, true]) {
      let sawCompactHeader = false
      const streamFn = createModelAccessStreamFn(
        (_model, _context, options) => {
          const inner = createAssistantMessageEventStream()
          const run = async (): Promise<typeof inner> => {
            await options?.fetch?.('http://127.0.0.1:9/v1/pi/stream', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body
            })
            const finalMsg = baseAssistant([{ type: 'text', text: 'compact-ok' }])
            inner.push({ type: 'start', partial: baseAssistant([]) })
            inner.push({ type: 'text_start', contentIndex: 0 } as unknown as AssistantMessageEvent)
            inner.push({
              type: 'text_delta',
              contentIndex: 0,
              delta: 'compact-ok'
            } as unknown as AssistantMessageEvent)
            inner.push({
              type: 'text_end',
              contentIndex: 0,
              content: 'compact-ok'
            } as unknown as AssistantMessageEvent)
            inner.push({ type: 'done', reason: 'stop', message: finalMsg })
            inner.end()
            return inner
          }
          if (isAsync) return run()
          void run()
          return inner
        },
        {
          requestFetch: (async (_input, init) => {
            sawCompactHeader =
              new Headers(init?.headers).get(PHI_STREAM_WIRE_HEADER) === PHI_STREAM_WIRE_COMPACT_V1
            return new Response('ok', { status: 200 })
          }) as typeof fetch
        }
      )

      const stream = await streamFn(testModel, { messages: [] })
      const deltas: AssistantMessageEvent[] = []
      for await (const ev of stream) {
        if (ev.type === 'text_delta') deltas.push(ev)
      }
      assert.equal(sawCompactHeader, true)
      assert.equal(deltas.length, 1)
      assert.equal(deltas[0].type, 'text_delta')
      assert.equal((deltas[0].partial.content[0] as { text: string }).text, 'compact-ok')
    }
  }
)

nodeTest(
  'NativeSseCapture accepts compact-v1 projected SSE frames without integrity errors',
  async () => {
    const finalMsg: AssistantMessage = {
      ...baseAssistant([
        { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' },
        { type: 'text', text: 'answer' },
        { type: 'toolCall', id: 'tc1', name: 'bash', arguments: { cmd: 'ls' } }
      ]),
      stopReason: 'toolUse'
    }
    const compactEvents = [
      projectCompactPiNativeEvent({ type: 'start', partial: baseAssistant([]) }),
      projectCompactPiNativeEvent({ type: 'thinking_start', contentIndex: 0, partial: finalMsg }),
      projectCompactPiNativeEvent({
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'plan',
        partial: finalMsg
      }),
      projectCompactPiNativeEvent({
        type: 'thinking_end',
        contentIndex: 0,
        content: 'plan',
        partial: finalMsg
      }),
      projectCompactPiNativeEvent({ type: 'text_start', contentIndex: 1, partial: finalMsg }),
      projectCompactPiNativeEvent({
        type: 'text_delta',
        contentIndex: 1,
        delta: 'answer',
        partial: finalMsg
      }),
      projectCompactPiNativeEvent({
        type: 'text_end',
        contentIndex: 1,
        content: 'answer',
        partial: finalMsg
      }),
      projectCompactPiNativeEvent({ type: 'toolcall_start', contentIndex: 2, partial: finalMsg }),
      projectCompactPiNativeEvent({
        type: 'toolcall_delta',
        contentIndex: 2,
        delta: '{"cmd":"ls"}',
        partial: finalMsg
      }),
      projectCompactPiNativeEvent({
        type: 'toolcall_end',
        contentIndex: 2,
        toolCall: finalMsg.content[2],
        partial: finalMsg
      }),
      projectCompactPiNativeEvent({ type: 'done', reason: 'toolUse', message: finalMsg })
    ]

    const capture = new NativeSseCapture()
    const payload = Buffer.concat([...compactEvents.map(sseFrame), sseDone])
    capture.feed(payload)
    capture.finish()
    await capture.completed
    assert.equal(capture.thinkingDeltas.has(0), true)
    assert.equal(capture.rawTerminal?.type, 'done')
  }
)

nodeTest(
  'ModelGatewayManager negotiates compact-v1 when requested, preserves verbatim partial without header, and never leaks x-phi-stream-wire upstream',
  { timeout: 30000 },
  async (t) => {
    const f = await startModelGatewaySdkFixture()
    t.after(() => f.close())
    const lease = await f.create({
      sessionId: 'compact-wire-negotiation',
      generation: 1,
      models: [refs.key]
    })

    const body = JSON.stringify({
      modelId: `${refs.key.provider}/${refs.key.id}`,
      stream: true,
      context: { messages: [{ role: 'user', content: 'Compact wire check.', timestamp: 1 }] }
    })

    // 1. Legacy client (no x-phi-stream-wire header): verbatim partial preserved, no response header
    await f.enqueue({
      text: 'legacy reply payload',
      textChunkChars: 5,
      tool: { name: 'write', args: { path: 'a.txt', content: 'hello world' }, id: 'call_legacy' }
    })
    const legacyResp = await fetch(`http://127.0.0.1:${lease.localPort}/v1/pi/stream`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${lease.bearerToken}`,
        'content-type': 'application/json'
      },
      body
    })
    assert.equal(legacyResp.status, 200)
    assert.equal(legacyResp.headers.get(PHI_STREAM_WIRE_HEADER), null)
    const legacyEvents = parseSsePayloads(await legacyResp.text())
    const legacyDeltas = legacyEvents.filter(
      (e) => e.type === 'text_delta' || e.type === 'toolcall_delta'
    )
    assert.ok(legacyDeltas.length > 0)
    assert.ok(
      legacyDeltas.every((e) => e.partial !== undefined),
      'legacy clients without x-phi-stream-wire must keep verbatim partial snapshots'
    )

    // 2. Compact client (x-phi-stream-wire: compact-v1): partial omitted, response header echoed, header never leaked upstream
    await f.enqueue({
      text: 'compact reply payload',
      textChunkChars: 5,
      tool: { name: 'write', args: { path: 'b.txt', content: 'hello compact' }, id: 'call_compact' }
    })
    const compactResp = await fetch(`http://127.0.0.1:${lease.localPort}/v1/pi/stream`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${lease.bearerToken}`,
        'content-type': 'application/json',
        [PHI_STREAM_WIRE_HEADER]: PHI_STREAM_WIRE_COMPACT_V1
      },
      body
    })
    assert.equal(compactResp.status, 200)
    assert.equal(compactResp.headers.get(PHI_STREAM_WIRE_HEADER), PHI_STREAM_WIRE_COMPACT_V1)
    const compactEvents = parseSsePayloads(await compactResp.text())
    const compactStart = compactEvents.find((e) => e.type === 'start')
    const compactDeltas = compactEvents.filter(
      (e) => e.type === 'text_delta' || e.type === 'toolcall_delta'
    )
    const compactToolStart = compactEvents.find((e) => e.type === 'toolcall_start')
    const compactDone = compactEvents.find((e) => e.type === 'done')
    assert.ok(compactStart && compactStart.partial !== undefined)
    assert.ok(compactDeltas.length > 0)
    assert.ok(
      compactDeltas.every((e) => e.partial === undefined),
      'compact-v1 deltas must omit partial'
    )
    assert.ok(compactToolStart && compactToolStart.partial === undefined)
    assert.ok(compactToolStart && typeof compactToolStart.toolCall === 'object')
    assert.ok(compactDone && compactDone.message !== undefined)

    // Verify x-phi-stream-wire was NOT forwarded to the upstream provider
    const snap = await f.snapshot()
    assert.ok(snap.providerRequests.length >= 2)
    for (const req of snap.providerRequests) {
      assert.equal(req.headers[PHI_STREAM_WIRE_HEADER], undefined)
    }
  }
)

bunTest(
  'reconstructCompactPiNativeStream fills skipped non-evented content indices without sparse holes and rejects out-of-range indices',
  async () => {
    const inner = createAssistantMessageEventStream()
    const outer = reconstructCompactPiNativeStream(inner, testModel)

    const authoritativeDone = baseAssistant([
      { type: 'redactedThinking', data: 'opaque-redacted-payload' },
      { type: 'text', text: 'after redacted thinking' }
    ])

    inner.push({ type: 'start', partial: baseAssistant([]) })
    // Index 0 had a non-evented redactedThinking block; first streamed event arrives at contentIndex 1.
    inner.push({ type: 'text_start', contentIndex: 1 } as unknown as AssistantMessageEvent)
    inner.push({
      type: 'text_delta',
      contentIndex: 1,
      delta: 'after redacted thinking'
    } as unknown as AssistantMessageEvent)
    inner.push({
      type: 'text_end',
      contentIndex: 1,
      content: 'after redacted thinking'
    } as unknown as AssistantMessageEvent)
    // Out-of-range / adversarial content indices must be ignored without creating sparse holes.
    inner.push({ type: 'text_start', contentIndex: -1 } as unknown as AssistantMessageEvent)
    inner.push({ type: 'text_start', contentIndex: 4096 } as unknown as AssistantMessageEvent)
    inner.push({
      type: 'toolcall_start',
      contentIndex: 1_000_000,
      toolCall: { type: 'toolCall', id: 'bad', name: 'bad', arguments: {} }
    } as unknown as AssistantMessageEvent)
    inner.push({ type: 'done', reason: 'stop', message: authoritativeDone })
    inner.end()

    let observedTextStartPartial: AssistantMessage | undefined
    let observedTextDeltaPartial: AssistantMessage | undefined
    const eventTypesSeen: string[] = []
    for await (const event of outer) {
      eventTypesSeen.push(event.type)
      if (event.type === 'text_start') observedTextStartPartial = event.partial
      if (event.type === 'text_delta') observedTextDeltaPartial = event.partial
    }

    assert.ok(observedTextStartPartial)
    assert.ok(observedTextDeltaPartial)
    assert.equal(observedTextStartPartial.content.length, 2)
    assert.equal(0 in observedTextStartPartial.content, true)
    const slot0 = observedTextStartPartial.content[0]
    assert.ok(slot0 !== undefined, 'skipped index 0 must never be undefined')
    assert.equal(typeof slot0.type, 'string')
    assert.deepEqual(slot0, { type: 'redactedThinking', data: '' })
    assert.equal(observedTextDeltaPartial.content[1]?.type, 'text')
    // Out-of-range events were dropped rather than forwarded or allocated.
    assert.deepEqual(eventTypesSeen, ['start', 'text_start', 'text_delta', 'text_end', 'done'])
    assert.deepEqual(await outer.result(), authoritativeDone)
  }
)

bunTest(
  'reconstructCompactPiNativeStream second start without partial allocates a fresh content array instead of mutating prior partial',
  async () => {
    const inner = createAssistantMessageEventStream()
    const outer = reconstructCompactPiNativeStream(inner, testModel)

    const finalMsg = baseAssistant([{ type: 'text', text: 'second attempt' }])
    inner.push({ type: 'start', partial: baseAssistant([]) })
    inner.push({ type: 'text_start', contentIndex: 0 } as unknown as AssistantMessageEvent)
    inner.push({
      type: 'text_delta',
      contentIndex: 0,
      delta: 'first attempt'
    } as unknown as AssistantMessageEvent)
    // Retry emits a second `start` without `partial`.
    inner.push({ type: 'start' } as unknown as AssistantMessageEvent)
    inner.push({ type: 'text_start', contentIndex: 0 } as unknown as AssistantMessageEvent)
    inner.push({
      type: 'text_delta',
      contentIndex: 0,
      delta: 'second attempt'
    } as unknown as AssistantMessageEvent)
    inner.push({ type: 'done', reason: 'stop', message: finalMsg })
    inner.end()

    const starts: AssistantMessage[] = []
    let firstAttemptContentRef: AssistantMessage['content'] | undefined
    for await (const event of outer) {
      if (event.type === 'start') {
        starts.push(event.partial)
      } else if (event.type === 'text_delta' && starts.length === 1) {
        firstAttemptContentRef = event.partial.content
      }
    }

    assert.equal(starts.length, 2)
    assert.notEqual(starts[1], starts[0])
    assert.notEqual(starts[1].content, firstAttemptContentRef)
    assert.ok(firstAttemptContentRef)
    assert.deepEqual(firstAttemptContentRef, [{ type: 'text', text: 'first attempt' }])
    assert.deepEqual(starts[1].content, [{ type: 'text', text: 'second attempt' }])
    assert.deepEqual(await outer.result(), finalMsg)
  }
)

nodeTest(
  'boundedGatewayStream ignores repeated empty delta frames during compact coalescing without unbounded growth',
  async () => {
    const emptyCount = 50_000
    const input = new ReadableStream<Uint8Array>({
      start(upstream) {
        upstream.enqueue(sseFrame({ type: 'start', partial: { role: 'assistant', content: [] } }))
        upstream.enqueue(sseFrame({ type: 'text_delta', contentIndex: 0, delta: 'head' }))
        for (let i = 0; i < emptyCount; i += 1) {
          upstream.enqueue(sseFrame({ type: 'text_delta', contentIndex: 0, delta: '' }))
        }
        upstream.enqueue(sseFrame({ type: 'text_delta', contentIndex: 0, delta: '-tail' }))
        upstream.enqueue(
          sseFrame({ type: 'done', reason: 'stop', message: { role: 'assistant', content: [] } })
        )
        upstream.enqueue(sseDone)
        upstream.close()
      }
    })

    const controller = new AbortController()
    const output = boundedGatewayStream(
      input,
      controller,
      identity,
      () => undefined,
      { maxEventBytes: 4096, maxQueuedBytes: 4096, maxQueuedEvents: 8 },
      undefined,
      { coalesceCompactDeltas: true }
    )

    // Let all 50,000+ frames drain under backpressure before reading.
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(controller.signal.aborted, false)

    const events = parseSsePayloads(await new Response(output).text())
    assert.equal(controller.signal.aborted, false)
    assert.equal(events.length, 3)
    assert.deepEqual(events[1], { type: 'text_delta', contentIndex: 0, delta: 'head-tail' })
    assert.equal(events[2].type, 'done')
  }
)

nodeTest(
  'inflateCompactPiNativeSseStream keeps mid-stream partial frames O(1) and normalizes image_end across split CRLF chunks',
  async () => {
    const rawSse =
      [
        `data: ${JSON.stringify({ type: 'start', partial: baseAssistant([]) })}`,
        `data: ${JSON.stringify({
          type: 'toolcall_start',
          contentIndex: 0,
          toolCall: {
            type: 'toolCall',
            id: 'call_o1',
            name: 'write',
            arguments: {},
            thoughtSignature: 'sig-tool'
          }
        })}`,
        ...Array.from(
          { length: 120 },
          (_, i) =>
            `data: ${JSON.stringify({ type: 'toolcall_delta', contentIndex: 0, delta: `chunk-${i}-` })}`
        ),
        `data: ${JSON.stringify({
          type: 'image_end',
          contentIndex: 1,
          image: { type: 'image', mimeType: 'image/png', data: 'AAAA'.repeat(256) }
        })}`,
        `data: ${JSON.stringify({
          type: 'text_delta',
          contentIndex: 2,
          delta: 'after-image'
        })}`,
        `data: ${JSON.stringify({ type: 'done', reason: 'stop', message: baseAssistant([]) })}`,
        'data: [DONE]'
      ].join('\r\n\r\n') + '\r\n\r\n'

    // Slice on odd 17-byte boundaries so CRLF delimiters and UTF-8 payloads split mid-frame.
    const bytes = encoder.encode(rawSse)
    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 17) {
          controller.enqueue(bytes.slice(offset, offset + 17))
        }
        controller.close()
      }
    })

    const inflatedText = await new Response(
      inflateCompactPiNativeSseStream(chunked, testModel)
    ).text()
    const events = parseSsePayloads(inflatedText)
    const toolDeltas = events.filter((e) => e.type === 'toolcall_delta')
    assert.equal(toolDeltas.length, 120)

    // First and last delta frames must carry the same O(1) empty-arguments skeleton.
    const firstFrameLen = JSON.stringify(toolDeltas[0]).length
    const lastFrameLen = JSON.stringify(toolDeltas[toolDeltas.length - 1]).length
    assert.ok(
      Math.abs(lastFrameLen - firstFrameLen) < 32,
      `expected O(1) skeleton frame size, got first=${firstFrameLen} last=${lastFrameLen}`
    )
    const lastPartial = toolDeltas[toolDeltas.length - 1].partial as AssistantMessage
    assert.deepEqual(lastPartial.content[0], {
      type: 'toolCall',
      id: 'call_o1',
      name: 'write',
      arguments: {},
      thoughtSignature: 'sig-tool'
    })

    const imageEnd = events.find((e) => e.type === 'image_end')
    assert.ok(imageEnd)
    assert.equal((imageEnd.content as ImageContent)?.type, 'image')

    // Subsequent text_delta skeleton must NOT re-embed the base64 image.
    const afterImage = events.find((e) => e.type === 'text_delta')
    assert.ok(afterImage)
    assert.equal(
      ((afterImage.partial as AssistantMessage).content[1] as { type: string }).type,
      'redactedThinking'
    )
  }
)

bunTest(
  'createModelAccessStreamFn + real streamSimple (wrapLeakedThinkingStream) handles compact-v1 thinking, leaked thinking, and streaming tool calls',
  async () => {
    const fileContent = 'line-of-trace-output\n'.repeat(60)
    const toolArgs = { path: 'trace.md', content: fileContent }
    const toolJson = JSON.stringify(toolArgs)
    const toolChunks: string[] = []
    for (let i = 0; i < toolJson.length; i += 24) {
      toolChunks.push(toolJson.slice(i, i + 24))
    }

    const finalToolCall: ToolCall = {
      type: 'toolCall',
      id: 'call_trace_1',
      name: 'write',
      arguments: toolArgs,
      thoughtSignature: 'sig-tool-1'
    }
    const doneMessage: AssistantMessage = {
      ...baseAssistant([
        {
          type: 'thinking',
          thinking: 'native thought',
          thinkingSignature: 'sig-think-1',
          summary: true
        },
        {
          type: 'text',
          text: '<think>leaked reasoning</think>visible reply',
          textSignature: 'sig-text-1'
        },
        finalToolCall
      ]),
      stopReason: 'toolUse'
    }

    const compactFrames: Array<Record<string, unknown>> = [
      { type: 'start', partial: baseAssistant([]) },
      { type: 'thinking_start', contentIndex: 0, summary: true },
      { type: 'thinking_delta', contentIndex: 0, delta: 'native ' },
      { type: 'thinking_delta', contentIndex: 0, delta: 'thought' },
      {
        type: 'thinking_end',
        contentIndex: 0,
        content: 'native thought',
        contentSignature: 'sig-think-1',
        summary: true
      },
      { type: 'text_start', contentIndex: 1 },
      { type: 'text_delta', contentIndex: 1, delta: '<think>leaked ' },
      { type: 'text_delta', contentIndex: 1, delta: 'reasoning</think>visible ' },
      { type: 'text_delta', contentIndex: 1, delta: 'reply' },
      {
        type: 'text_end',
        contentIndex: 1,
        content: '<think>leaked reasoning</think>visible reply',
        contentSignature: 'sig-text-1'
      },
      {
        type: 'toolcall_start',
        contentIndex: 2,
        toolCall: {
          type: 'toolCall',
          id: finalToolCall.id,
          name: finalToolCall.name,
          arguments: {},
          thoughtSignature: 'sig-tool-1'
        }
      },
      ...toolChunks.map((delta) => ({ type: 'toolcall_delta', contentIndex: 2, delta })),
      { type: 'toolcall_end', contentIndex: 2, toolCall: finalToolCall },
      { type: 'done', reason: 'toolUse', message: doneMessage }
    ]

    let sawCompactHeader = false
    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sawCompactHeader =
        new Headers(init?.headers).get(PHI_STREAM_WIRE_HEADER) === PHI_STREAM_WIRE_COMPACT_V1
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const frame of compactFrames) {
            controller.enqueue(sseFrame(frame))
          }
          controller.enqueue(sseDone)
          controller.close()
        }
      })
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          ...(sawCompactHeader ? { [PHI_STREAM_WIRE_HEADER]: PHI_STREAM_WIRE_COMPACT_V1 } : {})
        }
      })
    }) as typeof globalThis.fetch

    const routedStreamFn = createModelAccessStreamFn(streamSimple, { requestFetch: mockFetch })
    const stream = await routedStreamFn(
      testModel,
      { messages: [{ role: 'user', content: 'write trace.md', timestamp: Date.now() }] },
      {}
    )

    let maxStreamingPartialJsonLen = 0
    let sawLiveParsedPath = false
    let observedToolEnd: ToolCall | undefined
    let observedNativeThinkingSig: string | undefined
    let observedTextSig: string | undefined

    for await (const event of stream) {
      if (event.type === 'thinking_end') {
        const block = event.partial.content[event.contentIndex]
        if (block?.type === 'thinking' && block.thinkingSignature) {
          observedNativeThinkingSig = block.thinkingSignature
        }
      } else if (event.type === 'text_end') {
        const block = event.partial.content[event.contentIndex]
        if (block?.type === 'text' && block.textSignature) {
          observedTextSig = block.textSignature
        }
      } else if (event.type === 'toolcall_delta') {
        const block = event.partial.content[event.contentIndex]
        assert.equal(block?.type, 'toolCall')
        assert.equal(block.id, 'call_trace_1')
        assert.equal(block.name, 'write')
        const rawJson = getStreamingPartialJson(block)
        if (rawJson && rawJson.length > maxStreamingPartialJsonLen) {
          maxStreamingPartialJsonLen = rawJson.length
        }
        if ((block.arguments as Record<string, unknown>).path === 'trace.md') {
          sawLiveParsedPath = true
        }
      } else if (event.type === 'toolcall_end') {
        observedToolEnd = event.toolCall
        assert.equal(getStreamingPartialJson(event.toolCall), undefined)
      }
    }

    const result = await stream.result()
    assert.equal(sawCompactHeader, true)
    assert.equal(result.stopReason, 'toolUse')
    assert.equal(observedNativeThinkingSig, 'sig-think-1')
    assert.equal(observedTextSig, 'sig-text-1')
    assert.equal(maxStreamingPartialJsonLen, toolJson.length)
    assert.equal(sawLiveParsedPath, true)
    assert.deepEqual(observedToolEnd, finalToolCall)

    // Verify leaked <think> was healed into a thinking block and toolCall survived intact.
    const thinkingBlocks = result.content.filter((b) => b.type === 'thinking')
    const textBlocks = result.content.filter((b) => b.type === 'text')
    const toolBlocks = result.content.filter((b) => b.type === 'toolCall')
    assert.equal(thinkingBlocks.length, 2)
    assert.equal(
      thinkingBlocks[0]?.type === 'thinking' && thinkingBlocks[0].thinking,
      'native thought'
    )
    assert.equal(
      thinkingBlocks[0]?.type === 'thinking' && thinkingBlocks[0].thinkingSignature,
      'sig-think-1'
    )
    assert.equal(
      thinkingBlocks[1]?.type === 'thinking' && thinkingBlocks[1].thinking,
      'leaked reasoning'
    )
    assert.equal(textBlocks.length, 1)
    assert.equal(textBlocks[0]?.type === 'text' && textBlocks[0].text, 'visible reply')
    assert.equal(toolBlocks.length, 1)
    assert.deepEqual(toolBlocks[0], finalToolCall)
  }
)

nodeTest(
  'inflateCompactPiNativeSseStream handles 1-byte CRLF splits, partial-less start, and large single frames linearly',
  async () => {
    const startNoPartial = `data: ${JSON.stringify({ type: 'start' })}`
    const textDelta = `data: ${JSON.stringify({ type: 'text_delta', contentIndex: 0, delta: 'hi' })}`
    const largeImageData = 'B'.repeat(1024 * 1024)
    const largeImageEnd = `data: ${JSON.stringify({
      type: 'image_end',
      contentIndex: 1,
      content: { type: 'image', mimeType: 'image/png', data: largeImageData }
    })}`
    const doneFrame = `data: ${JSON.stringify({ type: 'done', reason: 'stop', message: baseAssistant([]) })}`

    const smallPrefix = encoder.encode(`${startNoPartial}\r\n\r\n${textDelta}\r\n\r\n`)
    const largeSuffix = encoder.encode(`${largeImageEnd}\r\n\r\n${doneFrame}\r\n\r\n`)

    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        // Feed the prefix 1 byte at a time so \r, \n, \r, \n each arrive in separate chunks.
        for (let i = 0; i < smallPrefix.length; i += 1) {
          controller.enqueue(smallPrefix.subarray(i, i + 1))
        }
        // Feed the 1 MiB single frame in 16 KiB chunks.
        for (let offset = 0; offset < largeSuffix.length; offset += 16 * 1024) {
          controller.enqueue(largeSuffix.subarray(offset, offset + 16 * 1024))
        }
        controller.close()
      }
    })

    const inflatedText = await new Response(
      inflateCompactPiNativeSseStream(chunked, testModel)
    ).text()
    const events = parseSsePayloads(inflatedText)
    assert.equal(events.length, 4)

    const startEvent = events[0]
    assert.equal(startEvent.type, 'start')
    const startPartial = startEvent.partial as AssistantMessage
    assert.equal(startPartial?.role, 'assistant')
    assert.equal(startPartial?.model, testModel.id)
    assert.deepEqual(startPartial?.content, [])

    const imageEnd = events[2]
    assert.equal(imageEnd.type, 'image_end')
    assert.equal((imageEnd.content as ImageContent)?.data.length, largeImageData.length)
  }
)

nodeTest('withNativeWireProjection reports negotiated compact-v1 state per response', async () => {
  const observed: boolean[] = []
  let callCount = 0
  const mockFetch = (async () => {
    callCount += 1
    const headers: Record<string, string> = { 'content-type': 'text/event-stream' }
    if (callCount === 1) headers[PHI_STREAM_WIRE_HEADER] = PHI_STREAM_WIRE_COMPACT_V1
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(sseDone)
        controller.close()
      }
    })
    return new Response(stream, { status: 200, headers })
  }) as typeof globalThis.fetch

  const wrapped = withNativeWireProjection(mockFetch, testModel, {
    compactWire: true,
    onCompactWireNegotiated: (negotiated) => {
      observed.push(negotiated)
    }
  })

  const wireBody = JSON.stringify({
    modelId: `${testModel.provider}/${testModel.id}`,
    context: { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
    options: {},
    stream: true
  })
  const first = await wrapped('http://127.0.0.1:4321/v1/pi/stream', {
    method: 'POST',
    body: wireBody
  })
  await first.text()
  const second = await wrapped('http://127.0.0.1:4321/v1/pi/stream', {
    method: 'POST',
    body: wireBody
  })
  await second.text()

  assert.deepEqual(observed, [true, false])
})
