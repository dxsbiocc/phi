import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import { AgentRunRegistry } from '../src/main/agent/agents/registry'
import { projectKernelEvent } from '../src/main/agent/engine/kernel-event-projection'
import type { SessionBinding } from '../src/main/agent/engine/kernel-session-support'
import type { PhiAgentEvent } from '../src/main/agent/engine/types'
import { listBackgroundAgentJobs } from '../src/main/agent/jobs/background-agent-job-listing'
import { createPhiSession } from '../src/main/agent/session/session-store'
import { createCreatedSessionEvents } from '../src/main/session-runtime/created-session-events'
import SubagentSessionView from '../src/renderer/src/features/chat/SubagentSessionView'
import { subagentSessionMessages } from '../src/renderer/src/features/chat/lib/subagentSession'
import {
  planStepSessionTitle,
  resolveJobAgentExecutionItem,
  resolvePlanStepExecutionItem,
  subagentSessionTab
} from '../src/renderer/src/features/workspace/lib/subagentTabs'
import {
  createAgentEventReducerState,
  reduceAgentEventState
} from '../src/renderer/src/lib/agentEventReducer'
import { runningAgentRuns } from '../src/renderer/src/lib/agentRunsOverview'
import { chatItemsFromSessionMessages } from '../src/renderer/src/lib/chatItems'
import { filterTranscriptMessages } from '../src/renderer/src/lib/chatListMemo'
import { groupMessages } from '../src/renderer/src/lib/chatRenderGroups'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import type { AgentEventSummary, AgentExecutionItem } from '../src/renderer/src/types'
import { hostAgentExecutionId } from '../src/shared/hostAgentExecution'
import type { JsonValue, KernelEventFrame } from '../src/shared/kernel-protocol'

