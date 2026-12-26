import assert from 'node:assert/strict'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  listBackgroundAgentJobs,
  type BackgroundAgentJobListingOptions
} from '../src/main/agent/jobs/background-agent-job-listing'
import { readColdSessionAgentRuns } from '../src/main/agent/session/kernel-child-run-recovery'
import {
  appendSessionEvent,
  createPhiSession,
  recordKernelRuntimeReference
} from '../src/main/agent/session/session-store'

async function withPhiDir<T>(callback: (agentDir: string) => Promise<T>): Promise<T> {
  const previous = process.env.PI_CODING_AGENT_DIR
  const agentDir = realpathSync(mkdtempSync(join(tmpdir(), 'phi-kernel-agent-jobs-')))
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    return await callback(agentDir)
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(agentDir, { recursive: true, force: true })
  }
}

function kernelSession(agentDir: string, kernelSessionId: string): string {
  const phi = createPhiSession({
    kind: 'ordinary',
    cwd: '/workspace',
    cwdRealPath: '/workspace',
    title: 'Kernel background work',
    permissionMode: 'auto'
  })
  recordKernelRuntimeReference(phi.sessionId, {
    kind: 'phi-kernel',
    version: 1,
    kernelSessionId,
    host: { kind: 'local', agentDir }
  })
  return phi.sessionId
}

function listingOptions(
  agentDir: string,
  phiSessionId: string,
  runs: readonly Record<string, unknown>[]
): BackgroundAgentJobListingOptions {
  return {
    agentDir,
    resolveRecoverableJobOrigin: (originSessionId) =>
      originSessionId === 'runtime-1' ? { phiSessionId, cwd: '/workspace' } : undefined,
    currentRuntimeOriginScope: () => undefined,
    optionalStringField: (record, key) =>
      typeof record[key] === 'string' ? (record[key] as string) : undefined,
    listAgentRuns: async () => runs
  }
}

function writeKernelReceipts(
  agentDir: string,
  kernelSessionId: string,
  receipts: readonly Record<string, unknown>[]
): void {
  const directory = join(agentDir, 'phi-kernel', 'sessions', kernelSessionId)
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'agent-runs.jsonl'),
    `${receipts.map((receipt) => JSON.stringify(receipt)).join('\n')}\n`
  )
}

test('kernel live background agent runs appear while running and after completion', () =>
  withPhiDir(async (agentDir) => {
    const phiSessionId = kernelSession(agentDir, 'kernel-live')
    const acceptedAt = '2026-11-10T08:00:00.000Z'
    const jobs = await listBackgroundAgentJobs(
      listingOptions(agentDir, phiSessionId, [
        {
          requestId: 'request-running',
          runId: 'run-running',
          agentSessionId: 'runtime-1',
          agent: 'General',
          task: 'Inspect the inputs',
          state: 'running',
          origin: 'tool',
          background: true,
          acceptedAt,
          startedAt: Date.parse('2026-11-10T08:00:01.000Z'),
          toolCalls: 2,
          lastStep: 'reading'
        },
        {
          requestId: 'request-done',
          runId: 'run-done',
          agentSessionId: 'runtime-1',
          agent: 'General',
          task: 'Inspect the outputs',
          state: 'done',
          origin: 'tool',
          background: true,
          acceptedAt,
          startedAt: Date.parse('2026-11-10T08:00:02.000Z'),
          completedAt: Date.parse('2026-11-10T08:01:00.000Z')
        }
      ])
    )

    assert.deepEqual(
      jobs.map((job) => [job.agentRunId, job.agentName, job.state]),
      [
        ['run-done', 'General', 'done'],
        ['run-running', 'General', 'running']
      ]
    )
    assert.equal(jobs[0]?.sessionId, phiSessionId)
    assert.equal(jobs[0]?.completedAt, '2026-11-10T08:01:00.000Z')
    assert.equal(jobs[1]?.toolCalls, 2)
  }))

