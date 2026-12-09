import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'

import type {
  RemoteConnectionConfig,
  RemoteExecBoundedResult,
  RemoteExecResult,
  RemoteReverseTunnel,
  RemoteSshSession,
  RemoteStdioProcess
} from '../src/main/agent/wrappers/remote-ssh-session'
import {
  connectSharedSshSession,
  MAX_COMMANDS_PER_CONNECTION
} from '../src/main/agent/wrappers/shared-ssh-connection'
import { CodedError } from '../src/shared/errorCodes'
import { setConnectionEventSink, type ConnectionEvent } from '../src/main/agent/connection-events'

function fakeServer(host: string): {
  config: RemoteConnectionConfig
  connections: Array<{ alive: boolean; stdioClosed: number; closed: boolean }>
  connect: (config: RemoteConnectionConfig) => Promise<RemoteSshSession>
} {
  const connections: Array<{ alive: boolean; stdioClosed: number; closed: boolean }> = []
  return {
    config: { host, execTimeoutMs: 5_000 },
    connections,
    connect: async () => {
      const state = { alive: true, stdioClosed: 0, closed: false }
      connections.push(state)
      return {
        exec: async () => ({ code: 0, stdout: '', stderr: '' }),
        isAlive: async () => state.alive,
        openStdio: async () => {
          const closed = Promise.withResolvers<void>()
          return {
            closed: closed.promise,
            close: async () => {
              state.stdioClosed += 1
              closed.resolve()
            }
          } as unknown as RemoteStdioProcess
        },
        close: async () => {
          state.closed = true
        }
      } as unknown as RemoteSshSession
    }
  }
}

test('sessions on one server share a connection that outlives each of them', async () => {
  const server = fakeServer('share-a')
  const first = await connectSharedSshSession(server.config, server.connect)
  await first.close()
  const second = await connectSharedSshSession(
    { ...server.config, execTimeoutMs: 30_000, userInitiated: true },
    server.connect
  )
  assert.equal(server.connections.length, 1)
  assert.equal(server.connections[0].closed, false)
  await second.close()
})

test('a dead connection is replaced', async () => {
  const server = fakeServer('share-b')
  await (await connectSharedSshSession(server.config, server.connect)).close()
  server.connections[0].alive = false
  const next = await connectSharedSshSession(server.config, server.connect)
  assert.equal(server.connections.length, 2)
  assert.equal(server.connections[0].closed, true)
  await next.close()
})

test('closing a session ends only its own channels, and rejects later commands', async () => {
  const server = fakeServer('share-c')
  const first = await connectSharedSshSession(server.config, server.connect)
  const other = await connectSharedSshSession(server.config, server.connect)
  await first.openStdio!('serve')
  const kept = await other.openStdio!('serve')
  await first.close()
  assert.equal(server.connections[0].stdioClosed, 1)
  assert.equal(server.connections[0].closed, false)
  await assert.rejects(first.exec('true'), /SSH 连接已关闭/)
  assert.equal((await other.exec('true')).code, 0)
  await kept.close()
  await other.close()
})

test('stdio channels past the per-connection limit open another connection', async () => {
  const server = fakeServer('share-d')
  const session = await connectSharedSshSession(server.config, server.connect)
  for (let index = 0; index < 4; index += 1) await session.openStdio!('serve')
  assert.equal(server.connections.length, 2)
  await session.close()
  assert.equal(server.connections[0].stdioClosed, 3)
  assert.equal(server.connections[1].stdioClosed, 1)
})

test('the log shows each server connection opening once and why one was replaced', async () => {
  const events: ConnectionEvent[] = []
  setConnectionEventSink((event) => events.push(event))
  try {
    const gpu = fakeServer('log-gpu')
    const node3 = fakeServer('log-node3')
    await (await connectSharedSshSession(gpu.config, gpu.connect)).close()
    await (await connectSharedSshSession(node3.config, node3.connect)).close()
    await (await connectSharedSshSession(gpu.config, gpu.connect)).close()
    gpu.connections[0].alive = false
    await (await connectSharedSshSession(gpu.config, gpu.connect)).close()
    assert.deepEqual(
      events.map(({ change, target, reason }) => [change, target, reason]),
      [
        ['opened', 'log-gpu', undefined],
        ['opened', 'log-node3', undefined],
        ['closed', 'log-gpu', 'not_answering'],
        ['opened', 'log-gpu', undefined]
      ]
    )
  } finally {
    setConnectionEventSink(undefined)
  }
})

