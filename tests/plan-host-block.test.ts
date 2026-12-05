import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgentRunner, type AgentSessionLike } from '../src/main/agent/agents/runner'
import { AgentRunRegistry } from '../src/main/agent/agents/registry'
import { type PlanCapabilityBlock } from '../src/main/agent/agents/plan-host-block'
import { readScientificHandoff } from '../src/main/agent/agents/research-handoff'
import { createPlanStepCapabilityGuardExtension } from '../src/main/agent/engine/in-process/plan-step-capability-guard'
import {
  ToolLoopGuard,
  LOOP_BLOCK_IDENTICAL_FAILURES,
  LOOP_BLOCK_READONLY_BLIND_SCAN,
  type LoopGuardCheckInput
} from '../src/main/agent/engine/phi-extension/lib/tool-loop-guard'
import type { PhiAgentEvent } from '../src/main/agent/engine/types'
import { sessions, type SessionEntry } from '../src/main/agent/engine/in-process/state'
import { startSessionAgentRun } from '../src/main/agent/engine/in-process/agent-run-start'
import { createAgentRunCompletions } from '../src/main/agent/plan/execution/agent-run-completions'
import { createEngineStepRunner } from '../src/main/agent/plan/execution/engine-step-runner'
import { createPlanExecutor } from '../src/main/agent/plan/execution/plan-executor'
import { createPlanRunState } from '../src/main/agent/plan/model/plan-run-state'
import type { PlanSpec } from '../src/shared/planRunTypes'

const validPlan: PlanSpec = {
  version: 1,
  goal: 'Inspect the supplied notes',
  steps: [
    {
      id: 'notes',
      title: 'Inspect notes',
      instructions: 'Read source.txt.',
      acceptance: 'Report the content.',
      access: 'read',
      capabilities: ['read'],
      dependsOn: []
    }
  ]
}

type ToolCall = (input: {
  toolCallId: string
  toolName: string
  input: Record<string, unknown>
}) => unknown
async function fixture(
  options: {
    text?: string
    alternative?: boolean
    sibling?: boolean
    deny?: boolean
    throwMessage?: string
    loop?: 'identical' | 'blind' | 'recovered'
  } = {}
): Promise<{ runner: ReturnType<typeof createAgentRunner>; prompts: () => number }> {
  let handler!: ToolCall
  let block: PlanCapabilityBlock | undefined
  await createPlanStepCapabilityGuardExtension(new Set(['read']), (value) => {
    block = value
  })({
    on(event: string, callback: ToolCall) {
      if (event === 'tool_call') handler = callback
    }
  } as never)
  const listeners = new Set<(event: PhiAgentEvent) => void>()
  const emit = (event: PhiAgentEvent): void => listeners.forEach((callback) => callback(event))
  let prompts = 0
  const session: AgentSessionLike = {
    subscribe(callback) {
      listeners.add(callback)
      return () => {
        listeners.delete(callback)
      }
    },
    async prompt() {
      prompts += 1
      if (options.throwMessage) throw new Error(options.throwMessage)
      if (options.sibling)
        emit({ type: 'tool_execution_start', toolCallId: 'sibling', toolName: 'read', args: {} })
      if (options.loop) {
        simulateHardLoop(options.loop, (value) => {
          block = value
        })
      } else if (options.deny !== false) {
        assert.deepEqual(
          handler({ toolCallId: 'denied', toolName: 'write', input: { path: 'output.txt' } }),
          {
            block: true,
            reason: 'Tool is unavailable under the approved plan step capabilities.'
          }
        )
      }
      if (options.sibling)
        emit({
          type: 'tool_execution_end',
          toolCallId: 'sibling',
          toolName: 'read',
          result: 'ok',
          isError: false
        })
      if (options.alternative) {
        emit({
          type: 'tool_execution_start',
          toolCallId: 'alternative',
          toolName: 'read',
          args: {}
        })
        emit({
          type: 'tool_execution_end',
          toolCallId: 'alternative',
          toolName: 'read',
          result: 'ok',
          isError: false
        })
      }
    },
    async abort() {
      return undefined
    },
    async dispose() {
      return undefined
    },
    getUnresolvedPlanHostBlock: () => block,
    getLastAssistantMessage: () => ({
      stopReason: 'stop',
      content: [
        {
          type: 'text',
          text: options.text ?? '<phi_agent_result>{"status":"completed"}</phi_agent_result> Done.'
        }
      ]
    })
  }
  return {
    runner: createAgentRunner({
      agent: 'PlanStep',
      cwd: process.cwd(),
      createSession: async () => session
    }),
    prompts: () => prompts
  }
}

