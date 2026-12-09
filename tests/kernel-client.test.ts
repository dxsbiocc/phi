import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import {
  KERNEL_EVENT_INTERACTION_CANCELLED,
  encodeFrame,
  parseFrame,
  type HostResponseFrame,
  type JsonValue
} from '../src/shared/kernel-protocol'
import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import {
  KERNEL_RPC_ABORTED_REASON,
  KERNEL_RPC_TIMEOUT_REASON,
  KernelClientError,
  KernelProtocolClient,
  launchLocalKernel,
  spawnKernelStdio,
  type KernelClientTransport
} from '../src/main/agent/engine/kernel-client'

class PairedTransport implements FrameTransport, KernelClientTransport {
  peer?: PairedTransport
  private readonly lineListeners = new Set<(line: string) => void>()
  private readonly closeListeners = new Set<() => void>()

  send(line: string): void {
    const peer = this.peer
    if (!peer) throw new Error('Transport is not paired')
    queueMicrotask(() => {
      for (const listener of peer.lineListeners) listener(line)
    })
  }

  onLine(callback: (line: string) => void): void {
    this.lineListeners.add(callback)
  }

  onClose(callback: () => void): void {
    this.closeListeners.add(callback)
  }

  close(): void {
    for (const listener of this.closeListeners) listener()
    for (const listener of this.peer?.closeListeners ?? []) listener()
  }
}

function pair(): [PairedTransport, PairedTransport] {
  const client = new PairedTransport()
  const server = new PairedTransport()
  client.peer = server
  server.peer = client
  return [client, server]
}

test('kernel client negotiates, correlates requests, events, and contextual host replies', async () => {
  const [clientTransport, serverTransport] = pair()
  const core: KernelProtocolCore = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    handlers: {
      async 'session.snapshot'(_params, _context, request) {
        const host = await core.requestHost(
          'settings.nextActionSuggestionsEnabled',
          {},
          { sessionId: request.sessionId, agentRunId: 'run-1' }
        )
        return {
          sessionId: request.sessionId ?? 'missing',
          messages: [host],
          cwd: '/tmp/client-test'
        }
      }
    }
  })
  core.attachTransport(serverTransport, { trusted: true })
  const client = new KernelProtocolClient(clientTransport)
  const events: string[] = []
  client.onEvent((event) => events.push(event.type))
  client.registerHostCapability('settings.nextActionSuggestionsEnabled', (params, context) => {
    assert.deepEqual(params, {})
    assert.equal(context.sessionId, 'session-1')
    assert.equal(context.agentRunId, 'run-1')
    assert.ok(context.signal instanceof AbortSignal)
    return false
  })

  const greeting = await client.hello({
    hostCapabilities: ['settings.nextActionSuggestionsEnabled']
  })
  assert.equal(client.controllerGeneration, greeting.controllerGeneration)
  const snapshot = await client.request('session.snapshot', {}, { sessionId: 'session-1' })
  assert.deepEqual(snapshot, {
    sessionId: 'session-1',
    messages: [false],
    cwd: '/tmp/client-test',
    pendingApprovalIds: []
  })
  core.emitEvent('session.event', { type: 'agent_start' }, { sessionId: 'session-1' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(events, ['session.event'])
  await client.close()
})

test('kernel client rejects unknown host capability registration', () => {
  const [clientTransport] = pair()
  const client = new KernelProtocolClient(clientTransport)

  assert.throws(
    () => client.registerHostHandler('desktop.snapshot', () => null),
    /Unknown kernel host capability: desktop\.snapshot/
  )
})

test('kernel client emits bounded progress frames only for progressive capabilities', async () => {
  const [clientTransport, serverTransport] = pair()
  const client = new KernelProtocolClient(clientTransport)
  const progress: JsonValue[] = []
  serverTransport.onLine((line) => {
    const frame = parseFrame(line)
    if ('kind' in frame && frame.kind === 'host.progress') progress.push(frame.progress)
  })
  client.registerHostCapability('mcp.desktop.call', async (_params, context) => {
    assert.equal(typeof context.progress, 'function')
    context.progress?.({ content: [{ type: 'text', text: 'working' }] })
    return { content: [{ type: 'text', text: 'done' }] }
  })
  serverTransport.send(
    encodeFrame({
      kind: 'host.request',
      id: 'host-progress-1',
      capability: 'mcp.desktop.call',
      params: {
        bindingId: 'binding-1',
        toolCallId: 'tool-call-1',
        name: 'mcp__fake__work',
        signature: 'a'.repeat(64),
        input: {}
      },
      sessionId: 'session-1',
      runId: 'run-1'
    })
  )
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(progress, [{ content: [{ type: 'text', text: 'working' }] }])
  await client.close()
})

