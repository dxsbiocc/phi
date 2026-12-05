import assert from 'node:assert/strict'
import test from 'node:test'
import {
  allowsArbitraryStepExecution,
  filterAgentDeclaredToolsForAccess,
  resolveAgentStepToolCapabilities
} from '../src/main/agent/agents/tool-resolution'
import { createAgentRunner } from '../src/main/agent/agents/runner'
import { AgentRunRegistry } from '../src/main/agent/agents/registry'
import { startSessionAgentRun } from '../src/main/agent/engine/in-process/agent-run-start'
import { planStepCapabilityBlockReason } from '../src/main/agent/engine/in-process/plan-step-capability-guard'
import { sessions, type SessionEntry } from '../src/main/agent/engine/in-process/state'
import { createAgentRunCompletions } from '../src/main/agent/plan/execution/agent-run-completions'
import { createEngineStepRunner } from '../src/main/agent/plan/execution/engine-step-runner'
import { createPlanExecutor } from '../src/main/agent/plan/execution/plan-executor'
import { agentRunsStartParamsSchema } from '../src/shared/kernel-protocol/methods'
import { createPlanAgentHandlers } from '../src/kernel/worker/plan-agent-handlers'
import type { PlanStepAccess, PlanStepCapability } from '../src/shared/planRunTypes'

const declared = [
  'read',
  'glob',
  'grep',
  'env_diagnose',
  'inspect_dataset',
  'write',
  'edit',
  'bash',
  'eval',
  'skill_run',
  'env_request',
  'capability_install',
  'wrapper_run',
  'some_script_tool'
]
const readTools = declared.slice(0, 4)

test('step capabilities compose without relaxing named specialist tool scope', () => {
  const cases: Array<{
    access: PlanStepAccess
    capabilities: PlanStepCapability[]
    expected: string[]
  }> = [
    { access: 'read', capabilities: ['read'], expected: readTools },
    {
      access: 'read',
      capabilities: ['read', 'compute'],
      expected: [...readTools, 'inspect_dataset']
    },
    {
      access: 'write',
      capabilities: ['read', 'write'],
      expected: [...readTools, 'write', 'edit']
    },
    { access: 'write', capabilities: ['read', 'compute', 'write'], expected: declared }
  ]
  for (const { access, capabilities, expected } of cases) {
    for (const agent of ['PlanStep', 'General', 'Wrapper', 'Specialist']) {
      assert.deepEqual(
        filterAgentDeclaredToolsForAccess(agent, declared, access, capabilities),
        expected
      )
    }
    assert.equal(
      allowsArbitraryStepExecution(resolveAgentStepToolCapabilities(access, capabilities)),
      capabilities.length === 3
    )
  }
  assert.deepEqual(
    filterAgentDeclaredToolsForAccess('ScientificAudit', declared, 'read', ['read']),
    readTools
  )
  assert.deepEqual(filterAgentDeclaredToolsForAccess('ScientificAudit', declared), [
    ...readTools,
    'inspect_dataset'
  ])
  assert.throws(
    () =>
      filterAgentDeclaredToolsForAccess('ScientificAudit', declared, 'write', [
        'read',
        'compute',
        'write'
      ]),
    /ScientificAudit cannot use/
  )
  assert.deepEqual(filterAgentDeclaredToolsForAccess('General', declared, 'read'), [
    ...readTools,
    'inspect_dataset'
  ])
  assert.deepEqual(filterAgentDeclaredToolsForAccess('General', declared, 'write'), declared)
  assert.deepEqual(filterAgentDeclaredToolsForAccess('General', declared), declared)
  assert.throws(
    () => filterAgentDeclaredToolsForAccess('General', declared, 'read', ['read', 'write']),
    /agree with access/
  )
})

test('partial scope also checks tool/device calls against the approved restricted toolbox', () => {
  const tools = new Set(
    filterAgentDeclaredToolsForAccess('General', declared, 'write', ['read', 'write'])
  )
  assert.equal(
    planStepCapabilityBlockReason(tools, 'write', { path: 'results/report.txt' }),
    undefined
  )
  assert.equal(planStepCapabilityBlockReason(tools, 'read', { path: 'input.txt' }), undefined)
  assert.ok(planStepCapabilityBlockReason(tools, 'inspect_dataset', { path: 'input.csv' }))
  assert.ok(planStepCapabilityBlockReason(tools, 'some_script_tool', {}))
  assert.ok(
    planStepCapabilityBlockReason(tools, 'write', { path: 'xd://some_script_tool', content: '{}' })
  )
  assert.equal(
    planStepCapabilityBlockReason(tools, 'write', { path: 'xd://env_diagnose', content: '{}' }),
    undefined
  )
})

