import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  HOST_REQUEST_UNCONFIRMED_AFTER_DISCONNECT_REASON,
  KERNEL_HOST_CAPABILITIES,
  KERNEL_HOST_CAPABILITY_REGISTRY,
  PHI_KERNEL_PROTOCOL_VERSION,
  ProtocolEncodeError,
  hostCapabilityReconnectPolicy,
  type HostRequestFrame,
  type JsonValue,
  type KernelHostCapabilityName,
  type ProtocolError
} from '../src/shared/kernel-protocol'
import { KernelHostRequestManager } from '../src/kernel/host/host-request-manager'
import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import {
  KernelProtocolClient,
  type KernelClientTransport
} from '../src/main/agent/engine/kernel-client'
import { describeEnvironment, validateSkill } from '../src/main/agent/content'
import { createSkillHost } from '../src/main/agent/content/skill-host'
import { DEFAULT_SKILL_RUN_TIMEOUT_MS, runSkillScript } from '../src/main/agent/content/skill-run'
import { currentPlatform } from '../src/main/agent/envs'
import { createMissingToolPrompt } from '../src/main/agent/host-requests/missing-tool-prompt'
import { createMissingToolRuntime } from '../src/main/agent/missing-tool-runtime'
import { RemoteNotebookRuntimeController } from '../src/main/agent/notebook/remote-analysis-notebook-backend'
import type { Project } from '../src/main/agent/projects'
import { WrapperJobManager } from '../src/main/agent/wrappers/composition/job-manager'
import { wrapperJobHostHandlers } from '../src/main/agent/wrappers/composition/job-host-handlers'
import { resolveNextflowLaunch } from '../src/main/agent/wrappers/composition/nextflow-launch'
import { probeUnconfiguredRemoteHostForSharedAssets } from '../src/main/agent/wrappers/composition/shared-assets-remote'
import { copyMinimal, installReady, shell } from './helpers/fakeEnvironment'
import { FIXTURE_GFF, WRAPPER_ID, withSandbox } from './helpers/wrapperSandbox'

class PairedTransport implements FrameTransport, KernelClientTransport {
  peer?: PairedTransport
  private readonly lines = new Set<(line: string) => void>()
  private readonly closes = new Set<() => void>()
  private closed = false

  send(line: string): void {
    if (this.closed) return
    queueMicrotask(() => {
      if (this.closed) return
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
    if (this.closed) return
    this.closed = true
    for (const listener of this.closes) listener()
    const peer = this.peer
    if (peer && !peer.closed) {
      peer.closed = true
      for (const listener of peer.closes) listener()
    }
  }
}

function pair(): [PairedTransport, PairedTransport] {
  const client = new PairedTransport()
  const server = new PairedTransport()
  client.peer = server
  server.peer = client
  return [client, server]
}

const VALID_PARAMS: Readonly<Record<string, JsonValue>> = {
  'agentInteraction.request': {
    runtimeSessionId: 'sess-1',
    questions: [
      {
        question: 'Proceed?',
        header: 'Confirm',
        options: [
          { label: 'Yes', description: 'Continue' },
          { label: 'No', description: 'Cancel' }
        ]
      }
    ]
  },
  'planReview.request': {
    runtimeSessionId: 'sess-1',
    title: 'Plan',
    planContent: '# Plan',
    planFilePath: 'local://PLAN.md'
  },
  'browser.execute': {
    originSessionId: 'sess-1',
    requestId: 'req-browser',
    toolCallId: 'call-browser',
    command: { action: 'click', selector: '#ok' }
  },
  'environments.build': {
    runtimeSessionId: 'sess-1',
    cwd: '/tmp/project',
    ref: 'phi:python@1'
  },
  'environments.request': {
    runtimeSessionId: 'sess-1',
    cwd: '/tmp/project',
    packages: ['numpy'],
    reason: 'Analysis',
    environment: 'phi:python@1'
  },
  'environments.setupWsl': {
    runtimeSessionId: 'sess-1',
    action: 'install_wsl'
  },
  'capabilities.install': {
    runtimeSessionId: 'sess-1',
    toolCallId: 'call-install',
    requestId: 'req-install',
    candidateId: 'cand-1',
    reason: 'Install'
  },
  'skills.run': {
    requestId: 'req-skill-1',
    cwd: '/tmp/project',
    skill: 'echo',
    script: 'echo.py'
  },
  'notebookTool.execute': {
    action: 'run_cell',
    cwd: '/tmp/project',
    params: { path: 'notebooks/a.ipynb', cellId: 'cell-1' }
  },
  'wrapperJob.start': {
    id: 'nf-core/modules/fastqc',
    overrides: {}
  }
}

const VALID_RESULTS: Readonly<Record<string, JsonValue>> = {
  'skills.run': {
    envId: 'env-1',
    resolvedCommand: '/bin/python',
    exitCode: 0,
    stdout: 'ok',
    stderr: '',
    truncated: { stdout: false, stderr: false },
    durationMs: 12,
    warnings: []
  },
  'notebookTool.execute': { kind: 'notebook_cell_executed', summary: 'ok' },
  'wrapperJob.start': { ok: true, status: { runId: 'run-1', state: 'running' } }
}

const HUMAN_INTERACTIVE_CAPABILITIES: readonly KernelHostCapabilityName[] = [
  'agentInteraction.request',
  'planReview.request',
  'browser.execute',
  'environments.build',
  'environments.request',
  'capabilities.install',
  'skills.run',
  'notebookTool.execute',
  'wrapperJob.start'
]

const SIDE_EFFECT_AUDITED_CAPABILITIES = [
  'skills.run',
  'notebookTool.execute',
  'wrapperJob.start'
] as const

test('human-interactive capabilities remain interaction=user with no service timeout cutoff', async () => {
  for (const name of HUMAN_INTERACTIVE_CAPABILITIES) {
    const def = KERNEL_HOST_CAPABILITY_REGISTRY[name]
    assert.equal(def.interaction, 'user', `${name} must remain interaction='user'`)
    assert.equal('timeoutMs' in def, false, `${name} must not declare a service timeoutMs`)
  }

  // Even when a fast test override hostRequestTimeoutOverrideMs is set, user interactions never time out.
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    disconnectPolicy: 'wait-for-reconnect',
    hostRequestTimeoutOverrideMs: 10
  })
  const [clientTransport, serverTransport] = pair()
  core.attachTransport(serverTransport, { trusted: true, connectionId: 'c1' })
  const client = new KernelProtocolClient(clientTransport)
  const settled: string[] = []
  const release: Array<() => void> = []

  for (const name of HUMAN_INTERACTIVE_CAPABILITIES) {
    client.registerHostHandler(name, () => {
      return new Promise<JsonValue>((resolve) => {
        release.push(() => resolve(null))
      })
    })
  }
  await client.hello({ hostCapabilities: [...HUMAN_INTERACTIVE_CAPABILITIES] })

  const pending = HUMAN_INTERACTIVE_CAPABILITIES.map((name) =>
    core.requestHost(name, VALID_PARAMS[name], { sessionId: 'sess-1', runId: 'run-1' }).then(
      () => {
        settled.push(`resolved:${name}`)
      },
      (error: ProtocolError) => {
        settled.push(`rejected:${name}:${error.code}`)
      }
    )
  )

  await new Promise<void>((resolve) => setTimeout(resolve, 35))
  assert.deepEqual(settled, [])

  core.emitEvent(
    'run.completed',
    { runId: 'run-1', status: 'cancelled' },
    { sessionId: 'sess-1', runId: 'run-1' }
  )
  for (const done of release) done()
  await Promise.all(pending)
  await client.close()
})

