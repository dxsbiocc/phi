import assert from 'node:assert/strict'
import test from 'node:test'

import {
  KernelSessionFactory,
  type KernelSessionClient,
  type KernelSessionConnection
} from '../src/main/agent/engine/kernel-session-factory'
import {
  connectSharedSshSession,
  MAX_COMMANDS_PER_CONNECTION
} from '../src/main/agent/wrappers/shared-ssh-connection'
import type { RemoteSshSession } from '../src/main/agent/wrappers/remote-ssh-session'

const TEST_MODEL = {
  provider: 'openai',
  id: 'gpt-4o',
  name: 'GPT-4o',
  api: 'openai-responses',
  baseUrl: 'https://api.openai.com/v1',
  reasoning: false,
  input: ['text'] as Array<'text' | 'image'>,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 4096
}

function createFakeKernelClient(): KernelSessionClient {
  let seq = 0
  return {
    request: async (method: string) => {
      if (method === 'session.create' || method === 'session.open') {
        const id = `ks-${++seq}`
        return {
          sessionId: id,
          sessionFile: `/remote/${id}/journal.jsonl`,
          state: { sessionId: id, isStreaming: false, pendingMessageCount: 0 }
        }
      }
      if (method === 'session.close') return { closed: true }
      if (method === 'session.snapshot') {
        return { sessionId: `ks-${seq}`, isStreaming: false, pendingMessageCount: 0 }
      }
      return {}
    },
    subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    onRequest: () => () => undefined,
    onHostRequest: () => () => undefined
  } as unknown as KernelSessionClient
}

function createFakeSshSession(
  onExec: (cmd: string) => Promise<{ code: number; stdout: string; stderr: string }>
): RemoteSshSession {
  return {
    exec: onExec,
    readTextFile: async () => '',
    writeTextFile: async () => undefined,
    mkdirp: async () => undefined,
    exists: async () => true,
    uploadFile: async () => undefined,
    isAlive: async () => true,
    close: async () => undefined
  }
}

test('KernelSessionFactory closes an idle host after idleHostTtlMs when all bindings are disposed', async () => {
  let launchCount = 0
  let closeCount = 0

  const factory = new KernelSessionFactory({
    idleHostTtlMs: 30,
    launchRemote: async (): Promise<KernelSessionConnection> => {
      launchCount += 1
      return {
        client: createFakeKernelClient(),
        greeting: {
          kernelInstanceId: `ki-${launchCount}`,
          protocol: { major: 1, minor: 4 },
          capabilities: []
        },
        configuredBeforeHello: true,
        runtimeRoot: '/remote/runtime',
        close: async () => {
          closeCount += 1
        }
      }
    }
  })

  try {
    const driver = await factory.create(
      {
        sessionId: 'logical-1',
        cwd: '/data/p1',
        agentDir: '/tmp/agent',
        model: TEST_MODEL,
        sessionManager: { type: 'in-memory' },
        remoteProject: {
          projectId: 'p1',
          phiSessionId: 'phi-1',
          location: {
            kind: 'ssh',
            hostProfileId: 'gpu-idle-test',
            remoteRoot: '/data/p1',
            canonicalRoot: '/data/p1'
          }
        }
      },
      new AbortController().signal,
      {
        event: () => undefined,
        state: () => undefined
      }
    )

    assert.equal(launchCount, 1)
    assert.equal(factory.activeHostCount(), 1)
    assert.equal(closeCount, 0)

    await driver.dispose()
    // Still alive right after dispose, waiting for idleHostTtlMs.
    assert.equal(closeCount, 0)

    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(closeCount, 1)
    assert.equal(factory.activeHostCount(), 0)
  } finally {
    await factory.stop()
  }
})