test('kernel receipt journal restores foreground and background agents as cold jobs after restart', () =>
  withPhiDir(async (agentDir) => {
    const phiSessionId = kernelSession(agentDir, 'kernel-cold')
    const accepted = (
      requestId: string,
      agent: string,
      background: boolean
    ): Record<string, unknown> => ({
      state: 'accepted',
      requestId,
      agent,
      task: 'Persisted task',
      origin: 'tool',
      background,
      at: '2026-11-10T08:00:00.000Z'
    })
    const started = (
      requestId: string,
      runId: string,
      startedAt: number
    ): Record<string, unknown> => ({
      state: 'started',
      requestId,
      runId,
      startedAt,
      at: '2026-11-10T08:00:01.000Z'
    })
    const terminal = (
      requestId: string,
      runId: string,
      status: 'done' | 'error' | 'cancelled' | 'unknown',
      completedAt?: number
    ): Record<string, unknown> => ({
      state: 'terminal',
      requestId,
      runId,
      status,
      ...(completedAt === undefined ? {} : { completedAt }),
      at: '2026-11-10T08:02:00.000Z'
    })
    writeKernelReceipts(agentDir, 'kernel-cold', [
      accepted('request-done', 'General', true),
      started('request-done', 'run-done', 1000),
      terminal('request-done', 'run-done', 'done', 5000),
      accepted('request-error', 'Researcher', true),
      started('request-error', 'run-error', 2000),
      terminal('request-error', 'run-error', 'error', 6000),
      accepted('request-cancelled', 'Researcher', true),
      started('request-cancelled', 'run-cancelled', 3000),
      terminal('request-cancelled', 'run-cancelled', 'cancelled', 7000),
      accepted('request-unknown', 'Researcher', true),
      started('request-unknown', 'run-unknown', 4000),
      terminal('request-unknown', 'run-unknown', 'unknown'),
      accepted('request-open', 'Researcher', true),
      started('request-open', 'run-open', 5000),
      accepted('request-foreground', 'Researcher', false),
      started('request-foreground', 'run-foreground', 6000),
      terminal('request-foreground', 'run-foreground', 'done', 8000)
    ])

    const jobs = await listBackgroundAgentJobs(listingOptions(agentDir, phiSessionId, []))

    assert.deepEqual(
      jobs.map((job) => [job.agentRunId, job.agentName, job.state]),
      [
        ['run-foreground', 'Researcher', 'done'],
        ['run-open', 'Researcher', 'interrupted'],
        ['run-unknown', 'Researcher', 'interrupted'],
        ['run-cancelled', 'Researcher', 'cancelled'],
        ['run-error', 'Researcher', 'error'],
        ['run-done', 'General', 'done']
      ]
    )
    assert.deepEqual(
      jobs.map((job) => job.startedAt),
      [
        '1970-01-01T00:00:06.000Z',
        '1970-01-01T00:00:05.000Z',
        '1970-01-01T00:00:04.000Z',
        '1970-01-01T00:00:03.000Z',
        '1970-01-01T00:00:02.000Z',
        '1970-01-01T00:00:01.000Z'
      ]
    )
    for (const job of jobs) {
      assert.equal(job.sessionId, phiSessionId)
      assert.equal(job.sessionTitle, 'Kernel background work')
      assert.equal(job.background, job.agentRunId !== 'run-foreground')
      assert.equal(job.task, 'Persisted task')
      assert.equal(job.canControl, false)
      assert.equal(job.historyAvailable, false)
    }
    assert.equal(jobs[0]?.completedAt, '1970-01-01T00:00:08.000Z')
    assert.equal(jobs[1]?.completedAt, undefined)
    assert.equal(jobs[5]?.completedAt, '1970-01-01T00:00:05.000Z')
  }))

