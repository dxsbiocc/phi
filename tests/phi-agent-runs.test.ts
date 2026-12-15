import type {
  PhiAgentEvent,
  PhiTool,
  PhiToolContext,
  PhiToolResult,
  PhiToolUpdate
} from '../src/main/agent/engine/types'
import assert from 'node:assert/strict'
import test from 'node:test'

import { buildAgentLeaderPrompt } from '../src/main/agent/agents/leader-prompt'
import {
  AgentRunLimitError,
  AgentRunRegistry,
  type AgentRunOrigin,
  type AgentRunSnapshot
} from '../src/main/agent/agents/registry'
import {
  AgentCancelledError,
  AgentTimeoutError,
  createAgentRunner,
  type AgentRunRequest,
  type AgentRunResult,
  type AgentSessionLike
} from '../src/main/agent/agents/runner'
import { controlAgentRun } from '../src/main/agent/agents/run-control'
import { buildAgentRunTools } from '../src/main/agent/agents/run-tools'
import { buildAgentTool, type AgentRunner } from '../src/main/agent/agents/tool'
import type { PhiAgentDefinition } from '../src/main/agent/agents/definition'
import { subscribeToAgentRunNotices } from '../src/main/agent/engine/in-process/agent-run-notices'
import { KernelAgentRunCoordinator } from '../src/kernel/agent-runs/coordinator'

const WRAPPER: PhiAgentDefinition = {
  name: 'Wrapper',
  description: 'Runs and creates Nextflow wrappers.',
  tools: ['read'],
  skills: [],
  systemPrompt: 'You are Wrapper.',
  source: 'phi',
  filePath: '/agents/Wrapper.md',
  visibility: 'entry',
  warnings: []
}

const TOOL_CONTEXT: PhiToolContext = {
  cwd: process.cwd(),
  recentUserImages: () => []
}