interface ControlledGate {
  readonly command: string
  readonly signal?: AbortSignal
  readonly release: () => void
}

interface ControlledServer {
  readonly config: RemoteConnectionConfig
  readonly connections: Array<{ alive: boolean; closed: boolean; stdioClosed: number }>
  readonly executed: string[]
  readonly activeGates: ControlledGate[]
  readonly connect: (config: RemoteConnectionConfig) => Promise<RemoteSshSession>
  releaseAll: () => void
}

function createControlledServer(
  host: string,
  options: { readonly blockPrefix?: string } = {}
): ControlledServer {
  const blockPrefix = options.blockPrefix ?? 'hold:'
  const connections: Array<{ alive: boolean; closed: boolean; stdioClosed: number }> = []
  const executed: string[] = []
  const activeGates: ControlledGate[] = []

  const runControlled = async (
    command: string,
    signal?: AbortSignal
  ): Promise<RemoteExecResult> => {
    executed.push(command)
    if (command.startsWith(blockPrefix)) {
      const gate = Promise.withResolvers<void>()
      activeGates.push({ command, signal, release: () => gate.resolve() })
      await gate.promise
    }
    return { code: 0, stdout: command, stderr: '', signal: null }
  }

  return {
    config: { host, execTimeoutMs: 5_000 },
    connections,
    executed,
    activeGates,
    releaseAll: () => {
      while (activeGates.length > 0) {
        activeGates.shift()!.release()
      }
    },
    connect: async () => {
      const state = { alive: true, closed: false, stdioClosed: 0 }
      connections.push(state)
      return {
        exec: (cmd) => runControlled(cmd),
        execWithInput: (cmd, _input, opts) => runControlled(cmd, opts?.signal),
        execBounded: async (cmd, opts): Promise<RemoteExecBoundedResult> => ({
          ...(await runControlled(cmd, opts.signal)),
          stdoutTruncated: false,
          stderrTruncated: false
        }),
        uploadFile: async (_localPath, remotePath, opts) => {
          await runControlled(`upload:${remotePath}`, opts?.signal)
        },
        readFileChunk: async (path, opts) => {
          await runControlled(`chunk:${path}`, opts.signal)
          return {
            missing: false,
            bytes: Buffer.alloc(0),
            size: 0,
            startOffset: opts.offset,
            nextOffset: opts.offset
          }
        },
        isAlive: async () => state.alive,
        close: async () => {
          state.closed = true
        }
      } as unknown as RemoteSshSession
    }
  }
}

async function saturateQuota(
  client: RemoteSshSession,
  server: ControlledServer
): Promise<Array<Promise<RemoteExecResult>>> {
  const active: Array<Promise<RemoteExecResult>> = []
  for (let i = 0; i < MAX_COMMANDS_PER_CONNECTION; i += 1) {
    active.push(client.exec(`hold:slot-${i}`))
  }
  await Promise.resolve()
  assert.equal(server.activeGates.length, MAX_COMMANDS_PER_CONNECTION)
  return active
}

test('closing client while queued never dispatches its command and keeps other clients running', async () => {
  const server = createControlledServer('queue-close-a')
  const clientA = await connectSharedSshSession(server.config, server.connect)
  const clientB = await connectSharedSshSession(server.config, server.connect)
  const active = await saturateQuota(clientB, server)

  const queuedA = clientA.exec('clientA:must-not-run')
  const queuedB1 = clientB.exec('clientB:first')
  const queuedB2 = clientB.exec('clientB:second')

  await clientA.close()
  await assert.rejects(
    queuedA,
    (error: unknown) =>
      error instanceof CodedError &&
      error.code === 'TRANSPORT_LOST' &&
      /SSH 连接已关闭/.test(error.message)
  )

  server.releaseAll()
  await Promise.all(active)
  const [resB1, resB2] = await Promise.all([queuedB1, queuedB2])

  assert.equal(resB1.stdout, 'clientB:first')
  assert.equal(resB2.stdout, 'clientB:second')
  assert.equal(
    server.executed.filter((cmd) => cmd === 'clientA:must-not-run').length,
    0,
    'queued command from closed client must never execute after quota frees'
  )
  assert.equal(server.connections.length, 1)
  assert.equal(server.connections[0].closed, false)
  await clientB.close()
})

