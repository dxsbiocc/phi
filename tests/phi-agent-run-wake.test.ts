import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgentRunRegistry } from '../src/main/agent/agents/registry'
import { buildAgentRunTools } from '../src/main/agent/agents/run-tools'
import { subscribeToAgentRunNotices } from '../src/main/agent/engine/in-process/agent-run-notices'

import {
  AGENT_RUN_HOST_METHODS,
  agentRunHostHandlers,
  type AgentRunHostDeps
} from '../src/main/agent/agents/run-host'
import { persistHostAgentExecutionEvent } from '../src/main/agent/session/host-agent-execution-persistence'
import {
  ContinuationScheduler,
  MAX_AUTOMATIC_CONTINUATIONS,
  MAX_CONSECUTIVE_FAILURE_CONTINUATIONS,
  continuationLimitNoticeEvent,
  continuationLimitNoticeMessage,
  isFailureContinuationEvent,
  type ContinuationEvent,
  type ContinuationLimitReachedInfo
} from '../src/main/agent/agents/continuation-policy'
import {
  agentRunContinuationPrompt,
  continuationPrompt,
  createPlanRunContinuation,
  planRunContinuationPrompt,
  shouldContinueAfterPlanRun,
  shouldContinueAfterAgentRun
} from '../src/main/agent/agents/run-continue'
import { agentRunNotice, type AgentRunFinishedEvent } from '../src/shared/agentRunNotice'
import type { WrapperRunFinishedEvent } from '../src/shared/wrapperRunNotice'
import type { PlanRunFinishedEvent } from '../src/shared/planRunTypes'

const DONE: AgentRunFinishedEvent = {
  type: 'agent_run_finished',
  agentRunId: 'run_1',
  agent: 'Wrapper',
  state: 'done',
  task: 'Run fastqc on /data/reads',
  elapsedSeconds: 125,
  toolCalls: 6,
  report: 'FastQC finished. Reports are in /data/qc.'
}

const FAILED: AgentRunFinishedEvent = {
  ...DONE,
  agentRunId: 'run_2',
  state: 'error',
  report: undefined,
  error: 'The Wrapper agent failed: model unavailable'
}

// ── notice ───────────────────────────────────────────────────────────────

test('the notice names the agent, the task, the time and the run id', () => {
  const notice = agentRunNotice(DONE)
  assert.equal(notice.title, 'Wrapper 后台任务已完成')
  assert.match(notice.body, /Run fastqc on \/data\/reads/)
  assert.match(notice.body, /2 分 5 秒/)
  assert.match(notice.body, /run_1/)
})

test('the notice displays a General run by symbol without changing its event name', () => {
  const event = { ...DONE, agent: 'Gamma' }
  assert.equal(agentRunNotice(event).title, 'γ 后台任务已完成')
  assert.equal(agentRunNotice(event, 'en').title, 'γ background task completed')
  assert.equal(event.agent, 'Gamma')
})

test('the notice says why a run failed and titles a cancelled one as such', () => {
  const failed = agentRunNotice(FAILED)
  assert.equal(failed.title, 'Wrapper 后台任务失败')
  assert.match(failed.body, /model unavailable/)
  assert.equal(agentRunNotice({ ...DONE, state: 'cancelled' }).title, 'Wrapper 后台任务已取消')
})

test('a long task is shortened in the notice', () => {
  const notice = agentRunNotice({ ...DONE, task: 'x'.repeat(500) })
  assert.ok(notice.body.length < 300)
})

// ── policy ───────────────────────────────────────────────────────────────

test('an ended run wakes the conversation, unless it was cancelled or the wake-up cap is reached', () => {
  assert.deepEqual(shouldContinueAfterAgentRun({ state: 'done', automaticCount: 0 }), {
    continue: true
  })
  assert.deepEqual(shouldContinueAfterAgentRun({ state: 'error', automaticCount: 0 }), {
    continue: true
  })
  assert.deepEqual(shouldContinueAfterAgentRun({ state: 'cancelled', automaticCount: 0 }), {
    continue: false,
    reason: 'cancelled'
  })
  assert.deepEqual(
    shouldContinueAfterAgentRun({ state: 'done', automaticCount: MAX_AUTOMATIC_CONTINUATIONS }),
    { continue: false, reason: 'limit' }
  )
})

test('a completed plan uses the shared automatic continuation cap', () => {
  assert.deepEqual(shouldContinueAfterPlanRun(0), { continue: true })
  assert.deepEqual(shouldContinueAfterPlanRun(MAX_AUTOMATIC_CONTINUATIONS), {
    continue: false,
    reason: 'limit'
  })
})

test('a completed plan run wakes at most once per conversation and run id', () => {
  const woken: string[] = []
  const limited: string[] = []
  const continuePlan = createPlanRunContinuation({
    automaticCount: () => 0,
    wakeConversation: (sessionId, event) => woken.push(`${sessionId}/${event.runId}`),
    onLimit: (sessionId, runId) => limited.push(`${sessionId}/${runId}`)
  })
  const event = {
    type: 'plan_run_finished',
    runId: 'plan-1',
    state: { status: 'completed' }
  } as PlanRunFinishedEvent
  continuePlan('phi-1', event)
  continuePlan('phi-1', event)
  continuePlan('phi-2', event)
  continuePlan('phi-3', { ...event, state: { status: 'stopped' } } as PlanRunFinishedEvent)
  assert.deepEqual(woken, ['phi-1/plan-1', 'phi-2/plan-1'])
  assert.deepEqual(limited, [])
})

// ── prompt ───────────────────────────────────────────────────────────────