test('trusted guard blocks fake completed/partial/empty reports without correction prompts', async () => {
  const question = 'What was measured in the supplied notes?'
  for (const text of [
    undefined,
    '<phi_agent_result>{"status":"failed"}</phi_agent_result> Failed.',
    ''
  ]) {
    const { runner, prompts } = await fixture({ text })
    const registry = new AgentRunRegistry()
    const run = await registry.start({
      agent: 'PlanStep',
      task: 'Inspect',
      access: 'read',
      capabilities: ['read'],
      researchQuestion: question,
      runner,
      origin: 'host',
      background: true
    })
    const snapshot = await run.done
    assert.equal(snapshot.reportStatus, 'blocked')
    assert.equal(snapshot.state, 'done')
    assert.equal(readScientificHandoff(snapshot.report, question, 'blocked').status, 'blocked')
    assert.match(snapshot.report ?? '', /Host-confirmed blocker/)
    assert.equal(prompts(), 1)
  }
})

test('neither an unrelated later successful read nor an earlier parallel tool can clear a capability denial', async () => {
  const registry = new AgentRunRegistry()
  for (const [options, expected] of [
    [{ alternative: true }, 'blocked'],
    [{ sibling: true }, 'blocked'],
    [
      {
        alternative: true,
        text: '<phi_agent_result>{"status":"failed"}</phi_agent_result> Failed.'
      },
      'blocked'
    ]
  ] as const) {
    const { runner } = await fixture(options)
    const run = await registry.start({
      agent: 'PlanStep',
      task: 'Inspect',
      access: 'read',
      capabilities: ['read'],
      runner,
      origin: 'host',
      background: true
    })
    assert.equal((await run.done).reportStatus, expected)
  }
})

test('ordinary untrusted errors do not acquire host-blocked authority', async () => {
  const registry = new AgentRunRegistry()
  const { runner } = await fixture({
    throwMessage: 'The requested tool is unavailable under the approved step capabilities.'
  })
  const run = await registry.start({
    agent: 'PlanStep',
    task: 'Inspect',
    access: 'read',
    runner,
    origin: 'host',
    background: true
  })
  const snapshot = await run.done
  assert.equal(snapshot.state, 'error')
  assert.notEqual(snapshot.reportStatus, 'blocked')
})

test('an unavailable approved agent and a guard-blocked run pause after one attempt via the actual engine adapter', async (t) => {
  for (const available of [false, true]) {
    const sessionId = `host-block-${available}`
    const completions = createAgentRunCompletions()
    const registry = new AgentRunRegistry()
    const { runner, prompts } = await fixture()
    sessions.set(sessionId, {
      agentRuns: registry,
      agentRunners: new Map(available ? [['PlanStep', runner]] : [])
    } as unknown as SessionEntry)
    t.after(() => sessions.delete(sessionId))
    registry.subscribe({
      onFinish: (run) => {
        completions.deliver(sessionId, run)
      }
    })
    const executor = createPlanExecutor({
      runner: createEngineStepRunner({
        engine: { agentRuns: { start: startSessionAgentRun, stop: async () => undefined } },
        completions,
        resolveRuntimeSessionId: () => sessionId
      }),
      store: {
        write() {
          return undefined
        }
      },
      events: {
        emit() {
          return undefined
        }
      },
      clock: () => new Date().toISOString(),
      ids: () => `run-${available}`,
      requiresDurableLaunch: () => true
    })
    const initial = await executor.start(validPlan, sessionId)
    for (let i = 0; i < 100 && executor.get(initial.id)?.status !== 'paused'; i++)
      await new Promise<void>((resolve) => setImmediate(resolve))
    const paused = executor.get(initial.id)!
    assert.equal(paused.status, 'paused')
    assert.equal(paused.steps.notes.attempts, 1)
    assert.equal(paused.steps.notes.report?.status, 'blocked')
    assert.equal(registry.list().length, 1)
    assert.equal(prompts(), available ? 1 : 0)
    await assert.rejects(
      executor.retryStep(initial.id, 'notes', undefined, 'agent'),
      /Deterministically blocked/
    )
  }
})

