import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { gatewayFailurePayload } from '../src/main/agent/engine/in-process/model-gateway'
import {
  boundedGatewayStream,
  DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS,
  GATEWAY_STREAM_LIMITS,
  type GatewayStreamLimits
} from '../src/main/agent/engine/in-process/model-gateway-stream'

const encoder = new TextEncoder()
const identity = { provider: 'fixture', id: 'model', api: 'openai-completions' }
const frame = (event: unknown): Uint8Array => encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
const done = encoder.encode('data: [DONE]\n\n')
function source(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    }
  })
}
async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text()
}

test('fragmented multibyte native thinking/tools/history events remain unchanged', async () => {
  const message = {
    role: 'assistant',
    provider: 'fixture',
    model: 'model',
    api: 'openai-completions',
    content: [
      { type: 'thinking', thinking: '保留签名', thinkingSignature: 'opaque-signature' },
      {
        type: 'toolCall',
        id: 'call-1',
        name: 'inspect',
        arguments: { path: '普通文件.txt' },
        thoughtSignature: 'opaque-tool-signature'
      }
    ]
  }
  const events = [
    { type: 'start', partial: message },
    { type: 'thinking_end', contentIndex: 0, content: '保留签名', partial: message },
    { type: 'toolcall_end', contentIndex: 1, toolCall: message.content[1], partial: message },
    { type: 'done', reason: 'toolUse', message }
  ]
  const bytes = Buffer.concat([...events.map(frame), done])
  const chunks = Array.from(bytes, (_, index) => bytes.subarray(index, index + 1))
  let finished = 0
  const controller = new AbortController()
  const result = await text(
    boundedGatewayStream(source(chunks), controller, identity, () => {
      finished++
    })
  )
  const actual = result
    .trim()
    .split('\n\n')
    .map((part) => part.slice(6))
    .filter((part) => part !== '[DONE]')
    .map((part) => JSON.parse(part) as unknown)
  assert.deepEqual(actual, events)
  assert.equal(finished, 1)
  assert.equal(controller.signal.aborted, false)
})

test('SDK raw provider errors and fallback credits never leave native stream error envelopes', async () => {
  const secret = 'SYNTHETIC_PROVIDER_SECRET'
  const error = {
    role: 'assistant',
    content: [
      { type: 'text', text: 'legitimate partial', textSignature: 'text-signature' },
      {
        type: 'thinking',
        thinking: 'legitimate thinking',
        thinkingSignature: 'thinking-signature'
      },
      {
        type: 'toolCall',
        id: 'partial-tool',
        name: 'inspect',
        arguments: {},
        thoughtSignature: 'tool-signature'
      }
    ],
    errorMessage: `${secret} https://private.invalid/?secret=${secret}`,
    errorClassificationMessage: secret,
    headers: { authorization: secret },
    fallbackCreditHandle: { token: secret },
    providerPayload: { secret },
    errorStatus: 401
  }
  const result = await text(
    boundedGatewayStream(
      source([frame({ type: 'error', reason: 'error', error }), done]),
      new AbortController(),
      identity,
      () => undefined
    )
  )
  assert.doesNotMatch(
    result,
    /SYNTHETIC_PROVIDER_SECRET|private\.invalid|fallbackCreditHandle|headers|providerPayload/
  )
  const event = JSON.parse(result.split('\n')[0].slice(6)) as {
    type: string
    error: {
      errorMessage: string
      errorStatus: number
      provider: string
      providerError?: { kind: string; provider?: string; model?: string; httpStatus?: number }
    }
  }
  assert.equal(event.type, 'error')
  assert.equal(event.error.errorMessage, 'Model request failed')
  assert.equal(event.error.errorStatus, 401)
  assert.equal(event.error.provider, 'fixture')
  assert.deepEqual(event.error.providerError, {
    kind: 'authentication',
    provider: 'fixture',
    model: 'model',
    httpStatus: 401
  })
  assert.match(result, /legitimate partial|text-signature/)
  assert.match(result, /thinking-signature/)
  assert.match(result, /tool-signature/)
})

