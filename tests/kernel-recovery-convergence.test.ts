import assert from 'node:assert/strict'
import test from 'node:test'

import {
  KERNEL_EVENT_CONTROLLER_SUPERSEDED,
  encodeFrame,
  parseFrame,
  type JsonValue,
  type KernelEventFrame,
  type KernelRequestFrame
} from '../src/shared/kernel-protocol'
import {
  KERNEL_RPC_TIMEOUT_REASON,
  KernelClientError,
  KernelProtocolClient,
  type KernelClientTransport
} from '../src/main/agent/engine/kernel-client'
import {
  KernelExecutionHost,
  type KernelExecutionHostOptions
} from '../src/main/agent/engine/kernel-execution-host'
import { KernelRoutedSessionDriver } from '../src/main/agent/engine/kernel-routed-session-driver'
import { KernelSessionFactory } from '../src/main/agent/engine/kernel-session-factory'
import {
  KernelEngineError,
  createSessionBinding,
  type KernelSessionClient,
  type KernelSessionConnection
} from '../src/main/agent/engine/kernel-session-support'
import { SessionRoutingEngine } from '../src/main/agent/engine/session-routing-engine'
import type { PhiSessionCreateParams } from '../src/main/agent/engine/types'
import { legacyEngine, params as routedParams } from './helpers/kernelSessionFactoryFake'

class PairedTransport implements KernelClientTransport {
  peer?: PairedTransport
  closed = false
  private readonly lineListeners = new Set<(line: string) => void>()
  private readonly closeListeners = new Set<() => void>()

  send(line: string): void {
    if (this.closed || !this.peer || this.peer.closed) {
      throw new Error('Transport closed')
    }
    const peer = this.peer
    queueMicrotask(() => {
      if (peer.closed) return
      for (const listener of [...peer.lineListeners]) listener(line)
    })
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
    for (const listener of [...this.closeListeners]) listener()
    this.peer?.close()
  }
}

function createTransportPair(): [PairedTransport, PairedTransport] {
  const client = new PairedTransport()
  const server = new PairedTransport()
  client.peer = server
  server.peer = client
  return [client, server]
}

