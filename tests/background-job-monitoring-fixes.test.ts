import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import {
  clearShellJobDescriptions,
  recordShellJobDescriptionFromEvent
} from '../src/main/agent/engine/in-process/shell-job-descriptions'
import {
  startOwnedBackgroundProcessCleanup,
  terminateOwnedContainers
} from '../src/main/agent/engine/in-process/process-cleanup'
import {
  PHI_OWNER_SESSION_ENV,
  PHI_OWNER_TOOL_CALL_ENV
} from '../src/main/agent/engine/phi-extension'
import { createExecutionHarnessExtension } from '../src/main/agent/engine/phi-extension/extensions/execution-harness'
import {
  isWrapperTroubleshootingBashCall,
  WRAPPER_DRIFT_BASH_THRESHOLD
} from '../src/main/agent/engine/phi-extension/lib/execution-harness'
import { shellJobsListResultSchema } from '../src/shared/kernel-protocol/methods'
import { BackgroundJobGroup } from '../src/renderer/src/components/BackgroundJobGroup'
import type { BackgroundJobCategorySection } from '../src/renderer/src/features/jobs/lib/backgroundJobCategories'
import {
  computeBackgroundJobGroupMaxHeights,
  FALLBACK_EXPANDED_GROUP_MAX_HEIGHT_PX,
  MIN_EXPANDED_GROUP_MAX_HEIGHT_PX
} from '../src/renderer/src/features/jobs/lib/backgroundJobGroupHeights'
import { BackgroundJobsStore } from '../src/renderer/src/features/jobs/lib/backgroundJobsStore'
import type { BackgroundShellJob } from '../src/shared/backgroundJobTypes'

test('foreground bash tool calls exceeding threshold surface in listShellJobsForSession, preserve error/cancelled states, and kill real OS processes on cancel', async () => {
  const sessionId = 'fg-session-1'
  clearForegroundShellJobs(sessionId)
  clearShellJobDescriptions(sessionId)
  const startMs = Date.now() - FOREGROUND_BASH_MONITOR_THRESHOLD_MS - 500

  const startEvent = {
    type: 'tool_execution_start',
    toolName: 'bash',
    toolCallId: 'call_fg_1',
    args: { command: 'docker run --rm biocontainers/diann:v1.8.1_cv1 --fasta ref.fa' },
    intent: 'Probe DIA-NN container CLI'
  }
  recordShellJobDescriptionFromEvent(sessionId, startEvent)
  trackForegroundShellEvent(sessionId, startEvent, startMs)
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

  // Spawn a real tagged child process to verify cancel kills the OS process even while isStreaming=true.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    env: {
      ...process.env,
      [PHI_OWNER_SESSION_ENV]: sessionId,
      [PHI_OWNER_TOOL_CALL_ENV]: 'call_fg_1'
    },
    stdio: 'ignore'
  })
  const childExited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  try {
    const cancelRes = await cancelShellJobForSession({
      sessionId,
      jobId: `${FOREGROUND_SHELL_JOB_PREFIX}call_fg_1`,
      manager: undefined,
      isStreaming: true,
      discoverToolCallPids: async () => (child.pid ? [child.pid] : [])
    })
    assert.equal(cancelRes.ok, true)
    await childExited
    assert.notEqual(child.exitCode === null && child.signalCode === null, true)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }

  // Cancelled foreground job retains its true 'cancelled' terminal state instead of vanishing to 'completed'.
  const afterCancel = listLongRunningForegroundShellJobs({ sessionId })
  assert.equal(afterCancel.jobs.length, 1)
  assert.equal(afterCancel.jobs[0].state, 'cancelled')

  // Unknown fg: job returns ok: false rather than a fake success.
  const missingCancel = await cancelShellJobForSession({
    sessionId,
    jobId: `${FOREGROUND_SHELL_JOB_PREFIX}call_does_not_exist`,
    manager: undefined,
    isStreaming: true
  })
  assert.equal(missingCancel.ok, false)

  // Failed long-running foreground bash retains 'error' terminal state.
  trackForegroundShellEvent(
    sessionId,
    {
      type: 'tool_execution_start',
      toolName: 'bash',
      toolCallId: 'call_fg_err',
      args: { command: 'python3 broken.py' }
    },
    startMs
  )
  trackForegroundShellEvent(sessionId, {
    type: 'tool_execution_end',
    toolName: 'bash',
    toolCallId: 'call_fg_err',
    isError: true
  })
  const afterError = listLongRunningForegroundShellJobs({ sessionId })
  const errJob = afterError.jobs.find(
    (j) => j.jobId === `${FOREGROUND_SHELL_JOB_PREFIX}call_fg_err`
  )
  assert.ok(errJob)
  assert.equal(errJob.state, 'failed')
  assert.ok(typeof errJob.completedAt === 'number' && errJob.completedAt >= errJob.startedAt)

  trackForegroundShellEvent(sessionId, { type: 'agent_end' })
  clearForegroundShellJobs(sessionId)
  clearShellJobDescriptions(sessionId)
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
  assert.match(unbounded, /data-phi-background-job-group-scroll="shell"/)
  assert.doesNotMatch(unbounded, /data-overlayscrollbars/)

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

  const animatedGroup = renderToStaticMarkup(
    createElement(
      BackgroundJobGroup,
      {
        id: 'shell',
        title: '后台命令与脚本',
        count: 31,
        expanded: true,
        bodyMaxHeight: 751,
        animatedList: true,
        onToggle: () => undefined
      },
      createElement('div', { 'data-phi-animated-row': 'true' }, 'item-1')
    )
  )
  assert.match(animatedGroup, /data-phi-overlay-scroll="true"/)
  assert.match(animatedGroup, /data-phi-animated-list="true"/)
  assert.match(animatedGroup, /max-height:751px/)
  assert.doesNotMatch(animatedGroup, /\.css-[a-z0-9]+\s+[01]\b/)
  assert.match(animatedGroup, /border-top:1px solid/)
  assert.match(
    animatedGroup,
    /\.css-[a-z0-9]+\s+\[data-phi-animated-row="true"\]:not\(\[data-al-state\]\)\{opacity:0;\}/
  )
})