test('production HostRequestManager honors per-capability service timeouts without clobbering', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const connection = { id: 'conn-1' }
  const controller = {
    connection,
    generation: 1,
    protocolMinor: PHI_KERNEL_PROTOCOL_VERSION.minor,
    capabilities: new Set<string>(KERNEL_HOST_CAPABILITIES)
  }
  const manager = new KernelHostRequestManager({
    kernelInstanceId: 'prod-timeout-check',
    replayCapacity: 16,
    disconnectPolicy: 'fail-pending',
    log: {},
    send: () => true,
    isCurrent: () => true,
    onCancelled: () => undefined
  })

  const settled = new Set<string>()
  const fast = manager
    .request('settings.nextActionSuggestionsEnabled', {}, {}, 1, { controller })
    .catch((error: ProtocolError) => {
      settled.add(`fast:${error.code}`)
    })
  const medium = manager
    .request(
      'mcp.desktop.list',
      { bindingId: 'b1', cwd: '/tmp', registeredToolNames: [] },
      { sessionId: 's1' },
      1,
      { controller }
    )
    .catch((error: ProtocolError) => {
      settled.add(`medium:${error.code}`)
    })
  const longWait = manager
    .request('wrapperJob.wait', { runId: 'run_1', timeoutMs: 600_000 }, {}, 1, { controller })
    .catch((error: ProtocolError) => {
      settled.add(`longWait:${error.code}`)
    })

  // 30_000ms: only settings.nextActionSuggestionsEnabled times out; 60s and 11m capabilities stay alive.
  t.mock.timers.tick(30_000)
  await fast
  assert.equal(settled.has('fast:CANCELLED'), true)
  assert.equal(settled.has('medium:CANCELLED'), false)
  assert.equal(settled.has('longWait:CANCELLED'), false)

  // 60_000ms total: mcp.desktop.list times out; 11m wrapperJob.wait still stays alive.
  t.mock.timers.tick(30_000)
  await medium
  assert.equal(settled.has('medium:CANCELLED'), true)
  assert.equal(settled.has('longWait:CANCELLED'), false)

  // 660_000ms total: wrapperJob.wait times out at its declared 11-minute budget.
  t.mock.timers.tick(600_000)
  await longWait
  assert.equal(settled.has('longWait:CANCELLED'), true)
})

test('reconnectPolicy marks unguarded side-effecting capabilities fail-if-dispatched, ledger-backed ones resume-same-host, and safe ones resume', () => {
  for (const name of [
    'browser.execute',
    'deliverables.present',
    'libraryTool.execute',
    'memory.learn',
    'memory.deleteLesson',
    'memory.clear',
    'resources.configure',
    'environments.bindSession',
    'environments.build',
    'environments.request',
    'environments.setupWsl',
    'capabilities.install',
    'mcp.openAuthUrl',
    'mcp.openCustomAuthUrl'
  ] satisfies KernelHostCapabilityName[]) {
    assert.equal(hostCapabilityReconnectPolicy(name), 'fail-if-dispatched', name)
  }

  for (const name of [
    'skills.run',
    'skills.scriptTool',
    'notebookTool.execute',
    'wrapperJob.start',
    'agentRun.finished',
    'agentRun.step',
    'agentRun.reported',
    'agentRun.steered',
    'agentRun.transcriptStart',
    'agentRun.transcriptEvent',
    'agentRun.transcriptFinish',
    'agentRun.nativeTaskStarted',
    'agentRun.nativeTaskBackground',
    'agentRun.nativeTaskStep',
    'agentRun.nativeTaskFinished'
  ] satisfies KernelHostCapabilityName[]) {
    assert.equal(hostCapabilityReconnectPolicy(name), 'resume-same-host', name)
  }

  for (const name of [
    'planReview.request',
    'agentInteraction.request',
    'mcp.desktop.call',
    'mcp.desktop.list',
    'memory.read',
    'memory.ingest',
    'settings.nextActionSuggestionsEnabled',
    'wrapperJob.status',
    'wrapperJob.wait'
  ] satisfies KernelHostCapabilityName[]) {
    assert.equal(hostCapabilityReconnectPolicy(name), 'resume', name)
  }
})

for (const capability of SIDE_EFFECT_AUDITED_CAPABILITIES) {
  test(`${capability}: already-dispatched request fails with unconfirmed-after-disconnect and NEVER double-executes on reconnect`, async () => {
    const core = new KernelProtocolCore({
      kernelVersion: 'test',
      ompVersion: 'test',
      disconnectPolicy: 'wait-for-reconnect'
    })

    let executions = 0
    let firstAborted = false
    let notifyFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve
    })

    const [clientTransport1, serverTransport1] = pair()
    core.attachTransport(serverTransport1, { trusted: true, connectionId: 'desktop-1' })
    const client1 = new KernelProtocolClient(clientTransport1)
    client1.registerHostHandler(capability, (_params, context) => {
      executions += 1
      notifyFirstStarted()
      return new Promise<JsonValue>((_resolve, reject) => {
        context.signal.addEventListener(
          'abort',
          () => {
            firstAborted = true
            reject(context.signal.reason)
          },
          { once: true }
        )
      })
    })
    await client1.hello({ hostCapabilities: [capability] })

    const requestPromise = core.requestHost(capability, VALID_PARAMS[capability], {
      sessionId: 'sess-1',
      runId: 'run-1'
    })
    await firstStarted
    assert.equal(executions, 1)

    // Disconnect client 1 while request is in flight.
    await client1.close()
    assert.equal(firstAborted, true)

    await assert.rejects(
      requestPromise,
      (error: ProtocolError) =>
        error.code === 'CAPABILITY_UNAVAILABLE' &&
        typeof error.detail === 'object' &&
        error.detail !== null &&
        !Array.isArray(error.detail) &&
        error.detail.reason === HOST_REQUEST_UNCONFIRMED_AFTER_DISCONNECT_REASON &&
        error.detail.capability === capability
    )

    // Reconnect a brand new KernelProtocolClient; it must NOT receive or execute a replay.
    const [clientTransport2, serverTransport2] = pair()
    core.attachTransport(serverTransport2, { trusted: true, connectionId: 'desktop-2' })
    const client2 = new KernelProtocolClient(clientTransport2)
    client2.registerHostHandler(capability, () => {
      executions += 1
      return VALID_RESULTS[capability]
    })
    await client2.hello({ takeover: true, hostCapabilities: [capability] })
    await new Promise<void>((resolve) => setTimeout(resolve, 15))

    assert.equal(executions, 1)
    await client2.close()
  })

  test(`${capability}: request queued while offline (dispatched=false) sends once on reconnect, then fails if a later disconnect happens`, async () => {
    const core = new KernelProtocolCore({
      kernelVersion: 'test',
      ompVersion: 'test',
      disconnectPolicy: 'wait-for-reconnect'
    })

    // Connect and immediately disconnect so the kernel enters offline grace with no controller.
    const [t0, s0] = pair()
    core.attachTransport(s0, { trusted: true, connectionId: 'desktop-0' })
    const c0 = new KernelProtocolClient(t0)
    await c0.hello({ hostCapabilities: [capability] })
    await c0.close()

    // Request queued while offline (dispatched === false): safe to send on reconnect.
    const queuedPromise = core.requestHost(capability, VALID_PARAMS[capability], {
      sessionId: 'sess-1',
      runId: 'run-1'
    })

    let executions = 0
    let secondStarted!: () => void
    const secondStartedPromise = new Promise<void>((resolve) => {
      secondStarted = resolve
    })
    const [t1, s1] = pair()
    core.attachTransport(s1, { trusted: true, connectionId: 'desktop-1' })
    const c1 = new KernelProtocolClient(t1)
    c1.registerHostHandler(capability, () => {
      executions += 1
      if (executions === 1) return VALID_RESULTS[capability]
      secondStarted()
      return new Promise<JsonValue>(() => undefined)
    })
    await c1.hello({ takeover: true, hostCapabilities: [capability] })

    assert.deepEqual(await queuedPromise, VALID_RESULTS[capability])
    assert.equal(executions, 1)

    // Now dispatch a second request while online, then perform live takeover by client 2.
    const inflightPromise = core.requestHost(capability, VALID_PARAMS[capability], {
      sessionId: 'sess-1',
      runId: 'run-2'
    })
    await secondStartedPromise
    assert.equal(executions, 2)

    const [t2, s2] = pair()
    core.attachTransport(s2, { trusted: true, connectionId: 'desktop-2' })
    const c2 = new KernelProtocolClient(t2)
    c2.registerHostHandler(capability, () => {
      executions += 1
      return VALID_RESULTS[capability]
    })
    await c2.hello({ takeover: true, hostCapabilities: [capability] })

    await assert.rejects(
      inflightPromise,
      (error: ProtocolError) =>
        error.code === 'CAPABILITY_UNAVAILABLE' &&
        typeof error.detail === 'object' &&
        error.detail !== null &&
        !Array.isArray(error.detail) &&
        error.detail.reason === HOST_REQUEST_UNCONFIRMED_AFTER_DISCONNECT_REASON &&
        error.detail.capability === capability
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
    assert.equal(executions, 2)

    await c1.close()
    await c2.close()
  })
}

