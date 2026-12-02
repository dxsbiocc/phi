import assert from 'node:assert/strict'
import test from 'node:test'

import type { PhiAgentDefinition } from '../src/main/agent/agents/definition'
import {
  AgentRunRegistry,
  type AgentRunOrigin,
  type AgentRunSnapshot
} from '../src/main/agent/agents/registry'
import {
  AgentCancelledError,
  type AgentRunRequest,
  type AgentRunResult
} from '../src/main/agent/agents/runner'
import { buildAgentRunTools } from '../src/main/agent/agents/run-tools'
import { buildAgentTool, type AgentRunner } from '../src/main/agent/agents/tool'
import { isPureReadOnlyScriptToolSchema } from '../src/main/agent/content/script-tools'
import { createPlanReviewToolGuardExtension } from '../src/main/agent/engine/phi-extension/extensions/plan-review'
import type { PhiExtensionHost } from '../src/main/agent/engine/phi-extension/host'
import {
  activePlanReadOnlyToolDecision,
  CORE_PLANNING_READ_ONLY_TOOLS,
  filterReadOnlyPlanningToolNames,
  isBlockedPlanningCustomTool,
  planModeToolDecision
} from '../src/main/agent/engine/phi-extension/lib/plan-mode'
import type { PhiTool, PhiToolContext, PhiToolResult } from '../src/main/agent/engine/types'

const TOOL_CONTEXT: PhiToolContext = {
  cwd: process.cwd(),
  recentUserImages: () => []
}

const ACTIVE_PLAN_READ_ONLY_REASON =
  '当前计划正在执行或等待处理，主对话处于只读模式（仅可查询进度、读取文件或讨论方案）。如需修改或执行新任务，请在计划面板操作或先停止计划。'

