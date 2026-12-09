import assert from 'node:assert/strict'
import test from 'node:test'

import { RemoteNotebookRuntimeController } from '../src/main/agent/notebook/remote-analysis-notebook-backend'
import type {
  JupyterRuntimeBackend,
  JupyterRuntimeStatus
} from '../src/main/agent/notebook/jupyter-runtime-backend'

function deferred(): {
  promise: Promise<void>
  resolve: () => void
  reject: (error: Error) => void
} {
  let resolve = (): void => undefined
  let reject!: (error: Error) => void
  const promise = new Promise<void>((accept, decline) => {
    resolve = accept
    reject = decline
  })
  return { promise, resolve, reject }
}

function fakeRuntime(
  start: Promise<void>
): JupyterRuntimeBackend & { state: JupyterRuntimeStatus } {
  const runtime: JupyterRuntimeBackend & { state: JupyterRuntimeStatus } = {
    kind: 'ssh' as const,
    state: {
      kind: 'ssh' as const,
      projectCwd: '/server/project',
      state: 'stopped' as const,
      hasConnection: false
    },
    status: () => runtime.state,
    start: async () => {
      runtime.state = {
        ...runtime.state,
        state: 'preparing_environment',
        hasConnection: false
      }
      await start
      runtime.state = { ...runtime.state, state: 'ready', hasConnection: true }
    },
    stop: async () => {
      runtime.state = { ...runtime.state, state: 'stopped', hasConnection: false }
    },
    connection: () => null
  }
  return runtime
}

test('remote runtime start returns progress immediately and later becomes ready', async () => {
  const gate = deferred()
  const controller = new RemoteNotebookRuntimeController({
    projectCwd: '/server/project',
    serverLabel: 'cluster-login',
    runtime: fakeRuntime(gate.promise)
  })

  const starting = controller.start()
  assert.equal(starting.state, 'preparing_environment')
  assert.equal(starting.runtimeKind, 'ssh')
  assert.equal(starting.serverLabel, 'cluster-login')
  gate.resolve()
  await controller.waitForStart()
  assert.equal(controller.status().state, 'ready')
})

test('remote runtime preserves actionable environment errors without local fallback', async () => {
  const gate = deferred()
  const controller = new RemoteNotebookRuntimeController({
    projectCwd: '/server/project',
    serverLabel: 'cluster-login',
    runtime: fakeRuntime(gate.promise)
  })

  controller.start()
  gate.reject(new Error('未检测到 micromamba；请在设置 → 远程主机点击“安装 micromamba”按钮。'))
  await controller.waitForStart()

  const status = controller.status()
  assert.equal(status.state, 'error')
  assert.match(status.message ?? '', /安装 micromamba/)
  assert.doesNotMatch(status.message ?? '', /本机创建/)
})

test('remote runtime stop cancels an in-flight explicit start', async () => {
  let cancelled = false
  const runtime = fakeRuntime(
    new Promise<void>((_resolve, reject) => {
      setTimeout(() => {
        if (cancelled) reject(new Error('远程 Notebook 环境准备已取消'))
      }, 0)
    })
  )
  runtime.stop = async () => {
    cancelled = true
    runtime.state = { ...runtime.state, state: 'stopped', hasConnection: false }
  }
  const controller = new RemoteNotebookRuntimeController({
    projectCwd: '/server/project',
    serverLabel: 'cluster-login',
    runtime
  })

  controller.start()
  const stopped = await controller.stop()
  assert.equal(stopped.state, 'stopped')
  assert.equal(cancelled, true)
})

test('ensureReady unblocks a second waiter immediately if its signal aborts while approval is pending', async () => {
  const startGate = deferred()
  let resolveApproval!: (approved: boolean) => void
  const approvalPromise = new Promise<boolean>((resolve) => {
    resolveApproval = resolve
  })
  const controller = new RemoteNotebookRuntimeController({
    projectCwd: '/server/project',
    serverLabel: 'cluster-login',
    runtime: fakeRuntime(startGate.promise)
  })

  const c1 = new AbortController()
  const c2 = new AbortController()
  const caller1 = controller.ensureReady({
    signal: c1.signal,
    approveRemoteJupyterStart: () => approvalPromise
  })
  const caller2 = controller.ensureReady({
    signal: c2.signal,
    approveRemoteJupyterStart: () => approvalPromise
  })

  c2.abort(new Error('caller 2 cancelled during approval'))
  await assert.rejects(caller2, /caller 2 cancelled during approval/)

  // Caller 1 can still approve and complete cleanly after Caller 2 left.
  resolveApproval(true)
  startGate.resolve()
  await caller1
  assert.equal(controller.status().state, 'ready')
})

test('ensureReady stops agent-initiated start when the last concurrent waiter aborts even if caller 1 aborted first', async () => {
  const startGate = deferred()
  let stopCalls = 0
  const runtime = fakeRuntime(startGate.promise)
  runtime.stop = async () => {
    stopCalls += 1
    startGate.resolve()
    runtime.state = { ...runtime.state, state: 'stopped', hasConnection: false }
  }
  const controller = new RemoteNotebookRuntimeController({
    projectCwd: '/server/project',
    serverLabel: 'cluster-login',
    runtime
  })

  const c1 = new AbortController()
  const c2 = new AbortController()
  const caller1 = controller.ensureReady({
    signal: c1.signal,
    approveRemoteJupyterStart: async () => true
  })
  // Wait for caller 1 to initiate start() and enter waitUntilReady.
  await new Promise<void>((resolve) => setTimeout(resolve, 10))
  const caller2 = controller.ensureReady({
    signal: c2.signal,
    approveRemoteJupyterStart: async () => true
  })
  await new Promise<void>((resolve) => setTimeout(resolve, 10))

  // Caller 1 aborts while Caller 2 is still waiting -> must NOT stop yet.
  c1.abort(new Error('caller 1 cancelled'))
  await assert.rejects(caller1, /caller 1 cancelled/)
  assert.equal(stopCalls, 0)

  // Caller 2 (the last waiter) aborts -> MUST stop the agent-initiated start.
  c2.abort(new Error('caller 2 cancelled'))
  await assert.rejects(caller2, /caller 2 cancelled/)
  assert.equal(stopCalls, 1)
})

test('ensureReady does not stop a user-initiated start when an agent waiter aborts', async () => {
  const startGate = deferred()
  let stopCalls = 0
  const runtime = fakeRuntime(startGate.promise)
  runtime.stop = async () => {
    stopCalls += 1
    runtime.state = { ...runtime.state, state: 'stopped', hasConnection: false }
  }
  const controller = new RemoteNotebookRuntimeController({
    projectCwd: '/server/project',
    serverLabel: 'cluster-login',
    runtime
  })

  controller.start()
  const c1 = new AbortController()
  const waiter = controller.ensureReady({ signal: c1.signal })
  await new Promise<void>((resolve) => setTimeout(resolve, 10))
  c1.abort(new Error('agent waiter cancelled'))
  await assert.rejects(waiter, /agent waiter cancelled/)
  assert.equal(stopCalls, 0)
  startGate.resolve()
  await controller.waitForStart()
})