test('legacy capability contradictions pause before model launch on recovery', async () => {
  const old = structuredClone(validPlan)
  delete old.steps[0].capabilities
  old.steps[0].instructions = 'Write output.txt.'
  let starts = 0
  const executor = createPlanExecutor({
    runner: {
      async start() {
        starts += 1
        throw new Error('unexpected launch')
      },
      stop() {
        return undefined
      }
    },
    store: {
      write() {
        return undefined
      }
    },
    events: {
      emit() {
        return undefined
      }
    },
    clock: () => new Date().toISOString(),
    ids: () => 'unused'
  })
  const restored = createPlanRunState({
    id: 'old',
    sessionId: 's',
    spec: old,
    now: new Date().toISOString()
  })
  const paused = await executor.recover(restored)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.steps.notes.attempts, 0)
  assert.equal(paused.steps.notes.report?.status, 'blocked')
  assert.equal(starts, 0)
})

function simulateHardLoop(
  kind: 'identical' | 'blind' | 'recovered',
  onBlock: (value: PlanCapabilityBlock | undefined) => void
): void {
  const guard = new ToolLoopGuard((hard) =>
    onBlock(hard ? { reason: 'loop_exhausted', toolCallId: hard.toolCallId } : undefined)
  )
  const activeTools = new Set(kind === 'blind' ? ['read'] : ['read', 'write'])
  const failures = kind === 'blind' ? LOOP_BLOCK_READONLY_BLIND_SCAN : LOOP_BLOCK_IDENTICAL_FAILURES
  const operation = (id: string, path: string): LoopGuardCheckInput => ({
    toolCallId: id,
    toolName: 'read',
    args: { path },
    activeTools
  })
  for (let i = 0; i < failures; i++) {
    const request = operation(`failed-${i}`, kind === 'blind' ? `missing-${i}.txt` : 'missing.txt')
    assert.equal(guard.checkBeforeToolCall(request), undefined)
    guard.recordToolResult({
      ...request,
      isError: true,
      resultText: 'ENOENT: no such file or directory'
    })
  }
  const denied = operation('blocked', 'missing.txt')
  assert.match(guard.checkBeforeToolCall(denied) ?? '', /Phi loop guard blocked/)
  // A successful unrelated operation must not erase host evidence.
  const other = {
    toolCallId: 'unrelated',
    toolName: 'inspect_dataset',
    args: { path: 'other.csv' },
    activeTools
  }
  guard.recordToolResult({ ...other, isError: false, resultText: 'Other result' })
  if (kind === 'recovered') {
    const mutation = {
      toolCallId: 'repair',
      toolName: 'write',
      args: { path: 'missing.txt', content: 'notes' },
      activeTools
    }
    assert.equal(guard.checkBeforeToolCall(mutation), undefined)
    guard.recordToolResult({ ...mutation, isError: false, resultText: 'Done' })
    const repaired = operation('repaired', 'missing.txt')
    assert.equal(guard.checkBeforeToolCall(repaired), undefined)
    guard.recordToolResult({ ...repaired, isError: false, resultText: 'notes' })
  }
}

test('host loop hard-stop suppresses blind retry even after unrelated success, but exact verified recovery can complete', async () => {
  for (const loop of ['identical', 'blind', 'recovered'] as const) {
    const { runner, prompts } = await fixture({
      loop,
      ...(loop === 'recovered'
        ? {}
        : { text: '<phi_agent_result>{"status":"failed"}</phi_agent_result> Failed.' })
    })
    const registry = new AgentRunRegistry()
    const run = await registry.start({
      agent: 'PlanStep',
      task: 'Inspect',
      access: 'read',
      runner,
      origin: 'host',
      background: true
    })
    const snapshot = await run.done
    assert.equal(snapshot.reportStatus, loop === 'recovered' ? 'completed' : 'blocked')
    assert.equal(prompts(), 1)
  }
})