test('gateway classifies billing, rate limit, context length, and 5xx errors into closed enums before redacting text', async () => {
  const cases = [
    {
      name: 'billing 402',
      error: {
        errorMessage: '402 Insufficient Balance (sk-secret123456789)',
        errorStatus: 402
      },
      expectedKind: 'billing',
      expectedStatus: 402
    },
    {
      name: 'billing disguised as 400',
      error: {
        errorMessage: 'Your credit balance is too low to access this API',
        errorStatus: 400
      },
      expectedKind: 'billing',
      expectedStatus: 400
    },
    {
      name: 'rate limit 429',
      error: {
        errorMessage: '429 Too Many Requests org-secret-123',
        errorStatus: 429
      },
      expectedKind: 'rate_limit',
      expectedStatus: 429
    },
    {
      name: 'context length 400',
      error: {
        errorMessage: 'This model maximum context length is 128000 tokens',
        errorStatus: 400
      },
      expectedKind: 'context_length',
      expectedStatus: 400
    },
    {
      name: 'upstream 503',
      error: {
        errorMessage: '503 Service Unavailable',
        errorStatus: 503
      },
      expectedKind: 'service_unavailable',
      expectedStatus: 503
    }
  ] as const

  for (const item of cases) {
    const result = await text(
      boundedGatewayStream(
        source([frame({ type: 'error', reason: 'error', error: item.error }), done]),
        new AbortController(),
        { provider: 'deepseek', id: 'deepseek-chat', api: 'openai-completions' },
        () => undefined
      )
    )
    assert.doesNotMatch(result, /sk-secret|org-secret|Insufficient Balance|credit balance|Too Many/)
    const event = JSON.parse(result.split('\n')[0].slice(6)) as {
      error: {
        errorMessage: string
        providerError?: { kind: string; provider?: string; model?: string; httpStatus?: number }
      }
    }
    assert.equal(event.error.errorMessage, 'Model request failed', item.name)
    assert.deepEqual(
      event.error.providerError,
      {
        kind: item.expectedKind,
        provider: 'deepseek',
        model: 'deepseek-chat',
        httpStatus: item.expectedStatus
      },
      item.name
    )
  }
})

test('only the exact trusted Cursor incomplete-stream diagnostic crosses the gateway', async () => {
  const diagnostic = 'Cursor stream ended before turnEnded'
  for (const [api, reason, errorMessage, expected] of [
    ['cursor-agent', 'error', diagnostic, diagnostic],
    ['cursor-agent', 'aborted', diagnostic, 'Model request aborted'],
    ['openai-completions', 'error', diagnostic, 'Model request failed'],
    ['cursor-agent', 'error', `${diagnostic}: SYNTHETIC_PROVIDER_SECRET`, 'Model request failed'],
    ['cursor-agent', 'error', ` ${diagnostic}`, 'Model request failed'],
    [
      'cursor-agent',
      'error',
      'Authorization: Bearer SYNTHETIC_PROVIDER_SECRET',
      'Model request failed'
    ]
  ]) {
    const output = await text(
      boundedGatewayStream(
        source([
          frame({
            type: 'error',
            reason,
            error: {
              errorMessage,
              errorClassificationMessage: 'SYNTHETIC_PROVIDER_SECRET',
              headers: { authorization: 'SYNTHETIC_PROVIDER_SECRET' },
              errorId: 135168
            }
          }),
          done
        ]),
        new AbortController(),
        { ...identity, api: api! },
        () => undefined
      )
    )
    assert.doesNotMatch(output, /SYNTHETIC_PROVIDER_SECRET|errorClassificationMessage|headers/)
    const event = JSON.parse(output.split('\n')[0].slice(6))
    assert.equal(event.error.errorMessage, expected)
    assert.equal(event.error.errorId, 135168)
  }
})