test('dispatch RPC validates explicit combinations and preserves optional legacy access', () => {
  const base = { requestId: 'req-1', task: 'inspect the file' }
  assert.equal(agentRunsStartParamsSchema.safeParse(base).success, true)
  assert.equal(agentRunsStartParamsSchema.safeParse({ ...base, access: 'read' }).success, true)
  for (const item of [
    { access: 'read', capabilities: ['read'] },
    { access: 'read', capabilities: ['read', 'compute'] },
    { access: 'write', capabilities: ['read', 'write'] },
    { access: 'write', capabilities: ['read', 'compute', 'write'] }
  ]) {
    assert.equal(agentRunsStartParamsSchema.safeParse({ ...base, ...item }).success, true)
  }
  for (const item of [
    { access: 'read', capabilities: ['compute'] },
    { access: 'read', capabilities: ['read', 'write'] },
    { access: 'write', capabilities: ['read', 'compute'] },
    { access: 'read', capabilities: ['read', 'read'] },
    { capabilities: ['read'] },
    { access: 'read', capabilities: ['read', 'unknown'] }
  ]) {
    assert.equal(agentRunsStartParamsSchema.safeParse({ ...base, ...item }).success, false)
  }
})

test('kernel public agentRuns start method retains capability payload', async () => {
  const forwarded: unknown[] = []
  const params = {
    requestId: 'req-1',
    agent: 'General',
    task: 'write the note',
    access: 'write',
    capabilities: ['read', 'write']
  }
  const handlers = createPlanAgentHandlers({
    callWorker: async () => undefined,
    plans: {} as never,
    agentRuns: {
      start: async (sessionId: string, input: unknown) => {
        forwarded.push([sessionId, input])
        return { runId: 'worker-run' }
      }
    } as never,
    requireLoadedSession: () => undefined
  })
  assert.deepEqual(
    await handlers['agentRuns.start']!(
      agentRunsStartParamsSchema.parse(params) as never,
      {} as never,
      { sessionId: 'kernel-session' } as never
    ),
    { runId: 'worker-run' }
  )
  assert.deepEqual(forwarded, [['kernel-session', params]])
})

test('approved explicit combination survives executor dispatch into the actual runner session request', async (t) => {
  const sessionId = 'combination-runtime-test'
  const registry = new AgentRunRegistry()
  const completions = createAgentRunCompletions()
  const received: Array<{ access?: PlanStepAccess; capabilities?: PlanStepCapability[] }> = []
  const runner = createAgentRunner({
    agent: 'General',
    createSession: async ({ access, capabilities }) => {
      received.push({ access, capabilities })
      return {
        subscribe: () => () => undefined,
        prompt: async () => undefined,
        abort: async () => undefined,
        dispose: () => undefined,
        getLastAssistantMessage: () => ({
          stopReason: 'stop',
          content: [
            {
              type: 'text',
              text: '<phi_agent_result>{"status":"completed"}</phi_agent_result>\nNote written.'
            }
          ]
        })
      }
    }
  })
  sessions.set(sessionId, {
    agentRuns: registry,
    agentRunners: new Map([['General', runner]])
  } as unknown as SessionEntry)
  t.after(() => sessions.delete(sessionId))
  t.after(registry.subscribe({ onFinish: (run) => completions.deliver(sessionId, run) }))
  await assert.rejects(
    startSessionAgentRun({
      sessionId,
      agent: 'General',
      task: 'invalid capability dispatch',
      access: 'read',
      capabilities: ['read', 'write']
    }),
    /capabilities/
  )
  assert.equal(received.length, 0)
  const executor = createPlanExecutor({
    runner: createEngineStepRunner({
      engine: { agentRuns: { start: startSessionAgentRun, stop: async () => undefined } },
      completions,
      resolveRuntimeSessionId: () => sessionId
    }),
    store: { write: () => undefined },
    events: { emit: () => undefined },
    clock: () => new Date().toISOString(),
    ids: () => 'plan-1'
  })
  await executor.start(
    {
      version: 1,
      goal: 'Write a note',
      steps: [
        {
          id: 'note',
          title: 'Write note',
          instructions: 'Write results/report.txt.',
          acceptance: 'The note is present.',
          agent: 'General',
          access: 'write',
          capabilities: ['read', 'write'],
          writes: ['results/report.txt'],
          dependsOn: []
        }
      ]
    },
    'phi-session'
  )
  for (let i = 0; i < 100 && executor.get('plan-1')?.status !== 'completed'; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  assert.equal(executor.get('plan-1')?.status, 'completed')
  assert.deepEqual(received, [{ access: 'write', capabilities: ['read', 'write'] }])
})