test('kernel client rejects invalid host params before invoking the handler', async () => {
  const [clientTransport, serverTransport] = pair()
  const client = new KernelProtocolClient(clientTransport)
  const responses: HostResponseFrame[] = []
  let calls = 0
  serverTransport.onLine((line) => {
    const frame = parseFrame(line)
    if ('kind' in frame && frame.kind === 'host.response') responses.push(frame)
  })
  client.registerHostCapability('mcp.openAuthUrl', () => {
    calls += 1
    return null
  })

  serverTransport.send(
    encodeFrame({
      kind: 'host.request',
      id: 'host-invalid-params',
      capability: 'mcp.openAuthUrl',
      params: { id: 'connector-without-url' }
    })
  )
  await new Promise<void>((resolve) => setImmediate(resolve))

  assert.equal(calls, 0)
  assert.equal(responses.length, 1)
  assert.equal(responses[0].ok, false)
  if (!responses[0].ok) {
    assert.equal(responses[0].error.code, 'INVALID_PARAMS')
    assert.deepEqual(responses[0].error.detail, { path: 'url' })
  }
  await client.close()
})

test('kernel client compatibility handler normalizes undefined results to null', async () => {
  const [clientTransport, serverTransport] = pair()
  const client = new KernelProtocolClient(clientTransport)
  const responses: HostResponseFrame[] = []
  serverTransport.onLine((line) => {
    const frame = parseFrame(line)
    if ('kind' in frame && frame.kind === 'host.response') responses.push(frame)
  })
  client.registerHostHandler('browser.cancel', () => undefined)

  serverTransport.send(
    encodeFrame({
      kind: 'host.request',
      id: 'host-void-result',
      capability: 'browser.cancel',
      params: {
        originSessionId: 'runtime-session-1',
        requestId: 'browser-request-1',
        toolCallId: 'browser-tool-1'
      }
    })
  )
  await new Promise<void>((resolve) => setImmediate(resolve))

  assert.deepEqual(responses, [
    { kind: 'host.response', id: 'host-void-result', ok: true, result: null }
  ])
  await client.close()
})

test('kernel client aborts the matching host handler on interaction cancellation', async () => {
  const [clientTransport, serverTransport] = pair()
  const client = new KernelProtocolClient(clientTransport)
  const responses: HostResponseFrame[] = []
  let resolveStarted!: () => void
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve
  })
  let receivedSignal: AbortSignal | undefined
  serverTransport.onLine((line) => {
    const frame = parseFrame(line)
    if ('kind' in frame && frame.kind === 'host.response') responses.push(frame)
  })
  client.registerHostCapability('agentInteraction.request', (_params, context) => {
    assert.equal(context.sessionId, 'session-1')
    assert.equal(context.runId, 'run-1')
    receivedSignal = context.signal
    resolveStarted()
    return new Promise((resolve) => {
      context.signal.addEventListener(
        'abort',
        () => resolve({ requestId: 'interaction-1', answers: [], cancelled: true }),
        { once: true }
      )
    })
  })

  serverTransport.send(
    encodeFrame({
      kind: 'host.request',
      id: 'host-interaction-1',
      capability: 'agentInteraction.request',
      params: {
        runtimeSessionId: 'runtime-session-1',
        questions: [
          {
            question: 'Continue?',
            header: 'Choice',
            options: [
              { label: 'Yes', description: 'Continue the run.' },
              { label: 'No', description: 'Stop the run.' }
            ]
          }
        ]
      },
      sessionId: 'session-1',
      runId: 'run-1'
    })
  )
  await started
  serverTransport.send(
    encodeFrame({
      kind: 'event',
      seq: 1,
      type: KERNEL_EVENT_INTERACTION_CANCELLED,
      payload: {
        kind: 'host',
        id: 'host-interaction-1',
        sessionId: 'session-1',
        runId: 'run-1',
        reason: 'run ended'
      },
      sessionId: 'session-1',
      runId: 'run-1'
    })
  )
  await new Promise<void>((resolve) => setImmediate(resolve))

  assert.equal(receivedSignal?.aborted, true)
  assert.equal((receivedSignal?.reason as Error).message, 'run ended')
  assert.deepEqual(responses, [])
  await client.close()
})