function executeTool<TParams, TDetails>(
  tool: PhiTool<TParams, TDetails>,
  toolCallId: string,
  params: TParams,
  onUpdate?: PhiToolUpdate<TDetails>
): Promise<PhiToolResult<TDetails>> {
  return tool.execute(toolCallId, params, onUpdate, TOOL_CONTEXT)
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

/** A runner the test finishes by hand; honours the abort signal like the real one. */
function controlledRunner(): {
  runner: AgentRunner
  started: AgentRunRequest[]
  finish: (index: number, text?: string) => void
  steered: string[]
} {
  const gates: Array<Deferred<AgentRunResult>> = []
  const started: AgentRunRequest[] = []
  const steered: string[] = []
  const runner: AgentRunner = async (request) => {
    const gate = deferred<AgentRunResult>()
    gates.push(gate)
    started.push(request)
    request.onControl?.({
      steer: async (text) => {
        steered.push(text)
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

function launch(
  registry: AgentRunRegistry,
  runner: AgentRunner,
  overrides: {
    background?: boolean
    displayName?: string
    task?: string
    signal?: AbortSignal
    origin?: AgentRunOrigin
  } = {}
): { id: string; done: Promise<AgentRunSnapshot> } {
  return registry.launch({
    agent: 'Wrapper',
    ...(overrides.displayName ? { displayName: overrides.displayName } : {}),
    task: overrides.task ?? 'go',
    runner,
    background: overrides.background ?? false,
    ...(overrides.origin ? { origin: overrides.origin } : {}),
    ...(overrides.signal ? { signal: overrides.signal } : {})
  })
}

// ── registry ─────────────────────────────────────────────────────────────

test('both host-origin and tool-origin prose without declared completion become partial', async () => {
  const registry = new AgentRunRegistry()
  const prose = async (): Promise<AgentRunResult> => ({
    text: 'The glob result does not meet the listing criterion.',
    toolCalls: 1
  })
  const declared = async (): Promise<AgentRunResult> => ({
    text: '<phi_agent_result>{"status":"completed","missingInputs":[]}</phi_agent_result>\nVerified listing.',
    toolCalls: 1
  })
  const host = await launch(registry, prose, { origin: 'host', background: true }).done
  const tool = await launch(registry, prose).done
  const toolDeclared = await launch(registry, declared).done
  assert.equal(host.reportStatus, 'partial')
  assert.equal(host.report, 'The glob result does not meet the listing criterion.')
  assert.equal(tool.reportStatus, 'partial')
  assert.equal(tool.report, 'The glob result does not meet the listing criterion.')
  assert.equal(toolDeclared.reportStatus, 'completed')
  assert.equal(toolDeclared.report, 'Verified listing.')
})

test('a launched run resolves to a done snapshot carrying the trimmed report', async () => {
  const registry = new AgentRunRegistry()
  const run = launch(registry, async () => ({ text: '  all done  ', toolCalls: 4 }))
  const snapshot = await run.done
  assert.equal(snapshot.id, run.id)
  assert.equal(snapshot.agent, 'Wrapper')
  assert.equal(snapshot.state, 'done')
  assert.equal(snapshot.report, 'all done')
  assert.equal(snapshot.toolCalls, 4)
  assert.equal(snapshot.origin, 'tool')
  assert.ok(snapshot.completedAt !== undefined)
})

test('the registry keeps execution identity separate from the per-run display name', async () => {
  const registry = new AgentRunRegistry()
  const snapshot = await launch(
    registry,
    async (request) => {
      assert.equal(request.displayName, '依赖审计')
      return { text: 'done', toolCalls: 0 }
    },
    { displayName: '依赖审计' }
  ).done
  assert.equal(snapshot.agent, 'Wrapper')
  assert.equal(snapshot.displayName, '依赖审计')
  assert.equal(registry.get(snapshot.id)?.displayName, '依赖审计')
})

test('background step and finish notices carry the per-run display name', async () => {
  const registry = new AgentRunRegistry()
  const notices: Array<{ method: string; params: unknown }> = []
  subscribeToAgentRunNotices({
    registry,
    sessionId: 'session-1',
    requestHost: async (method, params) => {
      notices.push({ method, params })
    }
  })
  const run = launch(
    registry,
    async ({ onToolStep }) => {
      onToolStep?.({ id: 'step', toolName: 'read', status: 'running' })
      return { text: 'done', toolCalls: 1 }
    },
    { background: true, displayName: 'Log triage' }
  )
  await run.done
  await registry.awaitFinishBarriers(run.id)
  await new Promise((resolve) => setImmediate(resolve))
  const step = notices.find((notice) => notice.method === 'agentRun.step')?.params as {
    run: AgentRunSnapshot
  }
  const finished = notices.find((notice) => notice.method === 'agentRun.finished')?.params as {
    run: AgentRunSnapshot
  }
  assert.equal(step.run.agent, 'Wrapper')
  assert.equal(step.run.displayName, 'Log triage')
  assert.equal(finished.run.agent, 'Wrapper')
  assert.equal(finished.run.displayName, 'Log triage')
})

test('host origin is retained and suppresses progress/report notices but not completion', async () => {
  const registry = new AgentRunRegistry()
  const notices: Array<{ method: string; params: unknown }> = []
  subscribeToAgentRunNotices({
    registry,
    sessionId: 'session-1',
    requestHost: async (method, params) => {
      notices.push({ method, params })
    }
  })
  const runner: AgentRunner = async ({ onToolStep }) => {
    onToolStep?.({ id: 'step', toolName: 'read', status: 'running', args: { path: 'a' } })
    return { text: 'done', toolCalls: 1 }
  }

  const toolRun = launch(registry, runner, { background: true })
  await toolRun.done
  registry.markReported(toolRun.id)
  await tick()
  const hostRun = launch(registry, runner, { background: true, origin: 'host' })
  const hostSnapshot = await hostRun.done
  registry.markReported(hostRun.id)
  await tick()

  assert.equal(hostSnapshot.origin, 'host')
  const noticeMethods = notices
    .map((notice) => notice.method)
    .filter((method) => !method.startsWith('agentRun.transcript'))
  assert.deepEqual(noticeMethods, [
    'agentRun.step',
    'agentRun.finished',
    'agentRun.reported',
    'agentRun.finished'
  ])
  const completion = notices.findLast((notice) => notice.method === 'agentRun.finished')
    ?.params as {
    run: AgentRunSnapshot
  }
  assert.equal(completion.run.origin, 'host')
})

test('runs beyond maxConcurrent queue and start as slots free up', async () => {
  const registry = new AgentRunRegistry({ limits: { maxConcurrent: 2 } })
  const control = controlledRunner()
  const first = launch(registry, control.runner)
  const second = launch(registry, control.runner)
  const third = launch(registry, control.runner)
  await tick()

  assert.equal(control.started.length, 2)
  assert.equal(registry.get(third.id)?.state, 'queued')

  control.finish(0)
  await first.done
  await tick()
  assert.equal(control.started.length, 3)
  assert.equal(registry.get(third.id)?.state, 'running')

  control.finish(1)
  control.finish(2)
  assert.equal((await second.done).state, 'done')
  assert.equal((await third.done).state, 'done')
})

test('the registry refuses more runs than maxRuns', () => {
  const registry = new AgentRunRegistry({ limits: { maxRuns: 2 } })
  const control = controlledRunner()
  launch(registry, control.runner)
  launch(registry, control.runner)
  assert.throws(() => launch(registry, control.runner), AgentRunLimitError)
})

test('host runs neither consume nor obey the tool run allowance', async () => {
  const registry = new AgentRunRegistry({ limits: { maxRuns: 1 } })
  const runner: AgentRunner = async () => ({ text: 'done', toolCalls: 0 })

  await launch(registry, runner, { origin: 'host', background: true }).done
  await launch(registry, runner).done
  await launch(registry, runner, { origin: 'host', background: true }).done

  assert.throws(() => launch(registry, runner), AgentRunLimitError)
  assert.equal(registry.list().filter((run) => run.origin === 'host').length, 2)
})

test('failures, timeouts and empty reports become error snapshots naming the agent', async () => {
  const registry = new AgentRunRegistry()
  const failed = await launch(registry, async () => {
    throw new Error('model unavailable')
  }).done
  assert.equal(failed.state, 'error')
  assert.match(failed.error ?? '', /Wrapper agent failed: model unavailable/)

  const timedOut = await launch(registry, async () => {
    throw new AgentTimeoutError('Wrapper', 60000)
  }).done
  assert.equal(timedOut.state, 'error')
  assert.match(timedOut.error ?? '', /timed out/)

  const empty = await launch(registry, async () => ({ text: '   ', toolCalls: 0 })).done
  assert.equal(empty.state, 'error')
  assert.match(empty.error ?? '', /no report/)
})

test('stop aborts a running run and cancels a queued one without ever starting it', async () => {
  const registry = new AgentRunRegistry({ limits: { maxConcurrent: 1 } })
  const control = controlledRunner()
  const running = launch(registry, control.runner)
  const queued = launch(registry, control.runner)
  await tick()

  assert.equal(registry.stop(queued.id), true)
  assert.equal((await queued.done).state, 'cancelled')
  assert.equal(control.started.length, 1)

  assert.equal(registry.stop(running.id), true)
  assert.equal((await running.done).state, 'cancelled')
  assert.equal(registry.stop(running.id), false, 'a finished run cannot be stopped again')
  assert.equal(registry.stop('run_missing'), false)
})

test('aborting the launch signal stops a foreground run but not a background one', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const foregroundAbort = new AbortController()
  const backgroundAbort = new AbortController()
  const foreground = launch(registry, control.runner, { signal: foregroundAbort.signal })
  const background = launch(registry, control.runner, {
    background: true,
    signal: backgroundAbort.signal
  })
  await tick()

  foregroundAbort.abort()
  backgroundAbort.abort()
  assert.equal((await foreground.done).state, 'cancelled')
  assert.equal(registry.get(background.id)?.state, 'running')

  control.finish(1)
  assert.equal((await background.done).state, 'done')
})

test('a signal that is already aborted cancels the run before it starts', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const abort = new AbortController()
  abort.abort()
  const run = launch(registry, control.runner, { signal: abort.signal })
  assert.equal((await run.done).state, 'cancelled')
  assert.equal(control.started.length, 0)
})

test('steer reaches a running run, buffers queued runs until they start, and refuses finished/stopping/unknown runs', async () => {
  const registry = new AgentRunRegistry({ limits: { maxConcurrent: 1 } })
  const control = controlledRunner()
  const running = launch(registry, control.runner)
  const queued = launch(registry, control.runner)
  await tick()

  await registry.steer(running.id, 'use the mouse genome')
  assert.deepEqual(control.steered, ['use the mouse genome'])

  // Queued run buffers the steer and delivers it once promoted to running.
  await registry.steer(queued.id, 'queued instruction')
  assert.equal(registry.get(queued.id)?.pendingSteerCount, 1)
  assert.equal(registry.get(queued.id)?.steerEpoch, 1)
  assert.deepEqual(control.steered, ['use the mouse genome'])

  await assert.rejects(registry.steer('run_missing', 'x'), /Unknown run/)

  control.finish(0)
  await running.done
  await tick()
  assert.deepEqual(control.steered, ['use the mouse genome', 'queued instruction'])
  await assert.rejects(registry.steer(running.id, 'x'), /already finished/i)

  control.finish(1)
  await queued.done
})

test('steer buffers during startup before onControl binds and rolls back pendingSteerCount on error', async () => {
  const registry = new AgentRunRegistry()
  const gate = deferred<AgentRunResult>()
  const delivered: Array<{ text: string; source?: string }> = []
  let bindControl!: (control: { steer: (text: string, source?: string) => Promise<void> }) => void
  const run = launch(registry, ({ onControl }) => {
    bindControl = (control) => onControl?.(control)
    return gate.promise
  })
  await tick()

  await registry.steer(run.id, 'buffered before control', 'user')
  assert.equal(registry.get(run.id)?.pendingSteerCount, 1)
  assert.equal(registry.get(run.id)?.steerEpoch, 1)

  let failNext = false
  bindControl({
    steer: async (text, source) => {
      if (failNext) throw new Error('transport error')
      delivered.push({ text, source })
    }
  })
  await tick()
  assert.deepEqual(delivered, [{ text: 'buffered before control', source: 'user' }])

  failNext = true
  await assert.rejects(registry.steer(run.id, 'will fail'), /transport error/)
  assert.equal(registry.get(run.id)?.pendingSteerCount, 1)

  gate.resolve({ text: 'ok', toolCalls: 0 })
  await run.done
  await registry.awaitFinishBarriers(run.id)
  await new Promise((resolve) => setImmediate(resolve))
})

test('progress from the runner is kept as the run’s last step', async () => {
  const registry = new AgentRunRegistry()
  const gate = deferred<AgentRunResult>()
  const run = launch(registry, async ({ onToolStep }) => {
    onToolStep?.({ id: 's1', toolName: 'wrapper_run', status: 'running', args: { id: 'fastqc' } })
    return gate.promise
  })
  await tick()
  assert.equal(registry.get(run.id)?.lastStep, 'wrapper_run fastqc')
  gate.resolve({ text: 'ok', toolCalls: 1 })
  await run.done
  await registry.awaitFinishBarriers(run.id)
  await new Promise((resolve) => setImmediate(resolve))
})

test('wait resolves when every targeted run has finished', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const a = launch(registry, control.runner)
  const b = launch(registry, control.runner)
  await tick()

  const waiting = registry.wait([a.id, b.id], { timeoutMs: 1000 })
  control.finish(0)
  control.finish(1)
  const result = await waiting
  assert.equal(result.timedOut, false)
  assert.deepEqual(
    result.runs.map((run) => run.state),
    ['done', 'done']
  )
})

test('wait in any mode returns as soon as one run has finished', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const a = launch(registry, control.runner)
  const b = launch(registry, control.runner)
  await tick()

  const waiting = registry.wait([a.id, b.id], { timeoutMs: 1000, mode: 'any' })
  control.finish(1)
  const result = await waiting
  assert.equal(result.timedOut, false)
  assert.deepEqual(
    result.runs.map((run) => run.state),
    ['running', 'done']
  )
  control.finish(0)
  await a.done
})

test('wait reports a timeout and leaves the runs going', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const run = launch(registry, control.runner)
  await tick()

  const result = await registry.wait([run.id], { timeoutMs: 10 })
  assert.equal(result.timedOut, true)
  assert.equal(result.runs[0].state, 'running')
  control.finish(0)
  await run.done
  await registry.awaitFinishBarriers(run.id)
  await new Promise((resolve) => setImmediate(resolve))
})

test('wait with no ids targets every unfinished run, and is empty when there are none', async () => {
  const registry = new AgentRunRegistry()
  assert.deepEqual(await registry.wait(undefined, { timeoutMs: 10 }), { runs: [], timedOut: false })

  const control = controlledRunner()
  launch(registry, control.runner)
  launch(registry, control.runner)
  await tick()
  const waiting = registry.wait(undefined, { timeoutMs: 1000 })
  control.finish(0)
  control.finish(1)
  assert.equal((await waiting).runs.length, 2)
})

test('wait stops early when its own signal aborts, without stopping the runs', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const run = launch(registry, control.runner)
  await tick()

  const abort = new AbortController()
  const waiting = registry.wait([run.id], { timeoutMs: 60000, signal: abort.signal })
  abort.abort()
  const result = await waiting
  assert.equal(result.timedOut, true)
  assert.equal(registry.get(run.id)?.state, 'running')
  control.finish(0)
  await run.done
  await registry.awaitFinishBarriers(run.id)
  await new Promise((resolve) => setImmediate(resolve))
})

