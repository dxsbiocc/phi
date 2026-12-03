import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import { ModelProxyReconnectController } from '../src/kernel/model-access/reconnect'

const BUN_CHILD_TEST_ENV = 'PHI_CURSOR_STREAM_RECONNECT_BUN_TEST'
const bunRuntime = 'Bun' in globalThis
const selectedBunTest = bunRuntime ? process.env[BUN_CHILD_TEST_ENV] : undefined

function it(name: string, body: (context: TestContext) => void | Promise<void>): void {
  if (bunRuntime) {
    if (!selectedBunTest || selectedBunTest === name) test(name, body)
    return
  }
  test(name, () => {
    execFileSync(
      resolveBunExecutable(),
      ['test', '--timeout', '60000', fileURLToPath(import.meta.url), '--test-name-pattern', name],
      {
        cwd: resolve('.'),
        env: { ...process.env, [BUN_CHILD_TEST_ENV]: name },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
  })
}

const reconnectModule = bunRuntime
  ? await import('../src/main/agent/engine/in-process/cursor-stream-reconnect')
  : undefined
const { isCursorPreResponseConnectionError, wrapStreamFnWithCursorReconnect } =
  reconnectModule ??
  ({} as typeof import('../src/main/agent/engine/in-process/cursor-stream-reconnect'))

type StreamFn = Parameters<typeof wrapStreamFnWithCursorReconnect>[0]
type StreamModel = Parameters<StreamFn>[0]
type StreamContext = Parameters<StreamFn>[1]
type StreamResult = Awaited<ReturnType<StreamFn>>

function cursorModel(baseUrl = 'http://127.0.0.1:40789'): StreamModel {
  return {
    provider: 'cursor',
    id: 'grok-4.6-fast',
    name: 'Grok 4.6 Fast',
    api: 'cursor-agent',
    baseUrl,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192
  } as unknown as StreamModel
}

function nonCursorModel(): StreamModel {
  return {
    provider: 'anthropic',
    id: 'claude-sonnet-4-5',
    name: 'Claude Sonnet 4.5',
    api: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:40000',
    reasoning: true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_192
  } as unknown as StreamModel
}

const dummyContext = {
  messages: [{ role: 'user', content: 'hello', timestamp: 1 }]
} as unknown as StreamContext

function assistantMessage(
  overrides: Partial<{
    stopReason: 'stop' | 'error' | 'aborted' | 'toolUse'
    errorMessage: string
    text: string
  }> = {}
): Record<string, unknown> {
  return {
    role: 'assistant',
    api: 'cursor-agent',
    provider: 'cursor',
    model: 'grok-4.6-fast',
    content: overrides.text ? [{ type: 'text', text: overrides.text }] : [],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: overrides.stopReason ?? 'stop',
    ...(overrides.errorMessage !== undefined ? { errorMessage: overrides.errorMessage } : {}),
    timestamp: Date.now()
  }
}

function fakeInnerStream(events: readonly Record<string, unknown>[]): StreamResult {
  let finalMessage: unknown
  for (const event of events) {
    if (event.type === 'done') finalMessage = event.message
    if (event.type === 'error') finalMessage = event.error
  }
  return {
    hasPendingLocalWork: false,
    localWorkSettledAt: 0,
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event
      }
    },
    result: async () => finalMessage
  } as unknown as StreamResult
}

async function collectEvents(stream: StreamResult): Promise<Array<{ type: string }>> {
  const events: Array<{ type: string }> = []
  for await (const event of stream) {
    events.push(event as { type: string })
  }
  return events
}

it('passes non-cursor models straight through without waiting or wrapping', async () => {
  let waitCalls = 0
  const sentinel = fakeInnerStream([{ type: 'done', reason: 'stop', message: assistantMessage() }])
  const upstream: StreamFn = () => sentinel
  const wrapped = wrapStreamFnWithCursorReconnect(upstream, {
    cursorBaseUrl: () => 'http://127.0.0.1:50000',
    waitUntilReady: async () => {
      waitCalls += 1
    }
  })

  const returned = await wrapped(nonCursorModel(), dummyContext)
  assert.equal(returned, sentinel)
  assert.equal(waitCalls, 0)
})

