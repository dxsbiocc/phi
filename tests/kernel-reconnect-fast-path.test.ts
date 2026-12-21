import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'

import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import {
  createAppKernelSessionLaunchers,
  createSharedConnectLease,
  remoteCapabilityRollbackEnvironment
} from '../src/main/agent/app-kernel-session-launchers'
import {
  reattachRemoteKernel,
  type LaunchedRemoteKernel,
  type LaunchRemoteKernelOptions,
  type ReattachRemoteKernelOptions
} from '../src/main/agent/engine/kernel-client/remote'
import { kernelSocketIdentity } from '../src/main/agent/engine/kernel-client/remote/launcher'
import { KernelClientError } from '../src/main/agent/engine/kernel-client'
import { KernelSessionFactory } from '../src/main/agent/engine/kernel-session-factory'
import type {
  KernelSessionClient,
  KernelSessionConnection
} from '../src/main/agent/engine/kernel-session-support'
import type { PhiSessionCreateParams } from '../src/main/agent/engine/types'
import { remoteHelperReadyMarkerSha256 } from '../src/main/agent/remote-helper-marker'
import type { RemoteStdioProcess } from '../src/main/agent/wrappers/remote-ssh-session'
import type { JsonValue, KernelHelloResult } from '../src/shared/kernel-protocol'

const helperMarker = {
  schema: 1,
  kind: 'remote-helper',
  version: '0.4.0',
  sha256: 'b'.repeat(64)
} as const

function fakeLaunchedRemote(id: string): LaunchedRemoteKernel {
  const greeting: KernelHelloResult = {
    protocol: { major: 1, minor: 2 },
    kernel: { version: '0.2.13', ompVersion: '19.7.1' },
    kernelInstanceId: id,
    controllerGeneration: 1,
    capabilities: [],
    lastSeq: 0,
    runtime: { home: '/srv/phi/home', agentDir: '/srv/phi/agent' }
  }
  return {
    client: {
      request: async () => ({ reloaded: true }),
      subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
      onEvent: () => () => undefined,
      onClose: () => () => undefined,
      registerHostHandler: () => () => undefined
    } as never,
    greeting,
    attach: { state: 'attached' },
    helper: {
      managedRoot: '/srv/phi-helper',
      remotePath: '/srv/phi-helper/0.4.0/phi-helper',
      remoteDirectory: '/srv/phi-helper/0.4.0',
      readyMarkerPath: '/srv/phi-helper/0.4.0/.phi-ready.json',
      markerIdentity: helperMarker,
      readyMarkerSha256: remoteHelperReadyMarkerSha256(helperMarker)
    },
    deployment: {
      phiVersion: '0.2.13',
      kernelSha256: 'a'.repeat(64),
      runtimeRoot: '/srv/phi-runtime',
      executablePath: '/srv/phi-runtime/kernel/0.2.13/phi-kernel',
      nativePath: '/srv/phi-runtime/kernel/0.2.13/native.node',
      homePath: '/srv/phi/home',
      agentDir: '/srv/phi/agent',
      profile: { os: 'linux', arch: 'x64', libc: 'glibc' },
      reused: true,
      remoteCommandCount: 1
    },
    profile: { os: 'linux', arch: 'x64', libc: 'glibc' },
    homePath: '/srv/phi/home',
    agentDir: '/srv/phi/agent',
    readyMs: 12,
    remoteCommandCount: 1,
    close: async () => undefined
  }
}

