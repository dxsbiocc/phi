import assert from 'node:assert/strict'
import test from 'node:test'

import { AgentRunRegistry } from '../src/main/agent/agents/registry'
import { subscribeToAgentRunNotices } from '../src/main/agent/engine/in-process/agent-run-notices'
import {
  KERNEL_HOST_CAPABILITIES,
  PHI_KERNEL_PROTOCOL_VERSION,
  KERNEL_HOST_CAPABILITY_REGISTRY,
  interactionCancelledPayloadSchema,
  isKernelHostCapabilityName
} from '../src/shared/kernel-protocol'

const EXPECTED_CAPABILITIES = [
  'agentInteraction.request',
  'planReview.request',
  'browser.execute',
  'browser.cancel',
  'deliverables.present',
  'notebookTool.execute',
  'decisions.evaluate',
  'libraryTool.execute',
  'palette.suggest',
  'memory.read',
  'memory.learn',
  'memory.ingest',
  'memory.deleteLesson',
  'memory.clear',
  'environments.bindSession',
  'environments.diagnose',
  'environments.storageConfigure',
  'environments.build',
  'environments.setupWsl',
  'environments.request',
  'environments.cancel',
  'workMode.selected',
  'settings.nextActionSuggestionsEnabled',
  'skills.scriptTools',
  'skills.run',
  'skills.scriptTool',
  'skills.cancel',
  'mcp.featuredApiKey',
  'mcp.openAuthUrl',
  'mcp.openCustomAuthUrl',
  'mcp.desktop.list',
  'mcp.desktop.call',
  'mcp.desktop.cancel',
  'mcp.desktop.close',
  'modelAccess.credentials',
  'modelAccess.refresh',
  'cursorBridge.ensure',
  'capabilities.search',
  'capabilities.install',
  'capabilities.findSkills',
  'capabilities.cancel',
  'resources.search',
  'resources.configure',
  'wrapperCatalog.search',
  'wrapperCatalog.inspect',
  'wrapperJob.start',
  'wrapperJob.status',
  'wrapperJob.list',
  'wrapperJob.cancel',
  'wrapperJob.wait',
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
] as const

const EXPECTED_USER_CAPABILITIES = new Set([
  'agentInteraction.request',
  'planReview.request',
  'browser.execute',
  'notebookTool.execute',
  'environments.bindSession',
  'environments.build',
  'environments.setupWsl',
  'environments.request',
  'skills.run',
  'skills.scriptTool',
  'capabilities.install',
  'capabilities.findSkills',
  'wrapperJob.start'
])

test('host capability registry covers every current worker request', () => {
  assert.deepEqual(KERNEL_HOST_CAPABILITIES, EXPECTED_CAPABILITIES)
  assert.deepEqual(Object.keys(KERNEL_HOST_CAPABILITY_REGISTRY), [...EXPECTED_CAPABILITIES])
  for (const name of EXPECTED_CAPABILITIES) assert.equal(isKernelHostCapabilityName(name), true)
  assert.equal(isKernelHostCapabilityName('desktop.unregistered'), false)
})

test('host capability interaction metadata has bounded service timeouts', () => {
  for (const [name, definition] of Object.entries(KERNEL_HOST_CAPABILITY_REGISTRY)) {
    assert.equal(
      definition.interaction,
      EXPECTED_USER_CAPABILITIES.has(name) ? 'user' : 'service',
      name
    )
    if (definition.interaction === 'service') {
      assert.equal(Number.isSafeInteger(definition.timeoutMs), true)
      assert.ok(definition.timeoutMs > 0)
    } else {
      assert.equal('timeoutMs' in definition, false)
    }
    assert.ok(
      typeof definition.runScoped === 'boolean' || definition.runScoped === 'optional',
      name
    )
  }
  assert.equal(KERNEL_HOST_CAPABILITY_REGISTRY['environments.bindSession'].runScoped, 'optional')
  assert.equal(KERNEL_HOST_CAPABILITY_REGISTRY['mcp.desktop.call'].progress, true)
})

test('wrapper start is user-interactive because missing tools pause for a chat card', () => {
  assert.equal(KERNEL_HOST_CAPABILITY_REGISTRY['wrapperJob.start'].interaction, 'user')
  assert.equal('timeoutMs' in KERNEL_HOST_CAPABILITY_REGISTRY['wrapperJob.start'], false)
})