test('computeBackgroundJobGroupMaxHeights keeps bounded per-group internal scroll across single and multi-expanded categories', () => {
  const makeSection = (
    id: BackgroundJobCategorySection['id'],
    count: number,
    defaultExpanded: boolean
  ): BackgroundJobCategorySection => ({
    id,
    items: Array.from({ length: count }, (_, idx) => ({
      kind: 'job' as const,
      key: `${id}:${idx}`,
      active: false,
      timestamp: '2026-12-28T00:00:00.000Z',
      job: {} as never
    })),
    includeAppUpdate: false,
    totalCount: count,
    runningCount: defaultExpanded ? 1 : 0,
    errorCount: 0,
    completedCount: count,
    cancelledCount: 0,
    defaultExpanded
  })

  const subagents = makeSection('subagents', 2, false)
  const shell = makeSection('shell', 31, true)
  const system = makeSection('system', 3, false)
  const sections = [subagents, shell, system]

  // Pre-layout / SSR fallback stays bounded (never null).
  const preLayout = computeBackgroundJobGroupMaxHeights(
    sections,
    { subagents: false, shell: true, system: false },
    0
  )
  assert.equal(preLayout.shell, FALLBACK_EXPANDED_GROUP_MAX_HEIGHT_PX)

  // 1 expanded group (e.g. subagents & system collapsed, shell 31 rows expanded) fills remaining
  // panel height after all 3 headers (3*44=132) + 2 dividers (2) + vertical padding (16) = 150px.
  const singleExpanded = computeBackgroundJobGroupMaxHeights(
    sections,
    { subagents: false, shell: true, system: false },
    850
  )
  assert.equal(singleExpanded.shell, 700)

  // 2 expanded groups where subagents only has 2 compact rows (8 + 2*32 = 72px):
  // water-filling locks subagents at its compact natural height and gives shell the remaining 628px.
  const shortAndTall = computeBackgroundJobGroupMaxHeights(
    sections,
    { subagents: true, shell: true, system: false },
    850
  )
  assert.equal(shortAndTall.subagents, MIN_EXPANDED_GROUP_MAX_HEIGHT_PX)
  assert.equal(shortAndTall.shell, 628)

  // Short sibling groups (subagents=1, workflows=1, system=2) keep an invariant 160px ceiling
  // across all 16 expand/collapse permutations so toggling system or workflows never mutates
  // subagents' bodyMaxHeight prop or triggers cross-group re-renders.
  const fourSections = [
    makeSection('subagents', 1, true),
    makeSection('workflows', 1, false),
    makeSection('shell', 47, true),
    makeSection('system', 2, false)
  ]
  for (let mask = 0; mask < 16; mask += 1) {
    const heights = computeBackgroundJobGroupMaxHeights(
      fourSections,
      {
        subagents: Boolean(mask & 1),
        workflows: Boolean(mask & 2),
        shell: Boolean(mask & 4),
        system: Boolean(mask & 8)
      },
      776
    )
    assert.equal(heights.subagents, MIN_EXPANDED_GROUP_MAX_HEIGHT_PX)
    assert.equal(heights.workflows, MIN_EXPANDED_GROUP_MAX_HEIGHT_PX)
    assert.equal(heights.system, MIN_EXPANDED_GROUP_MAX_HEIGHT_PX)
  }

  // 2 tall expanded groups split available height evenly and floor at MIN_EXPANDED_GROUP_MAX_HEIGHT_PX on tiny viewports.
  const tallSubagents = makeSection('subagents', 24, true)
  const twoTall = computeBackgroundJobGroupMaxHeights(
    [tallSubagents, shell, system],
    { subagents: true, shell: true, system: false },
    850
  )
  assert.equal(twoTall.subagents, 350)
  assert.equal(twoTall.shell, 350)

  const tinyViewport = computeBackgroundJobGroupMaxHeights(
    [tallSubagents, shell, system],
    { subagents: true, shell: true, system: true },
    320
  )
  assert.equal(tinyViewport.subagents, MIN_EXPANDED_GROUP_MAX_HEIGHT_PX)
  assert.equal(tinyViewport.shell, MIN_EXPANDED_GROUP_MAX_HEIGHT_PX)
  assert.equal(tinyViewport.system, MIN_EXPANDED_GROUP_MAX_HEIGHT_PX)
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

  // Subsequent call in same drift episode: one-shot, does not spam.
  const next = makeBashResult('c_after', 'docker inspect biocontainers/diann:v1.8.1_cv1')
  assert.equal(next?.additionalContext, undefined)

  // Calling Wrapper resets both counter and one-shot flag so a later drift episode is caught again.
  onToolResult(
    {
      type: 'tool_result',
      toolCallId: 'c_wrap_reset',
      toolName: 'Wrapper',
      input: { task: 'Retry wrapper', background: true },
      content: [{ type: 'text', text: 'started' }],
      isError: false
    },
    {}
  )
  for (let i = 1; i < WRAPPER_DRIFT_BASH_THRESHOLD; i += 1) {
    assert.equal(
      makeBashResult(`c2_${i}`, `docker run --rm biocontainers/diann:v1.8.1_cv1 --retry ${i}`)
        ?.additionalContext,
      undefined
    )
  }
  const retriggered = makeBashResult('c2_trigger', 'docker logs diann_container')
  assert.ok(
    retriggered?.additionalContext,
    'expected Wrapper drift guidance to re-arm after Wrapper call'
  )
})