test('kernel host agent runs project and persist hidden agent_execution lifecycle events even when idle', () => {
  const persisted: Array<Record<string, unknown>> = []
  const published: Array<Record<string, unknown>> = []
  let listener: ((event: PhiAgentEvent) => void) | undefined

  const binding = {
    logicalSessionId: 'runtime-session-1',
    kernelSessionId: 'kernel-session-1',
    params: { phiSessionId: 'phi-1' },
    activeAgentRuns: 0,
    sink: {
      event: (value: PhiAgentEvent) => listener?.(value)
    }
  } as unknown as SessionBinding

  const session = {
    subscribe: (next: (event: PhiAgentEvent) => void) => {
      listener = next
      return () => undefined
    }
  }

  const events = createCreatedSessionEvents({
    state: {
      // Plan steps run asynchronously between prompt turns when activeRun is undefined.
      promptRuns: { activeRun: () => undefined },
      sessionKeys: { phiSessionIdFor: () => 'phi-1' }
    },
    persistence: {
      storage: {
        appendSessionEvent: (sessionId, event) => {
          const stored = {
            ...event,
            eventId: `evt-${persisted.length + 1}`,
            sessionId,
            createdAt:
              typeof event.createdAt === 'string' ? event.createdAt : '2026-12-03T08:00:00.000Z'
          }
          persisted.push(stored)
          return stored
        },
        persistToolOutput: (_sessionId, input) => ({
          outputPreview: input.output.slice(0, 120),
          outputBytes: Buffer.byteLength(input.output, 'utf8'),
          truncated: input.output.length > 120,
          ...(input.output.length > 120 ? { outputPath: `/tmp/${input.toolCallId}.txt` } : {})
        }),
        toolOutputInlineLimit: 120
      },
      extractAssistantText: () => '',
      redactStructuredValue: (value) =>
        JSON.parse(JSON.stringify(value).replace(/sk-secret/g, '[redacted]'))
    },
    runtime: {
      redactSensitiveText: (text) => text.replace(/sk-secret/g, '[redacted]'),
      abortSessionWithoutCancellingApprovals: async () => undefined,
      phiOnlySessionPath: (sessionId) => `phi-session:${sessionId}`
    },
    events: {
      publish: (payload) => published.push(payload),
      logUnexpectedError: (error) => assert.fail(String(error))
    }
  })

  events.subscribeToCreatedSession(
    {
      sessionKey: 'key-1',
      generation: 1,
      snapshot: { path: undefined, cwd: '/workspace', permissionMode: 'auto' },
      lifecycle: { isCurrentGeneration: () => true }
    },
    { session }
  )

  const emitKernel = (type: string, payload: Record<string, JsonValue>, seq: number): void => {
    projectKernelEvent(
      binding,
      {
        kind: 'event',
        seq,
        type,
        sessionId: 'kernel-session-1',
        payload
      } as KernelEventFrame,
      payload
    )
  }

  emitKernel(
    'agentRun.started',
    {
      requestId: 'req-1',
      runId: 'run_1',
      agent: 'PlanStep',
      task: 'Run QC with token sk-secret',
      state: 'running',
      origin: 'host',
      background: true,
      acceptedAt: '2026-12-03T08:00:00.000Z',
      startedAt: Date.parse('2026-12-03T08:00:01.000Z')
    },
    1
  )

  emitKernel(
    'agentRun.step',
    {
      run: {
        requestId: 'req-1',
        runId: 'run_1',
        agent: 'PlanStep',
        task: 'Run QC',
        state: 'running',
        origin: 'host',
        background: true,
        acceptedAt: '2026-12-03T08:00:00.000Z',
        startedAt: Date.parse('2026-12-03T08:00:01.000Z')
      },
      step: {
        id: 'call_bash_1',
        toolName: 'bash',
        status: 'done',
        args: { command: 'fastqc sample.fastq.gz --token sk-secret' },
        output: `QC passed: ${'A'.repeat(100)} sk-secret`,
        createdAt: '2026-12-03T08:00:02.000Z',
        completedAt: '2026-12-03T08:00:04.000Z'
      }
    },
    2
  )

  emitKernel(
    'agentRun.finished',
    {
      requestId: 'req-1',
      runId: 'run_1',
      agent: 'PlanStep',
      task: 'Run QC',
      state: 'done',
      origin: 'host',
      background: true,
      acceptedAt: '2026-12-03T08:00:00.000Z',
      startedAt: Date.parse('2026-12-03T08:00:01.000Z'),
      completedAt: Date.parse('2026-12-03T08:00:06.000Z'),
      toolCalls: 1,
      report:
        '<phi_agent_result>{"status":"completed"}</phi_agent_result>\n\nAll 12 samples passed QC.'
    },
    3
  )

  // Tool-origin runs must NOT be duplicated by host persistence.
  emitKernel(
    'agentRun.started',
    {
      requestId: 'req-tool',
      runId: 'run_2',
      agent: 'Explore',
      task: 'Find files',
      state: 'running',
      origin: 'tool',
      toolCallId: 'tool-call-2',
      background: true,
      acceptedAt: '2026-12-03T08:00:07.000Z',
      startedAt: Date.parse('2026-12-03T08:00:07.000Z')
    },
    4
  )
  emitKernel(
    'agentRun.finished',
    {
      requestId: 'req-tool',
      runId: 'run_2',
      agent: 'Explore',
      task: 'Find files',
      state: 'done',
      origin: 'tool',
      toolCallId: 'tool-call-2',
      background: true,
      acceptedAt: '2026-12-03T08:00:07.000Z'
    },
    5
  )

  events.flushPendingEvents()

  assert.equal(persisted.length, 3)
  assert.deepEqual(
    persisted.map((event) => event.type),
    ['agent_execution_started', 'agent_execution_step', 'agent_execution_completed']
  )
  assert.equal(persisted[0]?.toolCallId, hostAgentExecutionId('run_1'))
  assert.equal(persisted[0]?.agentRunId, 'run_1')
  assert.equal(persisted[0]?.agentSessionId, 'runtime-session-1')
  assert.equal(persisted[0]?.hiddenFromTranscript, true)
  assert.equal(persisted[0]?.background, true)
  assert.doesNotMatch(JSON.stringify(persisted), /sk-secret/)

  // Verify live reducer builds the complete AgentExecutionItem while keeping main transcript clean.
  let reducerState = createAgentEventReducerState([
    { id: 'u1', role: 'user', content: 'Run the QC plan' }
  ])
  for (const event of published.slice(0, 3)) {
    reducerState = reduceAgentEventState(reducerState, event as unknown as AgentEventSummary)
  }

  const liveItem = reducerState.messages.find(
    (item): item is AgentExecutionItem =>
      item.role === 'agent_execution' && item.id === hostAgentExecutionId('run_1')
  )
  assert.ok(liveItem)
  assert.equal(liveItem.hiddenFromTranscript, true)
  assert.equal(liveItem.agentName, 'PlanStep')
  assert.equal(liveItem.agentRunId, 'run_1')
  assert.equal(liveItem.agentSessionId, 'runtime-session-1')
  assert.equal(liveItem.status, 'done')
  assert.equal(liveItem.durationMs, 5000)
  assert.equal(liveItem.toolCalls, 1)
  assert.equal(liveItem.finalReport, 'All 12 samples passed QC.')
  assert.equal(liveItem.steps.length, 1)
  assert.equal(liveItem.steps[0]?.toolName, 'bash')
  assert.equal(liveItem.steps[0]?.outputTruncated, true)

  // Hidden PlanStep items must NOT appear in main chat transcript groups or running overview pills.
  const filtered = filterTranscriptMessages(reducerState.messages, () => true)
  assert.deepEqual(
    filtered.map((item) => item.id),
    ['u1']
  )
  assert.equal(
    groupMessages(reducerState.messages).some(
      (group) => group.kind === 'single' && group.item.role === 'agent_execution'
    ),
    false
  )
  assert.deepEqual(runningAgentRuns([{ ...liveItem, status: 'running' }], new Set()), [])

  // Verify persisted session rehydration restores the identical SubagentSessionView state.
  const restored = chatItemsFromSessionMessages([
    { source: 'phi', type: 'user_message', eventId: 'u1', content: 'Run the QC plan' },
    ...persisted.map((entry) => ({ source: 'phi', ...entry }))
  ])
  const restoredItem = restored.find(
    (item): item is AgentExecutionItem =>
      item.role === 'agent_execution' && item.id === hostAgentExecutionId('run_1')
  )
  assert.ok(restoredItem)
  assert.equal(restoredItem.hiddenFromTranscript, true)
  assert.equal(restoredItem.finalReport, 'All 12 samples passed QC.')
  assert.equal(restoredItem.durationMs, 5000)
  assert.equal(restoredItem.steps.length, 1)
  assert.equal(groupMessages(restored).length, 1)

  // SubagentSessionView renders the PlanStep prompt, tool calls, and final report cleanly.
  setUiLanguage('en')
  const subagentItems = subagentSessionMessages(restoredItem)
  assert.equal(subagentItems[0]?.role, 'user')
  assert.ok(subagentItems.some((entry) => entry.role === 'tool' && entry.toolName === 'bash'))
  const viewMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(SubagentSessionView, { item: restoredItem, cwd: '/workspace' })
    )
  )
  assert.match(viewMarkup, /PlanStep/)
  assert.match(viewMarkup, /Run QC with token \[redacted\]/)
  assert.match(viewMarkup, /All 12 samples passed QC\./)
})

