import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createAutoWorkModeExtension,
  createMainSessionExtensions,
  type PhiExtensionConfig,
  type PhiExtensionHost
} from '../src/main/agent/engine/phi-extension'
import {
  enterPlanReviewMode,
  type PlanReviewSession,
  type PlanStepsToolResult
} from '../src/main/agent/plan/plan-review-mode'

type TestSession = PlanReviewSession & {
  activeTools: string[]
  stepsHandler: ((input: unknown) => Promise<PlanStepsToolResult>) | null
}

function session(): TestSession {
  let state: ReturnType<PlanReviewSession['getPlanModeState']>
  return {
    activeTools: ['read', 'glob', 'grep', 'bash', 'write', 'edit', 'todo', 'enter_plan_mode'],
    stepsHandler: null,
    getPlanModeState: () => state,
    setPlanModeState: (next) => {
      state = next
    },
    getActiveToolNames() {
      return [...this.activeTools]
    },
    hasBuiltInTool: (name) => name === 'write',
    async setActiveToolsByName(names) {
      this.activeTools = [...names]
    },
    setPlanProposalHandler: () => undefined,
    setPlanReferencePath: () => undefined
  }
}

function baseHost(overrides: Partial<PhiExtensionHost> = {}): PhiExtensionHost {
  return {
    nextActionSuggestionsEnabled: async () => false,
    planModeActive: () => false,
    planExecuteModeActive: () => false,
    proposePlanSteps: async () => ({ content: [] }),
    requestToolApproval: async () => undefined,
    browserApprovalInput: (_id, input) => input,
    markBrowserTextDenied: () => undefined,
    fallbackReadiness: () => ({ allowed: true, failures: 0 }),
    environmentBinding: () => undefined,
    hostEnvironment: () => ({}),
    ...overrides
  }
}

async function registeredAutoTool(
  host: PhiExtensionHost,
  siblingTool?: string,
  // Cursor runs tools while the response streams, before `assistant_message`.
  executedBeforeResponse = false
): Promise<Record<string, unknown>> {
  let tool: Record<string, unknown> | undefined
  let assistantMessage: ((event: Record<string, unknown>) => unknown) | undefined
  await createAutoWorkModeExtension(host)({
    on: (event: string, handler: (event: Record<string, unknown>) => unknown) => {
      if (event === 'assistant_message') assistantMessage = handler
    },
    registerTool: (definition: Record<string, unknown>) => {
      tool = definition
    }
  } as never)
  assert.ok(tool)
  assert.ok(assistantMessage)
  if (executedBeforeResponse) return tool
  await assistantMessage({
    message: {
      content: [
        { type: 'toolCall', id: 'call-1', name: 'enter_plan_mode', arguments: {} },
        ...(siblingTool
          ? [{ type: 'toolCall', id: 'call-2', name: siblingTool, arguments: {} }]
          : [])
      ]
    }
  })
  return tool
}

async function enterFromTool(execute: boolean): Promise<{
  activeTools: string[]
  state: ReturnType<PlanReviewSession['getPlanModeState']>
  selected: Array<{ execute: boolean; reason: string }>
  result: Record<string, unknown>
}> {
  const current = session()
  const selected: Array<{ execute: boolean; reason: string }> = []
  const host = baseHost({
    planModeActive: () => current.getPlanModeState()?.enabled === true,
    enterAutoPlanMode: async (input) => {
      await enterPlanReviewMode(
        current,
        async () => ({ title: 'plan', content: '# Plan', planFilePath: 'local://PLAN.md' }),
        async () => ({ decision: 'approve' }),
        {
          execute: input.execute,
          reviewSteps: async () => ({ ok: false, errors: ['not submitted'] }),
          setProposalHandler: (handler) => {
            current.stepsHandler = handler
          }
        }
      )
      selected.push(input)
    }
  })
  const tool = await registeredAutoTool(host)
  const run = tool.execute as (id: string, input: unknown) => Promise<Record<string, unknown>>
  const result = await run('call-1', { execute, reason: '任务范围较大' })
  return { activeTools: current.activeTools, state: current.getPlanModeState(), selected, result }
}

test('enter_plan_mode switches the current turn to plan review and records its reason', async () => {
  const result = await enterFromTool(false)
  assert.deepEqual(result.activeTools, [
    'read',
    'glob',
    'grep',
    'write',
    'edit',
    'todo',
    'check_environment'
  ])
  assert.equal(result.state?.execute, undefined)
  assert.deepEqual(result.selected, [{ execute: false, reason: '任务范围较大' }])
  assert.match(JSON.stringify(result.result), /through propose/)
})

