import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import {
  HelperWorkspaceHost,
  mapHelperWorkspacePath
} from '../src/main/agent/workspace-host/helper-host'
import {
  HelperRpcCancelledError,
  HelperRpcClient,
  HelperRpcTimeoutError
} from '../src/main/agent/workspace-host/helper-rpc'
import { WorkspaceHostError } from '../src/main/agent/workspace-host/types'
import type { RemoteStdioProcess } from '../src/main/agent/wrappers/remote-ssh-session'
import { errorCodeOf } from '../src/shared/errorCodes'
import { createLocalShellSession } from './helpers/localShellSession'

function frame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(payload.byteLength)
  return Buffer.concat([header, payload])
}

function fakeProcess(): {
  process: RemoteStdioProcess
  requests: PassThrough
  responses: PassThrough
  closeCount: () => number
} {
  const requests = new PassThrough()
  const responses = new PassThrough()
  const stderr = new PassThrough()
  let closes = 0
  let resolveClosed: (result: { code: number | null; signal: string | null }) => void = () => {
    throw new Error('closed promise is not initialized')
  }
  const closed = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    resolveClosed = resolve
  })
  return {
    requests,
    responses,
    closeCount: () => closes,
    process: {
      stdin: requests,
      stdout: responses,
      stderr,
      closed,
      async close() {
        closes += 1
        requests.end()
        responses.end()
        stderr.end()
        resolveClosed({ code: 0, signal: null })
      }
    }
  }
}

interface DecodedRequest {
  jsonrpc: string
  id: number
  method: string
  params: Record<string, unknown>
}

function attachFrameReader(
  stream: PassThrough,
  onFrame: (request: DecodedRequest) => void
): DecodedRequest[] {
  const received: DecodedRequest[] = []
  let buffer = Buffer.alloc(0)
  stream.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.byteLength >= 4) {
      const length = buffer.readUInt32BE(0)
      if (buffer.byteLength < length + 4) return
      const payload = buffer.subarray(4, length + 4)
      buffer = buffer.subarray(length + 4)
      const parsed = JSON.parse(payload.toString('utf8')) as DecodedRequest
      received.push(parsed)
      onFrame(parsed)
    }
  })
  return received
}

test('helper RPC uses big-endian length frames and accepts split responses', async () => {
  const fixture = fakeProcess()
  const client = new HelperRpcClient(fixture.process)
  const requestBytes = new Promise<Buffer>((resolve) => fixture.requests.once('data', resolve))
  const pending = client.request<{ kind: string; size: number }>('fs.stat', { path: 'a.txt' })
  const request = await requestBytes
  const length = request.readUInt32BE(0)
  const body = JSON.parse(request.subarray(4, 4 + length).toString('utf8')) as Record<
    string,
    unknown
  >

  assert.equal(body.jsonrpc, '2.0')
  assert.equal(body.method, 'fs.stat')
  assert.deepEqual(body.params, { path: 'a.txt' })
  const response = frame({ jsonrpc: '2.0', id: body.id, result: { kind: 'file', size: 3 } })
  for (const byte of response) fixture.responses.write(Buffer.from([byte]))
  assert.deepEqual(await pending, { kind: 'file', size: 3 })
  await client.close()
})

test('helper RPC maps structured path errors to WorkspaceHostError', async () => {
  const fixture = fakeProcess()
  const client = new HelperRpcClient(fixture.process)
  fixture.requests.once('data', (request: Buffer) => {
    const body = JSON.parse(request.subarray(4).toString('utf8')) as { id: number }
    fixture.responses.write(
      frame({
        jsonrpc: '2.0',
        id: body.id,
        error: {
          code: -32602,
          message: 'outside root',
          data: { code: 'PATH_OUTSIDE_ROOT' }
        }
      })
    )
  })

  await assert.rejects(client.request('fs.stat', { path: '../outside' }), (error) => {
    assert.ok(error instanceof WorkspaceHostError)
    assert.equal(error.code, 'PATH_OUTSIDE_ROOT')
    return true
  })
  await client.close()
})