test('closing client in the microtask window after slot grant still skips dispatch and hands off slot', async () => {
  const server = createControlledServer('queue-close-race')
  const clientA = await connectSharedSshSession(server.config, server.connect)
  const clientB = await connectSharedSshSession(server.config, server.connect)
  const active = await saturateQuota(clientB, server)

  const queuedA = clientA.exec('clientA:raced')
  const queuedB = clientB.exec('clientB:after-race')

  // Release one slot (grants synchronously to queuedA), then synchronously close clientA
  // before queuedA's continuation microtask runs.
  server.activeGates.shift()!.release()
  const closePromise = clientA.close()

  await closePromise
  await assert.rejects(
    queuedA,
    (error: unknown) => error instanceof CodedError && error.code === 'TRANSPORT_LOST'
  )

  // Client B must receive the handed-off slot even while the other 5 slots remain held.
  const resultB = await queuedB
  assert.equal(resultB.stdout, 'clientB:after-race')
  assert.equal(
    server.executed.filter((cmd) => cmd === 'clientA:raced').length,
    0,
    'raced clientA command must never execute'
  )

  server.releaseAll()
  await Promise.all(active)
  await clientB.close()
})

test('per-call AbortSignal cancellation while queued prevents dispatch, cleans listeners, and advances next waiter', async () => {
  const server = createControlledServer('queue-abort-signal')
  const client = await connectSharedSshSession(server.config, server.connect)
  const active = await saturateQuota(client, server)

  const controllerBounded = new AbortController()
  const controllerInput = new AbortController()
  const controllerUpload = new AbortController()
  const controllerChunk = new AbortController()
  const preAborted = new AbortController()
  preAborted.abort('already-cancelled')

  await assert.rejects(
    client.execBounded!('pre-aborted', {
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      signal: preAborted.signal
    }),
    (error: unknown) => error instanceof CodedError && error.code === 'ABORTED'
  )

  const queuedBounded = client.execBounded!('aborted-bounded', {
    timeoutMs: 1_000,
    maxOutputBytes: 1_024,
    signal: controllerBounded.signal
  })
  const queuedInput = client.execWithInput!('aborted-input', 'payload', {
    signal: controllerInput.signal
  })
  const queuedUpload = client.uploadFile('/tmp/a', '/remote/a', {
    signal: controllerUpload.signal
  })
  const queuedChunk = client.readFileChunk!('/remote/log', {
    offset: 0,
    maxBytes: 128,
    signal: controllerChunk.signal
  })
  const nextWaiter = client.exec('next-waiter')

  controllerBounded.abort('cancel-bounded')
  controllerInput.abort('cancel-input')
  controllerUpload.abort('cancel-upload')
  controllerChunk.abort('cancel-chunk')

  for (const promise of [queuedBounded, queuedInput, queuedUpload, queuedChunk]) {
    await assert.rejects(
      promise,
      (error: unknown) => error instanceof CodedError && error.code === 'ABORTED'
    )
  }

  for (const ctrl of [controllerBounded, controllerInput, controllerUpload, controllerChunk]) {
    assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0)
  }

  server.releaseAll()
  await Promise.all(active)
  assert.equal((await nextWaiter).stdout, 'next-waiter')

  for (const forbidden of [
    'pre-aborted',
    'aborted-bounded',
    'aborted-input',
    'upload:/remote/a',
    'chunk:/remote/log'
  ]) {
    assert.equal(server.executed.filter((cmd) => cmd === forbidden).length, 0)
  }
  await client.close()
})

