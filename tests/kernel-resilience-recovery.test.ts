import assert from 'node:assert/strict'
import test from 'node:test'

import {
  isPreResponseConnectionFailure,
  ModelProxyReconnectController
} from '../src/kernel/model-access/reconnect'
import { ModelConnectionLostError } from '../src/kernel/model-access/errors'
import { KernelClientError } from '../src/main/agent/engine/kernel-client'
import { RemoteKernelError } from '../src/main/agent/engine/kernel-client/remote/types'
import {
  KernelExecutionHost,
  type KernelExecutionHostOptions
} from '../src/main/agent/engine/kernel-execution-host'
import { KernelEngineError } from '../src/main/agent/engine/kernel-session-support'

type CloseListener = () => void
type EventListener = (event: unknown) => void

interface FakeHostClient {
  readonly id: string
  subscribe(afterSeq?: number): Promise<unknown>
  onEvent(listener: EventListener): () => void
  onClose(listener: CloseListener): () => void
  emitEvent(event: unknown): void
  triggerClose(): void
}

function createFakeClient(id: string): FakeHostClient {
  const closeListeners = new Set<CloseListener>()
  const eventListeners = new Set<EventListener>()
  return {
    id,
    subscribe: async () => undefined,
    onEvent: (listener: EventListener) => {
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    },
    onClose: (listener: CloseListener) => {
      closeListeners.add(listener)
      return () => closeListeners.delete(listener)
    },
    emitEvent: (event: unknown) => {
      for (const listener of [...eventListeners]) listener(event)
    },
    triggerClose: () => {
      for (const listener of [...closeListeners]) listener()
    }
  }
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

function createHostHarness(
  launchHandler: (attempt: number, signal: AbortSignal) => Promise<FakeHostClient>,
  options?: KernelExecutionHostOptions
): {
  host: KernelExecutionHost
  reopened: FakeHostClient[]
  interrupted: Error[]
  setHasLiveSessions: (value: boolean) => void
  launchCount: () => number
} {
  let liveSessions = true
  let launches = 0
  const reopened: FakeHostClient[] = []
  const interrupted: Error[] = []

  const factory = {
    configureClient: () => () => undefined,
    hostCapabilityNames: () => [],
    assertConnectionIdentity: () => undefined,
    bindHostHandler: () => () => undefined,
    hasLiveSessions: () => liveSessions,
    interruptHost: (_key: string, error: Error) => {
      interrupted.push(error)
    },
    projectEvent: () => undefined,
    reopenHostSessions: async (_host: unknown, target: FakeHostClient) => {
      reopened.push(target)
    }
  }

  const launcher = async (
    _params: unknown,
    _context: unknown,
    signal: AbortSignal
  ): Promise<unknown> => {
    launches += 1
    const client = await launchHandler(launches, signal)
    return {
      client,
      greeting: { kernelInstanceId: 'kernel-1' },
      close: async () => undefined
    }
  }

  const host = new KernelExecutionHost(
    'ssh:test-host',
    factory as never,
    launcher as never,
    options
  )

  return {
    host,
    reopened,
    interrupted,
    setHasLiveSessions: (value: boolean) => {
      liveSessions = value
    },
    launchCount: () => launches
  }
}

test('KernelExecutionHost recovers on 2nd attempt after transient disconnect with backoff', async () => {
  const sleeps: number[] = []
  const clients = [createFakeClient('c1'), createFakeClient('c2')]
  const harness = createHostHarness(
    async (attempt) => {
      if (attempt === 1) return clients[0]
      if (attempt === 2) throw new Error('transient SSH connection reset')
      return clients[1]
    },
    {
      reconnectMaxAttempts: 3,
      reconnectBackoffMs: [500, 1_500],
      sleep: async (ms) => {
        sleeps.push(ms)
      }
    }
  )

  const initial = await harness.host.client({} as never, new AbortController().signal)
  assert.equal(initial, clients[0])

  clients[0].triggerClose()
  await flushMicrotasks()

  assert.deepEqual(sleeps, [500])
  assert.equal(harness.launchCount(), 3)
  assert.equal(harness.interrupted.length, 0)
  assert.equal(harness.host.currentConnection()?.client, clients[1])
  assert.deepEqual(harness.reopened, [clients[0], clients[1]])
})

test('KernelExecutionHost recovers on 3rd attempt and handles subsequent disconnects cleanly', async () => {
  const sleeps: number[] = []
  const clients = [createFakeClient('c1'), createFakeClient('c2'), createFakeClient('c3')]
  const harness = createHostHarness(
    async (attempt) => {
      if (attempt === 1) return clients[0]
      if (attempt === 2) throw new RemoteKernelError('LAUNCH_FAILED', 'temporary glitch 1')
      if (attempt === 3) throw new RemoteKernelError('REMOTE_COMMAND_FAILED', 'temporary glitch 2')
      if (attempt === 4) return clients[1]
      return clients[2]
    },
    {
      reconnectMaxAttempts: 3,
      reconnectBackoffMs: [500, 1_500],
      sleep: async (ms) => {
        sleeps.push(ms)
      }
    }
  )

  await harness.host.client({} as never, new AbortController().signal)
  clients[0].triggerClose()
  // Duplicate close on the stale client must coalesce / be ignored.
  clients[0].triggerClose()
  await flushMicrotasks()

  assert.deepEqual(sleeps, [500, 1_500])
  assert.equal(harness.interrupted.length, 0)
  assert.equal(harness.host.currentConnection()?.client, clients[1])

  // Recovery flag must have been cleared so a later disconnect recovers again.
  clients[1].triggerClose()
  await flushMicrotasks()
  assert.equal(harness.interrupted.length, 0)
  assert.equal(harness.host.currentConnection()?.client, clients[2])
})

test('KernelExecutionHost fails immediately without retry on non-transient errors', async () => {
  const nonTransientErrors: Error[] = [
    new RemoteKernelError('UNSUPPORTED_PLATFORM', 'unsupported arch'),
    new RemoteKernelError('HELPER_UNAVAILABLE', 'helper missing'),
    new RemoteKernelError('INVALID_MANIFEST', 'bad manifest'),
    new RemoteKernelError('HASH_MISMATCH', 'sha256 mismatch'),
    new RemoteKernelError('PERMISSION_DENIED', 'chmod denied'),
    new RemoteKernelError('INSUFFICIENT_SPACE', 'disk full'),
    new RemoteKernelError('INVALID_ARGUMENT', 'bad arg'),
    new KernelClientError({ code: 'CAPABILITY_UNAVAILABLE', message: 'missing cap' }),
    new KernelClientError({ code: 'INVALID_PARAMS', message: 'invalid params' }),
    new KernelEngineError('VERSION_UNSUPPORTED', 'protocol version unsupported'),
    new KernelClientError({ code: 'NOT_CONTROLLER', message: 'another connection controls' }),
    Object.assign(new Error('auth failed'), { code: 'AUTH_REQUIRED' }),
    Object.assign(new Error('protocol mismatch'), { code: 'PROTOCOL_MISMATCH' }),
    new Error('wrapped', { cause: new RemoteKernelError('UNSUPPORTED_PLATFORM', 'nested') })
  ]

  for (const failure of nonTransientErrors) {
    const sleeps: number[] = []
    const client = createFakeClient('c1')
    const harness = createHostHarness(
      async (attempt) => {
        if (attempt === 1) return client
        throw failure
      },
      {
        reconnectMaxAttempts: 3,
        reconnectBackoffMs: [500, 1_500],
        sleep: async (ms) => {
          sleeps.push(ms)
        }
      }
    )

    await harness.host.client({} as never, new AbortController().signal)
    client.triggerClose()
    await flushMicrotasks()

    assert.deepEqual(sleeps, [], `expected 0 retries for ${failure.message}`)
    assert.equal(harness.launchCount(), 2, `expected 1 reconnect attempt for ${failure.message}`)
    assert.equal(harness.interrupted.length, 1, `expected 1 interruptHost for ${failure.message}`)
    assert.match(
      harness.interrupted[0].message,
      new RegExp(failure.message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    )
  }
})

test('KernelExecutionHost exhausts attempts and invokes interruptHost once with final error', async () => {
  const sleeps: number[] = []
  const client = createFakeClient('c1')
  const harness = createHostHarness(
    async (attempt) => {
      if (attempt === 1) return client
      throw new Error(`reconnect failure #${attempt - 1}`)
    },
    {
      reconnectMaxAttempts: 3,
      reconnectBackoffMs: [500, 1_500],
      sleep: async (ms) => {
        sleeps.push(ms)
      }
    }
  )

  await harness.host.client({} as never, new AbortController().signal)
  client.triggerClose()
  await flushMicrotasks()

  assert.deepEqual(sleeps, [500, 1_500])
  assert.equal(harness.launchCount(), 4) // 1 initial + 3 reconnect attempts
  assert.equal(harness.interrupted.length, 1)
  assert.equal(harness.interrupted[0].message, 'reconnect failure #3')
})

test('KernelExecutionHost closing during backoff aborts sleep immediately without interruptHost', async () => {
  const client = createFakeClient('c1')
  const sleepEntered = Promise.withResolvers<void>()
  let sleepAborted = false

  const harness = createHostHarness(
    async (attempt) => {
      if (attempt === 1) return client
      throw new Error('transient disconnect')
    },
    {
      reconnectMaxAttempts: 3,
      reconnectBackoffMs: [10_000, 20_000],
      sleep: (_ms, signal) =>
        new Promise<void>((resolve, reject) => {
          sleepEntered.resolve()
          const onAbort = (): void => {
            sleepAborted = true
            reject(signal.reason)
          }
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
          void resolve
        })
    }
  )

  await harness.host.client({} as never, new AbortController().signal)
  client.triggerClose()
  await sleepEntered.promise

  await harness.host.close()
  await flushMicrotasks()

  assert.equal(sleepAborted, true)
  assert.equal(harness.launchCount(), 2, 'must not start another connect after close')
  assert.equal(harness.interrupted.length, 0, 'must not invoke interruptHost when stopped')
})

test('KernelExecutionHost default sleep timer unrefs and aborts immediately on host.close()', async () => {
  const client = createFakeClient('c1')
  const reconnectAttempted = Promise.withResolvers<void>()

  const harness = createHostHarness(
    async (attempt) => {
      if (attempt === 1) return client
      reconnectAttempted.resolve()
      throw new Error('transient disconnect')
    },
    {
      reconnectMaxAttempts: 3,
      reconnectBackoffMs: [60_000]
    }
  )

  await harness.host.client({} as never, new AbortController().signal)
  client.triggerClose()
  await reconnectAttempted.promise
  await flushMicrotasks(2)

  const startedAt = Date.now()
  await harness.host.close()
  await flushMicrotasks()

  assert.ok(Date.now() - startedAt < 500, 'close must not wait for 60s default backoff timer')
  assert.equal(harness.launchCount(), 2)
  assert.equal(harness.interrupted.length, 0)
})

test('KernelExecutionHost stops retrying if all live sessions disappear during backoff', async () => {
  const client = createFakeClient('c1')
  const sleepGate = Promise.withResolvers<void>()
  const sleepStarted = Promise.withResolvers<void>()

  const harness = createHostHarness(
    async (attempt) => {
      if (attempt === 1) return client
      throw new Error('transient disconnect')
    },
    {
      reconnectMaxAttempts: 3,
      reconnectBackoffMs: [500, 1_500],
      sleep: async () => {
        sleepStarted.resolve()
        await sleepGate.promise
      }
    }
  )

  await harness.host.client({} as never, new AbortController().signal)
  client.triggerClose()
  await sleepStarted.promise

  // All live sessions are closed while waiting in backoff.
  harness.setHasLiveSessions(false)
  sleepGate.resolve()
  await flushMicrotasks()

  assert.equal(harness.launchCount(), 2, 'must not retry after live sessions disappear')
  assert.equal(harness.interrupted.length, 0)
})

test('KernelExecutionHost does not auto-reconnect when superseded by another controller', async () => {
  const c1 = createFakeClient('c1')
  const c2 = createFakeClient('c2')
  const harness = createHostHarness(async (attempt) => (attempt === 1 ? c1 : c2), {
    reconnectMaxAttempts: 3,
    reconnectBackoffMs: [10, 10]
  })

  await harness.host.client({} as never, new AbortController().signal)
  c1.emitEvent({ kind: 'event', seq: 1, type: 'controller.superseded', payload: { generation: 2 } })
  c1.triggerClose()
  await flushMicrotasks()

  assert.equal(
    harness.launchCount(),
    1,
    'superseded client must not start a takeover ping-pong loop'
  )
  assert.equal(harness.interrupted.length, 1)
  assert.match(harness.interrupted[0].message, /NOT_CONTROLLER/)
})

test('isPreResponseConnectionFailure recognizes expanded transient socket errors and rejects AbortError / HTTP errors', () => {
  const positiveCases: unknown[] = [
    Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
    Object.assign(new Error('broken pipe'), { code: 'EPIPE' }),
    Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('aborted'), { code: 'ECONNABORTED' }),
    Object.assign(new Error('socket'), { code: 'UND_ERR_SOCKET' }),
    Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    Object.assign(new Error('open failed'), { code: 'FailedToOpenSocket' }),
    Object.assign(new Error('refused'), { code: 'ConnectionRefused' }),
    Object.assign(new Error('unreachable'), { code: 'EHOSTUNREACH' }),
    Object.assign(new Error('open failed'), { name: 'FailedToOpenSocket' }),
    Object.assign(new Error('refused'), { name: 'ConnectionRefused' }),
    new Error('The socket connection was closed unexpectedly.'),
    new Error('socket hang up'),
    new TypeError('fetch failed', {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
    }),
    // Depth 4 cause (5th level) should still match.
    new Error('l0', {
      cause: new Error('l1', {
        cause: new Error('l2', {
          cause: new Error('l3', {
            cause: Object.assign(new Error('l4'), { code: 'EPIPE' })
          })
        })
      })
    })
  ]

  for (const error of positiveCases) {
    assert.equal(isPreResponseConnectionFailure(error), true, `expected true for ${String(error)}`)
  }

  const negativeCases: unknown[] = [
    new DOMException('The operation was aborted.', 'AbortError'),
    Object.assign(new Error('Aborted'), { name: 'AbortError' }),
    Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' }),
    Object.assign(new Error('Aborted with socket code'), {
      name: 'AbortError',
      code: 'ECONNRESET'
    }),
    new TypeError('fetch failed', {
      cause: new DOMException('Aborted', 'AbortError')
    }),
    Object.assign(new Error('Upstream connection refused'), { status: 502 }),
    Object.assign(new Error('Upstream connection refused'), { statusCode: 503 }),
    new Error('HTTP 502 Bad Gateway: connection refused'),
    new Error('HTTP 401 Unauthorized'),
    new Error('status 500: socket hang up'),
    new ModelConnectionLostError(),
    // Depth 5 cause (6th level) exceeds max depth of 5.
    new Error('l0', {
      cause: new Error('l1', {
        cause: new Error('l2', {
          cause: new Error('l3', {
            cause: new Error('l4', {
              cause: Object.assign(new Error('l5'), { code: 'EPIPE' })
            })
          })
        })
      })
    }),
    null,
    undefined
  ]

  for (const error of negativeCases) {
    assert.equal(
      isPreResponseConnectionFailure(error),
      false,
      `expected false for ${String(error)}`
    )
  }
})

test('ModelProxyReconnectController retries on expanded pre-response failures when detached, but not on AbortError', async () => {
  const retryableErrors: Error[] = [
    Object.assign(new Error('pipe'), { code: 'EPIPE' }),
    Object.assign(new Error('socket'), { code: 'UND_ERR_SOCKET' }),
    Object.assign(new Error('refused'), { code: 'ConnectionRefused' }),
    new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' })
    })
  ]

  for (const failure of retryableErrors) {
    const calls: Array<{ url: string; auth: string | null }> = []
    const controller = new ModelProxyReconnectController({
      fetch: async (input, init) => {
        calls.push({
          url: String(input),
          auth: new Headers(init?.headers).get('authorization')
        })
        if (calls.length === 1) throw failure
        return new Response('data: ok\n\n')
      }
    })

    controller.controllerAttached()
    controller.configured('http://127.0.0.1:45001/v1/pi/stream', 'a'.repeat(43))
    controller.controllerDetached()

    const pending = controller.fetch('http://127.0.0.1:45001/v1/pi/stream', { method: 'POST' })
    await flushMicrotasks(2)
    controller.controllerAttached()
    controller.configured('http://127.0.0.1:45002/v1/pi/stream', 'b'.repeat(43))

    const response = await pending
    assert.equal(await response.text(), 'data: ok\n\n')
    assert.equal(calls.length, 2)
    assert.equal(calls[1].url, 'http://127.0.0.1:45002/v1/pi/stream')
    assert.equal(calls[1].auth, `Bearer ${'b'.repeat(43)}`)
  }

  // AbortError must reject immediately without waiting for reconnect.
  let abortCalls = 0
  const abortController = new ModelProxyReconnectController({
    fetch: async () => {
      abortCalls += 1
      throw new DOMException('Request aborted', 'AbortError')
    }
  })
  abortController.controllerAttached()
  abortController.configured('http://127.0.0.1:45003/v1/pi/stream', 'c'.repeat(43))
  abortController.controllerDetached()

  await assert.rejects(
    abortController.fetch('http://127.0.0.1:45003/v1/pi/stream'),
    (error) => error instanceof Error && error.name === 'AbortError'
  )
  assert.equal(abortCalls, 1)
})