test('helper write keeps old helpers compatible or surfaces unsupported ifAbsent clearly', async () => {
  const fixture = fakeProcess()
  const host = new HelperWorkspaceHost(
    createLocalShellSession(),
    fixture.process,
    {} as ConstructorParameters<typeof HelperWorkspaceHost>[2],
    async () => [],
    undefined,
    { remoteRoot: '/workspace', canonicalRoot: '/workspace' }
  )

  const legacyRequest = new Promise<Buffer>((resolve) => fixture.requests.once('data', resolve))
  const legacyWrite = host.fs.writeAtomic('legacy.bin', Buffer.from([0]), { ifAbsent: false })
  const legacyFrame = await legacyRequest
  const legacyBody = JSON.parse(
    legacyFrame.subarray(4, legacyFrame.readUInt32BE(0) + 4).toString('utf8')
  ) as { id: number; params: Record<string, unknown> }
  assert.equal('ifAbsent' in legacyBody.params, false)
  fixture.responses.write(
    frame({ jsonrpc: '2.0', id: legacyBody.id, result: { hash: '0'.repeat(64) } })
  )
  await legacyWrite

  const unsupportedRequest = new Promise<Buffer>((resolve) =>
    fixture.requests.once('data', resolve)
  )
  const unsupportedWrite = host.fs.writeAtomic('new.bin', Buffer.from([0]), { ifAbsent: true })
  const unsupportedFrame = await unsupportedRequest
  const unsupportedBody = JSON.parse(
    unsupportedFrame.subarray(4, unsupportedFrame.readUInt32BE(0) + 4).toString('utf8')
  ) as { id: number; params: Record<string, unknown> }
  assert.equal(unsupportedBody.params.ifAbsent, true)
  fixture.responses.write(
    frame({
      jsonrpc: '2.0',
      id: unsupportedBody.id,
      error: {
        code: -32602,
        message: 'invalid method parameters: json: unknown field "ifAbsent"',
        data: { code: 'INVALID_ARGUMENT' }
      }
    })
  )
  await assert.rejects(unsupportedWrite, (error) => {
    assert.ok(error instanceof WorkspaceHostError)
    assert.equal(error.code, 'INVALID_ARGUMENT')
    assert.match(error.message, /does not support create-only atomic writes/)
    return true
  })
  await host.close()
})

test('helper transport maps an absolute workspace alias into the canonical root', () => {
  assert.equal(
    mapHelperWorkspacePath('/workspace/link/nested/file.txt', '/workspace/link', '/srv/project'),
    '/srv/project/nested/file.txt'
  )
  assert.equal(
    mapHelperWorkspacePath('/srv/project/nested/file.txt', '/workspace/link', '/srv/project'),
    '/srv/project/nested/file.txt'
  )
  assert.throws(
    () => mapHelperWorkspacePath('/workspace/outside', '/workspace/link', '/srv/project'),
    { code: 'PATH_OUTSIDE_ROOT' }
  )
  for (const path of ['ssh://cluster/project', '~/project', '../project']) {
    assert.throws(() => mapHelperWorkspacePath(path, '/workspace/link', '/srv/project'), {
      code: 'PATH_OUTSIDE_ROOT'
    })
  }
})

test('helper RPC rejects a malicious response length before allocating its payload', async () => {
  const fixture = fakeProcess()
  const client = new HelperRpcClient(fixture.process, { maxFrameBytes: 128 })
  const requestWritten = new Promise<void>((resolve) =>
    fixture.requests.once('data', () => resolve())
  )
  const pending = client.request('fs.stat', { path: 'a.txt' })
  await requestWritten
  const header = Buffer.alloc(4)
  header.writeUInt32BE(129)
  fixture.responses.write(header)

  await assert.rejects(pending, /response frame is too large/)
  assert.equal(client.pendingCount, 0)
  await client.close()
})