test('the wake-up message tells the model it is from Phi and hands over the reports', () => {
  const text = agentRunContinuationPrompt([DONE, FAILED])
  assert.match(text, /^<phi_agent_run_finished>/)
  assert.match(text, /not from the user/)
  assert.match(text, /run_1 · Wrapper · done/)
  assert.match(text, /FastQC finished\. Reports are in \/data\/qc\./)
  assert.match(text, /run_2 · Wrapper · error/)
  assert.match(text, /model unavailable/)
  assert.match(text, /closing reply must name the new or modified files with exact paths/)
  assert.match(text, /<\/phi_agent_run_finished>$/)
})

test('the wake-up message caps a huge report', () => {
  const text = agentRunContinuationPrompt([{ ...DONE, report: 'r'.repeat(50000) }])
  assert.ok(text.length < 25000)
  assert.match(text, /truncated/)
})

test('one wake-up can carry both wrapper and agent runs', () => {
  const wrapperEvent: WrapperRunFinishedEvent = {
    type: 'wrapper_run_finished',
    wrapperRunId: 'wrun_1',
    wrapperId: 'nf-core/modules/fastqc',
    state: 'completed',
    exitCode: 0,
    outDir: '/data/qc',
    elapsedSeconds: 42
  }
  const both = continuationPrompt([wrapperEvent, DONE])
  assert.match(both, /<phi_wrapper_run_finished>/)
  assert.match(both, /<phi_agent_run_finished>/)
  assert.doesNotMatch(continuationPrompt([DONE]), /phi_wrapper_run_finished/)
  assert.doesNotMatch(continuationPrompt([wrapperEvent]), /phi_agent_run_finished/)
})

test('plan wake-up includes bounded goal, statuses, and report summaries', () => {
  const plan: PlanRunFinishedEvent = {
    type: 'plan_run_finished',
    runId: 'plan-1',
    state: {
      id: 'plan-1',
      sessionId: 'phi-1',
      spec: {
        version: 2,
        goal: 'Prepare the report',
        steps: [
          {
            id: 'report',
            title: 'Write report',
            instructions: 'Write it',
            acceptance: 'Report exists',
            dependsOn: []
          }
        ]
      },
      status: 'completed',
      steps: {
        report: {
          status: 'done',
          attempts: 1,
          report: { status: 'completed', text: 'x'.repeat(30_000), missingInputs: [] }
        }
      },
      replans: 0,
      createdAt: '2026-10-23T00:00:00.000Z',
      updatedAt: '2026-10-23T00:01:00.000Z'
    }
  }
  const text = planRunContinuationPrompt([plan])
  assert.match(text, /^<phi_plan_run_finished>/)
  assert.match(text, /Prepare the report/)
  assert.match(text, /report · Write report · done/)
  assert.match(text, /Each step was already checked against its own completion criteria/)
  assert.match(text, /summarize from the step reports/)
  assert.match(text, /Spot-check at most one or two key results/)
  assert.match(text, /do not re-verify every file or rerun the analysis/)
  assert.doesNotMatch(text, /Verify the reported results/)
  assert.match(text, /truncated/)
  assert.ok(text.length <= 20_000)
  assert.match(continuationPrompt([plan]), /<phi_plan_run_finished>/)
})

// ── host handlers ────────────────────────────────────────────────────────

interface Calls {
  appended: Array<{ phiSessionId: string; event: Record<string, unknown> }>
  sent: Array<Record<string, unknown>>
  notifications: Array<{ title: string; body: string }>
  continued: Array<{ phiSessionId: string; event: AgentRunFinishedEvent }>
  reported: string[]
  cleared: string[]
  hostRuns: Array<{
    runtimeSessionId: string
    runId: string
    reportStatus?: string
    missingInputs?: string[]
  }>
  persisted: Array<{ phiSessionId: string; toolCallId: string; stepId: string; output: string }>
}

function harness(overrides: Partial<AgentRunHostDeps> = {}): {
  calls: Calls
  handlers: ReturnType<typeof agentRunHostHandlers>
} {
  const calls: Calls = {
    appended: [],
    sent: [],
    notifications: [],
    continued: [],
    reported: [],
    cleared: [],
    hostRuns: [],
    persisted: []
  }
  const handlers = agentRunHostHandlers({
    resolveSession: (origin) =>
      origin === 'runtime-1' ? { phiSessionId: 'phi-1', cwd: '/projects/x' } : undefined,
    appendToSession: (phiSessionId, event) => {
      calls.appended.push({ phiSessionId, event })
      return { ...event, eventId: 'e1' }
    },
    sendToWindow: (payload) => calls.sent.push(payload),
    isAppFocused: () => true,
    showOsNotification: (notification) => calls.notifications.push(notification),
    continueConversation: (phiSessionId, event) => calls.continued.push({ phiSessionId, event }),
    redact: (text) => text.replace(/sk-\w+/g, '[redacted]'),
    markReported: (phiSessionId, agentRunId) =>
      calls.reported.push(`${phiSessionId}/${agentRunId}`),
    clearReported: (phiSessionId, agentRunId) =>
      calls.cleared.push(`${phiSessionId}/${agentRunId}`),
    deliverHostRun: (runtimeSessionId, run) => {
      calls.hostRuns.push({
        runtimeSessionId,
        runId: run.id,
        ...(run.reportStatus ? { reportStatus: run.reportStatus } : {}),
        ...(run.missingInputs ? { missingInputs: run.missingInputs } : {})
      })
      return true
    },
    persistStepOutput: (phiSessionId, toolCallId, stepId, output) => {
      calls.persisted.push({ phiSessionId, toolCallId, stepId, output })
      return output.length > 20
        ? {
            outputPreview: `${output.slice(0, 20)}…`,
            outputBytes: output.length,
            truncated: true,
            outputPath: '/tmp/out.txt'
          }
        : { outputPreview: output, outputBytes: output.length, truncated: false }
    },
    redactValue: (value) => JSON.parse(JSON.stringify(value).replace(/sk-\w+/g, '[redacted]')),
    ...overrides
  })
  return { calls, handlers }
}