function specialistDefinition(name: string): PhiAgentDefinition {
  return {
    name,
    description: `${name} specialist`,
    tools: ['read'],
    skills: [],
    systemPrompt: `You are ${name}.`,
    source: 'phi',
    filePath: `/agents/${name}.md`,
    visibility: 'entry',
    warnings: []
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function controlledRunner(): {
  runner: AgentRunner
  started: AgentRunRequest[]
  steered: string[]
  finish: (index: number, text?: string) => void
} {
  const gates: Array<Deferred<AgentRunResult>> = []
  const started: AgentRunRequest[] = []
  const steered: string[] = []
  const runner: AgentRunner = async (request) => {
    const gate = deferred<AgentRunResult>()
    gates.push(gate)
    started.push(request)
    request.onControl?.({
      steer: async (message) => {
        steered.push(message)
      }
    })
    request.signal?.addEventListener('abort', () => gate.reject(new AgentCancelledError('Wrapper')))
    return gate.promise
  }
  return {
    runner,
    started,
    steered,
    finish: (index, text = 'report') => gates[index].resolve({ text, toolCalls: 1 })
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function launchRun(
  registry: AgentRunRegistry,
  runner: AgentRunner,
  options: { origin?: AgentRunOrigin; background?: boolean; task?: string } = {}
): { id: string; done: Promise<AgentRunSnapshot> } {
  return registry.launch({
    agent: 'Wrapper',
    task: options.task ?? 'run task',
    runner,
    background: options.background ?? true,
    ...(options.origin ? { origin: options.origin } : {})
  })
}

function runToolByName(registry: AgentRunRegistry, name: string): PhiTool {
  const found = buildAgentRunTools(registry).find((tool) => tool.name === name)
  assert.ok(found, `missing tool ${name}`)
  return found
}

function executeTool(
  tool: PhiTool,
  params: Record<string, unknown>
): Promise<PhiToolResult<unknown>> {
  return tool.execute('call-1', params, undefined, TOOL_CONTEXT)
}

function textOf(result: { content: unknown }): string {
  return (result.content as Array<{ text: string }>).map((part) => part.text).join('')
}

function fakeExtensionHost(overrides: Partial<PhiExtensionHost> = {}): PhiExtensionHost {
  return {
    nextActionSuggestionsEnabled: async () => false,
    planModeActive: () => false,
    planExecuteModeActive: () => false,
    proposePlanSteps: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    requestToolApproval: async () => undefined,
    browserApprovalInput: (_toolCallId, input) => input,
    markBrowserTextDenied: () => undefined,
    fallbackReadiness: () => ({ allowed: false, failures: 0 }),
    environmentBinding: () => undefined,
    hostEnvironment: () => ({}),
    ...overrides
  }
}

type ToolCallResult = { block?: boolean; reason?: string } | undefined
type ToolCallHandler = (event: { toolName: string; input: unknown }) => Promise<ToolCallResult>

function createToolCallHarness(
  extensionHost: PhiExtensionHost
): (toolName: string, input?: unknown) => Promise<ToolCallResult> {
  let toolCallHandler: ToolCallHandler | undefined
  const factory = createPlanReviewToolGuardExtension(extensionHost)
  const fakePi = {
    on(event: string, handler: unknown) {
      if (event === 'tool_call') {
        toolCallHandler = handler as typeof toolCallHandler
      }
    }
  }
  factory(fakePi as never)
  assert.ok(toolCallHandler, 'expected tool_call handler registration')
  return (toolName, input = {}) => toolCallHandler!({ toolName, input })
}

test('agent_status hides host-origin runs and never marks them reported', async () => {
  const registry = new AgentRunRegistry()
  const reportedIds: string[] = []
  registry.subscribe({
    onReported: (run) => reportedIds.push(run.id)
  })
  const hostDone = launchRun(registry, async () => ({ text: 'host secret', toolCalls: 1 }), {
    origin: 'host',
    task: 'plan step 1'
  })
  await hostDone.done

  const statusTool = runToolByName(registry, 'agent_status')
  const emptyList = await executeTool(statusTool, {})
  assert.equal(emptyList.isError, undefined)
  assert.match(textOf(emptyList), /No agent runs/i)
  assert.doesNotMatch(textOf(emptyList), new RegExp(hostDone.id))

  const hostLookup = await executeTool(statusTool, { id: hostDone.id })
  assert.equal(hostLookup.isError, true)
  assert.equal(textOf(hostLookup), `Unknown run: ${hostDone.id}.`)
  assert.equal(registry.get(hostDone.id)?.reported, undefined)
  assert.deepEqual(reportedIds, [])

  const toolDone = launchRun(registry, async () => ({ text: 'tool report', toolCalls: 1 }), {
    origin: 'tool',
    task: 'delegated work'
  })
  await toolDone.done

  const list = textOf(await executeTool(statusTool, {}))
  assert.match(list, new RegExp(toolDone.id))
  assert.doesNotMatch(list, new RegExp(hostDone.id))

  const toolLookup = await executeTool(statusTool, { id: toolDone.id })
  assert.equal(toolLookup.isError, undefined)
  assert.match(textOf(toolLookup), /tool report/)
  assert.deepEqual(reportedIds, [toolDone.id])
})

test('agent_wait rejects host-origin ids and skips host-origin runs when ids are omitted', async () => {
  const registry = new AgentRunRegistry()
  const hostControl = controlledRunner()
  const hostRun = launchRun(registry, hostControl.runner, { origin: 'host' })
  await tick()

  const waitTool = runToolByName(registry, 'agent_wait')

  const waitNoIds = await executeTool(waitTool, { timeout_seconds: 1 })
  assert.equal(waitNoIds.isError, undefined)
  assert.equal(textOf(waitNoIds), 'There are no unfinished agent runs to wait for.')

  const waitHostId = await executeTool(waitTool, { ids: [hostRun.id], timeout_seconds: 1 })
  assert.equal(waitHostId.isError, true)
  assert.equal(textOf(waitHostId), `Unknown run: ${hostRun.id}.`)

  const toolControl = controlledRunner()
  const toolRun = launchRun(registry, toolControl.runner, { origin: 'tool' })
  await tick()

  const mixedWait = await executeTool(waitTool, {
    ids: [toolRun.id, hostRun.id],
    timeout_seconds: 1
  })
  assert.equal(mixedWait.isError, true)
  assert.equal(textOf(mixedWait), `Unknown run: ${hostRun.id}.`)

  const waitingForAllToolRuns = executeTool(waitTool, { timeout_seconds: 2 })
  toolControl.finish(0, 'tool finished cleanly')
  const toolResult = await waitingForAllToolRuns
  assert.equal(toolResult.isError, undefined)
  assert.match(textOf(toolResult), /tool finished cleanly/)
  assert.doesNotMatch(textOf(toolResult), new RegExp(hostRun.id))
  assert.equal(registry.get(hostRun.id)?.state, 'running')

  hostControl.finish(0, 'host done')
  await hostRun.done
  assert.equal(registry.get(hostRun.id)?.reported, undefined)
})

test('agent_steer and agent_stop refuse host-origin runs without affecting them', async () => {
  const registry = new AgentRunRegistry()
  const hostControl = controlledRunner()
  const hostRun = launchRun(registry, hostControl.runner, { origin: 'host' })
  await tick()

  const steerTool = runToolByName(registry, 'agent_steer')
  const stopTool = runToolByName(registry, 'agent_stop')

  const steerResult = await executeTool(steerTool, { id: hostRun.id, message: 'hijack' })
  assert.equal(steerResult.isError, true)
  assert.equal(textOf(steerResult), `Unknown run: ${hostRun.id}.`)
  assert.deepEqual(hostControl.steered, [])

  const stopResult = await executeTool(stopTool, { id: hostRun.id })
  assert.equal(stopResult.isError, true)
  assert.equal(textOf(stopResult), `Unknown run: ${hostRun.id}.`)
  assert.equal(registry.get(hostRun.id)?.state, 'running')

  hostControl.finish(0, 'host completed intact')
  const finalSnapshot = await hostRun.done
  assert.equal(finalSnapshot.state, 'done')
  assert.equal(finalSnapshot.report, 'host completed intact')
})

test('plan mode excludes specialist delegation and run control tools from read-only custom tools', () => {
  const registry = new AgentRunRegistry()
  const agents = [specialistDefinition('Wrapper'), specialistDefinition('General')]
  const noopRunner: AgentRunner = async () => ({ text: 'ok', toolCalls: 0 })
  const pureReadTool: PhiTool = {
    name: 'metric_query',
    label: 'metric_query',
    description: 'Pure read query',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    site: 'runtime',
    approval: 'read',
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }] })
  }
  const writeTool: PhiTool = {
    name: 'dataset_write',
    label: 'dataset_write',
    description: 'Writes data',
    parameters: { type: 'object', properties: { value: { type: 'string' } } },
    site: 'runtime',
    approval: 'write',
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }] })
  }
  const customTools = [
    ...agents.map((agent) => buildAgentTool(agent, noopRunner, registry)),
    ...buildAgentRunTools(registry),
    pureReadTool,
    writeTool
  ]

  const readOnlyNames = filterReadOnlyPlanningToolNames(
    customTools,
    agents,
    isPureReadOnlyScriptToolSchema
  )
  assert.equal(readOnlyNames.has('agent_status'), true)
  assert.equal(readOnlyNames.has('metric_query'), true)
  for (const blocked of [
    'Wrapper',
    'General',
    'agent_wait',
    'agent_steer',
    'agent_stop',
    'dataset_write'
  ]) {
    assert.equal(readOnlyNames.has(blocked), false, `${blocked} must not be in readOnlyNames`)
  }

  // Dynamic specialist reload check
  agents.push(specialistDefinition('BioAgent'))
  assert.equal(isBlockedPlanningCustomTool('BioAgent', agents), true)
  assert.equal(isBlockedPlanningCustomTool('agent_status', agents), false)

  const isReadOnlyCustom = (name: string): boolean =>
    !isBlockedPlanningCustomTool(name, agents) && readOnlyNames.has(name)

  for (const allowed of ['read', 'glob', 'propose_plan_steps', 'agent_status', 'metric_query']) {
    assert.equal(planModeToolDecision(true, allowed, {}, true, isReadOnlyCustom).allowed, true)
  }
  for (const blocked of [
    'Wrapper',
    'General',
    'BioAgent',
    'agent_wait',
    'agent_steer',
    'agent_stop'
  ]) {
    assert.equal(planModeToolDecision(true, blocked, {}, true, isReadOnlyCustom).allowed, false)
  }
})

