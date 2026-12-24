import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  clearForegroundShellJobs,
  FOREGROUND_BASH_MONITOR_THRESHOLD_MS,
  FOREGROUND_SHELL_JOB_PREFIX,
  listLongRunningForegroundShellJobs,
  trackForegroundShellEvent
} from '../src/main/agent/engine/in-process/foreground-shell-jobs'
import {
  cancelShellJobForSession,
  listShellJobsForSession
} from '../src/main/agent/engine/in-process/orphaned-shell-jobs'
import { createExecutionHarnessExtension } from '../src/main/agent/engine/phi-extension/extensions/execution-harness'
import {
  isWrapperTroubleshootingBashCall,
  WRAPPER_DRIFT_BASH_THRESHOLD
} from '../src/main/agent/engine/phi-extension/lib/execution-harness'
import { BackgroundJobGroup } from '../src/renderer/src/components/BackgroundJobGroup'
import { BackgroundJobsStore } from '../src/renderer/src/features/jobs/lib/backgroundJobsStore'
import type { BackgroundShellJob } from '../src/shared/backgroundJobTypes'

test('foreground bash tool calls exceeding threshold surface in listShellJobsForSession and cancel cleanly', async () => {
  const sessionId = 'fg-session-1'
  clearForegroundShellJobs(sessionId)
  const startMs = Date.now() - FOREGROUND_BASH_MONITOR_THRESHOLD_MS - 500

  trackForegroundShellEvent(
    sessionId,
    {
      type: 'tool_execution_start',
      toolName: 'bash',
      toolCallId: 'call_fg_1',
      args: { command: 'docker run --rm biocontainers/diann:v1.8.1_cv1 --fasta ref.fa' },
      intent: 'Probe DIA-NN container CLI'
    },
    startMs
  )
  // async: true bash calls are tracked by asyncJobManager and must not be duplicated here.
  trackForegroundShellEvent(
    sessionId,
    {
      type: 'tool_execution_start',
      toolName: 'bash',
      toolCallId: 'call_async_1',
      args: { command: 'sleep 10', async: true }
    },
    startMs
  )
  // Short-lived foreground call below threshold must not surface yet.
  trackForegroundShellEvent(
    sessionId,
    {
      type: 'tool_execution_start',
      toolName: 'bash',
      toolCallId: 'call_fast_1',
      args: { command: 'ls -la' }
    },
    Date.now()
  )

  const listed = listLongRunningForegroundShellJobs({ sessionId })
  assert.equal(listed.jobs.length, 1)
  assert.equal(listed.jobs[0].jobId, `${FOREGROUND_SHELL_JOB_PREFIX}call_fg_1`)
  assert.equal(listed.jobs[0].description, 'Probe DIA-NN container CLI')
  assert.match(listed.jobs[0].command, /docker run --rm/)

  const sessionJobs = (await listShellJobsForSession({
    sessionId,
    manager: undefined,
    isStreaming: true
  })) as Array<{ jobId: string; state: string; description?: string }>
  const fgJob = sessionJobs.find((j) => j.jobId === `${FOREGROUND_SHELL_JOB_PREFIX}call_fg_1`)
  assert.ok(fgJob, 'expected long-running foreground bash job in listShellJobsForSession')
  assert.equal(fgJob.state, 'running')

  const cancelRes = await cancelShellJobForSession({
    sessionId,
    jobId: `${FOREGROUND_SHELL_JOB_PREFIX}call_fg_1`,
    manager: undefined,
    isStreaming: true
  })
  assert.equal(cancelRes.ok, true)
  assert.equal(listLongRunningForegroundShellJobs({ sessionId }).jobs.length, 0)

  trackForegroundShellEvent(sessionId, { type: 'agent_end' })
  clearForegroundShellJobs(sessionId)
})