test('helper RPC pre-aborted signal rejects before dispatch with zero frames written', async () => {
  const fixture = fakeProcess()
  const frames: DecodedRequest[] = attachFrameReader(fixture.requests, (request) => {
    fixture.responses.write(
      frame({ jsonrpc: '2.0', id: request.id, result: { kind: 'file', size: 1 } })
    )
  })
  const client = new HelperRpcClient(fixture.process)
  const reason = new Error('cancelled before dispatch')
  const controller = new AbortController()
  controller.abort(reason)

  for (const cancellable of [false, true]) {
    await assert.rejects(
      client.request(
        'exec.run',
        { command: ['echo', 'nope'] },
        { signal: controller.signal, cancellable }
      ),
      (error) => {
        assert.ok(error instanceof HelperRpcCancelledError)
        assert.equal(error.code, 'HELPER_RPC_CANCELLED')
        assert.equal(error.stage, 'before-send')
        assert.equal(error.dispatched, false)
        assert.equal(error.cause, reason)
        return true
      }
    )
  }

  assert.equal(frames.length, 0)
  assert.equal(client.pendingCount, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)

  // Verify request ID was not consumed by pre-aborted calls and connection still works.
  await client.request('fs.stat', { path: 'ok.txt' })
  assert.equal(frames.length, 1)
  assert.equal(frames[0]?.id, 1)
  assert.equal(client.pendingCount, 0)
  await client.close()
})

test('helper RPC in-flight non-cancellable abort settles immediately, ignores late response, and keeps connection healthy', async () => {
  const fixture = fakeProcess()
  const disconnects: Error[] = []
  const frames = attachFrameReader(fixture.requests, () => undefined)
  const client = new HelperRpcClient(fixture.process, {
    onDisconnect: (error) => disconnects.push(error)
  })

  const controller = new AbortController()
  const reason = new Error('stop waiting')
  const pending = client.request('fs.stat', { path: 'slow.txt' }, { signal: controller.signal })
  assert.equal(frames.length, 1)
  assert.equal(client.pendingCount, 1)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1)

  controller.abort(reason)
  await assert.rejects(pending, (error) => {
    assert.ok(error instanceof HelperRpcCancelledError)
    assert.equal(error.stage, 'in-flight')
    assert.equal(error.dispatched, true)
    assert.equal(error.cause, reason)
    return true
  })
  assert.equal(frames.length, 1, 'non-cancellable abort must not send exec.cancel')
  assert.equal(client.pendingCount, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.equal(disconnects.length, 0)

  // Late response for cancelled request id=1 is silently ignored while next request succeeds.
  const followUp = client.request<{ kind: string; size: number }>('fs.stat', { path: 'next.txt' })
  assert.equal(frames.length, 2)
  fixture.responses.write(
    frame({ jsonrpc: '2.0', id: frames[0]!.id, result: { kind: 'file', size: 999 } })
  )
  fixture.responses.write(
    frame({ jsonrpc: '2.0', id: frames[1]!.id, result: { kind: 'file', size: 7 } })
  )
  assert.deepEqual(await followUp, { kind: 'file', size: 7 })
  assert.equal(disconnects.length, 0)
  assert.equal(client.pendingCount, 0)
  await client.close()
})