test('HostRequestManager defense-in-depth rejects dispatched fail-if-dispatched frame in resume()', async () => {
  const sent: HostRequestFrame[] = []
  const manager = new KernelHostRequestManager<{ id: string }>({
    kernelInstanceId: 'k-def',
    replayCapacity: 8,
    disconnectPolicy: 'wait-for-reconnect',
    log: {},
    send: (_conn, frame) => {
      sent.push(frame)
      return true
    },
    isCurrent: () => true,
    onCancelled: () => undefined
  })
  const conn1 = { id: 'c1' }
  const conn2 = { id: 'c2' }
  const pending = manager.request(
    'wrapperJob.start',
    VALID_PARAMS['wrapperJob.start'],
    { sessionId: 's1', runId: 'r1' },
    1,
    {
      controller: {
        connection: conn1,
        generation: 1,
        protocolMinor: PHI_KERNEL_PROTOCOL_VERSION.minor,
        capabilities: new Set(['wrapperJob.start'])
      }
    }
  )
  assert.equal(sent.length, 1)

  manager.detach(conn1)
  manager.resume({
    connection: conn2,
    generation: 2,
    protocolMinor: PHI_KERNEL_PROTOCOL_VERSION.minor,
    capabilities: new Set(['wrapperJob.start'])
  })

  await assert.rejects(pending, (error: ProtocolError) => error.code === 'CAPABILITY_UNAVAILABLE')
  assert.equal(sent.length, 1)
})

function createSkillFixture(): {
  workDir: string
  projectDir: string
  runtimeRoot: string
  environmentsDir: string
  skillDir: string
  platform: ReturnType<typeof currentPlatform>
} {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-skill-liveness-'))
  const projectDir = join(workDir, 'project')
  const runtimeRoot = join(workDir, 'runtime')
  const environmentsDir = join(workDir, 'environments')
  const skillDir = join(workDir, 'skills', 'echo')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(join(skillDir, 'scripts'), { recursive: true })
  copyMinimal(join(environmentsDir, 'phi-python'))
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: echo',
      'description: Liveness test skill',
      'phi:',
      '  environment: phi:python@1',
      '---',
      'Test skill.'
    ].join('\n')
  )
  writeFileSync(join(skillDir, 'scripts', 'sleep.sh'), 'sleep 30\n')
  writeFileSync(join(skillDir, 'scripts', 'fast.sh'), 'echo ok\n')
  chmodSync(join(skillDir, 'scripts', 'sleep.sh'), 0o755)
  chmodSync(join(skillDir, 'scripts', 'fast.sh'), 0o755)

  const platform = currentPlatform()
  const validated = validateSkill(skillDir)
  assert.equal(validated.ok, true)
  assert.ok(validated.skill)
  const descriptor = describeEnvironment('phi:python@1', {
    skill: validated.skill,
    environmentsDir,
    platform
  })
  installReady(runtimeRoot, descriptor, { bash: shell(['exec sleep 30']) })
  return { workDir, projectDir, runtimeRoot, environmentsDir, skillDir, platform }
}

test(
  'skills.run bounds machine script execution timeout, propagates signal abort, and never cuts off human build confirmation',
  { timeout: 20_000 },
  async () => {
    assert.equal(DEFAULT_SKILL_RUN_TIMEOUT_MS, 10 * 60_000)

    const fixture = createSkillFixture()
    try {
      const readyHost = createSkillHost({
        runtimeRoot: fixture.runtimeRoot,
        agentDir: join(fixture.workDir, 'agent'),
        environmentsDir: fixture.environmentsDir,
        platform: fixture.platform,
        listSkillDirs: async () => [fixture.skillDir]
      })

      // 1. Ready environment: machine stage times out cleanly at timeoutMs.
      const timedOut = await readyHost.run(
        { requestId: 'timeout-1', cwd: fixture.projectDir, skill: 'echo', script: 'sleep.sh' },
        { timeoutMs: 120 }
      )
      assert.equal('notReady' in timedOut, false)
      if (!('notReady' in timedOut)) {
        assert.equal(timedOut.terminated, 'timeout')
      }

      // 2. Ready environment: external AbortSignal cancels the running script directly.
      const abortController = new AbortController()
      const running = readyHost.run(
        { requestId: 'abort-1', cwd: fixture.projectDir, skill: 'echo', script: 'sleep.sh' },
        { signal: abortController.signal, timeoutMs: 10_000 }
      )
      await new Promise<void>((resolve) => setTimeout(resolve, 80))
      abortController.abort(new Error('user stopped'))
      const aborted = await running
      assert.equal('notReady' in aborted, false)
      if (!('notReady' in aborted)) {
        assert.equal(aborted.terminated, 'aborted')
      }

      // 3. Missing environment: human confirmBuild stage is NOT cut off by machine timeoutMs.
      let confirmCompleted = false
      const confirmHost = createSkillHost({
        runtimeRoot: join(fixture.workDir, 'missing-runtime'),
        agentDir: join(fixture.workDir, 'agent'),
        environmentsDir: fixture.environmentsDir,
        platform: fixture.platform,
        listSkillDirs: async () => [fixture.skillDir],
        builds: {
          list: () => [],
          start: async () => {
            throw new Error('should not build after decline')
          },
          cancel: () => undefined,
          onChange: () => () => undefined
        } as never,
        confirmBuild: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 90))
          confirmCompleted = true
          return false
        }
      })
      const declined = await confirmHost.run(
        {
          requestId: 'confirm-1',
          cwd: fixture.projectDir,
          skill: 'echo',
          script: 'fast.sh',
          runtimeSessionId: 'sess-1'
        },
        { timeoutMs: 40 }
      )
      assert.equal(confirmCompleted, true)
      assert.equal('notReady' in declined, true)
    } finally {
      rmSync(fixture.workDir, { recursive: true, force: true })
    }
  }
)