test('execution-harness enables Wrapper drift reminder by default when wrapperSupported is omitted and disables when false', () => {
  const runDrift = (
    opts?: Parameters<typeof createExecutionHarnessExtension>[0]
  ): string | undefined => {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
    const ext = createExecutionHarnessExtension(opts)
    ext({
      on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(name, fn)
      },
      getActiveTools: () => ['bash', 'Wrapper']
    } as unknown as Parameters<typeof ext>[0])
    const onToolResult = handlers.get('tool_result')!
    let last: { additionalContext?: string } | undefined
    for (let i = 1; i <= WRAPPER_DRIFT_BASH_THRESHOLD; i += 1) {
      last = onToolResult(
        {
          type: 'tool_result',
          toolCallId: `d-${i}`,
          toolName: 'bash',
          input: { command: `docker logs ctr-${i}` },
          content: [{ type: 'text', text: 'ok' }],
          isError: false
        },
        {}
      ) as { additionalContext?: string } | undefined
    }
    return last?.additionalContext
  }

  assert.ok(
    runDrift(),
    'default options (wrapperSupported omitted) must keep Wrapper drift guardrail active'
  )
  assert.equal(
    runDrift({ wrapperSupported: false }),
    undefined,
    'explicit wrapperSupported: false (Windows Native) must disable Wrapper drift guardrail'
  )
})