test('continuous draining bounds slow-consumer queues and cancels the upstream producer', async () => {
  let upstream!: ReadableStreamDefaultController<Uint8Array>
  let cancellations = 0
  let finished = 0
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      upstream = controller
    },
    cancel() {
      cancellations++
    }
  })
  const controller = new AbortController()
  const output = boundedGatewayStream(
    input,
    controller,
    identity,
    () => {
      finished++
    },
    { maxEventBytes: 1024, maxQueuedBytes: 400, maxQueuedEvents: 2 }
  )
  for (let index = 0; index < 8; index++)
    upstream.enqueue(frame({ type: 'text_delta', delta: 'x'.repeat(128), contentIndex: index }))
  // No client pull. An active SDK producer must still be consumed and stopped.
  await nextTurn()
  assert.equal(controller.signal.aborted, true)
  assert.equal(cancellations, 1)
  assert.equal(finished, 1)
  await assert.rejects(text(output), /Model stream stopped/)
})

test('client cancellation aborts the producer once while another stream remains usable', async () => {
  let cancellations = 0
  let finished = 0
  const controller = new AbortController()
  const output = boundedGatewayStream(
    new ReadableStream({
      cancel() {
        cancellations++
      }
    }),
    controller,
    identity,
    () => {
      finished++
    }
  )
  const reader = output.getReader()
  const pending = reader.read()
  await reader.cancel()
  assert.equal((await pending).done, true)
  assert.equal(controller.signal.aborted, true)
  assert.equal(cancellations, 1)
  assert.equal(finished, 1)
  const otherController = new AbortController()
  await text(
    boundedGatewayStream(
      source([frame({ type: 'done', reason: 'stop', message: {} }), done]),
      otherController,
      identity,
      () => undefined
    )
  )
  assert.equal(otherController.signal.aborted, false)
})

test('individual event limits reject oversized snapshots but accept coalesced bounded frames', async () => {
  const limits = { maxEventBytes: 128, maxQueuedBytes: 4096, maxQueuedEvents: 64 }
  const controller = new AbortController()
  await assert.rejects(
    text(
      boundedGatewayStream(
        source([frame({ type: 'text_delta', delta: 'x'.repeat(1024) })]),
        controller,
        identity,
        () => undefined,
        limits
      )
    ),
    /Model stream stopped/
  )
  assert.equal(controller.signal.aborted, true)
  const batch = Buffer.concat([
    ...Array.from({ length: 8 }, () => frame({ type: 'text_start' })),
    frame({ type: 'done', reason: 'stop', message: {} }),
    done
  ])
  assert.ok(batch.byteLength > limits.maxEventBytes)
  const normal = new AbortController()
  const result = await text(
    boundedGatewayStream(source([batch]), normal, identity, () => undefined, limits)
  )
  assert.match(result, /\[DONE\]/)
  assert.equal(normal.signal.aborted, false)
})

test('half-streams and malformed terminal sequencing fail instead of reporting completion', async () => {
  for (const chunks of [
    [frame({ type: 'start', partial: {} })],
    [done],
    [frame({ type: 'done', reason: 'stop', message: {} }), frame({ type: 'text_start' }), done],
    [encoder.encode('data: {"type":"text_delta"')]
  ]) {
    const controller = new AbortController()
    await assert.rejects(
      text(boundedGatewayStream(source(chunks), controller, identity, () => undefined)),
      /Model stream stopped/
    )
    assert.equal(controller.signal.aborted, true)
  }
})

async function abortedByBurst(limits?: GatewayStreamLimits): Promise<boolean> {
  const input = new ReadableStream<Uint8Array>({
    start(upstream) {
      // The model is still streaming, so the source stays open.
      for (let index = 0; index < 3000; index++)
        upstream.enqueue(frame({ type: 'text_delta', delta: 'x', contentIndex: index }))
    }
  })
  const controller = new AbortController()
  const output = boundedGatewayStream(input, controller, identity, () => undefined, limits)
  // The tunnel reads nothing while the model bursts out far more than a few hundred events.
  await new Promise((resolve) => setTimeout(resolve, 50))
  const aborted = controller.signal.aborted
  if (!aborted) await output.cancel()
  return aborted
}