test('wrapperJob.start forwards AbortSignal to prechecks/nextflow launch and aborts cleanly without launching', async () => {
  await withSandbox(async (sb) => {
    let receivedSignal: AbortSignal | undefined
    const controller = new AbortController()
    const manager = new WrapperJobManager({
      agentDir: () => sb.agentDir,
      progressThrottleMs: 0,
      checkLocalEnvironment: async ({ signal }) => {
        receivedSignal = signal
        controller.abort(new Error('chat stopped during tool check'))
        return undefined
      }
    })

    const handlers = wrapperJobHostHandlers(manager)
    await assert.rejects(
      () =>
        handlers['wrapperJob.start'](
          {
            id: WRAPPER_ID,
            overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
            profile: 'docker'
          },
          { signal: controller.signal }
        ),
      /chat stopped during tool check/
    )
    assert.equal(receivedSignal, controller.signal)
    assert.deepEqual(await manager.list(), [])
  })
})

test('notebookTool.execute remote Jupyter ensureReady preserves human approval wait and honors AbortSignal cancellation', async () => {
  let approveCalled = false
  let stopStart: (() => void) | undefined
  let stopCalls = 0
  const runtime = {
    status: () => ({ state: 'stopped' as const, hasConnection: false }),
    start: () =>
      new Promise<void>((resolve) => {
        stopStart = resolve
      }),
    stop: async () => {
      stopCalls += 1
      stopStart?.()
    }
  }
  const controller = new RemoteNotebookRuntimeController({
    projectCwd: '/remote/project',
    serverLabel: 'hpc-1',
    runtime: runtime as never
  })

  // Approval takes longer than startup timeoutMs (30ms): human approval is NOT cut off.
  const abortController = new AbortController()
  const ensurePromise = controller.ensureReady(
    {
      signal: abortController.signal,
      approveRemoteJupyterStart: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 60))
        approveCalled = true
        return true
      }
    },
    { projectName: 'proj', timeoutMs: 30 }
  )

  await new Promise<void>((resolve) => setTimeout(resolve, 75))
  assert.equal(approveCalled, true)
  abortController.abort(new Error('run cancelled'))

  await assert.rejects(ensurePromise, /run cancelled|Timed out waiting for remote Jupyter/)
  assert.equal(stopCalls, 1)
})

test('KernelHostRequestManager catches ProtocolEncodeError in enqueue() and resume(), cleans pending/timers, and resumes remaining requests', async () => {
  const cancelledIds: string[] = []
  let shouldThrowOnId: string | undefined
  let sentCount = 0
  const sentFrames: HostRequestFrame[] = []

  const manager = new KernelHostRequestManager<{ id: string }>({
    kernelInstanceId: 'k-encode-err',
    replayCapacity: 16,
    disconnectPolicy: 'wait-for-reconnect',
    log: {},
    timeoutOverrideMs: 50,
    send: (_conn, frame) => {
      sentCount += 1
      if (shouldThrowOnId === 'ALWAYS' || frame.id === shouldThrowOnId) {
        throw new ProtocolEncodeError('FRAME_TOO_LARGE', 'Frame exceeded maximum wire size.')
      }
      sentFrames.push(frame)
      return true
    },
    isCurrent: () => true,
    onCancelled: (payload) => {
      cancelledIds.push(payload.id)
    }
  })

  const conn1 = { id: 'c1' }
  const controller1 = {
    connection: conn1,
    generation: 1,
    protocolMinor: PHI_KERNEL_PROTOCOL_VERSION.minor,
    capabilities: new Set<string>(KERNEL_HOST_CAPABILITIES)
  }

  // 1. enqueue() catches ProtocolEncodeError('FRAME_TOO_LARGE') and cleans pending + timer.
  shouldThrowOnId = 'ALWAYS'
  await assert.rejects(
    manager.request('settings.nextActionSuggestionsEnabled', {}, { sessionId: 's1' }, 1, {
      controller: controller1
    }),
    (error: ProtocolError) => error.code === 'FRAME_TOO_LARGE'
  )
  // Wait past timeoutOverrideMs (50ms) to verify no dangling timeout fires after enqueue failure.
  await new Promise<void>((resolve) => setTimeout(resolve, 70))
  assert.deepEqual(cancelledIds, [])

  // 2. resume(): first offline-queued frame throws FRAME_TOO_LARGE, second still resumes cleanly!
  shouldThrowOnId = undefined
  const oversizedPromise = manager.request(
    'settings.nextActionSuggestionsEnabled',
    {},
    { sessionId: 's1', runId: 'r1' },
    1,
    {}
  )
  const healthyPromise = manager.request(
    'settings.nextActionSuggestionsEnabled',
    {},
    { sessionId: 's1', runId: 'r1' },
    1,
    {}
  )
  // Request IDs are sequential: host-k-encode-err-2 (oversized) and host-k-encode-err-3 (healthy).
  shouldThrowOnId = 'host-k-encode-err-2'
  manager.resume(controller1)

  await assert.rejects(oversizedPromise, (error: ProtocolError) => error.code === 'FRAME_TOO_LARGE')
  assert.deepEqual(cancelledIds, ['host-k-encode-err-2'])
  assert.equal(sentFrames.length, 1)
  assert.equal(sentFrames[0]?.id, 'host-k-encode-err-3')

  manager.handleResponse(
    conn1,
    { kind: 'host.response', id: 'host-k-encode-err-3', ok: true, result: true },
    1
  )
  assert.equal(await healthyPromise, true)
  assert.ok(sentCount >= 3)

  // Verify KernelProtocolCore.handleHello still invokes onControllerAttached when resume() hits an encode error.
  const attached: number[] = []
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    disconnectPolicy: 'wait-for-reconnect',
    controllerLifecycle: {
      onControllerAttached: (gen) => attached.push(gen)
    }
  })
  const [t1, s1] = pair()
  core.attachTransport(s1, { trusted: true, connectionId: 'c-old' })
  const c1 = new KernelProtocolClient(t1)
  await c1.hello({ hostCapabilities: ['settings.nextActionSuggestionsEnabled'] })
  await c1.close()

  const queuedHealthy = core.requestHost('settings.nextActionSuggestionsEnabled', {})
  const [t2, s2] = pair()
  core.attachTransport(s2, { trusted: true, connectionId: 'c-new' })
  const c2 = new KernelProtocolClient(t2)
  c2.registerHostHandler('settings.nextActionSuggestionsEnabled', () => true)
  await c2.hello({ takeover: true, hostCapabilities: ['settings.nextActionSuggestionsEnabled'] })
  assert.deepEqual(attached, [1, 2])
  assert.equal(await queuedHealthy, true)
  await c2.close()
})