async function flushTurns(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

function sessionParams(sessionId: string): PhiSessionCreateParams {
  return {
    sessionId,
    cwd: '/project',
    agentDir: '/agent',
    model: { provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1', reasoning: false },
    sessionManager: { kind: 'memory', cwd: '/project' },
    noTools: true,
    enableToolApproval: false,
    resourceOptions: { noSkills: true }
  }
}

function makeFakeHostClient(id: string): {
  readonly id: string
  readonly client: KernelSessionClient
  emitEvent(event: KernelEventFrame): void
  triggerClose(): void
} {
  const eventListeners = new Set<(event: KernelEventFrame) => void>()
  const closeListeners = new Set<() => void>()
  const client: KernelSessionClient = {
    request: async () => ({}),
    subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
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
  return {
    id,
    client,
    emitEvent: (event) => {
      for (const listener of [...eventListeners]) listener(event)
    },
    triggerClose: () => {
      for (const listener of [...closeListeners]) listener()
    }
  }
}

function createDirectHostHarness(
  launch: (
    attempt: number,
    signal: AbortSignal
  ) => Promise<{
    client: KernelSessionClient
    kernelInstanceId: string
    close?: () => Promise<void>
  }>,
  options?: KernelExecutionHostOptions
): {
  host: KernelExecutionHost
  interrupted: Error[]
  reopened: KernelSessionClient[]
  launchCount: () => number
} {
  let launches = 0
  const interrupted: Error[] = []
  const reopened: KernelSessionClient[] = []
  const factory = {
    configureClient: () => () => undefined,
    hostCapabilityNames: () => [],
    assertConnectionIdentity: () => undefined,
    bindHostHandler: () => () => undefined,
    hasLiveSessions: () => true,
    interruptHost: (_key: string, error: Error) => {
      interrupted.push(error)
    },
    projectEvent: () => undefined,
    reopenHostSessions: async (_host: unknown, client: KernelSessionClient) => {
      reopened.push(client)
    }
  }
  const launcher = async (
    _params: PhiSessionCreateParams,
    _context: unknown,
    signal: AbortSignal
  ): Promise<KernelSessionConnection> => {
    launches += 1
    const launched = await launch(launches, signal)
    return {
      client: launched.client,
      greeting: {
        protocol: { major: 1, minor: 3 },
        kernel: { version: 'test', ompVersion: 'test' },
        kernelInstanceId: launched.kernelInstanceId,
        controllerGeneration: launches,
        capabilities: [],
        lastSeq: 0,
        runtime: { home: '/home/test', agentDir: '/agent' }
      },
      close: launched.close ?? (async () => undefined)
    }
  }
  const host = new KernelExecutionHost('local:/agent', factory as never, launcher, options)
  return { host, interrupted, reopened, launchCount: () => launches }
}

test('KernelExecutionHost earlyCompletions handles early arrival, duplicate idempotency, and FIFO capacity bound', async () => {
  const c1 = makeFakeHostClient('c1')
  const { host } = createDirectHostHarness(
    async () => ({ client: c1.client, kernelInstanceId: 'inst-1' }),
    { earlyCompletionLimit: 4 }
  )

  await host.client(sessionParams('s1'), new AbortController().signal)

  // 1. Completion arrives before waitForRun registration; duplicate must be idempotent.
  c1.emitEvent({
    kind: 'event',
    seq: 1,
    type: 'run.completed',
    sessionId: 'ks-1',
    runId: 'run-early',
    payload: { runId: 'run-early', status: 'completed' }
  })
  c1.emitEvent({
    kind: 'event',
    seq: 2,
    type: 'run.completed',
    sessionId: 'ks-1',
    runId: 'run-early',
    payload: { runId: 'run-early', status: 'failed', detail: 'duplicate must not overwrite' }
  })
  assert.equal(host.earlyCompletionCount, 1)
  assert.equal(host.activeWaiterCount, 0)

  const earlyResult = await host.waitForRun('run-early', {
    sessionId: 'ks-1',
    kernelInstanceId: 'inst-1'
  })
  assert.deepEqual(earlyResult, { status: 'completed' })
  assert.equal(host.earlyCompletionCount, 0)
  assert.equal(host.activeWaiterCount, 0)

  // 2. Unbounded historical run.completed events stay strictly capped at earlyCompletionLimit (FIFO).
  for (let i = 1; i <= 20; i += 1) {
    c1.emitEvent({
      kind: 'event',
      seq: 10 + i,
      type: 'run.completed',
      sessionId: 'ks-1',
      runId: `hist-${i}`,
      payload: { runId: `hist-${i}`, status: 'completed' }
    })
  }
  assert.equal(host.earlyCompletionCount, 4, 'earlyCompletions must enforce strict FIFO bound')

  // Most recent 4 are retained (hist-17..hist-20).
  const retained = await host.waitForRun('hist-20', {
    sessionId: 'ks-1',
    kernelInstanceId: 'inst-1'
  })
  assert.deepEqual(retained, { status: 'completed' })
  assert.equal(host.earlyCompletionCount, 3)

  await host.close()
  assert.equal(host.earlyCompletionCount, 0)
  assert.equal(host.activeWaiterCount, 0)
})

test('KernelExecutionHost converges active waiters on close, superseded, recovery exhaustion, and kernelInstanceId change', async () => {
  // 1. host.close()
  {
    const c1 = makeFakeHostClient('c1')
    const { host } = createDirectHostHarness(async () => ({
      client: c1.client,
      kernelInstanceId: 'inst-close'
    }))
    await host.client(sessionParams('s1'), new AbortController().signal)
    const waiting = host.waitForRun('run-close', {
      sessionId: 'ks-1',
      kernelInstanceId: 'inst-close'
    })
    assert.equal(host.activeWaiterCount, 1)

    await host.close()
    const completion = await waiting
    assert.equal(completion.status, 'unknown')
    assert.match(completion.detail ?? '', /closed/i)
    assert.equal(host.activeWaiterCount, 0)
  }

  // 2. controller.superseded (NOT_CONTROLLER)
  {
    const c1 = makeFakeHostClient('c1')
    const { host, interrupted } = createDirectHostHarness(async () => ({
      client: c1.client,
      kernelInstanceId: 'inst-super'
    }))
    await host.client(sessionParams('s1'), new AbortController().signal)
    const waiting = host.waitForRun('run-super', {
      sessionId: 'ks-1',
      kernelInstanceId: 'inst-super'
    })
    assert.equal(host.activeWaiterCount, 1)

    c1.emitEvent({
      kind: 'event',
      seq: 1,
      type: KERNEL_EVENT_CONTROLLER_SUPERSEDED,
      payload: { generation: 2 }
    })
    c1.triggerClose()
    await flushTurns()

    const completion = await waiting
    assert.equal(completion.status, 'unknown')
    assert.match(completion.detail ?? '', /took over/i)
    assert.equal(host.activeWaiterCount, 0)
    assert.equal(interrupted.length, 1)
    assert.match(interrupted[0].message, /NOT_CONTROLLER/)
    await host.close()
  }

  // 3. Recovery exhaustion
  {
    const c1 = makeFakeHostClient('c1')
    const { host, interrupted } = createDirectHostHarness(
      async (attempt) => {
        if (attempt === 1) return { client: c1.client, kernelInstanceId: 'inst-exhaust' }
        throw new Error(`reconnect failed #${attempt - 1}`)
      },
      {
        reconnectMaxAttempts: 2,
        reconnectBackoffMs: [0],
        sleep: async () => undefined
      }
    )
    await host.client(sessionParams('s1'), new AbortController().signal)
    const waiting = host.waitForRun('run-exhaust', {
      sessionId: 'ks-1',
      kernelInstanceId: 'inst-exhaust'
    })

    c1.triggerClose()
    await flushTurns()

    const completion = await waiting
    assert.equal(completion.status, 'unknown')
    assert.match(completion.detail ?? '', /recovery failed/i)
    assert.equal(host.activeWaiterCount, 0)
    assert.equal(interrupted.length, 1)
    await host.close()
  }

  // 4. Reconnect to a DIFFERENT kernelInstanceId settles old instance waiters without breaking new instance runs
  {
    const c1 = makeFakeHostClient('c1')
    const c2 = makeFakeHostClient('c2')
    const { host, interrupted } = createDirectHostHarness(
      async (attempt) =>
        attempt === 1
          ? { client: c1.client, kernelInstanceId: 'inst-old' }
          : { client: c2.client, kernelInstanceId: 'inst-new' },
      {
        reconnectMaxAttempts: 2,
        reconnectBackoffMs: [0],
        sleep: async () => undefined
      }
    )
    await host.client(sessionParams('s1'), new AbortController().signal)
    const oldWaiter = host.waitForRun('run-old', {
      sessionId: 'ks-1',
      kernelInstanceId: 'inst-old'
    })
    assert.equal(host.activeWaiterCount, 1)

    c1.triggerClose()
    await flushTurns()

    const completion = await oldWaiter
    assert.equal(completion.status, 'unknown')
    assert.match(completion.detail ?? '', /inst-old.*inst-new/)
    assert.equal(host.activeWaiterCount, 0)
    assert.equal(interrupted.length, 0)

    // New run on the new instance completes normally.
    const newWaiter = host.waitForRun('run-new', {
      sessionId: 'ks-1',
      kernelInstanceId: 'inst-new'
    })
    c2.emitEvent({
      kind: 'event',
      seq: 1,
      type: 'run.completed',
      sessionId: 'ks-1',
      runId: 'run-new',
      payload: { runId: 'run-new', status: 'completed' }
    })
    assert.deepEqual(await newWaiter, { status: 'completed' })
    assert.equal(host.activeWaiterCount, 0)
    await host.close()
  }
})

test('same-instance reconnect preserves healthy active run and settles via replay or snapshot, and abort() settles via snapshot', async () => {
  let launchIndex = 0
  let replayGapOnNextSubscribe = false
  let replayRunOnSubscribe: { runId: string; status: 'completed' | 'cancelled' } | undefined
  let snapshotLastRun: { runId: string; status: 'completed' | 'cancelled' } | undefined
  let closeTrigger: (() => void) | undefined
  const openCalls: string[] = []
  let nextRun = 0

  const factory = new KernelSessionFactory({
    reconnectMaxAttempts: 2,
    reconnectBackoffMs: [0],
    sleep: async () => undefined,
    launchLocal: async () => {
      launchIndex += 1
      const eventListeners = new Set<(event: KernelEventFrame) => void>()
      const closeListeners = new Set<() => void>()
      const client: KernelSessionClient = {
        request: async (method) => {
          if (method === 'session.create') return { sessionId: 'ks-same' } as JsonValue
          if (method === 'session.open') {
            openCalls.push(`c${launchIndex}`)
            return { sessionId: 'ks-same' } as JsonValue
          }
          if (method === 'session.prompt') {
            return { accepted: true, runId: `run-${++nextRun}` } as JsonValue
          }
          if (method === 'session.abort') {
            snapshotLastRun = { runId: `run-${nextRun}`, status: 'cancelled' }
            return { cancelled: true } as JsonValue
          }
          if (method === 'session.snapshot') {
            return {
              sessionId: 'ks-same',
              cwd: '/project',
              messages: [],
              ...(snapshotLastRun ? { lastRun: snapshotLastRun } : {})
            } as JsonValue
          }
          if (method === 'session.close') return { closed: true } as JsonValue
          return {} as JsonValue
        },
        subscribe: async () => {
          if (replayRunOnSubscribe) {
            const toReplay = replayRunOnSubscribe
            replayRunOnSubscribe = undefined
            for (const listener of [...eventListeners]) {
              listener({
                kind: 'event',
                seq: 10,
                type: 'run.completed',
                sessionId: 'ks-same',
                runId: toReplay.runId,
                payload: { runId: toReplay.runId, status: toReplay.status }
              })
            }
            return { subscribed: true, lastSeq: 10 }
          }
          if (replayGapOnNextSubscribe) {
            replayGapOnNextSubscribe = false
            throw new KernelClientError({ code: 'REPLAY_GAP', message: 'gap' })
          }
          return { subscribed: true, lastSeq: 0 }
        },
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
      closeTrigger = () => {
        for (const listener of [...closeListeners]) listener()
      }
      return {
        client,
        greeting: {
          protocol: { major: 1, minor: 3 },
          kernel: { version: 'test', ompVersion: 'test' },
          kernelInstanceId: 'inst-stable',
          controllerGeneration: launchIndex,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/home/test', agentDir: '/agent' }
        },
        close: async () => undefined
      }
    }
  })

  const driver = await factory.create(sessionParams('logical-same'), new AbortController().signal, {
    event: () => undefined,
    state: () => undefined
  })

  // 1. Same-instance reconnect settles active prompt via event replay.
  const prompt1 = driver.prompt('hello 1')
  await flushTurns(3)
  replayRunOnSubscribe = { runId: 'run-1', status: 'completed' }
  closeTrigger?.()
  await prompt1
  assert.deepEqual(openCalls, [], 'same-instance reconnect must stay on snapshot fast path')

  // 2. Same-instance reconnect with REPLAY_GAP settles active prompt via session.snapshot lastRun.
  const prompt2 = driver.prompt('hello 2')
  await flushTurns(3)
  replayGapOnNextSubscribe = true
  snapshotLastRun = { runId: 'run-2', status: 'completed' }
  closeTrigger?.()
  await prompt2
  assert.deepEqual(openCalls, [], 'REPLAY_GAP on same-instance still uses snapshot fast path')

  // 3. Connected abort() reads session.snapshot and immediately settles pending prompt even without run.completed event.
  snapshotLastRun = undefined
  const prompt3 = driver.prompt('hello 3')
  await flushTurns(3)
  await driver.abort()
  await prompt3

  await driver.dispose()
  await factory.stop()
})

test('wedged peer during events.subscribe or session.snapshot times out per recovery RPC budget and advances reconnect attempts', async () => {
  // Part A: Wedged on events.subscribe across all attempts -> times out each attempt, closes wedged connection, converges waiters!
  {
    let launchCount = 0
    let closedConnections = 0
    const clients: KernelProtocolClient[] = []
    const diagnostics: Error[] = []
    let closeFirstTransport: (() => void) | undefined

    const factory = new KernelSessionFactory({
      rpcTimeouts: { controlMs: 35, sessionLifecycleMs: 120 },
      reconnectMaxAttempts: 2,
      reconnectBackoffMs: [10],
      onDiagnostic: (error) => diagnostics.push(error),
      launchLocal: async () => {
        launchCount += 1
        const attempt = launchCount
        const [clientTransport, serverTransport] = createTransportPair()
        const client = new KernelProtocolClient(clientTransport)
        clients.push(client)
        serverTransport.onLine((line) => {
          const frame = parseFrame(line)
          if (!('kind' in frame) || frame.kind !== 'request') return
          if (frame.method === 'kernel.hello') {
            serverTransport.send(
              encodeFrame({
                kind: 'response',
                id: frame.id,
                ok: true,
                result: {
                  protocol: { major: 1, minor: 3 },
                  kernel: { version: 'test', ompVersion: 'test' },
                  kernelInstanceId: 'inst-wedged-sub',
                  controllerGeneration: attempt,
                  capabilities: [],
                  lastSeq: 0,
                  runtime: { home: '/home/test', agentDir: '/agent' }
                }
              })
            )
            return
          }
          if (attempt === 1) {
            if (frame.method === 'events.subscribe') {
              serverTransport.send(
                encodeFrame({
                  kind: 'response',
                  id: frame.id,
                  ok: true,
                  result: { subscribed: true, lastSeq: 0 }
                })
              )
            } else if (frame.method === 'session.create') {
              serverTransport.send(
                encodeFrame({
                  kind: 'response',
                  id: frame.id,
                  ok: true,
                  result: { sessionId: 'ks-wedged-sub' }
                })
              )
            } else if (frame.method === 'session.snapshot') {
              serverTransport.send(
                encodeFrame({
                  kind: 'response',
                  id: frame.id,
                  ok: true,
                  result: { sessionId: 'ks-wedged-sub', cwd: '/project', messages: [] }
                })
              )
            } else if (frame.method === 'session.prompt') {
              serverTransport.send(
                encodeFrame({
                  kind: 'response',
                  id: frame.id,
                  ok: true,
                  result: { accepted: true, runId: 'run-wedged-sub' }
                })
              )
            }
          }
          // Attempts 2 & 3: peer is completely wedged on events.subscribe (never replies!).
        })
        const greeting = await client.hello({ timeoutMs: 200 })
        if (attempt === 1) {
          closeFirstTransport = () => serverTransport.close()
        }
        return {
          client,
          greeting,
          close: async () => {
            closedConnections += 1
            await client.close()
          }
        }
      }
    })

    const driver = await factory.create(
      sessionParams('logical-wedged-sub'),
      new AbortController().signal,
      {
        event: () => undefined,
        state: () => undefined
      }
    )

    const pendingPrompt = driver.prompt('run during wedged subscribe')
    await flushTurns(4)

    closeFirstTransport?.()

    await assert.rejects(pendingPrompt, (error: unknown) => {
      assert.ok(error instanceof KernelEngineError)
      assert.equal(error.code, 'INTERNAL')
      assert.match(error.message, /recovery failed/i)
      return true
    })

    assert.equal(launchCount, 3, '1 initial + 2 wedged reconnect attempts')
    assert.equal(
      closedConnections,
      3,
      'initial disconnected connection and each wedged recovery connection must be closed'
    )
    assert.equal(diagnostics.length, 1)
    assert.match(diagnostics[0].message, /timed out/i)
    for (const c of clients) {
      assert.equal(c.pendingRequestCount, 0, 'no leaked pending RPCs after timeout/close')
    }
    await factory.stop()
  }

  // Part B: Wedged on session.snapshot during same-instance reconnect -> must timeout without falling back to session.open, then recover on next attempt!
  {
    let launchCount = 0
    const methodsByAttempt = new Map<number, string[]>()
    let closeFirstTransport: (() => void) | undefined

    const factory = new KernelSessionFactory({
      rpcTimeouts: { controlMs: 35, sessionLifecycleMs: 200 },
      reconnectMaxAttempts: 2,
      reconnectBackoffMs: [10],
      launchLocal: async () => {
        launchCount += 1
        const attempt = launchCount
        const methods: string[] = []
        methodsByAttempt.set(attempt, methods)
        const [clientTransport, serverTransport] = createTransportPair()
        const client = new KernelProtocolClient(clientTransport)
        serverTransport.onLine((line) => {
          const frame = parseFrame(line)
          if (!('kind' in frame) || frame.kind !== 'request') return
          methods.push(frame.method)
          if (frame.method === 'kernel.hello') {
            serverTransport.send(
              encodeFrame({
                kind: 'response',
                id: frame.id,
                ok: true,
                result: {
                  protocol: { major: 1, minor: 3 },
                  kernel: { version: 'test', ompVersion: 'test' },
                  kernelInstanceId: 'inst-wedged-snap',
                  controllerGeneration: attempt,
                  capabilities: [],
                  lastSeq: 0,
                  runtime: { home: '/home/test', agentDir: '/agent' }
                }
              })
            )
            return
          }
          if (frame.method === 'events.subscribe') {
            serverTransport.send(
              encodeFrame({
                kind: 'response',
                id: frame.id,
                ok: true,
                result: { subscribed: true, lastSeq: 0 }
              })
            )
            return
          }
          if (frame.method === 'session.create') {
            serverTransport.send(
              encodeFrame({
                kind: 'response',
                id: frame.id,
                ok: true,
                result: { sessionId: 'ks-wedged-snap' }
              })
            )
            return
          }
          if (frame.method === 'session.snapshot') {
            // Attempt 2 is wedged on session.snapshot; attempt 3 is healthy!
            if (attempt === 2) return
            serverTransport.send(
              encodeFrame({
                kind: 'response',
                id: frame.id,
                ok: true,
                result: { sessionId: 'ks-wedged-snap', cwd: '/project', messages: [] }
              })
            )
            return
          }
          if (frame.method === 'session.close') {
            serverTransport.send(
              encodeFrame({ kind: 'response', id: frame.id, ok: true, result: { closed: true } })
            )
          }
        })
        const greeting = await client.hello({ timeoutMs: 200 })
        if (attempt === 1) closeFirstTransport = () => serverTransport.close()
        return {
          client,
          greeting,
          close: () => client.close()
        }
      }
    })

    const driver = await factory.create(
      sessionParams('logical-wedged-snap'),
      new AbortController().signal,
      {
        event: () => undefined,
        state: () => undefined
      }
    )

    closeFirstTransport?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 140))

    assert.equal(launchCount, 3, 'attempt 2 wedged snapshot must advance to healthy attempt 3')
    assert.deepEqual(
      methodsByAttempt.get(2),
      ['kernel.hello', 'events.subscribe', 'session.snapshot'],
      'timed-out snapshot must NOT fall back to session.open on the same wedged peer'
    )
    assert.deepEqual(methodsByAttempt.get(3), [
      'kernel.hello',
      'events.subscribe',
      'session.snapshot'
    ])

    await driver.dispose()
    await factory.stop()
  }
})

test('tiered RPC budgets time out wedged control RPCs, never cut off agentRuns.wait or healthy long runs, and never blindly retry prompt on timeout', async () => {
  const [clientTransport, serverTransport] = createTransportPair()
  const client = new KernelProtocolClient(clientTransport)
  let promptCalls = 0
  const pendingAgentWaits = new Map<string, KernelRequestFrame>()
  let activePromptRunId: string | undefined

  serverTransport.onLine((line) => {
    const frame = parseFrame(line)
    if (!('kind' in frame) || frame.kind !== 'request') return
    if (frame.method === 'kernel.hello') {
      serverTransport.send(
        encodeFrame({
          kind: 'response',
          id: frame.id,
          ok: true,
          result: {
            protocol: { major: 1, minor: 3 },
            kernel: { version: 'test', ompVersion: 'test' },
            kernelInstanceId: 'inst-tiered',
            controllerGeneration: 1,
            capabilities: [],
            lastSeq: 0,
            runtime: { home: '/home/test', agentDir: '/agent' }
          }
        })
      )
      return
    }
    if (frame.method === 'events.subscribe') {
      serverTransport.send(
        encodeFrame({
          kind: 'response',
          id: frame.id,
          ok: true,
          result: { subscribed: true, lastSeq: 0 }
        })
      )
      return
    }
    if (frame.method === 'session.create') {
      serverTransport.send(
        encodeFrame({
          kind: 'response',
          id: frame.id,
          ok: true,
          result: { sessionId: 'ks-tiered' }
        })
      )
      return
    }
    if (frame.method === 'session.snapshot') {
      serverTransport.send(
        encodeFrame({
          kind: 'response',
          id: frame.id,
          ok: true,
          result: { sessionId: 'ks-tiered', cwd: '/project', messages: [] }
        })
      )
      return
    }
    if (frame.method === 'session.contextUsage') {
      // Wedged control RPC: replies late AFTER controlMs (30ms).
      const timer = setTimeout(() => {
        if (!serverTransport.closed) {
          serverTransport.send(
            encodeFrame({ kind: 'response', id: frame.id, ok: true, result: null })
          )
        }
      }, 90)
      timer.unref?.()
      return
    }
    if (frame.method === 'approval.respond') {
      // Wedged approval.respond: never replies within controlMs (30ms).
      return
    }
    if (frame.method === 'agentRuns.wait') {
      const runId = String((frame.params as { runId?: unknown }).runId)
      pendingAgentWaits.set(runId, frame)
      if (runId === 'sub-long') {
        // Completes AFTER both controlMs (30ms) and sessionLifecycleMs (60ms)!
        const timer = setTimeout(() => {
          if (!serverTransport.closed) {
            serverTransport.send(
              encodeFrame({
                kind: 'response',
                id: frame.id,
                ok: true,
                result: { run: { runId: 'sub-long', state: 'done' }, timedOut: false }
              })
            )
          }
        }, 100)
        timer.unref?.()
      } else if (runId === 'sub-fast') {
        const timer = setTimeout(() => {
          if (!serverTransport.closed) {
            serverTransport.send(
              encodeFrame({
                kind: 'response',
                id: frame.id,
                ok: true,
                result: { run: { runId: 'sub-fast', state: 'done' }, timedOut: false }
              })
            )
          }
        }, 20)
        timer.unref?.()
      }
      return
    }
    if (frame.method === 'session.prompt') {
      promptCalls += 1
      const text = String((frame.params as { text?: unknown }).text)
      if (text === 'wedged-acceptance') {
        // Acceptance itself hangs past sessionLifecycleMs (60ms) -> must NOT implicitly retry!
        return
      }
      activePromptRunId = `run-healthy-${promptCalls}`
      serverTransport.send(
        encodeFrame({
          kind: 'response',
          id: frame.id,
          ok: true,
          result: { accepted: true, runId: activePromptRunId }
        })
      )
      return
    }
    if (frame.method === 'session.close') {
      serverTransport.send(
        encodeFrame({ kind: 'response', id: frame.id, ok: true, result: { closed: true } })
      )
    }
  })

  const greeting = await client.hello({ timeoutMs: 200 })
  const factory = new KernelSessionFactory({
    rpcTimeouts: { controlMs: 30, sessionLifecycleMs: 60 },
    launchLocal: async () => ({
      client,
      greeting,
      close: () => client.close()
    })
  })

  const driver = await factory.create(
    sessionParams('logical-tiered'),
    new AbortController().signal,
    {
      event: () => undefined,
      state: () => undefined
    }
  )

  // 1. Control RPC times out at controlMs (30ms) and ignores late response.
  await assert.rejects(driver.contextUsage(), (error: unknown) => {
    assert.ok(error instanceof KernelEngineError)
    assert.equal(error.code, 'INTERNAL')
    assert.deepEqual(error.detail, {
      reason: KERNEL_RPC_TIMEOUT_REASON,
      method: 'session.contextUsage',
      timeoutMs: 30
    })
    return true
  })
  assert.equal(client.pendingRequestCount, 0)

  // 2. agentRuns.wait is NOT cut off by controlMs (30ms) or sessionLifecycleMs (60ms) — succeeds after 100ms!
  const longWait = await driver.agentRuns?.wait({ ids: ['sub-long'], timeoutMs: 60_000 })
  assert.deepEqual(longWait, [{ run: { runId: 'sub-long', state: 'done' }, timedOut: false }])
  assert.equal(client.pendingRequestCount, 0)

  // 4. agentRuns.wait cancels immediately on caller AbortSignal, and mode: 'any' cleans losing waits!
  const abortController = new AbortController()
  const abortedWait = driver.agentRuns!.wait({
    ids: ['sub-hang'],
    signal: abortController.signal
  })
  await flushTurns(3)
  assert.equal(client.pendingRequestCount, 1)
  abortController.abort(new Error('user aborted wait'))
  await assert.rejects(abortedWait, /user aborted wait/)
  assert.equal(client.pendingRequestCount, 0)

  const raceWinner = await driver.agentRuns!.wait({
    ids: ['sub-hang-2', 'sub-fast'],
    mode: 'any'
  })
  assert.deepEqual(raceWinner, { run: { runId: 'sub-fast', state: 'done' }, timedOut: false })
  assert.equal(client.pendingRequestCount, 0, 'losing wait in mode=any must be cleaned up')

  // 5. Healthy long-running prompt (e.g. waiting for human approval) is NOT cut off by controlMs or sessionLifecycleMs!
  const healthyPrompt = driver.prompt('long human approval task')
  await new Promise<void>((resolve) => setTimeout(resolve, 110))
  assert.ok(activePromptRunId, 'prompt acceptance must have returned runId')
  serverTransport.send(
    encodeFrame({
      kind: 'event',
      seq: 1,
      type: 'run.completed',
      sessionId: 'ks-tiered',
      runId: activePromptRunId,
      payload: { runId: activePromptRunId, status: 'completed' }
    })
  )
  await healthyPrompt

  // 6. Wedged side-effecting session.prompt acceptance times out at sessionLifecycleMs (60ms) and NEVER implicitly retries!
  const callsBefore = promptCalls
  await assert.rejects(driver.prompt('wedged-acceptance'), (error: unknown) => {
    assert.ok(error instanceof KernelEngineError)
    assert.equal(error.code, 'INTERNAL')
    assert.deepEqual(error.detail, {
      reason: KERNEL_RPC_TIMEOUT_REASON,
      method: 'session.prompt',
      timeoutMs: 60
    })
    return true
  })
  assert.equal(
    promptCalls - callsBefore,
    1,
    'side-effecting session.prompt must NOT retry blindly on timeout'
  )
  assert.equal(client.pendingRequestCount, 0)

  await driver.dispose()
  await factory.stop()
})

test('driver.dispose settles only that session waiter without disturbing another session on the same host', async () => {
  let nextSession = 0
  let nextRun = 0
  const eventListeners = new Set<(event: KernelEventFrame) => void>()

  const client: KernelSessionClient = {
    request: async (method, _params, context) => {
      if (method === 'session.create') return { sessionId: `ks-${++nextSession}` } as JsonValue
      if (method === 'session.snapshot') {
        return {
          sessionId: context?.sessionId ?? 'ks-1',
          cwd: '/project',
          messages: []
        } as JsonValue
      }
      if (method === 'session.prompt') {
        return { accepted: true, runId: `run-${++nextRun}` } as JsonValue
      }
      if (method === 'session.close') return { closed: true } as JsonValue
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
        kernelInstanceId: 'inst-multi-session',
        controllerGeneration: 1,
        capabilities: [],
        lastSeq: 0,
        runtime: { home: '/home/test', agentDir: '/agent' }
      },
      close: async () => undefined
    })
  })

  const driver1 = await factory.create(sessionParams('s1'), new AbortController().signal, {
    event: () => undefined,
    state: () => undefined
  })
  const driver2 = await factory.create(sessionParams('s2'), new AbortController().signal, {
    event: () => undefined,
    state: () => undefined
  })

  const prompt1 = driver1.prompt('session 1 task')
  const prompt2 = driver2.prompt('session 2 task')
  await flushTurns(4)

  // Disposing driver1 settles prompt1 immediately while prompt2 stays live!
  await driver1.dispose()
  await assert.rejects(prompt1, /Kernel session closed/)

  for (const listener of [...eventListeners]) {
    listener({
      kind: 'event',
      seq: 1,
      type: 'run.completed',
      sessionId: 'ks-2',
      runId: 'run-2',
      payload: { runId: 'run-2', status: 'completed' }
    })
  }
  await prompt2

  await driver2.dispose()
  await factory.stop()
})