test('kernel client maps protocol failures to typed errors', async () => {
  const [clientTransport, serverTransport] = pair()
  const core = new KernelProtocolCore({ kernelVersion: 'test', ompVersion: 'test' })
  core.attachTransport(serverTransport, { trusted: true })
  const client = new KernelProtocolClient(clientTransport)
  await client.hello()

  await assert.rejects(
    client.request('session.snapshot', {}, { sessionId: 'missing' }),
    (error: unknown) => {
      assert.ok(error instanceof KernelClientError)
      assert.equal(error.code, 'CAPABILITY_UNAVAILABLE')
      return true
    }
  )
  await client.close()
})

test('tagged local kernel stdio separates unrelated stdout from protocol frames', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-noisy-kernel-'))
  const entry = join(root, 'noisy-kernel.cjs')
  writeFileSync(
    entry,
    `const { createInterface } = require('node:readline');
     const prefix = process.env.PHI_KERNEL_STDIO_FRAMES === '1' ? '\\nPHI-KERNEL ' : '';
     let request = 0;
     createInterface({input: process.stdin}).on('line', (line) => {
       const { id } = JSON.parse(line);
       request += 1;
       if (request === 2) process.stdout.write('dependency output without a line ending');
       const result = request === 1 ? {controllerGeneration:1} : {sessions:[]};
       const payload = request === 3 ? 'broken frame' : JSON.stringify({kind:'response', id, ok:true, result});
       process.stdout.write(prefix + payload + '\\n');
     });`
  )
  const kernel = spawnKernelStdio({ bunExecutable: process.execPath, entry, taggedOutput: true })
  try {
    await kernel.client.hello()
    assert.deepEqual(await kernel.client.request('sessions.list', {}), { sessions: [] })
    await assert.rejects(kernel.client.request('sessions.list', {}), /Frame is not valid JSON/)
  } finally {
    await kernel.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test(
  'stdio adapter spawns the kernel and reserves stderr for diagnostics',
  { timeout: 15_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'phi-kernel-client-'))
    const diagnostics: string[] = []
    const kernel = spawnKernelStdio({
      cwd: resolve('.'),
      env: { ...process.env, PI_CODING_AGENT_DIR: root },
      onDiagnostic: (text) => diagnostics.push(text)
    })
    try {
      const greeting = await kernel.client.hello()
      assert.ok(greeting.capabilities.includes('session.create'))
      assert.equal(kernel.client.controllerGeneration, 1)
      assert.ok(diagnostics.every((line) => !line.includes('"kind":"response"')))
    } finally {
      await kernel.close()
      rmSync(root, { recursive: true, force: true })
    }
  }
)

test(
  'local launcher negotiates a source kernel before returning it',
  { timeout: 60_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'phi-local-kernel-source-'))
    const kernel = await launchLocalKernel({
      sourceMode: true,
      agentDir: root,
      cwd: resolve('.')
    })
    try {
      assert.equal(kernel.client.controllerGeneration, kernel.greeting.controllerGeneration)
      assert.ok(kernel.greeting.capabilities.includes('session.create'))
      assert.ok(kernel.process.pid)
    } finally {
      try {
        // close() escalates after 900 ms, which a loaded host can exceed, so wait for EOF here.
        const closed = once(kernel.process, 'close')
        kernel.process.stdin.end()
        const [code] = await closed
        assert.equal(code, 0)
        assert.equal((await kernel.close()).action, 'already-exited')
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  }
)