test('ModelProxyReconnectController mid-stream silent stall triggers streamIdleTimeoutMs and cancels reader', async () => {
  let pulls = 0
  let underlyingCancelled = false
  const encoder = new TextEncoder()

  const controller = new ModelProxyReconnectController({
    streamIdleTimeoutMs: 50,
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(streamController) {
            pulls += 1
            if (pulls === 1) {
              streamController.enqueue(encoder.encode('data: chunk-1\n\n'))
              return
            }
            // Second pull stalls silently forever.
            return new Promise<void>(() => undefined)
          },
          cancel() {
            underlyingCancelled = true
            // Verify cancel rejections on a broken tunnel are ignored safely.
            return Promise.reject(new Error('broken pipe on cancel'))
          }
        })
      )
  })

  controller.controllerAttached()
  controller.configured('http://127.0.0.1:45010/v1/pi/stream', 'd'.repeat(43))

  const response = await controller.fetch('http://127.0.0.1:45010/v1/pi/stream')
  const reader = response.body!.getReader()

  const first = await reader.read()
  assert.equal(first.done, false)
  assert.equal(new TextDecoder().decode(first.value), 'data: chunk-1\n\n')

  await assert.rejects(reader.read(), (error) => error instanceof ModelConnectionLostError)
  assert.equal(underlyingCancelled, true, 'stalled underlying reader must be cancelled')
})