test('KernelSessionFactory cancels pending idle host close when a new session attaches in time', async () => {
  let launchCount = 0
  let closeCount = 0

  const factory = new KernelSessionFactory({
    idleHostTtlMs: 60,
    launchRemote: async (): Promise<KernelSessionConnection> => {
      launchCount += 1
      return {
        client: createFakeKernelClient(),
        greeting: {
          kernelInstanceId: `ki-${launchCount}`,
          protocol: { major: 1, minor: 4 },
          capabilities: []
        },
        configuredBeforeHello: true,
        runtimeRoot: '/remote/runtime',
        close: async () => {
          closeCount += 1
        }
      }
    }
  })

  const makeParams = (id: string): PhiSessionCreateParams => ({
    sessionId: `logical-${id}`,
    cwd: `/data/${id}`,
    agentDir: '/tmp/agent',
    model: TEST_MODEL,
    sessionManager: { type: 'in-memory' as const },
    remoteProject: {
      projectId: id,
      phiSessionId: `phi-${id}`,
      location: {
        kind: 'ssh' as const,
        hostProfileId: 'gpu-reuse-test',
        remoteRoot: `/data/${id}`,
        canonicalRoot: `/data/${id}`
      }
    }
  })

  try {
    const d1 = await factory.create(makeParams('1'), new AbortController().signal, {
      event: () => undefined,
      state: () => undefined
    })
    await d1.dispose()

    // Re-attach before idleHostTtlMs expires.
    await new Promise((resolve) => setTimeout(resolve, 15))
    const d2 = await factory.create(makeParams('2'), new AbortController().signal, {
      event: () => undefined,
      state: () => undefined
    })

    // Wait past the original TTL; host must remain open and reused.
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(launchCount, 1)
    assert.equal(closeCount, 0)
    assert.equal(factory.activeHostCount(), 1)

    await d2.dispose()
  } finally {
    await factory.stop()
  }
})

test('connectSharedSshSession with allowCommandOverflow avoids starvation when primary command slots are saturated', async () => {
  const host = `gpu-overflow-${Date.now()}`
  let connectCount = 0
  const releaseBlockers: Array<() => void> = []

  const fakeConnect = async (): Promise<RemoteSshSession> => {
    const id = ++connectCount
    return createFakeSshSession(async (cmd) => {
      if (cmd.startsWith('block-')) {
        await new Promise<void>((resolve) => releaseBlockers.push(resolve))
      }
      return { code: 0, stdout: `conn-${id}:${cmd}`, stderr: '' }
    })
  }

  const bgClient = await connectSharedSshSession({ host }, fakeConnect)
  // Saturate all MAX_COMMANDS_PER_CONNECTION slots on connection #1.
  const saturated = Array.from({ length: MAX_COMMANDS_PER_CONNECTION }, (_, i) =>
    bgClient.exec(`block-${i}`)
  )
  // Give microtasks a tick so all 6 slots are reserved on connection #1.
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(connectCount, 1)

  // Interactive directory browser / project creation uses allowCommandOverflow: true
  // and must complete immediately via overflow connection #2 instead of starving.
  const interactiveClient = await connectSharedSshSession({ host }, fakeConnect, {
    allowCommandOverflow: true
  })
  const browseResult = await interactiveClient.exec('list-dir')
  assert.equal(connectCount, 2)
  assert.equal(browseResult.stdout, 'conn-2:list-dir')

  // Overflow is capped at 2 connections even if another overflow client connects.
  const secondInteractive = await connectSharedSshSession({ host }, fakeConnect, {
    allowCommandOverflow: true
  })
  const browseResult2 = await secondInteractive.exec('list-dir-2')
  assert.equal(connectCount, 2)
  assert.equal(browseResult2.stdout, 'conn-2:list-dir-2')

  releaseBlockers.forEach((fn) => fn())
  await Promise.all(saturated)
  await Promise.all([bgClient.close(), interactiveClient.close(), secondInteractive.close()])
})

test('concurrent connectSharedSshSession calls coalesce in-flight isAlive probes into one check', async () => {
  const host = `gpu-alive-coalesce-${Date.now()}`
  let aliveCalls = 0
  let releaseAlive!: () => void

  const fakeConnect = async (): Promise<RemoteSshSession> => ({
    ...createFakeSshSession(async () => ({ code: 0, stdout: 'ok', stderr: '' })),
    isAlive: async () => {
      aliveCalls += 1
      await new Promise<void>((resolve) => {
        releaseAlive = resolve
      })
      return true
    }
  })

  // First caller opens connection (no isAlive needed on fresh connect).
  const initial = await connectSharedSshSession({ host }, fakeConnect)
  assert.equal(aliveCalls, 0)

  // Launch 8 concurrent callers reusing the same server; they must coalesce into 1 isAlive probe.
  const burst = Array.from({ length: 8 }, () => connectSharedSshSession({ host }, fakeConnect))
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(aliveCalls, 1)

  releaseAlive()
  const clients = await Promise.all(burst)
  assert.equal(aliveCalls, 1)

  await Promise.all([initial.close(), ...clients.map((c) => c.close())])
})
