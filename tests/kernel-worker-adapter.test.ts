import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { JsonValue, KernelRequestFrame } from '../src/shared/kernel-protocol'
import type { KernelCallContext, KernelMethodHandler } from '../src/kernel/protocol'
import { createWorkerKernelAdapter } from '../src/kernel/worker'
import {
  readModelAccessCatalog,
  requireAvailableModel
} from '../src/kernel/worker/model-access-handlers'
import type { KernelModelAccess } from '../src/kernel/model-access'
import { requestHost, sendEvent, setWorkerOutbound } from '../src/main/agent/engine/in-process/ipc'
import { pendingAuthPrompts, pendingToolApprovals } from '../src/main/agent/engine/in-process/state'
import { createHostJobClient } from '../src/main/agent/wrappers/composition/job-host-client'

const context: KernelCallContext = {
  controllerGeneration: 1,
  connectionId: 'test',
  trusted: true
}

const acquireTestGuard = (): { acquired: true; release(): void } => ({
  acquired: true,
  release: () => undefined
})

function request(method: string, sessionId?: string): KernelRequestFrame {
  return {
    kind: 'request',
    id: `${method}-request`,
    method,
    params: {},
    generation: 1,
    ...(sessionId ? { sessionId } : {})
  }
}

function handler(
  handlers: ReturnType<typeof createWorkerKernelAdapter>['handlers'],
  method: keyof typeof handlers
): KernelMethodHandler {
  const value = handlers[method]
  assert.equal(typeof value, 'function')
  return value as KernelMethodHandler
}