test('host PlanStep runs with researchQuestion keep raw tool args/outputs out of parent snapshot while preserving UI subagent tab steps', async () => {
  const rawSecret = 'RAW_UPSTREAM_TABLE_CELL_99'
  const question = 'Did treated samples differ from control?'
  const observedSteps: unknown[] = []
  const registry = new AgentRunRegistry()
  registry.subscribe({
    onStep: (_run, step) => observedSteps.push(step)
  })
  const handle = await registry.start({
    agent: 'PlanStep',
    origin: 'host',
    background: true,
    task: `Inspect raw rows: ${rawSecret}`,
    researchQuestion: question,
    async runner(req) {
      req.onToolStep?.({
        id: 'step-1',
        toolName: 'bash',
        status: 'done',
        args: { command: `cat ${rawSecret}` },
        output: rawSecret
      })
      return {
        text:
          '<phi_agent_result>' +
          JSON.stringify({
            status: 'completed',
            research: {
              subquestion: question,
              answer: 'No genes met the threshold.',
              interpretation: 'Skip downstream enrichment.',
              rationale: 'Evaluated contrast cleanly.',
              evidence: ['results/de.tsv']
            }
          }) +
          '</phi_agent_result>\n' +
          rawSecret,
        toolCalls: 1
      }
    }
  })
  const finished = await handle.done
  assert.equal(finished.origin, 'host')
  assert.doesNotMatch(JSON.stringify(finished), new RegExp(rawSecret))
  // The user-facing SubagentSessionView receives full tool args/output via `onStep`.
  assert.equal(observedSteps.length, 1)
  assert.deepEqual(observedSteps[0], {
    id: 'step-1',
    toolName: 'bash',
    status: 'done',
    args: { command: `cat ${rawSecret}` },
    output: rawSecret
  })
})