test(
  'local launcher executes a compiled path, keeps diagnostics off stdout, and kills within budget',
  { timeout: 10_000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'phi-local-kernel-compiled-'))
    const executable = join(root, 'phi-kernel')
    const previousSecret = process.env.PHI_LOCAL_LAUNCH_SECRET
    process.env.PHI_LOCAL_LAUNCH_SECRET = 'must-not-reach-explicit-env'
    t.after(() => {
      if (previousSecret === undefined) delete process.env.PHI_LOCAL_LAUNCH_SECRET
      else process.env.PHI_LOCAL_LAUNCH_SECRET = previousSecret
    })
    const executableContent = `#!/usr/bin/env bun
import { createInterface } from 'node:readline'

process.stderr.write('compiled kernel ')
setTimeout(() => process.stderr.write('diagnostic\\n'), 10)
const lines = createInterface({ input: process.stdin })
lines.once('line', (line) => {
  const request = JSON.parse(line)
  process.stdout.write(JSON.stringify({
    kind: 'response',
    id: request.id,
    ok: true,
    result: {
      protocol: { major: 1, minor: 0 },
      kernel: { version: process.env.PHI_LOCAL_LAUNCH_SECRET ?? 'compiled-test', ompVersion: 'compiled-test' },
      kernelInstanceId: 'compiled-test-kernel',
      controllerGeneration: 1,
      capabilities: ['session.create'],
      lastSeq: 0
    }
  }) + '\\n')
  process.on('SIGTERM', () => undefined)
  setInterval(() => undefined, 60_000)
})
`
    const nativeContent = 'compiled fixture native\n'
    writeFileSync(executable, executableContent, { mode: 0o700 })
    writeFileSync(join(root, 'pi_natives.darwin-arm64.node'), nativeContent)
    writeFileSync(
      join(root, 'manifest.json'),
      JSON.stringify({
        phiVersion: 'compiled-test',
        ompVersion: 'compiled-test',
        nativeVersion: 'compiled-test',
        bunVersion: 'compiled-test',
        target: 'darwin-arm64',
        files: [
          {
            name: 'phi-kernel',
            role: 'kernel',
            sha256: createHash('sha256').update(executableContent).digest('hex'),
            size: Buffer.byteLength(executableContent)
          },
          {
            name: 'pi_natives.darwin-arm64.node',
            role: 'native',
            sha256: createHash('sha256').update(nativeContent).digest('hex'),
            size: Buffer.byteLength(nativeContent)
          }
        ]
      })
    )
    const diagnostics: string[] = []
    let confirmDiagnostic!: () => void
    const diagnosticReceived = new Promise<void>((resolveDiagnostic) => {
      confirmDiagnostic = resolveDiagnostic
    })
    const kernel = await launchLocalKernel({
      package: { directory: root, target: 'darwin-arm64', phiVersion: 'compiled-test' },
      agentDir: root,
      env: { PATH: process.env.PATH },
      onDiagnostic: (text) => {
        diagnostics.push(text)
        confirmDiagnostic()
      }
    })

    try {
      await diagnosticReceived
      assert.equal(kernel.greeting.kernel.version, 'compiled-test')
      assert.equal(kernel.client.controllerGeneration, 1)
      assert.deepEqual(diagnostics, ['compiled kernel diagnostic\n'])

      const startedAt = Date.now()
      const outcome = await kernel.close()
      assert.equal(outcome.action, 'sigkill')
      assert.equal(outcome.signal, 'SIGKILL')
      assert.ok(Date.now() - startedAt < 2_500)
      assert.deepEqual(await kernel.close(), outcome)
    } finally {
      if (kernel.process.exitCode === null && kernel.process.signalCode === null) {
        kernel.process.kill('SIGKILL')
      }
      rmSync(root, { recursive: true, force: true })
    }
  }
)

