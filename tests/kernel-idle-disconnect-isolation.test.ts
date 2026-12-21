import test from 'node:test'
import assert from 'node:assert/strict'

import type { KernelEventFrame, KernelHelloResult } from '../src/shared/kernel-protocol'
import { KernelSessionFactory } from '../src/main/agent/engine/kernel-session-factory'
import type {
  KernelSessionClient,
  KernelSessionConnection
} from '../src/main/agent/engine/kernel-session-support'
import type { RoutedSessionSink } from '../src/main/agent/engine/session-routing-engine'

function createFakeClient(instanceId = 'inst-1'): {
  client: KernelSessionClient
  triggerClose(): void
  emit(event: KernelEventFrame): void
} {
  const closeListeners = new Set<() => void>()
  const eventListeners = new Set<(event: KernelEventFrame) => void>()
  const greeting: KernelHelloResult = {
    protocol: { major: 1, minor: 3 },
    kernelVersion: '0.3.4',
    kernelInstanceId: instanceId,
    lastSeq: 0,
    capabilities: []
  }
  const client: KernelSessionClient = {
    greeting,
    subscribe: async () => undefined,
    request: async (method, params) => {
      if (method === 'events.subscribe') return { replayGap: false, lastSeq: 0 }
      if (method === 'session.create' || method === 'session.open') {
        const sessionId =
          typeof params?.sessionId === 'string' && params.sessionId
            ? params.sessionId
            : 'ks-remote-1'
        return {
          sessionId,
          state: {
            isStreaming: false,
            thinkingLevel: 'medium',
            sessionFile: `phi-session:${sessionId}`
          }
        }
      }
      if (method === 'session.snapshot') {
        return {
          sessionId: 'ks-remote-1',
          state: { isStreaming: false, thinkingLevel: 'medium' },
          hasPendingAsyncWork: false,
          pendingApprovalIds: []
        }
      }
      if (method === 'session.state') {
        return { isStreaming: false, thinkingLevel: 'medium' }
      }
      if (method === 'session.prompt') {
        return { runId: 'run-after-reconnect' }
      }
      if (method === 'session.dispose') return {}
      return {}
    },
    registerHostHandler: () => () => undefined,
    onEvent: (listener) => {
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    },
    onClose: (listener) => {
      closeListeners.add(listener)
      return () => closeListeners.delete(listener)
    },
    close: async () => undefined
  }
  return {
    client,
    triggerClose: () => {
      for (const listener of [...closeListeners]) listener()
    },
    emit: (event) => {
      for (const listener of [...eventListeners]) listener(event)
    }
  }
}

function remoteParams(sessionId: string, projectId: string): PhiSessionCreateParams {
  return {
    sessionId,
    cwd: `/srv/work/${projectId}`,
    agentDir: '/tmp/phi-agent',
    model: { provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1', reasoning: false },
    sessionManager: { kind: 'memory' as const, cwd: `/srv/work/${projectId}` },
    remoteProject: {
      projectId,
      location: {
        kind: 'ssh' as const,
        hostProfileId: 'gpu-host-1',
        canonicalRoot: `/srv/work/${projectId}`,
        displayPath: `/srv/work/${projectId}`
      }
    }
  }
}

test('idle remote sessions do not emit chat error notices or eager reconnect on network disconnect, and still allow idle reaping & lazy reconnect', async () => {
  const clients: ReturnType<typeof createFakeClient>[] = []
  const disconnected: Array<{ hostKey: string; projectIds: readonly string[]; error?: Error }> = []

  const factory = new KernelSessionFactory({
    launchRemote: async () => {
      const fake = createFakeClient('inst-1')
      clients.push(fake)
      const connection: KernelSessionConnection = {
        client: fake.client,
        greeting: fake.client.greeting,
        close: async () => undefined
      }
      return connection
    },
    onHostDisconnected: (info) => {
      disconnected.push(info)
    }
  })

  const eventsA: Array<Record<string, unknown>> = []
  const eventsB: Array<Record<string, unknown>> = []
  const makeSink = (bucket: Array<Record<string, unknown>>): RoutedSessionSink => ({
    event: (ev) => bucket.push(ev as Record<string, unknown>),
    state: () => undefined
  })

  const driverA = await factory.create(
    remoteParams('sess-a', 'proj-a'),
    new AbortController().signal,
    makeSink(eventsA)
  )
  const driverB = await factory.create(
    remoteParams('sess-b', 'proj-b'),
    new AbortController().signal,
    makeSink(eventsB)
  )

  assert.equal(clients.length, 1, 'both remote projects share the host connection')

  // Simulate network drop while both sessions are idle.
  clients[0].triggerClose()
  await new Promise((resolve) => setTimeout(resolve, 20))

  // Must not burn SSH retries while offline or inject error notices into chat timelines.
  assert.equal(clients.length, 1, 'idle host disconnect must not trigger eager reconnect retries')
  assert.equal(
    eventsA.some((ev) => ev.type === 'notice' && ev.level === 'error'),
    false,
    'idle session A must not receive a chat error notice'
  )
  assert.equal(
    eventsB.some((ev) => ev.type === 'notice' && ev.level === 'error'),
    false,
    'idle session B must not receive a chat error notice'
  )
  assert.equal(disconnected.length, 1)
  assert.equal(disconnected[0].hostKey, 'ssh:gpu-host-1')
  assert.deepEqual([...disconnected[0].projectIds].sort(), ['proj-a', 'proj-b'])

  // Idle reaper probe must return false without triggering a reconnect.
  assert.equal(await driverA.hasActiveAsyncWork(), false)
  assert.equal(await driverB.hasActiveAsyncWork(), false)
  assert.equal(clients.length, 1, 'hasActiveAsyncWork must not wake a disconnected idle host')

  // When the user later sends a prompt, the host lazily reconnects.
  const promptPromise = driverA.prompt('hello after reconnect')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(clients.length, 2, 'prompt must lazily reconnect the host')
  clients[1].emit({
    kind: 'event',
    seq: 1,
    type: 'run.completed',
    sessionId: 'ks-remote-1',
    runId: 'run-after-reconnect',
    payload: { runId: 'run-after-reconnect', status: 'completed' }
  })
  await promptPromise

  await factory.stop()
})

test('interruptHost marks drivers non-live and reports host disconnect without injecting kernel error notices into chat timelines', async () => {
  const disconnected: Array<{ hostKey: string; projectIds: readonly string[]; error?: Error }> = []
  const factory = new KernelSessionFactory({
    launchRemote: async () => {
      const fake = createFakeClient('inst-1')
      return {
        client: fake.client,
        greeting: fake.client.greeting,
        close: async () => undefined
      }
    },
    onHostDisconnected: (info) => {
      disconnected.push(info)
    }
  })

  const received: Array<Record<string, unknown>> = []
  const driver = await factory.create(
    remoteParams('sess-idle', 'proj-idle'),
    new AbortController().signal,
    {
      event: (ev) => received.push(ev as Record<string, unknown>),
      state: () => undefined
    }
  )

  const err = new Error('SSH connection failed')
  factory.interruptHost('ssh:gpu-host-1', err)

  assert.equal(driver.isLive, false)
  assert.equal(driver.interruption(), err)
  assert.equal(
    received.some((ev) => ev.type === 'notice' && ev.level === 'error'),
    false,
    'interruptHost must not inject kernel error notices into chat timelines'
  )
  assert.equal(disconnected.length, 1)
  assert.equal(disconnected[0].error, err)
  assert.deepEqual(disconnected[0].projectIds, ['proj-idle'])

  await factory.stop()
})
