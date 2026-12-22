import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { applyPhiAgentEnvironment } from '../src/main/agent-env'
import { classifyRemoteProjectConnectionError } from '../src/main/agent/remote-project-connection'
import { isModelRequestError } from '../src/main/agent/session/automatic-model-fallback'
import { SessionRunnerRegistry } from '../src/main/agent/session/session-runner-registry'
import { createPhiSession, type StoredSessionEvent } from '../src/main/agent/session/session-store'
import { resolveRuntimeRoots } from '../src/main/agent/engine/phi-extension/lib/managed-env-resolution'
import { managedRuntimeSubdirs } from '../src/main/agent/engine/phi-extension/lib/project-boundary'
import {
  collectManagedRuntimeSubdirs,
  isProtectedWritePath
} from '../src/main/agent/engine/phi-extension/lib/trust-zones'
import { kernelErrorPresentation } from '../src/renderer/src/features/chat/lib/kernelErrorCopy'
import {
  ALLOW_MULTI_INSTANCE_ENV,
  configureMainProcessRuntimeChannel,
  defaultPhiAgentDirForChannel,
  DEV_AGENT_DIR_NAME,
  DEV_REMOTE_KERNEL_HOME_DIR_NAME,
  DEV_USER_DATA_DIR_NAME,
  PROD_AGENT_DIR_NAME,
  PROD_REMOTE_KERNEL_HOME_DIR_NAME,
  remoteKernelHomeDirName,
  resolveRuntimeChannel,
  RUNTIME_CHANNEL_ENV,
  type ElectronAppLifecycleLike
} from '../src/main/runtime-channel'
import { remoteKernelPaths } from '../src/main/agent/engine/kernel-client/remote/commands'
import { kernelSocketIdentity } from '../src/main/agent/engine/kernel-client/remote/launcher'
import { createKernelHostForParams } from '../src/main/agent/engine/kernel-host-idle'
import { KernelExecutionHost } from '../src/main/agent/engine/kernel-execution-host'
import { KernelRoutedSessionDriver } from '../src/main/agent/engine/kernel-routed-session-driver'
import {
  KernelEngineError,
  type KernelSessionClient,
  type KernelSessionConnection,
  type SessionBinding
} from '../src/main/agent/engine/kernel-session-support'
import {
  KERNEL_EVENT_CONTROLLER_SUPERSEDED,
  type KernelEventFrame
} from '../src/shared/kernel-protocol'

test('resolveRuntimeChannel pins packaged builds to prod and defaults dev builds to dev', () => {
  assert.equal(resolveRuntimeChannel({ isPackaged: true, env: {} }), 'prod')
  assert.equal(
    resolveRuntimeChannel({ isPackaged: true, env: { [RUNTIME_CHANNEL_ENV]: 'dev' } }),
    'prod'
  )
  assert.equal(resolveRuntimeChannel({ isPackaged: false, env: {} }), 'dev')
  assert.equal(
    resolveRuntimeChannel({ isPackaged: false, env: { [RUNTIME_CHANNEL_ENV]: 'prod' } }),
    'prod'
  )
  assert.equal(
    resolveRuntimeChannel({
      isPackaged: false,
      home: '/Users/dev',
      env: { PI_CODING_AGENT_DIR: '/Users/dev/.phi' }
    }),
    'prod'
  )
  assert.equal(
    resolveRuntimeChannel({
      isPackaged: false,
      home: '/Users/dev',
      env: { PI_CODING_AGENT_DIR: '/Users/dev/.phi', [RUNTIME_CHANNEL_ENV]: 'dev' }
    }),
    'dev'
  )
  assert.equal(
    resolveRuntimeChannel({
      isPackaged: false,
      home: '/Users/dev',
      env: { PI_CODING_AGENT_DIR: '/tmp/isolated-test' }
    }),
    'dev'
  )
  assert.equal(
    resolveRuntimeChannel({ electronVersion: '44.5.1', defaultApp: true, env: {} }),
    'dev'
  )
  assert.equal(
    resolveRuntimeChannel({ electronVersion: '44.5.1', defaultApp: false, env: {} }),
    'prod'
  )
})