test('a long reply outrunning a slow tunnel stays in the byte-bounded queue', async () => {
  assert.equal(await abortedByBurst(), false)
})

test('the former 256 event limit is what cut such a reply off', async () => {
  assert.equal(await abortedByBurst({ ...GATEWAY_STREAM_LIMITS, maxQueuedEvents: 256 }), true)
})

test('stalled upstream stream aborts cleanly after idleTimeoutMs before first chunk and mid-stream', async () => {
  assert.ok(
    DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS >= 180_000,
    'default idle timeout must be high enough for long reasoning turns'
  )
  assert.deepEqual(Object.keys(GATEWAY_STREAM_LIMITS).sort(), [
    'maxEventBytes',
    'maxQueuedBytes',
    'maxQueuedEvents'
  ])

  // 1. Stall before first chunk
  let cancellations = 0
  let finished = 0
  const stalledBeforeFirst = new ReadableStream<Uint8Array>({
    cancel() {
      cancellations++
    }
  })
  const firstController = new AbortController()
  const firstOutput = boundedGatewayStream(
    stalledBeforeFirst,
    firstController,
    identity,
    () => {
      finished++
    },
    { ...GATEWAY_STREAM_LIMITS, idleTimeoutMs: 40 }
  )
  await assert.rejects(text(firstOutput), /Model stream idle timeout/)
  assert.equal(firstController.signal.aborted, true)
  assert.equal(cancellations, 1)
  assert.equal(finished, 1)

  // 2. Stall mid-stream after an initial chunk
  let midCancellations = 0
  let midFinished = 0
  const stalledMidStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(frame({ type: 'start', partial: {} }))
    },
    cancel() {
      midCancellations++
    }
  })
  const midController = new AbortController()
  const midOutput = boundedGatewayStream(
    stalledMidStream,
    midController,
    identity,
    () => {
      midFinished++
    },
    { ...GATEWAY_STREAM_LIMITS, idleTimeoutMs: 40 }
  )
  await assert.rejects(text(midOutput), /Model stream idle timeout/)
  assert.equal(midController.signal.aborted, true)
  assert.equal(midCancellations, 1)
  assert.equal(midFinished, 1)
})

test('healthy slow streams reset the idle timer per non-empty chunk while empty chunks cannot defeat stall detection', async () => {
  // 1. Healthy slow stream: 4 chunks x 25ms = 100ms total > 60ms idleTimeoutMs
  let finished = 0
  const slowHealthy = new ReadableStream<Uint8Array>({
    async start(controller) {
      const payloads = [
        frame({ type: 'start', partial: {} }),
        frame({ type: 'text_delta', delta: 'hello' }),
        frame({ type: 'done', reason: 'stop', message: {} }),
        done
      ]
      for (const chunk of payloads) {
        await new Promise((resolve) => setTimeout(resolve, 25))
        controller.enqueue(chunk)
      }
      controller.close()
    }
  })
  const healthyController = new AbortController()
  const result = await text(
    boundedGatewayStream(
      slowHealthy,
      healthyController,
      identity,
      () => {
        finished++
      },
      { ...GATEWAY_STREAM_LIMITS, idleTimeoutMs: 60 }
    )
  )
  assert.match(result, /\[DONE\]/)
  assert.equal(healthyController.signal.aborted, false)
  assert.equal(finished, 1)

  // 2. Stream emitting only zero-byte chunks still times out
  let emptyTimer: ReturnType<typeof setInterval> | undefined
  const emptyChunks = new ReadableStream<Uint8Array>({
    start(controller) {
      emptyTimer = setInterval(() => {
        controller.enqueue(new Uint8Array(0))
      }, 10)
    },
    cancel() {
      if (emptyTimer) clearInterval(emptyTimer)
    }
  })
  const emptyController = new AbortController()
  await assert.rejects(
    text(
      boundedGatewayStream(emptyChunks, emptyController, identity, () => undefined, {
        ...GATEWAY_STREAM_LIMITS,
        idleTimeoutMs: 45
      })
    ),
    /Model stream idle timeout/
  )
  if (emptyTimer) clearInterval(emptyTimer)
  assert.equal(emptyController.signal.aborted, true)
})