const finishedParams = (overrides: Record<string, unknown> = {}): unknown => ({
  originSessionId: 'runtime-1',
  run: {
    id: 'run_1',
    agent: 'Wrapper',
    task: 'align reads',
    state: 'done',
    background: true,
    startedAt: 1_000,
    completedAt: 43_000,
    toolCalls: 3,
    report: 'Aligned. Output in /data/bam.',
    ...overrides
  }
})

test('waiting and background wake both return the zero-DEG handoff without the child table or log', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'phi-scientific-handoff-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const { calls, handlers } = harness()
  const registry = new AgentRunRegistry()
  const question = 'Which genes passed the prespecified thresholds?'
  const table =
    'gene_id\tpadj\tlog2FoldChange\nG1\t0.05\t2\nG2\t0.04\t0.8\nG3\t0.2\t-1.5\nG4\tNA\t1.4'
  await writeFile(join(workspace, 'differential.tsv'), table)
  const eligible = (await readFile(join(workspace, 'differential.tsv'), 'utf8'))
    .split('\n')
    .slice(1)
    .map((line) => line.split('\t'))
    .filter(([, padj, fc]) => Number.isFinite(Number(padj)) && Number.isFinite(Number(fc)))
  const hitCount = eligible.filter(
    ([, padj, fc]) => Number(padj) < 0.05 && Math.abs(Number(fc)) >= 1
  ).length
  const marker = 'PHI_SYNTHETIC_VERBOSE_LOG'
  const research = {
    subquestion: 'Apply the prespecified differential-expression filter.',
    answer: `${hitCount} of ${eligible.length} evaluable genes met the thresholds.`,
    interpretation: 'No candidate list for over-representation analysis.',
    rationale:
      'Deliver the requested gene list. A ranked pathway test answers a separate question.',
    evidence: ['differential.tsv']
  }
  const handle = await registry.start({
    agent: 'Statistics',
    researchQuestion: question,
    task: 'Inspect the differential-expression result.',
    background: true,
    runner: async () => ({
      text: `<phi_agent_result>${JSON.stringify({ status: 'completed', research })}</phi_agent_result>\n${table}\n${marker.repeat(1000)}`,
      toolCalls: 1
    })
  })
  const run = await handle.done

  await handlers[AGENT_RUN_HOST_METHODS.finished]({ originSessionId: 'runtime-1', run })
  assert.equal(calls.continued.length, 1)
  const evidence = JSON.parse(calls.continued[0].event.report!).evidence[0]
  assert.equal(evidence, 'differential.tsv')
  assert.equal(await readFile(join(workspace, evidence), 'utf8'), table)
  const wake = continuationPrompt(calls.continued.map(({ event }) => event))
  const waitTool = buildAgentRunTools(registry).find((tool) => tool.name === 'agent_wait')!
  const waited = await waitTool.execute('wait', { ids: [run.id] }, undefined, {
    cwd: '/projects/x',
    recentUserImages: () => []
  })
  for (const delivered of [wake, JSON.stringify(waited), JSON.stringify(calls.appended)]) {
    assert.ok(delivered.includes(question))
    assert.ok(delivered.includes('0 of 3 evaluable genes'))
    assert.ok(delivered.includes(evidence))
    assert.ok(!delivered.includes(marker))
    assert.ok(!delivered.includes('log2FoldChange'))
  }
})

test('a finished run is recorded in the conversation, pushed to the window, and wakes it', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.finished](finishedParams())

  assert.equal(calls.appended.length, 1)
  assert.equal(calls.appended[0].phiSessionId, 'phi-1')
  const event = calls.appended[0].event as unknown as AgentRunFinishedEvent
  assert.equal(event.type, 'agent_run_finished')
  assert.equal(event.agentRunId, 'run_1')
  assert.equal(event.agent, 'Wrapper')
  assert.equal(event.state, 'done')
  assert.equal(event.elapsedSeconds, 42)
  assert.equal(event.report, 'Aligned. Output in /data/bam.')

  assert.equal(calls.sent.length, 1)
  assert.equal(calls.sent[0].phiSessionId, 'phi-1')
  assert.equal(calls.sent[0].cwd, '/projects/x')
  assert.equal(calls.sent[0].source, 'phi')

  assert.deepEqual(
    calls.continued.map((entry) => [entry.phiSessionId, entry.event.agentRunId]),
    [['phi-1', 'run_1']]
  )
  assert.deepEqual(calls.notifications, [], 'the window is focused')
  assert.deepEqual(
    calls.cleared,
    ['phi-1/run_1'],
    'stale receipts from an older session are dropped'
  )
})

test('a host run is delivered without timeline, wake-up, or notification side effects', async () => {
  const { calls, handlers } = harness({ isAppFocused: () => false })
  await handlers[AGENT_RUN_HOST_METHODS.finished](
    finishedParams({
      id: 'host-1',
      agent: 'PlanStep',
      origin: 'host',
      reportStatus: 'blocked',
      missingInputs: ['token']
    })
  )

  assert.deepEqual(calls.hostRuns, [
    {
      runtimeSessionId: 'runtime-1',
      runId: 'host-1',
      reportStatus: 'blocked',
      missingInputs: ['token']
    }
  ])
  assert.deepEqual(calls.appended, [])
  assert.deepEqual(calls.sent, [])
  assert.deepEqual(calls.continued, [])
  assert.deepEqual(calls.notifications, [])
  assert.deepEqual(calls.cleared, [])
})

