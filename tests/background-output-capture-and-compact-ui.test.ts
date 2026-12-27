import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  BACKGROUND_SHELL_OUTPUT_TAIL_CHARS,
  summarizeBackgroundOutputLine,
  type BackgroundShellJob
} from '../src/shared/backgroundJobTypes'
import { WRAPPER_RUN_LOG_TAIL_MAX_CHARS, type WrapperRun } from '../src/shared/wrapperTypes'
import {
  clearForegroundShellJobs,
  FOREGROUND_BASH_MONITOR_THRESHOLD_MS,
  listLongRunningForegroundShellJobs,
  trackForegroundShellEvent
} from '../src/main/agent/engine/in-process/foreground-shell-jobs'
import {
  listShellJobsForSession,
  type SessionShellJobManagerLike
} from '../src/main/agent/engine/in-process/orphaned-shell-jobs'
import { ChatShellJobs } from '../src/main/agent/jobs/chat-shell-jobs'
import { createLocalExecution } from '../src/main/agent/workspace-host/local-exec'
import { continuationPrompt } from '../src/main/agent/agents/run-continue'
import {
  readTail,
  resolveWrapperRunLogTail
} from '../src/main/agent/wrappers/composition/stored-job-status'
import { jobDetail } from '../src/renderer/src/features/jobs/lib/backgroundJobLabels'
import {
  COMPACT_OUTPUT_MAX_LINES,
  jobActivityEntries
} from '../src/renderer/src/features/jobs/lib/jobActivity'
import type { UnifiedBackgroundJob } from '../src/renderer/src/features/jobs/lib/backgroundJobs'

test('foreground-promoted bash jobs capture live partialResult and final result with secret redaction and tail cap', () => {
  const sessionId = 'fg-live-output-session'
  clearForegroundShellJobs(sessionId)
  try {
    const startMs = 10_000
    trackForegroundShellEvent(
      sessionId,
      {
        type: 'tool_execution_start',
        toolName: 'bash',
        toolCallId: 'call_live_1',
        args: { command: 'python train.py' }
      },
      startMs
    )
    trackForegroundShellEvent(
      sessionId,
      {
        type: 'tool_execution_update',
        toolName: 'bash',
        toolCallId: 'call_live_1',
        partialResult: {
          content: [{ type: 'text', text: 'epoch 1/5\ntoken=super-secret-value\nepoch 2/5' }]
        }
      },
      startMs + 1_500
    )

    const running = listLongRunningForegroundShellJobs({
      sessionId,
      now: startMs + FOREGROUND_BASH_MONITOR_THRESHOLD_MS + 100
    })
    assert.equal(running.jobs.length, 1)
    assert.equal(running.jobs[0]?.jobId, 'fg:call_live_1')
    assert.equal(running.jobs[0]?.state, 'running')
    assert.match(running.jobs[0]?.output ?? '', /epoch 2\/5/)
    assert.doesNotMatch(running.jobs[0]?.output ?? '', /super-secret-value/)

    const hugeTail = `${'x'.repeat(BACKGROUND_SHELL_OUTPUT_TAIL_CHARS + 500)}\ndone_marker`
    trackForegroundShellEvent(
      sessionId,
      {
        type: 'tool_execution_end',
        toolName: 'bash',
        toolCallId: 'call_live_1',
        isError: false,
        result: { content: [{ type: 'text', text: hugeTail }] }
      },
      startMs + FOREGROUND_BASH_MONITOR_THRESHOLD_MS + 500
    )

    const finished = listLongRunningForegroundShellJobs({
      sessionId,
      now: startMs + FOREGROUND_BASH_MONITOR_THRESHOLD_MS + 600
    })
    assert.equal(finished.jobs.length, 1)
    assert.equal(finished.jobs[0]?.state, 'completed')
    assert.ok((finished.jobs[0]?.output?.length ?? 0) <= BACKGROUND_SHELL_OUTPUT_TAIL_CHARS)
    assert.match(finished.jobs[0]?.output ?? '', /done_marker$/)
  } finally {
    clearForegroundShellJobs(sessionId)
  }
})