test('P0 #1: live/wedged approval.respond timeout triggers reconnectOnWedged, closes wedged transport, and reconciles pending decision', async () => {
  let launchCount = 0
  let wedgedClosed = false
  let deliveredDecisions = 0
  const deliveredPayloads: Array<{ approvalId: string; decision: string }> = []
  let firstServerTransport: PairedTransport | undefined

  const factory = new KernelSessionFactory({
    rpcTimeouts: { controlMs: 35, sessionLifecycleMs: 120 },
    reconnectMaxAttempts: 2,
    reconnectBackoffMs: [10],
    launchLocal: async () => {
      launchCount += 1
      const attempt = launchCount
      const [clientTransport, serverTransport] = createTransportPair()
      const client = new KernelProtocolClient(clientTransport)
      if (attempt === 1) firstServerTransport = serverTransport
      serverTransport.onLine((line) => {
        const frame = parseFrame(line)
        if (!('kind' in frame) || frame.kind !== 'request') return
        if (frame.method === 'kernel.hello') {
          serverTransport.send(
            encodeFrame({
              kind: 'response',
              id: frame.id,
              ok: true,
              result: {
                protocol: { major: 1, minor: 3 },
                kernel: { version: 'test', ompVersion: 'test' },
                kernelInstanceId: 'inst-wedged-approval',
                controllerGeneration: attempt,
                capabilities: [],
                lastSeq: 0,
                runtime: { home: '/home/test', agentDir: '/agent' }
              }
            })
          )
          return
        }
        if (frame.method === 'events.subscribe') {
          serverTransport.send(
            encodeFrame({
              kind: 'response',
              id: frame.id,
              ok: true,
              result: { subscribed: true, lastSeq: 0 }
            })
          )
          return
        }
        if (frame.method === 'session.create') {
          serverTransport.send(
            encodeFrame({
              kind: 'response',
              id: frame.id,
              ok: true,
              result: {
                sessionId: 'ks-wedged-appr',
                sessionFile: '/agent/phi-kernel/sessions/ks-wedged-appr/journal.jsonl'
              }
            })
          )
          return
        }
        if (frame.method === 'session.snapshot') {
          serverTransport.send(
            encodeFrame({
              kind: 'response',
              id: frame.id,
              ok: true,
              result: {
                sessionId: 'ks-wedged-appr',
                cwd: '/project',
                messages: [],
                pendingApprovalIds: attempt === 2 ? ['appr-wedged-1'] : []
              }
            })
          )
          return
        }
        if (frame.method === 'approval.respond') {
          if (attempt === 1) {
            // Live/half-open wedged peer: never replies and never closes TCP!
            return
          }
          deliveredDecisions += 1
          const p = frame.params as { approvalId: string; decision: string }
          deliveredPayloads.push({ approvalId: p.approvalId, decision: p.decision })
          serverTransport.send(
            encodeFrame({ kind: 'response', id: frame.id, ok: true, result: { accepted: true } })
          )
          return
        }
        if (frame.method === 'session.close') {
          serverTransport.send(
            encodeFrame({ kind: 'response', id: frame.id, ok: true, result: { closed: true } })
          )
        }
      })
      const greeting = await client.hello({ timeoutMs: 200 })
      return {
        client,
        greeting,
        close: async () => {
          if (attempt === 1) wedgedClosed = true
          await client.close()
        }
      }
    }
  })

  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  const approvals: unknown[] = []
  engine.events.onToolApproval('logical-wedged-appr', (req) => approvals.push(req))
  await engine.sessions.create(routedParams('logical-wedged-appr'))

  firstServerTransport!.send(
    encodeFrame({
      kind: 'event',
      seq: 1,
      type: 'approval.requested',
      sessionId: 'ks-wedged-appr',
      payload: {
        approvalId: 'appr-wedged-1',
        toolCallId: 'tc-1',
        toolName: 'bash',
        input: { command: 'ls' }
      }
    })
  )
  await flushTurns(4)
  assert.equal(approvals.length, 1)

  // User approves on the half-open wedged connection: timeout triggers reconnectOnWedged -> fresh reconnect -> reconciliation!
  await engine.events.respondToolApproval('appr-wedged-1', { block: false })
  for (let i = 0; i < 40 && deliveredDecisions === 0; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }

  assert.equal(wedgedClosed, true, 'wedged connection must be closed by reconnectOnWedged')
  assert.equal(launchCount, 2, 'host must reconnect to a fresh transport')
  assert.equal(
    deliveredDecisions,
    1,
    'pending approval decision must reconcile on reconnected transport'
  )
  assert.deepEqual(deliveredPayloads, [{ approvalId: 'appr-wedged-1', decision: 'approved' }])

  await engine.sessions.dispose({ sessionId: 'logical-wedged-appr' })
  await factory.stop()
})

