import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import { buildEnvRequestTool } from '../src/main/agent/content/env-request-tool'
import type { SkillHostRequest } from '../src/main/agent/content/skill-tools'
import { HostServiceRegistry } from '../src/main/agent/engine/host-service-registry'
import {
  KernelProtocolClient,
  type KernelClientTransport
} from '../src/main/agent/engine/kernel-client'
import {
  DESKTOP_SERVICE_HOST_CAPABILITIES,
  registerKernelDesktopServicesBroker
} from '../src/main/agent/engine/kernel-host/desktop-services-broker'
import { RemoteEnvironmentService } from '../src/main/agent/remote-runtime/environment-service'
import { createRemoteRuntimeFixture, installFakeMicromamba } from './helpers/remoteRuntimeFixture'

class PairedTransport implements FrameTransport, KernelClientTransport {
  peer?: PairedTransport
  private readonly lines = new Set<(line: string) => void>()
  private readonly closes = new Set<() => void>()

  send(line: string): void {
    queueMicrotask(() => {
      for (const listener of this.peer?.lines ?? []) listener(line)
    })
  }

  onLine(callback: (line: string) => void): void {
    this.lines.add(callback)
  }

  onClose(callback: () => void): void {
    this.closes.add(callback)
  }

  close(): void {
    for (const listener of this.closes) listener()
    for (const listener of this.peer?.closes ?? []) listener()
  }
}

function pair(): [PairedTransport, PairedTransport] {
  const client = new PairedTransport()
  const server = new PairedTransport()
  client.peer = server
  server.peer = client
  return [client, server]
}

test('remote env_request forwards verified identity and cancels by request id', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  let finish: ((value: unknown) => void) | undefined
  const request: SkillHostRequest = async (method, params) => {
    const body = params as Record<string, unknown>
    calls.push({ method, params: body })
    if (method === 'environments.request') {
      return new Promise((resolve) => {
        finish = resolve
      })
    }
    if (method === 'environments.cancel') {
      finish?.({ error: '远程环境创建已取消' })
      return undefined
    }
    throw new Error(`unexpected ${method}`)
  }
  const tool = buildEnvRequestTool(request, {
    runtimeSessionId: 'runtime-1',
    requireEnvironment: true,
    remoteProject: { sessionId: 'phi-session-1', projectId: 'project-1' }
  })
  const controller = new AbortController()
  const pending = tool.execute(
    'call-1',
    { packages: ['six'], reason: 'need six', environment: 'phi:python@1' },
    undefined,
    { cwd: '/local/anchor', recentUserImages: () => [] } as never,
    controller.signal
  )
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  const result = await pending
  assert.equal(calls[0]?.method, 'environments.request')
  assert.equal(calls[0]?.params.remoteSessionId, 'phi-session-1')
  assert.equal(calls[0]?.params.projectId, 'project-1')
  assert.equal(typeof calls[0]?.params.requestId, 'string')
  assert.deepEqual(calls[1], {
    method: 'environments.cancel',
    params: {
      requestId: calls[0]?.params.requestId,
      runtimeSessionId: 'runtime-1',
      remoteSessionId: 'phi-session-1',
      projectId: 'project-1'
    }
  })
  assert.equal(result.isError, true)
  assert.match((result.content[0] as { text: string }).text, /取消/u)
})

test('remote env_request surfaces a successful local-cache retry notice', async () => {
  const request: SkillHostRequest = async (method) => {
    assert.equal(method, 'environments.request')
    return {
      ref: 'project:python-x1',
      envId: 'env-1',
      name: 'python-x1',
      added: ['six'],
      notice: '使用了本地缓存'
    }
  }
  const tool = buildEnvRequestTool(request, {
    runtimeSessionId: 'runtime-1',
    requireEnvironment: true
  })

  const result = await tool.execute(
    'call-1',
    { packages: ['six'], reason: 'need six', environment: 'phi:python@1' },
    undefined,
    { cwd: '/local/anchor', recentUserImages: () => [] } as never,
    undefined
  )

  assert.equal(result.isError, undefined)
  assert.match((result.content[0] as { text: string }).text, /使用了本地缓存/u)
})