test('skills.run and skills.scriptTool with pre-aborted signal NEVER spawn child processes in a ready environment', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-skill-preabort-'))
  try {
    const projectDir = join(workDir, 'project')
    const runtimeRoot = join(workDir, 'runtime')
    const environmentsDir = join(workDir, 'environments')
    const skillDir = join(workDir, 'skills', 'echo')
    const markerFile = join(workDir, 'spawned.marker')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(join(skillDir, 'scripts'), { recursive: true })
    copyMinimal(join(environmentsDir, 'phi-python'))
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: echo',
        'description: Marker skill',
        'phi:',
        '  environment: phi:python@1',
        '  toolPrefix: echo',
        '  scripts:',
        '    - name: mark',
        '      description: Write a marker',
        '      run: [python, ./scripts/mark.py]',
        '      args:',
        '        type: object',
        '        additionalProperties: false',
        '        properties: {}',
        '      approval: write',
        '---',
        'Marker skill.'
      ].join('\n')
    )
    writeFileSync(join(skillDir, 'scripts', 'mark.py'), 'print("{}")\n')
    writeFileSync(join(skillDir, 'scripts', 'mark.sh'), 'echo ran\n')

    const platform = currentPlatform()
    const validated = validateSkill(skillDir)
    assert.equal(validated.ok, true)
    assert.ok(validated.skill)
    const descriptor = describeEnvironment('phi:python@1', {
      skill: validated.skill,
      environmentsDir,
      platform
    })
    installReady(runtimeRoot, descriptor, {
      bash: shell([`touch ${JSON.stringify(markerFile)}`, 'exit 0']),
      python: shell([`touch ${JSON.stringify(markerFile)}`, 'printf "{}"'])
    })

    const host = createSkillHost({
      runtimeRoot,
      agentDir: join(workDir, 'agent'),
      environmentsDir,
      platform,
      listSkillDirs: async () => [skillDir]
    })
    await host.scriptTools({ cwd: projectDir })

    const preAborted = new AbortController()
    preAborted.abort(new Error('already aborted'))

    const runResult = await host.run(
      { requestId: 'pre-abort-run', cwd: projectDir, skill: 'echo', script: 'mark.sh' },
      { signal: preAborted.signal }
    )
    assert.equal('notReady' in runResult, false)
    if (!('notReady' in runResult)) {
      assert.equal(runResult.terminated, 'aborted')
    }
    assert.equal(existsSync(markerFile), false, 'skills.run must not spawn on pre-aborted signal')

    const toolResult = await host.scriptTool(
      { requestId: 'pre-abort-tool', cwd: projectDir, tool: 'echo_mark', args: {} },
      { signal: preAborted.signal }
    )
    assert.equal(toolResult.ok, false)
    if (!toolResult.ok) assert.equal(toolResult.error, 'aborted')
    assert.equal(
      existsSync(markerFile),
      false,
      'skills.scriptTool must not spawn on pre-aborted signal'
    )

    // Defense-in-depth: direct runSkillScript with pre-aborted signal also never spawns.
    const directResult = await runSkillScript({
      root: runtimeRoot,
      projectDir,
      skill: validated.skill,
      script: 'mark.sh',
      agentDir: join(workDir, 'agent'),
      environmentsDir,
      platform,
      signal: preAborted.signal
    })
    assert.equal(directResult.terminated, 'aborted')
    assert.equal(existsSync(markerFile), false)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('runSkillScript and skillHost.run reject invalid timeoutMs values without spawning', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-skill-timeout-val-'))
  try {
    const projectDir = join(workDir, 'project')
    const runtimeRoot = join(workDir, 'runtime')
    const environmentsDir = join(workDir, 'environments')
    const skillDir = join(workDir, 'skills', 'echo')
    const markerFile = join(workDir, 'spawned.marker')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(join(skillDir, 'scripts'), { recursive: true })
    copyMinimal(join(environmentsDir, 'phi-python'))
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: echo',
        'description: Validation test skill',
        'phi:',
        '  environment: phi:python@1',
        '---',
        'Validation skill.'
      ].join('\n')
    )
    writeFileSync(join(skillDir, 'scripts', 'mark.sh'), 'echo ran\n')

    const platform = currentPlatform()
    const validated = validateSkill(skillDir)
    assert.equal(validated.ok, true)
    assert.ok(validated.skill)
    const descriptor = describeEnvironment('phi:python@1', {
      skill: validated.skill,
      environmentsDir,
      platform
    })
    installReady(runtimeRoot, descriptor, {
      bash: shell([`touch ${JSON.stringify(markerFile)}`, 'exit 0'])
    })

    const host = createSkillHost({
      runtimeRoot,
      agentDir: join(workDir, 'agent'),
      environmentsDir,
      platform,
      listSkillDirs: async () => [skillDir]
    })

    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      await assert.rejects(
        () =>
          runSkillScript({
            root: runtimeRoot,
            projectDir,
            skill: validated.skill!,
            script: 'mark.sh',
            agentDir: join(workDir, 'agent'),
            environmentsDir,
            platform,
            timeoutMs: invalid
          }),
        RangeError
      )
      await assert.rejects(
        () =>
          host.run(
            {
              requestId: `invalid-${String(invalid)}`,
              cwd: projectDir,
              skill: 'echo',
              script: 'mark.sh'
            },
            { timeoutMs: invalid }
          ),
        RangeError
      )
    }
    assert.equal(existsSync(markerFile), false)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('wrapperJob.start aborts cleanly through real createMissingToolRuntime and createMissingToolPrompt', async () => {
  await withSandbox(async (sb) => {
    // 1. Real createMissingToolPrompt forwards AbortSignal and aborts when blocked in a prompt.
    let receivedPromptSignal: AbortSignal | undefined
    const promptForMissingTool = createMissingToolPrompt({
      request: (_params, context) => {
        receivedPromptSignal = context?.signal
        return new Promise((_resolve, reject) => {
          context?.signal?.addEventListener('abort', () => reject(context.signal?.reason), {
            once: true
          })
        })
      }
    })

    const promptAbort = new AbortController()
    const promptPromise = promptForMissingTool(
      {
        runtimeSessionId: 'sess-1',
        tool: { id: 'docker', label: 'Docker' },
        candidates: []
      },
      { signal: promptAbort.signal }
    )
    promptAbort.abort(new Error('prompt cancelled'))
    await assert.rejects(promptPromise, /prompt cancelled/)
    assert.equal(receivedPromptSignal, promptAbort.signal)

    // 2. Real createMissingToolRuntime.checkLocalWrapperEnvironment aborts promptly on signal.
    const runtime = createMissingToolRuntime({
      agentDir: sb.agentDir,
      prompt: promptForMissingTool,
      confirmEnvironmentBuild: async () => false,
      findActivePromptRun: () => ({ phiSessionId: 'phi-1', cwd: sb.outdir }),
      getProject: () => undefined,
      projectRemoteRuntimeRoot: () => ({ configured: '~/.phi/runtime' }),
      connectRemoteWorkspaceHost: async () => {
        throw new Error('unexpected remote connect')
      }
    })

    const localAbort = new AbortController()
    const manager = new WrapperJobManager({
      agentDir: () => sb.agentDir,
      progressThrottleMs: 0,
      checkLocalEnvironment: runtime.checkLocalWrapperEnvironment,
      checkRemoteEnvironment: runtime.checkRemoteWrapperEnvironment
    })
    const handlers = wrapperJobHostHandlers(manager)
    const startLocal = handlers['wrapperJob.start'](
      {
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
        profile: 'singularity',
        originSessionId: 'sess-1'
      },
      { signal: localAbort.signal }
    )
    localAbort.abort(new Error('local wrapper check aborted'))
    await assert.rejects(startLocal, /local wrapper check aborted/)
    assert.deepEqual(await manager.list(), [])

    // 3. Real checkRemoteWrapperEnvironment aborts immediately on pre-aborted signal before probing.
    const remoteAbort = new AbortController()
    remoteAbort.abort(new Error('remote wrapper check aborted'))
    const sshProject = {
      id: 'proj-ssh',
      name: 'SSH',
      location: {
        kind: 'ssh',
        hostProfileId: 'hpc-profile',
        remoteRoot: '/remote/proj',
        canonicalRoot: '/remote/proj'
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    } as unknown as Project
    await assert.rejects(
      () =>
        runtime.checkRemoteWrapperEnvironment({
          project: sshProject,
          resolved: {
            projectId: 'proj-ssh',
            hostProfileId: 'hpc-profile',
            connectionId: 'conn-1',
            target: {
              connection: { host: 'hpc-host' },
              workspaceRoot: '/remote/proj'
            }
          } as never,
          profile: 'singularity',
          runtimeSessionId: 'sess-1',
          signal: remoteAbort.signal
        }),
      /remote wrapper check aborted/
    )

    // 4. probeUnconfiguredRemoteHostForSharedAssets interrupts hanging SSH probe on abort & closes session.
    const probeAbort = new AbortController()
    let closedSession = false
    let notifyExecStarted!: () => void
    const execStarted = new Promise<void>((resolve) => {
      notifyExecStarted = resolve
    })
    const probePromise = probeUnconfiguredRemoteHostForSharedAssets({
      hostProfileId: 'unconfigured-host',
      agentDir: sb.agentDir,
      signal: probeAbort.signal,
      remoteTarget: {
        connection: { host: 'hpc-host' },
        workspaceRoot: '/remote/proj',
        connectImpl: async () => ({
          exec: () => {
            notifyExecStarted()
            return new Promise(() => undefined)
          },
          close: async () => {
            closedSession = true
          }
        })
      } as never
    })
    await execStarted
    probeAbort.abort(new Error('shared asset probe aborted'))
    await assert.rejects(probePromise, /shared asset probe aborted/)
    assert.equal(closedSession, true)
  })
})

for (const capability of [
  'environments.request',
  'capabilities.install',
  'environments.setupWsl',
  'browser.execute'
] as const) {
  test(`${capability}: fail-if-dispatched prevents cross-connection double execution after disconnect`, async () => {
    const core = new KernelProtocolCore({
      kernelVersion: 'test',
      ompVersion: 'test',
      disconnectPolicy: 'wait-for-reconnect'
    })

    let executions = 0
    let notifyStarted!: () => void
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve
    })

    const [t1, s1] = pair()
    core.attachTransport(s1, { trusted: true, connectionId: 'd1' })
    const c1 = new KernelProtocolClient(t1)
    c1.registerHostHandler(capability, () => {
      executions += 1
      notifyStarted()
      return new Promise<JsonValue>(() => undefined)
    })
    await c1.hello({ hostCapabilities: [capability] })

    const pending = core.requestHost(capability, VALID_PARAMS[capability], {
      sessionId: 'sess-1',
      runId: 'run-1'
    })
    await started
    await c1.close()

    await assert.rejects(
      pending,
      (error: ProtocolError) =>
        error.code === 'CAPABILITY_UNAVAILABLE' &&
        typeof error.detail === 'object' &&
        error.detail !== null &&
        !Array.isArray(error.detail) &&
        error.detail.reason === HOST_REQUEST_UNCONFIRMED_AFTER_DISCONNECT_REASON &&
        error.detail.capability === capability
    )

    const [t2, s2] = pair()
    core.attachTransport(s2, { trusted: true, connectionId: 'd2' })
    const c2 = new KernelProtocolClient(t2)
    c2.registerHostHandler(capability, () => {
      executions += 1
      return null
    })
    await c2.hello({ takeover: true, hostCapabilities: [capability] })
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
    assert.equal(executions, 1)
    await c2.close()
  })
}