test('kernel client enforces per-request timeoutMs, ignores late responses, and applies no blanket timeout when omitted', async () => {
  const [clientTransport, serverTransport] = pair()
  const receivedFrames: Array<{ id: string; method: string }> = []
  serverTransport.onLine((line) => {
    const frame = parseFrame(line)
    if (!('kind' in frame) || frame.kind !== 'request') return
    receivedFrames.push({ id: frame.id, method: frame.method })
    if (frame.method === 'kernel.hello') {
      serverTransport.send(
        encodeFrame({
          kind: 'response',
          id: frame.id,
          ok: true,
          result: {
            protocol: { major: 1, minor: 2 },
            kernel: { version: 'test', ompVersion: 'test' },
            kernelInstanceId: 'inst-timeout-test',
            controllerGeneration: 1,
            capabilities: [],
            lastSeq: 0,
            runtime: { home: '/tmp', agentDir: '/tmp/agent' }
          }
        })
      )
      return
    }
    if (frame.method === 'session.snapshot') {
      // Deliberately reply AFTER the 25ms client timeout to verify late response is ignored.
      const timer = setTimeout(() => {
        serverTransport.send(
          encodeFrame({
            kind: 'response',
            id: frame.id,
            ok: true,
            result: { sessionId: 's1', cwd: '/tmp', messages: [] }
          })
        )
      }, 60)
      timer.unref?.()
      return
    }
    if (frame.method === 'agentRuns.wait') {
      // No timeoutMs passed: must wait without blanket cutoff and succeed.
      const timer = setTimeout(() => {
        serverTransport.send(
          encodeFrame({
            kind: 'response',
            id: frame.id,
            ok: true,
            result: { run: { runId: 'r1', state: 'done' }, timedOut: false }
          })
        )
      }, 50)
      timer.unref?.()
    }
  })

  const client = new KernelProtocolClient(clientTransport)
  await client.hello({ timeoutMs: 200 })

  // 1. Timed-out control RPC rejects with typed KernelClientError and cleans pending map.
  await assert.rejects(
    client.request('session.snapshot', {}, { sessionId: 's1' }, { timeoutMs: 25 }),
    (error: unknown) => {
      assert.ok(error instanceof KernelClientError)
      assert.equal(error.code, 'INTERNAL')
      assert.deepEqual(error.detail, {
        reason: KERNEL_RPC_TIMEOUT_REASON,
        method: 'session.snapshot',
        timeoutMs: 25
      })
      return true
    }
  )
  assert.equal(client.pendingRequestCount, 0)

  // 2. Late response arriving after timeout must be silently ignored, and omitting timeoutMs has no blanket cutoff.
  const waited = await client.request('agentRuns.wait', { runId: 'r1' }, { sessionId: 's1' })
  assert.deepEqual(waited, { run: { runId: 'r1', state: 'done' }, timedOut: false })
  await new Promise<void>((resolve) => setTimeout(resolve, 30))
  assert.equal(client.pendingRequestCount, 0)

  // 3. subscribe() honors per-request timeoutMs as well.
  await assert.rejects(client.subscribe(0, { timeoutMs: 20 }), (error: unknown) => {
    assert.ok(error instanceof KernelClientError)
    assert.equal(error.code, 'INTERNAL')
    assert.deepEqual(error.detail, {
      reason: KERNEL_RPC_TIMEOUT_REASON,
      method: 'events.subscribe',
      timeoutMs: 20
    })
    return true
  })
  assert.equal(client.pendingRequestCount, 0)

  // 4. hello() also honors timeoutMs on a wedged peer.
  const [wedgedClientTransport] = pair()
  const wedgedClient = new KernelProtocolClient(wedgedClientTransport)
  await assert.rejects(wedgedClient.hello({ timeoutMs: 20 }), (error: unknown) => {
    assert.ok(error instanceof KernelClientError)
    assert.equal(error.code, 'INTERNAL')
    assert.deepEqual(error.detail, {
      reason: KERNEL_RPC_TIMEOUT_REASON,
      method: 'kernel.hello',
      timeoutMs: 20
    })
    return true
  })
  assert.equal(wedgedClient.pendingRequestCount, 0)

  await client.close()
  await wedgedClient.close()
})