test('main-session env_request without remoteProject generates requestId and cancels via environments.cancel without forging remote identity', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  let finish: ((value: unknown) => void) | undefined
  const request: SkillHostRequest = async (method, params) => {
    const body = params as Record<string, unknown>
    calls.push({ method, params: body })
    if (method === 'environments.request') {
      return new Promise((resolve) => {
        finish = resolve
      })
    }
    if (method === 'environments.cancel') {
      finish?.({ error: 'Remote environment creation cancelled' })
      return undefined
    }
    throw new Error(`unexpected ${method}`)
  }

  const tool = buildEnvRequestTool(request, {
    runtimeSessionId: 'kernel-session-1',
    requireEnvironment: true
  })
  const controller = new AbortController()
  const pending = tool.execute(
    'call-main-1',
    { packages: ['six'], reason: 'need six', environment: 'phi:python@1' },
    undefined,
    { cwd: '/remote/project', recentUserImages: () => [] } as never,
    controller.signal
  )
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  const result = await pending

  assert.equal(calls[0]?.method, 'environments.request')
  assert.equal(typeof calls[0]?.params.requestId, 'string')
  assert.equal(calls[0]?.params.remoteSessionId, undefined)
  assert.equal(calls[0]?.params.projectId, undefined)
  assert.deepEqual(calls[1], {
    method: 'environments.cancel',
    params: {
      requestId: calls[0]?.params.requestId,
      runtimeSessionId: 'kernel-session-1'
    }
  })
  assert.equal(result.isError, true)
  assert.match((result.content[0] as { text: string }).text, /cancelled/u)
})

test('remote main-session env_request cancels end-to-end across kernel host broker and RemoteEnvironmentService', async () => {
  const fixture = createRemoteRuntimeFixture()
  const prompted = Promise.withResolvers<void>()
  const confirmation = Promise.withResolvers<boolean>()
  const [clientTransport, serverTransport] = pair()
  const core = new KernelProtocolCore({ kernelVersion: 'test', ompVersion: 'test' })
  core.attachTransport(serverTransport, { trusted: true, connectionId: 'desktop' })
  const client = new KernelProtocolClient(clientTransport)
  const services = new HostServiceRegistry()
  let broker: ReturnType<typeof registerKernelDesktopServicesBroker> | undefined
  try {
    installFakeMicromamba(fixture)
    const remoteService = new RemoteEnvironmentService({
      micromambaVersion: 'test',
      openWorkspace: async () => fixture.workspace,
      confirm: () => {
        prompted.resolve()
        return confirmation.promise
      },
      resolveBasePackages: async () => ['python=3.12']
    })
    const seenCancelParams: Array<Record<string, unknown>> = []
    services.register('environments.request', (params) => remoteService.request(params))
    services.register('environments.cancel', (params) => {
      seenCancelParams.push(params as Record<string, unknown>)
      remoteService.cancel(params)
      return undefined
    })

    broker = registerKernelDesktopServicesBroker(client, {
      services,
      resolveSession: (sessionId) =>
        sessionId === 'kernel-1'
          ? {
              kernelSessionId: 'kernel-1',
              runtimeSessionId: 'runtime-1',
              cwd: '/remote/project',
              executionHost: 'ssh',
              remoteProject: { sessionId: 'phi-1', projectId: 'project-1' }
            }
          : undefined,
      evaluateDecision: async (_binding, model) => ({
        choice: 'uncertain',
        source: 'model',
        model,
        fallbackReason: 'not_configured'
      }),
      memory: {
        read: () => ({ snapshot: { summary: '', summaryUpdatedAt: null, lessons: [] } }),
        learn: async () => ({ stored: 1 }),
        ingest: async () => ({ accepted: true }),
        deleteLesson: async () => ({
          snapshot: { summary: '', summaryUpdatedAt: null, lessons: [] }
        }),
        clear: async () => undefined
      }
    })
    await client.hello({ hostCapabilities: [...DESKTOP_SERVICE_HOST_CAPABILITIES] })

    const kernelRequestHost: SkillHostRequest = (method, params) =>
      core.requestHost(method, params as never, { sessionId: 'kernel-1', runId: 'run-1' })

    const tool = buildEnvRequestTool(kernelRequestHost, {
      runtimeSessionId: 'kernel-1',
      requireEnvironment: true
    })
    const abortController = new AbortController()
    const pending = tool.execute(
      'call-broker-1',
      { packages: ['six'], reason: 'cancel test', environment: 'phi:python@1' },
      undefined,
      { cwd: '/remote/project', recentUserImages: () => [] } as never,
      abortController.signal
    )
    await prompted.promise
    abortController.abort()
    const result = await pending

    assert.equal(result.isError, true)
    assert.match((result.content[0] as { text: string }).text, /cancelled/u)
    assert.equal(seenCancelParams.length, 1)
    assert.equal(seenCancelParams[0]?.runtimeSessionId, 'runtime-1')
    assert.equal(seenCancelParams[0]?.remoteSessionId, 'phi-1')
    assert.equal(seenCancelParams[0]?.projectId, 'project-1')
    assert.equal(typeof seenCancelParams[0]?.requestId, 'string')
  } finally {
    confirmation.resolve(false)
    broker?.close()
    await client.close()
    fixture.cleanup()
  }
})
