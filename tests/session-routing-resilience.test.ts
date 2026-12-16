import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelClientError } from '../src/main/agent/engine/kernel-client'
import { KernelSessionFactory } from '../src/main/agent/engine/kernel-session-factory'
import { KernelEngineError } from '../src/main/agent/engine/kernel-session-support'
import {
  RemoteSessionCapabilityError,
  SessionRoutingEngine,
  type RoutedSessionDriver,
  type RoutedSessionFactory,
  type RoutedSessionSink
} from '../src/main/agent/engine/session-routing-engine'
import { resolveRuntimeToolApproval } from '../src/main/agent/runtime/runtime-tool-approval'
import { RuntimeReferenceError } from '../src/main/agent/session/runtime-reference'

import { FakeKernelClient, legacyEngine, params } from './helpers/kernelSessionFactoryFake'

function stubDriver(overrides: Partial<RoutedSessionDriver> = {}): RoutedSessionDriver {
  return {
    isLive: true,
    state: () => ({ cwd: '/project', messages: [] }),
    prompt: async () => ({ cwd: '/project', messages: [] }),
    followUp: async () => ({ cwd: '/project', messages: [] }),
    contextUsage: async () => null,
    rename: async () => ({ cwd: '/project', messages: [] }),
    abort: async () => ({ cwd: '/project', messages: [] }),
    dispose: async () => undefined,
    ...overrides
  }
}

test('agentRuns.list and shellJobs.list return healthy owners jobs when another owner transport closes', async () => {
  const drivers = new Map<string, RoutedSessionDriver>([
    [
      'healthy-session',
      stubDriver({
        agentRuns: {
          list: async () => [{ runId: 'run-healthy', agent: 'Explorer', state: 'running' }],
          resourceOwner: () => ({ toolOwner: 'Explorer', allowedSkills: [] }),
          steer: async () => undefined,
          stop: async () => undefined,
          wait: async () => []
        },
        shellJobs: {
          list: async () => [
            {
              agentSessionId: 'healthy-session',
              jobId: 'job-healthy',
              command: 'sleep 10',
              state: 'running',
              startedAt: 1
            }
          ],
          cancel: async () => ({ ok: true })
        }
      })
    ],
    [
      'closed-transport-session',
      stubDriver({
        agentRuns: {
          list: async () => {
            throw new KernelEngineError('INTERNAL', 'Kernel transport closed.')
          },
          resourceOwner: () => ({ toolOwner: 'Explorer', allowedSkills: [] }),
          steer: async () => undefined,
          stop: async () => undefined,
          wait: async () => []
        },
        shellJobs: {
          list: async () => {
            throw new KernelEngineError('INTERNAL', 'Kernel transport closed.')
          },
          cancel: async () => ({ ok: true })
        }
      })
    ],
    [
      'disconnected-session',
      stubDriver({
        isLive: false,
        agentRuns: {
          list: async () => {
            throw new Error('should not query non-live driver')
          },
          resourceOwner: () => ({ toolOwner: 'Explorer', allowedSkills: [] }),
          steer: async () => undefined,
          stop: async () => undefined,
          wait: async () => []
        },
        shellJobs: {
          list: async () => {
            throw new Error('should not query non-live driver')
          },
          cancel: async () => ({ ok: true })
        }
      })
    ]
  ])

  const factory: RoutedSessionFactory = {
    create: async (createParams) => drivers.get(createParams.sessionId)!
  }
  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  await engine.sessions.create(params('healthy-session'))
  await engine.sessions.create(params('closed-transport-session'))
  await engine.sessions.create(params('disconnected-session'))

  const agentRuns = await engine.agentRuns.list({})
  assert.deepEqual(agentRuns, [
    {
      runId: 'run-healthy',
      agent: 'Explorer',
      state: 'running',
      agentSessionId: 'healthy-session'
    }
  ])

  const shellJobs = await engine.shellJobs.list({})
  assert.deepEqual(shellJobs, [
    {
      agentSessionId: 'healthy-session',
      jobId: 'job-healthy',
      command: 'sleep 10',
      state: 'running',
      startedAt: 1
    }
  ])
})