test('activePlanReadOnlyToolDecision enforces Strategy B read-only rules', () => {
  const isReadOnlyCustom = (name: string): boolean =>
    name === 'agent_status' || name === 'metric_query'

  assert.equal(activePlanReadOnlyToolDecision(false, 'bash', { command: 'ls' }).allowed, true)
  assert.equal(activePlanReadOnlyToolDecision(false, 'propose_plan_steps', {}).allowed, true)

  for (const toolName of CORE_PLANNING_READ_ONLY_TOOLS) {
    const decision = activePlanReadOnlyToolDecision(true, toolName, {}, isReadOnlyCustom)
    if (toolName === 'propose_plan_steps') {
      assert.equal(decision.allowed, false)
      assert.equal(decision.reason, ACTIVE_PLAN_READ_ONLY_REASON)
    } else {
      assert.equal(decision.allowed, true, `${toolName} should be allowed in active-plan read-only`)
    }
  }

  assert.equal(
    activePlanReadOnlyToolDecision(true, 'agent_status', {}, isReadOnlyCustom).allowed,
    true
  )
  assert.equal(
    activePlanReadOnlyToolDecision(true, 'metric_query', {}, isReadOnlyCustom).allowed,
    true
  )
  assert.equal(
    activePlanReadOnlyToolDecision(true, 'propose_plan_steps', {}, () => true).allowed,
    false
  )

  const blockedCalls: Array<[string, unknown]> = [
    ['write', { path: 'local://PLAN.md' }],
    ['write', { path: 'xd://propose' }],
    ['write', { path: 'src/app.ts' }],
    ['edit', { path: 'local://PLAN.md' }],
    ['bash', { command: 'echo hi' }],
    ['powershell', { command: 'dir' }],
    ['eval', { code: '1+1' }],
    ['python', { code: 'print(1)' }],
    ['skill_run', { skill: 'qc' }],
    ['wrapper_run', { wrapper: 'fastqc' }],
    ['Wrapper', { task: 'run fastqc' }],
    ['General', { task: 'edit code' }],
    ['agent_wait', {}],
    ['agent_steer', { id: 'run_1', message: 'change' }],
    ['agent_stop', { id: 'run_1' }]
  ]
  for (const [toolName, input] of blockedCalls) {
    const decision = activePlanReadOnlyToolDecision(true, toolName, input, isReadOnlyCustom)
    assert.equal(decision.allowed, false, `${toolName} should be blocked during active plan`)
    assert.equal(decision.reason, ACTIVE_PLAN_READ_ONLY_REASON)
  }
})