test('helper RPC in-flight cancellable abort settles locally when remote ignores exec.cancel and ignores late response', async () => {
  const fixture = fakeProcess()
  const disconnects: Error[] = []
  let runId = 0
  let statId = 0
  const frames = attachFrameReader(fixture.requests, (request) => {
    if (request.method === 'exec.run') {
      runId = request.id
    } else if (request.method === 'fs.stat') {
      statId = request.id
    } else if (request.method === 'exec.cancel') {
      // Acknowledge control-plane cancel RPC, but intentionally ignore terminating exec.run.
      fixture.responses.write(
        frame({ jsonrpc: '2.0', id: request.id, result: { cancelled: false } })
      )
    }
  })

  const client = new HelperRpcClient(fixture.process, {
    cancelTimeoutMs: 40,
    onDisconnect: (error) => disconnects.push(error)
  })
  const controller = new AbortController()
  const reason = new Error('user stopped run')

  const runPromise = client.request(
    'exec.run',
    { command: ['sleep', '60'], cwd: '.' },
    { signal: controller.signal, cancellable: true }
  )
  const statPromise = client.request<{ kind: string; size: number }>('fs.stat', { path: 'a.txt' })
  assert.equal(client.pendingCount, 2)

  controller.abort(reason)
  await assert.rejects(runPromise, (error) => {
    assert.ok(error instanceof HelperRpcCancelledError)
    assert.equal(error.stage, 'in-flight')
    assert.equal(error.dispatched, true)
    assert.equal(error.cause, reason)
    return true
  })

  const cancelFrame = frames.find((entry) => entry.method === 'exec.cancel')
  assert.ok(cancelFrame)
  assert.deepEqual(cancelFrame.params, { requestId: runId })
  assert.equal(
    disconnects.length,
    0,
    'responsive control-plane cancel must not trip circuit breaker'
  )
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)

  // Late response for the already-settled cancelled exec.run must not affect concurrent fs.stat.
  fixture.responses.write(
    frame({
      jsonrpc: '2.0',
      id: runId,
      result: { stdout: 'late', stderr: '', code: 0, signal: null, truncated: false }
    })
  )
  fixture.responses.write(frame({ jsonrpc: '2.0', id: statId, result: { kind: 'file', size: 12 } }))
  assert.deepEqual(await statPromise, { kind: 'file', size: 12 })
  assert.equal(client.pendingCount, 0)
  await client.close()
})

test('helper RPC settles immediately when remote rejects exec.cancel without tripping circuit breaker', async () => {
  const fixture = fakeProcess()
  const disconnects: Error[] = []
  attachFrameReader(fixture.requests, (request) => {
    if (request.method === 'exec.cancel') {
      fixture.responses.write(
        frame({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32601, message: 'method not found: exec.cancel' }
        })
      )
    }
  })

  const client = new HelperRpcClient(fixture.process, {
    cancelTimeoutMs: 5_000,
    onDisconnect: (error) => disconnects.push(error)
  })
  const controller = new AbortController()
  const started = performance.now()
  const pending = client.request(
    'exec.run',
    { command: ['sleep', '60'], cwd: '.' },
    { signal: controller.signal, cancellable: true }
  )
  controller.abort()

  await assert.rejects(pending, (error) => {
    assert.ok(error instanceof HelperRpcCancelledError)
    assert.equal(error.stage, 'in-flight')
    assert.equal(error.dispatched, true)
    return true
  })
  assert.ok(
    performance.now() - started < 1_000,
    'explicit exec.cancel rejection should settle locally without waiting full cancelTimeoutMs'
  )
  assert.equal(disconnects.length, 0)
  assert.equal(client.pendingCount, 0)
  await client.close()
})

test('helper RPC control-plane exec.cancel timeout triggers circuit breaker and rejects remaining pending requests', async () => {
  const fixture = fakeProcess()
  const disconnects: Error[] = []
  const frames = attachFrameReader(fixture.requests, () => {
    // Wedged remote helper: responds to nothing, including exec.cancel.
  })

  const client = new HelperRpcClient(fixture.process, {
    cancelTimeoutMs: 40,
    onDisconnect: (error) => disconnects.push(error)
  })

  const controller = new AbortController()
  const runPromise = client.request(
    'exec.run',
    { command: ['sleep', '60'], cwd: '.' },
    { signal: controller.signal, cancellable: true }
  )
  const otherPending = client.request('fs.stat', { path: 'blocked.txt' })
  assert.equal(client.pendingCount, 2)

  controller.abort(new Error('cancel hung command'))

  await assert.rejects(runPromise, (error) => {
    assert.ok(error instanceof HelperRpcCancelledError)
    assert.equal(error.stage, 'in-flight')
    assert.equal(error.dispatched, true)
    return true
  })
  await assert.rejects(otherPending, (error) => {
    assert.ok(error instanceof HelperRpcTimeoutError)
    assert.equal(error.method, 'exec.cancel')
    assert.equal(error.timeoutMs, 40)
    return true
  })

  assert.equal(
    frames.some((entry) => entry.method === 'exec.cancel'),
    true
  )
  assert.equal(disconnects.length, 1)
  assert.ok(disconnects[0] instanceof HelperRpcTimeoutError)
  assert.equal(disconnects[0].method, 'exec.cancel')
  assert.ok(fixture.closeCount() >= 1)
  assert.equal(client.pendingCount, 0)

  await assert.rejects(
    client.request('fs.stat', { path: 'after-breaker.txt' }),
    /remote helper connection is closed/
  )
  assert.equal(client.pendingCount, 0)
})