test('shellJobs.list filters by kernelSessionId and maps agentSessionId to the desktop logical sessionId', async () => {
  const cancelled: Array<{ driver: string; jobId: string }> = []
  const sharedKernelJobs = [
    {
      agentSessionId: 'kernel-uuid-alpha',
      jobId: 'bg_1',
      command: 'STAR --runThreadN 16',
      state: 'running',
      startedAt: 100
    },
    {
      agentSessionId: 'kernel-uuid-beta',
      jobId: 'bg_2',
      command: 'python train.py',
      state: 'running',
      startedAt: 200
    }
  ]

  const drivers = new Map<string, RoutedSessionDriver>([
    [
      'logical-alpha',
      stubDriver({
        kernelSessionId: () => 'kernel-uuid-alpha',
        shellJobs: {
          list: async () => sharedKernelJobs,
          cancel: async (jobId) => {
            cancelled.push({ driver: 'logical-alpha', jobId })
            return { ok: true }
          }
        }
      })
    ],
    [
      'logical-beta',
      stubDriver({
        kernelSessionId: () => 'kernel-uuid-beta',
        shellJobs: {
          list: async () => sharedKernelJobs,
          cancel: async (jobId) => {
            cancelled.push({ driver: 'logical-beta', jobId })
            return { ok: true }
          }
        }
      })
    ]
  ])

  const factory: RoutedSessionFactory = {
    create: async (createParams) => drivers.get(createParams.sessionId)!
  }
  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  await engine.sessions.create(params('logical-alpha'))
  await engine.sessions.create(params('logical-beta'))

  const shellJobs = await engine.shellJobs.list({})
  assert.deepEqual(shellJobs, [
    {
      agentSessionId: 'logical-alpha',
      jobId: 'bg_1',
      command: 'STAR --runThreadN 16',
      state: 'running',
      startedAt: 100
    },
    {
      agentSessionId: 'logical-beta',
      jobId: 'bg_2',
      command: 'python train.py',
      state: 'running',
      startedAt: 200
    }
  ])

  const cancelResult = await engine.shellJobs.cancel({
    sessionId: 'logical-alpha',
    jobId: 'bg_1'
  })
  assert.deepEqual(cancelResult, { ok: true })
  assert.deepEqual(cancelled, [{ driver: 'logical-alpha', jobId: 'bg_1' }])
})

test('respondToolApproval returns cleanly after dispose, disconnect, or duplicate settlement', async () => {
  const sinks = new Map<string, RoutedSessionSink>()
  let disconnectedLive = true
  const delivered: string[] = []

  const factory: RoutedSessionFactory = {
    create: async (createParams, _signal, sink) => {
      sinks.set(createParams.sessionId, sink)
      if (createParams.sessionId === 'session-disconnect') {
        const driver = stubDriver({
          respondToolApproval: async (requestId) => {
            delivered.push(requestId)
          }
        })
        Object.defineProperty(driver, 'isLive', {
          get: () => disconnectedLive
        })
        return driver
      }
      return stubDriver({
        respondToolApproval: async (requestId) => {
          delivered.push(requestId)
        }
      })
    }
  }

  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  await engine.sessions.create(params('session-dispose'))
  await engine.sessions.create(params('session-disconnect'))
  await engine.sessions.create(params('session-duplicate'))

  // 1. Disposed while approval is in flight
  sinks.get('session-dispose')!.approval?.({ requestId: 'req-disposed', toolName: 'bash' })
  await engine.sessions.dispose({ sessionId: 'session-dispose' })
  await assert.doesNotReject(
    engine.events.respondToolApproval('req-disposed', { block: true, reason: 'disposed' })
  )

  // 2. Disconnected (isLive === false) while approval is in flight
  sinks.get('session-disconnect')!.approval?.({ requestId: 'req-disconnected', toolName: 'bash' })
  disconnectedLive = false
  await assert.doesNotReject(engine.events.respondToolApproval('req-disconnected', null))

  // 3. Duplicate settlement of an already-handled approval
  sinks.get('session-duplicate')!.approval?.({ requestId: 'req-dup', toolName: 'bash' })
  await assert.doesNotReject(engine.events.respondToolApproval('req-dup', null))
  await assert.doesNotReject(engine.events.respondToolApproval('req-dup', null))
  assert.deepEqual(delivered, ['req-dup'])

  // 4. Unknown approval never registered with a routed session still fails closed
  await assert.rejects(
    engine.events.respondToolApproval('never-registered', null),
    RemoteSessionCapabilityError
  )
})