test('a host run redacts its report and error before delivery', async () => {
  let delivered: Parameters<AgentRunHostDeps['deliverHostRun']>[1] | undefined
  const { handlers } = harness({
    deliverHostRun: (_runtimeSessionId, run) => {
      delivered = run
      return true
    }
  })
  await handlers[AGENT_RUN_HOST_METHODS.finished](
    finishedParams({
      origin: 'host',
      state: 'error',
      report: 'report contains sk-report',
      error: 'error contains sk-error'
    })
  )

  assert.equal(delivered?.report, 'report contains [redacted]')
  assert.equal(delivered?.error, 'error contains [redacted]')
})

test('a malformed host completion is delivered as an error when session and run ids exist', async () => {
  let delivered: Parameters<AgentRunHostDeps['deliverHostRun']>[1] | undefined
  const { handlers } = harness({
    deliverHostRun: (_runtimeSessionId, run) => {
      delivered = run
      return true
    }
  })

  const result = await handlers[AGENT_RUN_HOST_METHODS.finished](
    finishedParams({ origin: 'host', state: 'running' })
  )

  assert.deepEqual(result, { ok: true })
  assert.deepEqual(delivered, {
    id: 'run_1',
    state: 'error',
    origin: 'host',
    error: 'Invalid completion from agent runtime'
  })
})

test('a host completion without a session or run id is rejected', async () => {
  const { handlers } = harness()
  const finished = handlers[AGENT_RUN_HOST_METHODS.finished]
  await assert.rejects(
    finished({ run: { ...(finishedParams() as { run: object }).run, origin: 'host' } }),
    /originSessionId/
  )
  await assert.rejects(finished(finishedParams({ origin: 'host', id: '' })), /run.id/)
})

test('secrets in the task, report or error are redacted before anything is stored', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.finished](
    finishedParams({
      task: 'use key sk-abc123',
      report: 'token sk-def456 worked',
      state: 'error',
      error: 'bad key sk-ghi789'
    })
  )
  const event = calls.appended[0].event as unknown as AgentRunFinishedEvent
  assert.doesNotMatch(JSON.stringify(event), /sk-/)
})

test('an oversized report is capped before it is stored', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.finished](finishedParams({ report: 'r'.repeat(90000) }))
  const event = calls.appended[0].event as unknown as AgentRunFinishedEvent
  assert.ok((event.report ?? '').length <= 20100)
})

test('an unfocused Phi also raises a system notification, except for a cancellation', async () => {
  const { calls, handlers } = harness({ isAppFocused: () => false })
  await handlers[AGENT_RUN_HOST_METHODS.finished](finishedParams())
  assert.equal(calls.notifications.length, 1)
  assert.equal(calls.notifications[0].title, 'Wrapper 后台任务已完成')

  await handlers[AGENT_RUN_HOST_METHODS.finished](
    finishedParams({ id: 'run_2', state: 'cancelled', report: undefined })
  )
  assert.equal(calls.notifications.length, 1)
})

test('a run from a conversation Phi does not know only gets the system notification', async () => {
  const { calls, handlers } = harness({ isAppFocused: () => false })
  await handlers[AGENT_RUN_HOST_METHODS.finished]({
    ...(finishedParams() as Record<string, unknown>),
    originSessionId: 'runtime-unknown'
  })
  assert.equal(calls.appended.length, 0)
  assert.equal(calls.continued.length, 0)
  assert.equal(calls.notifications.length, 1)
})

test('a failure in one channel never stops the others', async () => {
  const { calls, handlers } = harness({
    appendToSession: () => {
      throw new Error('disk full')
    },
    continueConversation: () => {
      throw new Error('cannot wake')
    },
    isAppFocused: () => false
  })
  await handlers[AGENT_RUN_HOST_METHODS.finished](finishedParams())
  assert.equal(calls.notifications.length, 1)
})

test('malformed worker input is rejected', async () => {
  const { calls, handlers } = harness()
  const finished = handlers[AGENT_RUN_HOST_METHODS.finished]
  await assert.rejects(finished(undefined), /originSessionId/)
  await assert.rejects(finished({ originSessionId: 'runtime-1' }), /run/)
  await assert.rejects(finished(finishedParams({ state: 'running' })), /state/)
  await assert.rejects(finished(finishedParams({ id: '' })), /id/)
  assert.equal(calls.appended.length, 0)
})

test('the worker reports that the main agent has already been handed a run', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.reported]({ originSessionId: 'runtime-1', runId: 'run_1' })
  assert.deepEqual(calls.reported, ['phi-1/run_1'])

  await handlers[AGENT_RUN_HOST_METHODS.reported]({
    originSessionId: 'runtime-unknown',
    runId: 'run_9'
  })
  assert.deepEqual(calls.reported, ['phi-1/run_1'])
  await assert.rejects(handlers[AGENT_RUN_HOST_METHODS.reported]({ originSessionId: 'x' }), /runId/)
})

// ── the card in the chat: progress and completion of a background run ────

const stepParams = (
  step: Record<string, unknown>,
  overrides: Record<string, unknown> = {}
): unknown => ({
  originSessionId: 'runtime-1',
  run: { id: 'run_1', agent: 'Wrapper', toolCallId: 'call-9', ...overrides },
  step
})