test('wrapperJob.wait with scope === undefined wakes promptly when context.signal aborts', async () => {
  let receivedControl: { signal?: AbortSignal } | undefined
  const handlers = wrapperJobHostHandlers({
    start: async () => ({ ok: false, error: 'unused' }),
    status: async () => undefined,
    list: async () => [],
    cancel: async () => ({ ok: false, error: 'unused' }),
    wait: async (_runId, _timeoutMs, control) => {
      receivedControl = control
      return new Promise((_resolve, reject) => {
        if (control?.signal?.aborted) {
          reject(control.signal.reason)
          return
        }
        control?.signal?.addEventListener('abort', () => reject(control.signal?.reason), {
          once: true
        })
      })
    }
  })

  const abortController = new AbortController()
  const waitPromise = handlers['wrapperJob.wait'](
    { runId: 'run_123', timeoutMs: 60_000 },
    { signal: abortController.signal }
  )
  await new Promise<void>((resolve) => setImmediate(resolve))
  abortController.abort(new Error('wait cancelled without scope'))

  await assert.rejects(waitPromise, /wait cancelled without scope/)
  assert.equal(receivedControl?.signal, abortController.signal)
})

test('skills.run aborted result with envId="" and remote notReady with envId="" validate cleanly in KernelHostRequestManager', async () => {
  const sent: HostRequestFrame[] = []
  const manager = new KernelHostRequestManager<{ id: string }>({
    kernelInstanceId: 'k-skill-empty-env',
    replayCapacity: 8,
    disconnectPolicy: 'fail-pending',
    log: {},
    send: (_conn, frame) => {
      sent.push(frame)
      return true
    },
    isCurrent: () => true,
    onCancelled: () => undefined
  })
  const conn = { id: 'c1' }
  const controller = {
    connection: conn,
    generation: 1,
    protocolMinor: PHI_KERNEL_PROTOCOL_VERSION.minor,
    capabilities: new Set<string>(['skills.run'])
  }

  const abortedPayload = {
    envId: '',
    resolvedCommand: '',
    exitCode: null,
    terminated: 'aborted' as const,
    stdout: '',
    stderr: '',
    truncated: { stdout: false, stderr: false },
    durationMs: 0,
    warnings: []
  }
  const abortedReq = manager.request(
    'skills.run',
    VALID_PARAMS['skills.run'],
    { sessionId: 's1', runId: 'r1' },
    1,
    { controller }
  )
  manager.handleResponse(
    conn,
    { kind: 'host.response', id: sent[0]!.id, ok: true, result: abortedPayload },
    1
  )
  assert.deepEqual(await abortedReq, abortedPayload)

  const notReadyPayload = {
    notReady: {
      ref: 'phi:python@1',
      envId: '',
      message: 'remote environment is not ready'
    }
  }
  const notReadyReq = manager.request(
    'skills.run',
    VALID_PARAMS['skills.run'],
    { sessionId: 's1', runId: 'r1' },
    1,
    { controller }
  )
  manager.handleResponse(
    conn,
    { kind: 'host.response', id: sent[1]!.id, ok: true, result: notReadyPayload },
    1
  )
  assert.deepEqual(await notReadyReq, notReadyPayload)
})