function fakeRemoteParams(overrides: Partial<PhiSessionCreateParams> = {}): PhiSessionCreateParams {
  return {
    sessionId: 'logical-remote-1',
    phiSessionId: 'phi-remote-1',
    cwd: '/srv/project',
    agentDir: '/tmp/phi-agent',
    model: { provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1', reasoning: false },
    sessionManager: { kind: 'memory', cwd: '/srv/project' },
    noTools: true,
    enableToolApproval: false,
    resourceOptions: { noSkills: true },
    remoteProject: {
      phiSessionId: 'phi-remote-1',
      projectId: 'proj-ssh-1',
      location: {
        kind: 'ssh',
        hostProfileId: 'host-profile-1',
        remoteRoot: '/srv/project',
        canonicalRoot: '/srv/project'
      },
      contextFiles: []
    },
    ...overrides
  }
}

interface LauncherHarness {
  launchers: ReturnType<typeof createAppKernelSessionLaunchers>
  stats: () => {
    openWorkspaceCalls: number
    launchCalls: number
    reattachCalls: number
    proxyClosedCount: number
    sessionClosedCount: number
    launchHellos: Array<LaunchRemoteKernelOptions['hello']>
    reattachOptions: ReattachRemoteKernelOptions[]
  }
}

function createLauncherHarness(options?: {
  bindingCacheKey?: () => string
  reattachImpl?: (opts: ReattachRemoteKernelOptions) => Promise<LaunchedRemoteKernel>
}): LauncherHarness {
  let openWorkspaceCalls = 0
  let launchCalls = 0
  let reattachCalls = 0
  let proxyClosedCount = 0
  let sessionClosedCount = 0
  const launchHellos: Array<LaunchRemoteKernelOptions['hello']> = []
  const launchOptions: LaunchRemoteKernelOptions[] = []
  const reattachOptions: ReattachRemoteKernelOptions[] = []

  const sshProject = {
    id: 'proj-ssh-1',
    name: 'Remote Project',
    path: '/tmp/anchor',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    location: {
      kind: 'ssh' as const,
      hostProfileId: 'host-profile-1',
      remoteRoot: '/srv/project',
      canonicalRoot: '/srv/project'
    }
  }

  const launchers = createAppKernelSessionLaunchers(
    {
      runners: { reportRemoteKernelDeployment: () => undefined } as never,
      appPaths: () => ({
        appPath: '/app',
        resourcesPath: '/resources',
        isPackaged: false,
        version: '0.2.13'
      }),
      configuredRoot: () => '/srv/phi-runtime'
    },
    {
      getProject: (id) => (id === 'proj-ssh-1' ? (sshProject as never) : undefined),
      resolveBinding: () => ({
        sessionId: 'phi-remote-1',
        projectId: 'proj-ssh-1',
        hostAlias: 'gpu-box',
        remoteRoot: '/srv/project',
        canonicalRoot: '/srv/project',
        cacheKey: options?.bindingCacheKey?.() ?? 'binding-v1',
        config: {
          remoteRoot: '/srv/project',
          canonicalRoot: '/srv/project',
          connect: async () =>
            ({
              openStdio: async () => ({}) as never,
              openReverseTunnel: async () => ({}) as never,
              close: async () => {
                sessionClosedCount += 1
              }
            }) as never
        }
      }),
      openWorkspace: async () => {
        openWorkspaceCalls += 1
        return {
          projectHost: {} as never,
          runtimeHost: {} as never,
          projectRoot: '/srv/project',
          runtimeRoot: '/srv/phi-runtime',
          execWithInput: async () => ({
            stdout: '',
            stderr: '',
            code: 0,
            signal: null,
            truncated: false
          }),
          close: async () => undefined
        }
      },
      openModelProxy: async () => ({
        gateway: {
          localPort: 41001,
          bearerToken: 'a'.repeat(43),
          models: [],
          close: async () => {
            proxyClosedCount += 1
          }
        },
        tunnel: {
          remotePort: 51001,
          closed: new Promise<void>(() => undefined),
          close: async () => {
            proxyClosedCount += 1
          }
        },
        cursorTunnel: undefined
      }),
      launchRemoteKernel: async (opts) => {
        launchCalls += 1
        launchHellos.push(opts.hello)
        launchOptions.push(opts)
        return fakeLaunchedRemote(`kernel-full-${launchCalls}`)
      },
      reattachRemoteKernel: async (opts) => {
        reattachCalls += 1
        reattachOptions.push(opts)
        if (options?.reattachImpl) {
          return (await options.reattachImpl(opts)) as never
        }
        return fakeLaunchedRemote('kernel-full-1') as never
      }
    }
  )

  return {
    launchers,
    stats: () => ({
      openWorkspaceCalls,
      launchCalls,
      reattachCalls,
      proxyClosedCount,
      sessionClosedCount,
      launchHellos,
      launchOptions,
      reattachOptions
    })
  }
}

test('app remote launcher uses takeover on cold launch and fast reattach path on reconnect', async () => {
  const harness = createLauncherHarness()
  const params = fakeRemoteParams()
  const context = {
    hostCapabilities: ['desktop.openPath'],
    afterSeq: 0,
    configureClient: () => undefined
  }

  // 1. Cold launch: opens workspace, runs launchRemoteKernel with takeover: true even when afterSeq === 0.
  const first = await harness.launchers.launchRemote(params, context, new AbortController().signal)
  assert.equal(harness.stats().openWorkspaceCalls, 1)
  assert.equal(harness.stats().launchCalls, 1)
  assert.equal(harness.stats().reattachCalls, 0)
  assert.equal(harness.stats().launchHellos[0]?.takeover, true)
  await first.close()

  // 2. Reconnect: hits fast reattachRemoteKernel path with skipSubscribe: true and skips openWorkspace.
  const second = await harness.launchers.launchRemote(
    params,
    { ...context, afterSeq: 5 },
    new AbortController().signal
  )
  assert.equal(harness.stats().openWorkspaceCalls, 1, 'fast reattach must skip openWorkspace')
  assert.equal(harness.stats().launchCalls, 1, 'fast reattach must skip full launchRemoteKernel')
  assert.equal(harness.stats().reattachCalls, 1)
  assert.equal(harness.stats().reattachOptions[0]?.skipSubscribe, true)
  assert.equal(harness.stats().reattachOptions[0]?.lastSeen, 5)

  // 3. Calling syncSessionResources on a fast-reattached connection lazily opens the workspace.
  await second.syncSessionResources?.('k-session-1', params, new AbortController().signal)
  assert.equal(harness.stats().openWorkspaceCalls, 2, 'workspace opens lazily only when needed')
  await second.close()
})

test('app remote launcher clears cache, cleans up resources, and falls back to cold launch when fast reattach fails', async () => {
  const harness = createLauncherHarness({
    reattachImpl: async () => {
      throw new Error('remote helper missing after server reboot')
    }
  })
  const params = fakeRemoteParams()
  const context = {
    hostCapabilities: [],
    afterSeq: 0,
    configureClient: () => undefined
  }

  const first = await harness.launchers.launchRemote(params, context, new AbortController().signal)
  await first.close()

  const beforeCloseCounts = {
    proxy: harness.stats().proxyClosedCount,
    session: harness.stats().sessionClosedCount
  }

  const recovered = await harness.launchers.launchRemote(
    params,
    { ...context, afterSeq: 12 },
    new AbortController().signal
  )
  assert.equal(harness.stats().reattachCalls, 1, 'must attempt fast reattach first')
  assert.equal(harness.stats().launchCalls, 2, 'must fall back to full launchRemoteKernel')
  assert.equal(harness.stats().openWorkspaceCalls, 2, 'fallback must re-open remote workspace')
  assert.ok(
    harness.stats().proxyClosedCount > beforeCloseCounts.proxy,
    'failed fast reattach must close its half-open proxy and tunnel'
  )
  assert.ok(
    harness.stats().sessionClosedCount > beforeCloseCounts.session,
    'failed fast reattach must close its SSH session'
  )
  assert.equal(recovered.greeting.kernelInstanceId, 'kernel-full-2')
  await recovered.close()
})

test('app remote launcher invalidates fast reattach cache when binding hash changes', async () => {
  let cacheKey = 'binding-v1'
  const harness = createLauncherHarness({ bindingCacheKey: () => cacheKey })
  const params = fakeRemoteParams()
  const context = { hostCapabilities: [], afterSeq: 0, configureClient: () => undefined }

  const first = await harness.launchers.launchRemote(params, context, new AbortController().signal)
  await first.close()

  cacheKey = 'binding-v2'
  const second = await harness.launchers.launchRemote(params, context, new AbortController().signal)
  assert.equal(harness.stats().reattachCalls, 0, 'binding hash mismatch must bypass fast reattach')
  assert.equal(harness.stats().launchCalls, 2)
  await second.close()
})

test('reattachRemoteKernel with skipSubscribe: true skips redundant events.subscribe round-trip', async () => {
  let subscribeCalls = 0
  const core = new KernelProtocolCore({
    kernelVersion: '0.2.13',
    ompVersion: '19.7.1',
    kernelInstanceId: 'stable-kernel',
    disconnectPolicy: 'wait-for-reconnect',
    handlers: {
      'events.subscribe': () => {
        subscribeCalls += 1
        return { subscribed: true, lastSeq: 0 }
      }
    }
  })

  const makeProcess = (): RemoteStdioProcess => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let finish!: () => void
    const closed = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      finish = () => resolve({ code: 0, signal: null })
    })
    const lines = createInterface({ input: stdin, crlfDelay: Infinity })
    const lineListeners = new Set<(line: string) => void>()
    const closeListeners = new Set<() => void>()
    const transport: FrameTransport = {
      send: (line) => stdout.write(line),
      onLine: (cb) => lineListeners.add(cb),
      onClose: (cb) => closeListeners.add(cb)
    }
    lines.on('line', (line) => {
      for (const listener of lineListeners) listener(line)
    })
    lines.once('close', () => {
      for (const listener of closeListeners) listener()
      stdout.end()
      stderr.end()
      finish()
    })
    core.attachTransport(transport, { trusted: true })
    queueMicrotask(() => stderr.write('PHI_HELPER_ATTACH_STATUS={"state":"attached"}\n'))
    return {
      stdin,
      stdout,
      stderr,
      closed,
      close: async () => {
        stdin.end()
        await closed
      }
    }
  }

  const previous = fakeLaunchedRemote('stable-kernel')
  const reattached = await reattachRemoteKernel({
    session: { openStdio: async () => makeProcess() },
    previous,
    lastSeen: 0,
    skipSubscribe: true
  })

  assert.equal(reattached.greeting.kernelInstanceId, 'stable-kernel')
  assert.equal(reattached.snapshotRequired, false)
  assert.equal(subscribeCalls, 0, 'skipSubscribe: true must not send events.subscribe')
  await reattached.close()
})