test('ModelProxyReconnectController pre-byte stall retries when detached and errors when attached', async () => {
  let fetchCount = 0
  let firstCancelled = false

  const detachedController = new ModelProxyReconnectController({
    streamIdleTimeoutMs: 40,
    fetch: async () => {
      fetchCount += 1
      if (fetchCount === 1) {
        return new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              return new Promise<void>(() => undefined)
            },
            cancel() {
              firstCancelled = true
            }
          })
        )
      }
      return new Response('data: recovered\n\n')
    }
  })

  detachedController.controllerAttached()
  detachedController.configured('http://127.0.0.1:45020/v1/pi/stream', 'e'.repeat(43))
  const response = await detachedController.fetch('http://127.0.0.1:45020/v1/pi/stream')
  detachedController.controllerDetached()

  const textPromise = response.text()
  await new Promise((resolve) => setTimeout(resolve, 70))
  detachedController.controllerAttached()
  detachedController.configured('http://127.0.0.1:45021/v1/pi/stream', 'f'.repeat(43))

  assert.equal(await textPromise, 'data: recovered\n\n')
  assert.equal(firstCancelled, true)
  assert.equal(fetchCount, 2)

  // When attached, pre-byte stall must not hang or retry — it errors with ModelConnectionLostError.
  let attachedCancelled = false
  const attachedController = new ModelProxyReconnectController({
    streamIdleTimeoutMs: 40,
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            return new Promise<void>(() => undefined)
          },
          cancel() {
            attachedCancelled = true
          }
        })
      )
  })
  attachedController.controllerAttached()
  attachedController.configured('http://127.0.0.1:45022/v1/pi/stream', 'g'.repeat(43))
  const stalled = await attachedController.fetch('http://127.0.0.1:45022/v1/pi/stream')
  await assert.rejects(stalled.text(), (error) => error instanceof ModelConnectionLostError)
  assert.equal(attachedCancelled, true)
})