test('helper RPC timeout settles locally, cleans up timers and abort listeners, and ignores late response', async () => {
  const fixture = fakeProcess()
  const disconnects: Error[] = []
  const frames = attachFrameReader(fixture.requests, () => undefined)
  const client = new HelperRpcClient(fixture.process, {
    defaultTimeoutMs: 30,
    onDisconnect: (error) => disconnects.push(error)
  })

  const controller = new AbortController()
  const timedOut = client.request('fs.stat', { path: 'hung.txt' }, { signal: controller.signal })
  assert.equal(client.pendingCount, 1)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1)

  await assert.rejects(timedOut, (error) => {
    assert.ok(error instanceof HelperRpcTimeoutError)
    assert.equal(error.code, 'HELPER_RPC_TIMEOUT')
    assert.equal(error.method, 'fs.stat')
    assert.equal(error.timeoutMs, 30)
    return true
  })

  assert.equal(client.pendingCount, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.equal(disconnects.length, 0)

  // Late response for timed-out id=1 is ignored; timeoutMs: null opts out of defaultTimeoutMs.
  const optedOut = client.request<{ kind: string; size: number }>(
    'fs.stat',
    { path: 'slow-allowed.txt' },
    { timeoutMs: null }
  )
  await delay(50)
  fixture.responses.write(
    frame({ jsonrpc: '2.0', id: frames[0]!.id, result: { kind: 'file', size: 1 } })
  )
  fixture.responses.write(
    frame({ jsonrpc: '2.0', id: frames[1]!.id, result: { kind: 'file', size: 42 } })
  )
  assert.deepEqual(await optedOut, { kind: 'file', size: 42 })
  assert.equal(client.pendingCount, 0)
  await client.close()
})

test('HelperWorkspaceHost distinguishes pre-send vs in-flight cancellation for exec.run and spawnBackground', async () => {
  const fixture = fakeProcess()
  const frames = attachFrameReader(fixture.requests, (request) => {
    if (request.method === 'exec.cancel') {
      fixture.responses.write(
        frame({ jsonrpc: '2.0', id: request.id, result: { cancelled: true } })
      )
    }
  })
  const disconnects: Error[] = []
  const host = new HelperWorkspaceHost(
    createLocalShellSession(),
    fixture.process,
    {} as ConstructorParameters<typeof HelperWorkspaceHost>[2],
    async () => [],
    (error) => disconnects.push(error),
    { remoteRoot: '/workspace', canonicalRoot: '/workspace' },
    { cancelTimeoutMs: 40, defaultTimeoutMs: 30 }
  )

  // 1. In-flight abort on exec.run when remote fails to confirm termination rejects with in-flight error.
  const runController = new AbortController()
  const inFlightRun = host.exec.run(['sleep', '60'], { cwd: '.', signal: runController.signal })
  runController.abort(new Error('stop foreground'))
  await assert.rejects(inFlightRun, (error) => {
    assert.ok(error instanceof HelperRpcCancelledError)
    assert.equal(error.stage, 'in-flight')
    assert.equal(error.dispatched, true)
    return true
  })

  // 2. In-flight abort on spawnBackground rejects with in-flight error without sending exec.cancel or fabricating a handle.
  const bgController = new AbortController()
  const beforeBgCount = frames.length
  const inFlightBg = host.exec.spawnBackground(['sleep', '60'], {
    cwd: '.',
    signal: bgController.signal
  })
  bgController.abort(new Error('stop background start'))
  await assert.rejects(inFlightBg, (error) => {
    assert.ok(error instanceof HelperRpcCancelledError)
    assert.equal(error.stage, 'in-flight')
    assert.equal(error.dispatched, true)
    return true
  })
  assert.equal(
    frames.slice(beforeBgCount).filter((entry) => entry.method === 'exec.cancel').length,
    0
  )

  // 3. Non-exec.run RPCs enforce defaultTimeoutMs (30ms) while exec.run opts out (timeoutMs: null).
  await assert.rejects(host.fs.stat('hung.txt'), (error) => {
    assert.ok(error instanceof HelperRpcTimeoutError)
    assert.equal(error.method, 'fs.stat')
    assert.equal(error.timeoutMs, 30)
    assert.equal(errorCodeOf(error), 'TIMEOUT_UNKNOWN')
    return true
  })
  const slowRun = host.exec.run(['echo', 'slow'], { cwd: '.' })
  const slowFrame = frames.at(-1)
  assert.equal(slowFrame?.method, 'exec.run')
  await delay(50)
  fixture.responses.write(
    frame({
      jsonrpc: '2.0',
      id: slowFrame!.id,
      result: { stdout: 'slow\n', stderr: '', code: 0, signal: null, truncated: false }
    })
  )
  const slowResult = await slowRun
  assert.equal(slowResult.stdout, 'slow\n')
  assert.equal(disconnects.length, 0)
  await host.close()
})