test('KernelSessionFactory.reopenHostSessions skips session.open and syncSessionResources on same-instance reconnect, and falls back when snapshot fails', async () => {
  const calls: string[] = []
  let syncCalls = 0
  let failFirstSnapshot = false

  const makeClient = (label: string): KernelSessionClient => ({
    request: async (method) => {
      calls.push(`${label}:${method}`)
      if (method === 'session.create') {
        return {
          sessionId: 'ks-1',
          sessionFile: '/srv/phi/agent/phi-kernel/sessions/ks-1/journal.jsonl'
        } as JsonValue
      }
      if (method === 'session.open') {
        return { sessionId: 'ks-1' } as JsonValue
      }
      if (method === 'session.snapshot') {
        if (failFirstSnapshot) {
          failFirstSnapshot = false
          throw new Error('session not loaded')
        }
        return { sessionId: 'ks-1', messages: [], cwd: '/srv/project' } as JsonValue
      }
      return {} as JsonValue
    },
    subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  })

  let instanceId = 'kernel-inst-1'
  let launchIndex = 0
  let closeTrigger: (() => void) | undefined

  const factory = new KernelSessionFactory({
    launchRemote: async () => {
      launchIndex += 1
      const label = `c${launchIndex}`
      const closeListeners = new Set<() => void>()
      const baseClient = makeClient(label)
      const client: KernelSessionClient = {
        ...baseClient,
        onClose: (listener) => {
          closeListeners.add(listener)
          return () => closeListeners.delete(listener)
        }
      }
      closeTrigger = () => {
        for (const listener of [...closeListeners]) listener()
      }
      const connection: KernelSessionConnection = {
        client,
        greeting: {
          protocol: { major: 1, minor: 2 },
          kernel: { version: '0.2.13', ompVersion: '19.7.1' },
          kernelInstanceId: instanceId,
          controllerGeneration: launchIndex,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/srv/phi/home', agentDir: '/srv/phi/agent' }
        },
        runtimeRoot: '/srv/phi-runtime',
        syncSessionResources: async () => {
          syncCalls += 1
          return { enabledSkillNames: [] }
        },
        close: async () => undefined
      }
      return connection
    }
  })

  const driver = await factory.create(
    fakeRemoteParams({
      phiSessionId: undefined,
      sessionManager: { kind: 'persistent', cwd: '/srv/project' }
    }),
    new AbortController().signal,
    { event: () => undefined, state: () => undefined }
  )
  assert.equal(syncCalls, 1, 'initial create syncs session resources once')
  factory.hasActiveSessions = () => true
  calls.length = 0

  // 1. Same-instance reconnect: should run only session.snapshot (skipping session.open & syncSessionResources).
  closeTrigger?.()
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(calls, ['c2:session.snapshot'])
  assert.equal(syncCalls, 1, 'same-instance reconnect must skip syncSessionResources')

  // 2. Same-instance reconnect where session.snapshot throws: must fall back to session.open + syncSessionResources + session.snapshot.
  calls.length = 0
  failFirstSnapshot = true
  closeTrigger?.()
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(calls, ['c3:session.snapshot', 'c3:session.open', 'c3:session.snapshot'])
  assert.equal(syncCalls, 2, 'snapshot failure fallback must re-sync session resources')

  // 3. New kernel instance reconnect (kernel restarted): must run session.open + syncSessionResources + session.snapshot directly.
  calls.length = 0
  instanceId = 'kernel-inst-2'
  closeTrigger?.()
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(calls, ['c4:session.open', 'c4:session.snapshot'])
  assert.equal(
    syncCalls,
    3,
    'new kernel instance must run full session.open + syncSessionResources'
  )

  await driver.dispose()
  await factory.stop()
})