test('queue wait timeout is independent of execTimeoutMs and never dispatches after quota frees', async () => {
  const server = createControlledServer('queue-timeout')
  const fastTimeoutClient = await connectSharedSshSession(server.config, server.connect, {
    queueTimeoutMs: 25
  })
  const holderClient = await connectSharedSshSession(server.config, server.connect)
  const active = await saturateQuota(holderClient, server)

  const callController = new AbortController()
  const startedAt = Date.now()
  const timedOutExec = fastTimeoutClient.exec('timed-out:exec')
  const timedOutBounded = fastTimeoutClient.execBounded!('timed-out:bounded', {
    timeoutMs: 5_000,
    maxOutputBytes: 1_024,
    signal: callController.signal
  })

  await assert.rejects(
    timedOutExec,
    (error: unknown) =>
      error instanceof CodedError &&
      error.code === 'TIMEOUT_UNKNOWN' &&
      /排队超时/.test(error.message)
  )
  await assert.rejects(
    timedOutBounded,
    (error: unknown) =>
      error instanceof CodedError &&
      error.code === 'TIMEOUT_UNKNOWN' &&
      /排队超时/.test(error.message)
  )
  assert.ok(Date.now() - startedAt < 2_000, 'queue timeout must not wait for 5s execTimeoutMs')
  assert.equal(getEventListeners(callController.signal, 'abort').length, 0)

  server.releaseAll()
  await Promise.all(active)

  assert.equal(server.executed.filter((cmd) => cmd.startsWith('timed-out:')).length, 0)
  assert.equal((await fastTimeoutClient.exec('after-timeout:ok')).stdout, 'after-timeout:ok')
  await fastTimeoutClient.close()
  await holderClient.close()
})

test('high-frequency sequential and concurrent commands leave empty queue, zero leaked listeners, and no warnings', async () => {
  const server = createControlledServer('stress-loop', { blockPrefix: 'hold:' })
  const client = await connectSharedSshSession(server.config, server.connect)
  const warnings: Error[] = []
  const onWarning = (warning: Error): void => {
    warnings.push(warning)
  }
  process.on('warning', onWarning)
  const sharedSignalController = new AbortController()

  try {
    // 1. High-frequency sequential loop with shared AbortSignal.
    for (let i = 0; i < 200; i += 1) {
      const res = await client.execBounded!(`seq-${i}`, {
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
        signal: sharedSignalController.signal
      })
      assert.equal(res.stdout, `seq-${i}`)
    }
    assert.equal(getEventListeners(sharedSignalController.signal, 'abort').length, 0)

    // 2. High-frequency concurrent burst exceeding MAX_COMMANDS_PER_CONNECTION with mixed cancellations.
    const active = await saturateQuota(client, server)
    const burstPromises: Array<Promise<unknown>> = []
    const cancelControllers: AbortController[] = []
    for (let i = 0; i < 120; i += 1) {
      if (i % 3 === 0) {
        const ctrl = new AbortController()
        cancelControllers.push(ctrl)
        burstPromises.push(
          client.execBounded!(`cancel-${i}`, {
            timeoutMs: 1_000,
            maxOutputBytes: 1_024,
            signal: ctrl.signal
          }).then(
            () => assert.fail(`cancel-${i} should have been aborted`),
            (error: unknown) => {
              assert.ok(error instanceof CodedError && error.code === 'ABORTED')
            }
          )
        )
      } else {
        burstPromises.push(
          client.execBounded!(`burst-${i}`, {
            timeoutMs: 1_000,
            maxOutputBytes: 1_024,
            signal: sharedSignalController.signal
          })
        )
      }
    }
    for (const ctrl of cancelControllers) ctrl.abort('burst-cancel')
    server.releaseAll()
    await Promise.all([...active, ...burstPromises])

    assert.equal(getEventListeners(sharedSignalController.signal, 'abort').length, 0)
    for (const ctrl of cancelControllers) {
      assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0)
    }
    assert.equal(server.executed.filter((cmd) => cmd.startsWith('cancel-')).length, 0)

    // 3. Verify all MAX_COMMANDS_PER_CONNECTION slots are completely free (queue empty).
    const postCheck = await saturateQuota(client, server)
    server.releaseAll()
    await Promise.all(postCheck)
    assert.deepEqual(warnings, [])
  } finally {
    process.off('warning', onWarning)
    await client.close()
  }
})