test('stopAll cancels every unfinished run', async () => {
  const registry = new AgentRunRegistry({ limits: { maxConcurrent: 1 } })
  const control = controlledRunner()
  const a = launch(registry, control.runner)
  const b = launch(registry, control.runner)
  await tick()
  registry.stopAll()
  assert.equal((await a.done).state, 'cancelled')
  assert.equal((await b.done).state, 'cancelled')
})

// ── delegation tool ──────────────────────────────────────────────────────

test('the delegation tool offers an optional background flag', () => {
  const tool = buildAgentTool(WRAPPER, async () => ({ text: 'x', toolCalls: 0 }))
  const parameters = tool.parameters as {
    required: string[]
    properties: Record<string, { type: string }>
  }
  assert.deepEqual(parameters.required, ['task'])
  assert.equal(parameters.properties.background.type, 'boolean')
})

test('a background delegation returns its run id at once and keeps running', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const tool = buildAgentTool(WRAPPER, control.runner, registry)

  const result = await executeTool(tool, 'call', { task: 'align reads', background: true })
  assert.equal(result.isError, undefined)
  const details = result.details as { kind: string; agent: string; runId: string }
  assert.equal(details.kind, 'agent_started')
  assert.equal(details.agent, 'Wrapper')
  assert.match(JSON.stringify(result.content), new RegExp(details.runId))
  assert.equal(registry.get(details.runId)?.state, 'running')
  assert.equal(registry.get(details.runId)?.background, true)

  control.finish(0, 'aligned')
  assert.equal(
    (await registry.wait([details.runId], { timeoutMs: 1000 })).runs[0].report,
    'aligned'
  )
})

test('a background run does not push updates through the finished tool call', async () => {
  const registry = new AgentRunRegistry()
  const updates: string[] = []
  const gate = deferred<AgentRunResult>()
  let emit: ((line: string) => void) | undefined
  const tool = buildAgentTool(
    WRAPPER,
    async ({ onProgress }) => {
      emit = (line) => onProgress?.(line)
      return gate.promise
    },
    registry
  )
  await executeTool(tool, 'call', { task: 'go', background: true }, (partial) => {
    const first = partial.content[0]
    updates.push(first?.type === 'text' ? first.text : '')
  })
  await tick()
  emit?.('late progress')
  gate.resolve({ text: 'ok', toolCalls: 0 })
  assert.deepEqual(updates, [])
})

test('a foreground delegation waits for the report, as before', async () => {
  const registry = new AgentRunRegistry()
  const result = await executeTool(
    buildAgentTool(
      WRAPPER,
      async () => ({
        text: '<phi_agent_result>{"status":"completed","missingInputs":[]}</phi_agent_result>\nreport',
        toolCalls: 2
      }),
      registry
    ),
    'call',
    { task: 'go' }
  )
  assert.deepEqual(result.details, {
    kind: 'agent_result',
    agent: 'Wrapper',
    status: 'completed',
    missingInputs: [],
    toolCalls: 2
  })
  assert.equal(registry.list()[0].background, false)
})

test('parallel delegations in the same turn run together and share the concurrency limit', async () => {
  const registry = new AgentRunRegistry({ limits: { maxConcurrent: 2 } })
  const control = controlledRunner()
  const tool = buildAgentTool(WRAPPER, control.runner, registry)
  const calls = [1, 2, 3].map((n) => executeTool(tool, `call-${n}`, { task: `task ${n}` }))
  await tick()
  assert.equal(control.started.length, 2)
  control.finish(0)
  await tick()
  assert.equal(control.started.length, 3)
  control.finish(1)
  control.finish(2)
  const results = await Promise.all(calls)
  assert.ok(results.every((result) => result.isError === undefined))
})

test('the delegation tool reports a run limit as an error instead of throwing', async () => {
  const registry = new AgentRunRegistry({ limits: { maxRuns: 1 } })
  const tool = buildAgentTool(WRAPPER, async () => ({ text: 'x', toolCalls: 0 }), registry)
  await executeTool(tool, 'call', { task: 'one' })
  const result = await executeTool(tool, 'call', { task: 'two' })
  assert.equal(result.isError, true)
  assert.match(JSON.stringify(result.content), /limit/i)
})

// ── run management tools ─────────────────────────────────────────────────

function toolByName(registry: AgentRunRegistry, name: string): PhiTool {
  const tool = buildAgentRunTools(registry).find((candidate) => candidate.name === name)
  assert.ok(tool, `missing tool ${name}`)
  return tool
}

const textOf = (result: { content: unknown }): string =>
  (result.content as Array<{ text: string }>).map((part) => part.text).join('')

test('the run management tools are always visible to the leader and need no approval', () => {
  const tools = buildAgentRunTools(new AgentRunRegistry())
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['agent_status', 'agent_wait', 'agent_steer', 'agent_stop']
  )
  for (const tool of tools) {
    assert.equal(tool.approval, 'read')
    assert.equal((tool as { loadMode?: string }).loadMode, 'essential')
  }
})

test('agent_status lists every run, or shows one run with its report', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const running = launch(registry, control.runner, { background: true, task: 'align reads' })
  const finished = launch(registry, async () => ({ text: 'FastQC is clean.', toolCalls: 1 }))
  await finished.done
  await tick()

  const list = textOf(await executeTool(toolByName(registry, 'agent_status'), 'c', {}))
  assert.match(list, new RegExp(`${running.id}.*Wrapper.*running`))
  assert.match(list, new RegExp(`${finished.id}.*Wrapper.*done`))

  const one = textOf(
    await executeTool(toolByName(registry, 'agent_status'), 'c', { id: finished.id })
  )
  assert.match(one, /FastQC is clean\./)

  const missing = await executeTool(toolByName(registry, 'agent_status'), 'c', {
    id: 'run_nope'
  })
  assert.equal(missing.isError, true)

  control.finish(0)
  await running.done
})

test('agent_status says so when no agent has run yet', async () => {
  const text = textOf(
    await executeTool(toolByName(new AgentRunRegistry(), 'agent_status'), 'c', {})
  )
  assert.match(text, /No agent runs/i)
})

test('agent_wait returns finished reports and flags what is still running', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const a = launch(registry, control.runner, { background: true })
  const b = launch(registry, control.runner, { background: true })
  await tick()
  control.finish(0, 'Alpha report')

  const partial = textOf(
    await executeTool(toolByName(registry, 'agent_wait'), 'c', {
      ids: [a.id, b.id],
      timeout_seconds: 0.01
    })
  )
  assert.match(partial, /Alpha report/)
  assert.match(partial, /still running/i)

  control.finish(1, 'Beta report')
  const full = textOf(
    await executeTool(toolByName(registry, 'agent_wait'), 'c', { ids: [a.id, b.id] })
  )
  assert.match(full, /Beta report/)
  assert.doesNotMatch(full, /still running/i)
})

test('agent_wait rejects an unknown id', async () => {
  const result = await executeTool(toolByName(new AgentRunRegistry(), 'agent_wait'), 'c', {
    ids: ['run_nope']
  })
  assert.equal(result.isError, true)
})