test('a background run’s tool step becomes a step event for its card', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.step](
    stepParams({
      id: 's1',
      toolName: 'wrapper_run',
      status: 'running',
      args: { id: 'fastqc', token: 'sk-abc123' },
      createdAt: '2026-09-20T10:00:00.000Z'
    })
  )

  assert.equal(calls.appended.length, 1)
  assert.equal(calls.appended[0].phiSessionId, 'phi-1')
  const event = calls.appended[0].event as Record<string, unknown>
  assert.equal(event.type, 'agent_execution_step')
  assert.equal(event.toolCallId, 'call-9')
  assert.equal(event.agentName, 'Wrapper')
  assert.equal(event.agentRunId, 'run_1')
  assert.equal(event.agentSessionId, 'runtime-1')
  const step = event.step as Record<string, unknown>
  assert.equal(step.id, 's1')
  assert.equal(step.status, 'running')
  assert.doesNotMatch(JSON.stringify(step.args), /sk-/)
  assert.equal(calls.sent.length, 1)
  assert.equal(calls.sent[0].phiSessionId, 'phi-1')
  assert.deepEqual(calls.notifications, [])
  assert.deepEqual(calls.continued, [], 'progress never wakes the agent')
})

test('a long step output is stored aside and only its preview goes into the event', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.step](
    stepParams({ id: 's1', toolName: 'bash', status: 'done', output: 'o'.repeat(100) })
  )
  assert.deepEqual(calls.persisted, [
    { phiSessionId: 'phi-1', toolCallId: 'call-9', stepId: 's1', output: 'o'.repeat(100) }
  ])
  const step = (calls.appended[0].event as { step: Record<string, unknown> }).step
  assert.equal(step.outputTruncated, true)
  assert.equal(step.outputPath, '/tmp/out.txt')
  assert.equal(step.outputBytes, 100)
  assert.ok(String(step.output).length < 40)
})

test('a failed step keeps its redacted error', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.step](
    stepParams({ id: 's1', toolName: 'bash', status: 'error', error: 'bad key sk-zzz' })
  )
  const step = (calls.appended[0].event as { step: Record<string, unknown> }).step
  assert.equal(step.status, 'error')
  assert.doesNotMatch(String(step.error), /sk-/)
})

test('steps from an unknown conversation, or from a run with no card, are dropped', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.step]({
    ...(stepParams({ id: 's1', toolName: 'read', status: 'running' }) as Record<string, unknown>),
    originSessionId: 'runtime-unknown'
  })
  await handlers[AGENT_RUN_HOST_METHODS.step](
    stepParams({ id: 's1', toolName: 'read', status: 'running' }, { toolCallId: undefined })
  )
  assert.equal(calls.appended.length, 0)
})

test('malformed step input is rejected', async () => {
  const { handlers } = harness()
  const step = handlers[AGENT_RUN_HOST_METHODS.step]
  await assert.rejects(
    step({ originSessionId: 'runtime-1', run: { id: 'run_1', agent: 'W' } }),
    /step/
  )
  await assert.rejects(step(stepParams({ toolName: 'read', status: 'running' })), /step\.id/)
})

test('a finished run also completes its card with the report', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.finished](finishedParams({ toolCallId: 'call-9' }))

  const completion = calls.appended.find(
    (entry) => entry.event.type === 'agent_execution_completed'
  )?.event as Record<string, unknown>
  assert.ok(completion, 'the card is completed')
  assert.equal(completion.toolCallId, 'call-9')
  assert.equal(completion.agentName, 'Wrapper')
  assert.equal(completion.agentRunId, 'run_1')
  assert.equal(completion.isError, false)
  assert.equal(completion.finalReport, 'Aligned. Output in /data/bam.')
  assert.equal(completion.toolCalls, 3)
  assert.ok(
    calls.appended.findIndex((entry) => entry.event.type === 'agent_execution_completed') <
      calls.appended.findIndex((entry) => entry.event.type === 'agent_run_finished'),
    'the card is completed before the notice'
  )
})

test('a General run uses its display name for steps, completion, and the finish notice', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.step](
    stepParams(
      { id: 's1', toolName: 'read', status: 'running' },
      { agent: 'General', displayName: '依赖审计' }
    )
  )
  await handlers[AGENT_RUN_HOST_METHODS.finished](
    finishedParams({ agent: 'General', displayName: '依赖审计', toolCallId: 'call-9' })
  )
  const cardEvents = calls.appended
    .map((entry) => entry.event)
    .filter((event) => typeof event.type === 'string' && event.type.startsWith('agent_execution_'))
  assert.ok(cardEvents.length >= 2)
  assert.ok(cardEvents.every((event) => event.agentName === '依赖审计'))
  const notice = calls.appended.find((entry) => entry.event.type === 'agent_run_finished')
    ?.event as unknown as AgentRunFinishedEvent
  assert.equal(notice.agent, '依赖审计')
})

test('a failed run completes its card as an error with the reason', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.finished](
    finishedParams({
      toolCallId: 'call-9',
      state: 'error',
      report: undefined,
      error: 'The Wrapper agent failed: boom'
    })
  )
  const completion = calls.appended
    .map((entry) => entry.event)
    .find((event) => event.type === 'agent_execution_completed')
  assert.ok(completion)
  assert.equal(completion.isError, true)
  assert.match(String(completion.error), /boom/)
  assert.equal(completion.cancelled, undefined)
})

test('a cancelled run completes its card as cancelled, not as a failure', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.finished](
    finishedParams({
      toolCallId: 'call-10',
      state: 'cancelled',
      report: undefined,
      error: 'The Wrapper agent was cancelled.'
    })
  )
  const completion = calls.appended
    .map((entry) => entry.event)
    .find((event) => event.type === 'agent_execution_completed')
  assert.ok(completion)
  assert.equal(completion.cancelled, true)
  assert.equal(completion.isError, false)
  assert.equal(completion.error, undefined, 'the English cancellation text is not for the card')
})