test('environment requests carry the optional local binding marker', () => {
  const { params } = KERNEL_HOST_CAPABILITY_REGISTRY['environments.request']
  const request = {
    runtimeSessionId: 'bound-session',
    cwd: '/tmp/phi-project',
    packages: ['numpy'],
    reason: 'Rebind the environment',
    environment: 'env-base'
  }
  const bound = { ...request, boundSession: true }
  assert.deepEqual(params.parse(bound), bound)
  const remote = { ...request, remoteSessionId: 'remote-session', projectId: 'project' }
  assert.deepEqual(params.parse(remote), remote)
  assert.equal(params.safeParse({ ...request, boundSession: 'true' }).success, false)
})

test('host capability schemas reject undeclared fields and protect credential results', () => {
  const settings = KERNEL_HOST_CAPABILITY_REGISTRY['settings.nextActionSuggestionsEnabled']
  assert.equal(settings.params.safeParse({}).success, true)
  assert.equal(settings.params.safeParse({ surprise: true }).success, false)
  assert.equal(settings.result.safeParse(true).success, true)
  assert.equal(settings.result.safeParse('true').success, false)

  const credential = KERNEL_HOST_CAPABILITY_REGISTRY['mcp.featuredApiKey']
  assert.equal(credential.sensitiveResult, true)
  assert.equal(credential.result.safeParse('secret').success, true)
  assert.equal(credential.result.safeParse(null).success, true)
  assert.equal(credential.result.safeParse({ key: 'secret' }).success, false)

  const modelCredentials = KERNEL_HOST_CAPABILITY_REGISTRY['modelAccess.credentials']
  const modelRefresh = KERNEL_HOST_CAPABILITY_REGISTRY['modelAccess.refresh']
  assert.equal(modelCredentials.sensitiveResult, true)
  assert.equal(modelRefresh.sensitiveResult, true)
  const oauth = {
    id: 7,
    provider: 'fake-oauth',
    credential: {
      type: 'oauth' as const,
      access: 'fake-access-token',
      refresh: '__remote__',
      expires: Date.now() + 60_000
    },
    identityKey: null
  }
  assert.equal(modelCredentials.result.safeParse({ credentials: [oauth] }).success, true)
  assert.equal(modelRefresh.result.safeParse(oauth).success, true)

  const wrapperSearch = KERNEL_HOST_CAPABILITY_REGISTRY['wrapperCatalog.search']
  const wrapperInspect = KERNEL_HOST_CAPABILITY_REGISTRY['wrapperCatalog.inspect']
  assert.equal(wrapperSearch.params.safeParse({ query: '' }).success, true)
  assert.equal(wrapperSearch.params.safeParse({ query: 'x'.repeat(501) }).success, false)
  assert.equal(wrapperSearch.params.safeParse({ query: 42 }).success, false)
  assert.equal(wrapperInspect.params.safeParse({ id: 'nf-core/modules/fastqc' }).success, true)
  assert.equal(wrapperInspect.params.safeParse({ id: '' }).success, false)
  assert.equal(wrapperInspect.params.safeParse({ id: 'x'.repeat(513) }).success, false)
})

test('native task notice schemas keep card identity and bounded lifecycle payloads', () => {
  const common = {
    originSessionId: 'kernel-session-1',
    nativeTaskId: 'native-child-1',
    agent: 'task'
  }
  assert.equal(
    KERNEL_HOST_CAPABILITY_REGISTRY['agentRun.nativeTaskStarted'].params.safeParse({
      ...common,
      task: 'Read README.md',
      parentToolCallId: 'outer-task'
    }).success,
    true
  )
  assert.equal(
    KERNEL_HOST_CAPABILITY_REGISTRY['agentRun.nativeTaskStep'].params.safeParse({
      ...common,
      step: { id: 'read-1', toolName: 'read', status: 'done' }
    }).success,
    true
  )
  const stepSchema = KERNEL_HOST_CAPABILITY_REGISTRY['agentRun.nativeTaskStep'].params
  for (const step of [
    {},
    { id: 'read-1', toolName: 'read', status: 'done', undeclared: true },
    { id: 'x'.repeat(513), toolName: 'read', status: 'done' },
    { id: 'read-1', toolName: '', status: 'done' },
    { id: 'read-1', toolName: 'read', status: 'completed' },
    { id: 'read-1', toolName: 'read', status: 'done', output: 'x'.repeat(512 * 1024 + 1) },
    { id: 'read-1', toolName: 'read', status: 'done', createdAt: 'x'.repeat(65) },
    { id: 'read-1', toolName: 'read', status: 'done', durationMs: -1 }
  ]) {
    assert.equal(stepSchema.safeParse({ ...common, step }).success, false)
  }
  assert.equal(
    KERNEL_HOST_CAPABILITY_REGISTRY['agentRun.nativeTaskFinished'].params.safeParse({
      ...common,
      state: 'done',
      report: '# Phi',
      durationMs: 1250,
      toolCalls: 2
    }).success,
    true
  )
  assert.equal(
    KERNEL_HOST_CAPABILITY_REGISTRY['agentRun.nativeTaskFinished'].params.safeParse({
      ...common,
      state: 'completed'
    }).success,
    false
  )
})