test('agent_steer delivers the message to a running agent and rejects a bad request', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const run = launch(registry, control.runner, { background: true })
  await tick()

  const tool = toolByName(registry, 'agent_steer')
  const ok = await executeTool(tool, 'c', { id: run.id, message: 'skip the QC step' })
  assert.equal(ok.isError, undefined)
  assert.deepEqual(control.steered, ['skip the QC step'])

  assert.equal((await executeTool(tool, 'c', { id: run.id, message: '   ' })).isError, true)
  assert.equal((await executeTool(tool, 'c', { id: 'run_nope', message: 'x' })).isError, true)

  control.finish(0)
  await run.done
  await registry.awaitFinishBarriers(run.id)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await executeTool(tool, 'c', { id: run.id, message: 'late' })).isError, true)
})

test('agent_stop cancels a running agent', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const run = launch(registry, control.runner, { background: true })
  await tick()

  const tool = toolByName(registry, 'agent_stop')
  const stopped = await executeTool(tool, 'c', { id: run.id })
  assert.equal(stopped.isError, undefined)
  assert.equal((await run.done).state, 'cancelled')

  const again = await executeTool(tool, 'c', { id: run.id })
  assert.equal(again.isError, true)
})

// ── runner control channel ───────────────────────────────────────────────

function steerableSession(): AgentSessionLike & { steered: string[] } {
  const listeners = new Set<(event: PhiAgentEvent) => void>()
  const steered: string[] = []
  return {
    steered,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    prompt: async () => undefined,
    async steer(text: string) {
      steered.push(text)
    },
    abort: async () => undefined,
    dispose: async () => undefined,
    getLastAssistantMessage: () => ({ stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] })
  }
}

test('cancellation during specialist session creation disposes it without prompting', async () => {
  const controller = new AbortController()
  const ready = deferred<AgentSessionLike>()
  const entered = deferred<void>()
  let prompts = 0
  let disposed = 0
  const session = steerableSession()
  session.prompt = async () => {
    prompts += 1
  }
  session.dispose = async () => {
    disposed += 1
  }
  const running = createAgentRunner({
    agent: 'Wrapper',
    createSession: async () => {
      entered.resolve()
      return ready.promise
    }
  })({ task: 'go', signal: controller.signal })
  const rejected = assert.rejects(running, AgentCancelledError)
  await entered.promise
  controller.abort()
  ready.resolve(session)
  await rejected
  assert.equal(prompts, 0)
  assert.equal(disposed, 1)
})

test('cancellation from the control hook never starts a specialist prompt', async () => {
  const controller = new AbortController()
  let prompts = 0
  let disposed = 0
  const session = steerableSession()
  session.prompt = async () => {
    prompts += 1
  }
  session.dispose = async () => {
    disposed += 1
  }
  await assert.rejects(
    createAgentRunner({ agent: 'Wrapper', createSession: async () => session })({
      task: 'go',
      signal: controller.signal,
      onControl: () => controller.abort()
    }),
    AgentCancelledError
  )
  assert.equal(prompts, 0)
  assert.equal(disposed, 1)
})

test('the runner gives specialist session creation the agent-run abort signal', async () => {
  const controller = new AbortController()
  const session = steerableSession()
  let received: AbortSignal | undefined
  await createAgentRunner({
    agent: 'Wrapper',
    createSession: async (request) => {
      received = request.signal
      return session
    }
  })({ task: 'go', signal: controller.signal })
  assert.ok(received)
  assert.equal(received.aborted, false)
  controller.abort()
  assert.equal(received.aborted, true)
})

test('the runner wraps steered text in <phi_steer> so leading slashes cannot trigger commands', async () => {
  const session = steerableSession()
  const controls: Array<{
    steer: (text: string, source?: 'user' | 'main_agent') => Promise<void>
  }> = []
  await createAgentRunner({ agent: 'Wrapper', createSession: async () => session })({
    task: 'go',
    onControl: (control) => controls.push(control)
  })
  assert.equal(controls.length, 1)
  await controls[0].steer('/Users/alice/data.fastq')
  await controls[0].steer('/help check output', 'user')
  assert.deepEqual(session.steered, [
    '<phi_steer source="main_agent">\n/Users/alice/data.fastq\n</phi_steer>',
    '<phi_steer source="user">\n/help check output\n</phi_steer>'
  ])
  for (const payload of session.steered) {
    assert.equal(payload.startsWith('/'), false)
  }
})

test('a session without steer support rejects steering with a clear message', async () => {
  const session = steerableSession()
  delete (session as { steer?: unknown }).steer
  let control: { steer: (text: string) => Promise<void> } | undefined
  await createAgentRunner({ agent: 'Wrapper', createSession: async () => session })({
    task: 'go',
    onControl: (c) => {
      control = c
    }
  })
  await assert.rejects(control!.steer('x'), /cannot be steered/i)
})

// ── leader prompt ────────────────────────────────────────────────────────

test('the leader prompt teaches background delegation and stop coordination', () => {
  const prompt = buildAgentLeaderPrompt([WRAPPER])
  assert.match(prompt, /background: true/)
  assert.match(prompt, /<phi_agent_run_finished>/)
  assert.match(prompt, /agent_stop/)
})

// ── listeners and read receipts (drive the automatic wake-up) ────────────

test('listeners hear about every run that ends, however it ends', async () => {
  const registry = new AgentRunRegistry()
  const seen: string[] = []
  registry.subscribe({ onFinish: (run) => seen.push(`${run.id}:${run.state}`) })

  await launch(registry, async () => ({ text: 'ok', toolCalls: 0 })).done
  await launch(registry, async () => {
    throw new Error('boom')
  }).done
  const control = controlledRunner()
  const stopped = launch(registry, control.runner)
  await tick()
  registry.stop(stopped.id)
  await stopped.done

  assert.deepEqual(seen, ['run_1:done', 'run_2:error', 'run_3:cancelled'])
})

test('a listener that throws neither breaks the run nor the other listeners', async () => {
  const registry = new AgentRunRegistry()
  const seen: string[] = []
  registry.subscribe({
    onFinish: () => {
      throw new Error('listener bug')
    }
  })
  registry.subscribe({ onFinish: (run) => seen.push(run.id) })
  const run = await launch(registry, async () => ({ text: 'ok', toolCalls: 0 })).done
  assert.equal(run.state, 'done')
  assert.deepEqual(seen, ['run_1'])
})

test('unsubscribing stops the notifications', async () => {
  const registry = new AgentRunRegistry()
  const seen: string[] = []
  const unsubscribe = registry.subscribe({ onFinish: (run) => seen.push(run.id) })
  unsubscribe()
  await launch(registry, async () => ({ text: 'ok', toolCalls: 0 })).done
  assert.deepEqual(seen, [])
})

test('markReported flags a finished run once and tells the listeners', async () => {
  const registry = new AgentRunRegistry()
  const reported: string[] = []
  registry.subscribe({ onReported: (run) => reported.push(run.id) })
  const control = controlledRunner()
  const running = launch(registry, control.runner)
  await tick()

  assert.equal(registry.markReported(running.id), false, 'a running run has no report to hand over')
  assert.equal(registry.markReported('run_missing'), false)

  control.finish(0)
  await running.done
  assert.equal(registry.markReported(running.id), true)
  assert.equal(registry.markReported(running.id), false, 'only the first hand-over counts')
  assert.equal(registry.get(running.id)?.reported, true)
  assert.deepEqual(reported, [running.id])
})

test('agent_wait and agent_status <id> hand a finished run’s report over; the plain list does not', async () => {
  const registry = new AgentRunRegistry()
  const a = launch(registry, async () => ({ text: 'A done', toolCalls: 0 }), { background: true })
  const b = launch(registry, async () => ({ text: 'B done', toolCalls: 0 }), { background: true })
  const c = launch(registry, async () => ({ text: 'C done', toolCalls: 0 }), { background: true })
  await Promise.all([a.done, b.done, c.done])

  await executeTool(toolByName(registry, 'agent_status'), 'x', {})
  assert.equal(registry.get(a.id)?.reported, undefined)

  await executeTool(toolByName(registry, 'agent_status'), 'x', { id: b.id })
  assert.equal(registry.get(b.id)?.reported, true)

  await executeTool(toolByName(registry, 'agent_wait'), 'x', { ids: [a.id] })
  assert.equal(registry.get(a.id)?.reported, true)
  assert.equal(registry.get(c.id)?.reported, undefined)
})