test('applyPhiAgentEnvironment isolates dev default dir and preserves explicit overrides', () => {
  const devEnv: NodeJS.ProcessEnv = {}
  applyPhiAgentEnvironment(devEnv, { isPackaged: false })
  assert.equal(devEnv.PI_CODING_AGENT_DIR, join(homedir(), DEV_AGENT_DIR_NAME))

  const prodEnv: NodeJS.ProcessEnv = {}
  applyPhiAgentEnvironment(prodEnv, { isPackaged: true })
  assert.equal(prodEnv.PI_CODING_AGENT_DIR, join(homedir(), PROD_AGENT_DIR_NAME))

  const customEnv: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: '/tmp/custom-phi-dir' }
  applyPhiAgentEnvironment(customEnv, { isPackaged: false })
  assert.equal(customEnv.PI_CODING_AGENT_DIR, '/tmp/custom-phi-dir')
})

test('configureMainProcessRuntimeChannel isolates dev userData and enforces single-instance lock', () => {
  const calls: string[] = []
  let secondInstanceListener: (() => void) | undefined
  const makeFakeApp = (isPackaged: boolean, lockResult: boolean): ElectronAppLifecycleLike => ({
    isPackaged,
    getPath: (name) => (name === 'appData' ? '/Users/test/Library/Application Support' : ''),
    setPath: (name, value) => calls.push(`setPath:${name}:${value}`),
    requestSingleInstanceLock: () => {
      calls.push('requestSingleInstanceLock')
      return lockResult
    },
    on: (_event, listener) => {
      secondInstanceListener = listener
    },
    quit: () => calls.push('quit')
  })

  const devRes = configureMainProcessRuntimeChannel(makeFakeApp(false, true), {
    env: {},
    ensureDirectory: (dir) => calls.push(`mkdir:${dir}`),
    onSecondInstance: () => calls.push('focus')
  })
  assert.equal(devRes.channel, 'dev')
  assert.equal(devRes.hasSingleInstanceLock, true)
  assert.deepEqual(calls, [
    `mkdir:${join('/Users/test/Library/Application Support', DEV_USER_DATA_DIR_NAME)}`,
    `setPath:userData:${join('/Users/test/Library/Application Support', DEV_USER_DATA_DIR_NAME)}`,
    'requestSingleInstanceLock'
  ])
  secondInstanceListener?.()
  assert.equal(calls.at(-1), 'focus')

  calls.length = 0
  const prodContended = configureMainProcessRuntimeChannel(makeFakeApp(true, false), { env: {} })
  assert.equal(prodContended.channel, 'prod')
  assert.equal(prodContended.hasSingleInstanceLock, false)
  assert.deepEqual(calls, ['requestSingleInstanceLock', 'quit'])

  calls.length = 0
  const multiAllowed = configureMainProcessRuntimeChannel(makeFakeApp(false, false), {
    env: { [ALLOW_MULTI_INSTANCE_ENV]: '1' },
    ensureDirectory: (dir) => calls.push(`mkdir:${dir}`)
  })
  assert.equal(multiAllowed.hasSingleInstanceLock, true)
  assert.deepEqual(calls, [
    `mkdir:${join('/Users/test/Library/Application Support', DEV_USER_DATA_DIR_NAME)}`,
    `setPath:userData:${join('/Users/test/Library/Application Support', DEV_USER_DATA_DIR_NAME)}`
  ])

  calls.length = 0
  const explicitUserData = configureMainProcessRuntimeChannel(makeFakeApp(false, true), {
    env: {},
    argv: ['electron', '.', '--user-data-dir=/tmp/phi-e2e-profile'],
    ensureDirectory: (dir) => calls.push(`mkdir:${dir}`)
  })
  assert.equal(explicitUserData.channel, 'dev')
  assert.equal(explicitUserData.hasSingleInstanceLock, true)
  assert.deepEqual(calls, ['requestSingleInstanceLock'])
})