test('plan review and interaction cancellation schemas retain run identity', () => {
  const review = KERNEL_HOST_CAPABILITY_REGISTRY['planReview.request']
  assert.equal(
    review.params.safeParse({
      runtimeSessionId: 'runtime-1',
      title: 'Review this plan',
      planContent: '# Plan',
      planFilePath: 'local://PLAN.md'
    }).success,
    true
  )
  assert.equal(review.interaction, 'user')
  assert.equal(review.runScoped, true)

  assert.deepEqual(
    interactionCancelledPayloadSchema.parse({
      kind: 'host',
      id: 'host-1',
      sessionId: 'session-1',
      runId: 'run-1',
      reason: 'run ended'
    }),
    {
      kind: 'host',
      id: 'host-1',
      sessionId: 'session-1',
      runId: 'run-1',
      reason: 'run ended'
    }
  )
})

test('environment diagnose, build, and setupWsl capabilities validate worker requests and host results', async () => {
  const { KernelHostRequestManager } = await import('../src/kernel/host/host-request-manager')
  const { buildEnvDiagnoseTool, handleEnvironmentDiagnoseRequest } =
    await import('../src/main/agent/content/env-diagnose-tool')
  const { handleWslSetupRequest } = await import('../src/main/agent/content/env-setup-wsl-tool')

  const connection = { id: 'conn-1' }
  const controller = {
    connection,
    generation: 1,
    protocolMinor: PHI_KERNEL_PROTOCOL_VERSION.minor,
    capabilities: new Set<string>(KERNEL_HOST_CAPABILITIES)
  }
  let sentFrame: { id: string } | undefined
  const manager = new KernelHostRequestManager({
    kernelInstanceId: 'k1',
    replayCapacity: 16,
    disconnectPolicy: 'fail-pending',
    log: {},
    send: (_conn, frame) => {
      sentFrame = frame
      return true
    },
    isCurrent: () => true,
    onCancelled: () => undefined
  })
  let diagnoseReport: unknown
  const tool = buildEnvDiagnoseTool(
    async (method, params) => {
      const pending = manager.request(
        method,
        params as never,
        { sessionId: 'kernel-sess-1', runId: 'run-1' },
        1,
        { controller }
      )
      const hostResult = await handleEnvironmentDiagnoseRequest(params, {
        hostPlatform: 'darwin',
        arch: 'arm64',
        platform: 'darwin-arm64',
        detectHost: () => [{ id: 'docker', label: 'Docker', status: 'ready', version: '27.0' }],
        listManaged: async () => [],
        listRemoteHosts: () => [{ id: 'gpu', label: 'GPU', hostAlias: 'gpu-01' }]
      })
      manager.handleResponse(
        connection,
        {
          kind: 'host.response',
          id: sentFrame!.id,
          ok: true,
          result: hostResult as never
        },
        1
      )
      diagnoseReport = await pending
      return diagnoseReport
    },
    { runtimeSessionId: 'kernel-sess-1' }
  )

  const toolResult = await tool.execute(
    'call-diag',
    { i: 'Checking managed analysis environments', topic: 'all' },
    undefined,
    { cwd: '/tmp/project' } as never,
    undefined
  )
  assert.equal(toolResult.isError, undefined)
  assert.ok(diagnoseReport)

  const buildDef = KERNEL_HOST_CAPABILITY_REGISTRY['environments.build']
  assert.equal(
    buildDef.params.safeParse({
      runtimeSessionId: 'kernel-sess-1',
      cwd: '/tmp/project',
      ref: 'phi:python@1',
      reason: 'Prepare Python environment'
    }).success,
    true
  )
  assert.equal(
    buildDef.result.safeParse({
      status: 'ready',
      ref: 'phi:python@1',
      envId: 'env-py-1',
      runtime: 'native',
      message: 'ready'
    }).success,
    true
  )

  const wslDef = KERNEL_HOST_CAPABILITY_REGISTRY['environments.setupWsl']
  assert.equal(
    wslDef.params.safeParse({
      runtimeSessionId: 'kernel-sess-1',
      action: 'install_wsl',
      reason: 'Enable WSL2'
    }).success,
    true
  )
  const wslResult = await handleWslSetupRequest(
    { runtimeSessionId: 'kernel-sess-1', action: 'install_wsl' },
    { platform: 'darwin' }
  )
  assert.equal(wslDef.result.safeParse(wslResult).success, true)
})

