import assert from 'node:assert/strict'
import * as nodeModule from 'node:module'
import test from 'node:test'

const electronMockUrl = 'phi-test:plan-step-permission-isolation-electron'
if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron') return { url: electronMockUrl, shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url !== electronMockUrl) return nextLoad(url, context)
      return {
        format: 'module',
        shortCircuit: true,
        source:
          'export const BrowserWindow = { getFocusedWindow: () => null, getAllWindows: () => [], fromWebContents: () => null }; export const shell = { openExternal: async () => undefined };'
      }
    }
  })
}

import { planModeRequest } from '../src/main/agent/plan/work-mode-control'
import {
  createSpecialistExtensions,
  type PhiExtensionConfig,
  type PhiExtensionHost
} from '../src/main/agent/engine/phi-extension'
import { getPhiEngine } from '../src/main/agent/engine/in-process-engine'

const hasBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
const promptRunExecutionModule = !hasBun
  ? await import('../src/main/agent/session/prompt-run-execution')
  : undefined
const sessionRuntimeModule = hasBun
  ? await import('../src/main/agent/engine/in-process/session-runtime')
  : undefined
const sessionStateModule = hasBun
  ? await import('../src/main/agent/engine/in-process/state')
  : undefined

type ToolCallHook = (event: {
  toolCallId: string
  toolName: string
  input: Record<string, unknown>
}) =>
  | Promise<{ block?: boolean; reason?: string } | undefined>
  | { block?: boolean; reason?: string }
  | undefined

function collectToolCallHooks(
  factories: ReturnType<typeof createSpecialistExtensions>
): ToolCallHook[] {
  const hooks: ToolCallHook[] = []
  const pi = {
    on(event: string, handler: unknown) {
      if (event === 'tool_call') hooks.push(handler as ToolCallHook)
    },
    registerTool: () => undefined
  }
  for (const factory of factories) {
    factory(pi as never)
  }
  return hooks
}

async function runToolCall(
  hooks: readonly ToolCallHook[],
  toolName: string,
  input: Record<string, unknown>
): Promise<{ block?: boolean; reason?: string } | undefined> {
  for (const hook of hooks) {
    const result = await hook({ toolCallId: `tc-${toolName}`, toolName, input })
    if (result?.block) return result
  }
  return undefined
}

function makeExtensionHost(overrides: Partial<PhiExtensionHost> = {}): PhiExtensionHost {
  return {
    requestToolApproval: async () => undefined,
    planModeActive: () => false,
    planExecuteModeActive: () => false,
    ...overrides
  } as unknown as PhiExtensionHost
}

test('planModeRequest suppresses plan-mode entry for automatic wake-ups and unfinished plans', () => {
  assert.deepEqual(planModeRequest('s1', 'plan_execute'), { sessionId: 's1', execute: true })
  assert.deepEqual(planModeRequest('s1', 'plan'), { sessionId: 's1' })
  assert.equal(planModeRequest('s1', 'direct'), undefined)
  assert.equal(planModeRequest('s1', 'auto'), undefined)

  // Automatic wake-ups (e.g. research_plan_paused diagnosis) must never re-enter plan review.
  assert.equal(planModeRequest('s1', 'plan_execute', { automatic: true }), undefined)
  assert.equal(planModeRequest('s1', 'plan', { automatic: true }), undefined)

  // User turns while an approved plan is still running/paused stay in activePlanReadOnly.
  assert.equal(planModeRequest('s1', 'plan_execute', { hasUnfinishedPlan: true }), undefined)
  assert.equal(planModeRequest('s1', 'plan', { hasUnfinishedPlan: true }), undefined)
})

test('PlanStep specialist extensions with skipPlanReviewGuard never block bash/write even if parent is in plan mode', async () => {
  const config: PhiExtensionConfig = {
    cwd: '/tmp/phi-plan-step-test',
    agentDir: '/tmp/phi-agent-dir',
    projectBound: false,
    enableToolApproval: false,
    sessionId: 'sess-plan-step',
    agentRunId: 'run-step-2-retry',
    useBrowserTextVault: false,
    phiAgents: []
  }

  // Approved PlanStep: skipPlanReviewGuard=true (matches subagents.ts production wiring)
  const planStepHooks = collectToolCallHooks(
    createSpecialistExtensions(config, makeExtensionHost({ planModeActive: () => true }), {
      skipPlanReviewGuard: true
    })
  )
  assert.equal(
    await runToolCall(planStepHooks, 'bash', { command: 'python scripts/qc.py' }),
    undefined
  )
  assert.equal(
    await runToolCall(planStepHooks, 'write', {
      path: 'results/qc_metrics.csv',
      content: 'a,b\n1,2\n'
    }),
    undefined
  )

  // Non-PlanStep specialist without skipPlanReviewGuard remains fail-closed when locked at start.
  const specialistHooks = collectToolCallHooks(
    createSpecialistExtensions(config, makeExtensionHost({ planModeActive: () => true }))
  )
  const blocked = await runToolCall(specialistHooks, 'bash', { command: 'echo hi' })
  assert.equal(blocked?.block, true)
  assert.match(blocked?.reason ?? '', /计划评审前只能读取工作区/)
})