test('P0 #2: waitForRun settles immediately after superseded+onClose and after recovery exhaustion, and acceptPrompt refuses silent re-takeover', async () => {
  // Part A: controller.superseded + onClose -> late waitForRun resolves unknown immediately; prompt() refuses re-takeover with NOT_CONTROLLER!
  {
    let launches = 0
    let eventListeners = new Set<(event: KernelEventFrame) => void>()
    let closeListeners = new Set<() => void>()

    const factory = new KernelSessionFactory({
      launchLocal: async () => {
        launches += 1
        eventListeners = new Set()
        closeListeners = new Set()
        const client: KernelSessionClient = {
          request: async (method) => {
            if (method === 'session.create') return { sessionId: 'ks-super' } as JsonValue
            if (method === 'session.snapshot') {
              return { sessionId: 'ks-super', cwd: '/project', messages: [] } as JsonValue
            }
            if (method === 'session.prompt') {
              return { accepted: true, runId: 'run-never' } as JsonValue
            }
            if (method === 'session.close') return { closed: true } as JsonValue
            return {} as JsonValue
          },
          subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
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
        return {
          client,
          greeting: {
            protocol: { major: 1, minor: 3 },
            kernel: { version: 'test', ompVersion: 'test' },
            kernelInstanceId: 'inst-super-p0',
            controllerGeneration: launches,
            capabilities: [],
            lastSeq: 0,
            runtime: { home: '/home/test', agentDir: '/agent' }
          },
          close: async () => undefined
        }
      }
    })

    const driver = await factory.create(
      sessionParams('logical-super'),
      new AbortController().signal,
      {
        event: () => undefined,
        state: () => undefined
      }
    )

    // Supersede and close transport.
    for (const listener of [...eventListeners]) {
      listener({
        kind: 'event',
        seq: 1,
        type: KERNEL_EVENT_CONTROLLER_SUPERSEDED,
        payload: { generation: 2 }
      })
    }
    for (const listener of [...closeListeners]) listener()
    await flushTurns(4)

    // Subsequent prompt must reject with NOT_CONTROLLER and NEVER re-launch/re-takeover!
    await assert.rejects(driver.prompt('should not takeover'), (error: unknown) => {
      assert.ok(error instanceof KernelEngineError)
      assert.equal(error.code, 'NOT_CONTROLLER')
      return true
    })
    assert.equal(launches, 1, 'superseded host must not silently re-takeover on prompt()')

    // Direct waitForRun after superseded + onClose resolves immediately with unknown.
    const c1 = makeFakeHostClient('c-super')
    const { host } = createDirectHostHarness(async () => ({
      client: c1.client,
      kernelInstanceId: 'inst-super-direct'
    }))
    await host.client(sessionParams('s1'), new AbortController().signal)
    c1.emitEvent({
      kind: 'event',
      seq: 1,
      type: KERNEL_EVENT_CONTROLLER_SUPERSEDED,
      payload: { generation: 2 }
    })
    c1.triggerClose()
    await flushTurns(4)

    const lateAfterSuperseded = await host.waitForRun('run-after-super', {
      sessionId: 'ks-1',
      kernelInstanceId: 'inst-super-direct'
    })
    assert.equal(lateAfterSuperseded.status, 'unknown')
    assert.match(lateAfterSuperseded.detail ?? '', /took over/i)
    assert.equal(host.activeWaiterCount, 0)

    await host.close()
    await factory.stop()
  }

  // Part B: waitForRun called AFTER recovery exhaustion resolves immediately with unknown (does not hang!).
  {
    const c1 = makeFakeHostClient('c-exhaust')
    const { host } = createDirectHostHarness(
      async (attempt) => {
        if (attempt === 1) return { client: c1.client, kernelInstanceId: 'inst-exhaust-late' }
        throw new Error('reconnect permanently failed')
      },
      {
        reconnectMaxAttempts: 2,
        reconnectBackoffMs: [0],
        sleep: async () => undefined
      }
    )
    await host.client(sessionParams('s1'), new AbortController().signal)
    c1.triggerClose()
    await flushTurns()

    const lateAfterExhaustion = await host.waitForRun('run-after-exhaust', {
      sessionId: 'ks-1',
      kernelInstanceId: 'inst-exhaust-late'
    })
    assert.equal(lateAfterExhaustion.status, 'unknown')
    assert.match(lateAfterExhaustion.detail ?? '', /closed and not recovering/i)
    assert.equal(host.activeWaiterCount, 0)
    await host.close()
  }
})

test('P1 #4: failed reconnect attempt after kernelInstanceId change preserves sameInstance=false on attempt 2 and cancels stale approvals', async () => {
  let launchCount = 0
  let firstServerTransport: PairedTransport | undefined
  const attempt2Methods: string[] = []
  const attempt3Methods: string[] = []

  const factory = new KernelSessionFactory({
    rpcTimeouts: { controlMs: 35, sessionLifecycleMs: 120 },
    reconnectMaxAttempts: 2,
    reconnectBackoffMs: [10],
    launchLocal: async () => {
      launchCount += 1
      const attempt = launchCount
      const [clientTransport, serverTransport] = createTransportPair()
      const client = new KernelProtocolClient(clientTransport)
      if (attempt === 1) firstServerTransport = serverTransport
      serverTransport.onLine((line) => {
        const frame = parseFrame(line)
        if (!('kind' in frame) || frame.kind !== 'request') return
        if (attempt === 2) attempt2Methods.push(frame.method)
        if (attempt === 3) attempt3Methods.push(frame.method)
        if (frame.method === 'kernel.hello') {
          serverTransport.send(
            encodeFrame({
              kind: 'response',
              id: frame.id,
              ok: true,
              result: {
                protocol: { major: 1, minor: 3 },
                kernel: { version: 'test', ompVersion: 'test' },
                kernelInstanceId: attempt === 1 ? 'inst-1' : 'inst-2',
                controllerGeneration: attempt,
                capabilities: [],
                lastSeq: 0,
                runtime: { home: '/home/test', agentDir: '/agent' }
              }
            })
          )
          return
        }
        if (frame.method === 'events.subscribe') {
          // Attempt 2 (first attempt to see inst-2) times out in events.subscribe!
          if (attempt === 2) return
          serverTransport.send(
            encodeFrame({
              kind: 'response',
              id: frame.id,
              ok: true,
              result: { subscribed: true, lastSeq: 0 }
            })
          )
          return
        }
        if (frame.method === 'session.create' || frame.method === 'session.open') {
          serverTransport.send(
            encodeFrame({
              kind: 'response',
              id: frame.id,
              ok: true,
              result: {
                sessionId: 'ks-inst-change',
                sessionFile: '/agent/phi-kernel/sessions/ks-inst-change/journal.jsonl'
              }
            })
          )
          return
        }
        if (frame.method === 'session.snapshot') {
          serverTransport.send(
            encodeFrame({
              kind: 'response',
              id: frame.id,
              ok: true,
              result: {
                sessionId: 'ks-inst-change',
                cwd: '/project',
                messages: [],
                pendingApprovalIds: []
              }
            })
          )
          return
        }
        if (frame.method === 'session.close') {
          serverTransport.send(
            encodeFrame({ kind: 'response', id: frame.id, ok: true, result: { closed: true } })
          )
        }
      })
      const greeting = await client.hello({ timeoutMs: 200 })
      return {
        client,
        greeting,
        close: () => client.close()
      }
    }
  })

  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  const sessionEvents: Array<{ type: string; id?: string }> = []
  engine.events.onSessionEvent('logical-inst-change', (ev) => {
    sessionEvents.push(ev as { type: string; id?: string })
  })
  await engine.sessions.create(routedParams('logical-inst-change'))

  // Emit an open approval on inst-1 before disconnect.
  firstServerTransport!.send(
    encodeFrame({
      kind: 'event',
      seq: 1,
      type: 'approval.requested',
      sessionId: 'ks-inst-change',
      payload: {
        approvalId: 'appr-inst-1',
        toolCallId: 'tc-inst-1',
        toolName: 'bash',
        input: { command: 'echo 1' }
      }
    })
  )
  await flushTurns(4)

  // Disconnect inst-1 -> Attempt 2 sees inst-2 and times out in subscribe -> Attempt 3 sees inst-2 and succeeds!
  firstServerTransport!.close()
  for (let i = 0; i < 40 && launchCount < 3; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 40))

  assert.equal(launchCount, 3)
  assert.deepEqual(attempt2Methods, ['kernel.hello', 'events.subscribe'])
  assert.ok(
    attempt3Methods.includes('session.open'),
    'Attempt 3 must still observe sameInstance=false and run full session.open'
  )
  assert.ok(
    sessionEvents.some((ev) => ev.type === 'interaction_cancelled' && ev.id === 'appr-inst-1'),
    'stale inst-1 approval must be cancelled when attempt 3 commits inst-2'
  )

  await engine.sessions.dispose({ sessionId: 'logical-inst-change' })
  await factory.stop()
})