test('KernelHostRequestManager resume() guards against re-entrant removal in loop and catch path', async () => {
  const cancelledIds: string[] = []
  const sentIds: string[] = []
  let mode: 'cancel-second' | 'cancel-self-and-throw' = 'cancel-second'
  const manager = new KernelHostRequestManager<{ id: string }>({
    kernelInstanceId: 'k-resume-reentrant',
    replayCapacity: 16,
    disconnectPolicy: 'wait-for-reconnect',
    log: {},
    send: (_conn, frame) => {
      sentIds.push(frame.id)
      if (mode === 'cancel-second' && frame.id.endsWith('-1')) {
        manager.cancelRun('s1', 'r2', 'reentrantly cancelled sibling')
        return true
      }
      if (mode === 'cancel-self-and-throw') {
        manager.cancelRun('s1', 'r3', 'reentrantly cancelled self')
        throw new ProtocolEncodeError('FRAME_TOO_LARGE', 'boom after cancel')
      }
      return true
    },
    isCurrent: () => true,
    onCancelled: (payload) => {
      cancelledIds.push(payload.id)
    }
  })

  const conn = { id: 'c1' }
  const controller = {
    connection: conn,
    generation: 1,
    protocolMinor: PHI_KERNEL_PROTOCOL_VERSION.minor,
    capabilities: new Set<string>(['skills.cancel'])
  }

  // 1. Re-entrant removal of a later queued entry skips sending it.
  const first = manager.request(
    'skills.cancel',
    { requestId: 'req-1' },
    { sessionId: 's1', runId: 'r1' },
    1
  )
  const second = manager.request(
    'skills.cancel',
    { requestId: 'req-2' },
    { sessionId: 's1', runId: 'r2' },
    1
  )
  manager.resume(controller)
  await assert.rejects(second, (error: ProtocolError) => error.code === 'CANCELLED')
  assert.deepEqual(sentIds, ['host-k-resume-reentrant-1'])
  manager.handleResponse(
    conn,
    { kind: 'host.response', id: 'host-k-resume-reentrant-1', ok: true, result: null },
    1
  )
  assert.equal(await first, null)

  // 2. Re-entrant removal of the current entry before send() throws does not double-cancel.
  cancelledIds.length = 0
  mode = 'cancel-self-and-throw'
  const third = manager.request(
    'skills.cancel',
    { requestId: 'req-3' },
    { sessionId: 's1', runId: 'r3' },
    1
  )
  manager.resume(controller)
  await assert.rejects(third, (error: ProtocolError) => error.code === 'CANCELLED')
  assert.deepEqual(cancelledIds, ['host-k-resume-reentrant-3'])
})