test('KernelRoutedSessionDriver.respondToolApproval ignores Kernel transport closed errors', async () => {
  const client = new FakeKernelClient()
  const baseRequest = client.request.bind(client)
  client.request = async (method, requestParams, context) => {
    if (method === 'approval.respond') {
      throw new KernelClientError({ code: 'INTERNAL', message: 'Kernel transport closed.' })
    }
    return baseRequest(method, requestParams, context)
  }

  const factory = new KernelSessionFactory({
    launchLocal: async () => ({
      client,
      greeting: {
        protocol: { major: 1, minor: 0 },
        kernel: { version: 'test', ompVersion: 'test' },
        kernelInstanceId: 'kernel-instance',
        controllerGeneration: 1,
        capabilities: [],
        lastSeq: 0,
        runtime: { home: '/home/test', agentDir: '/agent' }
      },
      close: async () => undefined
    })
  })

  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  const received: unknown[] = []
  engine.events.onToolApproval('transport-close-approval', (request) => {
    received.push(request)
  })
  await engine.sessions.create(params('transport-close-approval'))

  client.emit({
    kind: 'event',
    seq: 1,
    type: 'approval.requested',
    sessionId: 'kernel-1',
    payload: {
      approvalId: 'approval-midflight-close',
      toolName: 'bash',
      input: { command: 'ls' }
    }
  })
  assert.equal(received.length, 1)

  await assert.doesNotReject(
    engine.events.respondToolApproval('approval-midflight-close', { block: false })
  )
})

test('resolveRuntimeToolApproval never leaks unhandled rejections when respondToolApproval fails', async () => {
  const errors = [
    new RemoteSessionCapabilityError('tool approval'),
    new RuntimeReferenceError('REMOTE_OPERATION_REQUIRED', '远程会话已中断，需要显式恢复'),
    new KernelEngineError('INTERNAL', 'Kernel transport closed.'),
    new Error('unexpected approval transport failure')
  ]

  for (const [index, error] of errors.entries()) {
    const engine = legacyEngine()
    engine.events.respondToolApproval = async () => {
      throw error
    }
    const controller = new AbortController()
    await assert.doesNotReject(
      resolveRuntimeToolApproval({
        engine,
        sessionId: `session-${index}`,
        request: {
          requestId: `req-${index}`,
          toolName: 'bash',
          input: { command: 'echo hi' }
        },
        handlers: [async () => ({ block: false })],
        signal: controller.signal
      })
    )
  }
})

test('agentRuns.list retains last-known active runs during transient reconnect and clears on dispose', async () => {
  let isLive = true
  const driver = stubDriver({
    agentRuns: {
      list: async () => [
        { runId: 'run-active', agent: 'BioInfo', state: 'running' },
        { runId: 'run-done', agent: 'BioInfo', state: 'done' }
      ],
      resourceOwner: () => ({ toolOwner: 'BioInfo', allowedSkills: [] }),
      steer: async () => undefined,
      stop: async () => undefined,
      wait: async () => []
    }
  })
  Object.defineProperty(driver, 'isLive', { get: () => isLive })

  const factory: RoutedSessionFactory = {
    create: async () => driver
  }
  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  await engine.sessions.create(params('reconnect-session'))

  const initial = (await engine.agentRuns.list({})) as unknown[]
  assert.equal(initial.length, 2)

  // Transient disconnect: active run is retained, completed run is not cached as active
  isLive = false
  const duringReconnect = await engine.agentRuns.list({})
  assert.deepEqual(duringReconnect, [
    { runId: 'run-active', agent: 'BioInfo', state: 'running', agentSessionId: 'reconnect-session' }
  ])

  // Permanent dispose clears cached runs
  await engine.sessions.dispose({ sessionId: 'reconnect-session' })
  const afterDispose = await engine.agentRuns.list({})
  assert.deepEqual(afterDispose, [])
})

