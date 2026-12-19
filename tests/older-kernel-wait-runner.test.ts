import assert from 'node:assert/strict'
import test from 'node:test'

import { OLDER_KERNEL_BUSY_ERROR_CODE } from '../src/shared/errorCodes'
import type { OlderKernelProbeResult } from '../src/shared/olderKernelWaitJobTypes'
import {
  chatItemFromPhiTimelineEvent,
  resolveOlderKernelRowMeta
} from '../src/renderer/src/features/chat/lib/chatTimelineNotices'
import { BackgroundJobsStore } from '../src/renderer/src/features/jobs/lib/backgroundJobsStore'
import {
  cancelOlderKernelWaitJob,
  isOlderKernelWaitActive,
  startOlderKernelWaitJob
} from '../src/renderer/src/features/jobs/lib/olderKernelWaitRunner'

test('startOlderKernelWaitJob polls in background, updates BackgroundJobsStore, and auto-resumes on release', async () => {
  const store = new BackgroundJobsStore({ getApi: () => undefined })
  const responses: OlderKernelProbeResult[] = [
    { status: 'still_busy', otherLockedSessions: 2 },
    { status: 'still_busy', otherLockedSessions: 1 },
    { status: 'released' }
  ]
  let probeIndex = 0
  let resumedCount = 0

  const finalJob = await startOlderKernelWaitJob({
    sessionId: 'sess-wait-1',
    sessionPath: 'phi-session:sess-wait-1',
    sessionTitle: 'Liver Regeneration',
    holderPid: 12345,
    holderStartedAt: 'linux:42',
    otherLockedSessions: 2,
    kernelSessionId: 'ksess-1',
    store,
    firstPollDelayMs: 2,
    pollIntervalMs: 2,
    probe: async (req) => {
      assert.equal(req.phiSessionId, 'sess-wait-1')
      assert.equal(req.expectedPid, 12345)
      assert.equal(req.expectedStartedAt, 'linux:42')
      assert.equal(req.kernelSessionId, 'ksess-1')
      const next = responses[probeIndex] ?? { status: 'released' }
      probeIndex += 1
      return next
    },
    onReleased: async () => {
      resumedCount += 1
    }
  })

  assert.equal(probeIndex, 3)
  assert.equal(resumedCount, 1)
  assert.equal(finalJob.state, 'succeeded')
  assert.equal(finalJob.pollCount, 3)
  assert.equal(finalJob.otherLockedSessions, 1)
  assert.ok(finalJob.finishedAt)
  assert.equal(isOlderKernelWaitActive('sess-wait-1'), false)

  const stored = store
    .getSnapshot()
    .data.olderKernelWaitJobs.find((j) => j.sessionId === 'sess-wait-1')
  assert.equal(stored?.state, 'succeeded')
  assert.equal(stored?.pollCount, 3)
})

test('cancelOlderKernelWaitJob immediately stops active polling and marks job cancelled without resuming', async () => {
  const store = new BackgroundJobsStore({ getApi: () => undefined })
  let resumedCount = 0
  let polls = 0

  const promise = startOlderKernelWaitJob({
    sessionId: 'sess-cancel-1',
    sessionPath: 'phi-session:sess-cancel-1',
    sessionTitle: 'Cancelable Wait',
    holderPid: 54321,
    holderStartedAt: 'linux:99',
    otherLockedSessions: 0,
    store,
    firstPollDelayMs: 5,
    pollIntervalMs: 50,
    probe: async () => {
      polls += 1
      return { status: 'still_busy', otherLockedSessions: 0 }
    },
    onReleased: () => {
      resumedCount += 1
    }
  })

  assert.equal(isOlderKernelWaitActive('sess-cancel-1'), true)
  const cancelled = cancelOlderKernelWaitJob('sess-cancel-1')
  assert.equal(cancelled, true)
  assert.equal(isOlderKernelWaitActive('sess-cancel-1'), false)

  const finalJob = await promise
  assert.equal(finalJob.state, 'cancelled')
  assert.equal(resumedCount, 0)
  assert.ok(polls <= 1)

  const stored = store
    .getSnapshot()
    .data.olderKernelWaitJobs.find((j) => j.sessionId === 'sess-cancel-1')
  assert.equal(stored?.state, 'cancelled')
})