test('ModelProxyReconnectController active chunks within timeout window reset timer and complete cleanly', async () => {
  const encoder = new TextEncoder()
  const chunks = ['one-', 'two-', 'three-', 'four']

  const controller = new ModelProxyReconnectController({
    streamIdleTimeoutMs: 80,
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(streamController) {
            for (const chunk of chunks) {
              await new Promise((resolve) => setTimeout(resolve, 35))
              streamController.enqueue(encoder.encode(chunk))
            }
            streamController.close()
          }
        })
      )
  })

  controller.controllerAttached()
  controller.configured('http://127.0.0.1:45030/v1/pi/stream', 'h'.repeat(43))

  const response = await controller.fetch('http://127.0.0.1:45030/v1/pi/stream')
  // Total duration (~140ms) exceeds streamIdleTimeoutMs (80ms), but every gap is ~35ms.
  assert.equal(await response.text(), 'one-two-three-four')
})

test('ModelProxyReconnectController ignores 0-byte chunks for sawBytes and stall reset without hanging', async () => {
  const encoder = new TextEncoder()

  // 1. Leading 0-byte chunks followed by real data complete cleanly without hanging.
  const normalController = new ModelProxyReconnectController({
    streamIdleTimeoutMs: 100,
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(streamController) {
            streamController.enqueue(new Uint8Array(0))
            streamController.enqueue(new Uint8Array(0))
            streamController.enqueue(encoder.encode('payload'))
            streamController.enqueue(new Uint8Array(0))
            streamController.close()
          }
        })
      )
  })
  normalController.controllerAttached()
  normalController.configured('http://127.0.0.1:45040/v1/pi/stream', 'i'.repeat(43))
  const normalResponse = await normalController.fetch('http://127.0.0.1:45040/v1/pi/stream')
  assert.equal(await normalResponse.text(), 'payload')

  // 2. 0-byte chunk before connection failure does not count as sawBytes, so retry succeeds.
  let retryAttempts = 0
  const retryController = new ModelProxyReconnectController({
    streamIdleTimeoutMs: 100,
    fetch: async () => {
      retryAttempts += 1
      if (retryAttempts === 1) {
        let pulls = 0
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(streamController) {
              pulls += 1
              if (pulls === 1) {
                streamController.enqueue(new Uint8Array(0))
                return
              }
              streamController.error(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))
            }
          })
        )
      }
      return new Response('retried-after-zero-byte')
    }
  })
  retryController.controllerAttached()
  retryController.configured('http://127.0.0.1:45041/v1/pi/stream', 'j'.repeat(43))
  const retryResponse = await retryController.fetch('http://127.0.0.1:45041/v1/pi/stream')
  retryController.controllerDetached()
  const pendingRetry = retryResponse.text()
  await flushMicrotasks(4)
  retryController.controllerAttached()
  retryController.configured('http://127.0.0.1:45042/v1/pi/stream', 'k'.repeat(43))
  assert.equal(await pendingRetry, 'retried-after-zero-byte')
  assert.equal(retryAttempts, 2)

  // 3. Repeated 0-byte chunks must NOT reset the idle timer and must time out instead of hanging.
  let zeroInterval: ReturnType<typeof setInterval> | undefined
  const zeroStallController = new ModelProxyReconnectController({
    streamIdleTimeoutMs: 60,
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(streamController) {
            zeroInterval = setInterval(() => {
              try {
                streamController.enqueue(new Uint8Array(0))
              } catch {
                if (zeroInterval) clearInterval(zeroInterval)
              }
            }, 15)
            zeroInterval.unref?.()
          },
          cancel() {
            if (zeroInterval) clearInterval(zeroInterval)
          }
        })
      )
  })
  zeroStallController.controllerAttached()
  zeroStallController.configured('http://127.0.0.1:45043/v1/pi/stream', 'l'.repeat(43))
  const zeroStallResponse = await zeroStallController.fetch('http://127.0.0.1:45043/v1/pi/stream')
  await assert.rejects(
    zeroStallResponse.text(),
    (error) => error instanceof ModelConnectionLostError
  )
  if (zeroInterval) clearInterval(zeroInterval)
})