test('the leader is told that Phi reports a finished background run, so it need not poll', () => {
  assert.match(buildAgentLeaderPrompt([WRAPPER]), /Phi sends you a message with its report/)
})

test('a background start tells the agent not to poll', async () => {
  const registry = new AgentRunRegistry()
  const tool = buildAgentTool(
    WRAPPER,
    async () => new Promise<AgentRunResult>(() => undefined),
    registry
  )
  const result = await executeTool(tool, 'call', { task: 'go', background: true })
  assert.match(JSON.stringify(result.content), /do not poll/)
  assert.match(JSON.stringify(result.content), /agent_stop/)
  registry.stopAll()
})

test('duplicate active Wrapper dispatch is blocked for same wrapper id or task while allowing different wrappers in parallel', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const tool = buildAgentTool(WRAPPER, control.runner, registry)

  const first = await executeTool(tool, 'call-1', {
    task: 'Run nf-core/modules/fastqc on sampleA.fq.gz with outdir results/fastqc',
    background: true
  })
  assert.equal(first.isError, undefined)
  const firstRunId = (first.details as { runId: string }).runId

  // Duplicate targeting the same explicit wrapper id is rejected with the active run id
  const dupByWrapperId = await executeTool(tool, 'call-2', {
    task: 'Please run nf-core/modules/fastqc again on sampleA.fq.gz',
    background: true
  })
  assert.equal(dupByWrapperId.isError, true)
  assert.match(textOf(dupByWrapperId), new RegExp(firstRunId))
  assert.match(textOf(dupByWrapperId), /agent_status[\s\S]*agent_stop/)

  // Package-style alias (module-nf-core-fastqc) maps to the same canonical wrapper id and is rejected
  const dupByPackageId = await executeTool(tool, 'call-2b', {
    task: 'Run module-nf-core-fastqc on sampleA.fq.gz',
    background: true
  })
  assert.equal(dupByPackageId.isError, true)
  assert.match(textOf(dupByPackageId), new RegExp(firstRunId))

  // Duplicate with identical normalized task (even without wrapper id) is rejected
  const plainFirst = await executeTool(tool, 'call-3', {
    task: 'Inspect installed annotation wrappers',
    background: true
  })
  assert.equal(plainFirst.isError, undefined)
  const dupByTask = await executeTool(tool, 'call-4', {
    task: '  inspect   installed ANNOTATION wrappers ',
    background: true
  })
  assert.equal(dupByTask.isError, true)
  assert.match(textOf(dupByTask), /already/)

  // A genuinely different wrapper runs cleanly in parallel
  const differentWrapper = await executeTool(tool, 'call-5', {
    task: 'Run nf-core/modules/multiqc on results/fastqc with outdir results/multiqc',
    background: true
  })
  assert.equal(differentWrapper.isError, undefined)
  assert.equal(control.started.length, 3)

  // Once the first run finishes, launching nf-core/modules/fastqc again succeeds
  control.finish(0, 'fastqc done')
  await registry.wait([firstRunId], { timeoutMs: 1000 })
  const rerunAfterDone = await executeTool(tool, 'call-6', {
    task: 'Run nf-core/modules/fastqc on sampleB.fq.gz with outdir results/fastqc_b',
    background: true
  })
  assert.equal(rerunAfterDone.isError, undefined)

  registry.stopAll()
})

// ── run ids on steps, tool call ids, step listeners (drive the card) ─────

test('a run remembers the tool call that delegated it', async () => {
  const registry = new AgentRunRegistry()
  const run = registry.launch({
    agent: 'Wrapper',
    task: 'go',
    runner: async () => ({ text: 'ok', toolCalls: 0 }),
    background: true,
    toolCallId: 'call-42'
  })
  assert.equal(registry.get(run.id)?.toolCallId, 'call-42')
  assert.equal((await run.done).toolCallId, 'call-42')
})

test('listeners hear every tool step of every run, with the run they belong to', async () => {
  const registry = new AgentRunRegistry()
  const seen: string[] = []
  registry.subscribe({
    onStep: (run, step) => seen.push(`${run.id}:${step.toolName}:${step.status}`)
  })
  await launch(registry, async ({ onToolStep }) => {
    onToolStep?.({ id: 's1', toolName: 'read', status: 'running' })
    onToolStep?.({ id: 's1', toolName: 'read', status: 'done', output: 'x' })
    return { text: 'ok', toolCalls: 1 }
  }).done
  assert.deepEqual(seen, ['run_1:read:running', 'run_1:read:done'])
})

test('a step listener that throws does not break the run', async () => {
  const registry = new AgentRunRegistry()
  registry.subscribe({
    onStep: () => {
      throw new Error('listener bug')
    }
  })
  const run = await launch(registry, async ({ onToolStep }) => {
    onToolStep?.({ id: 's1', toolName: 'read', status: 'running' })
    return { text: 'ok', toolCalls: 1 }
  }).done
  assert.equal(run.state, 'done')
})

test('foreground progress and step updates carry the run id and the tool call id is recorded', async () => {
  const registry = new AgentRunRegistry()
  const updates: Array<{ details: { kind: string; agentRunId?: string } }> = []
  const tool = buildAgentTool(
    WRAPPER,
    async ({ onProgress, onToolStep }) => {
      onProgress?.('reading')
      onToolStep?.({ id: 's1', toolName: 'read', status: 'running' })
      return { text: 'ok', toolCalls: 1 }
    },
    registry
  )
  await executeTool(tool, 'call-7', { task: 'go' }, (partial) => {
    if (
      partial.details &&
      typeof partial.details === 'object' &&
      'kind' in partial.details &&
      typeof partial.details.kind === 'string'
    ) {
      updates.push({
        details: {
          kind: partial.details.kind,
          ...('agentRunId' in partial.details && typeof partial.details.agentRunId === 'string'
            ? { agentRunId: partial.details.agentRunId }
            : {})
        }
      })
    }
  })
  assert.deepEqual(
    updates.map((update) => [update.details.kind, update.details.agentRunId]),
    [
      ['agent_progress', 'run_1'],
      ['agent_step', 'run_1']
    ]
  )
  assert.equal(registry.get('run_1')?.toolCallId, 'call-7')
})

// ── card controls reaching a run in the worker ───────────────────────────

test('controlAgentRun steers a running agent through its session’s registry', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const run = launch(registry, control.runner, { background: true })
  await tick()

  assert.deepEqual(
    await controlAgentRun(registry, 'steer', { runId: run.id, message: 'use hg38' }),
    { ok: true }
  )
  assert.deepEqual(control.steered, ['use hg38'])
  control.finish(0)
  await run.done
  await registry.awaitFinishBarriers(run.id)
  await new Promise((resolve) => setImmediate(resolve))
})

test('controlAgentRun stops a running agent', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const run = launch(registry, control.runner, { background: true })
  await tick()

  assert.deepEqual(await controlAgentRun(registry, 'stop', { runId: run.id }), { ok: true })
  assert.equal((await run.done).state, 'cancelled')
})

test('controlAgentRun explains why a run cannot be controlled', async () => {
  const registry = new AgentRunRegistry()
  const done = launch(registry, async () => ({ text: 'ok', toolCalls: 0 }))
  await done.done

  await assert.rejects(
    controlAgentRun(undefined, 'steer', { runId: 'run_1', message: 'x' }),
    /no longer running/i
  )
  await assert.rejects(controlAgentRun(registry, 'stop', { runId: done.id }), /already finished/i)
  await assert.rejects(
    controlAgentRun(registry, 'steer', { runId: done.id, message: 'x' }),
    /already finished/i
  )
  await assert.rejects(controlAgentRun(registry, 'stop', { runId: 'run_nope' }), /Unknown run/)
  await assert.rejects(controlAgentRun(registry, 'steer', { runId: done.id }), /message/)
  await assert.rejects(controlAgentRun(registry, 'stop', {}), /runId/)
})

// ── timing steps: the SDK's events carry no time ─────────────────────────

function emittingSession(script: (emit: (event: PhiAgentEvent) => void) => void): AgentSessionLike {
  const listeners = new Set<(event: PhiAgentEvent) => void>()
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    prompt: async () => {
      script((event) => listeners.forEach((listener) => listener(event)))
    },
    abort: async () => undefined,
    dispose: async () => undefined,
    getLastAssistantMessage: () => ({ stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] })
  }
}