test('subagentTabs helpers resolve live items or synthesize clean fallbacks for steps and jobs', () => {
  const step = {
    id: 'qc',
    title: 'Quality control',
    access: 'read' as const,
    dependsOn: [],
    agent: 'PlanStep',
    status: 'running' as const,
    attempts: 1,
    agentRunId: 'run_7',
    startedAt: '2026-12-03T08:00:00.000Z',
    missingInputs: []
  }
  const fallback = resolvePlanStepExecutionItem([], step, null)
  assert.ok(fallback)
  assert.equal(fallback.task, 'Quality control')

  // Legacy persisted research host run whose `task` was overwritten with `researchQuestion`
  // displays the step's actual instructions when resolved with plan details.
  const researchQuestion = 'Which samples are sleep-deprived?'
  const details = {
    id: 'plan-1',
    sessionId: 'sess-1',
    spec: {
      version: 1 as const,
      goal: researchQuestion,
      researchQuestion,
      steps: [
        {
          id: 'qc',
          title: 'Quality control',
          instructions: 'Compute library size and PCA on counts.tsv.',
          acceptance: 'Write results/qc_summary.json.',
          dependsOn: [],
          access: 'write' as const
        }
      ]
    },
    status: 'completed' as const,
    steps: { qc: { status: 'done' as const, attempts: 1, agentRunId: 'run_7' } },
    replans: 0,
    createdAt: '2026-12-03T08:00:00.000Z',
    updatedAt: '2026-12-03T08:05:00.000Z'
  }
  const legacyItem = {
    ...fallback,
    task: researchQuestion,
    argsJson: JSON.stringify({ task: researchQuestion })
  }
  const resolved = resolvePlanStepExecutionItem([legacyItem], step, details)
  assert.ok(resolved)
  assert.match(resolved.task, /Compute library size and PCA on counts\.tsv\./)
  assert.match(resolved.task, /Write results\/qc_summary\.json\./)
  assert.notEqual(resolved.task, researchQuestion)
  assert.equal(fallback.id, 'host-agent:run_7')
  assert.equal(fallback.hiddenFromTranscript, true)
  assert.equal(fallback.status, 'running')
  assert.equal(planStepSessionTitle(step), 'PlanStep · Quality control')

  const tab = subagentSessionTab(fallback, {
    stateKey: 'phi:s1',
    sessionPath: 'phi-session:s1',
    cwd: '/workspace',
    title: planStepSessionTitle(step)
  })
  assert.equal(tab.title, 'PlanStep · Quality control')
  assert.equal(tab.itemId, 'host-agent:run_7')

  assert.equal(
    resolvePlanStepExecutionItem([], { ...step, agentRunId: 'plan-1:qc:launch-1' }, null),
    null
  )

  const jobItem = resolveJobAgentExecutionItem([fallback], {
    agentSessionId: 'runtime-1',
    agentRunId: 'run_7',
    sessionId: 's1',
    sessionPath: 'phi-session:s1',
    sessionTitle: 'Plan session',
    agentName: 'PlanStep',
    task: 'Quality control',
    state: 'running',
    background: true,
    startedAt: '2026-12-03T08:00:00.000Z'
  })
  assert.equal(jobItem, fallback)
})

test('listBackgroundAgentJobs preserves full lastStep up to 2000 chars and assigns host toolCallId', async () => {
  const previous = process.env.PI_CODING_AGENT_DIR
  const agentDir = realpathSync(mkdtempSync(join(tmpdir(), 'phi-planstep-jobs-')))
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    const phi = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      title: 'Plan execution session',
      permissionMode: 'auto'
    })
    const longStep = `bash ${'x'.repeat(420)}`
    const jobs = await listBackgroundAgentJobs({
      agentDir,
      resolveRecoverableJobOrigin: (originSessionId) =>
        originSessionId === 'runtime-1'
          ? { phiSessionId: phi.sessionId, cwd: '/workspace' }
          : undefined,
      currentRuntimeOriginScope: () => undefined,
      optionalStringField: (record, key) =>
        typeof record[key] === 'string' ? (record[key] as string) : undefined,
      listAgentRuns: async () => [
        {
          agentSessionId: 'runtime-1',
          runId: 'run_9',
          agent: 'PlanStep',
          origin: 'host',
          task: 'Execute step',
          state: 'running',
          background: true,
          startedAt: Date.parse('2026-12-03T08:00:00.000Z'),
          lastStep: longStep
        }
      ]
    })
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0]?.lastStep, longStep)
    assert.equal(jobs[0]?.toolCallId, 'host-agent:run_9')
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(agentDir, { recursive: true, force: true })
  }
})
