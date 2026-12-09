import assert from 'node:assert/strict'
import test from 'node:test'
import { filterAgentDeclaredToolsForRole } from '../src/main/agent/agents/tool-resolution'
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
const readTools = ['read', 'glob', 'grep', 'inspect_dataset']

test('ordinary plan/specialist tools remain declared; only system inspection roles are bounded', () => {
  for (const agent of ['PlanStep', 'General', 'Wrapper', 'Specialist']) {
    assert.deepEqual(filterAgentDeclaredToolsForRole(agent, declared), declared)
  }
  assert.deepEqual(filterAgentDeclaredToolsForRole('PlanInspect', declared), readTools)
  assert.deepEqual(filterAgentDeclaredToolsForRole('ScientificAudit', declared), [
    ...readTools,
    'write',
    'edit',
    'bash'
  ])
})

test('read-only roles check tool/device calls against the actual restricted toolbox', () => {
  const tools = new Set(filterAgentDeclaredToolsForRole('PlanInspect', declared))
  assert.ok(planStepCapabilityBlockReason(tools, 'write', { path: 'results/report.txt' }))
  assert.equal(planStepCapabilityBlockReason(tools, 'read', { path: 'input.txt' }), undefined)
  assert.equal(
    planStepCapabilityBlockReason(tools, 'inspect_dataset', { path: 'input.csv' }),
    undefined
  )
  assert.ok(planStepCapabilityBlockReason(tools, 'some_script_tool', {}))
  // Canonical device documentation is read-only, never an execution dispatch.
  assert.equal(
    planStepCapabilityBlockReason(tools, 'read', { path: 'xd://some_script_tool' }),
    undefined
  )
  assert.ok(
    planStepCapabilityBlockReason(tools, 'read', { path: 'xd://some_script_tool', content: '{}' })
  )
  assert.ok(
    planStepCapabilityBlockReason(tools, 'write', { path: 'xd://env_diagnose', content: '{}' })
  )
})

test('dispatch RPC accepts host plan provenance and rejects obsolete capability fields', () => {
  const base = { requestId: 'req-1', task: 'inspect the file' }
  assert.equal(agentRunsStartParamsSchema.safeParse(base).success, true)
  assert.equal(agentRunsStartParamsSchema.safeParse({ ...base, planStep: true }).success, true)
  assert.equal(agentRunsStartParamsSchema.safeParse({ ...base, planStep: false }).success, false)
  for (const item of [
    { access: 'read' },
    { access: 'write', capabilities: ['read', 'compute', 'write'] },
    { capabilities: ['read'] }
  ]) {
    assert.equal(agentRunsStartParamsSchema.safeParse({ ...base, ...item }).success, false)
  }
})

test('kernel public agentRuns start method retains host plan provenance', async () => {
  const forwarded: unknown[] = []
  const params = {
    requestId: 'req-1',
    agent: 'General',
    task: 'write the note',
    planStep: true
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

test('approved V2 plan survives executor dispatch into the actual runner session request', async (t) => {
  const sessionId = 'combination-runtime-test'
  const registry = new AgentRunRegistry()
  const completions = createAgentRunCompletions()
  const received: Array<{ planStep?: true }> = []
  const runner = createAgentRunner({
    agent: 'General',
    createSession: async ({ planStep }) => {
      received.push(planStep ? { planStep } : {})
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
    /Legacy plan step permissions/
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
      version: 2,
      goal: 'Write a note',
      steps: [
        {
          id: 'note',
          title: 'Write note',
          instructions: 'Write results/report.txt.',
          acceptance: 'The note is present.',
          agent: 'General',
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
  assert.deepEqual(received, [{ planStep: true }])
})