test('the runner times a step itself, since the SDK’s events carry no time', async () => {
  const clock = ['2026-09-20T10:00:00.000Z', '2026-09-20T10:00:05.000Z', '2026-09-20T10:00:09.000Z']
  let tick = 0
  const steps: Array<{ id: string; status: string; createdAt?: string; completedAt?: string }> = []
  await createAgentRunner({
    agent: 'Wrapper',
    now: () => clock[Math.min(tick++, clock.length - 1)],
    createSession: async () =>
      emittingSession((emit) => {
        emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: {} })
        emit({
          type: 'tool_execution_update',
          toolCallId: 't1',
          toolName: 'bash',
          partialResult: 'x'
        })
        emit({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', result: 'done' })
      })
  })({ task: 'go', onToolStep: (step) => steps.push(step) })

  const [start, update, end] = steps
  assert.equal(start.createdAt, '2026-09-20T10:00:00.000Z')
  assert.equal(update.createdAt, '2026-09-20T10:00:00.000Z', 'an update keeps the step’s own start')
  assert.equal(end.createdAt, '2026-09-20T10:00:00.000Z')
  assert.equal(end.completedAt, '2026-09-20T10:00:05.000Z')
})

test('a time the event already carries is used as it is', async () => {
  const steps: Array<{ createdAt?: string; completedAt?: string }> = []
  await createAgentRunner({
    agent: 'Wrapper',
    now: () => '2099-01-01T00:00:00.000Z',
    createSession: async () =>
      emittingSession((emit) => {
        emit({
          type: 'tool_execution_start',
          toolCallId: 't1',
          toolName: 'bash',
          args: {},
          createdAt: '2026-01-01T00:00:00.000Z'
        })
        emit({
          type: 'tool_execution_end',
          toolCallId: 't1',
          toolName: 'bash',
          result: 'x',
          createdAt: '2026-01-01T00:00:03.000Z'
        })
      })
  })({ task: 'go', onToolStep: (step) => steps.push(step) })
  assert.equal(steps[0].createdAt, '2026-01-01T00:00:00.000Z')
  assert.equal(steps[1].completedAt, '2026-01-01T00:00:03.000Z')
})

// ── structured cancellation attribution ──────────────────────────────────

test('cancellation attribution records actor and trimmed bounded reason across all cancel paths', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()

  // 1. agent_stop -> actor: 'main_agent' with optional trimmed & clamped reason
  const runMain = launch(registry, control.runner, { background: true })
  await tick()
  const stopTool = toolByName(registry, 'agent_stop')
  const longReason = `  superseded by new analysis ${'a'.repeat(300)}  `
  const stopped = await executeTool(stopTool, 'c1', { id: runMain.id, reason: longReason })
  assert.equal(stopped.isError, undefined)
  const mainSnap = await runMain.done
  assert.equal(mainSnap.state, 'cancelled')
  assert.equal(mainSnap.cancelActor, 'main_agent')
  assert.ok(mainSnap.cancelReason && mainSnap.cancelReason.length <= 240)
  assert.match(mainSnap.cancelReason, /^superseded by new analysis/)

  // 2. controlAgentRun never fabricates 'user' when cancelActor is omitted or invalid, and preserves valid actor/reason
  const runOmittedActor = launch(registry, control.runner, { background: true })
  const runExplicitUser = launch(registry, control.runner, { background: true })
  const runSessionAbort = launch(registry, control.runner, { background: true })
  const runInvalidActor = launch(registry, control.runner, { background: true })
  await tick()
  await controlAgentRun(registry, 'stop', {
    runId: runOmittedActor.id,
    cancelReason: 'orphan reason'
  })
  await controlAgentRun(registry, 'stop', { runId: runExplicitUser.id, cancelActor: 'user' })
  await controlAgentRun(registry, 'stop', {
    runId: runSessionAbort.id,
    cancelActor: 'session_abort',
    cancelReason: 'user hit stop'
  })
  await controlAgentRun(registry, 'stop', {
    runId: runInvalidActor.id,
    cancelActor: 'bogus_actor',
    cancelReason: '  '
  })
  assert.equal((await runOmittedActor.done).cancelActor, undefined)
  assert.equal((await runOmittedActor.done).cancelReason, undefined)
  assert.equal((await runExplicitUser.done).cancelActor, 'user')
  assert.equal((await runExplicitUser.done).cancelReason, undefined)
  const abortSnap = await runSessionAbort.done
  assert.equal(abortSnap.cancelActor, 'session_abort')
  assert.equal(abortSnap.cancelReason, 'user hit stop')
  const fallbackSnap = await runInvalidActor.done
  assert.equal(fallbackSnap.cancelActor, undefined)
  assert.equal(fallbackSnap.cancelReason, undefined)

  // 3. stopAll propagates session_abort / session_dispose
  const runDispose = launch(registry, control.runner, { background: true })
  await tick()
  registry.stopAll({ actor: 'session_dispose' })
  assert.equal((await runDispose.done).cancelActor, 'session_dispose')

  // 4. foreground parent signal abort -> parent_signal
  const ac = new AbortController()
  const runParent = launch(registry, control.runner, { signal: ac.signal })
  await tick()
  ac.abort()
  assert.equal((await runParent.done).cancelActor, 'parent_signal')

  // 5. first explicit cause wins, while an unattributed stop does not block a subsequent explicit cause before settlement
  let finishSlowAbort!: () => void
  const slowAbort = new Promise<void>((resolve) => {
    finishSlowAbort = resolve
  })
  const runFirstWins = launch(
    registry,
    async ({ signal }) => {
      await new Promise<void>((resolve) =>
        signal?.addEventListener('abort', () => resolve(), { once: true })
      )
      await slowAbort
      throw new AgentCancelledError('Wrapper')
    },
    { background: true }
  )
  let finishSlowUnattributed!: () => void
  const slowUnattributed = new Promise<void>((resolve) => {
    finishSlowUnattributed = resolve
  })
  const runUnattributedFirst = launch(
    registry,
    async ({ signal }) => {
      await new Promise<void>((resolve) =>
        signal?.addEventListener('abort', () => resolve(), { once: true })
      )
      await slowUnattributed
      throw new AgentCancelledError('Wrapper')
    },
    { background: true }
  )
  await tick()
  assert.equal(registry.stop(runFirstWins.id, { actor: 'user', reason: 'clicked stop' }), true)
  assert.equal(
    registry.stop(runFirstWins.id, { actor: 'session_dispose', reason: 'closing' }),
    true
  )
  await controlAgentRun(registry, 'stop', { runId: runUnattributedFirst.id })
  registry.stopAll({ actor: 'session_abort' })
  finishSlowAbort()
  finishSlowUnattributed()
  const firstWinsSnap = await runFirstWins.done
  assert.equal(firstWinsSnap.cancelActor, 'user')
  assert.equal(firstWinsSnap.cancelReason, 'clicked stop')
  const unattributedThenAbortSnap = await runUnattributedFirst.done
  assert.equal(unattributedThenAbortSnap.cancelActor, 'session_abort')
})

test('leader prompt teaches agent_stop before switching routes', () => {
  const prompt = buildAgentLeaderPrompt([WRAPPER])
  assert.match(prompt, /switching routes, call `agent_stop` first/i)
})

test('KernelAgentRunCoordinator forwards optional cancel cause to worker agentRun.stop', async () => {
  const calls: Array<{ method: string; params: unknown }> = []
  const coordinator = new KernelAgentRunCoordinator(
    '/tmp/phi-coord-test',
    async (method, params) => {
      calls.push({ method, params })
      return { ok: true }
    },
    () => undefined
  )
  await coordinator.stop('sess-1', 'run_1')
  await coordinator.stop('sess-1', 'run_2', { actor: 'session_abort' })
  await coordinator.stop('sess-1', 'run_3', { actor: 'session_dispose', reason: 'app exit' })

  assert.deepEqual(calls, [
    { method: 'agentRun.stop', params: { sessionId: 'sess-1', runId: 'run_1' } },
    {
      method: 'agentRun.stop',
      params: { sessionId: 'sess-1', runId: 'run_2', cancelActor: 'session_abort' }
    },
    {
      method: 'agentRun.stop',
      params: {
        sessionId: 'sess-1',
        runId: 'run_3',
        cancelActor: 'session_dispose',
        cancelReason: 'app exit'
      }
    }
  ])
})