test('P1 #5: settleRunFromSnapshot converges memory sessions without lastRun on REPLAY_GAP and caches early terminal snapshots', async () => {
  let launchIndex = 0
  let closeTrigger: (() => void) | undefined
  let snapshotMode: 'memory-idle' | 'active' = 'memory-idle'

  const factory = new KernelSessionFactory({
    reconnectMaxAttempts: 2,
    reconnectBackoffMs: [0],
    sleep: async () => undefined,
    launchLocal: async () => {
      launchIndex += 1
      const closeListeners = new Set<() => void>()
      const client: KernelSessionClient = {
        request: async (method) => {
          if (method === 'session.create') return { sessionId: 'ks-mem' } as JsonValue
          if (method === 'session.prompt')
            return { accepted: true, runId: 'run-mem-1' } as JsonValue
          if (method === 'session.snapshot') {
            return {
              sessionId: 'ks-mem',
              cwd: '/project',
              messages: [],
              ...(snapshotMode === 'active' ? { activeRunId: 'run-mem-1' } : {})
            } as JsonValue
          }
          if (method === 'session.close') return { closed: true } as JsonValue
          return {} as JsonValue
        },
        subscribe: async () => {
          if (launchIndex === 2) {
            throw new KernelClientError({ code: 'REPLAY_GAP', message: 'gap' })
          }
          return { subscribed: true, lastSeq: 0 }
        },
        onEvent: () => () => undefined,
        onClose: (listener) => {
          closeListeners.add(listener)
          return () => closeListeners.delete(listener)
        },
        registerHostHandler: () => () => undefined
      }
      closeTrigger = () => {
        for (const listener of [...closeListeners]) listener()
      }
      return {
        client,
        greeting: {
          protocol: { major: 1, minor: 3 },
          kernel: { version: 'test', ompVersion: 'test' },
          kernelInstanceId: 'inst-mem',
          controllerGeneration: launchIndex,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/home/test', agentDir: '/agent' }
        },
        close: async () => undefined
      }
    }
  })

  const driver = await factory.create(sessionParams('logical-mem'), new AbortController().signal, {
    event: () => undefined,
    state: () => undefined
  })

  // 1. Memory session with active prompt experiences REPLAY_GAP; snapshot has no lastRun and no activeRunId -> converges immediately!
  snapshotMode = 'memory-idle'
  const pendingPrompt = driver.prompt('memory task')
  await flushTurns(4)
  closeTrigger?.()

  await assert.rejects(pendingPrompt, (error: unknown) => {
    assert.ok(error instanceof KernelEngineError)
    assert.equal(error.code, 'INTERNAL')
    assert.match(error.message, /no longer reports this run as active/i)
    return true
  })

  // 2. Direct host test: terminal snapshot arriving BEFORE waitForRun caches early completion, and maxWaiterSeq protects newer waiters.
  const c1 = makeFakeHostClient('c-snap')
  const { host } = createDirectHostHarness(async () => ({
    client: c1.client,
    kernelInstanceId: 'inst-snap-early'
  }))
  await host.client(sessionParams('s1'), new AbortController().signal)

  host.settleRunFromSnapshot(
    {
      sessionId: 'ks-snap',
      cwd: '/project',
      messages: [],
      lastRun: { runId: 'run-snap-early', status: 'completed' }
    },
    { sessionId: 'ks-snap', kernelInstanceId: 'inst-snap-early' }
  )
  assert.equal(host.earlyCompletionCount, 1)
  const earlyFromSnap = await host.waitForRun('run-snap-early', {
    sessionId: 'ks-snap',
    kernelInstanceId: 'inst-snap-early'
  })
  assert.deepEqual(earlyFromSnap, { status: 'completed' })
  assert.equal(host.earlyCompletionCount, 0)

  // maxWaiterSeq protects a waiter registered AFTER snapshot capture.
  const seqBefore = host.currentWaiterSeq()
  const newerWaiter = host.waitForRun('run-newer', {
    sessionId: 'ks-snap',
    kernelInstanceId: 'inst-snap-early'
  })
  host.settleRunFromSnapshot(
    { sessionId: 'ks-snap', cwd: '/project', messages: [] },
    { sessionId: 'ks-snap', kernelInstanceId: 'inst-snap-early', maxWaiterSeq: seqBefore }
  )
  assert.equal(host.activeWaiterCount, 1, 'waiter registered after snapshot seq must remain live')
  c1.emitEvent({
    kind: 'event',
    seq: 1,
    type: 'run.completed',
    sessionId: 'ks-snap',
    runId: 'run-newer',
    payload: { runId: 'run-newer', status: 'completed' }
  })
  assert.deepEqual(await newerWaiter, { status: 'completed' })

  await host.close()
  await driver.dispose()
  await factory.stop()
})