test(
  'enterSessionPlanMode rejects non-replan entry while an unfinished plan exists, but allows explicit replan',
  { skip: !hasBun },
  async () => {
    const { enterSessionPlanMode } = sessionRuntimeModule!
    const { sessions } = sessionStateModule!
    const sessionId = 'test-unfinished-plan-guard'
    let planModeState: { enabled?: boolean; replanRequestId?: string } | undefined
    let activeTools = ['read', 'write', 'edit', 'bash']

    const fakeSession = {
      isStreaming: false,
      getPlanModeState: () => planModeState,
      setPlanModeState: (next: { enabled?: boolean; replanRequestId?: string } | undefined) => {
        planModeState = next
      },
      getActiveToolNames: () => activeTools,
      hasBuiltInTool: (name: string) => name === 'write',
      setActiveToolsByName: async (names: string[]) => {
        activeTools = [...names]
      },
      setPlanProposalHandler: () => {},
      setPlanReferencePath: () => {},
      sessionManager: {
        getArtifactsDir: () => '/tmp/phi-artifacts',
        getSessionId: () => sessionId,
        getCwd: () => '/tmp/phi-cwd'
      }
    }

    sessions.set(sessionId, {
      result: { session: fakeSession } as never,
      agentDir: '/tmp/phi-agent-dir',
      kernelPlanRuntime: {
        approved: async () => ({}) as never,
        cancelled: () => {},
        hasUnfinishedPlan: () => true,
        hasActiveWork: () => true
      }
    })

    try {
      // Non-replan entry during an active/paused plan must be rejected without mutating planModeState.
      await assert.rejects(
        () => enterSessionPlanMode({ sessionId, execute: true }),
        /active or paused plan already exists/i
      )
      assert.equal(planModeState, undefined)

      // Explicit replan with replanRequestId is still permitted.
      const result = await enterSessionPlanMode({
        sessionId,
        execute: true,
        replanRequestId: 'replan-1'
      })
      assert.deepEqual(result, { enabled: true })
      const nextState = fakeSession.getPlanModeState()
      assert.equal(nextState?.enabled, true)
      assert.equal(nextState?.replanRequestId, 'replan-1')
    } finally {
      sessions.delete(sessionId)
    }
  }
)

test(
  'executePromptRun skips enterPlanMode on automatic wake-ups and unfinished plans, but enters for fresh plan_execute turns',
  { skip: hasBun },
  async () => {
    const { executePromptRun } = promptRunExecutionModule!
    const enteredCalls: Array<{ sessionId: string; execute?: boolean }> = []
    const engine = getPhiEngine()
    const originalEnterPlanMode = engine.sessions.enterPlanMode
    engine.sessions.enterPlanMode = async (params) => {
      enteredCalls.push(params)
      return { enabled: true }
    }

    const runPrompt = async (options: {
      automatic?: boolean
      hasUnfinishedPlan: boolean
    }): Promise<void> => {
      const controller = new AbortController()
      let prompted = false
      const fakeSession = {
        runtimeSessionId: 'rt-plan-1',
        model: { provider: 'openai', id: 'gpt-4o', name: 'GPT-4o', supportsImages: true },
        messages: [],
        getContextUsage: () => undefined,
        prompt: async () => {
          prompted = true
        }
      }
      await executePromptRun(
        {
          input: {
            ...(options.automatic ? { automatic: true } : {})
          },
          normalizedText: options.automatic ? '<phi_research_plan_paused>...' : 'Run analysis',
          runSessionKey: 'phi:sess-1',
          runLifecycle: { isCurrentGeneration: () => true },
          runSnapshot: { path: undefined, cwd: '/tmp/proj', permissionMode: 'auto' },
          automaticModelSelection: false,
          phiSessionId: 'sess-1',
          stableSessionPath: 'phi://sess-1',
          runId: 'run-1',
          workMode: 'plan_execute',
          promptRun: {
            runId: 'run-1',
            generation: 1,
            sessionGeneration: 1,
            cancelled: false
          }
        },
        {
          lifecycle: { getPromptGeneration: () => 1 },
          session: {
            getAgentSession: async () => ({ session: fakeSession as never }),
            applyNextRunConfiguration: async () => {},
            abortSession: async () => {},
            abortSessionWithoutCancellingApprovals: async () => {},
            linkRuntimeSessionPath: () => {},
            recordMaterialization: () => {},
            hasUnfinishedPlan: async () => options.hasUnfinishedPlan
          },
          models: { selectableRuntimeModels: () => [] },
          timeline: {
            broadcastSessionTimelineEvent: () => {},
            logUnexpectedError: () => {}
          }
        },
        controller.signal,
        () => {}
      )
      assert.equal(prompted, true)
    }

    try {
      // 1. Automatic pause-diagnosis wake-up must NOT call enterPlanMode.
      await runPrompt({ automatic: true, hasUnfinishedPlan: true })
      assert.equal(enteredCalls.length, 0)

      // 2. Automatic continuation even after plan finished must NOT call enterPlanMode.
      await runPrompt({ automatic: true, hasUnfinishedPlan: false })
      assert.equal(enteredCalls.length, 0)

      // 3. Regular user message while plan is unfinished must NOT call enterPlanMode.
      await runPrompt({ automatic: false, hasUnfinishedPlan: true })
      assert.equal(enteredCalls.length, 0)

      // 4. Fresh user turn with no unfinished plan MUST call enterPlanMode.
      await runPrompt({ automatic: false, hasUnfinishedPlan: false })
      assert.deepEqual(enteredCalls, [{ sessionId: 'rt-plan-1', execute: true }])
    } finally {
      engine.sessions.enterPlanMode = originalEnterPlanMode
    }
  }
)