test('agentRun.step capability schema accepts displayName emitted by subscribeToAgentRunNotices', async () => {
  const stepSchema = KERNEL_HOST_CAPABILITY_REGISTRY['agentRun.step'].params
  const emitted: Array<{ method: string; params: unknown }> = []
  const registry = new AgentRunRegistry()
  const unsubscribe = subscribeToAgentRunNotices({
    registry,
    sessionId: 'runtime-1',
    requestHost: async (method, params) => {
      emitted.push({ method, params })
      return { ok: true }
    }
  })

  try {
    const generalRun = registry.launch({
      agent: 'General',
      displayName: 'Alpha',
      task: 'Inspect workspace',
      background: true,
      toolCallId: 'call-general',
      runner: async ({ onToolStep }) => {
        onToolStep?.({ id: 'step-1', toolName: 'read', status: 'running', args: { path: 'a.txt' } })
        return { text: 'done', toolCalls: 1 }
      }
    })
    const specialistRun = registry.launch({
      agent: 'Wrapper',
      task: 'Run qc',
      background: true,
      runner: async ({ onToolStep }) => {
        onToolStep?.({ id: 'step-2', toolName: 'bash', status: 'done', output: 'ok' })
        return { text: 'done', toolCalls: 1 }
      }
    })
    await Promise.all([generalRun.done, specialistRun.done])
    await new Promise((resolve) => setTimeout(resolve, 10))
  } finally {
    unsubscribe()
  }

  const stepNotices = emitted.filter((entry) => entry.method === 'agentRun.step')
  assert.equal(stepNotices.length, 2)
  for (const notice of stepNotices) {
    assert.equal(stepSchema.safeParse(notice.params).success, true)
  }
  assert.equal(
    (stepNotices[0]!.params as { run: { displayName?: string } }).run.displayName,
    'Alpha'
  )
  assert.equal(
    'toolCallId' in (stepNotices[1]!.params as { run: Record<string, unknown> }).run,
    false
  )
  assert.equal(
    stepSchema.safeParse({
      originSessionId: 'runtime-1',
      run: { id: 'run_1', agent: 'General', displayName: 'Alpha', extraField: true },
      step: { id: 'step-1', toolName: 'read', status: 'running' }
    }).success,
    false
  )
})

test('agentRun.steered capability schema accepts main_agent steers emitted by subscribeToAgentRunNotices', async () => {
  const steeredSchema = KERNEL_HOST_CAPABILITY_REGISTRY['agentRun.steered'].params
  const emitted: Array<{ method: string; params: unknown }> = []
  const registry = new AgentRunRegistry()
  const unsubscribe = subscribeToAgentRunNotices({
    registry,
    sessionId: 'runtime-1',
    requestHost: async (method, params) => {
      emitted.push({ method, params })
      return { ok: true }
    }
  })

  try {
    let finish!: () => void
    const run = registry.launch({
      agent: 'General',
      task: 'Inspect workspace',
      background: false,
      toolCallId: 'call-fg-steer',
      runner: async ({ onControl }) => {
        onControl?.({ steer: async () => undefined })
        await new Promise<void>((resolve) => {
          finish = resolve
        })
        return { text: 'done', toolCalls: 0 }
      }
    })
    await new Promise((resolve) => setImmediate(resolve))
    await registry.steer(run.id, 'Focus on chr1 only', 'main_agent')
    await registry.steer(run.id, 'User UI steer should not emit agentRun.steered', 'user')
    finish()
    await run.done
    await new Promise((resolve) => setTimeout(resolve, 10))
  } finally {
    unsubscribe()
  }

  const steerNotices = emitted.filter((entry) => entry.method === 'agentRun.steered')
  assert.equal(steerNotices.length, 1)
  assert.equal(steeredSchema.safeParse(steerNotices[0]!.params).success, true)
  assert.equal(
    steeredSchema.safeParse({
      originSessionId: 'runtime-1',
      childRunKey: 'call-fg-steer',
      runId: 'run_1',
      source: 'unknown_source',
      text: 'hi'
    }).success,
    false
  )
})