test('KernelSessionFactory.reopenHostSessions retries SESSION_BUSY with bounded backoff on same-instance reconnect before falling back', async () => {
  const calls: string[] = []
  const sleeps: number[] = []
  let syncCalls = 0
  let busyRemaining = 0

  const makeClient = (label: string): KernelSessionClient => ({
    request: async (method) => {
      calls.push(`${label}:${method}`)
      if (method === 'session.create' || method === 'session.open') {
        return {
          sessionId: 'ks-busy',
          sessionFile: '/srv/phi/agent/phi-kernel/sessions/ks-busy/journal.jsonl'
        } as JsonValue
      }
      if (method === 'session.snapshot') {
        if (busyRemaining > 0) {
          busyRemaining -= 1
          throw new KernelClientError({
            code: 'SESSION_BUSY',
            message: 'Session is admitting a run.'
          })
        }
        return { sessionId: 'ks-busy', messages: [], cwd: '/srv/project' } as JsonValue
      }
      return {} as JsonValue
    },
    subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  })

  let launchIndex = 0
  let closeTrigger: (() => void) | undefined

  const factory = new KernelSessionFactory({
    snapshotBusyRetryBackoffMs: [50, 100, 200],
    sleep: async (ms, signal) => {
      signal.throwIfAborted()
      sleeps.push(ms)
    },
    launchRemote: async () => {
      launchIndex += 1
      const label = `c${launchIndex}`
      const closeListeners = new Set<() => void>()
      const baseClient = makeClient(label)
      const client: KernelSessionClient = {
        ...baseClient,
        onClose: (listener) => {
          closeListeners.add(listener)
          return () => closeListeners.delete(listener)
        }
      }
      closeTrigger = () => {
        for (const listener of [...closeListeners]) listener()
      }
      return {
        client,
        greeting: {
          protocol: { major: 1, minor: 2 },
          kernel: { version: '0.2.13', ompVersion: '19.7.1' },
          kernelInstanceId: 'kernel-busy-1',
          controllerGeneration: launchIndex,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/srv/phi/home', agentDir: '/srv/phi/agent' }
        },
        runtimeRoot: '/srv/phi-runtime',
        syncSessionResources: async () => {
          syncCalls += 1
          return { enabledSkillNames: [] }
        },
        close: async () => undefined
      }
    }
  })

  const driver = await factory.create(
    fakeRemoteParams({
      phiSessionId: undefined,
      sessionManager: { kind: 'persistent', cwd: '/srv/project' }
    }),
    new AbortController().signal,
    { event: () => undefined, state: () => undefined }
  )
  assert.equal(syncCalls, 1)
  factory.hasActiveSessions = () => true

  // 1. Two transient SESSION_BUSY errors recover on the 3rd snapshot without session.open or syncSessionResources.
  calls.length = 0
  sleeps.length = 0
  busyRemaining = 2
  closeTrigger?.()
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(calls, ['c2:session.snapshot', 'c2:session.snapshot', 'c2:session.snapshot'])
  assert.deepEqual(sleeps, [50, 100])
  assert.equal(syncCalls, 1, 'SESSION_BUSY recovery must stay on fast path without re-syncing')

  // 2. Persistent SESSION_BUSY exhausting all 3 retries (4 attempts total) falls back cleanly to session.open + sync.
  calls.length = 0
  sleeps.length = 0
  busyRemaining = 4
  closeTrigger?.()
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(calls, [
    'c3:session.snapshot',
    'c3:session.snapshot',
    'c3:session.snapshot',
    'c3:session.snapshot',
    'c3:session.open',
    'c3:session.snapshot'
  ])
  assert.deepEqual(sleeps, [50, 100, 200])
  assert.equal(syncCalls, 2)

  await driver.dispose()
  await factory.stop()
})