test('BackgroundJobsStore retains vanished synthetic shell jobs (fg:/proc:/container:) in recent history', async () => {
  let shellJobs: BackgroundShellJob[] = [
    {
      agentSessionId: 'sess-1',
      jobId: 'fg:call_fg_99',
      sessionId: 'phi-1',
      sessionPath: 'phi-session:phi-1',
      sessionTitle: 'a-7-8',
      command: 'docker run --rm biocontainers/diann:v1.8.1_cv1',
      description: 'Run DIA-NN container',
      state: 'running',
      startedAt: '2026-12-24T02:30:00.000Z'
    },
    {
      agentSessionId: 'sess-1',
      jobId: 'proc:98765',
      sessionId: 'phi-1',
      sessionPath: 'phi-session:phi-1',
      sessionTitle: 'a-7-8',
      command: 'nohup docker pull biocontainers/diann:v1.8.1_cv1',
      state: 'running',
      startedAt: '2026-12-24T02:30:05.000Z'
    }
  ]

  const fakeApi = {
    listAgentJobs: async () => [],
    listShellJobs: async () => shellJobs,
    listWrapperRuns: async () => [],
    listEnvironmentBuilds: async () => [],
    listLocalConnectorJobs: async () => [],
    listRemoteProjectUploads: async () => [],
    listRemoteJupyterJobs: async () => [],
    listNotebookAiGenerationJobs: async () => [],
    listPluginInstallJobs: async () => []
  } as unknown as Window['api']

  let now = Date.parse('2026-12-24T02:31:00.000Z')
  const store = new BackgroundJobsStore({
    getApi: () => fakeApi,
    ticker: {
      now: () => now,
      subscribe: () => () => undefined,
      subscriberCount: () => 0
    },
    setInterval: () => 1 as unknown as ReturnType<typeof globalThis.setInterval>,
    clearInterval: () => undefined
  })

  await store.refresh()
  assert.equal(store.getSnapshot().jobs.active.length, 2)
  assert.equal(store.getSnapshot().jobs.recent.length, 0)

  // Both synthetic jobs finish and disappear from the next shellJobs poll.
  shellJobs = []
  now = Date.parse('2026-12-24T02:31:30.000Z')
  await store.refresh()

  const snap = store.getSnapshot()
  assert.equal(snap.jobs.active.length, 0)
  assert.equal(snap.jobs.recent.length, 2)
  const keys = new Set(snap.jobs.recent.map((j) => j.key))
  assert.ok(keys.has('shell:sess-1:fg:call_fg_99'))
  assert.ok(keys.has('shell:sess-1:proc:98765'))
  for (const retained of snap.jobs.recent) {
    assert.equal(retained.kind, 'history')
    if (retained.kind === 'history') {
      assert.equal(retained.snapshot.status.tone, 'success')
    }
  }
})

test('BackgroundJobGroup omits 220px max-height when bodyMaxHeight is null', () => {
  const unbounded = renderToStaticMarkup(
    createElement(
      BackgroundJobGroup,
      {
        id: 'shell',
        title: '后台命令与脚本',
        count: 15,
        expanded: true,
        bodyMaxHeight: null,
        onToggle: () => undefined
      },
      createElement('div', null, 'item-1')
    )
  )
  assert.doesNotMatch(unbounded, /max-height:220px/)

  const multiGroup = renderToStaticMarkup(
    createElement(
      BackgroundJobGroup,
      {
        id: 'shell',
        title: '后台命令与脚本',
        count: 15,
        expanded: true,
        bodyMaxHeight: 320,
        onToggle: () => undefined
      },
      createElement('div', null, 'item-1')
    )
  )
  assert.match(multiGroup, /max-height:320px/)
})

test('execution-harness emits one-shot Wrapper drift reminder after repeated foreground container/wrapper bash calls', async () => {
  assert.equal(
    isWrapperTroubleshootingBashCall('bash', {
      command: 'timeout 120 docker run --rm biocontainers/diann:v1.8.1_cv1 --help'
    }),
    true
  )
  assert.equal(
    isWrapperTroubleshootingBashCall('bash', {
      command: 'docker run --rm biocontainers/diann:v1.8.1_cv1',
      async: true
    }),
    false
  )

  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
  const ext = createExecutionHarnessExtension({ wrapperSupported: true })
  ext({
    on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, fn)
    },
    getActiveTools: () => ['bash', 'Wrapper', 'read']
  } as unknown as Parameters<typeof ext>[0])

  const onToolResult = handlers.get('tool_result')
  assert.ok(onToolResult, 'expected tool_result handler')

  const makeBashResult = (
    callId: string,
    command: string
  ): { additionalContext?: string } | undefined =>
    onToolResult(
      {
        type: 'tool_result',
        toolCallId: callId,
        toolName: 'bash',
        input: { command },
        content: [{ type: 'text', text: 'ok' }],
        isError: false
      },
      {}
    ) as { additionalContext?: string } | undefined

  // Calls 1..THRESHOLD-1: no drift notice yet.
  for (let i = 1; i < WRAPPER_DRIFT_BASH_THRESHOLD; i += 1) {
    const res = makeBashResult(
      `c${i}`,
      `docker run --rm biocontainers/diann:v1.8.1_cv1 --step ${i}`
    )
    assert.equal(res?.additionalContext, undefined)
  }

  // Call THRESHOLD: emits one-shot reminder to delegate back to Wrapper or use async: true.
  const triggered = makeBashResult(
    `c${WRAPPER_DRIFT_BASH_THRESHOLD}`,
    'cd wrappers/runs/wrun_123 && tail -40 .nextflow.log'
  )
  assert.ok(triggered?.additionalContext, 'expected Wrapper drift guidance on threshold call')
  assert.match(triggered.additionalContext, /<phi_execution_harness>/)
  assert.match(triggered.additionalContext, /`Wrapper`/)
  assert.match(triggered.additionalContext, /`async: true`/)

  // Subsequent call in same run: one-shot, does not spam.
  const next = makeBashResult('c_after', 'docker inspect biocontainers/diann:v1.8.1_cv1')
  assert.equal(next?.additionalContext, undefined)
})