it('waits for waitUntilReady when detached, then connects to the new cursorBaseUrl', async () => {
  const controller = new ModelProxyReconnectController()
  let currentCursorUrl: string | undefined = 'http://127.0.0.1:40789'
  controller.controllerAttached()
  controller.configured('http://127.0.0.1:40780/v1/pi/stream', 'a'.repeat(32))
  // Simulate SSH disconnect before the Cursor request starts.
  controller.controllerDetached()

  const seenBaseUrls: Array<string | undefined> = []
  const upstream: StreamFn = (model) => {
    seenBaseUrls.push(model.baseUrl)
    const msg = assistantMessage({ text: 'ok' })
    return fakeInnerStream([
      { type: 'start', partial: assistantMessage() },
      { type: 'text_delta', contentIndex: 0, delta: 'ok', partial: msg },
      { type: 'done', reason: 'stop', message: msg }
    ])
  }

  const wrapped = wrapStreamFnWithCursorReconnect(upstream, {
    cursorBaseUrl: () => currentCursorUrl,
    waitUntilReady: (signal) => controller.waitUntilReady(signal)
  })

  const stream = await wrapped(cursorModel('http://127.0.0.1:40789'), dummyContext)
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(seenBaseUrls, [])

  // Desktop reconnects on a new reverse-forwarded port.
  currentCursorUrl = 'http://127.0.0.1:51234'
  controller.controllerAttached()
  controller.configured('http://127.0.0.1:51230/v1/pi/stream', 'b'.repeat(32))

  const events = await collectEvents(stream)
  const finalResult = await stream.result()
  assert.deepEqual(seenBaseUrls, ['http://127.0.0.1:51234'])
  assert.deepEqual(
    events.map((e) => e.type),
    ['start', 'text_delta', 'done']
  )
  assert.equal(finalResult.stopReason, 'stop')
})

it('retries when upstream emits pre-response ECONNREFUSED error event and picks up new cursorBaseUrl', async () => {
  const listeners = new Set<() => void>()
  const controller = new ModelProxyReconnectController({
    onStateChanged: () => {
      for (const l of listeners) l()
    }
  })
  let currentCursorUrl = 'http://127.0.0.1:40789'
  controller.controllerAttached()
  controller.configured('http://127.0.0.1:40780/v1/pi/stream', 'a'.repeat(32))

  const seenBaseUrls: Array<string | undefined> = []
  const upstream: StreamFn = (model) => {
    seenBaseUrls.push(model.baseUrl)
    if (seenBaseUrls.length === 1) {
      // Simulate tunnel drop happening right as the first attempt fails.
      controller.controllerDetached()
      setTimeout(() => {
        currentCursorUrl = 'http://127.0.0.1:52001'
        controller.controllerAttached()
        controller.configured('http://127.0.0.1:52000/v1/pi/stream', 'b'.repeat(32))
      }, 15)
      return fakeInnerStream([
        { type: 'start', partial: assistantMessage() },
        {
          type: 'error',
          reason: 'error',
          error: assistantMessage({
            stopReason: 'error',
            errorMessage: 'connect ECONNREFUSED 127.0.0.1:40789'
          })
        }
      ])
    }
    const msg = assistantMessage({ text: 'recovered' })
    return fakeInnerStream([
      { type: 'start', partial: assistantMessage() },
      { type: 'text_delta', contentIndex: 0, delta: 'recovered', partial: msg },
      { type: 'done', reason: 'stop', message: msg }
    ])
  }

  const wrapped = wrapStreamFnWithCursorReconnect(
    upstream,
    {
      cursorBaseUrl: () => currentCursorUrl,
      waitUntilReady: (signal) => controller.waitUntilReady(signal),
      onChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    },
    { retryDelaysMs: [10, 20] }
  )

  const stream = await wrapped(cursorModel('http://127.0.0.1:40789'), dummyContext)
  const events = await collectEvents(stream)
  const finalResult = await stream.result()
  assert.deepEqual(seenBaseUrls, ['http://127.0.0.1:40789', 'http://127.0.0.1:52001'])
  assert.deepEqual(
    events.map((e) => e.type),
    ['start', 'text_delta', 'done']
  )
  assert.equal(finalResult.stopReason, 'stop')
})

it('retries when upstream throws ECONNREFUSED before controllerDetached arrives', async () => {
  const listeners = new Set<() => void>()
  const controller = new ModelProxyReconnectController({
    onStateChanged: () => {
      for (const l of listeners) l()
    }
  })
  let currentCursorUrl = 'http://127.0.0.1:40789'
  controller.controllerAttached()
  controller.configured('http://127.0.0.1:40780/v1/pi/stream', 'a'.repeat(32))

  const seenBaseUrls: Array<string | undefined> = []
  const upstream: StreamFn = (model) => {
    seenBaseUrls.push(model.baseUrl)
    if (seenBaseUrls.length === 1) {
      // Simulate race: TCP fails before SSH notices disconnect.
      setTimeout(() => {
        controller.controllerDetached()
        setTimeout(() => {
          currentCursorUrl = 'http://127.0.0.1:53001'
          controller.controllerAttached()
          controller.configured('http://127.0.0.1:53000/v1/pi/stream', 'c'.repeat(32))
        }, 15)
      }, 15)
      const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:40789'), {
        code: 'ECONNREFUSED'
      })
      throw err
    }
    const msg = assistantMessage({ text: 'after-throw' })
    return fakeInnerStream([
      { type: 'start', partial: assistantMessage() },
      { type: 'text_delta', contentIndex: 0, delta: 'after-throw', partial: msg },
      { type: 'done', reason: 'stop', message: msg }
    ])
  }

  const wrapped = wrapStreamFnWithCursorReconnect(
    upstream,
    {
      cursorBaseUrl: () => currentCursorUrl,
      waitUntilReady: (signal) => controller.waitUntilReady(signal),
      onChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    },
    { retryDelaysMs: [100, 100] }
  )

  const stream = await wrapped(cursorModel('http://127.0.0.1:40789'), dummyContext)
  const events = await collectEvents(stream)
  assert.deepEqual(seenBaseUrls, ['http://127.0.0.1:40789', 'http://127.0.0.1:53001'])
  assert.deepEqual(
    events.map((e) => e.type),
    ['start', 'text_delta', 'done']
  )
})