test('closing client aborts in-flight signal-aware commands and cleans up racing stdio/tunnel opens', async () => {
  const execEntered = Promise.withResolvers<void>()
  const stdioEntered = Promise.withResolvers<void>()
  const tunnelEntered = Promise.withResolvers<void>()
  const execGate = Promise.withResolvers<void>()
  const stdioGate = Promise.withResolvers<void>()
  const tunnelGate = Promise.withResolvers<void>()
  let stdioClosed = 0
  let tunnelClosed = 0
  let observedExecSignal: AbortSignal | undefined
  let observedTunnelSignal: AbortSignal | undefined

  const connect = async (): Promise<RemoteSshSession> =>
    ({
      exec: async () => ({ code: 0, stdout: '', stderr: '', signal: null }),
      execBounded: async (_cmd, opts) => {
        observedExecSignal = opts.signal
        execEntered.resolve()
        await execGate.promise
        return {
          code: 0,
          stdout: '',
          stderr: '',
          signal: null,
          stdoutTruncated: false,
          stderrTruncated: false
        }
      },
      openStdio: async () => {
        stdioEntered.resolve()
        await stdioGate.promise
        const closed = Promise.withResolvers<void>()
        return {
          closed: closed.promise,
          close: async () => {
            stdioClosed += 1
            closed.resolve()
          }
        } as unknown as RemoteStdioProcess
      },
      openReverseTunnel: async (opts) => {
        observedTunnelSignal = opts.signal
        tunnelEntered.resolve()
        await tunnelGate.promise
        const closed = Promise.withResolvers<void>()
        return {
          remotePort: 12345,
          closed: closed.promise,
          close: async () => {
            tunnelClosed += 1
            closed.resolve()
          }
        } satisfies RemoteReverseTunnel
      },
      isAlive: async () => true,
      close: async () => undefined
    }) as unknown as RemoteSshSession

  const client = await connectSharedSshSession({ host: 'close-race-channels' }, connect)
  const callCtrl = new AbortController()
  const inflightExec = client.execBounded!('slow', {
    timeoutMs: 5_000,
    maxOutputBytes: 1_024,
    signal: callCtrl.signal
  })
  const pendingStdio = client.openStdio!('serve')
  const pendingTunnel = client.openReverseTunnel!({ localPort: 8080, signal: callCtrl.signal })
  await Promise.all([execEntered.promise, stdioEntered.promise, tunnelEntered.promise])

  await client.close()
  assert.equal(observedExecSignal?.aborted, true)
  assert.equal(observedTunnelSignal?.aborted, true)
  await assert.rejects(
    inflightExec,
    (error: unknown) => error instanceof CodedError && error.code === 'TRANSPORT_LOST'
  )

  execGate.resolve()
  stdioGate.resolve()
  tunnelGate.resolve()

  await assert.rejects(
    pendingStdio,
    (error: unknown) => error instanceof CodedError && error.code === 'TRANSPORT_LOST'
  )
  await assert.rejects(
    pendingTunnel,
    (error: unknown) => error instanceof CodedError && error.code === 'TRANSPORT_LOST'
  )
  assert.equal(stdioClosed, 1)
  assert.equal(tunnelClosed, 1)
  assert.equal(getEventListeners(callCtrl.signal, 'abort').length, 0)
})