test('P0 #3: hung syncSessionResources ignoring AbortSignal is cut off by withRecoveryTimeoutSignal and advances reconnect', async () => {
  let launchCount = 0
  let closeFirst: (() => void) | undefined
  let syncCalls = 0

  const factory = new KernelSessionFactory({
    rpcTimeouts: { controlMs: 35, sessionLifecycleMs: 45 },
    reconnectMaxAttempts: 2,
    reconnectBackoffMs: [10],
    launchLocal: async () => {
      launchCount += 1
      const attempt = launchCount
      const closeListeners = new Set<() => void>()
      const client: KernelSessionClient = {
        request: async (method) => {
          if (method === 'session.create' || method === 'session.open') {
            return {
              sessionId: 'ks-sync-hang',
              sessionFile: '/agent/phi-kernel/sessions/ks-sync-hang/journal.jsonl'
            } as JsonValue
          }
          if (method === 'session.snapshot') {
            return { sessionId: 'ks-sync-hang', cwd: '/project', messages: [] } as JsonValue
          }
          if (method === 'session.close') return { closed: true } as JsonValue
          return {} as JsonValue
        },
        subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
        onEvent: () => () => undefined,
        onClose: (listener) => {
          closeListeners.add(listener)
          return () => closeListeners.delete(listener)
        },
        registerHostHandler: () => () => undefined
      }
      if (attempt === 1) {
        closeFirst = () => {
          for (const listener of [...closeListeners]) listener()
        }
      }
      return {
        client,
        greeting: {
          protocol: { major: 1, minor: 3 },
          kernel: { version: 'test', ompVersion: 'test' },
          // Change instance so reopenHostSessions runs session.open + syncSessionResources.
          kernelInstanceId: attempt === 1 ? 'inst-sync-1' : 'inst-sync-2',
          controllerGeneration: attempt,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/home/test', agentDir: '/agent' }
        },
        syncSessionResources: async () => {
          syncCalls += 1
          if (attempt === 2) {
            // Deliberately ignore AbortSignal and hang forever!
            return new Promise<never>(() => undefined)
          }
          return { enabledSkillNames: [] }
        },
        close: async () => undefined
      }
    }
  })

  const driver = await factory.create(
    {
      ...sessionParams('logical-sync-hang'),
      sessionManager: { kind: 'persistent', cwd: '/project' }
    },
    new AbortController().signal,
    {
      event: () => undefined,
      state: () => undefined
    }
  )
  assert.equal(syncCalls, 1)

  const startedAt = Date.now()
  closeFirst?.()
  for (let i = 0; i < 40 && launchCount < 3; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 30))

  assert.equal(launchCount, 3, 'hung syncSessionResources must time out and advance to attempt 3')
  assert.equal(syncCalls, 3)
  assert.ok(Date.now() - startedAt < 1_000, 'timeout must cut off hung sync quickly')

  await driver.dispose()
  await factory.stop()
})

test('P1 #6: agentRuns.wait aborts while connecting and mode=all early rejection aborts sibling pending waits', async () => {
  // Part A: agentRuns.wait aborts cleanly while host is disconnected and mid-connect.
  {
    const reconnectGate = Promise.withResolvers<void>()
    let launchCount = 0
    let closeFirst: (() => void) | undefined

    const factory = new KernelSessionFactory({
      launchLocal: async () => {
        launchCount += 1
        const attempt = launchCount
        if (attempt === 2) {
          await reconnectGate.promise
        }
        const closeListeners = new Set<() => void>()
        const client: KernelSessionClient = {
          request: async (method) => {
            if (method === 'session.create') return { sessionId: 'ks-wait-dc' } as JsonValue
            if (method === 'session.snapshot') {
              return { sessionId: 'ks-wait-dc', cwd: '/project', messages: [] } as JsonValue
            }
            if (method === 'session.close') return { closed: true } as JsonValue
            return {} as JsonValue
          },
          subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
          onEvent: () => () => undefined,
          onClose: (listener) => {
            closeListeners.add(listener)
            return () => closeListeners.delete(listener)
          },
          registerHostHandler: () => () => undefined
        }
        if (attempt === 1) {
          closeFirst = () => {
            for (const listener of [...closeListeners]) listener()
          }
        }
        return {
          client,
          greeting: {
            protocol: { major: 1, minor: 3 },
            kernel: { version: 'test', ompVersion: 'test' },
            kernelInstanceId: 'inst-wait-dc',
            controllerGeneration: attempt,
            capabilities: [],
            lastSeq: 0,
            runtime: { home: '/home/test', agentDir: '/agent' }
          },
          close: async () => undefined
        }
      }
    })

    const driver = await factory.create(
      sessionParams('logical-wait-dc'),
      new AbortController().signal,
      {
        event: () => undefined,
        state: () => undefined
      }
    )

    // Disconnect host so reconnect parks on reconnectGate.
    closeFirst?.()
    await flushTurns(3)

    const waitAbort = new AbortController()
    const waitingWhileDisconnected = driver.agentRuns!.wait({
      ids: ['sub-1'],
      signal: waitAbort.signal
    })
    await flushTurns(2)
    waitAbort.abort(new Error('cancelled while reconnecting'))
    await assert.rejects(waitingWhileDisconnected, /cancelled while reconnecting/)

    reconnectGate.resolve()
    await flushTurns(4)
    await driver.dispose()
    await factory.stop()
  }

  // Part B: mode='all' early rejection aborts sibling pending waits immediately (pendingRequestCount === 0).
  {
    const [clientTransport, serverTransport] = createTransportPair()
    const client = new KernelProtocolClient(clientTransport)
    serverTransport.onLine((line) => {
      const frame = parseFrame(line)
      if (!('kind' in frame) || frame.kind !== 'request') return
      if (frame.method === 'kernel.hello') {
        serverTransport.send(
          encodeFrame({
            kind: 'response',
            id: frame.id,
            ok: true,
            result: {
              protocol: { major: 1, minor: 3 },
              kernel: { version: 'test', ompVersion: 'test' },
              kernelInstanceId: 'inst-wait-all',
              controllerGeneration: 1,
              capabilities: [],
              lastSeq: 0,
              runtime: { home: '/home/test', agentDir: '/agent' }
            }
          })
        )
        return
      }
      if (frame.method === 'events.subscribe') {
        serverTransport.send(
          encodeFrame({
            kind: 'response',
            id: frame.id,
            ok: true,
            result: { subscribed: true, lastSeq: 0 }
          })
        )
        return
      }
      if (frame.method === 'session.create') {
        serverTransport.send(
          encodeFrame({ kind: 'response', id: frame.id, ok: true, result: { sessionId: 'ks-all' } })
        )
        return
      }
      if (frame.method === 'session.snapshot') {
        serverTransport.send(
          encodeFrame({
            kind: 'response',
            id: frame.id,
            ok: true,
            result: { sessionId: 'ks-all', cwd: '/project', messages: [] }
          })
        )
        return
      }
      if (frame.method === 'agentRuns.wait') {
        const runId = String((frame.params as { runId?: unknown }).runId)
        if (runId === 'sub-fail') {
          const timer = setTimeout(() => {
            serverTransport.send(
              encodeFrame({
                kind: 'response',
                id: frame.id,
                ok: false,
                error: { code: 'INVALID_PARAMS', message: 'subagent not found' }
              })
            )
          }, 15)
          timer.unref?.()
        }
        // 'sub-sibling' stays pending until aborted by groupController!
        return
      }
      if (frame.method === 'session.close') {
        serverTransport.send(
          encodeFrame({ kind: 'response', id: frame.id, ok: true, result: { closed: true } })
        )
      }
    })

    const greeting = await client.hello({ timeoutMs: 200 })
    const factory = new KernelSessionFactory({
      launchLocal: async () => ({ client, greeting, close: () => client.close() })
    })
    const driver = await factory.create(
      sessionParams('logical-all'),
      new AbortController().signal,
      {
        event: () => undefined,
        state: () => undefined
      }
    )

    const allWait = driver.agentRuns!.wait({
      ids: ['sub-sibling', 'sub-fail'],
      mode: 'all'
    })
    await assert.rejects(allWait, /subagent not found/)
    assert.equal(
      client.pendingRequestCount,
      0,
      'mode=all early rejection must immediately abort sibling pending waits'
    )

    await driver.dispose()
    await factory.stop()
  }
})