// ── Module 1 & Module 3 hardening ────────────────────────────────────────

test('stop fires onCancelling synchronously before abort, sets isStopping, and stopAndSettle reports settled vs still terminating', async () => {
  const registry = new AgentRunRegistry()
  const order: string[] = []
  let onCancellingCount = 0
  registry.subscribe({
    onCancelling: (run) => {
      onCancellingCount += 1
      order.push(`onCancelling:${run.id}:${run.state}`)
      assert.equal(registry.isStopping(run.id), true)
    }
  })

  // 1. Run that cancels quickly and settles with cleanupPromise
  const cleanupGate = deferred<void>()
  const fastRun = launch(
    registry,
    async ({ signal, runId }) => {
      signal?.addEventListener(
        'abort',
        () => {
          order.push(`abort:${runId}`)
          registry.trackCleanup(runId!, cleanupGate.promise)
        },
        { once: true }
      )
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()))
      throw new AgentCancelledError('Wrapper')
    },
    { background: true }
  )
  await tick()

  const settlePromise = registry.stopAndSettle(fastRun.id, { actor: 'main_agent' }, 500)
  // Calling stop a second time while stopping must not re-fire onCancelling.
  registry.stop(fastRun.id, { actor: 'user' })
  assert.equal(onCancellingCount, 1)
  assert.deepEqual(order, [`onCancelling:${fastRun.id}:running`, `abort:${fastRun.id}`])
  await assert.rejects(registry.steer(fastRun.id, 'too late'), /stopping/i)
  cleanupGate.resolve()
  const fastResult = await settlePromise
  assert.deepEqual(fastResult, { stopped: true, settled: true, state: 'cancelled' })
  assert.equal(registry.isStopping(fastRun.id), false)

  // 2. Stubborn run that ignores abort longer than graceMs -> settled: false
  const stuckGate = deferred<AgentRunResult>()
  const slowRun = launch(registry, () => stuckGate.promise, { background: true })
  await tick()
  const slowResult = await registry.stopAndSettle(slowRun.id, { actor: 'main_agent' }, 25)
  assert.deepEqual(slowResult, { stopped: true, settled: false, state: 'running' })
  assert.equal(registry.isStopping(slowRun.id), true)
  stuckGate.reject(new AgentCancelledError('Wrapper'))
  await slowRun.done
  assert.equal(registry.isStopping(slowRun.id), false)
})

test('agent_stop returns honest settled vs still-terminating messages', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const fast = launch(registry, control.runner, { background: true })
  await tick()

  const stopTool = toolByName(registry, 'agent_stop')
  const fastText = textOf(await executeTool(stopTool, 'c-fast', { id: fast.id }))
  assert.match(fastText, /confirmed cancelled and cleaned up/i)

  const stuckGate = deferred<AgentRunResult>()
  const stuck = launch(registry, () => stuckGate.promise, { background: true })
  await tick()
  const fakeShortGraceRegistry = {
    get: (id: string) => registry.get(id),
    list: () => registry.list(),
    stop: (id: string, cause?: { actor: 'main_agent'; reason?: string }) =>
      registry.stop(id, cause),
    stopAndSettle: (id: string, cause?: { actor: 'main_agent'; reason?: string }) =>
      registry.stopAndSettle(id, cause, 15),
    markReported: (id: string) => registry.markReported(id),
    steer: (id: string, message: string, source?: 'user' | 'main_agent') =>
      registry.steer(id, message, source),
    wait: (ids: string[] | undefined, opts: { timeoutMs: number }) => registry.wait(ids, opts)
  }
  const shortGraceStop = buildAgentRunTools(fakeShortGraceRegistry).find(
    (candidate) => candidate.name === 'agent_stop'
  )!
  const stuckText = textOf(await executeTool(shortGraceStop, 'c-stuck', { id: stuck.id }))
  assert.match(stuckText, /still terminating in-flight processes/i)
  stuckGate.reject(new AgentCancelledError('Wrapper'))
  await stuck.done
})

test('KernelAgentRunCoordinator listener cancels pending interactions when agent_stop stops a run directly', async () => {
  const cancelled: Array<{ sessionId: string; agentRunId: string; reason: string }> = []
  const coordinator = new KernelAgentRunCoordinator(
    '/tmp/phi-coord-deadlock-test',
    async () => ({ ok: true }),
    () => undefined
  )
  coordinator.bind({
    cancelAgentRunInteractions(sessionId: string, agentRunId: string, reason: string) {
      cancelled.push({ sessionId, agentRunId, reason })
    },
    emitEvent: () => undefined
  } as never)

  const registry = new AgentRunRegistry()
  registry.subscribe(coordinator.listener('sess-kernel'))

  const approvalGate = deferred<void>()
  const run = launch(
    registry,
    async ({ signal, runId }) => {
      // Simulate a specialist blocked on a kernel interaction that only unblocks when
      // cancelAgentRunInteractions runs.
      const unblocked = new Promise<void>((resolve) => {
        const poll = setInterval(() => {
          if (cancelled.some((entry) => entry.agentRunId === runId)) {
            clearInterval(poll)
            resolve()
          }
        }, 5)
        poll.unref?.()
      })
      await Promise.race([approvalGate.promise, unblocked])
      if (signal?.aborted) throw new AgentCancelledError('Wrapper')
      return { text: 'unexpected', toolCalls: 0 }
    },
    { background: true }
  )
  await tick()

  const stopTool = toolByName(registry, 'agent_stop')
  const response = textOf(await executeTool(stopTool, 'c-stop', { id: run.id }))
  assert.match(response, /confirmed cancelled/i)
  assert.equal((await run.done).state, 'cancelled')
  assert.ok(
    cancelled.some(
      (entry) =>
        entry.sessionId === 'sess-kernel' &&
        entry.agentRunId === run.id &&
        entry.reason === 'agent run stopped'
    )
  )
})

test('agent_status shows step elapsed time and pending steers, agent_steer warns on long-running tools, and message_end(steering) decrements pendingSteerCount', async () => {
  let now = Date.now()
  const registry = new AgentRunRegistry({ now: () => now })
  let emit!: (event: PhiAgentEvent) => void
  const promptGate = deferred<void>()
  const session: AgentSessionLike = {
    subscribe(listener) {
      emit = listener
      return () => undefined
    },
    prompt: async () => promptGate.promise,
    steer: async () => undefined,
    abort: async () => undefined,
    dispose: async () => undefined,
    getLastAssistantMessage: () => ({ stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] })
  }

  const run = launch(
    registry,
    createAgentRunner({ agent: 'Wrapper', createSession: async () => session }),
    { background: true }
  )
  await tick()

  // Simulate a tool that started 2m15s ago so agent_status and agent_steer both observe it.
  now = Date.now() - 135_000
  emit({
    type: 'tool_execution_start',
    toolCallId: 'step-long',
    toolName: 'bash',
    args: { command: 'curl -O huge.fastq.gz' }
  })
  const startedAt = registry.get(run.id)?.currentStepStartedAt
  assert.equal(startedAt, now)

  // Streaming update on the same step id preserves currentStepStartedAt.
  now += 20_000
  emit({
    type: 'tool_execution_update',
    toolCallId: 'step-long',
    toolName: 'bash',
    partialResult: '50%'
  })
  assert.equal(registry.get(run.id)?.currentStepStartedAt, startedAt)

  // Steer while tool has been running > 30s -> explicit blocking warning + pendingSteerCount = 1.
  const steerTool = toolByName(registry, 'agent_steer')
  const steerText = textOf(
    await executeTool(steerTool, 'c-steer', { id: run.id, message: 'switch to chr1' })
  )
  assert.match(steerText, /will NOT interrupt the running command/i)
  assert.match(steerText, /agent_stop/)
  assert.equal(registry.get(run.id)?.pendingSteerCount, 1)

  const statusText = textOf(
    await executeTool(toolByName(registry, 'agent_status'), 'c-status', { id: run.id })
  )
  assert.match(statusText, /doing: bash curl -O huge\.fastq\.gz \(running 2m15s\)/)
  assert.match(statusText, /pending steers: 1 \(queued until current tool finishes\)/)

  // Tool finishes -> currentStepStartedAt cleared.
  emit({
    type: 'tool_execution_end',
    toolCallId: 'step-long',
    toolName: 'bash',
    result: 'done'
  })
  assert.equal(registry.get(run.id)?.currentStepStartedAt, undefined)

  // Steering user message consumed -> pendingSteerCount decrements to 0.
  emit({
    type: 'message_end',
    message: { role: 'user', steering: true, content: 'switch to chr1' } as never
  })
  assert.equal(registry.get(run.id)?.pendingSteerCount, 0)

  promptGate.resolve()
  const finished = await run.done
  assert.equal(finished.pendingSteerCount, undefined)
  assert.equal(finished.currentStepStartedAt, undefined)
})