test('a run without a card is still announced, just not completed', async () => {
  const { calls, handlers } = harness()
  await handlers[AGENT_RUN_HOST_METHODS.finished](finishedParams())
  assert.equal(
    calls.appended.some((entry) => entry.event.type === 'agent_execution_completed'),
    false
  )
  assert.equal(
    calls.appended.some((entry) => entry.event.type === 'agent_run_finished'),
    true
  )
})

test('native agent notifications follow live language without changing event IDs or task content', async () => {
  let language: 'en' | 'zh-CN' = 'en'
  const { calls, handlers } = harness({ isAppFocused: () => false, getUiLanguage: () => language })
  for (const next of ['en', 'zh-CN', 'en'] as const) {
    language = next
    await handlers[AGENT_RUN_HOST_METHODS.finished](finishedParams())
  }
  assert.deepEqual(
    calls.notifications.map((item) => item.title),
    [
      'Wrapper background task completed',
      'Wrapper 后台任务已完成',
      'Wrapper background task completed'
    ]
  )
  const events = calls.appended
    .filter((item) => item.event.type === 'agent_run_finished')
    .map((item) => item.event)
  assert.equal(events.length, 3)
  assert.deepEqual(events[0], events[1])
  assert.deepEqual(events[1], events[2])
  assert.ok(calls.sent.every((item) => item.eventId === 'e1'))
  assert.ok(calls.notifications.every((item) => item.body.includes('align reads')))
})

test('subscribeToAgentRunNotices serializes step and finished per run while keeping different runs concurrent', async () => {
  const registry = new AgentRunRegistry()
  const order: string[] = []
  let releaseRun1Step!: () => void
  const run1StepPending = new Promise<void>((resolve) => {
    releaseRun1Step = resolve
  })
  let run1FinishedDone!: () => void
  const run1Finished = new Promise<void>((resolve) => {
    run1FinishedDone = resolve
  })
  let run2FinishedDone!: () => void
  const run2Finished = new Promise<void>((resolve) => {
    run2FinishedDone = resolve
  })

  const unsubscribe = subscribeToAgentRunNotices({
    registry,
    sessionId: 'runtime-1',
    requestHost: async (method, params) => {
      const payload = params as { run?: { id?: string }; runId?: string }
      const runId = payload.run?.id ?? payload.runId ?? 'unknown'
      order.push(`start:${runId}:${method}`)
      if (runId === 'run_1' && method === AGENT_RUN_HOST_METHODS.step) {
        await run1StepPending
      }
      order.push(`end:${runId}:${method}`)
      if (runId === 'run_1' && method === AGENT_RUN_HOST_METHODS.finished) run1FinishedDone()
      if (runId === 'run_2' && method === AGENT_RUN_HOST_METHODS.finished) run2FinishedDone()
    }
  })

  try {
    const first = registry.launch({
      agent: 'Wrapper',
      task: 'one',
      background: true,
      runner: async ({ onToolStep }) => {
        onToolStep?.({ id: 's1', toolName: 'bash', status: 'running' })
        return { text: 'done 1', toolCalls: 1 }
      }
    })
    const second = registry.launch({
      agent: 'Wrapper',
      task: 'two',
      background: true,
      runner: async () => ({ text: 'done 2', toolCalls: 0 })
    })

    await Promise.all([first.done, second.done])
    await run2Finished

    // run_2 finished without waiting for run_1's slow step, while run_1's finished has not started yet.
    assert.ok(order.includes(`end:run_2:${AGENT_RUN_HOST_METHODS.finished}`))
    assert.equal(order.includes(`start:run_1:${AGENT_RUN_HOST_METHODS.finished}`), false)

    releaseRun1Step()
    await run1Finished

    assert.ok(
      order.indexOf(`end:run_1:${AGENT_RUN_HOST_METHODS.step}`) <
        order.indexOf(`start:run_1:${AGENT_RUN_HOST_METHODS.finished}`),
      `expected run_1 step to finish before run_1 finished started, got ${JSON.stringify(order)}`
    )
  } finally {
    unsubscribe()
  }
})

test('subscribeToAgentRunNotices isolates a rejected step request so finished still delivers', async () => {
  const registry = new AgentRunRegistry()
  const delivered: string[] = []
  let finishedSeen!: () => void
  const finishedPromise = new Promise<void>((resolve) => {
    finishedSeen = resolve
  })

  const unsubscribe = subscribeToAgentRunNotices({
    registry,
    sessionId: 'runtime-1',
    requestHost: async (method) => {
      if (method === AGENT_RUN_HOST_METHODS.step) {
        throw new Error('transient IPC error')
      }
      if (method.startsWith('agentRun.transcript')) return
      delivered.push(method)
      if (method === AGENT_RUN_HOST_METHODS.finished) finishedSeen()
    }
  })

  try {
    const run = registry.launch({
      agent: 'Wrapper',
      task: 'recover',
      background: true,
      runner: async ({ onToolStep }) => {
        onToolStep?.({ id: 's1', toolName: 'read', status: 'running' })
        return { text: 'done', toolCalls: 1 }
      }
    })
    await run.done
    await finishedPromise
    assert.deepEqual(delivered, [AGENT_RUN_HOST_METHODS.finished])
  } finally {
    unsubscribe()
  }
})