test('remoteKernelPaths and kernelSocketIdentity isolate dev from prod while sharing binaries', () => {
  const kernel = { name: 'phi-kernel', role: 'kernel' as const, sha256: 'a'.repeat(64), size: 10 }
  const native = {
    name: 'pi-natives.node',
    role: 'native' as const,
    sha256: 'b'.repeat(64),
    size: 5
  }

  const prodPaths = remoteKernelPaths(
    '/srv/phi',
    '0.3.6',
    kernel,
    native,
    remoteKernelHomeDirName('prod')
  )
  const devPaths = remoteKernelPaths(
    '/srv/phi',
    '0.3.6',
    kernel,
    native,
    remoteKernelHomeDirName('dev')
  )

  assert.equal(prodPaths.executable, devPaths.executable)
  assert.equal(prodPaths.home, `/srv/phi/${PROD_REMOTE_KERNEL_HOME_DIR_NAME}`)
  assert.equal(devPaths.home, `/srv/phi/${DEV_REMOTE_KERNEL_HOME_DIR_NAME}`)
  assert.equal(prodPaths.agentDir, `/srv/phi/${PROD_REMOTE_KERNEL_HOME_DIR_NAME}/agent`)
  assert.equal(devPaths.agentDir, `/srv/phi/${DEV_REMOTE_KERNEL_HOME_DIR_NAME}/agent`)

  const prodSocket = kernelSocketIdentity(
    { phiVersion: '0.3.6', kernelSha256: kernel.sha256 },
    { home: prodPaths.home, agentDir: prodPaths.agentDir }
  )
  const devSocket = kernelSocketIdentity(
    { phiVersion: '0.3.6', kernelSha256: kernel.sha256 },
    { home: devPaths.home, agentDir: devPaths.agentDir }
  )
  assert.notEqual(prodSocket, devSocket)
  assert.equal(defaultPhiAgentDirForChannel('dev', '/home/u'), join('/home/u', DEV_AGENT_DIR_NAME))
})

test('KernelRoutedSessionDriver.prompt preserves NOT_CONTROLLER when superseded during run', async () => {
  let eventListener: ((event: KernelEventFrame) => void) | undefined
  const greeting = {
    protocol: { major: 1, minor: 1 },
    kernel: { version: '0.3.6', ompVersion: '19.7.1' },
    kernelInstanceId: 'kernel-1',
    controllerGeneration: 1,
    capabilities: [],
    lastSeq: 0,
    runtime: { home: '/srv/phi/kernel-home', agentDir: '/srv/phi/kernel-home/agent' }
  }
  const client: KernelSessionClient = {
    request: async (method) => (method === 'session.prompt' ? { runId: 'run-1' } : {}),
    subscribe: async () => ({ replayed: 0 }),
    onEvent: (listener) => {
      eventListener = listener
      return () => {
        if (eventListener === listener) eventListener = undefined
      }
    },
    onClose: () => () => undefined,
    close: async () => undefined
  }
  const connection: KernelSessionConnection = {
    client,
    greeting,
    close: async () => undefined
  } as KernelSessionConnection
  const fakeFactory = {
    hostCapabilityNames: () => [],
    configureClient: () => () => undefined,
    assertConnectionIdentity: () => undefined,
    rpcTimeoutMs: () => 5_000,
    requestOptions: () => ({}),
    handleKernelEvent: () => undefined,
    hasLiveSessions: () => true,
    hasActiveSessions: () => true,
    notifyHostDisconnected: () => undefined,
    resetHostStreamingAccumulators: () => undefined,
    interruptHost: () => undefined,
    reopenHostSessions: async () => undefined,
    removeBinding: () => undefined,
    disposeBinding: async () => undefined
  }
  const host = new KernelExecutionHost('ssh:gpu-1', fakeFactory as never, async () => connection)
  await host.client(
    { sessionId: 'logical-1', cwd: '/srv/work' } as never,
    new AbortController().signal
  )

  const binding: SessionBinding = {
    logicalSessionId: 'logical-1',
    kernelSessionId: 'kernel-session-1',
    hostKey: 'ssh:gpu-1',
    params: { sessionId: 'logical-1', cwd: '/srv/work' } as never,
    resources: {},
    sink: {
      event: () => undefined,
      state: () => undefined,
      approval: () => undefined
    },
    kernelInstanceId: 'kernel-1',
    state: { messages: [] },
    disposed: false,
    activeAgentRuns: 0,
    activeAgentRunOwners: new Map()
  }
  const driver = new KernelRoutedSessionDriver(fakeFactory as never, host, binding)

  const promptPromise = driver.prompt('run experiment', { hostRunId: 'host-run-1' })
  // Yield a tick so prompt() registers its run waiter before controller.superseded arrives.
  await new Promise((resolve) => setTimeout(resolve, 10))
  eventListener?.({
    kind: 'event',
    seq: 1,
    type: KERNEL_EVENT_CONTROLLER_SUPERSEDED,
    payload: { generation: 2 }
  })

  await assert.rejects(
    () => promptPromise,
    (error: unknown) => {
      assert.ok(error instanceof KernelEngineError)
      assert.equal(error.code, 'NOT_CONTROLLER')
      assert.match(error.message, /^\[PHI_KERNEL:NOT_CONTROLLER\]/)
      return true
    }
  )
})

