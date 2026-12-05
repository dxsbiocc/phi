import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import type { AgentRunResult } from '../src/main/agent/agents/runner'
import { environmentRequestQuestion } from '../src/main/agent/content/env-request'
import {
  PLAN_ACTION_ERROR_MESSAGES,
  makeProtocolError,
  normalizeHandlerError,
  planActionProtocolError
} from '../src/kernel/protocol/errors'
import { createPlanAgentHandlers } from '../src/kernel/worker/plan-agent-handlers'
import { createWorkerKernelAdapter } from '../src/kernel/worker'
import type { KernelCallContext, KernelMethodHandler } from '../src/kernel/protocol'
import type {
  JsonValue,
  KernelRequestFrame,
  ModelAccessConfigureParams
} from '../src/shared/kernel-protocol'
import {
  kernelErrorPresentation,
  localizeKernelError
} from '../src/renderer/src/features/chat/lib/kernelErrorCopy'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

const BUN_CHILD_TEST_ENV = 'PHI_KERNEL_PLAN_RELIABILITY_BUN_TEST'
const bunRuntime = 'Bun' in globalThis
const selectedBunTest = bunRuntime ? process.env[BUN_CHILD_TEST_ENV] : undefined

function bunIt(name: string, body: (context: TestContext) => void | Promise<void>): void {
  if (bunRuntime) {
    if (!selectedBunTest || selectedBunTest === name) test(name, body)
    return
  }
  test(name, () => {
    execFileSync(
      resolveBunExecutable(),
      ['test', '--timeout', '60000', fileURLToPath(import.meta.url), '--test-name-pattern', name],
      {
        cwd: resolve('.'),
        env: { ...process.env, [BUN_CHILD_TEST_ENV]: name },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
  })
}

const modelAccessModule = bunRuntime ? await import('../src/kernel/model-access') : undefined
const sessionRuntimeModule = bunRuntime
  ? await import('../src/main/agent/engine/in-process/session-runtime')
  : undefined
const sessionStateModule = bunRuntime
  ? await import('../src/main/agent/engine/in-process/state')
  : undefined

bunIt('failed chat abort retains Plan children until the last terminal receipt', async () => {
  const { KernelPlanCoordinator } = await import('../src/kernel/plans/coordinator')
  const { KernelAgentRunCoordinator } = await import('../src/kernel/agent-runs/coordinator')
  const { AgentRunRegistry } = await import('../src/main/agent/agents/registry')
  const planCoordinators: InstanceType<typeof KernelPlanCoordinator>[] = []
  const agentCoordinators: InstanceType<typeof KernelAgentRunCoordinator>[] = []
  const openPlans = KernelPlanCoordinator.prototype.openSession
  const openAgents = KernelAgentRunCoordinator.prototype.openSession
  KernelPlanCoordinator.prototype.openSession = function (...args) {
    planCoordinators.push(this)
    return openPlans.apply(this, args)
  }
  KernelAgentRunCoordinator.prototype.openSession = function (...args) {
    agentCoordinators.push(this)
    return openAgents.apply(this, args)
  }
  const root = mkdtempSync(join(tmpdir(), 'phi-chat-abort-fence-'))
  const cwd = join(root, 'project')
  mkdirSync(cwd)
  let registry: InstanceType<typeof AgentRunRegistry>
  const results = new Map<string, PromiseWithResolvers<AgentRunResult>>()
  const adapter = createWorkerKernelAdapter({
    agentDir: join(root, 'agent'),
    acquireSessionLockGuard: () => ({ acquired: true, release: () => undefined }),
    callWorker: async (method, params) => {
      if (method === 'agentRuns.list') return registry.list()
      if (method === 'agentRun.stop') throw new Error('injected cancellation failure')
      if (method !== 'agentRun.start') return {}
      const input = params as { requestId: string; agent: string; task: string }
      const run = await registry.start({
        ...input,
        background: true,
        origin: 'host',
        runner: ({ runId }) => {
          assert.ok(runId)
          const result = Promise.withResolvers<AgentRunResult>()
          results.set(runId, result)
          return result.promise
        }
      })
      return { runId: run.id }
    }
  })
  const call = (method: string, params: JsonValue, sessionId?: string): unknown =>
    (adapter.handlers[method] as KernelMethodHandler)(params, context, request(method, sessionId))
  const spec = {
    version: 2 as const,
    goal: 'Check two independent read steps',
    steps: ['first', 'second'].map((id) => ({
      id,
      title: id,
      instructions: 'Read the fixture',
      acceptance: 'Read complete',
      dependsOn: [],
      agent: 'PlanInspect' as const
    }))
  }
  const result = { text: 'Fixture child has ended', toolCalls: 0 }
  try {
    const { sessionId } = (await call('session.create', {
      cwd,
      model: { provider: 'fixture', id: 'fixture' },
      sessionManager: { kind: 'memory' }
    })) as { sessionId: string }
    const [plans] = planCoordinators
    const [agentRuns] = agentCoordinators
    assert.ok(plans && agentRuns)
    registry = new AgentRunRegistry({ admission: agentRuns.admission(sessionId) })
    registry.subscribe(agentRuns.listener(sessionId))
    const plan = await plans.approved(sessionId, spec)
    const children = registry.list()
    assert.equal(children.length, 2)
    assert.ok(children.every((child) => child.state === 'running'))

    await assert.rejects(async () => call('session.abort', {}, sessionId), /injected cancellation/)
    const stopped = (await call('planRuns.stop', { runId: plan.id }, sessionId)) as {
      status: string
    }
    assert.equal(stopped.status, 'paused')
    await assert.rejects(plans.approved(sessionId, spec), /wait|reconcil/i)
    assert.equal(registry.list().length, 2)

    const stepIds = ['first', 'second']
    for (const [index, child] of children.entries()) {
      const stepId = stepIds.find((id) => plan.steps[id].agentRunId === child.id)
      assert.ok(stepId)
      const completion = results.get(child.id)
      assert.ok(completion)
      completion.resolve(result)
      const deadline = Date.now() + 2_000
      while ((await plans.get(sessionId, plan.id))?.steps[stepId].status !== 'cancelled') {
        assert.ok(Date.now() < deadline, 'terminal receipt did not settle the Plan child')
        await new Promise<void>((resolve) => setTimeout(resolve, 5))
      }
      if (index === 0) {
        assert.equal((await plans.get(sessionId, plan.id))?.status, 'paused')
        await assert.rejects(plans.approved(sessionId, spec), /wait|reconcil/i)
      }
    }
    assert.equal((await plans.get(sessionId, plan.id))?.status, 'stopped')
    assert.equal((await plans.approved(sessionId, spec)).status, 'running')
  } finally {
    for (const child of results.values()) child.resolve(result)
    await adapter.closeAll().catch(() => undefined)
    KernelPlanCoordinator.prototype.openSession = openPlans
    KernelAgentRunCoordinator.prototype.openSession = openAgents
    rmSync(root, { recursive: true, force: true })
  }
})

const context: KernelCallContext = {
  controllerGeneration: 1,
  connectionId: 'test',
  trusted: true
}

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

bunIt(
  'client proxy reconnect updates baseUrl on previously published Cursor and non-Cursor models',
  async (t) => {
    const { createClientProxyModelAccess } = modelAccessModule!
    const access = createClientProxyModelAccess()
    t.after(() => access.close())

    const proxyDescriptor = {
      provider: 'phi-reconnect-fixture',
      id: 'fixture-model',
      name: 'Fixture Model',
      reasoning: true,
      input: ['text'] as const,
      contextWindow: 32_000,
      maxTokens: 4_096
    }
    const cursorDescriptor = {
      provider: 'cursor',
      id: 'cursor-grok-4.6-fast',
      name: 'Grok 4.6 Fast',
      reasoning: true,
      input: ['text', 'image'] as const,
      contextWindow: 256_000,
      maxTokens: 64_000
    }
    const configFor = (port: number): ModelAccessConfigureParams => ({
      endpoint: `http://127.0.0.1:${port}/v1/pi/stream`,
      bearerToken: 'a'.repeat(43),
      models: [
        { ...proxyDescriptor, input: [...proxyDescriptor.input] },
        { ...cursorDescriptor, input: [...cursorDescriptor.input] }
      ],
      cursor: {
        baseUrl: `http://127.0.0.1:${port + 1}`,
        bearerToken: 'c'.repeat(43)
      }
    })

    access.controllerAttached()
    await access.configure(configFor(45001))
    const initialProxy = access.modelRegistry.find(proxyDescriptor.provider, proxyDescriptor.id)
    const initialCursor = access.modelRegistry.find('cursor', cursorDescriptor.id)
    assert.ok(initialProxy)
    assert.ok(initialCursor)
    assert.equal(initialProxy.baseUrl, 'http://127.0.0.1:45001')
    assert.equal(initialCursor.baseUrl, 'http://127.0.0.1:45002')

    // Simulate SSH tunnel reconnect with new loopback ports.
    access.controllerDetached()
    access.controllerAttached()
    await access.configure(configFor(45101))

    assert.equal(initialProxy.baseUrl, 'http://127.0.0.1:45101')
    assert.equal(
      initialCursor.baseUrl,
      'http://127.0.0.1:45102',
      'previously published Cursor model reference must follow the reconnected tunnel port'
    )
    assert.equal(
      access.modelRegistry.find('cursor', cursorDescriptor.id)?.baseUrl,
      'http://127.0.0.1:45102'
    )
  }
)

bunIt(
  'abortSession immediately stops active prompt and agentRuns and resolves within bounded timeout',
  async () => {
    const { abortSession } = sessionRuntimeModule!
    const { sessions } = sessionStateModule!

    const sessionId = 'hung-abort-session'
    const promptAbort = new AbortController()
    let stopAllCalls = 0
    let rejectLate!: (error: Error) => void
    let unhandledRejection: unknown
    const onUnhandled = (reason: unknown): void => {
      unhandledRejection = reason
    }
    process.on('unhandledRejection', onUnhandled)

    const hungAbort = new Promise<void>((_resolve, reject) => {
      rejectLate = reject
    })

    sessions.set(sessionId, {
      agentDir: tmpdir(),
      activePromptAbort: promptAbort,
      agentRuns: {
        stopAll() {
          stopAllCalls += 1
        }
      } as never,
      result: {
        session: {
          sessionFile: undefined,
          messages: [],
          thinkingLevel: 'high',
          model: { provider: 'fixture', id: 'fixture', name: 'fixture', input: ['text'] },
          sessionManager: { getCwd: () => '/tmp' },
          abort: () => hungAbort
        }
      } as never
    })

    try {
      const startedAt = Date.now()
      const state = await abortSession({ sessionId }, { abortTimeoutMs: 50 })
      const elapsedMs = Date.now() - startedAt

      assert.ok(state)
      assert.equal(promptAbort.signal.aborted, true, 'activePromptAbort must fire immediately')
      assert.equal(stopAllCalls, 1, 'agentRuns.stopAll must be triggered immediately')
      assert.ok(elapsedMs < 1_000, `abortSession should return promptly, took ${elapsedMs}ms`)

      // Trigger a late rejection after timeout and verify no unhandledRejection fires.
      rejectLate(new Error('late remote stream abort failure'))
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(unhandledRejection, undefined)
    } finally {
      process.off('unhandledRejection', onUnhandled)
      sessions.delete(sessionId)
    }
  }
)

if (!bunRuntime) {
  test('planActionProtocolError and normalizeHandlerError preserve safe plan action messages and redact unknown errors', () => {
    const cases: Array<{
      error: Error
      action?: 'enterPlan' | 'replan' | 'retryStep' | 'skipStep' | 'stop'
      code: 'SESSION_BUSY' | 'INVALID_PARAMS'
      reason: keyof typeof PLAN_ACTION_ERROR_MESSAGES
    }> = [
      {
        error: new Error(
          'Wait for the current conversation turn or plan review to finish before replanning.'
        ),
        action: 'replan',
        code: 'SESSION_BUSY',
        reason: 'conversation_streaming'
      },
      {
        error: new Error('The plan must be fully paused before replanning.'),
        action: 'replan',
        code: 'SESSION_BUSY',
        reason: 'plan_not_paused'
      },
      {
        error: new Error('A plan run operation is already in progress.'),
        action: 'replan',
        code: 'SESSION_BUSY',
        reason: 'operation_in_progress'
      },
      {
        error: new Error('A replan is in progress for this plan run.'),
        action: 'retryStep',
        code: 'SESSION_BUSY',
        reason: 'replan_in_progress'
      },
      {
        error: new Error('Plan replan limit has been reached.'),
        action: 'replan',
        code: 'INVALID_PARAMS',
        reason: 'replan_limit_reached'
      },
      {
        error: new Error('Plan replan mode is unavailable.'),
        action: 'replan',
        code: 'INVALID_PARAMS',
        reason: 'replan_unavailable'
      },
      {
        error: new Error('Plan run is already completed: run-123'),
        action: 'replan',
        code: 'INVALID_PARAMS',
        reason: 'plan_not_active'
      },
      {
        error: new Error('Plan step "step-1" cannot transition from done.'),
        action: 'retryStep',
        code: 'INVALID_PARAMS',
        reason: 'step_not_retryable'
      },
      {
        error: new Error('Plan step "step-1" cannot transition from done.'),
        action: 'skipStep',
        code: 'INVALID_PARAMS',
        reason: 'step_not_skippable'
      }
    ]

    for (const item of cases) {
      const converted = planActionProtocolError(item.error, item.action)
      assert.ok(converted, `expected conversion for ${item.reason}`)
      assert.equal(converted.code, item.code)
      assert.equal(converted.message, PLAN_ACTION_ERROR_MESSAGES[item.reason])
      assert.deepEqual(converted.detail, { reason: item.reason })

      const normalized = normalizeHandlerError(converted)
      assert.deepEqual(normalized, converted)
    }

    // Existing ProtocolErrors pass through unchanged.
    const existing = makeProtocolError('NOT_CONTROLLER', 'Not controller')
    assert.strictEqual(planActionProtocolError(existing), existing)

    // Unknown internal errors with sensitive paths stay unmapped (so KernelProtocolCore redacts to INTERNAL).
    assert.equal(
      planActionProtocolError(new Error('SQLITE_CANTOPEN: /Users/secret/private.db')),
      undefined
    )
    assert.deepEqual(
      normalizeHandlerError({
        code: 'INTERNAL',
        message: 'SQLITE_CANTOPEN: /Users/secret/private.db'
      }),
      {
        code: 'INTERNAL',
        message: 'The kernel method failed internally.'
      }
    )
  })

  test('plan-agent-handlers convert plan domain errors into structured protocol errors', async () => {
    const handlers = createPlanAgentHandlers({
      callWorker: async () => {
        throw new Error(
          'Wait for the current conversation turn or plan review to finish before replanning.'
        )
      },
      plans: {
        replan: async () => {
          throw new Error('The plan must be fully paused before replanning.')
        },
        retryStep: async () => {
          throw new Error('A step can retry only while paused.')
        },
        skipStep: async () => {
          throw new Error('Plan step "s1" cannot transition from done.')
        },
        stop: async () => {
          throw new Error('An unresolved launch cannot be stopped safely.')
        }
      } as never,
      agentRuns: {} as never,
      requireLoadedSession: () => undefined
    })

    await assert.rejects(
      async () =>
        (handlers['session.plan.enter'] as KernelMethodHandler)(
          { execute: true },
          context,
          request('session.plan.enter', 's1')
        ),
      (error: unknown) => {
        assert.deepEqual(error, {
          code: 'SESSION_BUSY',
          message: PLAN_ACTION_ERROR_MESSAGES.conversation_streaming,
          detail: { reason: 'conversation_streaming' }
        })
        return true
      }
    )

    await assert.rejects(
      async () =>
        (handlers['planRuns.replan'] as KernelMethodHandler)(
          { runId: 'r1' },
          context,
          request('planRuns.replan', 's1')
        ),
      (error: unknown) => {
        assert.deepEqual(error, {
          code: 'SESSION_BUSY',
          message: PLAN_ACTION_ERROR_MESSAGES.plan_not_paused,
          detail: { reason: 'plan_not_paused' }
        })
        return true
      }
    )

    await assert.rejects(
      async () =>
        (handlers['planRuns.retryStep'] as KernelMethodHandler)(
          { runId: 'r1', stepId: 'step-1' },
          context,
          request('planRuns.retryStep', 's1')
        ),
      (error: unknown) => {
        assert.deepEqual(error, {
          code: 'INVALID_PARAMS',
          message: PLAN_ACTION_ERROR_MESSAGES.step_not_retryable,
          detail: { reason: 'step_not_retryable' }
        })
        return true
      }
    )

    await assert.rejects(
      async () =>
        (handlers['planRuns.skipStep'] as KernelMethodHandler)(
          { runId: 'r1', stepId: 'step-1' },
          context,
          request('planRuns.skipStep', 's1')
        ),
      (error: unknown) => {
        assert.deepEqual(error, {
          code: 'INVALID_PARAMS',
          message: PLAN_ACTION_ERROR_MESSAGES.step_not_skippable,
          detail: { reason: 'step_not_skippable' }
        })
        return true
      }
    )
  })

  test('localizeKernelError preserves specific plan-action messages in English and Chinese', () => {
    const raw =
      "Error invoking remote method 'planRuns:replan': Error: [PHI_KERNEL:SESSION_BUSY] Wait for the current conversation turn or plan review to finish before replanning."

    setUiLanguage('en')
    const english = localizeKernelError(new Error(raw))
    assert.ok(english instanceof Error)
    assert.equal(
      english.message,
      'Wait for the current conversation turn or plan review to finish before replanning.'
    )
    assert.equal(
      kernelErrorPresentation(new Error(raw))?.message,
      'Wait for the current conversation turn or plan review to finish before replanning.'
    )

    setUiLanguage('zh-CN')
    const chinese = localizeKernelError(new Error(raw))
    assert.ok(chinese instanceof Error)
    assert.equal(chinese.message, '请等待当前对话轮次或计划审核完成后再重新规划。')

    const limitRaw = '[PHI_KERNEL:INVALID_PARAMS] Plan replan limit has been reached.'
    const limitChinese = localizeKernelError(new Error(limitRaw))
    assert.ok(limitChinese instanceof Error)
    assert.equal(limitChinese.message, '已达到计划重新规划次数上限。')

    setUiLanguage('en')
  })

  test('worker session.abort starts main session abort concurrently with plan step interruption', async () => {
    const root = mkdtempSync(join(tmpdir(), 'phi-kernel-abort-concurrent-'))
    const cwd = join(root, 'project')
    const agentDir = join(root, 'agent')
    mkdirSync(cwd)
    const calls: string[] = []
    const adapter = createWorkerKernelAdapter({
      agentDir,
      acquireSessionLockGuard: () => ({ acquired: true, release: () => undefined }),
      callWorker: async (method) => {
        calls.push(method)
        return undefined
      }
    })
    try {
      const created = (await (adapter.handlers['session.create'] as KernelMethodHandler)(
        {
          cwd,
          model: { provider: 'provider', id: 'model' },
          sessionManager: { kind: 'memory' }
        },
        context,
        request('session.create')
      )) as { sessionId: string }

      const result = await (adapter.handlers['session.abort'] as KernelMethodHandler)(
        {},
        context,
        request('session.abort', created.sessionId)
      )
      assert.deepEqual(result, { cancelled: true })
      assert.ok(calls.includes('session.abort'))
    } finally {
      await adapter.closeAll().catch(() => undefined)
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('environmentRequestQuestion clearly states derived isolated environment without mutating base', () => {
    const standard = environmentRequestQuestion({
      environment: 'phi:r@1',
      packages: ['r-deseq2', 'r-pheatmap'],
      reason: '差异表达分析'
    })
    assert.equal(
      standard,
      '基于 phi:r@1 创建隔离扩展环境（不修改基础环境），并安装 r-deseq2、r-pheatmap。原因：差异表达分析'
    )
    assert.doesNotMatch(standard, /^向环境 /u)

    const wsl = environmentRequestQuestion({
      environment: 'phi:python@1',
      packages: ['scanpy'],
      reason: 'single-cell clustering',
      runtime: 'wsl2',
      note: '仅当前项目生效'
    })
    assert.equal(
      wsl,
      '基于 phi:python@1（WSL2） 创建隔离扩展环境（不修改基础环境），并安装 scanpy。原因：single-cell clustering（仅当前项目生效）'
    )
  })
}

bunIt('Plan Stop cancels only the matched streaming draft and restores ordinary mode', async () => {
  assert.ok(sessionRuntimeModule && sessionStateModule)
  const { cancelSessionPlanMode } = sessionRuntimeModule
  const { sessions } = sessionStateModule
  const { enterPlanReviewMode } = await import('../src/main/agent/plan/plan-review-mode')
  type SessionEntry = Parameters<typeof sessions.set>[1]
  const runtimeId = 'streaming-replan-stop-fixture'
  let foregroundAborts = 0
  let backgroundAborts = 0
  const controller = new AbortController()
  type Mode = ReturnType<
    import('../src/main/agent/plan/plan-review-mode').PlanReviewSession['getPlanModeState']
  >
  let mode: Mode
  const session = {
    activeTools: ['read', 'bash'],
    isStreaming: true,
    getPlanModeState: () => mode,
    setPlanModeState: (next: Mode) => {
      mode = next
    },
    getActiveToolNames() {
      return this.activeTools
    },
    setActiveToolsByName: async (tools: string[]) => {
      session.activeTools = tools
    },
    hasBuiltInTool: (name: string) => name === 'write',
    setPlanProposalHandler: () => undefined,
    setPlanReferencePath: () => undefined,
    async abort() {
      foregroundAborts++
    }
  }
  const fullTools = [...session.activeTools]
  await enterPlanReviewMode(
    session,
    async () => ({ title: 'unused', content: 'unused', planFilePath: 'local://PLAN.md' }),
    async () => ({ decision: 'cancel' }),
    {
      execute: true,
      replanRequestId: 'replan-in-flight',
      reviewSteps: async () => ({ ok: false, errors: ['unused'] }),
      setProposalHandler: () => undefined
    }
  )
  sessions.set(runtimeId, {
    result: { session },
    activePromptAbort: controller,
    agentRuns: {
      stopAll() {
        backgroundAborts++
      }
    }
  } as unknown as SessionEntry)
  try {
    assert.equal(
      await cancelSessionPlanMode({
        sessionId: runtimeId,
        replanRequestId: 'other',
        stopDraft: true
      }),
      false
    )
    assert.equal(
      await cancelSessionPlanMode({ sessionId: runtimeId, replanRequestId: 'replan-in-flight' }),
      false
    )
    assert.equal(
      await cancelSessionPlanMode({
        sessionId: runtimeId,
        replanRequestId: 'replan-in-flight',
        stopDraft: true
      }),
      true
    )
    assert.equal(foregroundAborts, 1)
    assert.equal(backgroundAborts, 0)
    assert.equal(controller.signal.aborted, true)
    assert.equal(session.getPlanModeState(), undefined)
    assert.deepEqual(session.activeTools, fullTools)
  } finally {
    sessions.delete(runtimeId)
  }
})