test('helper RPC wedged exec.cancel timeout trips circuit breaker atomically with no other pending requests', async () => {
  const fixture = fakeProcess()
  const disconnects: Error[] = []
  attachFrameReader(fixture.requests, () => {
    // Wedged remote: responds to neither exec.run nor exec.cancel.
  })
  const client = new HelperRpcClient(fixture.process, {
    cancelTimeoutMs: 40,
    onDisconnect: (error) => disconnects.push(error)
  })

  const controller = new AbortController()
  const runPromise = client.request(
    'exec.run',
    { command: ['sleep', '60'], cwd: '.' },
    { signal: controller.signal, cancellable: true }
  )
  controller.abort(new Error('cancel wedged sole request'))

  await assert.rejects(runPromise, (error) => {
    assert.ok(error instanceof HelperRpcCancelledError)
    assert.equal(error.stage, 'in-flight')
    assert.equal(error.dispatched, true)
    return true
  })

  // Must already be tripped & drained immediately when runPromise rejects (no race window).
  assert.equal(disconnects.length, 1)
  assert.ok(disconnects[0] instanceof HelperRpcTimeoutError)
  assert.equal(disconnects[0].method, 'exec.cancel')
  assert.equal(client.pendingCount, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('helper RPC validates invalid timeoutMs, defaultTimeoutMs, and cancelTimeoutMs', async () => {
  const fixture = fakeProcess()
  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => new HelperRpcClient(fixture.process, { defaultTimeoutMs: invalid }),
      RangeError
    )
    assert.throws(
      () => new HelperRpcClient(fixture.process, { cancelTimeoutMs: invalid }),
      RangeError
    )
  }

  const client = new HelperRpcClient(fixture.process)
  const frames = attachFrameReader(fixture.requests, () => undefined)
  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      client.request('fs.stat', { path: 'a.txt' }, { timeoutMs: invalid }),
      RangeError
    )
  }
  assert.equal(frames.length, 0)
  assert.equal(client.pendingCount, 0)
  await client.close()
})