test('pendingConnection disconnect mid-reopen cleans up configureClient disposers and resets activeKernelInstanceId', async () => {
  let launches = 0
  let configuredCount = 0
  let disposedCount = 0
  const reopenCalls: Array<{ sameInstance: boolean; instanceId: string }> = []

  const c1 = makeFakeHostClient('c1')
  const c2 = makeFakeHostClient('c2')
  const c3 = makeFakeHostClient('c3')

  const factory = {
    configureClient: () => {
      configuredCount += 1
      return () => {
        disposedCount += 1
      }
    },
    hostCapabilityNames: () => [],
    assertConnectionIdentity: () => undefined,
    bindHostHandler: () => () => undefined,
    hasLiveSessions: () => true,
    interruptHost: () => undefined,
    projectEvent: () => undefined,
    reopenHostSessions: async (
      _host: unknown,
      client: KernelSessionClient,
      options?: { sameInstance?: boolean; connection?: KernelSessionConnection }
    ) => {
      const instanceId = options?.connection?.greeting.kernelInstanceId ?? 'unknown'
      reopenCalls.push({ sameInstance: options?.sameInstance === true, instanceId })
      if (client === c2.client) {
        // Simulate transport dropping while pendingConnection is mid-reopenHostSessions!
        c2.triggerClose()
        throw new Error('Kernel transport closed during reopen')
      }
      return () => undefined
    }
  }

  const launcher = async (): Promise<KernelSessionConnection> => {
    launches += 1
    const picked =
      launches === 1
        ? { client: c1.client, instanceId: 'inst-1' }
        : launches === 2
          ? { client: c2.client, instanceId: 'inst-2' }
          : { client: c3.client, instanceId: 'inst-2' }
    return {
      client: picked.client,
      greeting: {
        protocol: { major: 1, minor: 3 },
        kernel: { version: 'test', ompVersion: 'test' },
        kernelInstanceId: picked.instanceId,
        controllerGeneration: launches,
        capabilities: [],
        lastSeq: 0,
        runtime: { home: '/home/test', agentDir: '/agent' }
      },
      close: async () => undefined
    }
  }

  const host = new KernelExecutionHost('local:/pending-cleanup', factory as never, launcher, {
    reconnectMaxAttempts: 3,
    reconnectBackoffMs: [0, 0],
    sleep: async () => undefined
  })

  await host.client(sessionParams('s1'), new AbortController().signal)
  assert.equal(configuredCount, 1)
  assert.equal(disposedCount, 0)

  // Drop c1 -> attempt 2 launches c2 (inst-2) which closes mid-reopen -> attempt 3 launches c3 (inst-2).
  c1.triggerClose()
  await flushTurns(10)

  assert.equal(launches, 3)
  assert.equal(configuredCount, 3)
  assert.equal(
    disposedCount,
    2,
    'both c1 and failed pendingConnection c2 disposers must run immediately without leaking'
  )
  assert.deepEqual(reopenCalls, [
    { sameInstance: false, instanceId: 'inst-1' },
    { sameInstance: false, instanceId: 'inst-2' },
    { sameInstance: false, instanceId: 'inst-2' }
  ])

  await host.close()
  assert.equal(disposedCount, 3)
})

test('KernelExecutionHost.onClose calls connection.close on disconnect and superseded, and recover re-enters on microtask disconnect race', async () => {
  // 1. onClose calls connection.close() on both lost disconnect and superseded disconnect.
  for (const mode of ['lost', 'superseded'] as const) {
    const closed: string[] = []
    const c1 = makeFakeHostClient('c1')
    const c2 = makeFakeHostClient('c2')
    let launches = 0
    const { host } = createDirectHostHarness(async () => {
      launches += 1
      const id = launches === 1 ? 'conn-1' : 'conn-2'
      return {
        client: launches === 1 ? c1.client : c2.client,
        kernelInstanceId: 'inst-close',
        close: async () => {
          closed.push(id)
        }
      }
    })
    await host.client(sessionParams('s1'), new AbortController().signal)
    if (mode === 'superseded') {
      c1.emitEvent({
        kind: 'event',
        seq: 1,
        type: 'controller.superseded',
        payload: { generation: 2 }
      })
    }
    c1.triggerClose()
    await flushTurns(6)
    assert.ok(closed.includes('conn-1'), `onClose (${mode}) must invoke connection.close()`)
    await host.close()
  }

  // 2. Microtask disconnect right after conn2 promotion inside recover() must re-enter recovery instead of hanging waitForRun.
  {
    const c1 = makeFakeHostClient('c1')
    const c2 = makeFakeHostClient('c2')
    const c3 = makeFakeHostClient('c3')
    let launches = 0
    let dropC2Once = true
    const factory = {
      configureClient: () => () => undefined,
      hostCapabilityNames: () => [],
      assertConnectionIdentity: () => undefined,
      bindHostHandler: () => () => undefined,
      hasLiveSessions: () => true,
      interruptHost: () => undefined,
      projectEvent: () => undefined,
      reopenHostSessions: async (_host: unknown, client: KernelSessionClient) => {
        return () => {
          // Immediately trigger c2 close inside commitReopened (synchronously after promotion, while recover() is still active!)
          if (client === c2.client && dropC2Once) {
            dropC2Once = false
            c2.triggerClose()
          }
        }
      }
    }
    const launcher = async (): Promise<KernelSessionConnection> => {
      launches += 1
      const picked = launches === 1 ? c1 : launches === 2 ? c2 : c3
      return {
        client: picked.client,
        greeting: {
          protocol: { major: 1, minor: 3 },
          kernel: { version: 'test', ompVersion: 'test' },
          kernelInstanceId: 'inst-race',
          controllerGeneration: launches,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/home/test', agentDir: '/agent' }
        },
        close: async () => undefined
      }
    }
    const host = new KernelExecutionHost('local:/race', factory as never, launcher, {
      reconnectMaxAttempts: 2,
      reconnectBackoffMs: [0],
      sleep: async () => undefined
    })
    await host.client(sessionParams('s1'), new AbortController().signal)
    const waiter = host.waitForRun('run-race', { sessionId: 'ks-race' })

    // Drop c1 -> recover() promotes c2 -> commitReopened drops c2 while this.recovering is still set -> must re-enter and connect c3!
    c1.triggerClose()
    await flushTurns(15)
    assert.equal(launches, 3, 'recover() must re-enter recovery when c2 closes before finally')
    assert.equal(host.currentConnection()?.client, c3.client)

    c3.emitEvent({
      kind: 'event',
      seq: 5,
      type: 'run.completed',
      sessionId: 'ks-race',
      runId: 'run-race',
      payload: { runId: 'run-race', status: 'completed' }
    })
    assert.deepEqual(await waiter, { status: 'completed' })
    await host.close()
  }
})

test('KernelExecutionHost ignores stale candidate events, resets superseded on fast-reattach fallback, aborts superseded pendingConnection without retry, advances lastSeq on REPLAY_GAP, and rebinds handlers cleanly', async () => {
  // 1. Fast-reattach fallback disposes candidate 1, resets superseded, and ignores stale candidate 1 events.
  {
    const stale = makeFakeHostClient('stale')
    const fresh = makeFakeHostClient('fresh')
    const disposed: string[] = []
    const projected: KernelEventFrame[] = []
    let configureIndex = 0
    const factory = {
      configureClient: (
        _client: KernelSessionClient,
        _hostKey?: string,
        onDisposer?: (method: string, dispose: () => void) => void
      ) => {
        const idx = ++configureIndex
        onDisposer?.('browser.cancel', () => disposed.push(`handler-${idx}`))
        return () => disposed.push(`client-${idx}`)
      },
      hostCapabilityNames: () => [],
      assertConnectionIdentity: () => undefined,
      bindHostHandler: (_client: KernelSessionClient, method: string) => () =>
        disposed.push(`rebound-${method}`),
      hasLiveSessions: () => true,
      interruptHost: () => undefined,
      projectEvent: (_host: unknown, event: KernelEventFrame) => projected.push(event),
      reopenHostSessions: async () => undefined
    }
    const host = new KernelExecutionHost(
      'ssh:fallback-test',
      factory as never,
      async (_params, ctx) => {
        ctx.configureClient(stale.client)
        // Candidate 1 gets superseded before fallback!
        stale.emitEvent({
          kind: 'event',
          seq: 1,
          type: 'controller.superseded',
          payload: { generation: 2 }
        })
        assert.equal(host.isSuperseded, true)
        // Fallback configures candidate 2 -> must dispose candidate 1 and reset superseded!
        ctx.configureClient(fresh.client)
        assert.equal(host.isSuperseded, false)
        assert.ok(disposed.includes('client-1'))
        assert.ok(disposed.includes('handler-1'))
        return {
          client: fresh.client,
          greeting: {
            protocol: { major: 1, minor: 3 },
            kernel: { version: 'test', ompVersion: 'test' },
            kernelInstanceId: 'inst-fresh',
            controllerGeneration: 1,
            capabilities: [],
            lastSeq: 0,
            runtime: { home: '/home/test', agentDir: '/agent' }
          },
          close: async () => undefined
        }
      }
    )

    await host.client(sessionParams('s1'), new AbortController().signal)
    // Late event on stale client must be ignored and must not flip superseded or lastSeq.
    stale.emitEvent({
      kind: 'event',
      seq: 99,
      type: 'controller.superseded',
      payload: { generation: 99 }
    })
    assert.equal(host.isSuperseded, false)
    assert.deepEqual(projected, [])

    // rebindHostHandler(method, undefined) must unbind the initial configureClient handler!
    host.rebindHostHandler('browser.cancel', undefined)
    assert.ok(disposed.includes('handler-2'))
    await host.close()
  }

  // 2. controller.superseded on pendingConnection aborts promotion and is treated as non-retryable NOT_CONTROLLER in recover().
  {
    const c1 = makeFakeHostClient('c1')
    const c2 = makeFakeHostClient('c2')
    let launches = 0
    const interrupted: Error[] = []
    const factory = {
      configureClient: () => () => undefined,
      hostCapabilityNames: () => [],
      assertConnectionIdentity: () => undefined,
      bindHostHandler: () => () => undefined,
      hasLiveSessions: () => true,
      interruptHost: (_key: string, error: Error) => interrupted.push(error),
      projectEvent: () => undefined,
      reopenHostSessions: async (_host: unknown, client: KernelSessionClient) => {
        if (client === c2.client) {
          c2.emitEvent({
            kind: 'event',
            seq: 2,
            type: 'controller.superseded',
            payload: { generation: 3 }
          })
        }
        return () => undefined
      }
    }
    const host = new KernelExecutionHost(
      'ssh:pending-superseded',
      factory as never,
      async () => {
        launches += 1
        const active = launches === 1 ? c1 : c2
        return {
          client: active.client,
          greeting: {
            protocol: { major: 1, minor: 3 },
            kernel: { version: 'test', ompVersion: 'test' },
            kernelInstanceId: 'inst-pending-sup',
            controllerGeneration: launches,
            capabilities: [],
            lastSeq: 0,
            runtime: { home: '/home/test', agentDir: '/agent' }
          },
          close: async () => undefined
        }
      },
      { reconnectMaxAttempts: 3, reconnectBackoffMs: [0, 0], sleep: async () => undefined }
    )
    await host.client(sessionParams('s1'), new AbortController().signal)
    c1.triggerClose()
    await flushTurns(10)
    assert.equal(launches, 2, 'superseded pendingConnection must NOT retry takeover')
    assert.equal(host.currentConnection(), undefined)
    assert.equal(interrupted.length, 1)
    assert.ok(interrupted[0] instanceof KernelEngineError)
    assert.equal((interrupted[0] as KernelEngineError).code, 'NOT_CONTROLLER')
    await host.close()
  }

  // 3. REPLAY_GAP advances lastSeq to greeting.lastSeq after reopenHostSessions succeeds, and activeKernelInstanceId exposes new instance during reopen.
  {
    const subscribedAfterSeqs: number[] = []
    let activeIdDuringReopen: string | undefined
    let launches = 0
    const c1 = makeFakeHostClient('c1')
    const c2 = makeFakeHostClient('c2')
    const c3 = makeFakeHostClient('c3')
    c2.client.subscribe = async (afterSeq = 0) => {
      subscribedAfterSeqs.push(afterSeq)
      throw new KernelClientError({ code: 'REPLAY_GAP', message: 'gap' })
    }
    c3.client.subscribe = async (afterSeq = 0) => {
      subscribedAfterSeqs.push(afterSeq)
      return { subscribed: true, lastSeq: 50 }
    }
    const factory = {
      configureClient: () => () => undefined,
      hostCapabilityNames: () => [],
      assertConnectionIdentity: () => undefined,
      bindHostHandler: () => () => undefined,
      hasLiveSessions: () => true,
      interruptHost: () => undefined,
      projectEvent: () => undefined,
      reopenHostSessions: async (h: KernelExecutionHost, client: KernelSessionClient) => {
        if (client === c2.client) {
          activeIdDuringReopen = h.activeKernelInstanceId()
        }
        return () => undefined
      }
    }
    const host = new KernelExecutionHost(
      'local:/replay-gap-seq',
      factory as never,
      async () => {
        launches += 1
        const picked = launches === 1 ? c1 : launches === 2 ? c2 : c3
        return {
          client: picked.client,
          greeting: {
            protocol: { major: 1, minor: 3 },
            kernel: { version: 'test', ompVersion: 'test' },
            kernelInstanceId: 'inst-gap',
            controllerGeneration: launches,
            capabilities: [],
            lastSeq: launches === 1 ? 0 : 42,
            runtime: { home: '/home/test', agentDir: '/agent' }
          },
          close: async () => undefined
        }
      },
      { reconnectMaxAttempts: 2, reconnectBackoffMs: [0], sleep: async () => undefined }
    )
    await host.client(sessionParams('s1'), new AbortController().signal)
    c1.triggerClose()
    await flushTurns(8)
    assert.equal(activeIdDuringReopen, 'inst-gap')
    // Now disconnect c2 -> c3 must subscribe from 42 (not 0)!
    c2.triggerClose()
    await flushTurns(8)
    assert.deepEqual(subscribedAfterSeqs, [0, 42])
    await host.close()
  }
})