test('closing client rejects in-flight non-signal commands immediately without over-subscribing command slots', async () => {
  const execGates: Array<PromiseWithResolvers<RemoteExecResult>> = []
  const readGate = Promise.withResolvers<string>()
  const readEntered = Promise.withResolvers<void>()
  let activeExecs = 0
  let peakActive = 0
  const executed: string[] = []

  const connect = async (): Promise<RemoteSshSession> =>
    ({
      exec: async (cmd) => {
        executed.push(cmd)
        activeExecs += 1
        peakActive = Math.max(peakActive, activeExecs)
        try {
          if (cmd.startsWith('hold:')) {
            const gate = Promise.withResolvers<RemoteExecResult>()
            execGates.push(gate)
            return await gate.promise
          }
          return { code: 0, stdout: cmd, stderr: '', signal: null }
        } finally {
          activeExecs -= 1
        }
      },
      readTextFile: async (path) => {
        executed.push(`read:${path}`)
        activeExecs += 1
        peakActive = Math.max(peakActive, activeExecs)
        readEntered.resolve()
        try {
          return await readGate.promise
        } finally {
          activeExecs -= 1
        }
      },
      isAlive: async () => true,
      close: async () => undefined
    }) as unknown as RemoteSshSession

  const clientA = await connectSharedSshSession({ host: 'inflight-close-slot' }, connect)
  const clientB = await connectSharedSshSession({ host: 'inflight-close-slot' }, connect)

  // Occupy all MAX_COMMANDS_PER_CONNECTION slots: 1 readTextFile + 1 exec on clientA, remaining on clientB.
  const inflightReadA = clientA.readTextFile('/remote/file')
  const inflightExecA = clientA.exec('hold:clientA')
  const inflightB: Array<Promise<RemoteExecResult>> = []
  for (let i = 0; i < MAX_COMMANDS_PER_CONNECTION - 2; i += 1) {
    inflightB.push(clientB.exec(`hold:clientB-${i}`))
  }
  await readEntered.promise
  await Promise.resolve()
  assert.equal(activeExecs, MAX_COMMANDS_PER_CONNECTION)

  const queuedB = clientB.exec('after-slot-freed')

  // Close clientA while its non-signal exec & readTextFile are still running on the transport.
  await clientA.close()
  await assert.rejects(
    inflightReadA,
    (error: unknown) => error instanceof CodedError && error.code === 'TRANSPORT_LOST'
  )
  await assert.rejects(
    inflightExecA,
    (error: unknown) => error instanceof CodedError && error.code === 'TRANSPORT_LOST'
  )

  // Slots must remain held until the underlying commands actually finish (no over-subscription).
  await Promise.resolve()
  assert.equal(executed.includes('after-slot-freed'), false)
  assert.equal(peakActive, MAX_COMMANDS_PER_CONNECTION)

  // Late rejection on a detached underlying command must release its slot with no unhandledRejection.
  readGate.reject(new Error('late remote failure'))
  assert.equal((await queuedB).stdout, 'after-slot-freed')
  assert.equal(peakActive, MAX_COMMANDS_PER_CONNECTION)

  for (const gate of execGates) {
    gate.resolve({ code: 0, stdout: 'done', stderr: '', signal: null })
  }
  await Promise.all(inflightB)
  await clientB.close()
})

test('retire is idempotent and existing clients reject exec on retired connections while openStdio moves to a live one', async () => {
  const events: ConnectionEvent[] = []
  setConnectionEventSink((event) => events.push(event))
  const connections: Array<{
    alive: boolean
    closeCalls: number
    execCalls: number
    stdioOpened: number
  }> = []

  const connect = async (): Promise<RemoteSshSession> => {
    const state = { alive: true, closeCalls: 0, execCalls: 0, stdioOpened: 0 }
    connections.push(state)
    return {
      exec: async (cmd) => {
        state.execCalls += 1
        return { code: 0, stdout: cmd, stderr: '', signal: null }
      },
      openStdio: async () => {
        state.stdioOpened += 1
        const closed = Promise.withResolvers<void>()
        return {
          closed: closed.promise,
          close: async () => closed.resolve()
        } as unknown as RemoteStdioProcess
      },
      isAlive: async () => state.alive,
      close: async () => {
        state.closeCalls += 1
      }
    } as unknown as RemoteSshSession
  }

  try {
    const config: RemoteConnectionConfig = { host: 'retire-idempotent' }
    const existing = await connectSharedSshSession(config, connect)
    connections[0].alive = false

    // Two concurrent acquires see connection 0 is dead; retire must remain idempotent.
    const [replacementA, replacementB] = await Promise.all([
      connectSharedSshSession(config, connect),
      connectSharedSshSession(config, connect)
    ])

    assert.equal(connections[0].closeCalls, 1)
    assert.equal(
      events.filter((e) => e.target === 'retire-idempotent' && e.change === 'closed').length,
      1
    )
    assert.equal(await existing.isAlive!(), false)

    // Existing client referencing retired connection fails fast on exec without touching dead connection.
    await assert.rejects(
      existing.exec('must-not-run'),
      (error: unknown) => error instanceof CodedError && error.code === 'TRANSPORT_LOST'
    )
    assert.equal(connections[0].execCalls, 0)

    // openStdio must skip the retired primary and acquire a live replacement connection.
    const channel = await existing.openStdio!('serve')
    assert.equal(connections[0].stdioOpened, 0)
    assert.ok(connections.slice(1).some((conn) => conn.stdioOpened === 1))

    await channel.close()
    await existing.close()
    await replacementA.close()
    await replacementB.close()
  } finally {
    setConnectionEventSink(undefined)
  }
})