test('NOT_CONTROLLER takeover settles SessionRunnerRegistry out of running and maps to reconnect UI copy', async () => {
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR
  const tempDir = mkdtempSync(join(tmpdir(), 'phi-takeover-e2e-'))
  process.env.PI_CODING_AGENT_DIR = tempDir
  try {
    const manifest = createPhiSession({ cwd: tempDir })
    const events: StoredSessionEvent[] = []
    let settledCount = 0
    const registry = new SessionRunnerRegistry({
      onSessionEvent: (_sessionId, event) => events.push(event),
      onRunSettled: () => {
        settledCount += 1
      }
    })

    let eventListener: ((event: KernelEventFrame) => void) | undefined
    const greeting = {
      protocol: { major: 1, minor: 1 },
      kernel: { version: '0.3.6', ompVersion: '19.7.1' },
      kernelInstanceId: 'kernel-e2e',
      controllerGeneration: 1,
      capabilities: [],
      lastSeq: 0,
      runtime: { home: '/srv/phi/kernel-home', agentDir: '/srv/phi/kernel-home/agent' }
    }
    const client: KernelSessionClient = {
      request: async (method) => (method === 'session.prompt' ? { runId: 'run-e2e' } : {}),
      subscribe: async () => ({ replayed: 0 }),
      onEvent: (listener) => {
        eventListener = listener
        return () => {
          if (eventListener === listener) eventListener = undefined
        }
      },
      onClose: () => () => undefined,
      close: async () => undefined
    }
    const connection: KernelSessionConnection = {
      client,
      greeting,
      close: async () => undefined
    } as KernelSessionConnection
    const fakeFactory = {
      hostCapabilityNames: () => [],
      configureClient: () => () => undefined,
      assertConnectionIdentity: () => undefined,
      rpcTimeoutMs: () => 5_000,
      requestOptions: () => ({}),
      handleKernelEvent: () => undefined,
      hasLiveSessions: () => true,
      hasActiveSessions: () => true,
      notifyHostDisconnected: () => undefined,
      resetHostStreamingAccumulators: () => undefined,
      interruptHost: () => undefined,
      reopenHostSessions: async () => undefined,
      removeBinding: () => undefined,
      disposeBinding: async () => undefined
    }
    const host = new KernelExecutionHost(
      'ssh:gpu-e2e',
      fakeFactory as never,
      async () => connection
    )
    await host.client(
      { sessionId: manifest.sessionId, cwd: '/srv/work' } as never,
      new AbortController().signal
    )
    const binding: SessionBinding = {
      logicalSessionId: manifest.sessionId,
      kernelSessionId: 'kernel-session-e2e',
      hostKey: 'ssh:gpu-e2e',
      params: { sessionId: manifest.sessionId, cwd: '/srv/work' } as never,
      resources: {},
      sink: { event: () => undefined, state: () => undefined, approval: () => undefined },
      kernelInstanceId: 'kernel-e2e',
      state: { messages: [] },
      disposed: false,
      activeAgentRuns: 0,
      activeAgentRunOwners: new Map()
    }
    const driver = new KernelRoutedSessionDriver(fakeFactory as never, host, binding)

    const run = registry.startRun({
      sessionId: manifest.sessionId,
      runId: 'host-run-e2e',
      execute: async () => {
        await driver.prompt('run experiment', { hostRunId: 'host-run-e2e' })
      }
    })
    assert.equal(registry.activeCount, 1)

    await new Promise((resolve) => setTimeout(resolve, 10))
    eventListener?.({
      kind: 'event',
      seq: 1,
      type: KERNEL_EVENT_CONTROLLER_SUPERSEDED,
      payload: { generation: 2 }
    })

    await run.done
    assert.equal(registry.activeCount, 0)
    assert.equal(settledCount, 1)

    const failedEvent = events.find((e) => e.type === 'run_failed')
    assert.ok(failedEvent && failedEvent.type === 'run_failed')
    const presentation = kernelErrorPresentation(failedEvent.errorMessage)
    assert.ok(presentation)
    assert.equal(presentation.code, 'NOT_CONTROLLER')
    assert.equal(presentation.action, 'reconnect')
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('remote dev kernel-home-dev preserves managed runtime roots, project boundaries, and trust zones', () => {
  const prodAgentDir = '/srv/phi/kernel-home/agent'
  const devAgentDir = '/srv/phi/kernel-home-dev/agent'

  assert.ok(resolveRuntimeRoots(prodAgentDir).includes('/srv/phi'))
  assert.ok(resolveRuntimeRoots(devAgentDir).includes('/srv/phi'))

  assert.ok(managedRuntimeSubdirs(prodAgentDir).includes('/srv/phi/envs'))
  assert.ok(managedRuntimeSubdirs(devAgentDir).includes('/srv/phi/envs'))
  assert.ok(managedRuntimeSubdirs(devAgentDir).includes('/srv/phi/bin'))

  assert.ok(collectManagedRuntimeSubdirs(prodAgentDir).includes('/srv/phi/envs'))
  assert.ok(collectManagedRuntimeSubdirs(devAgentDir).includes('/srv/phi/envs'))
  assert.ok(collectManagedRuntimeSubdirs(devAgentDir).includes('/srv/phi/bin'))
})

test('NOT_CONTROLLER is excluded from automatic model fallback and classified as kernel takeover', () => {
  const err = new KernelEngineError(
    'NOT_CONTROLLER',
    'Another connection took over this remote kernel instance.'
  )
  assert.equal(isModelRequestError(err), false)

  const classified = classifyRemoteProjectConnectionError(err)
  assert.ok(classified)
  assert.equal(classified.phase, 'offline')
  assert.match(classified.message ?? '', /接管/)
})

test('createKernelHostForParams replaces a superseded host so explicit reconnect succeeds', () => {
  const hosts = new Map<string, KernelExecutionHost>()
  let closedOld = false
  const fakeSupersededHost = {
    isSuperseded: true,
    close: async () => {
      closedOld = true
    }
  } as unknown as KernelExecutionHost
  hosts.set('ssh:gpu-1', fakeSupersededHost)

  const fresh = createKernelHostForParams(
    { agentDir: '/tmp/phi-dev', remoteProject: { location: { hostProfileId: 'gpu-1' } } },
    hosts,
    () => undefined,
    {} as never,
    {
      launchLocal: async () => ({}) as never,
      launchRemote: async () => ({}) as never,
      localAgentDir: () => '/tmp/phi-dev'
    }
  )

  assert.notEqual(fresh, fakeSupersededHost)
  assert.equal(fresh.isSuperseded, false)
  assert.equal(hosts.get('ssh:gpu-1'), fresh)
  assert.equal(closedOld, true)
})

test('isProtectedWritePath protects PI_CODING_AGENT_DIR (.phi-dev) even when agentDir arg is omitted', () => {
  const prev = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = '/Users/dev/.phi-dev'
  try {
    assert.equal(
      isProtectedWritePath(
        '/Users/dev/project',
        '/Users/dev/.phi-dev/auth.json',
        undefined,
        '/Users/dev'
      ),
      true
    )
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prev
  }
})