test('automatic plan execution activates propose_plan_steps in the next model call', async () => {
  const result = await enterFromTool(true)
  assert.deepEqual(result.activeTools, [
    'read',
    'glob',
    'grep',
    'write',
    'edit',
    'todo',
    'propose_plan_steps',
    'check_environment'
  ])
  assert.equal(result.state?.execute, true)
  assert.match(JSON.stringify(result.result), /propose_plan_steps/)
})

test('enter_plan_mode is mounted only for automatic main sessions', async () => {
  const config = (workMode: PhiExtensionConfig['workMode']): PhiExtensionConfig => ({
    cwd: '/work',
    agentDir: '/agent',
    projectBound: false,
    enableToolApproval: false,
    sessionId: 'session-1',
    useBrowserTextVault: false,
    workMode,
    phiAgents: []
  })
  const registered = async (workMode: PhiExtensionConfig['workMode']): Promise<string[]> => {
    const names: string[] = []
    const pi = {
      on: () => undefined,
      getAllTools: () => [],
      registerTool: (definition: { name: string }) => names.push(definition.name)
    }
    for (const factory of createMainSessionExtensions(config(workMode), baseHost())) {
      await factory(pi as never)
    }
    return names
  }
  assert.deepEqual(await registered('auto'), ['enter_plan_mode'])
  for (const mode of ['direct', 'plan', 'plan_execute'] as const) {
    assert.deepEqual(await registered(mode), [])
  }
})

test('enter_plan_mode rejects re-entry and overlong reasons', async () => {
  const tool = await registeredAutoTool(baseHost({ planModeActive: () => true }))
  const run = tool.execute as (id: string, input: unknown) => Promise<Record<string, unknown>>
  assert.equal((await run('call-1', { execute: false, reason: 'again' })).isError, true)
  const available = await registeredAutoTool(baseHost({ enterAutoPlanMode: async () => undefined }))
  const execute = available.execute as (
    id: string,
    input: unknown
  ) => Promise<Record<string, unknown>>
  assert.equal((await execute('call-1', { execute: false, reason: 'x'.repeat(201) })).isError, true)
})

test('enter_plan_mode cannot activate when the assistant batches a sibling tool call', async () => {
  let entered = false
  const tool = await registeredAutoTool(
    baseHost({
      enterAutoPlanMode: async () => {
        entered = true
      }
    }),
    'write'
  )
  const execute = tool.execute as (id: string, input: unknown) => Promise<Record<string, unknown>>
  const result = await execute('call-1', { execute: true, reason: 'large task' })
  assert.equal(result.isError, true)
  assert.match(JSON.stringify(result), /only tool call/)
  assert.equal(entered, false)
})

test('enter_plan_mode activates when the tool runs before its response is finalized', async () => {
  const selected: Array<{ execute: boolean; reason: string }> = []
  const tool = await registeredAutoTool(
    baseHost({
      enterAutoPlanMode: async (input) => {
        selected.push(input)
      }
    }),
    undefined,
    true
  )
  const execute = tool.execute as (id: string, input: unknown) => Promise<Record<string, unknown>>
  const result = await execute('call-1', { execute: false, reason: 'large task' })
  assert.notEqual(result.isError, true)
  assert.deepEqual(selected, [{ execute: false, reason: 'large task' }])
})

test('auto-triggered plan_execute deterministically exits to direct execution on a 1-step proposal', async () => {
  const current = session()
  let reviewCalls = 0
  await enterPlanReviewMode(
    current,
    async () => ({ title: 'plan', content: '# Plan', planFilePath: 'local://PLAN.md' }),
    async () => ({ decision: 'approve' }),
    {
      execute: true,
      autoTriggered: true,
      reviewSteps: async () => {
        reviewCalls += 1
        return { ok: false, errors: ['should not be called'] }
      },
      setProposalHandler: (handler) => {
        current.stepsHandler = handler
      }
    }
  )
  assert.equal(current.getPlanModeState()?.enabled, true)
  assert.equal(current.activeTools.includes('bash'), false)
  assert.ok(current.stepsHandler)

  const result = await current.stepsHandler({
    version: 2,
    goal: 'Single script task',
    steps: [{ id: 's1', title: 'Run analysis' }]
  })

  assert.equal(reviewCalls, 0)
  assert.equal(result.isError, undefined)
  assert.equal(result.details?.decision, 'direct')
  assert.equal(current.getPlanModeState(), undefined)
  assert.equal(current.activeTools.includes('bash'), true)
  assert.equal(current.stepsHandler, null)
})