test('concurrent openStdio burst never exceeds MAX_STDIO_PER_CONNECTION on any connection', async () => {
  const connections: Array<{ active: number; peak: number; opened: number }> = []
  const connect = async (): Promise<RemoteSshSession> => {
    const state = { active: 0, peak: 0, opened: 0 }
    connections.push(state)
    return {
      exec: async () => ({ code: 0, stdout: '', stderr: '', signal: null }),
      openStdio: async () => {
        state.opened += 1
        state.active += 1
        state.peak = Math.max(state.peak, state.active)
        await Promise.resolve()
        const closed = Promise.withResolvers<void>()
        return {
          closed: closed.promise,
          close: async () => {
            state.active -= 1
            closed.resolve()
          }
        } as unknown as RemoteStdioProcess
      },
      isAlive: async () => true,
      close: async () => undefined
    } as unknown as RemoteSshSession
  }

  const session = await connectSharedSshSession({ host: 'concurrent-stdio-cap' }, connect)
  const channels = await Promise.all(
    Array.from({ length: 7 }, (_, index) => session.openStdio!(`serve-${index}`))
  )

  assert.equal(connections.length, 3)
  assert.deepEqual(
    connections.map((c) => c.opened),
    [3, 3, 1]
  )
  for (const conn of connections) {
    assert.ok(conn.peak <= 3, `connection exceeded stdio cap: ${conn.peak}`)
  }

  await Promise.all(channels.map((channel) => channel.close()))
  await session.close()
})

test('queueTimeoutMs 0 succeeds when slot is free, times out when saturated, and post-open tunnel abort uses accurate message', async () => {
  const server = createControlledServer('zero-queue-timeout')
  const zeroTimeoutClient = await connectSharedSshSession(server.config, server.connect, {
    queueTimeoutMs: 0
  })

  // Free slot path succeeds immediately even with queueTimeoutMs: 0.
  assert.equal((await zeroTimeoutClient.exec('free-slot')).stdout, 'free-slot')

  // Saturated path times out without ever dispatching after quota frees.
  const holder = await connectSharedSshSession(server.config, server.connect)
  const active = await saturateQuota(holder, server)
  await assert.rejects(
    zeroTimeoutClient.exec('zero-timeout:blocked'),
    (error: unknown) =>
      error instanceof CodedError &&
      error.code === 'TIMEOUT_UNKNOWN' &&
      /排队超时/.test(error.message)
  )
  server.releaseAll()
  await Promise.all(active)
  assert.equal(server.executed.includes('zero-timeout:blocked'), false)
  await zeroTimeoutClient.close()
  await holder.close()

  // Post-open reverse tunnel abort closes the opened tunnel and avoids the pre-dispatch wording.
  let tunnelClosed = 0
  const tunnelController = new AbortController()
  const tunnelClient = await connectSharedSshSession(
    { host: 'tunnel-post-open-abort' },
    async () =>
      ({
        exec: async () => ({ code: 0, stdout: '', stderr: '', signal: null }),
        openReverseTunnel: async () => {
          // Simulate abort arriving right as openReverseTunnel completes.
          tunnelController.abort('late-cancel')
          const closed = Promise.withResolvers<void>()
          return {
            remotePort: 23456,
            closed: closed.promise,
            close: async () => {
              tunnelClosed += 1
              closed.resolve()
            }
          } satisfies RemoteReverseTunnel
        },
        isAlive: async () => true,
        close: async () => undefined
      }) as unknown as RemoteSshSession
  )
  await assert.rejects(
    tunnelClient.openReverseTunnel!({ localPort: 9000, signal: tunnelController.signal }),
    (error: unknown) =>
      error instanceof CodedError &&
      error.code === 'ABORTED' &&
      !error.message.includes('尚未派发到远端')
  )
  assert.equal(tunnelClosed, 1)
  assert.equal(getEventListeners(tunnelController.signal, 'abort').length, 0)
  await tunnelClient.close()
})