test('managed AsyncJobManager bash jobs expose live progressText, live stream outputs, and terminal resultTail', async () => {
  const manager: SessionShellJobManagerLike = {
    getAllJobs: () => [
      {
        id: 'async_bash_1',
        type: 'bash',
        status: 'running',
        startTime: 1_000,
        label: 'echo progress',
        progressText: 'step 1\nAPI_KEY=sk-1234567890abcdefghijklmnop\nstep 2'
      },
      {
        id: 'child_bash_2',
        type: 'bash',
        status: 'running',
        startTime: 2_000,
        label: 'bg worker &',
        outputs: {
          list: async () => [{ id: 0, lines: 2, binary: false }],
          readLines: async () => ({ lines: ['worker booting', 'worker ready'] })
        }
      },
      {
        id: 'child_bash_3',
        type: 'bash',
        status: 'completed',
        startTime: 3_000,
        endTime: 4_000,
        label: 'finished worker &',
        resultText: 'exit 0',
        resultTail: { lines: ['batch 9', 'batch 10 complete'] }
      }
    ],
    cancel: () => false
  }

  const jobs = (await listShellJobsForSession({
    sessionId: 'managed-output-test-session',
    manager,
    isStreaming: false
  })) as Array<{ jobId: string; output?: string }>

  const byId = new Map(jobs.map((job) => [job.jobId, job]))
  assert.match(byId.get('async_bash_1')?.output ?? '', /step 2$/)
  assert.doesNotMatch(byId.get('async_bash_1')?.output ?? '', /sk-1234567890/)
  assert.equal(byId.get('child_bash_2')?.output, 'worker booting\nworker ready')
  assert.equal(byId.get('child_bash_3')?.output, 'batch 9\nbatch 10 complete')
})