it('does not retry after text_delta or toolcall_start has been emitted', async () => {
  for (const substantiveEvent of [
    { type: 'text_delta', contentIndex: 0, delta: 'partial', partial: assistantMessage() },
    { type: 'toolcall_start', contentIndex: 0, partial: assistantMessage() }
  ]) {
    let calls = 0
    const upstream: StreamFn = () => {
      calls += 1
      return fakeInnerStream([
        { type: 'start', partial: assistantMessage() },
        substantiveEvent,
        {
          type: 'error',
          reason: 'error',
          error: assistantMessage({
            stopReason: 'error',
            errorMessage: 'connect ECONNREFUSED 127.0.0.1:40789'
          })
        }
      ])
    }

    const wrapped = wrapStreamFnWithCursorReconnect(
      upstream,
      { cursorBaseUrl: () => 'http://127.0.0.1:40789' },
      { retryDelaysMs: [5] }
    )
    const stream = await wrapped(cursorModel(), dummyContext)
    const events = await collectEvents(stream)
    const finalResult = await stream.result()
    assert.equal(calls, 1)
    assert.deepEqual(
      events.map((e) => e.type),
      ['start', substantiveEvent.type, 'error']
    )
    assert.equal(finalResult.stopReason, 'error')
  }
})

it('does not retry on HTTP 401/429/500 errors or when AbortSignal is aborted', async () => {
  for (const errorMessage of [
    'HTTP 401 Unauthorized',
    'Request failed with status 429 Too Many Requests',
    'HTTP/2 500 Internal Server Error'
  ]) {
    let calls = 0
    const upstream: StreamFn = () => {
      calls += 1
      return fakeInnerStream([
        { type: 'start', partial: assistantMessage() },
        {
          type: 'error',
          reason: 'error',
          error: assistantMessage({ stopReason: 'error', errorMessage })
        }
      ])
    }
    const wrapped = wrapStreamFnWithCursorReconnect(
      upstream,
      { cursorBaseUrl: () => 'http://127.0.0.1:40789' },
      { retryDelaysMs: [5] }
    )
    const stream = await wrapped(cursorModel(), dummyContext)
    const events = await collectEvents(stream)
    assert.equal(calls, 1, `should not retry on: ${errorMessage}`)
    assert.equal(events.at(-1)?.type, 'error')
  }

  // Aborted signal during waitUntilReady must reject immediately without invoking upstream.
  const controller = new ModelProxyReconnectController()
  const abortController = new AbortController()
  let abortedUpstreamCalls = 0
  const wrappedAborted = wrapStreamFnWithCursorReconnect(
    () => {
      abortedUpstreamCalls += 1
      return fakeInnerStream([])
    },
    {
      cursorBaseUrl: () => 'http://127.0.0.1:40789',
      waitUntilReady: (signal) => controller.waitUntilReady(signal)
    },
    { retryDelaysMs: [5] }
  )
  const stream = await wrappedAborted(cursorModel(), dummyContext, {
    signal: abortController.signal
  })
  abortController.abort(new Error('user cancelled'))
  await assert.rejects(collectEvents(stream), /user cancelled/)
  assert.equal(abortedUpstreamCalls, 0)

  // Classifier sanity check
  assert.equal(
    isCursorPreResponseConnectionError({ errorMessage: 'connect ECONNREFUSED 127.0.0.1:40789' }),
    true
  )
  assert.equal(isCursorPreResponseConnectionError({ errorMessage: 'HTTP 401 Unauthorized' }), false)
  assert.equal(isCursorPreResponseConnectionError({ errorMessage: 'status 429' }), false)
  assert.equal(isCursorPreResponseConnectionError({ errorMessage: 'HTTP 500' }), false)
  assert.equal(
    isCursorPreResponseConnectionError({ stopReason: 'aborted', errorMessage: 'ECONNREFUSED' }),
    false
  )
})