test('startOlderKernelWaitJob tolerates transient probe errors and fails after 6 consecutive errors', async () => {
  const store = new BackgroundJobsStore({ getApi: () => undefined })
  let calls = 0

  const finalJob = await startOlderKernelWaitJob({
    sessionId: 'sess-err-1',
    holderPid: 11111,
    holderStartedAt: 'linux:1',
    otherLockedSessions: 0,
    store,
    firstPollDelayMs: 1,
    pollIntervalMs: 1,
    probe: async () => {
      calls += 1
      throw new Error('ssh_disconnect')
    },
    onReleased: () => {
      assert.fail('should not resume on repeated probe failures')
    }
  })

  assert.equal(calls, 6)
  assert.equal(finalJob.state, 'failed')
  assert.match(finalJob.error ?? '', /ssh_disconnect/)
})

test('chatItemFromPhiTimelineEvent extracts valid olderKernelBusy detail from run_failed and ignores malformed detail', () => {
  const valid = chatItemFromPhiTimelineEvent({
    id: 'evt-1',
    type: 'run_failed',
    errorCode: OLDER_KERNEL_BUSY_ERROR_CODE,
    errorMessage: 'An older Phi kernel is still running a task in this session.',
    errorDetail: {
      reason: 'older_kernel_busy',
      holderPid: 9876,
      holderStartedAt: 'linux:555',
      otherLockedSessions: 3,
      canTakeover: true,
      kernelSessionId: 'k-99'
    }
  })
  assert.ok(valid && valid.role === 'error')
  assert.deepEqual(valid.olderKernelBusy, {
    reason: 'older_kernel_busy',
    holderPid: 9876,
    holderStartedAt: 'linux:555',
    otherLockedSessions: 3,
    canTakeover: true,
    kernelSessionId: 'k-99'
  })

  const malformed = chatItemFromPhiTimelineEvent({
    id: 'evt-2',
    type: 'run_failed',
    errorCode: OLDER_KERNEL_BUSY_ERROR_CODE,
    errorMessage: 'busy',
    errorDetail: {
      reason: 'older_kernel_busy',
      holderPid: -1,
      holderStartedAt: '',
      otherLockedSessions: 0,
      canTakeover: true
    }
  })
  assert.ok(malformed && malformed.role === 'error')
  assert.equal(malformed.olderKernelBusy, undefined)
})

test('startOlderKernelWaitJob marks job failed when onReleased throws instead of reporting false success', async () => {
  const store = new BackgroundJobsStore({ getApi: () => undefined })

  const finalJob = await startOlderKernelWaitJob({
    sessionId: 'sess-resume-fail-1',
    holderPid: 22222,
    holderStartedAt: 'linux:7',
    otherLockedSessions: 0,
    store,
    firstPollDelayMs: 1,
    pollIntervalMs: 1,
    probe: async () => ({ status: 'released' }),
    onReleased: async () => {
      throw new Error('auto_resume_rejected')
    }
  })

  assert.equal(finalJob.state, 'failed')
  assert.match(finalJob.error ?? '', /auto_resume_rejected/)
  assert.equal(isOlderKernelWaitActive('sess-resume-fail-1'), false)
})

test('resolveOlderKernelRowMeta extracts nearest prior user prompt and marks historical errors superseded', () => {
  const activeRows = [
    { role: 'user', id: 'u1', content: 'first prompt' },
    { role: 'assistant', id: 'a1', content: 'first reply' },
    { role: 'user', id: 'u2', content: 'continue' },
    { role: 'error', id: 'e1', content: 'older kernel busy' }
  ]
  const atTail = resolveOlderKernelRowMeta((i) => activeRows[i], 3, activeRows.length)
  assert.equal(atTail.superseded, false)
  assert.deepEqual(atTail.retryTarget, { id: 'u2', content: 'continue', images: undefined })

  const historicalRows = [...activeRows, { role: 'assistant', id: 'a2', content: 'resumed ok' }]
  const superseded = resolveOlderKernelRowMeta((i) => historicalRows[i], 3, historicalRows.length)
  assert.equal(superseded.superseded, true)
  assert.deepEqual(superseded.retryTarget, { id: 'u2', content: 'continue', images: undefined })
})