test('plan-review extension enforces activePlanReadOnly while allowing replan and non-active turns', async () => {
  let planMode = false
  let planExecuteMode = false
  let activePlan = true
  const host = fakeExtensionHost({
    planModeActive: () => planMode,
    planExecuteModeActive: () => planExecuteMode,
    activePlanReadOnly: () => activePlan,
    isReadOnlyPlanningTool: (name) => name === 'agent_status'
  })
  const callTool = createToolCallHarness(host)

  // Active plan normal chat: read-only allowed, mutations/delegations/propose_plan_steps blocked.
  assert.equal(await callTool('read', { path: 'README.md' }), undefined)
  assert.equal(await callTool('agent_status', {}), undefined)
  assert.deepEqual(await callTool('bash', { command: 'rm -rf tmp' }), {
    block: true,
    reason: ACTIVE_PLAN_READ_ONLY_REASON
  })
  assert.deepEqual(await callTool('Wrapper', { task: 'run' }), {
    block: true,
    reason: ACTIVE_PLAN_READ_ONLY_REASON
  })
  assert.deepEqual(await callTool('propose_plan_steps', { steps: [] }), {
    block: true,
    reason: ACTIVE_PLAN_READ_ONLY_REASON
  })

  // Replan mode while plan is still active: propose_plan_steps is allowed again.
  planMode = true
  planExecuteMode = true
  assert.equal(await callTool('propose_plan_steps', { steps: [] }), undefined)
  assert.equal((await callTool('bash', { command: 'echo 1' }))?.block, true)
  assert.equal((await callTool('Wrapper', { task: 'run' }))?.block, true)

  // After plan stops/completes and replan exits: normal tool calls allowed.
  planMode = false
  planExecuteMode = false
  activePlan = false
  assert.equal(await callTool('bash', { command: 'echo 1' }), undefined)
  assert.equal(await callTool('Wrapper', { task: 'run' }), undefined)

  // Specialist host without activePlanReadOnly is never restricted by Strategy B.
  const specialistHost = fakeExtensionHost()
  const callSpecialistTool = createToolCallHarness(specialistHost)
  assert.equal(await callSpecialistTool('bash', { command: 'echo specialist' }), undefined)
})