test('resolveMissingJupyter aborts during connect, discovery, and prompt without leaking SSH sessions', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-missing-jupyter-abort-'))
  try {
    const sshProject = {
      id: 'proj-ssh-jup',
      name: 'SSH Jupyter',
      location: {
        kind: 'ssh',
        hostProfileId: 'hpc-jup',
        remoteRoot: '/remote/proj',
        canonicalRoot: '/remote/proj'
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    } as unknown as Project

    // 1. Abort while connectRemoteWorkspaceHost is pending -> late-connecting session is closed.
    let resolveLateConnect!: (session: {
      exec: () => Promise<never>
      close: () => Promise<void>
    }) => void
    let lateSessionClosed = false
    const lateRuntime = createMissingToolRuntime({
      agentDir: join(workDir, 'agent-1'),
      prompt: async () => ({ action: 'cancel' }),
      confirmEnvironmentBuild: async () => false,
      findActivePromptRun: () => ({
        phiSessionId: 'phi-1',
        cwd: workDir,
        projectId: sshProject.id
      }),
      getProject: () => sshProject,
      projectRemoteRuntimeRoot: () => ({ configured: '/remote/.phi/runtime' }),
      connectRemoteWorkspaceHost: () =>
        new Promise((resolve) => {
          resolveLateConnect = resolve as never
        })
    })
    const connectAbort = new AbortController()
    const connectCall = lateRuntime.resolveMissingJupyter({
      runtimeSessionId: 'rt-1',
      signal: connectAbort.signal
    })
    connectAbort.abort(new Error('aborted during ssh connect'))
    await assert.rejects(connectCall, /aborted during ssh connect/)
    resolveLateConnect({
      exec: () => new Promise(() => undefined),
      close: async () => {
        lateSessionClosed = true
      }
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(lateSessionClosed, true)

    // 2. Abort while prompt is open -> prompt receives signal and SSH session closes in finally.
    let promptSignal: AbortSignal | undefined
    let promptSessionClosed = false
    let notifyPromptOpened!: () => void
    const promptOpened = new Promise<void>((resolve) => {
      notifyPromptOpened = resolve
    })
    const promptRuntime = createMissingToolRuntime({
      agentDir: join(workDir, 'agent-2'),
      prompt: (_input, options) => {
        promptSignal = options?.signal
        notifyPromptOpened()
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true
          })
        })
      },
      confirmEnvironmentBuild: async () => false,
      findActivePromptRun: () => ({
        phiSessionId: 'phi-2',
        cwd: workDir,
        projectId: sshProject.id
      }),
      getProject: () => sshProject,
      projectRemoteRuntimeRoot: () => ({ configured: '/remote/.phi/runtime' }),
      connectRemoteWorkspaceHost: async () =>
        ({
          exec: async () => ({ stdout: '', stderr: '', code: 1, signal: null }),
          close: async () => {
            promptSessionClosed = true
          }
        }) as never
    })
    const promptAbort = new AbortController()
    const promptCall = promptRuntime.resolveMissingJupyter({
      runtimeSessionId: 'rt-2',
      signal: promptAbort.signal
    })
    await promptOpened
    assert.equal(promptSignal, promptAbort.signal)
    promptAbort.abort(new Error('aborted during jupyter prompt'))
    await assert.rejects(promptCall, /aborted during jupyter prompt/)
    assert.equal(promptSessionClosed, true)

    // 3. Abort while remote discovery exec is hanging -> closes session promptly.
    let execSessionClosed = false
    let notifyExecStarted!: () => void
    const execStarted = new Promise<void>((resolve) => {
      notifyExecStarted = resolve
    })
    const execRuntime = createMissingToolRuntime({
      agentDir: join(workDir, 'agent-3'),
      prompt: async () => ({ action: 'cancel' }),
      confirmEnvironmentBuild: async () => false,
      findActivePromptRun: () => ({
        phiSessionId: 'phi-3',
        cwd: workDir,
        projectId: sshProject.id
      }),
      getProject: () => sshProject,
      projectRemoteRuntimeRoot: () => ({ configured: '/remote/.phi/runtime' }),
      connectRemoteWorkspaceHost: async () =>
        ({
          exec: () => {
            notifyExecStarted()
            return new Promise(() => undefined)
          },
          close: async () => {
            execSessionClosed = true
          }
        }) as never
    })
    const execAbort = new AbortController()
    const execCall = execRuntime.resolveMissingJupyter({
      runtimeSessionId: 'rt-3',
      signal: execAbort.signal
    })
    await execStarted
    execAbort.abort(new Error('aborted during jupyter discovery'))
    await assert.rejects(execCall, /aborted during jupyter discovery/)
    assert.equal(execSessionClosed, true)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('resolveNextflowLaunch propagates AbortSignal through ensureEnvironmentReady into confirmManagedToolBuild prompt', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-confirm-build-signal-'))
  try {
    const environmentsDir = join(workDir, 'environments')
    copyMinimal(join(environmentsDir, 'phi-nextflow'))
    const agentDir = join(workDir, 'agent')
    let receivedPromptSignal: AbortSignal | undefined
    let notifyPromptStarted!: () => void
    const promptStarted = new Promise<void>((resolve) => {
      notifyPromptStarted = resolve
    })
    const runtime = createMissingToolRuntime({
      agentDir,
      prompt: (_input, options) => {
        receivedPromptSignal = options?.signal
        notifyPromptStarted()
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true
          })
        })
      },
      confirmEnvironmentBuild: async () => false,
      findActivePromptRun: () => ({ phiSessionId: 'phi-nf', cwd: workDir }),
      getProject: () => undefined,
      projectRemoteRuntimeRoot: () => ({ configured: '~/.phi/runtime' }),
      connectRemoteWorkspaceHost: async () => {
        throw new Error('unexpected remote connect')
      }
    })

    const abortController = new AbortController()
    const launchPromise = resolveNextflowLaunch({
      runtimeRoot: join(workDir, 'missing-runtime'),
      environmentsDir,
      platform: currentPlatform(),
      hostNextflowPath: () => undefined,
      runtimeSessionId: 'rt-nf-1',
      wrapperId: WRAPPER_ID,
      builds: {
        list: () => [],
        start: async () => {
          throw new Error('should not build on abort')
        },
        cancel: () => undefined
      },
      confirmBuild: runtime.confirmManagedToolBuild,
      signal: abortController.signal
    })

    await promptStarted
    assert.ok(receivedPromptSignal instanceof AbortSignal)
    assert.equal(receivedPromptSignal.aborted, false)
    abortController.abort(new Error('cancelled while confirming nextflow build'))
    assert.equal(receivedPromptSignal.aborted, true)
    const result = await launchPromise
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.error, /aborted/)
    assert.equal(existsSync(join(agentDir, 'environment.json')), false)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('hostRequestTimeoutMs and defaultTimeoutMs never override capability-declared timeoutMs; invalid timeouts throw RangeError', async () => {
  for (const invalid of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () =>
        new KernelProtocolCore({
          kernelVersion: 'test',
          ompVersion: 'test',
          hostRequestTimeoutMs: invalid
        }),
      RangeError
    )
    assert.throws(
      () =>
        new KernelProtocolCore({
          kernelVersion: 'test',
          ompVersion: 'test',
          hostRequestTimeoutOverrideMs: invalid
        }),
      RangeError
    )
    assert.throws(
      () =>
        new KernelHostRequestManager({
          kernelInstanceId: 'invalid-default',
          replayCapacity: 8,
          disconnectPolicy: 'fail-pending',
          log: {},
          defaultTimeoutMs: invalid,
          send: () => true,
          isCurrent: () => true,
          onCancelled: () => undefined
        }),
      RangeError
    )
    assert.throws(
      () =>
        new KernelHostRequestManager({
          kernelInstanceId: 'invalid-override',
          replayCapacity: 8,
          disconnectPolicy: 'fail-pending',
          log: {},
          timeoutOverrideMs: invalid,
          send: () => true,
          isCurrent: () => true,
          onCancelled: () => undefined
        }),
      RangeError
    )
  }

  // KernelProtocolCore with hostRequestTimeoutMs: 10 must NOT time out a capability with a declared timeoutMs.
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    hostRequestTimeoutMs: 10
  })
  const [clientTransport, serverTransport] = pair()
  core.attachTransport(serverTransport, { trusted: true, connectionId: 'c-default' })
  const client = new KernelProtocolClient(clientTransport)
  let releaseService!: (value: JsonValue) => void
  client.registerHostHandler(
    'settings.nextActionSuggestionsEnabled',
    () =>
      new Promise<JsonValue>((resolve) => {
        releaseService = resolve
      })
  )
  await client.hello({ hostCapabilities: ['settings.nextActionSuggestionsEnabled'] })

  let settled = false
  const pending = core.requestHost('settings.nextActionSuggestionsEnabled', {}).finally(() => {
    settled = true
  })
  await new Promise<void>((resolve) => setTimeout(resolve, 35))
  assert.equal(
    settled,
    false,
    'hostRequestTimeoutMs must act only as a fallback and must not override declared timeoutMs'
  )
  releaseService(true)
  assert.equal(await pending, true)
  await client.close()

  // KernelHostRequestManager with defaultTimeoutMs: 10 also preserves capability-declared timeoutMs.
  const connection = { id: 'conn-default' }
  const controller = {
    connection,
    generation: 1,
    protocolMinor: PHI_KERNEL_PROTOCOL_VERSION.minor,
    capabilities: new Set<string>(KERNEL_HOST_CAPABILITIES)
  }
  let sentFrame: HostRequestFrame | undefined
  const manager = new KernelHostRequestManager<{ id: string }>({
    kernelInstanceId: 'default-fallback-check',
    replayCapacity: 8,
    disconnectPolicy: 'fail-pending',
    log: {},
    defaultTimeoutMs: 10,
    send: (_conn, frame) => {
      sentFrame = frame
      return true
    },
    isCurrent: () => true,
    onCancelled: () => undefined
  })
  let managerSettled = false
  const managerPending = manager
    .request('settings.nextActionSuggestionsEnabled', {}, {}, 1, { controller })
    .finally(() => {
      managerSettled = true
    })
  await new Promise<void>((resolve) => setTimeout(resolve, 35))
  assert.equal(managerSettled, false)
  assert.ok(sentFrame)
  manager.handleResponse(
    connection,
    { kind: 'host.response', id: sentFrame.id, ok: true, result: false },
    1
  )
  assert.equal(await managerPending, false)
})