test('a cancelled run persists whitelisted cancelActor and redacted bounded cancelReason on card and finish events', async () => {
  const { calls, handlers } = harness()
  const longReason = `Stopped because key sk-secret999 ${'x'.repeat(300)}`
  await handlers[AGENT_RUN_HOST_METHODS.finished](
    finishedParams({
      toolCallId: 'call-11',
      state: 'cancelled',
      report: undefined,
      error: 'The Wrapper agent was cancelled.',
      cancelActor: 'main_agent',
      cancelReason: longReason
    })
  )

  const completion = calls.appended
    .map((entry) => entry.event)
    .find((event) => event.type === 'agent_execution_completed')
  const finished = calls.appended
    .map((entry) => entry.event)
    .find((event) => event.type === 'agent_run_finished') as unknown as AgentRunFinishedEvent

  assert.ok(completion)
  assert.equal(completion.cancelled, true)
  assert.equal(completion.cancelActor, 'main_agent')
  assert.equal(typeof completion.cancelReason, 'string')
  assert.doesNotMatch(String(completion.cancelReason), /sk-secret999/)
  assert.ok(String(completion.cancelReason).length <= 240)
  assert.equal(finished.cancelActor, 'main_agent')
  assert.equal(finished.cancelReason, completion.cancelReason)

  // Unknown cancelActor values are ignored rather than trusted.
  const { calls: invalidCalls, handlers: invalidHandlers } = harness()
  await invalidHandlers[AGENT_RUN_HOST_METHODS.finished](
    finishedParams({
      toolCallId: 'call-12',
      state: 'cancelled',
      report: undefined,
      cancelActor: 'untrusted_actor',
      cancelReason: '   '
    })
  )
  const invalidCompletion = invalidCalls.appended
    .map((entry) => entry.event)
    .find((event) => event.type === 'agent_execution_completed')
  assert.equal(invalidCompletion?.cancelActor, undefined)
  assert.equal(invalidCompletion?.cancelReason, undefined)
})

test('host-agent-execution-persistence preserves whitelisted cancelActor and redacted bounded cancelReason on cancelled host runs', () => {
  const appended: Array<Record<string, unknown>> = []
  const deps = {
    storage: {
      appendSessionEvent: (_sessionId: string, event: Record<string, unknown>) => {
        appended.push(event)
        return event as never
      },
      persistToolOutput: () => ({
        outputPreview: '',
        outputBytes: 0,
        truncated: false
      }),
      toolOutputInlineLimit: 4096
    },
    redactSensitiveText: (text: string) => text.replace(/sk-[a-z0-9]+/gi, '[REDACTED]'),
    redactStructuredValue: (value: unknown) => value,
    createdAtFromSummary: () => ({ createdAt: '2026-12-06T00:00:00.000Z' })
  }

  persistHostAgentExecutionEvent(
    'phi-1',
    'prompt-1',
    {
      type: 'agent_run_finished_host',
      origin: 'host',
      runId: 'run_host_1',
      agent: 'PlanStep',
      state: 'cancelled',
      startedAt: 1000,
      completedAt: 2000,
      cancelActor: 'session_abort',
      cancelReason: `Aborted with sk-secret123 ${'z'.repeat(300)}`
    },
    deps
  )

  persistHostAgentExecutionEvent(
    'phi-1',
    'prompt-1',
    {
      type: 'agent_run_finished_host',
      origin: 'host',
      runId: 'run_host_2',
      agent: 'PlanStep',
      state: 'cancelled',
      cancelActor: 'untrusted',
      cancelReason: '   '
    },
    deps
  )

  assert.equal(appended.length, 2)
  assert.equal(appended[0]!.cancelled, true)
  assert.equal(appended[0]!.cancelActor, 'session_abort')
  assert.equal(typeof appended[0]!.cancelReason, 'string')
  assert.doesNotMatch(String(appended[0]!.cancelReason), /sk-secret123/)
  assert.ok(String(appended[0]!.cancelReason).length <= 240)
  assert.equal(appended[1]!.cancelled, true)
  assert.equal(appended[1]!.cancelActor, undefined)
  assert.equal(appended[1]!.cancelReason, undefined)
})

// ── dual-budget continuation policy & idle coalescing ────────────────────

test('dual-budget policy distinguishes consecutive failures from total automatic wake-ups', () => {
  assert.equal(MAX_AUTOMATIC_CONTINUATIONS, 12)
  assert.equal(MAX_CONSECUTIVE_FAILURE_CONTINUATIONS, 3)

  assert.deepEqual(
    shouldContinueAfterAgentRun({
      state: 'error',
      automaticCount: 3,
      consecutiveFailureCount: MAX_CONSECUTIVE_FAILURE_CONTINUATIONS
    }),
    { continue: false, reason: 'failure_limit' }
  )
  assert.deepEqual(shouldContinueAfterPlanRun(3, MAX_CONSECUTIVE_FAILURE_CONTINUATIONS), {
    continue: false,
    reason: 'failure_limit'
  })
  assert.equal(isFailureContinuationEvent(DONE), false)
  assert.equal(isFailureContinuationEvent(FAILED), true)
  assert.equal(
    isFailureContinuationEvent({
      type: 'wrapper_run_finished',
      wrapperRunId: 'w1',
      wrapperId: 'fastqc',
      state: 'failed',
      outDir: '/data/qc',
      elapsedSeconds: 1
    }),
    true
  )
  assert.equal(
    isFailureContinuationEvent({
      type: 'shell_job_finished',
      shellJob: {
        agentSessionId: 'rt-1',
        jobId: 'j1',
        sessionId: 'phi-1',
        sessionPath: '/p',
        sessionTitle: 't',
        command: 'false',
        state: 'failed',
        startedAt: '2026-12-07T00:00:00.000Z'
      }
    }),
    true
  )
  assert.equal(
    isFailureContinuationEvent({
      type: 'plan_run_finished',
      runId: 'p1',
      state: { status: 'failed' } as unknown as PlanRunFinishedEvent['state']
    }),
    true
  )
  assert.equal(
    isFailureContinuationEvent({
      type: 'research_plan_paused',
      runId: 'p1',
      stepId: 's1',
      attempt: 1,
      reason: 'needs_input',
      originalQuestion: 'q'
    }),
    false
  )
})