test('canceling or aborting a stream clears its idle timer cleanly without double teardown', async () => {
  let finished = 0
  const controller = new AbortController()
  const output = boundedGatewayStream(
    new ReadableStream<Uint8Array>({}),
    controller,
    identity,
    () => {
      finished++
    },
    { ...GATEWAY_STREAM_LIMITS, idleTimeoutMs: 30 }
  )
  await output.cancel()
  // Wait past the original idle timeout window to verify timer was cleared and teardown ran once
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(controller.signal.aborted, true)
  assert.equal(finished, 1)
})

test('compact delta coalescing absorbs slow-consumer bursts without merging across types or indices', async () => {
  const deltaCount = 20_000
  const expectedToolJson = Array.from({ length: deltaCount }, (_, i) => String(i % 10)).join('')
  let finished = 0
  const input = new ReadableStream<Uint8Array>({
    start(upstream) {
      upstream.enqueue(frame({ type: 'start', partial: { role: 'assistant', content: [] } }))
      upstream.enqueue(frame({ type: 'text_delta', contentIndex: 0, delta: 'a' }))
      upstream.enqueue(frame({ type: 'text_delta', contentIndex: 0, delta: 'b' }))
      upstream.enqueue(frame({ type: 'thinking_delta', contentIndex: 0, delta: 't1' }))
      upstream.enqueue(frame({ type: 'thinking_delta', contentIndex: 0, delta: 't2' }))
      upstream.enqueue(frame({ type: 'text_delta', contentIndex: 1, delta: 'c' }))
      upstream.enqueue(frame({ type: 'text_delta', contentIndex: 1, delta: 'd' }))
      for (let i = 0; i < deltaCount; i++) {
        upstream.enqueue(frame({ type: 'toolcall_delta', contentIndex: 2, delta: String(i % 10) }))
      }
      upstream.enqueue(frame({ type: 'text_delta', contentIndex: 0, delta: 'z' }))
      upstream.enqueue(
        frame({ type: 'done', reason: 'stop', message: { role: 'assistant', content: [] } })
      )
      upstream.enqueue(done)
      upstream.close()
    }
  })

  const controller = new AbortController()
  const output = boundedGatewayStream(
    input,
    controller,
    identity,
    () => {
      finished++
    },
    { maxEventBytes: 64 * 1024 * 1024, maxQueuedBytes: 64 * 1024 * 1024, maxQueuedEvents: 64 },
    undefined,
    { coalesceCompactDeltas: true }
  )

  // Hold off reading so all 20,000+ frames drain under backpressure into the 64-event queue.
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(controller.signal.aborted, false)

  const body = await text(output)
  assert.equal(controller.signal.aborted, false)
  assert.equal(finished, 1)

  const events = body
    .trim()
    .split('\n\n')
    .map((part) => part.slice(6))
    .filter((part) => part !== '[DONE]')
    .map((part) => JSON.parse(part) as Record<string, unknown>)

  // All adjacent same-type + same-index deltas coalesced cleanly in exact order.
  assert.equal(events.length, 7)
  assert.deepEqual(events[1], { type: 'text_delta', contentIndex: 0, delta: 'ab' })
  assert.deepEqual(events[2], { type: 'thinking_delta', contentIndex: 0, delta: 't1t2' })
  assert.deepEqual(events[3], { type: 'text_delta', contentIndex: 1, delta: 'cd' })
  assert.deepEqual(events[4], {
    type: 'toolcall_delta',
    contentIndex: 2,
    delta: expectedToolJson
  })
  assert.deepEqual(events[5], { type: 'text_delta', contentIndex: 0, delta: 'z' })
  assert.equal(events[6].type, 'done')
})