test('worker adapter creates kernel-owned sessions with trusted entry values', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-'))
  const calls: Array<{ method: string; params: unknown }> = []
  const adapter = createWorkerKernelAdapter({
    agentDir: '/trusted/agent',
    callWorker: async (method, params) => {
      calls.push({ method, params })
      return { sessionId: 'ignored-worker-id', state: {} }
    }
  })
  try {
    const resources = {
      phiAgents: [{ name: 'Wrapper' }],
      personaMarkdown: '# Persona',
      projectBound: true,
      memory: { enabled: true, learn: false },
      contextFiles: [{ path: `${cwd}/AGENTS.md`, content: 'Project rules' }],
      mcpServers: [{ name: 'fixture', config: { command: 'fixture-server' } }],
      desktopMcp: { bindingId: 'desktop-binding-1' },
      environment: { ref: 'phi:python@1' }
    }
    const trustedContext = {
      ...context,
      hostCapabilities: new Set(['decisions.evaluate'])
    }
    const result = await handler(adapter.handlers, 'session.create')(
      {
        cwd,
        model: { provider: 'provider', id: 'model' },
        sessionManager: { kind: 'memory' },
        ...resources
      },
      trustedContext,
      request('session.create')
    )
    assert.equal(typeof (result as { sessionId?: unknown }).sessionId, 'string')
    const params = calls[0].params as Record<string, unknown>
    assert.equal(calls[0].method, 'session.create')
    assert.equal(params.agentDir, '/trusted/agent')
    assert.equal(params.cwd, cwd)
    assert.equal(params.sessionId, (result as { sessionId: string }).sessionId)
    assert.deepEqual(params.sessionManager, { kind: 'memory', cwd })
    assert.deepEqual(params.desktopHostCapabilities, ['decisions.evaluate'])
    for (const [key, value] of Object.entries(resources)) assert.deepEqual(params[key], value)

    await assert.rejects(
      async () =>
        handler(adapter.handlers, 'session.create')(
          {
            cwd,
            model: { provider: 'provider', id: 'model' },
            sessionManager: { kind: 'memory' },
            mcpServers: [{ name: 'forged', config: { command: 'must-not-run' } }]
          },
          { ...context, trusted: false },
          request('session.create')
        ),
      (error: { code?: string; detail?: unknown }) =>
        error.code === 'CAPABILITY_UNAVAILABLE' &&
        (error.detail as { reason?: string })?.reason === 'trusted_host_required'
    )

    await assert.rejects(
      async () =>
        handler(adapter.handlers, 'session.create')(
          {
            cwd: 'relative',
            model: { provider: 'provider', id: 'model' },
            sessionManager: { kind: 'memory' }
          },
          context,
          request('session.create')
        ),
      (error: { code?: string }) => error.code === 'INVALID_PARAMS'
    )
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('worker adapter owns model, thinking, context and compaction controls during a run', async () => {
  let compactionNoOp = false
  const cwd = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-model-controls-'))
  const calls: Array<{ method: string; params: unknown }> = []
  let releasePrompt!: () => void
  const promptBlocked = new Promise<void>((resolve) => {
    releasePrompt = resolve
  })
  let state = {
    messages: [] as JsonValue[],
    model: { provider: 'fixture', id: 'model-a' },
    thinkingLevel: 'medium',
    cwd
  }
  const models = [
    {
      provider: 'fixture',
      id: 'model-a',
      name: 'Model A',
      reasoning: true,
      input: ['text'] as Array<'text' | 'image'>,
      contextWindow: 32_000,
      maxTokens: 4_000
    },
    {
      provider: 'fixture',
      id: 'model-b',
      name: 'Model B',
      reasoning: true,
      input: ['text'] as Array<'text' | 'image'>,
      contextWindow: 32_000,
      maxTokens: 4_000
    }
  ]
  const adapter = createWorkerKernelAdapter({
    agentDir: '/trusted/agent',
    modelAccess: {
      authStorage: { credentials: { revalidate: async () => undefined } },
      modelRegistry: {
        find: (provider: string, id: string) =>
          models.find((model) => model.provider === provider && model.id === id)
      },
      catalog: () => models,
      status: () => [{ provider: 'fixture', status: 'available' as const }],
      onChange: () => () => undefined,
      configure: () => undefined,
      close: () => undefined
    } as unknown as KernelModelAccess,
    callWorker: async (method, params) => {
      calls.push({ method, params })
      if (
        method === 'session.prompt' &&
        (params as { options?: { streamingBehavior?: string } }).options?.streamingBehavior !==
          'followUp'
      ) {
        await promptBlocked
      }
      if (method === 'session.setModel') {
        state = { ...state, model: (params as { model: typeof state.model }).model }
      }
      if (method === 'session.setThinkingLevel') {
        state = {
          ...state,
          thinkingLevel: (params as { level: string }).level
        }
      }
      if (method === 'session.contextUsage') {
        return { tokens: 100, contextWindow: 1_000, percent: 10 }
      }
      if (method === 'session.compact') {
        if (compactionNoOp) throw new Error('Nothing to compact (session too small)')
        return { summary: { summary: 'compact', tokensBefore: 100, tokensAfter: 10 } }
      }
      if (method === 'session.getAutoCompaction') {
        return { enabled: true, thresholdPercent: 80, thresholdTokens: 800 }
      }
      if (method === 'session.setAutoCompaction') {
        return { enabled: false, thresholdPercent: 90, thresholdTokens: 900 }
      }
      return undefined
    },
    readSessionState: () => state
  })

  try {
    const created = (await handler(adapter.handlers, 'session.create')(
      {
        cwd,
        model: { provider: 'fixture', id: 'model-a' },
        sessionManager: { kind: 'memory' }
      },
      context,
      request('session.create')
    )) as { sessionId: string }
    const sessionId = created.sessionId
    const run = (await handler(adapter.handlers, 'session.prompt')(
      {
        text: 'hold',
        clientRunKey: 'run-original',
        modelSelection: 'automatic',
        synthetic: false,
        userInitiated: true
      },
      context,
      request('session.prompt', sessionId)
    )) as unknown as { completion: PromiseLike<string> }
    assert.deepEqual((calls.at(-1)?.params as { options?: unknown }).options, {
      hostRunId: 'run-original',
      modelSelection: 'automatic',
      synthetic: false,
      userInitiated: true
    })
    await assert.rejects(
      async () =>
        handler(adapter.handlers, 'session.followUp')(
          { text: 'wrong run', clientRunKey: 'run-replacement' },
          context,
          request('session.followUp', sessionId)
        ),
      (error: { code?: string }) => error.code === 'SESSION_BUSY'
    )
    assert.deepEqual(
      await handler(adapter.handlers, 'session.followUp')(
        { text: 'inserted', clientRunKey: 'run-original' },
        context,
        request('session.followUp', sessionId)
      ),
      { accepted: true }
    )
    assert.deepEqual((calls.at(-1)?.params as { options?: unknown }).options, {
      hostRunId: 'run-original',
      streamingBehavior: 'followUp'
    })

    const selected = await handler(adapter.handlers, 'session.setModel')(
      { model: { provider: 'fixture', id: 'model-b' } },
      context,
      request('session.setModel', sessionId)
    )
    assert.deepEqual((selected as { model: unknown }).model, {
      provider: 'fixture',
      id: 'model-b'
    })
    const thinking = await handler(adapter.handlers, 'session.setThinkingLevel')(
      { level: 'max' },
      context,
      request('session.setThinkingLevel', sessionId)
    )
    assert.equal((thinking as { thinkingLevel: string }).thinkingLevel, 'max')
    await assert.rejects(
      async () =>
        handler(adapter.handlers, 'session.setModel')(
          { model: { provider: 'fixture', id: 'missing' } },
          context,
          request('session.setModel', sessionId)
        ),
      (error: { code?: string }) => error.code === 'MODEL_UNAVAILABLE'
    )
    assert.deepEqual(state.model, { provider: 'fixture', id: 'model-b' })
    assert.deepEqual(
      await handler(adapter.handlers, 'session.contextUsage')(
        {},
        context,
        request('session.contextUsage', sessionId)
      ),
      { tokens: 100, contextWindow: 1_000, percent: 10 }
    )
    const compacted = await handler(adapter.handlers, 'session.compact')(
      {},
      context,
      request('session.compact', sessionId)
    )
    assert.deepEqual((compacted as { summary: unknown }).summary, {
      summary: 'compact',
      tokensBefore: 100,
      tokensAfter: 10
    })
    compactionNoOp = true
    await assert.rejects(
      async () =>
        handler(adapter.handlers, 'session.compact')(
          {},
          context,
          request('session.compact', sessionId)
        ),
      {
        code: 'CAPABILITY_UNAVAILABLE',
        message: 'Nothing to compact (session too small)',
        detail: { reason: 'compaction_not_needed' }
      }
    )
    compactionNoOp = false
    assert.deepEqual(
      await handler(adapter.handlers, 'session.getAutoCompaction')(
        {},
        context,
        request('session.getAutoCompaction', sessionId)
      ),
      { enabled: true, thresholdPercent: 80, thresholdTokens: 800 }
    )
    assert.deepEqual(
      await handler(adapter.handlers, 'session.setAutoCompaction')(
        { enabled: false, thresholdPercent: 90 },
        context,
        request('session.setAutoCompaction', sessionId)
      ),
      { enabled: false, thresholdPercent: 90, thresholdTokens: 900 }
    )
    releasePrompt()
    assert.equal(await run.completion, 'completed')
    assert.equal(
      calls.some((call) => call.method === 'session.setModel'),
      true,
      'model changes remain accepted while the active OMP turn continues'
    )
  } finally {
    releasePrompt()
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('model access keeps broker disconnect reason internal except on auth errors', async () => {
  const models = [
    {
      provider: 'fixture',
      id: 'model-a',
      name: 'Model A',
      reasoning: true,
      input: ['text'] as Array<'text' | 'image'>,
      contextWindow: 32_000,
      maxTokens: 4_000
    }
  ]
  const modelAccess = {
    authStorage: { credentials: { revalidate: async () => undefined } },
    modelRegistry: {
      find: (provider: string, id: string) =>
        models.find((model) => model.provider === provider && model.id === id)
    },
    catalog: () => models,
    status: () => [
      {
        provider: 'fixture',
        status: 'unauthenticated' as const,
        reason: 'desktop_credential_broker_not_connected' as const
      }
    ],
    onChange: () => () => undefined,
    close: () => undefined
  } as unknown as KernelModelAccess

  assert.deepEqual(readModelAccessCatalog(modelAccess).providers, [
    { provider: 'fixture', status: 'unauthenticated' }
  ])
  await assert.rejects(requireAvailableModel(modelAccess, { provider: 'fixture', id: 'model-a' }), {
    code: 'MODEL_UNAUTHENTICATED',
    message: 'The desktop credential broker is not connected.',
    detail: { reason: 'desktop_credential_broker_not_connected' }
  })
})

test('worker adapter returns prompt acceptance immediately and maps abort to cancelled', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-prompt-'))
  let finishPrompt!: () => void
  const promptFinished = new Promise<void>((resolve) => {
    finishPrompt = resolve
  })
  const calls: string[] = []
  let followUps = 0
  const adapter = createWorkerKernelAdapter({
    agentDir: '/trusted/agent',
    callWorker: async (method, params) => {
      calls.push(method)
      if (method === 'session.prompt') {
        if (
          (params as { options?: { streamingBehavior?: string } }).options?.streamingBehavior ===
          'followUp'
        ) {
          followUps += 1
        } else {
          await promptFinished
        }
      }
      return undefined
    }
  })

  try {
    const created = (await handler(adapter.handlers, 'session.create')(
      {
        cwd,
        model: { provider: 'provider', id: 'model' },
        sessionManager: { kind: 'memory' }
      },
      context,
      request('session.create')
    )) as { sessionId: string }
    const started = await handler(adapter.handlers, 'session.prompt')(
      { text: 'hello', clientRunKey: 'run-original' },
      context,
      request('session.prompt', created.sessionId)
    )
    assert.equal(calls.at(-1), 'session.prompt')
    assert.equal(typeof (started as { runId?: unknown }).runId, 'string')

    const aborted = await handler(adapter.handlers, 'session.abort')(
      {},
      context,
      request('session.abort', created.sessionId)
    )
    assert.deepEqual(aborted, { cancelled: true })
    await assert.rejects(
      async () =>
        handler(adapter.handlers, 'session.followUp')(
          { text: 'after stop', clientRunKey: 'run-original' },
          context,
          request('session.followUp', created.sessionId)
        ),
      (error: { code?: string }) => error.code === 'SESSION_BUSY'
    )
    assert.equal(followUps, 0, 'a cancelled run cannot accept a follow-up while it settles')
    finishPrompt()
    assert.equal(
      await (started as unknown as { completion: PromiseLike<string> }).completion,
      'cancelled'
    )
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('worker adapter preserves a sanitized pre-loop prompt failure detail', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-preloop-failure-'))
  const adapter = createWorkerKernelAdapter({
    agentDir: '/trusted/agent',
    callWorker: async (method) => {
      if (method === 'session.prompt') {
        throw new Error('No model selected from /private/secret/models.yml')
      }
      return undefined
    }
  })

  try {
    const created = (await handler(adapter.handlers, 'session.create')(
      {
        cwd,
        model: { provider: 'provider', id: 'model' },
        sessionManager: { kind: 'memory' }
      },
      context,
      request('session.create')
    )) as { sessionId: string }
    const started = (await handler(adapter.handlers, 'session.prompt')(
      { text: 'hello' },
      context,
      request('session.prompt', created.sessionId)
    )) as unknown as {
      completion: PromiseLike<{ status: string; detail: string }>
    }

    assert.deepEqual(await started.completion, {
      status: 'failed',
      detail: 'No model selected from <path>'
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('worker adapter forwards public prompt options without host-internal flags', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-prompt-options-'))
  const calls: Array<{ method: string; params: unknown }> = []
  const adapter = createWorkerKernelAdapter({
    agentDir: '/trusted/agent',
    callWorker: async (method, params) => {
      calls.push({ method, params })
      return undefined
    }
  })

  try {
    const created = (await handler(adapter.handlers, 'session.create')(
      {
        cwd,
        model: { provider: 'provider', id: 'model' },
        sessionManager: { kind: 'memory' }
      },
      context,
      request('session.create')
    )) as { sessionId: string }
    const started = (await handler(adapter.handlers, 'session.prompt')(
      {
        text: 'hello',
        options: {
          version: 1,
          images: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
          expandPromptTemplates: false,
          skipCompactionCheck: true
        },
        synthetic: true,
        userInitiated: false
      },
      context,
      request('session.prompt', created.sessionId)
    )) as unknown as { completion: PromiseLike<string> }

    assert.equal(await started.completion, 'completed')
    assert.deepEqual(calls.at(-1), {
      method: 'session.prompt',
      params: {
        sessionId: created.sessionId,
        text: 'hello',
        options: {
          images: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
          expandPromptTemplates: false,
          skipCompactionCheck: true,
          synthetic: true,
          userInitiated: false
        }
      }
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('resource handlers inject trusted paths and forward OMP shell jobs', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-resources-'))
  const calls: Array<{ method: string; params: unknown }> = []
  const shellJobs = [
    {
      agentSessionId: 'worker-session',
      jobId: 'job-1',
      state: 'running',
      command: 'sleep 30',
      startedAt: 1_798_000_000_000
    }
  ]
  const resources = {
    extensions: [],
    skills: { skills: [], diagnostics: [] },
    prompts: [],
    themes: [],
    agentsFiles: []
  }
  const adapter = createWorkerKernelAdapter({
    agentDir: '/trusted/agent',
    callWorker: async (method, params) => {
      calls.push({ method, params })
      if (method === 'resources.reload') return resources
      if (method === 'shellJobs.list') return shellJobs
      if (method === 'shellJobs.cancel') return { ok: true }
      return undefined
    }
  })

  try {
    const created = (await handler(adapter.handlers, 'session.create')(
      {
        cwd,
        model: { provider: 'provider', id: 'model' },
        sessionManager: { kind: 'memory' }
      },
      context,
      request('session.create')
    )) as { sessionId: string }

    assert.deepEqual(
      await handler(adapter.handlers, 'resources.reload')(
        { cwd, noThemes: true },
        context,
        request('resources.reload', created.sessionId)
      ),
      resources
    )
    await assert.rejects(
      async () =>
        handler(adapter.handlers, 'resources.reload')(
          { cwd, personaMarkdown: 'forged' },
          { ...context, trusted: false },
          request('resources.reload', created.sessionId)
        ),
      (error: { code?: string; detail?: unknown }) =>
        error.code === 'CAPABILITY_UNAVAILABLE' &&
        (error.detail as { reason?: string })?.reason === 'trusted_host_required'
    )
    assert.deepEqual(
      await handler(adapter.handlers, 'shellJobs.list')({}, context, request('shellJobs.list')),
      shellJobs
    )
    assert.deepEqual(
      await handler(adapter.handlers, 'shellJobs.cancel')(
        { jobId: 'job-1' },
        context,
        request('shellJobs.cancel', created.sessionId)
      ),
      { ok: true }
    )
    assert.deepEqual(calls.slice(-3), [
      {
        method: 'resources.reload',
        params: {
          cwd,
          noThemes: true,
          agentDir: '/trusted/agent',
          sessionId: created.sessionId
        }
      },
      { method: 'shellJobs.list', params: {} },
      {
        method: 'shellJobs.cancel',
        params: { sessionId: created.sessionId, jobId: 'job-1' }
      }
    ])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('worker adapter projects snapshots and atomically rejects concurrent duplicate approvals', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-snapshot-'))
  let approvalPending = true
  let approvalCalls = 0
  let releaseCalls!: () => void
  const bothCallsEntered = new Promise<void>((resolve) => {
    releaseCalls = resolve
  })
  const calls: Array<{ method: string; params: unknown }> = []
  const adapter = createWorkerKernelAdapter({
    agentDir: '/trusted/agent',
    callWorker: async (method, params) => {
      calls.push({ method, params })
      if (method !== 'toolApproval.result') return undefined
      approvalCalls += 1
      if (approvalCalls === 2) releaseCalls()
      await bothCallsEntered
      if (!approvalPending) return false
      approvalPending = false
      return true
    },
    readSessionState: async () => ({
      sessionFile: '/private/history.jsonl',
      messages: [{ role: 'assistant', content: 'hello' }],
      model: { provider: 'provider', id: 'model', name: 'Model', reasoning: false },
      thinkingLevel: 'high',
      cwd: '/project'
    })
  })

  const created = (await handler(adapter.handlers, 'session.create')(
    {
      cwd,
      model: { provider: 'provider', id: 'model' },
      sessionManager: { kind: 'memory' }
    },
    context,
    request('session.create')
  )) as { sessionId: string }
  const snapshot = await handler(adapter.handlers, 'session.snapshot')(
    {},
    context,
    request('session.snapshot', created.sessionId)
  )
  assert.deepEqual(snapshot, {
    sessionId: created.sessionId,
    messages: [{ role: 'assistant', content: 'hello' }],
    model: { provider: 'provider', id: 'model' },
    thinkingLevel: 'high',
    cwd: '/project'
  })

  pendingToolApprovals.set('approval-1', () => undefined)
  const responses = await Promise.allSettled([
    handler(adapter.handlers, 'approval.respond')(
      { approvalId: 'approval-1', decision: 'denied' },
      context,
      request('approval.respond')
    ),
    handler(adapter.handlers, 'approval.respond')(
      { approvalId: 'approval-1', decision: 'approved' },
      context,
      request('approval.respond')
    )
  ])
  pendingToolApprovals.delete('approval-1')
  assert.deepEqual(
    responses.map((response) => response.status),
    ['fulfilled', 'rejected']
  )
  assert.deepEqual(
    calls.find((call) => call.method === 'toolApproval.result'),
    {
      method: 'toolApproval.result',
      params: {
        requestId: 'approval-1',
        result: { block: true, reason: 'User denied tool execution' }
      }
    }
  )
  const rejected = responses[1]
  assert.equal(rejected.status, 'rejected')
  assert.equal((rejected.reason as { code?: string }).code, 'INVALID_PARAMS')
  rmSync(cwd, { recursive: true, force: true })
})

test('worker adapter persists receipts, rejects durable duplicate keys, and releases locks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-durable-'))
  const cwd = join(root, 'project')
  const agentDir = join(root, 'agent')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(cwd)
  let finishPrompt!: () => void
  const promptFinished = new Promise<void>((resolve) => {
    finishPrompt = resolve
  })
  const adapter = createWorkerKernelAdapter({
    agentDir,
    kernelInstanceId: 'kernel-instance-test',
    processStartedAt: 'darwin:test-process',
    acquireSessionLockGuard: acquireTestGuard,
    callWorker: async (method) => {
      if (method === 'session.prompt') await promptFinished
      return undefined
    }
  })
  try {
    const created = (await handler(adapter.handlers, 'session.create')(
      {
        cwd,
        model: { provider: 'provider', id: 'model' },
        sessionManager: { kind: 'persistent' }
      },
      context,
      request('session.create')
    )) as { sessionId: string }
    const directory = join(agentDir, 'phi-kernel', 'sessions', created.sessionId)
    assert.equal(
      JSON.parse(readFileSync(join(directory, 'writer.lock'), 'utf8')).kernelInstanceId,
      'kernel-instance-test'
    )
    const started = (await handler(adapter.handlers, 'session.prompt')(
      { text: 'hello', clientRunKey: 'client-run-1' },
      context,
      request('session.prompt', created.sessionId)
    )) as unknown as { runId: string; completion: PromiseLike<string> }

    const accepted = readFileSync(join(directory, 'runs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.deepEqual(accepted, [
      {
        runId: started.runId,
        clientRunKey: 'client-run-1',
        state: 'accepted',
        at: accepted[0].at
      }
    ])
    assert.equal(typeof adapter.handlers.promptConflict, 'function')
    assert.deepEqual(
      await adapter.handlers.promptConflict?.(
        created.sessionId,
        { text: 'duplicate', clientRunKey: 'client-run-1' },
        context,
        request('session.prompt', created.sessionId)
      ),
      { runId: started.runId, status: 'running' }
    )
    assert.equal(
      await adapter.handlers.promptConflict?.(
        created.sessionId,
        { text: 'different', clientRunKey: 'client-run-2' },
        context,
        request('session.prompt', created.sessionId)
      ),
      undefined
    )
    await assert.rejects(
      async () =>
        handler(adapter.handlers, 'session.prompt')(
          { text: 'duplicate', clientRunKey: 'client-run-1' },
          context,
          request('session.prompt', created.sessionId)
        ),
      (error: { code?: string; detail?: unknown }) =>
        error.code === 'DUPLICATE_REQUEST' &&
        (error.detail as { runId?: string; status?: string }).runId === started.runId &&
        (error.detail as { status?: string }).status === 'running'
    )

    finishPrompt()
    assert.equal(await started.completion, 'completed')
    const receipts = readFileSync(join(directory, 'runs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.equal(receipts.length, 2)
    assert.deepEqual(receipts[1], {
      runId: started.runId,
      state: 'terminal',
      status: 'completed',
      at: receipts[1].at
    })
    const manifest = JSON.parse(readFileSync(join(directory, 'session.json'), 'utf8'))
    assert.deepEqual(manifest.lastRun, { runId: started.runId, status: 'completed' })
    assert.equal(statSync(directory).mode & 0o777, 0o700)
    assert.equal(statSync(join(directory, 'session.json')).mode & 0o777, 0o600)
    assert.equal(statSync(join(directory, 'runs.jsonl')).mode & 0o777, 0o600)

    await handler(adapter.handlers, 'session.close')(
      {},
      context,
      request('session.close', created.sessionId)
    )
    assert.equal(existsSync(join(directory, 'writer.lock')), false)
    assert.equal(existsSync(join(directory, 'session.json')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('persistent reopen restores plain creation policy without a resource snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-plain-policy-'))
  const cwd = join(root, 'project')
  const agentDir = join(root, 'agent')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(cwd)
  const calls: Array<{ method: string; params: unknown }> = []
  const adapter = createWorkerKernelAdapter({
    agentDir,
    processStartedAt: 'darwin:test-process',
    acquireSessionLockGuard: acquireTestGuard,
    callWorker: async (method, params) => {
      calls.push({ method, params })
      return undefined
    }
  })
  try {
    const created = (await handler(adapter.handlers, 'session.create')(
      {
        cwd,
        model: { provider: 'provider', id: 'model' },
        sessionManager: { kind: 'persistent' },
        projectBound: true,
        noTools: 'all',
        workMode: 'plan',
        enableToolApproval: true,
        autoCompaction: { enabled: false }
      },
      context,
      request('session.create')
    )) as { sessionId: string }
    await handler(adapter.handlers, 'session.close')(
      {},
      context,
      request('session.close', created.sessionId)
    )

    assert.deepEqual(
      await handler(adapter.handlers, 'session.open')(
        {
          sessionId: created.sessionId,
          resources: {
            projectBound: false,
            noTools: false,
            workMode: 'direct',
            enableToolApproval: false,
            autoCompaction: { enabled: true }
          }
        },
        context,
        request('session.open')
      ),
      { sessionId: created.sessionId }
    )
    const reopened = calls.at(-1)?.params as Record<string, unknown>
    assert.equal(reopened.projectBound, true)
    assert.equal(reopened.noTools, 'all')
    assert.equal(reopened.workMode, 'plan')
    assert.equal(reopened.enableToolApproval, true)
    assert.deepEqual(reopened.autoCompaction, { enabled: false })
  } finally {
    await adapter.closeAll().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

test('persistent reopen drops a removed saved model and accepts an available replacement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-model-refresh-'))
  const cwd = join(root, 'project')
  const agentDir = join(root, 'agent')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(cwd)
  const saved = { provider: 'fixture', id: 'saved[model]*' }
  const replacement = { provider: 'fixture', id: 'replacement-model' }
  let source = [saved]
  let catalog = [...source]
  let liveModel: typeof saved | undefined
  const events: string[] = []
  const modelAccess = {
    authStorage: { credentials: { revalidate: async () => undefined } },
    refreshCatalog: async () => {
      events.push('refresh')
      catalog = [...source]
    },
    modelRegistry: {
      refresh: async (strategy: unknown) => {
        assert.equal(strategy, 'offline')
        throw new Error('Worker boundaries must use refreshCatalog')
      },
      find: (provider: string, id: string) =>
        catalog.find((model) => model.provider === provider && model.id === id)
    },
    catalog: () => catalog,
    status: () => [{ provider: 'fixture', status: 'available' as const }],
    onChange: () => () => undefined,
    close: () => undefined
  } as unknown as KernelModelAccess
  const adapter = createWorkerKernelAdapter({
    agentDir,
    modelAccess,
    processStartedAt: 'darwin:test-process',
    acquireSessionLockGuard: acquireTestGuard,
    callWorker: async (method, params) => {
      events.push(method)
      const input = params as { model?: typeof saved }
      if (method === 'session.create') {
        if (source[0] === replacement) {
          assert.equal(
            input.model,
            undefined,
            'persistent open must let the journal restore its saved selector'
          )
        }
        liveModel = input.model
          ? (modelAccess.modelRegistry.find(input.model.provider, input.model.id) as
              typeof saved | undefined)
          : undefined
      }
      if (method === 'session.prompt' && !liveModel) throw new Error('model unavailable')
      if (method === 'session.setModel') liveModel = input.model
      return undefined
    },
    readSessionState: async () => ({
      cwd,
      messages: [{ role: 'assistant', content: 'Saved evidence.' }],
      ...(liveModel ? { model: liveModel } : {})
    })
  })
  try {
    const created = (await handler(adapter.handlers, 'session.create')(
      {
        cwd,
        model: saved,
        sessionManager: { kind: 'persistent' },
        noTools: 'all'
      },
      context,
      request('session.create')
    )) as { sessionId: string }
    await handler(adapter.handlers, 'session.close')(
      {},
      context,
      request('session.close', created.sessionId)
    )

    source = [replacement]
    events.length = 0
    await handler(adapter.handlers, 'session.open')(
      { sessionId: created.sessionId },
      context,
      request('session.open')
    )
    assert.deepEqual(events.slice(0, 2), ['refresh', 'session.create'])
    const restored = (await handler(adapter.handlers, 'session.snapshot')(
      {},
      context,
      request('session.snapshot', created.sessionId)
    )) as Record<string, unknown>
    assert.equal(restored.model, undefined)
    assert.ok(JSON.stringify(restored.messages).includes('Saved evidence.'))

    const rejected = (await handler(adapter.handlers, 'session.prompt')(
      { text: 'Cannot send.', clientRunKey: 'unavailable-model-run' },
      context,
      request('session.prompt', created.sessionId)
    )) as unknown as { completion: Promise<{ status: string; detail?: string }> }
    assert.deepEqual(await rejected.completion, {
      status: 'failed',
      detail: 'model unavailable'
    })

    const selected = (await handler(adapter.handlers, 'session.setModel')(
      { model: replacement },
      context,
      request('session.setModel', created.sessionId)
    )) as Record<string, unknown>
    assert.deepEqual(selected.model, replacement)
    const resumed = (await handler(adapter.handlers, 'session.prompt')(
      { text: 'Resume with valid model.', clientRunKey: 'replacement-model-run' },
      context,
      request('session.prompt', created.sessionId)
    )) as unknown as { completion: Promise<string> }
    assert.equal(await resumed.completion, 'completed')
    const resumedState = (await handler(adapter.handlers, 'session.snapshot')(
      {},
      context,
      request('session.snapshot', created.sessionId)
    )) as Record<string, unknown>
    assert.deepEqual(resumedState.model, replacement)
    assert.ok(JSON.stringify(resumedState.messages).includes('Saved evidence.'))
  } finally {
    await adapter.closeAll().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

test('persistent reopen fails closed until a trusted host rehydrates session resources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-rehydrate-'))
  const cwd = join(root, 'project')
  const agentDir = join(root, 'agent')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(cwd)
  const calls: Array<{ method: string; params: unknown }> = []
  const adapter = createWorkerKernelAdapter({
    agentDir,
    processStartedAt: 'darwin:test-process',
    acquireSessionLockGuard: acquireTestGuard,
    callWorker: async (method, params) => {
      calls.push({ method, params })
      return undefined
    }
  })
  try {
    const created = (await handler(adapter.handlers, 'session.create')(
      {
        cwd,
        model: { provider: 'provider', id: 'model' },
        sessionManager: { kind: 'persistent' },
        projectBound: true,
        personaMarkdown: 'trusted persona'
      },
      context,
      request('session.create')
    )) as { sessionId: string }
    await handler(adapter.handlers, 'session.close')(
      {},
      context,
      request('session.close', created.sessionId)
    )

    await assert.rejects(
      async () =>
        handler(adapter.handlers, 'session.open')(
          { sessionId: created.sessionId },
          context,
          request('session.open')
        ),
      (error: { code?: string; detail?: unknown }) =>
        error.code === 'CAPABILITY_UNAVAILABLE' &&
        (error.detail as { reason?: string })?.reason === 'resource_snapshot_required'
    )
    await assert.rejects(
      async () =>
        handler(adapter.handlers, 'session.open')(
          {
            sessionId: created.sessionId,
            resources: { projectBound: true, personaMarkdown: 'trusted persona' }
          },
          { ...context, trusted: false },
          request('session.open')
        ),
      (error: { code?: string; detail?: unknown }) =>
        error.code === 'CAPABILITY_UNAVAILABLE' &&
        (error.detail as { reason?: string })?.reason === 'trusted_host_required'
    )

    assert.deepEqual(
      await handler(adapter.handlers, 'session.open')(
        {
          sessionId: created.sessionId,
          resources: { projectBound: true, personaMarkdown: 'trusted persona' }
        },
        context,
        request('session.open')
      ),
      { sessionId: created.sessionId }
    )
    const reopened = calls.at(-1)?.params as Record<string, unknown>
    assert.equal(reopened.projectBound, true)
    assert.equal(reopened.personaMarkdown, 'trusted persona')
  } finally {
    await adapter.closeAll().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

test('worker adapter preserves lifecycle denial reasons without changing user denial wording', async () => {
  const calls: Array<{ method: string; params: unknown }> = []
  const adapter = createWorkerKernelAdapter({
    agentDir: '/trusted/agent',
    callWorker: async (method, params) => {
      calls.push({ method, params })
      return true
    }
  })

  await handler(adapter.handlers, 'approval.respond')(
    {
      approvalId: 'approval-lifecycle',
      decision: 'denied',
      reason: 'client did not return'
    },
    context,
    request('approval.respond')
  )
  await handler(adapter.handlers, 'approval.respond')(
    { approvalId: 'approval-user', decision: 'denied' },
    context,
    request('approval.respond')
  )

  assert.deepEqual(calls, [
    {
      method: 'toolApproval.result',
      params: {
        requestId: 'approval-lifecycle',
        result: { block: true, reason: 'client did not return' }
      }
    },
    {
      method: 'toolApproval.result',
      params: {
        requestId: 'approval-user',
        result: { block: true, reason: 'User denied tool execution' }
      }
    }
  ])
})

test('worker adapter recovers one UNKNOWN receipt and accepts a later run', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-recovery-'))
  const cwd = join(root, 'project')
  const agentDir = join(root, 'agent')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(cwd)
  const never = new Promise<void>(() => undefined)
  const first = createWorkerKernelAdapter({
    agentDir,
    processStartedAt: 'darwin:test-process',
    acquireSessionLockGuard: acquireTestGuard,
    callWorker: async (method) => {
      if (method === 'session.prompt') await never
      return undefined
    }
  })
  const unbind = first.bind({} as never)
  try {
    const created = (await handler(first.handlers, 'session.create')(
      {
        cwd,
        model: { provider: 'provider', id: 'model' },
        sessionManager: { kind: 'persistent' }
      },
      context,
      request('session.create')
    )) as { sessionId: string }
    const started = (await handler(first.handlers, 'session.prompt')(
      { text: 'interrupted', clientRunKey: 'interrupted-key' },
      context,
      request('session.prompt', created.sessionId)
    )) as unknown as { runId: string }
    unbind()

    let opens = 0
    const second = createWorkerKernelAdapter({
      agentDir,
      processStartedAt: 'darwin:test-process',
      acquireSessionLockGuard: acquireTestGuard,
      callWorker: async (method) => {
        if (method === 'session.create') opens += 1
        return undefined
      },
      readSessionState: async () => ({ cwd, messages: [] })
    })
    await handler(second.handlers, 'session.open')(
      { sessionId: created.sessionId },
      context,
      request('session.open')
    )
    await handler(second.handlers, 'session.open')(
      { sessionId: created.sessionId },
      context,
      request('session.open')
    )
    assert.equal(opens, 1)
    const snapshot = (await handler(second.handlers, 'session.snapshot')(
      {},
      context,
      request('session.snapshot', created.sessionId)
    )) as Record<string, unknown>
    assert.deepEqual(snapshot.lastRun, { runId: started.runId, status: 'unknown' })

    const receiptsPath = join(agentDir, 'phi-kernel', 'sessions', created.sessionId, 'runs.jsonl')
    const receipts = readFileSync(receiptsPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.equal(receipts.filter((receipt) => receipt.status === 'unknown').length, 1)
    assert.equal(receipts.at(-1).reason, 'kernel exited before completion')

    await assert.rejects(
      async () =>
        handler(second.handlers, 'session.prompt')(
          { text: 'duplicate', clientRunKey: 'interrupted-key' },
          context,
          request('session.prompt', created.sessionId)
        ),
      (error: { code?: string; detail?: unknown }) =>
        error.code === 'DUPLICATE_REQUEST' &&
        (error.detail as { status?: string }).status === 'unknown'
    )
    const next = (await handler(second.handlers, 'session.prompt')(
      { text: 'new run', clientRunKey: 'new-key' },
      context,
      request('session.prompt', created.sessionId)
    )) as unknown as { completion: PromiseLike<string> }
    assert.equal(await next.completion, 'completed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('worker outbound maps legacy events and host requests onto the protocol core', async () => {
  const events: Array<{ type: string; payload: JsonValue; routing: unknown }> = []
  const host: Array<{ capability: string; params: JsonValue; context: unknown }> = []
  const adapter = createWorkerKernelAdapter({
    agentDir: '/trusted/agent',
    callWorker: async () => undefined
  })
  const unbind = adapter.bind({
    emitEvent(type: string, payload: JsonValue, routing: unknown) {
      events.push({ type, payload, routing })
      return undefined
    },
    async requestHost(capability: string, params: JsonValue, context: unknown) {
      host.push({ capability, params, context })
      return { ok: true }
    }
  } as never)
  try {
    sendEvent('sessionEvent', { type: 'agent_start' }, { sessionId: 'session-1' })
    sendEvent(
      'toolApproval',
      {
        requestId: 'approval-1',
        toolCallId: 'tool-1',
        toolName: 'write',
        input: { path: 'file.txt' }
      },
      { sessionId: 'session-1' }
    )
    assert.deepEqual(
      await requestHost(
        'desktop.example',
        { value: 1 },
        { originSessionId: 'session-1', agentRunId: 'run-1' }
      ),
      { ok: true }
    )

    assert.deepEqual(
      events.map((event) => event.type),
      ['session.event', 'approval.requested']
    )
    assert.deepEqual(host, [
      {
        capability: 'desktop.example',
        params: { value: 1 },
        context: { sessionId: 'session-1', runId: 'run-1', agentRunId: 'run-1' }
      }
    ])
  } finally {
    unbind()
  }
})

test('host-origin child host requests bind the child agent run as runId', async () => {
  const host: Array<{ capability: string; context: unknown }> = []
  const adapter = createWorkerKernelAdapter({
    agentDir: '/trusted/agent',
    callWorker: async () => undefined
  })
  const unbind = adapter.bind({
    emitEvent() {
      return undefined
    },
    async requestHost(capability: string, _params: JsonValue, context: unknown) {
      host.push({ capability, context })
      return { ok: true, output: {}, warnings: [] }
    }
  } as never)
  try {
    // A plan step starts the child through agentRuns.start, so the conversation has no
    // prompt run for activeRunId(); the child's own run binding must fill that gap.
    await requestHost(
      'skills.scriptTool',
      { requestId: 'request-1', cwd: '/project', tool: 'viz_catalog', args: {} },
      { originSessionId: 'session-1', agentRunId: 'run_1' }
    )
    assert.deepEqual(host, [
      {
        capability: 'skills.scriptTool',
        context: { sessionId: 'session-1', runId: 'run_1', agentRunId: 'run_1' }
      }
    ])
  } finally {
    unbind()
  }
})

test('Wrapper non-run-scoped host calls retain session and child identity', async () => {
  const host: Array<{ capability: string; context: unknown }> = []
  const adapter = createWorkerKernelAdapter({
    agentDir: '/trusted/agent',
    callWorker: async () => undefined
  })
  const unbind = adapter.bind({
    emitEvent() {
      return undefined
    },
    async requestHost(capability: string, _params: JsonValue, context: unknown) {
      host.push({ capability, context })
      return null
    }
  } as never)
  try {
    const jobs = createHostJobClient(requestHost, {
      originSessionId: 'session-1',
      agentRunId: 'child-1'
    })
    await jobs.status('wrapper-run-1')
    await jobs.cancel('wrapper-run-1')
    assert.deepEqual(host, [
      {
        capability: 'wrapperJob.status',
        context: { sessionId: 'session-1', runId: 'child-1', agentRunId: 'child-1' }
      },
      {
        capability: 'wrapperJob.cancel',
        context: { sessionId: 'session-1', runId: 'child-1', agentRunId: 'child-1' }
      }
    ])
  } finally {
    unbind()
  }
})

test('worker outbound drops notification-only events and rejects unavailable auth prompts', async () => {
  const diagnostics: string[] = []
  const adapter = createWorkerKernelAdapter({
    agentDir: '/trusted/agent',
    callWorker: async () => undefined,
    diagnostic: (message) => diagnostics.push(message)
  })
  const unbind = adapter.bind({
    emitEvent() {
      return undefined
    },
    async requestHost() {
      return null
    }
  } as never)
  let rejectPrompt!: (error: Error) => void
  const prompt = new Promise<string>((_resolve, reject) => {
    rejectPrompt = reject
  })
  pendingAuthPrompts.set('auth-1', { resolve: () => undefined, reject: rejectPrompt })
  try {
    assert.doesNotThrow(() =>
      sendEvent('authPrompt', { providerId: 'test' }, { requestId: 'auth-1' })
    )
    await assert.rejects(prompt, /authentication prompt unavailable in kernel v1/)

    assert.doesNotThrow(() => sendEvent('authNotify', { step: 1 }))
    assert.doesNotThrow(() => sendEvent('authNotify', { step: 2 }))
    assert.doesNotThrow(() => sendEvent('desktopMcpProgress', { progress: 1 }))
    assert.doesNotThrow(() => sendEvent('desktopMcpProgress', { progress: 2 }))
    assert.doesNotThrow(() => sendEvent('sessionState', {}))
    assert.doesNotThrow(() => sendEvent('sessionState', {}))
    assert.deepEqual(
      diagnostics.map(
        (message) => message.match(/authPrompt|authNotify|desktopMcpProgress|sessionState/)?.[0]
      ),
      ['authPrompt', 'authNotify', 'desktopMcpProgress', 'sessionState']
    )
  } finally {
    pendingAuthPrompts.delete('auth-1')
    unbind()
    setWorkerOutbound(undefined)
  }
})

test('worker adapter forwards executionHost=ssh across session.create, reopen, and fork and rejects untrusted executionHost', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'phi-kernel-worker-exechost-'))
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const adapter = createWorkerKernelAdapter({
    agentDir: cwd,
    acquireSessionLockGuard: acquireTestGuard,
    callWorker: async (method, params) => {
      const record = params as Record<string, unknown>
      calls.push({ method, params: record })
      return { sessionId: String(record.sessionId ?? 'worker-id'), state: { cwd } }
    }
  })
  try {
    await assert.rejects(
      async () =>
        handler(adapter.handlers, 'session.create')(
          {
            cwd,
            model: { provider: 'provider', id: 'model' },
            sessionManager: { kind: 'memory' },
            executionHost: 'ssh'
          },
          { ...context, trusted: false },
          request('session.create')
        ),
      (error: { code?: string; detail?: unknown }) =>
        error.code === 'CAPABILITY_UNAVAILABLE' &&
        (error.detail as { reason?: string })?.reason === 'trusted_host_required'
    )

    const created = (await handler(adapter.handlers, 'session.create')(
      {
        cwd,
        model: { provider: 'provider', id: 'model' },
        sessionManager: { kind: 'persistent' },
        executionHost: 'ssh'
      },
      context,
      request('session.create')
    )) as { sessionId: string }

    assert.equal(calls[0]?.method, 'session.create')
    assert.equal(calls[0]?.params.executionHost, 'ssh')

    await handler(adapter.handlers, 'session.fork')(
      {},
      context,
      request('session.fork', created.sessionId)
    )
    assert.equal(calls[1]?.method, 'session.fork')
    assert.equal((calls[1]?.params.create as Record<string, unknown>)?.executionHost, 'ssh')
  } finally {
    await adapter.closeAll()
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('session.open skips resources.reload while a background agent run is active', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-kernel-open-busy-agent-'))
  const cwd = join(root, 'project')
  const agentDir = join(root, 'agent')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(cwd)
  const workerCalls: Array<{ method: string; params: unknown }> = []
  let activeAgentRun = true
  const adapter = createWorkerKernelAdapter({
    agentDir,
    processStartedAt: 'darwin:test-process',
    acquireSessionLockGuard: acquireTestGuard,
    callWorker: async (method, params, services) => {
      workerCalls.push({ method, params })
      if (method === 'agentRun.start') {
        const input = params as {
          sessionId: string
          requestId: string
          agent?: string
          task: string
        }
        const admission = services!.agentRuns!.admission(input.sessionId)
        const runId = admission.nextRunId?.() ?? 'run_1'
        await admission.accept(runId, {
          requestId: input.requestId,
          agent: input.agent ?? 'Specialist',
          task: input.task,
          runner: async () => ({ text: '', toolCalls: 0 }),
          background: true,
          origin: 'tool'
        })
        await admission.started(runId, {
          id: runId,
          agent: input.agent ?? 'Specialist',
          task: input.task,
          state: 'running',
          startedAt: Date.now(),
          toolCalls: 0,
          background: true
        })
        return { runId, agent: input.agent ?? 'Specialist' }
      }
      if (method === 'agentRuns.list') {
        return activeAgentRun
          ? [
              {
                id: 'run_1',
                agent: 'Specialist',
                task: 'work in background',
                state: 'running',
                startedAt: Date.now(),
                toolCalls: 0,
                background: true
              }
            ]
          : []
      }
      if (method === 'agentRuns.wait') {
        return {
          run: {
            id: 'run_1',
            agent: 'Specialist',
            task: 'work in background',
            state: activeAgentRun ? 'running' : 'done',
            startedAt: Date.now(),
            ...(activeAgentRun ? {} : { completedAt: Date.now() }),
            toolCalls: 0,
            background: true
          },
          timedOut: false
        }
      }
      return undefined
    }
  })
  try {
    const created = (await handler(adapter.handlers, 'session.create')(
      {
        cwd,
        model: { provider: 'provider', id: 'model' },
        sessionManager: { kind: 'persistent' },
        resourceVersion: 'a'.repeat(64)
      },
      context,
      request('session.create')
    )) as { sessionId: string }

    await handler(adapter.handlers, 'agentRuns.start')(
      {
        agent: 'Specialist',
        task: 'work in background',
        requestId: '11111111-1111-4111-8111-111111111111'
      },
      context,
      request('agentRuns.start', created.sessionId)
    )

    await handler(adapter.handlers, 'session.open')(
      {
        sessionId: created.sessionId,
        resources: { resourceVersion: 'b'.repeat(64) }
      },
      context,
      request('session.open', created.sessionId)
    )

    assert.equal(
      workerCalls.some((call) => call.method === 'resources.reload'),
      false,
      'session.open must not reload resources while an agent run is active'
    )

    // Once the background agent run settles, the next reopen refreshes resources.
    activeAgentRun = false
    await handler(adapter.handlers, 'agentRuns.wait')(
      { runId: 'run_1' },
      context,
      request('agentRuns.wait', created.sessionId)
    )
    await handler(adapter.handlers, 'session.open')(
      {
        sessionId: created.sessionId,
        resources: { resourceVersion: 'b'.repeat(64) }
      },
      context,
      request('session.open', created.sessionId)
    )
    assert.equal(
      workerCalls.filter((call) => call.method === 'resources.reload').length,
      1,
      'session.open reloads resources once the background agent run is no longer active'
    )
  } finally {
    await adapter.closeAll()
    rmSync(root, { recursive: true, force: true })
  }
})