function remoteSshKernelSession(kernelSessionId: string): string {
  const phi = createPhiSession({
    kind: 'project',
    projectId: 'proj-ssh-1',
    projectLocation: {
      kind: 'ssh',
      hostProfileId: 'gpu-host',
      rootPath: '/remote/work/a-7-8',
      canonicalRoot: '/remote/work/a-7-8'
    },
    cwd: '/remote/work/a-7-8',
    cwdRealPath: '/remote/work/a-7-8',
    title: 'SSH remote background work',
    permissionMode: 'auto'
  })
  recordKernelRuntimeReference(phi.sessionId, {
    kind: 'phi-kernel',
    version: 1,
    kernelSessionId,
    host: {
      kind: 'ssh',
      hostProfileId: 'gpu-host',
      projectId: 'proj-ssh-1',
      projectRoot: '/remote/work/a-7-8',
      runtimeRoot: '/home/user/.phi/remote-runtime',
      home: '/home/user',
      agentDir: '/home/user/.phi/agent'
    }
  })
  return phi.sessionId
}

test('remote SSH kernel sessions recover cold subagent history from local session events and deduplicate live runs', () =>
  withPhiDir(async (agentDir) => {
    const phiSessionId = remoteSshKernelSession('kernel-ssh-cold')

    // 1. Background Wrapper run completed normally
    appendSessionEvent(phiSessionId, {
      type: 'agent_execution_started',
      toolCallId: 'call_wrap_1',
      agentName: 'Wrapper',
      task: 'Run DIA-NN workflow',
      createdAt: '2026-12-23T10:00:00.000Z'
    })
    appendSessionEvent(phiSessionId, {
      type: 'agent_execution_background',
      toolCallId: 'call_wrap_1',
      agentName: 'Wrapper',
      agentRunId: 'run-wrapper-1',
      createdAt: '2026-12-23T10:00:01.000Z'
    })
    appendSessionEvent(phiSessionId, {
      type: 'agent_execution_completed',
      toolCallId: 'call_wrap_1',
      agentName: 'Wrapper',
      agentRunId: 'run-wrapper-1',
      isError: false,
      toolCalls: 4,
      createdAt: '2026-12-23T10:05:00.000Z'
    })

    // 2. Foreground General run failed
    appendSessionEvent(phiSessionId, {
      type: 'agent_execution_started',
      toolCallId: 'call_gen_2',
      agentName: 'General',
      task: 'Inspect failure logs',
      createdAt: '2026-12-23T10:06:00.000Z'
    })
    appendSessionEvent(phiSessionId, {
      type: 'agent_execution_completed',
      toolCallId: 'call_gen_2',
      agentName: 'General',
      isError: true,
      error: 'nonzero exit',
      createdAt: '2026-12-23T10:07:00.000Z'
    })

    // 3. Cancelled run
    appendSessionEvent(phiSessionId, {
      type: 'agent_execution_started',
      toolCallId: 'call_cancel_3',
      agentName: 'Researcher',
      task: 'Search literature',
      background: true,
      agentRunId: 'run-cancel-3',
      createdAt: '2026-12-23T10:08:00.000Z'
    })
    appendSessionEvent(phiSessionId, {
      type: 'agent_execution_completed',
      toolCallId: 'call_cancel_3',
      agentName: 'Researcher',
      agentRunId: 'run-cancel-3',
      isError: true,
      cancelled: true,
      createdAt: '2026-12-23T10:09:00.000Z'
    })

    // 4. App-restarted run (should map to interrupted, not cancelled)
    appendSessionEvent(phiSessionId, {
      type: 'agent_execution_started',
      toolCallId: 'call_restart_4',
      agentName: 'Wrapper',
      task: 'Pull container image',
      background: true,
      agentRunId: 'run-restart-4',
      createdAt: '2026-12-23T10:10:00.000Z'
    })
    appendSessionEvent(phiSessionId, {
      type: 'agent_execution_completed',
      toolCallId: 'call_restart_4',
      agentName: 'Wrapper',
      isError: true,
      cancelled: true,
      error: 'app_restarted',
      createdAt: '2026-12-23T10:11:00.000Z'
    })

    // 5. Open run without completion event (interrupted)
    appendSessionEvent(phiSessionId, {
      type: 'agent_execution_started',
      toolCallId: 'call_open_5',
      agentName: 'PlanStep',
      task: 'Execute step 1',
      background: true,
      agentRunId: 'run-open-5',
      createdAt: '2026-12-23T10:12:00.000Z'
    })

    const coldJobs = await listBackgroundAgentJobs(listingOptions(agentDir, phiSessionId, []))
    assert.deepEqual(
      coldJobs.map((job) => [job.agentRunId, job.agentName, job.state, job.background]),
      [
        ['run-open-5', 'PlanStep', 'interrupted', true],
        ['run-restart-4', 'Wrapper', 'interrupted', true],
        ['run-cancel-3', 'Researcher', 'cancelled', true],
        ['call_gen_2', 'General', 'error', false],
        ['run-wrapper-1', 'Wrapper', 'done', true]
      ]
    )
    assert.equal(coldJobs[4]?.toolCalls, 4)
    assert.equal(coldJobs[4]?.completedAt, '2026-12-23T10:05:00.000Z')
    for (const job of coldJobs) {
      assert.equal(job.canControl, false)
      assert.equal(job.historyAvailable, false)
    }

    // Deduplicate against live runs by both agentRunId and toolCallId
    const mixedJobs = await listBackgroundAgentJobs(
      listingOptions(agentDir, phiSessionId, [
        {
          requestId: 'req-open',
          runId: 'run-open-5',
          agentSessionId: 'runtime-1',
          agent: 'PlanStep',
          task: 'Execute step 1',
          state: 'running',
          origin: 'host',
          background: true,
          startedAt: Date.parse('2026-12-23T10:12:00.000Z')
        },
        {
          requestId: 'req-gen',
          runId: 'run-gen-live-id',
          toolCallId: 'call_gen_2',
          agentSessionId: 'runtime-1',
          agent: 'General',
          task: 'Inspect failure logs',
          state: 'error',
          origin: 'tool',
          background: false,
          startedAt: Date.parse('2026-12-23T10:06:00.000Z')
        }
      ])
    )
    assert.equal(mixedJobs.length, 5)
    assert.equal(
      mixedJobs.filter((j) => j.agentRunId === 'run-open-5').length,
      1,
      'run-open-5 should not duplicate when live'
    )
    assert.equal(
      mixedJobs.filter((j) => j.toolCallId === 'call_gen_2').length,
      1,
      'call_gen_2 should deduplicate by toolCallId when live uses runtime runId'
    )

    // Appending a non-agent event followed by an agent event exercises the incremental byte-offset tail reader
    appendSessionEvent(phiSessionId, {
      type: 'assistant_message',
      text: 'Checking progress',
      createdAt: '2026-12-23T10:14:00.000Z'
    })
    const unchangedAfterNoise = await listBackgroundAgentJobs(
      listingOptions(agentDir, phiSessionId, [])
    )
    assert.equal(unchangedAfterNoise.length, 5)

    appendSessionEvent(phiSessionId, {
      type: 'agent_execution_started',
      toolCallId: 'call_new_6',
      agentName: 'Wrapper',
      task: 'Run post-processing',
      background: true,
      agentRunId: 'run-new-6',
      createdAt: '2026-12-23T10:15:00.000Z'
    })
    const refreshedJobs = await listBackgroundAgentJobs(listingOptions(agentDir, phiSessionId, []))
    assert.equal(refreshedJobs[0]?.agentRunId, 'run-new-6')
    assert.equal(refreshedJobs.length, 6)

    // Partial multi-byte UTF-8 write at EOF must not corrupt the task text across incremental reads
    const messagesPath = join(agentDir, 'sessions', phiSessionId, 'messages.jsonl')
    const utf8Line = Buffer.from(
      `${JSON.stringify({
        type: 'agent_execution_started',
        toolCallId: 'call_utf8_7',
        agentName: 'Wrapper',
        task: '运行中文蛋白质组分析流程',
        background: true,
        agentRunId: 'run-utf8-7',
        createdAt: '2026-12-23T10:16:00.000Z'
      })}\n`,
      'utf8'
    )
    const splitIndex = utf8Line.indexOf(Buffer.from('中', 'utf8')) + 1
    appendFileSync(messagesPath, utf8Line.subarray(0, splitIndex))
    const midWriteJobs = await listBackgroundAgentJobs(listingOptions(agentDir, phiSessionId, []))
    assert.equal(midWriteJobs.length, 6)
    appendFileSync(messagesPath, utf8Line.subarray(splitIndex))
    const completeUtf8Jobs = await listBackgroundAgentJobs(
      listingOptions(agentDir, phiSessionId, [])
    )
    assert.equal(completeUtf8Jobs.length, 7)
    assert.equal(completeUtf8Jobs[0]?.agentRunId, 'run-utf8-7')
    assert.equal(completeUtf8Jobs[0]?.task, '运行中文蛋白质组分析流程')
  }))