test('gatewayFailurePayload preserves 403 Model request unavailable contract while classifying other statuses', () => {
  assert.deepEqual(gatewayFailurePayload(403), {
    type: 'configuration_error',
    message: 'Model request unavailable'
  })
  assert.equal(gatewayFailurePayload(402).type, 'billing_error')
  assert.equal(gatewayFailurePayload(429).type, 'rate_limit_error')
  assert.equal(gatewayFailurePayload(401).type, 'authentication_error')
  assert.equal(gatewayFailurePayload(413).type, 'context_length_error')
  assert.equal(gatewayFailurePayload(503).type, 'service_unavailable_error')
})

test('gateway classifies top-level GatewayFailureFrame errorMessage when error object is absent', async () => {
  const result = await text(
    boundedGatewayStream(
      source([
        frame({
          type: 'error',
          reason: 'error',
          errorMessage: '402 Insufficient Balance sk-top-secret-123456'
        }),
        done
      ]),
      new AbortController(),
      { provider: 'deepseek', id: 'deepseek-chat', api: 'openai-completions' },
      () => undefined
    )
  )
  assert.doesNotMatch(result, /sk-top-secret-123456/)
  const wireEvent = JSON.parse(result.split('\n')[0].slice(6)) as {
    error: { errorMessage: string; providerError?: { kind: string; provider?: string } }
  }
  assert.equal(wireEvent.error.errorMessage, 'Model request failed')
  assert.equal(wireEvent.error.providerError?.kind, 'billing')
  assert.equal(wireEvent.error.providerError?.provider, 'deepseek')
})

test('safeAssistant sanitizes untrusted providerError even without errorMessage and enriches partial providerError', async () => {
  const result = await text(
    boundedGatewayStream(
      source([
        frame({
          type: 'start',
          partial: {
            providerError: {
              kind: 'billing',
              provider: 'leaked secret with spaces sk-secret-99999999',
              extra: 'smuggled-payload'
            }
          }
        }),
        frame({
          type: 'done',
          reason: 'stop',
          message: {
            errorMessage: '402 Insufficient balance',
            errorStatus: 402,
            providerError: { kind: 'billing' }
          }
        }),
        done
      ]),
      new AbortController(),
      { provider: 'deepseek', id: 'deepseek-chat', api: 'openai-completions' },
      () => undefined
    )
  )
  assert.doesNotMatch(result, /smuggled-payload|sk-secret-99999999|leaked secret/)
  const frames = result
    .trim()
    .split('\n\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>)
  const startPartial = frames[0].partial as { providerError?: Record<string, unknown> }
  assert.deepEqual(startPartial.providerError, { kind: 'billing' })
  const doneMessage = frames[1].message as { providerError?: Record<string, unknown> }
  assert.deepEqual(doneMessage.providerError, {
    kind: 'billing',
    provider: 'deepseek',
    model: 'deepseek-chat',
    httpStatus: 402
  })
})

test('safeAssistant strips forged non-integer errorStatus and safeErrorEvent preserves top-level providerError', async () => {
  const result = await text(
    boundedGatewayStream(
      source([
        frame({
          type: 'start',
          partial: {
            errorStatus: 'forged-secret-sk-123456789'
          }
        }),
        frame({
          type: 'error',
          reason: 'error',
          providerError: { kind: 'billing', provider: 'deepseek', httpStatus: 402 }
        }),
        done
      ]),
      new AbortController(),
      { provider: 'deepseek', id: 'deepseek-chat', api: 'openai-completions' },
      () => undefined
    )
  )
  assert.doesNotMatch(result, /forged-secret-sk-123456789/)
  const frames = result
    .trim()
    .split('\n\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>)
  const startPartial = frames[0].partial as Record<string, unknown>
  assert.equal(startPartial.errorStatus, undefined)
  const errorPayload = frames[1].error as { providerError?: Record<string, unknown> }
  assert.deepEqual(errorPayload.providerError, {
    kind: 'billing',
    provider: 'deepseek',
    model: 'deepseek-chat',
    httpStatus: 402
  })
})