test('KernelSessionFactory.reopenHostSessions aborts SESSION_BUSY retry sleep immediately if client disconnects', async () => {
  const sleepEntered = Promise.withResolvers<void>()
  let sleepAborted = false
  let launchIndex = 0
  let closeTrigger: (() => void) | undefined
  const calls: string[] = []

  const factory = new KernelSessionFactory({
    reconnectMaxAttempts: 2,
    reconnectBackoffMs: [0],
    snapshotBusyRetryBackoffMs: [10_000],
    sleep: (ms, signal) => {
      if (ms === 0) return Promise.resolve()
      return new Promise<void>((_resolve, reject) => {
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
      })
    },
    launchRemote: async () => {
      launchIndex += 1
      const label = `c${launchIndex}`
      const closeListeners = new Set<() => void>()
      const client: KernelSessionClient = {
        request: async (method) => {
          calls.push(`${label}:${method}`)
          if (method === 'session.create') {
            return {
              sessionId: 'ks-abort-retry',
              sessionFile: '/srv/phi/agent/phi-kernel/sessions/ks-abort-retry/journal.jsonl'
            } as JsonValue
          }
          if (method === 'session.snapshot') {
            if (launchIndex === 2) {
              throw new KernelClientError({ code: 'SESSION_BUSY', message: 'busy' })
            }
            return { sessionId: 'ks-abort-retry', messages: [], cwd: '/srv/project' } as JsonValue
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
          protocol: { major: 1, minor: 2 },
          kernel: { version: '0.2.13', ompVersion: '19.7.1' },
          kernelInstanceId: 'kernel-busy-abort',
          controllerGeneration: launchIndex,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/srv/phi/home', agentDir: '/srv/phi/agent' }
        },
        runtimeRoot: '/srv/phi-runtime',
        syncSessionResources: async () => ({ enabledSkillNames: [] }),
        close: async () => undefined
      }
    }
  })

  const driver = await factory.create(
    fakeRemoteParams({
      phiSessionId: undefined,
      sessionManager: { kind: 'persistent', cwd: '/srv/project' }
    }),
    new AbortController().signal,
    { event: () => undefined, state: () => undefined }
  )
  factory.hasActiveSessions = () => true
  calls.length = 0

  // Trigger disconnect -> c2 hits SESSION_BUSY and enters the 10s retry sleep.
  closeTrigger?.()
  await sleepEntered.promise

  // Disconnect c2 mid-sleep: retry sleep must abort immediately and recovery proceeds to c3!
  closeTrigger?.()
  await new Promise<void>((resolve) => setTimeout(resolve, 30))

  assert.equal(
    sleepAborted,
    true,
    'SESSION_BUSY backoff sleep must abort immediately on disconnect'
  )
  assert.equal(launchIndex, 3, 'recovery must advance cleanly to c3 after c2 disconnects')
  assert.deepEqual(calls, ['c2:session.snapshot', 'c3:session.snapshot'])

  await driver.dispose()
  await factory.stop()
})

test('memory session lost on reconnect settles unknown without calling session.open or breaking persistent sessions on the same host', async () => {
  const calls: string[] = []
  let instanceId = 'inst-mixed-1'
  let launchIndex = 0
  let closeTrigger: (() => void) | undefined
  let nextId = 0

  const factory = new KernelSessionFactory({
    launchRemote: async () => {
      launchIndex += 1
      const label = `c${launchIndex}`
      const closeListeners = new Set<() => void>()
      const client: KernelSessionClient = {
        request: async (method, reqParams, context) => {
          calls.push(
            `${label}:${method}:${context?.sessionId ?? (reqParams as { sessionId?: string })?.sessionId ?? ''}`
          )
          if (method === 'session.create') {
            nextId += 1
            const sessionId = `ks-mixed-${nextId}`
            const isPersistent =
              (reqParams as { sessionManager?: { kind?: string } })?.sessionManager?.kind !==
              'memory'
            return {
              sessionId,
              ...(isPersistent
                ? { sessionFile: `/srv/phi/agent/phi-kernel/sessions/${sessionId}/journal.jsonl` }
                : {})
            } as JsonValue
          }
          if (method === 'session.open') {
            const sessionId = (reqParams as { sessionId?: string })?.sessionId ?? ''
            if (sessionId === 'ks-mixed-1') {
              throw new KernelClientError({
                code: 'SESSION_NOT_FOUND',
                message: 'memory session gone'
              })
            }
            return { sessionId } as JsonValue
          }
          if (method === 'session.snapshot') {
            const sessionId = context?.sessionId ?? ''
            if (launchIndex >= 2 && sessionId === 'ks-mixed-1') {
              throw new KernelClientError({
                code: 'SESSION_NOT_FOUND',
                message: 'memory session gone'
              })
            }
            return { sessionId, messages: [], cwd: '/srv/project' } as JsonValue
          }
          if (method === 'session.prompt') {
            return { runId: `run-${context?.sessionId}` } as JsonValue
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
          kernel: { version: '0.2.13', ompVersion: '19.7.1' },
          kernelInstanceId: instanceId,
          controllerGeneration: launchIndex,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/srv/phi/home', agentDir: '/srv/phi/agent' }
        },
        runtimeRoot: '/srv/phi-runtime',
        syncSessionResources: async () => ({ enabledSkillNames: [] }),
        close: async () => undefined
      }
    }
  })

  const memInterrupted: Error[] = []
  const persistentReconnected: Array<{ sameInstance: boolean }> = []
  const memDriver = await factory.create(
    fakeRemoteParams({
      sessionId: 'logical-mem',
      phiSessionId: undefined,
      sessionManager: { kind: 'memory', cwd: '/srv/project' }
    }),
    new AbortController().signal,
    {
      event: () => undefined,
      state: () => undefined,
      interrupted: (err) => memInterrupted.push(err)
    }
  )
  const persistentDriver = await factory.create(
    fakeRemoteParams({
      sessionId: 'logical-persist',
      phiSessionId: undefined,
      sessionManager: { kind: 'persistent', cwd: '/srv/project' }
    }),
    new AbortController().signal,
    {
      event: () => undefined,
      state: () => undefined,
      reconnected: (info) => persistentReconnected.push({ sameInstance: info.sameInstance })
    }
  )

  const memPrompt = memDriver.prompt('in-flight memory turn')
  await new Promise<void>((resolve) => setTimeout(resolve, 10))
  calls.length = 0

  // Restart kernel instance -> memory session must NOT call session.open, must settle unknown + interrupt,
  // while persistent session reopens cleanly!
  instanceId = 'inst-mixed-2'
  closeTrigger?.()

  await assert.rejects(memPrompt, /memory|instance changed/i)
  await new Promise<void>((resolve) => setTimeout(resolve, 30))

  assert.equal(
    calls.some((call) => call.includes('session.open:ks-mixed-1')),
    false,
    'memory session must never call session.open on reconnect'
  )
  assert.ok(
    calls.some((call) => call.includes('session.open:ks-mixed-2')),
    'persistent session must still reopen cleanly'
  )
  assert.equal(memInterrupted.length, 1)
  assert.equal(memDriver.isLive, false)
  assert.equal(persistentDriver.isLive, true)
  assert.deepEqual(persistentReconnected, [{ sameInstance: false }])

  await persistentDriver.dispose()
  await memDriver.dispose()
  await factory.stop()
})

test('buildRemoteKernelConnection memoizes close on tunnel drop and resolves per-project binding in planHistory', async () => {
  const tunnelClosed = Promise.withResolvers<void>()
  const closedResources: string[] = []
  const resolvedBindingInputs: Array<{ sessionId: string; projectId: string }> = []

  const fakeSession = {
    openStdio: async () => {
      throw new Error('unexpected')
    },
    openReverseTunnel: async () => ({
      remotePort: 40001,
      closed: tunnelClosed.promise,
      close: async () => {
        closedResources.push('tunnel')
      }
    }),
    close: async () => {
      closedResources.push('ssh-session')
    }
  }
  const fakeWorkspace = {
    runtimeHost: { kind: 'linux', arch: 'x64' },
    runtimeRoot: '/srv/phi-runtime',
    close: async () => {
      closedResources.push('workspace')
    }
  }

  const launchers = createAppKernelSessionLaunchers(
    {
      runners: { reportRemoteKernelDeployment: () => undefined } as never,
      appPaths: () => ({
        appPath: '/tmp/app',
        resourcesPath: '/tmp/resources',
        isPackaged: false,
        version: '1.0.0'
      }),
      configuredRoot: () => '/srv/phi-runtime'
    },
    {
      getProject: (projectId) =>
        ({
          id: projectId,
          location: {
            kind: 'ssh',
            hostProfileId: 'host-1',
            remoteRoot: '/srv/p1',
            canonicalRoot: '/srv/p1'
          }
        }) as never,
      resolveBinding: (input) => {
        resolvedBindingInputs.push({ sessionId: input.sessionId, projectId: input.projectId })
        return {
          sessionId: input.sessionId,
          projectId: input.projectId,
          hostAlias: 'host-1',
          remoteRoot: `/srv/${input.projectId}`,
          canonicalRoot: `/srv/${input.projectId}`,
          cacheKey: `binding-${input.projectId}`,
          config: {
            remoteRoot: `/srv/${input.projectId}`,
            canonicalRoot: `/srv/${input.projectId}`,
            connect: async () => fakeSession
          }
        } as never
      },
      openWorkspace: async () => fakeWorkspace as never,
      openModelProxy: async () =>
        ({
          gateway: {
            localPort: 50001,
            bearerToken: 'tok',
            models: [{ provider: 'openai', id: 'gpt-4.1' }],
            closed: new Promise<void>(() => undefined),
            close: async () => {
              closedResources.push('gateway')
            }
          },
          tunnel: {
            remotePort: 40001,
            closed: tunnelClosed.promise,
            close: async () => {
              closedResources.push('tunnel')
            }
          },
          cursorTunnel: undefined
        }) as never,
      launchRemoteKernel: async () =>
        ({
          client: {
            request: async () => ({}),
            subscribe: async () => ({}),
            onEvent: () => () => undefined,
            onClose: () => () => undefined,
            registerHostHandler: () => () => undefined
          },
          greeting: {
            protocol: { major: 1, minor: 3 },
            kernel: { version: '1.0.0', ompVersion: '1.0.0' },
            kernelInstanceId: 'inst-remote-close',
            controllerGeneration: 1,
            capabilities: [],
            lastSeq: 0,
            runtime: { home: '/srv/home', agentDir: '/srv/agent' }
          },
          deployment: { runtimeRoot: '/srv/phi-runtime' },
          close: async () => {
            closedResources.push('launched')
          }
        }) as never
    }
  )

  const conn = await launchers.launchRemote(
    fakeRemoteParams({
      phiSessionId: 'phi-proj-1',
      remoteProject: {
        phiSessionId: 'phi-proj-1',
        projectId: 'proj-1',
        location: {
          kind: 'ssh',
          hostProfileId: 'host-1',
          remoteRoot: '/srv/p1',
          canonicalRoot: '/srv/p1'
        },
        contextFiles: []
      }
    }),
    { hostCapabilities: [], afterSeq: 0, configureClient: () => undefined },
    new AbortController().signal
  )

  // Calling planHistory for a second project on the same host must resolve binding for proj-2, not reuse proj-1.
  await conn
    .planHistory?.(
      fakeRemoteParams({
        phiSessionId: 'phi-proj-2',
        remoteProject: {
          phiSessionId: 'phi-proj-2',
          projectId: 'proj-2',
          location: {
            kind: 'ssh',
            hostProfileId: 'host-1',
            remoteRoot: '/srv/p2',
            canonicalRoot: '/srv/p2'
          },
          contextFiles: []
        }
      })
    )
    .catch(() => undefined)
  assert.ok(
    resolvedBindingInputs.some(
      (entry) => entry.projectId === 'proj-2' && entry.sessionId === 'phi-proj-2'
    ),
    'planHistory must resolve binding for candidate.remoteProject when project differs'
  )

  // Tunnel drop must trigger full memoized close() (not just launched.close()), and repeated close() is idempotent.
  tunnelClosed.resolve()
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  await conn.close()
  assert.deepEqual(closedResources.sort(), [
    'gateway',
    'launched',
    'ssh-session',
    'tunnel',
    'workspace'
  ])
  await launchers.close()
})

test('createSharedConnectLease re-acquires cleanly when one concurrent waiter opens and closes before another resumes', async () => {
  let opened = 0
  let closed = 0
  const gate = Promise.withResolvers<void>()
  const sharedConnect = createSharedConnectLease(async () => {
    const id = ++opened
    if (id === 1) await gate.promise
    return {
      id,
      close: async () => {
        closed += 1
      }
    } as never
  })

  // Launch Caller A and Caller B concurrently while baseConnect() is in flight.
  const callerA = sharedConnect().then(async (lease) => {
    // Caller A immediately finishes and closes its lease before Caller B's continuation runs.
    await lease.close()
    return (lease as unknown as { id: number }).id
  })
  const callerB = sharedConnect()

  gate.resolve()
  const [idA, leaseB] = await Promise.all([callerA, callerB])
  assert.equal(idA, 1)
  assert.ok(leaseB && typeof leaseB.close === 'function', 'Caller B must receive a live lease')
  await leaseB.close()
  assert.equal(closed, opened, 'all opened underlying sessions must be closed cleanly')
})

test('createSharedConnectLease replaces a dead underlying session even while another lease is still held', async () => {
  let opened = 0
  let firstAlive = true
  const closedIds: number[] = []
  const sharedConnect = createSharedConnectLease(async () => {
    const id = ++opened
    return {
      id,
      isAlive: async () => (id === 1 ? firstAlive : true),
      close: async () => {
        closedIds.push(id)
      }
    } as never
  })

  const kernelLease = await sharedConnect()
  const execLease1 = await sharedConnect()
  assert.equal((kernelLease as unknown as { id: number }).id, 1)
  assert.equal((execLease1 as unknown as { id: number }).id, 1)

  // Underlying session 1 dies while kernelLease still holds a reference
  firstAlive = false
  await execLease1.close()
  assert.deepEqual(closedIds, [], 'session 1 stays unclosed until kernelLease also releases')

  // Retry must open a fresh session 2 instead of returning dead session 1
  const execLease2 = await sharedConnect()
  assert.equal((execLease2 as unknown as { id: number }).id, 2)
  assert.equal(opened, 2)

  // Closing the stale kernelLease closes session 1 without touching session 2
  await kernelLease.close()
  assert.deepEqual(closedIds, [1])

  await execLease2.close()
  assert.deepEqual(closedIds, [1, 2])
})

test('remoteCapabilityRollbackEnvironment forwards explicit 0/1 capability rollback flags to SSH kernel launch and reattach', async () => {
  assert.deepEqual(
    remoteCapabilityRollbackEnvironment({
      PHI_UNIFIED_INDEX: '0',
      PHI_GROUPED_CAPABILITIES: '0',
      PHI_TYPED_WRAPPER_SEARCH: '1',
      PHI_UNRELATED_SECRET: 'secret',
      HOME: '/tmp/home'
    }),
    {
      PHI_UNIFIED_INDEX: '0',
      PHI_GROUPED_CAPABILITIES: '0',
      PHI_TYPED_WRAPPER_SEARCH: '1'
    }
  )
  assert.deepEqual(
    remoteCapabilityRollbackEnvironment({
      PHI_UNIFIED_INDEX: 'invalid\nvalue',
      PHI_GROUPED_CAPABILITIES: '',
      PHI_TYPED_WRAPPER_SEARCH: 'true'
    }),
    {}
  )

  const sampleDeploy = { phiVersion: '0.2.13', kernelSha256: 'a'.repeat(64) }
  const defaultIdentity = kernelSocketIdentity(sampleDeploy, {
    home: '/srv/home',
    agentDir: '/srv/agent'
  })
  assert.equal(
    kernelSocketIdentity(sampleDeploy, {
      home: '/srv/home',
      agentDir: '/srv/agent',
      environment: { PHI_KERNEL_ADOPT_ROOTS: '/srv/runtime' }
    }),
    defaultIdentity,
    'unrelated env vars must not alter kernelSocketIdentity'
  )
  assert.notEqual(
    kernelSocketIdentity(sampleDeploy, {
      home: '/srv/home',
      agentDir: '/srv/agent',
      environment: { PHI_GROUPED_CAPABILITIES: '0' }
    }),
    defaultIdentity,
    'explicit rollback flags must isolate kernelSocketIdentity to avoid attaching to stale kernel'
  )

  const prevUnified = process.env.PHI_UNIFIED_INDEX
  const prevGrouped = process.env.PHI_GROUPED_CAPABILITIES
  const prevTyped = process.env.PHI_TYPED_WRAPPER_SEARCH
  process.env.PHI_UNIFIED_INDEX = '0'
  process.env.PHI_GROUPED_CAPABILITIES = '0'
  process.env.PHI_TYPED_WRAPPER_SEARCH = '0'

  try {
    const harness = createLauncherHarness()
    const params = fakeRemoteParams()
    const ctx = {
      afterSeq: 0,
      hostCapabilities: ['desktop.openPath'],
      configureClient: () => undefined
    }

    const first = await harness.launchers.launchRemote(params, ctx, new AbortController().signal)
    await first.close()
    const second = await harness.launchers.launchRemote(
      params,
      { ...ctx, afterSeq: 5 },
      new AbortController().signal
    )
    await second.close()
    await harness.launchers.close()

    assert.equal(harness.stats().launchOptions.length, 1)
    assert.deepEqual(harness.stats().launchOptions[0]?.environment, {
      PHI_UNIFIED_INDEX: '0',
      PHI_GROUPED_CAPABILITIES: '0',
      PHI_TYPED_WRAPPER_SEARCH: '0',
      PHI_KERNEL_ADOPT_ROOTS: '/srv/phi-runtime'
    })
    assert.equal(harness.stats().reattachOptions.length, 1)
    assert.deepEqual(harness.stats().reattachOptions[0]?.environment, {
      PHI_UNIFIED_INDEX: '0',
      PHI_GROUPED_CAPABILITIES: '0',
      PHI_TYPED_WRAPPER_SEARCH: '0',
      PHI_KERNEL_ADOPT_ROOTS: '/srv/phi-runtime'
    })
  } finally {
    if (prevUnified === undefined) delete process.env.PHI_UNIFIED_INDEX
    else process.env.PHI_UNIFIED_INDEX = prevUnified
    if (prevGrouped === undefined) delete process.env.PHI_GROUPED_CAPABILITIES
    else process.env.PHI_GROUPED_CAPABILITIES = prevGrouped
    if (prevTyped === undefined) delete process.env.PHI_TYPED_WRAPPER_SEARCH
    else process.env.PHI_TYPED_WRAPPER_SEARCH = prevTyped
  }
})