test('agent_wait description and timeout output discourage polling loops in favor of <phi_agent_run_finished>', async () => {
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const run = launch(registry, control.runner, { background: true })
  await tick()

  const waitTool = toolByName(registry, 'agent_wait')
  assert.match(waitTool.description, /<phi_agent_run_finished>/)
  assert.doesNotMatch(waitTool.description, /you can wait again/i)

  const timedOutText = textOf(
    await executeTool(waitTool, 'c-wait', { ids: [run.id], timeout_seconds: 0.01 })
  )
  assert.match(timedOutText, /<phi_agent_run_finished>/)
  assert.match(timedOutText, /do not call agent_wait in a loop/i)
  assert.doesNotMatch(timedOutText, /Wait again/i)

  control.finish(0)
  await run.done
  await registry.awaitFinishBarriers(run.id)
  await new Promise((resolve) => setImmediate(resolve))
})

test('AgentRunRegistry writeLeases lifecycle and buildAgentTool write_paths block overlapping General dispatches and stay synced with steerEpoch', async () => {
  const GENERAL: PhiAgentDefinition = {
    name: 'General',
    description: 'General-purpose agent.',
    tools: ['read', 'bash', 'write'],
    skills: [],
    systemPrompt: 'You are General.',
    source: 'phi',
    filePath: '/agents/General.md',
    visibility: 'entry',
    warnings: []
  }
  const registry = new AgentRunRegistry()
  const control = controlledRunner()
  const generalTool = buildAgentTool(GENERAL, control.runner, registry, { random: () => 0 })

  const first = await executeTool(generalTool, 'g-1', {
    task: 'Download cohort A FASTQs',
    write_paths: ['  data/cohort_a  ', '', 'results/cohort_a'],
    background: true
  })
  assert.equal(first.isError, undefined)
  const firstId = (first.details as { runId: string }).runId
  assert.ok(registry.writeLeases.get(firstId)?.hardTargets.has('data/cohort_a'))
  assert.ok(registry.writeLeases.get(firstId)?.hardTargets.has('results/cohort_a'))

  // Overlapping General dispatch via write_paths is blocked naming the active run and control tools
  const overlapPath = await executeTool(generalTool, 'g-2', {
    task: 'Repair cohort A sample 1',
    write_paths: ['data/cohort_a/srr1'],
    background: true
  })
  assert.equal(overlapPath.isError, true)
  assert.match(textOf(overlapPath), new RegExp(firstId))
  assert.match(textOf(overlapPath), /agent_status[\s\S]*agent_steer[\s\S]*agent_stop/)

  // Identical General task is also blocked
  const dupTask = await executeTool(generalTool, 'g-3', {
    task: '  download   cohort A fastqs ',
    background: true
  })
  assert.equal(dupTask.isError, true)
  assert.match(textOf(dupTask), new RegExp(firstId))

  // Disjoint General dispatch succeeds in parallel
  const disjoint = await executeTool(generalTool, 'g-4', {
    task: 'Download cohort B FASTQs',
    write_paths: ['data/cohort_b'],
    background: true
  })
  assert.equal(disjoint.isError, undefined)
  const secondId = (disjoint.details as { runId: string }).runId

  // registry.steer keeps lease.steerEpoch in lockstep with snapshot.steerEpoch
  await registry.steer(firstId, 'skip low-quality sample')
  assert.equal(registry.get(firstId)?.steerEpoch, 1)
  assert.equal(registry.writeLeases.get(firstId)?.steerEpoch, 1)

  // Finishing releases the write lease immediately so sequential handoff succeeds
  control.finish(0, 'cohort A complete')
  await registry.wait([firstId], { timeoutMs: 1000 })
  assert.equal(registry.writeLeases.get(firstId), undefined)

  const sequentialHandoff = await executeTool(generalTool, 'g-5', {
    task: 'QC cohort A FASTQs',
    write_paths: ['data/cohort_a'],
    background: true
  })
  assert.equal(sequentialHandoff.isError, undefined)

  // Admission failure in start() rolls back and releases the write lease
  const admissionRegistry = new AgentRunRegistry({
    admission: {
      accept: async () => {
        throw new Error('disk full')
      },
      started: async () => undefined,
      unknown: async () => undefined
    }
  })
  await assert.rejects(
    admissionRegistry.start({
      agent: 'General',
      task: 'Will fail admission',
      explicitWritePaths: ['data/rolled_back'],
      runner: control.runner,
      background: true
    }),
    /disk full/
  )
  assert.equal(admissionRegistry.writeLeases.list().length, 0)

  registry.stop(secondId)
  registry.stopAll()
})

test('registry records bounded recentSteps from progress updates and settles running steps on finish', async () => {
  let time = 1_700_000_000_000
  const registry = new AgentRunRegistry({ now: () => (time += 1000) })
  const run = await registry.start({
    agent: 'Wrapper',
    task: 'Run QC pipeline',
    background: true,
    runner: async ({ onProgress }) => {
      onProgress('read sample_sheet.csv')
      onProgress('wrapper_run fastqc')
      onProgress('wrapper_wait wrun_1')
      return { text: 'QC complete', toolCalls: 3 }
    }
  })
  const settled = await registry.wait([run.id], { timeoutMs: 2000 })
  const done = settled.runs[0]
  assert.ok(done?.recentSteps)
  assert.deepEqual(
    done.recentSteps.map((step) => step.label),
    ['read sample_sheet.csv', 'wrapper_run fastqc', 'wrapper_wait wrun_1']
  )
  assert.ok(done.recentSteps.every((step) => step.status === 'completed'))
  assert.equal(done.lastStep, 'wrapper_wait wrun_1')

  // Failures mark the active running step as failed and cap recentSteps at 50 entries.
  const failingRun = await registry.start({
    agent: 'Wrapper',
    task: 'Stress steps',
    background: true,
    runner: async ({ onProgress }) => {
      for (let i = 1; i <= 60; i += 1) onProgress(`step-${i}`)
      throw new Error('pipeline crashed')
    }
  })
  const failedSettled = await registry.wait([failingRun.id], { timeoutMs: 2000 })
  const failed = failedSettled.runs[0]
  assert.equal(failed?.state, 'error')
  assert.equal(failed?.recentSteps?.length, 50)
  assert.equal(failed?.recentSteps?.[0]?.label, 'step-11')
  assert.equal(failed?.recentSteps?.at(-1)?.label, 'step-60')
  assert.equal(failed?.recentSteps?.at(-1)?.status, 'failed')
})

test('registry replaces same-id tool step when args arrive and marks running step cancelled on stop', async () => {
  let time = 1_700_000_100_000
  const registry = new AgentRunRegistry({ now: () => (time += 1000) })
  const gate = deferred<AgentRunResult>()
  const run = await registry.start({
    agent: 'Wrapper',
    task: 'Inspect QC',
    background: true,
    runner: async ({ onToolStep, signal }) => {
      onToolStep?.({ id: 'tool-1', toolName: 'wrapper_run', status: 'running' })
      onToolStep?.({
        id: 'tool-1',
        toolName: 'wrapper_run',
        status: 'running',
        args: { id: 'fastqc' }
      })
      signal?.addEventListener('abort', () => gate.reject(new AgentCancelledError('Wrapper')), {
        once: true
      })
      return gate.promise
    }
  })
  await tick()
  const mid = registry.get(run.id)
  assert.equal(mid?.recentSteps?.length, 1)
  assert.equal(mid?.recentSteps?.[0]?.label, 'wrapper_run fastqc')
  assert.equal(mid?.recentSteps?.[0]?.status, 'running')

  registry.stop(run.id, { actor: 'user' })
  const cancelled = await run.done
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.recentSteps?.length, 1)
  assert.equal(cancelled.recentSteps?.[0]?.status, 'cancelled')
})