test('kernel client pre-aborted signal sends zero frames and post-settle cleans abort listeners', async () => {
  const [clientTransport, serverTransport] = pair()
  const sentMethods: string[] = []
  let pendingResponseId: string | undefined
  serverTransport.onLine((line) => {
    const frame = parseFrame(line)
    if (!('kind' in frame) || frame.kind !== 'request') return
    sentMethods.push(frame.method)
    if (frame.method === 'kernel.hello') {
      serverTransport.send(
        encodeFrame({
          kind: 'response',
          id: frame.id,
          ok: true,
          result: {
            protocol: { major: 1, minor: 2 },
            kernel: { version: 'test', ompVersion: 'test' },
            kernelInstanceId: 'inst-abort-test',
            controllerGeneration: 1,
            capabilities: [],
            lastSeq: 0,
            runtime: { home: '/tmp', agentDir: '/tmp/agent' }
          }
        })
      )
      return
    }
    if (frame.method === 'sessions.list') {
      serverTransport.send(
        encodeFrame({ kind: 'response', id: frame.id, ok: true, result: { sessions: [] } })
      )
      return
    }
    pendingResponseId = frame.id
  })

  const client = new KernelProtocolClient(clientTransport)
  await client.hello()
  sentMethods.length = 0

  // 1. Pre-aborted signal sends 0 frames.
  const preAborted = new AbortController()
  preAborted.abort(new Error('already cancelled'))
  await assert.rejects(
    client.request('sessions.list', {}, {}, { signal: preAborted.signal }),
    (error: unknown) => {
      assert.ok(error instanceof KernelClientError)
      assert.equal(error.code, 'CANCELLED')
      assert.equal(error.message, 'already cancelled')
      assert.deepEqual(error.detail, {
        reason: KERNEL_RPC_ABORTED_REASON,
        method: 'sessions.list'
      })
      return true
    }
  )
  assert.deepEqual(sentMethods, [])
  assert.equal(client.pendingRequestCount, 0)

  // 2. Normal settlement removes its AbortSignal listener cleanly.
  const trackedController = new AbortController()
  let activeListeners = 0
  const originalAdd = trackedController.signal.addEventListener.bind(trackedController.signal)
  const originalRemove = trackedController.signal.removeEventListener.bind(trackedController.signal)
  trackedController.signal.addEventListener = ((...args: Parameters<typeof originalAdd>) => {
    activeListeners += 1
    return originalAdd(...args)
  }) as typeof originalAdd
  trackedController.signal.removeEventListener = ((...args: Parameters<typeof originalRemove>) => {
    activeListeners -= 1
    return originalRemove(...args)
  }) as typeof originalRemove

  await client.request(
    'sessions.list',
    {},
    {},
    { timeoutMs: 60_000, signal: trackedController.signal }
  )
  assert.equal(activeListeners, 0, 'normal settlement must remove abort listener')
  assert.equal(client.pendingRequestCount, 0)

  // 3. Mid-flight abort rejects cleanly, removes pending entry, and ignores late reply.
  const inflightAbort = new AbortController()
  const inflight = client.request(
    'agentRuns.wait',
    { runId: 'r-abort' },
    { sessionId: 's1' },
    { signal: inflightAbort.signal }
  )
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(client.pendingRequestCount, 1)
  inflightAbort.abort(new Error('caller stopped waiting'))
  await assert.rejects(inflight, (error: unknown) => {
    assert.ok(error instanceof KernelClientError)
    assert.equal(error.code, 'CANCELLED')
    assert.equal(error.message, 'caller stopped waiting')
    return true
  })
  assert.equal(client.pendingRequestCount, 0)
  if (pendingResponseId) {
    serverTransport.send(
      encodeFrame({
        kind: 'response',
        id: pendingResponseId,
        ok: true,
        result: { run: { runId: 'r-abort', state: 'done' }, timedOut: false }
      })
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  assert.equal(client.pendingRequestCount, 0)

  await client.close()
})

test('kernel client fails closed on invalid timeoutMs (0, negative, NaN, Infinity) sending zero frames', async () => {
  const [clientTransport, serverTransport] = pair()
  const sentMethods: string[] = []
  serverTransport.onLine((line) => {
    const frame = parseFrame(line)
    if (!('kind' in frame) || frame.kind !== 'request') return
    sentMethods.push(frame.method)
    if (frame.method === 'kernel.hello') {
      serverTransport.send(
        encodeFrame({
          kind: 'response',
          id: frame.id,
          ok: true,
          result: {
            protocol: { major: 1, minor: 2 },
            kernel: { version: 'test', ompVersion: 'test' },
            kernelInstanceId: 'inst-invalid-timeout',
            controllerGeneration: 1,
            capabilities: [],
            lastSeq: 0,
            runtime: { home: '/tmp', agentDir: '/tmp/agent' }
          }
        })
      )
    }
  })

  const client = new KernelProtocolClient(clientTransport)
  await client.hello()
  sentMethods.length = 0

  await assert.rejects(
    client.request('sessions.list', {}, {}, { timeoutMs: 0 }),
    (error: unknown) => {
      assert.ok(error instanceof KernelClientError)
      assert.equal(error.code, 'INTERNAL')
      assert.deepEqual(error.detail, {
        reason: KERNEL_RPC_TIMEOUT_REASON,
        method: 'sessions.list',
        timeoutMs: 0
      })
      return true
    }
  )

  for (const invalid of [
    -1,
    -100,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY
  ]) {
    await assert.rejects(
      client.request('sessions.list', {}, {}, { timeoutMs: invalid }),
      (error: unknown) => {
        assert.ok(error instanceof KernelClientError)
        assert.equal(error.code, 'INVALID_PARAMS')
        assert.deepEqual(error.detail, {
          reason: 'invalid_rpc_timeout',
          method: 'sessions.list'
        })
        return true
      }
    )
  }

  assert.deepEqual(sentMethods, [], 'invalid timeoutMs must fail closed before sending any frame')
  assert.equal(client.pendingRequestCount, 0)
  await client.close()
})

test('KernelProtocolClient.close fires closeListeners safely, memoizes transport.close even after handleClose, and guards mid-send host errors', async () => {
  // 1. close() invokes closeListeners even if one throws, and concurrent close() awaits the same transport.close() promise.
  {
    const closeGate = Promise.withResolvers<void>()
    let transportCloseCalls = 0
    const transport: KernelClientTransport = {
      send: () => undefined,
      onLine: () => undefined,
      onClose: () => undefined,
      close: () => {
        transportCloseCalls += 1
        return closeGate.promise
      }
    }
    const client = new KernelProtocolClient(transport)
    const fired: string[] = []
    client.onClose(() => {
      fired.push('throwing')
      throw new Error('listener boom')
    })
    client.onClose(() => {
      fired.push('second')
    })
    const c1 = client.close()
    const c2 = client.close()
    assert.deepEqual(fired, ['throwing', 'second'])
    assert.equal(transportCloseCalls, 1)
    let settled = false
    void Promise.all([c1, c2]).then(() => {
      settled = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(settled, false, 'both concurrent close() calls must await transport.close()')
    closeGate.resolve()
    await Promise.all([c1, c2])
    assert.equal(settled, true)
    assert.equal(transportCloseCalls, 1)
  }

  // 2. close() called AFTER handleClose() still awaits transport.close().
  {
    const closeGate = Promise.withResolvers<void>()
    let onCloseCb: (() => void) | undefined
    let transportCloseCalls = 0
    const transport: KernelClientTransport = {
      send: () => undefined,
      onLine: () => undefined,
      onClose: (cb) => {
        onCloseCb = cb
      },
      close: () => {
        transportCloseCalls += 1
        return closeGate.promise
      }
    }
    const client = new KernelProtocolClient(transport)
    let listenerCount = 0
    client.onClose(() => {
      listenerCount += 1
    })
    onCloseCb?.()
    assert.equal(listenerCount, 1)
    assert.equal(transportCloseCalls, 0)
    const closing = client.close()
    assert.equal(transportCloseCalls, 1)
    closeGate.resolve()
    await closing
    assert.equal(listenerCount, 1, 'close listener must only fire once')
  }

  // 3. handleHostRequest and sendHostError never emit unhandled rejections when transport.send throws or client closes.
  {
    let onLineCb: ((line: string) => void) | undefined
    const transport: KernelClientTransport = {
      send: () => {
        throw new Error('Kernel stdio transport is closed.')
      },
      onLine: (cb) => {
        onLineCb = cb
      },
      onClose: () => undefined
    }
    const client = new KernelProtocolClient(transport)
    client.registerHostCapability('browser.cancel', async () => null)

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      // Valid capability where send throws when delivering result
      onLineCb?.(
        encodeFrame({
          kind: 'host.request',
          id: 'hr-1',
          capability: 'browser.cancel',
          params: {}
        })
      )
      // Unknown capability where sendHostError triggers throwing transport.send
      onLineCb?.(
        encodeFrame({
          kind: 'host.request',
          id: 'hr-2',
          capability: 'unknown.capability' as never,
          params: {}
        })
      )
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
      assert.deepEqual(unhandled, [])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    await client.close()
  }
})