test('KernelRoutedSessionDriver.dispose does not launch a new kernel when host is already disconnected', async () => {
  let launches = 0
  let closeTrigger: (() => void) | undefined
  const factory = new KernelSessionFactory({
    reconnectMaxAttempts: 1,
    reconnectBackoffMs: [0],
    launchLocal: async () => {
      launches += 1
      if (launches > 1) {
        throw new KernelClientError({ code: 'NOT_CONTROLLER', message: 'offline' })
      }
      const closeListeners = new Set<() => void>()
      const client: KernelSessionClient = {
        request: async (method) => {
          if (method === 'session.create') return { sessionId: 'ks-offline-dispose' } as JsonValue
          if (method === 'session.snapshot') {
            return { sessionId: 'ks-offline-dispose', cwd: '/project', messages: [] } as JsonValue
          }
          return {} as JsonValue
        },
        subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
        onEvent: () => () => undefined,
        onClose: (listener) => {
          closeListeners.add(listener)
          return () => closeListeners.delete(listener)
        },
        registerHostHandler: () => () => undefined
      }
      closeTrigger = () => {
        for (const listener of [...closeListeners]) listener()
      }
      return {
        client,
        greeting: {
          protocol: { major: 1, minor: 3 },
          kernel: { version: 'test', ompVersion: 'test' },
          kernelInstanceId: 'inst-offline-dispose',
          controllerGeneration: 1,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/home/test', agentDir: '/agent' }
        },
        close: async () => undefined
      }
    }
  })

  const driver = await factory.create(sessionParams('s-offline'), new AbortController().signal, {
    event: () => undefined,
    state: () => undefined
  })
  // Disconnect and let single recovery attempt fail so host is disconnected.
  closeTrigger?.()
  await flushTurns(10)
  const launchesBeforeDispose = launches

  await driver.dispose()
  assert.equal(
    launches,
    launchesBeforeDispose,
    'dispose() on disconnected host must NOT trigger a fresh kernel launch'
  )
  await factory.stop()
})

test('KernelRoutedSessionDriver.hasActiveAsyncWork converges terminal snapshots and respects maxWaiterSeq', async () => {
  const fakeFactory = {
    rpcTimeoutMs: () => undefined,
    hostCapabilityNames: () => [],
    configureClient: () => () => undefined,
    bindHostHandler: () => () => undefined,
    assertConnectionIdentity: () => undefined,
    reopenHostSessions: async () => undefined,
    hasLiveSessions: () => true,
    interruptHost: () => undefined,
    projectEvent: () => undefined,
    removeBinding: () => undefined
  } as unknown as KernelSessionFactory

  // 1. Terminal lastRun in session.snapshot settles waiting waitForRun and returns false.
  {
    const c1 = makeFakeHostClient('c1')
    c1.client.request = async (method) => {
      if (method === 'session.snapshot') {
        return {
          sessionId: 'ks-async-terminal',
          cwd: '/project',
          messages: [],
          lastRun: { runId: 'run-term-1', status: 'completed' }
        } as JsonValue
      }
      if (method === 'shellJobs.list') return []
      return {}
    }
    const { host } = createDirectHostHarness(async () => ({
      client: c1.client,
      kernelInstanceId: 'inst-async-1'
    }))
    const binding = createSessionBinding({
      params: sessionParams('s-async-1'),
      kernelSessionId: 'ks-async-terminal',
      hostKey: 'local:/agent',
      resources: {},
      sink: { event: () => undefined, state: () => undefined },
      connection: undefined
    })
    const driver = new KernelRoutedSessionDriver(fakeFactory, host, binding)
    await host.client(binding.params, new AbortController().signal)

    const waiter = host.waitForRun('run-term-1', {
      sessionId: 'ks-async-terminal',
      kernelInstanceId: 'inst-async-1'
    })
    assert.equal(host.activeWaiterCount, 1)

    const hasActive = await driver.hasActiveAsyncWork()
    assert.equal(hasActive, false)
    assert.deepEqual(await waiter, { status: 'completed' })
    assert.equal(host.activeWaiterCount, 0)
    await host.close()
  }

  // 2. Concurrent waiter registered while session.snapshot is in flight is NOT settled (maxWaiterSeq guard).
  {
    const c2 = makeFakeHostClient('c2')
    let resolveSnapshot!: (value: JsonValue) => void
    let notifySnapshotStarted!: () => void
    const snapshotStarted = new Promise<void>((resolve) => {
      notifySnapshotStarted = resolve
    })
    c2.client.request = async (method) => {
      if (method === 'session.snapshot') {
        notifySnapshotStarted()
        return new Promise<JsonValue>((resolve) => {
          resolveSnapshot = resolve
        })
      }
      if (method === 'shellJobs.list') return []
      return {}
    }
    const { host } = createDirectHostHarness(async () => ({
      client: c2.client,
      kernelInstanceId: 'inst-async-2'
    }))
    const binding = createSessionBinding({
      params: sessionParams('s-async-2'),
      kernelSessionId: 'ks-async-seq',
      hostKey: 'local:/agent',
      resources: {},
      sink: { event: () => undefined, state: () => undefined },
      connection: undefined
    })
    const driver = new KernelRoutedSessionDriver(fakeFactory, host, binding)
    await host.client(binding.params, new AbortController().signal)

    const olderWaiter = host.waitForRun('run-old', {
      sessionId: 'ks-async-seq',
      kernelInstanceId: 'inst-async-2'
    })

    const probePromise = driver.hasActiveAsyncWork()
    await snapshotStarted

    let newerSettled = false
    const newerWaiter = host
      .waitForRun('run-new', {
        sessionId: 'ks-async-seq',
        kernelInstanceId: 'inst-async-2'
      })
      .then((result) => {
        newerSettled = true
        return result
      })

    resolveSnapshot({
      sessionId: 'ks-async-seq',
      cwd: '/project',
      messages: []
    })

    assert.equal(await probePromise, false)
    assert.equal((await olderWaiter).status, 'unknown')
    await flushTurns(4)
    assert.equal(
      newerSettled,
      false,
      'waiter registered while session.snapshot was in flight must NOT be settled'
    )
    assert.equal(host.activeWaiterCount, 1)

    c2.emitEvent({
      kind: 'event',
      seq: 1,
      type: 'run.completed',
      sessionId: 'ks-async-seq',
      runId: 'run-new',
      payload: { runId: 'run-new', status: 'completed' }
    })
    assert.deepEqual(await newerWaiter, { status: 'completed' })
    assert.equal(host.activeWaiterCount, 0)
    await host.close()
  }
})