test('ChatShellJobs + LocalExecution streams live output while running and keeps tail output on exit', async () => {
  if (process.platform === 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'phi-chat-shell-live-'))
  try {
    let retained = ''
    let sawLiveOutput = ''
    const jobs = new ChatShellJobs({
      resolveOrigin: () => ({
        sessionPath: 'phi://session/live-test',
        sessionTitle: 'Live Output Test',
        run: (command, signal, _jobId, onOutput) =>
          createLocalExecution(dir, process.env).run(['/bin/bash', '-c', command], {
            cwd: dir,
            ...(onOutput ? { onOutput: (_stream, chunk) => onOutput(chunk) } : {}),
            signal
          })
      }),
      publish: () => {},
      storeOutput: (_job, full) => {
        retained = full
        return join(dir, 'retained.log')
      },
      onError: (err) => {
        throw err
      }
    })

    jobs.start({
      sessionId: 'live_test_1',
      command:
        'printf "live_line_1\\n"; sleep 0.25; python3 -c "print(\\"pad_\\" * 1200)"; printf "final_tail_marker\\n" >&2'
    })

    const deadline = Date.now() + 2_000
    while (Date.now() < deadline) {
      const current = jobs.list()[0]
      if (current?.state === 'running' && current.output?.includes('live_line_1')) {
        sawLiveOutput = current.output
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.match(sawLiveOutput, /live_line_1/)

    const finishDeadline = Date.now() + 4_000
    while (Date.now() < finishDeadline && jobs.list()[0]?.state === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 30))
    }

    const finished = jobs.list()[0]
    assert.equal(finished?.state, 'completed')
    assert.match(finished?.output ?? '', /final_tail_marker\s*$/)
    assert.equal(finished?.output?.length, 4_000)
    assert.equal(finished?.outputPath, join(dir, 'retained.log'))
    assert.match(retained, /^live_line_1/)
    assert.match(retained, /final_tail_marker\s*$/)
    const prompt = continuationPrompt([{ type: 'shell_job_finished', shellJob: finished! }])
    assert.match(prompt, /final_tail_marker/)
    assert.match(prompt, /retained\.log/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readTail O(1) end-seek handles multi-byte UTF-8 boundaries and resolveWrapperRunLogTail respects QC gating', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-wrapper-tail-'))
  try {
    const logPath = join(dir, 'utf8.log')
    const repeated = Array.from({ length: 400 }, (_, i) => `第${i}行：集群任务运行正常 🚀`).join(
      '\n'
    )
    writeFileSync(logPath, repeated, 'utf-8')

    for (const maxChars of [17, 18, 19, 20, 64, 250]) {
      const tail = readTail(logPath, maxChars)
      assert.equal(
        tail.includes('\uFFFD'),
        false,
        `unexpected replacement char at maxChars=${maxChars}`
      )
      assert.equal(tail, repeated.slice(-maxChars))
    }

    const runId = 'run-log-tail-1'
    const runDir = join(dir, 'wrappers', 'runs', runId)
    mkdirSync(join(runDir, 'logs'), { recursive: true })
    writeFileSync(
      join(runDir, 'logs', 'stdout.log'),
      `${'line\n'.repeat(800)}Authorization: Bearer secret-jwt-token\nSLURM job 222089 COMPLETED\n`,
      'utf-8'
    )

    const baseRun: WrapperRun = {
      runId,
      planId: 'plan-1',
      revision: 1,
      state: 'completed',
      actor: 'user',
      wrapper: { canonicalId: 'nf-core/rnaseq', version: '1.0.0' },
      trustTier: 'curated',
      executor: 'slurm-controller',
      profile: 'singularity',
      cwd: dir,
      outDir: 'results',
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:01:00.000Z'
    }

    const resolved = resolveWrapperRunLogTail(baseRun, dir)
    assert.ok(resolved)
    assert.ok(resolved.length <= WRAPPER_RUN_LOG_TAIL_MAX_CHARS)
    assert.match(resolved, /SLURM job 222089 COMPLETED$/)
    assert.doesNotMatch(resolved, /secret-jwt-token/)

    const qcGated = resolveWrapperRunLogTail({ ...baseRun, researchQcExpected: true }, dir)
    assert.equal(qcGated, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('list row subtitle summarizes output to 1 compact line and detail activity caps shell & wrapper lines', () => {
  const fiftyLines = Array.from(
    { length: 50 },
    (_, idx) => `progress line ${idx + 1} ${'a'.repeat(30)}`
  ).join('\n')
  const summary = summarizeBackgroundOutputLine(fiftyLines, 80)
  assert.ok(summary)
  assert.equal(summary.includes('\n'), false)
  assert.ok(summary.length <= 80)
  assert.match(summary, /^progress line 50/)

  const shellJob: BackgroundShellJob = {
    agentSessionId: 's1',
    jobId: 'j1',
    sessionId: 's1',
    sessionPath: 'phi://session/s1',
    sessionTitle: 'Chat',
    command: 'seq 1 50',
    state: 'running',
    startedAt: '2026-12-26T00:00:00.000Z',
    output: fiftyLines
  }
  const unifiedShell: UnifiedBackgroundJob = {
    kind: 'shell',
    key: 'shell:s1:j1',
    active: true,
    timestamp: shellJob.startedAt,
    run: shellJob
  }

  const rowSubtitle = jobDetail(unifiedShell, Date.parse('2026-12-26T00:00:05.000Z'))
  assert.equal(rowSubtitle.includes('\n'), false)
  assert.equal(rowSubtitle.includes('progress line 1 '), false)
  assert.match(rowSubtitle, /progress line 50/)

  const shellEntries = jobActivityEntries(unifiedShell).filter((entry) => entry.kind === 'output')
  assert.equal(shellEntries.length, COMPACT_OUTPUT_MAX_LINES)
  assert.match(shellEntries[0]?.text ?? '', /^progress line 37 /)
  assert.match(shellEntries.at(-1)?.text ?? '', /^progress line 50 /)

  const unifiedWrapper: UnifiedBackgroundJob = {
    kind: 'wrapper',
    key: 'wrapper:w1',
    active: true,
    timestamp: '2026-12-26T00:00:00.000Z',
    run: {
      runId: 'w1',
      planId: 'p1',
      revision: 1,
      state: 'running',
      actor: 'agent',
      wrapper: { canonicalId: 'demo/qc', version: '1.0.0' },
      trustTier: 'curated',
      executor: 'slurm-controller',
      profile: 'singularity',
      cwd: '/tmp',
      outDir: 'out',
      logTail: fiftyLines,
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:05.000Z'
    }
  }
  const wrapperOutEntries = jobActivityEntries(unifiedWrapper).filter(
    (entry) => entry.kind === 'output'
  )
  assert.equal(wrapperOutEntries.length, COMPACT_OUTPUT_MAX_LINES)
  assert.match(wrapperOutEntries.at(-1)?.text ?? '', /^progress line 50 /)
})