test('listShellJobsForSession output with description and completedAt passes strict kernel shellJobsListResultSchema', async () => {
  const sessionId = 'sess-kernel-schema-check'
  clearForegroundShellJobs(sessionId)
  clearShellJobDescriptions(sessionId)
  try {
    const startMs = Date.now() - 10_000
    recordShellJobDescriptionFromEvent(sessionId, {
      type: 'tool_execution_start',
      toolName: 'bash',
      toolCallId: 'call-schema-1',
      intent: 'Run DIA-NN container'
    })
    trackForegroundShellEvent(
      sessionId,
      {
        type: 'tool_execution_start',
        toolName: 'bash',
        toolCallId: 'call-schema-1',
        args: { command: 'docker run --rm diann' }
      },
      startMs
    )
    trackForegroundShellEvent(
      sessionId,
      {
        type: 'tool_execution_end',
        toolName: 'bash',
        toolCallId: 'call-schema-1',
        isError: true
      },
      startMs + 5_000
    )

    // Aborted agent_end marks an in-flight foreground bash as cancelled (not completed).
    trackForegroundShellEvent(
      sessionId,
      {
        type: 'tool_execution_start',
        toolName: 'bash',
        toolCallId: 'call-schema-aborted',
        args: { command: 'sleep 999' }
      },
      startMs
    )
    trackForegroundShellEvent(
      sessionId,
      {
        type: 'agent_end',
        aborted: true
      },
      startMs + 6_000
    )

    const rawJobs = await listShellJobsForSession({
      sessionId,
      manager: {
        getAllJobs: () => [
          {
            id: 'async-bash-1',
            type: 'bash',
            status: 'completed',
            startTime: startMs,
            endTime: startMs + 9_000,
            label: 'echo done'
          }
        ],
        cancel: () => false
      },
      isStreaming: false
    })
    const parsed = shellJobsListResultSchema.parse(rawJobs)
    const managedJob = parsed.find((job) => job.jobId === 'async-bash-1')
    assert.ok(managedJob, 'expected managed async bash job in kernel-validated result')
    assert.equal(managedJob.completedAt, startMs + 9_000)
    const failedJob = parsed.find((job) => job.jobId === 'fg:call-schema-1')
    assert.ok(failedJob, 'expected terminal failed fg job in kernel-validated result')
    assert.equal(failedJob.state, 'failed')
    assert.equal(failedJob.description, 'Run DIA-NN container')
    assert.equal(failedJob.completedAt, startMs + 5_000)

    const abortedJob = parsed.find((job) => job.jobId === 'fg:call-schema-aborted')
    assert.ok(abortedJob, 'expected aborted fg job in kernel-validated result')
    assert.equal(abortedJob.state, 'cancelled')
    assert.equal(abortedJob.completedAt, startMs + 6_000)
  } finally {
    clearForegroundShellJobs(sessionId)
    clearShellJobDescriptions(sessionId)
  }
})

test('startOwnedBackgroundProcessCleanup returns immediately after SIGTERM and scopes async container cleanup by createdBeforeMs', async () => {
  const sessionId = 'two-phase-abort-session'
  // Spawn a child that traps SIGTERM and signals readiness so only detached finish() SIGKILL can reap it.
  const child = spawn(
    process.execPath,
    ['-e', 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)'],
    {
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true,
      env: { ...process.env, [PHI_OWNER_SESSION_ENV]: sessionId }
    }
  )
  assert.ok(child.pid, 'expected stubborn child pid')
  const pid = child.pid
  await new Promise<void>((resolveReady, rejectReady) => {
    child.stdout?.once('data', () => resolveReady())
    child.once('error', rejectReady)
  })

  const binDir = mkdtempSync(join(tmpdir(), 'phi-fake-docker-'))
  const logFile = join(binDir, 'docker.log')
  const fakeDocker = join(binDir, 'docker')
  const cutoffMs = Date.parse('2026-12-24T12:00:00.000Z')
  writeFileSync(
    fakeDocker,
    [
      '#!/bin/sh',
      `echo "$*" >> "${logFile}"`,
      'if [ "$1" = "ps" ]; then',
      '  printf "old_ctr_1111\\nnew_ctr_2222\\n"',
      '  exit 0',
      'fi',
      'if [ "$1" = "inspect" ]; then',
      '  printf "old_ctr_1111\\t2026-12-24T11:59:50.000Z\\n"',
      '  printf "new_ctr_2222\\t2026-12-24T12:00:05.000Z\\n"',
      '  exit 0',
      'fi',
      'exit 0'
    ].join('\n'),
    'utf8'
  )
  chmodSync(fakeDocker, 0o755)

  try {
    const t0 = Date.now()
    const handle = await startOwnedBackgroundProcessCleanup({
      sessionId,
      extraPids: [pid],
      graceMs: 120,
      macPsSnapshot: async () => ({
        stdout: `${pid} ${pid} ${process.pid} node ${PHI_OWNER_SESSION_ENV}=${sessionId}`
      }),
      containerRuntimeBins: []
    })
    const phase1Ms = Date.now() - t0
    assert.ok(
      phase1Ms < 100,
      `expected phase 1 to return before graceMs (120ms), took ${phase1Ms}ms`
    )

    const result = await handle.finish()
    assert.ok(
      result.forceKilledPids.includes(pid),
      'expected detached finish() to SIGKILL stubborn child'
    )

    // Verify createdBeforeMs preserves containers spawned by a newer turn after the abort cutoff.
    const terminated = await terminateOwnedContainers({
      sessionId,
      createdBeforeMs: cutoffMs,
      containerRuntimeBins: ['docker'],
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` }
    })
    assert.deepEqual(terminated, ['docker:old_ctr_1111'])
    const log = readFileSync(logFile, 'utf8')
    assert.match(log, /stop -t 2 old_ctr_1111/)
    assert.match(log, /rm -f old_ctr_1111/)
    assert.doesNotMatch(log, /(?:stop|rm)\b[^\n]*new_ctr_2222/)
  } finally {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // Already exited.
    }
    rmSync(binDir, { recursive: true, force: true })
  }
})