test('ModelProxyReconnectController supports disabling idle timeout with 0 or Infinity', async () => {
  for (const disabledValue of [0, Number.POSITIVE_INFINITY]) {
    const encoder = new TextEncoder()
    const controller = new ModelProxyReconnectController({
      streamIdleTimeoutMs: disabledValue,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(streamController) {
              await new Promise((resolve) => setTimeout(resolve, 40))
              streamController.enqueue(encoder.encode('delayed-ok'))
              streamController.close()
            }
          })
        )
    })
    controller.controllerAttached()
    controller.configured('http://127.0.0.1:45050/v1/pi/stream', 'm'.repeat(43))
    const response = await controller.fetch('http://127.0.0.1:45050/v1/pi/stream')
    assert.equal(await response.text(), 'delayed-ok')
  }
})

test('ModelProxyReconnectController stream cancel and AbortSignal clear idle timer cleanly', async () => {
  let cancelCount = 0
  const controller = new ModelProxyReconnectController({
    streamIdleTimeoutMs: 60_000,
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            return new Promise<void>(() => undefined)
          },
          cancel() {
            cancelCount += 1
          }
        })
      )
  })
  controller.controllerAttached()
  controller.configured('http://127.0.0.1:45060/v1/pi/stream', 'n'.repeat(43))

  // 1. Consumer cancels while read is pending with a 60s timer.
  const first = await controller.fetch('http://127.0.0.1:45060/v1/pi/stream')
  const firstReader = first.body!.getReader()
  const pendingRead = firstReader.read()
  await flushMicrotasks(2)
  await firstReader.cancel('user stopped')
  assert.deepEqual(await pendingRead, { done: true, value: undefined })
  assert.equal(cancelCount, 1)

  // 2. Request AbortSignal aborts while read is pending with a 60s timer.
  const abortController = new AbortController()
  const second = await controller.fetch('http://127.0.0.1:45060/v1/pi/stream', {
    signal: abortController.signal
  })
  const secondReader = second.body!.getReader()
  const abortedRead = secondReader.read()
  await flushMicrotasks(2)
  const abortReason = new DOMException('Request cancelled by caller', 'AbortError')
  abortController.abort(abortReason)
  await assert.rejects(abortedRead, (error) => error === abortReason)
  assert.equal(cancelCount, 2)
})