test('rejecting isAlive during acquire releases reserved stdio slot and retires dead connection', async () => {
  const connections: Array<{ failAlive: boolean; closeCalls: number; stdioOpened: number }> = []
  const connect = async (): Promise<RemoteSshSession> => {
    const state = { failAlive: false, closeCalls: 0, stdioOpened: 0 }
    connections.push(state)
    return {
      exec: async () => ({ code: 0, stdout: '', stderr: '', signal: null }),
      openStdio: async () => {
        state.stdioOpened += 1
        const closed = Promise.withResolvers<void>()
        return {
          closed: closed.promise,
          close: async () => closed.resolve()
        } as unknown as RemoteStdioProcess
      },
      isAlive: async () => {
        if (state.failAlive) throw new Error('master probe failed')
        return true
      },
      close: async () => {
        state.closeCalls += 1
      }
    } as unknown as RemoteSshSession
  }

  const config = { host: 'is-alive-reject-stdio' }
  const first = await connectSharedSshSession(config, connect)
  // Occupy all 3 stdio slots on connection 0 so a 4th openStdio probes connection 1 via acquire().
  const firstThree = await Promise.all([
    first.openStdio!('s1'),
    first.openStdio!('s2'),
    first.openStdio!('s3')
  ])
  const fourth = await first.openStdio!('s4')
  assert.equal(connections.length, 2)
  await fourth.close()

  // Make connection 1 reject in isAlive(); next openStdio must retire it, release its reservation, and open connection 2.
  connections[1].failAlive = true
  const replacementChannel = await first.openStdio!('s5')
  assert.equal(connections.length, 3)
  assert.equal(connections[1].closeCalls, 1)
  assert.equal(connections[2].stdioOpened, 1)

  await replacementChannel.close()
  await Promise.all(firstThree.map((ch) => ch.close()))
  await first.close()
})

test('isAlive returns false if close() or retire() occurs while the async liveness probe is in flight', async () => {
  // 1. close() races with in-flight isAlive() probe that eventually resolves true.
  const closeProbeEntered = Promise.withResolvers<void>()
  const closeProbeGate = Promise.withResolvers<boolean>()
  const clientA = await connectSharedSshSession(
    { host: 'is-alive-close-race' },
    async () =>
      ({
        exec: async () => ({ code: 0, stdout: '', stderr: '', signal: null }),
        isAlive: async () => {
          closeProbeEntered.resolve()
          return closeProbeGate.promise
        },
        close: async () => undefined
      }) as unknown as RemoteSshSession
  )
  const aliveDuringClose = clientA.isAlive!()
  await closeProbeEntered.promise
  await clientA.close()
  closeProbeGate.resolve(true)
  assert.equal(await aliveDuringClose, false)

  // 2. retire() races with in-flight isAlive() probe that eventually resolves true.
  let probeCall = 0
  const retireProbeEntered = Promise.withResolvers<void>()
  const retireProbeGate = Promise.withResolvers<boolean>()
  const config: RemoteConnectionConfig = { host: 'is-alive-retire-race' }
  const connect = async (): Promise<RemoteSshSession> =>
    ({
      exec: async () => ({ code: 0, stdout: '', stderr: '', signal: null }),
      isAlive: async () => {
        probeCall += 1
        if (probeCall === 1) {
          retireProbeEntered.resolve()
          return retireProbeGate.promise
        }
        return false
      },
      close: async () => undefined
    }) as unknown as RemoteSshSession

  const existing = await connectSharedSshSession(config, connect)
  const aliveDuringRetire = existing.isAlive!()
  await retireProbeEntered.promise

  // Second connect probes the same primary (probeCall === 2 -> false), retiring it while probe 1 is in flight.
  const replacement = await connectSharedSshSession(config, connect)
  retireProbeGate.resolve(true)
  assert.equal(await aliveDuringRetire, false)

  await existing.close()
  await replacement.close()
})