test('auto-triggered plan_execute treats 1 substantive step + 1 ScientificAudit step as single-step and exits', async () => {
  const current = session()
  let reviewCalls = 0
  await enterPlanReviewMode(
    current,
    async () => ({ title: 'plan', content: '# Plan', planFilePath: 'local://PLAN.md' }),
    async () => ({ decision: 'approve' }),
    {
      execute: true,
      autoTriggered: true,
      reviewSteps: async () => {
        reviewCalls += 1
        return { ok: false, errors: ['should not be called'] }
      },
      setProposalHandler: (handler) => {
        current.stepsHandler = handler
      }
    }
  )
  const result = await current.stepsHandler!({
    version: 2,
    goal: 'Single script with audit',
    steps: [
      { id: 's1', title: 'Run analysis' },
      { id: 'audit', title: 'Audit', agent: 'ScientificAudit' }
    ]
  })
  assert.equal(reviewCalls, 0)
  assert.equal(result.details?.decision, 'direct')
  assert.equal(current.getPlanModeState(), undefined)
  assert.equal(current.activeTools.includes('bash'), true)
})

test('auto-triggered plan_execute proceeds to review for 2+ substantive steps, and explicit plan_execute still allows 1 step', async () => {
  const autoSession = session()
  let autoReviews = 0
  await enterPlanReviewMode(
    autoSession,
    async () => ({ title: 'plan', content: '# Plan', planFilePath: 'local://PLAN.md' }),
    async () => ({ decision: 'approve' }),
    {
      execute: true,
      autoTriggered: true,
      reviewSteps: async () => {
        autoReviews += 1
        return { ok: false, errors: ['validated'] }
      },
      setProposalHandler: (handler) => {
        autoSession.stepsHandler = handler
      }
    }
  )
  await autoSession.stepsHandler!({
    version: 2,
    goal: 'Two-stage pipeline',
    steps: [
      { id: 's1', title: 'Stage 1' },
      { id: 's2', title: 'Stage 2' }
    ]
  })
  assert.equal(autoReviews, 1)

  const explicitSession = session()
  let explicitReviews = 0
  await enterPlanReviewMode(
    explicitSession,
    async () => ({ title: 'plan', content: '# Plan', planFilePath: 'local://PLAN.md' }),
    async () => ({ decision: 'approve' }),
    {
      execute: true,
      reviewSteps: async () => {
        explicitReviews += 1
        return { ok: false, errors: ['validated'] }
      },
      setProposalHandler: (handler) => {
        explicitSession.stepsHandler = handler
      }
    }
  )
  await explicitSession.stepsHandler!({
    version: 2,
    goal: 'Explicit 1-step plan',
    steps: [{ id: 's1', title: 'Single step' }]
  })
  assert.equal(explicitReviews, 1)
})

test('auto one-step direct exit does not bypass obsolete proposal contract rejection', async () => {
  const current = session()
  let reviews = 0
  await enterPlanReviewMode(
    current,
    async () => ({ title: 'plan', content: '# Plan', planFilePath: 'local://PLAN.md' }),
    async () => ({ decision: 'approve' }),
    {
      execute: true,
      autoTriggered: true,
      reviewSteps: async () => {
        reviews++
        return { ok: false, errors: ['obsolete plan contract'] }
      },
      setProposalHandler: (handler) => {
        current.stepsHandler = handler
      }
    }
  )
  const step = { id: 's1', title: 'Run analysis' }
  for (const proposal of [
    { version: 1, goal: 'Single', steps: [step] },
    { version: 2, goal: 'Single', steps: [{ ...step, access: 'read' }] },
    { version: 2, goal: 'Single', steps: [{ ...step, capabilities: ['read'] }] }
  ]) {
    const result = await current.stepsHandler!(proposal)
    assert.equal(result.isError, true)
    assert.equal(current.getPlanModeState()?.enabled, true)
    assert.equal(current.activeTools.includes('bash'), false)
  }
  assert.equal(reviews, 3)
})