test('readColdSessionAgentRuns streams across 64KB chunk boundaries and ignores non-lifecycle step noise without re-sorting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-cold-stream-'))
  try {
    const sessionId = 'sess-stream-64k'
    const sessionDir = join(dir, 'sessions', sessionId)
    mkdirSync(sessionDir, { recursive: true })
    const messagesPath = join(sessionDir, 'messages.jsonl')

    // Write >100KB of padding user/assistant lines to span multiple 64KB chunks.
    const fillerLine = JSON.stringify({
      type: 'assistant',
      text: 'x'.repeat(20_000)
    })
    const startedLine = JSON.stringify({
      type: 'agent_execution_started',
      toolCallId: 'call-chunk-1',
      agentRunId: 'run-chunk-1',
      agentName: 'Wrapper',
      task: 'Run proteomics pipeline across chunk boundary',
      background: true,
      createdAt: '2026-12-24T01:00:00.000Z'
    })
    const partialTail = '{"type":"agent_execution_completed","toolCallId":"call-chunk-1"'
    writeFileSync(
      messagesPath,
      [fillerLine, fillerLine, fillerLine, fillerLine, startedLine, fillerLine].join('\n') +
        '\n' +
        partialTail
    )

    const first = readColdSessionAgentRuns(sessionId, { agentDir: dir })
    assert.equal(first.length, 1)
    assert.equal(first[0]?.id, 'run-chunk-1')
    assert.equal(first[0]?.status, 'interrupted')

    // Repeated poll with unchanged size/mtime (despite partial EOF line) must return cached reference.
    const second = readColdSessionAgentRuns(sessionId, { agentDir: dir })
    assert.equal(second, first)

    // Complete the partial line + verify state transitions to completed.
    appendFileSync(
      messagesPath,
      ',"isError":false,"toolCalls":7,"createdAt":"2026-12-24T01:05:00.000Z"}\n'
    )
    const third = readColdSessionAgentRuns(sessionId, { agentDir: dir })
    assert.equal(third.length, 1)
    assert.equal(third[0]?.status, 'completed')
    assert.equal(third[0]?.toolCalls, 7)

    // Appending an agent_execution_step line must not mutate or re-allocate the cached array.
    appendFileSync(
      messagesPath,
      JSON.stringify({
        type: 'agent_execution_step',
        toolCallId: 'call-chunk-1',
        label: 'still stepping'
      }) + '\n'
    )
    const fourth = readColdSessionAgentRuns(sessionId, { agentDir: dir })
    assert.equal(fourth, third)

    // Appending a >350KB single line (e.g. base64 image) followed by a new run must skip the
    // oversized line in O(1) memory without corrupting byte offsets.
    const hugeImageLine = JSON.stringify({
      type: 'user',
      imageBase64: 'A'.repeat(350_000)
    })
    const secondRunLine = JSON.stringify({
      type: 'agent_execution_started',
      toolCallId: 'call-after-huge',
      agentRunId: 'run-after-huge',
      agentName: 'General',
      task: 'After huge base64 line',
      background: false,
      createdAt: '2026-12-24T01:10:00.000Z'
    })
    appendFileSync(messagesPath, `${hugeImageLine}\n${secondRunLine}\n`)
    const fifth = readColdSessionAgentRuns(sessionId, { agentDir: dir })
    assert.equal(fifth.length, 2)
    assert.equal(fifth[1]?.id, 'run-after-huge')
    assert.equal(fifth[1]?.task, 'After huge base64 line')

    // Complete JSON event at EOF without a trailing newline must still be applied immediately,
    // and appending a trailing newline afterward must not duplicate or corrupt state.
    appendFileSync(
      messagesPath,
      JSON.stringify({
        type: 'agent_execution_completed',
        toolCallId: 'call-after-huge',
        agentRunId: 'run-after-huge',
        isError: false,
        toolCalls: 2,
        createdAt: '2026-12-24T01:12:00.000Z'
      })
    )
    const sixth = readColdSessionAgentRuns(sessionId, { agentDir: dir })
    assert.equal(sixth.length, 2)
    assert.equal(sixth[1]?.status, 'completed')
    assert.equal(sixth[1]?.toolCalls, 2)

    appendFileSync(messagesPath, '\n')
    const seventh = readColdSessionAgentRuns(sessionId, { agentDir: dir })
    assert.equal(seventh, sixth)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('listBackgroundAgentJobs prioritizes active running runs ahead of 50+ newer completed cold runs', () =>
  withPhiDir(async (agentDir) => {
    const phiSessionId = remoteSshKernelSession('kernel-ssh-50-cap')
    for (let i = 0; i < 55; i += 1) {
      const minute = String(i % 60).padStart(2, '0')
      appendSessionEvent(phiSessionId, {
        type: 'agent_execution_started',
        toolCallId: `cold-cap-${i}`,
        agentRunId: `cold-run-${i}`,
        agentName: 'General',
        task: `Cold run ${i}`,
        background: false,
        createdAt: `2026-12-24T02:${minute}:00.000Z`
      })
      appendSessionEvent(phiSessionId, {
        type: 'agent_execution_completed',
        toolCallId: `cold-cap-${i}`,
        agentRunId: `cold-run-${i}`,
        isError: false,
        createdAt: `2026-12-24T02:${minute}:30.000Z`
      })
    }

    const jobs = await listBackgroundAgentJobs({
      agentDir,
      resolveRecoverableJobOrigin: (originSessionId) =>
        originSessionId === 'kernel-ssh-50-cap'
          ? { phiSessionId, cwd: '/remote/work/a-7-8' }
          : undefined,
      currentRuntimeOriginScope: () => undefined,
      optionalStringField: (record, key) =>
        typeof record[key] === 'string' && record[key] ? (record[key] as string) : undefined,
      listAgentRuns: async () => [
        {
          agentSessionId: 'kernel-ssh-50-cap',
          runId: 'active-old-run',
          agent: 'Wrapper',
          task: 'Long-running DIA-NN job started earlier',
          background: true,
          state: 'started',
          startedAt: Date.parse('2026-12-24T00:01:00.000Z')
        }
      ]
    })

    assert.equal(jobs.length, 50)
    const activeJob = jobs.find((job) => job.agentRunId === 'active-old-run')
    assert.ok(activeJob, 'expected active running run to survive 50-item cap')
    assert.equal(activeJob.state, 'running')
  }))