test('agentRuns.list caches host agent_run_started, promotes foreground runs to background, and clears on agent_run_finished_host', async () => {
  let isLive = true
  let listRuns: () => Promise<Record<string, unknown>[]> = async () => []
  let capturedSink: RoutedSessionSink | undefined
  const driver = stubDriver({
    agentRuns: {
      list: () => listRuns(),
      resourceOwner: () => ({ toolOwner: 'PlanStep', allowedSkills: [] }),
      steer: async () => undefined,
      stop: async () => undefined,
      wait: async () => []
    }
  })
  Object.defineProperty(driver, 'isLive', { get: () => isLive })

  const factory: RoutedSessionFactory = {
    create: async (_params, _signal, sink) => {
      capturedSink = sink
      return driver
    }
  }
  const engine = new SessionRoutingEngine(legacyEngine(), () => factory)
  await engine.sessions.create(params('host-event-session'))
  assert.ok(capturedSink)

  // 1. Host-origin agent_run_started caches active run during transient disconnect
  capturedSink.event({
    type: 'agent_run_started',
    runId: 'host-run-1',
    agent: 'ScientificAudit',
    origin: 'host'
  } as never)

  // 2. Foreground agent_execution_started promoted to background via agent_execution_background
  capturedSink.event({
    type: 'agent_execution_started',
    agentRunId: 'tool-run-1',
    agentName: 'BioInfo'
  } as never)
  capturedSink.event({
    type: 'agent_execution_background',
    agentRunId: 'tool-run-1',
    agentName: 'BioInfo'
  } as never)

  isLive = false
  const cachedDuringReconnect = await engine.agentRuns.list({})
  assert.equal(cachedDuringReconnect.length, 2)
  assert.equal(cachedDuringReconnect[0].runId, 'host-run-1')
  assert.equal(cachedDuringReconnect[0].agent, 'ScientificAudit')
  assert.equal(cachedDuringReconnect[0].state, 'running')
  assert.equal(cachedDuringReconnect[0].background, true)
  assert.equal(cachedDuringReconnect[0].agentSessionId, 'host-event-session')
  assert.equal(typeof cachedDuringReconnect[0].startedAt, 'number')
  assert.equal(cachedDuringReconnect[1].runId, 'tool-run-1')
  assert.equal(cachedDuringReconnect[1].agent, 'BioInfo')
  assert.equal(cachedDuringReconnect[1].state, 'running')
  assert.equal(cachedDuringReconnect[1].background, true)
  assert.equal(cachedDuringReconnect[1].agentSessionId, 'host-event-session')
  assert.equal(typeof cachedDuringReconnect[1].startedAt, 'number')

  // 3. agent_run_finished_host removes the host run from cached active runs
  capturedSink.event({
    type: 'agent_run_finished_host',
    runId: 'host-run-1',
    state: 'done'
  } as never)
  const afterHostFinish = await engine.agentRuns.list({})
  assert.equal(afterHostFinish.length, 1)
  assert.equal(afterHostFinish[0].runId, 'tool-run-1')

  // 4. agentRunFinished sink hook evicts tool-origin runs without emitting a duplicate timeline event
  capturedSink.agentRunFinished?.('tool-run-1')
  const afterToolFinish = await engine.agentRuns.list({})
  assert.deepEqual(afterToolFinish, [])

  // 5. live list() retains 'accepted' and 'started' states in fallback cache
  isLive = true
  listRuns = async () => [
    { runId: 'acc-1', agent: 'BioInfo', state: 'accepted', startedAt: 1000 },
    { runId: 'str-1', agent: 'BioInfo', state: 'started', startedAt: 2000 },
    { runId: 'done-1', agent: 'BioInfo', state: 'done', startedAt: 3000 }
  ]
  await engine.agentRuns.list({})
  isLive = false
  const cachedActiveStates = await engine.agentRuns.list({})
  assert.deepEqual(
    cachedActiveStates.map((r) => [r.runId, r.state]),
    [
      ['acc-1', 'accepted'],
      ['str-1', 'started']
    ]
  )
})