test('ContinuationScheduler pauses after 3 consecutive failures, emits localized notice once, and resets on success or user message', () => {
  const delivered: ContinuationEvent[][] = []
  const limits: Array<{ sessionId: string; info: ContinuationLimitReachedInfo }> = []
  const scheduler = new ContinuationScheduler({
    coalesceMs: 0,
    isSessionBusy: () => false,
    deliver: (_id, events) => {
      delivered.push([...events])
      return true
    },
    onLimitReached: (sessionId, info) => limits.push({ sessionId, info })
  })

  try {
    // 2 failures then 1 success resets consecutiveFailureCount to 0.
    assert.equal(scheduler.schedule('phi-1', FAILED), true)
    assert.equal(scheduler.schedule('phi-1', FAILED), true)
    assert.equal(scheduler.getBudget('phi-1').consecutiveFailureCount, 2)
    assert.equal(scheduler.schedule('phi-1', DONE), true)
    assert.equal(scheduler.getBudget('phi-1').consecutiveFailureCount, 0)
    assert.equal(scheduler.getBudget('phi-1').totalCount, 3)

    // 3 consecutive failures trigger failure_limit on the next event.
    assert.equal(scheduler.schedule('phi-1', FAILED), true)
    assert.equal(scheduler.schedule('phi-1', FAILED), true)
    assert.equal(scheduler.schedule('phi-1', FAILED), true)
    assert.equal(scheduler.getBudget('phi-1').consecutiveFailureCount, 3)
    assert.equal(scheduler.schedule('phi-1', FAILED), false)
    assert.equal(scheduler.schedule('phi-1', DONE), false)
    assert.equal(limits.length, 1, 'limit notice is sent only once per silent cycle')
    assert.equal(limits[0]!.info.reason, 'failure_limit')

    const zhNotice = continuationLimitNoticeEvent(limits[0]!.info, 'zh-CN')
    const enNotice = continuationLimitNoticeEvent(limits[0]!.info, 'en')
    assert.equal(zhNotice.type, 'notice')
    assert.equal(zhNotice.level, 'warning')
    assert.match(zhNotice.message, /3 次后台任务失败/)
    assert.match(enNotice.message, /failed 3 times in a row/)

    // A user message resets both counters and the notice latch, allowing 12 successful wake-ups.
    scheduler.recordUserMessage('phi-1')
    assert.deepEqual(scheduler.checkBudget('phi-1'), { allowed: true })
    for (let i = 0; i < MAX_AUTOMATIC_CONTINUATIONS; i += 1) {
      assert.equal(scheduler.schedule('phi-1', { ...DONE, agentRunId: `ok_${i}` }), true)
    }
    assert.equal(scheduler.schedule('phi-1', { ...DONE, agentRunId: 'over_cap' }), false)
    assert.equal(scheduler.schedule('phi-1', { ...DONE, agentRunId: 'over_cap_2' }), false)
    assert.equal(limits.length, 2)
    assert.equal(limits[1]!.info.reason, 'limit')
    assert.match(continuationLimitNoticeMessage(limits[1]!.info, 'zh-CN'), /12 次上限/)
    assert.match(continuationLimitNoticeMessage(limits[1]!.info, 'en'), /limit of 12 wake-ups/)
  } finally {
    scheduler.dispose()
  }
})

test('ContinuationScheduler coalesces parallel idle completions into one wake-up consuming one credit', async () => {
  const delivered: ContinuationEvent[][] = []
  const scheduler = new ContinuationScheduler({
    coalesceMs: 25,
    isSessionBusy: () => false,
    deliver: (_id, events) => {
      delivered.push([...events])
      return true
    }
  })

  try {
    scheduler.schedule('phi-1', { ...FAILED, agentRunId: 'run_a' })
    scheduler.schedule('phi-1', { ...DONE, agentRunId: 'run_b' })
    scheduler.schedule('phi-1', { ...FAILED, agentRunId: 'run_c' })
    assert.equal(delivered.length, 0, 'buffered during idle coalescing window')

    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(delivered.length, 1, 'three parallel completions merged into one wake-up')
    assert.equal(delivered[0]!.length, 3)
    assert.equal(scheduler.getBudget('phi-1').totalCount, 1)
    assert.equal(
      scheduler.getBudget('phi-1').consecutiveFailureCount,
      0,
      'mixed batch with any success resets consecutive failure count'
    )
  } finally {
    scheduler.dispose()
  }
})

test('ContinuationScheduler drains coalescing buffer into pending if session becomes busy before timer fires', async () => {
  let busy = false
  const delivered: ContinuationEvent[][] = []
  const scheduler = new ContinuationScheduler({
    coalesceMs: 25,
    isSessionBusy: () => busy,
    deliver: (_id, events) => {
      delivered.push([...events])
      return true
    }
  })

  try {
    scheduler.schedule('phi-1', { ...DONE, agentRunId: 'run_1' })
    busy = true
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(delivered.length, 0, 'must not deliver while session is busy')

    scheduler.schedule('phi-1', { ...DONE, agentRunId: 'run_2' })
    busy = false
    scheduler.flushPending('phi-1', false)
    assert.equal(delivered.length, 1)
    assert.deepEqual(
      delivered[0]!.map((event) => (event as AgentRunFinishedEvent).agentRunId),
      ['run_1', 'run_2']
    )

    // dispose cancels pending timers so no stray delivery fires afterwards.
    scheduler.schedule('phi-2', { ...DONE, agentRunId: 'run_3' })
    scheduler.clearSession('phi-2')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(delivered.length, 1)
  } finally {
    scheduler.dispose()
  }
})