test('helper RPC handles synchronous stdin.write throws in request and dispatchCancel cleanly', async () => {
  const writeFailure = new Error('stdin write exploded')

  // 1. Synchronous write failure on a normal request cleans up pending, timers, and abort listeners.
  const firstFixture = fakeProcess()
  const firstClient = new HelperRpcClient(firstFixture.process, { defaultTimeoutMs: 500 })
  firstFixture.requests.write = (() => {
    throw writeFailure
  }) as unknown as PassThrough['write']
  const firstController = new AbortController()
  await assert.rejects(
    firstClient.request('fs.stat', { path: 'x.txt' }, { signal: firstController.signal }),
    (error) => error === writeFailure
  )
  assert.equal(firstClient.pendingCount, 0)
  assert.equal(getEventListeners(firstController.signal, 'abort').length, 0)
  await firstClient.close()

  // 2. Synchronous write failure on exec.cancel settles the aborted request immediately without leaks.
  const secondFixture = fakeProcess()
  const disconnects: Error[] = []
  const secondClient = new HelperRpcClient(secondFixture.process, {
    cancelTimeoutMs: 5_000,
    onDisconnect: (error) => disconnects.push(error)
  })
  const originalWrite = secondFixture.requests.write.bind(secondFixture.requests)
  let writes = 0
  secondFixture.requests.write = ((...args: Parameters<PassThrough['write']>) => {
    writes += 1
    if (writes === 2) throw writeFailure
    return originalWrite(...args)
  }) as unknown as PassThrough['write']

  const secondController = new AbortController()
  const runPromise = secondClient.request(
    'exec.run',
    { command: ['sleep', '10'], cwd: '.' },
    { signal: secondController.signal, cancellable: true }
  )
  secondController.abort(new Error('abort with failing cancel write'))
  await assert.rejects(runPromise, (error) => {
    assert.ok(error instanceof HelperRpcCancelledError)
    assert.equal(error.stage, 'in-flight')
    assert.equal(error.dispatched, true)
    return true
  })
  assert.equal(secondClient.pendingCount, 0)
  assert.equal(getEventListeners(secondController.signal, 'abort').length, 0)
  assert.equal(disconnects.length, 0)
  await secondClient.close()
})

test('helper RPC close() while exec.cancel is in flight causes no unhandled rejection or disconnect', async () => {
  const fixture = fakeProcess()
  const disconnects: Error[] = []
  attachFrameReader(fixture.requests, () => undefined)
  const client = new HelperRpcClient(fixture.process, {
    cancelTimeoutMs: 50,
    onDisconnect: (error) => disconnects.push(error)
  })

  const controller = new AbortController()
  const runPromise = client.request(
    'exec.run',
    { command: ['sleep', '60'], cwd: '.' },
    { signal: controller.signal, cancellable: true }
  )
  controller.abort(new Error('abort before close'))
  assert.equal(client.pendingCount, 2)

  await client.close()
  await assert.rejects(runPromise, /remote helper connection is closed/)
  await delay(70)
  assert.equal(disconnects.length, 0)
  assert.equal(client.pendingCount, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('helper RPC handles exec.run resolving normally while exec.cancel is still in flight', async () => {
  const fixture = fakeProcess()
  const disconnects: Error[] = []
  let runId = 0
  let cancelId = 0
  attachFrameReader(fixture.requests, (request) => {
    if (request.method === 'exec.run') runId = request.id
    if (request.method === 'exec.cancel') cancelId = request.id
  })
  const client = new HelperRpcClient(fixture.process, {
    cancelTimeoutMs: 50,
    onDisconnect: (error) => disconnects.push(error)
  })

  const controller = new AbortController()
  const runPromise = client.request<{ code: number }>(
    'exec.run',
    { command: ['echo', 'done'], cwd: '.' },
    { signal: controller.signal, cancellable: true }
  )
  controller.abort(new Error('racy abort'))
  assert.ok(runId > 0)
  assert.ok(cancelId > 0)

  // exec.run completes before exec.cancel ack arrives.
  fixture.responses.write(frame({ jsonrpc: '2.0', id: runId, result: { code: 0 } }))
  assert.deepEqual(await runPromise, { code: 0 })

  // exec.cancel ack arrives afterward; Phase 2 cancelTimer must not be armed and no double-settle occurs.
  fixture.responses.write(frame({ jsonrpc: '2.0', id: cancelId, result: { cancelled: false } }))
  await delay(70)
  assert.equal(disconnects.length, 0)
  assert.equal(client.pendingCount, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  await client.close()
})

test('helper RPC errors expose structured errorCode compatible with errorCodeOf()', () => {
  const preCancel = new HelperRpcCancelledError('before-send')
  const inFlightCancel = new HelperRpcCancelledError('in-flight', new Error('stop'))
  const timeout = new HelperRpcTimeoutError('fs.stat', 5_000)

  assert.equal(errorCodeOf(preCancel), 'ABORTED')
  assert.equal(errorCodeOf(inFlightCancel), 'ABORTED')
  assert.equal(errorCodeOf(timeout), 'TIMEOUT_UNKNOWN')
})
