import assert from 'node:assert/strict'
import test from 'node:test'
import {
  idleSessionRuntimeState,
  mergeSessionRuntimeState,
  reduceSessionRuntimeState,
  sessionRuntimeStateNeedsAcknowledgement,
  sessionRuntimeStateIsBusy,
  sessionRuntimeStatePausesQueue,
  sessionRuntimeStatesEqual
} from '../src/renderer/src/lib/sessionRuntimeState'
import { sessionBeaconKind } from '../src/renderer/src/lib/sessionBeacon'
import type { AgentEventSummary, SessionRuntimeState } from '../src/renderer/src/types'

test('runtime merge preserves a live running state over a stale idle summary', () => {
  const running: SessionRuntimeState = {
    status: 'running',
    unreadKind: null,
    currentRunId: 'run-1',
    currentRunStartedAt: '2026-09-07T00:00:00.000Z',
    lastActivityAt: '2026-09-07T00:00:00.000Z'
  }

  const merged = mergeSessionRuntimeState(running, {
    status: 'idle',
    unreadKind: null,
    currentRunId: 'run-1'
  })

  assert.equal(merged.status, running.status)
  assert.equal(merged.currentRunId, running.currentRunId)
  assert.equal(merged.currentRunStartedAt, running.currentRunStartedAt)
  assert.equal(merged.lastActivityAt, running.lastActivityAt)
  assert.equal(sessionRuntimeStateIsBusy(merged), true)
})

test('runtime merge accepts terminal state from the persisted summary', () => {
  const running: SessionRuntimeState = {
    status: 'running',
    unreadKind: null,
    currentRunId: 'run-1',
    currentRunStartedAt: '2026-09-07T00:00:00.000Z'
  }

  const merged = mergeSessionRuntimeState(running, {
    status: 'failed',
    unreadKind: 'failed',
    lastRunOutcome: 'failed',
    lastActivityAt: '2026-09-07T00:01:00.000Z'
  })

  assert.equal(merged.status, 'failed')
  assert.equal(merged.unreadKind, 'failed')
  assert.equal(merged.lastRunOutcome, 'failed')
})

test('runtime merge accepts authoritative idle state on session switch', () => {
  const running: SessionRuntimeState = {
    status: 'running',
    unreadKind: null,
    currentRunId: 'run-1',
    currentRunStartedAt: '2026-09-07T00:00:00.000Z'
  }

  const merged = mergeSessionRuntimeState(
    running,
    {
      status: 'idle',
      unreadKind: null,
      currentRunId: undefined,
      currentRunStartedAt: undefined
    },
    { preserveBusy: false }
  )

  assert.equal(merged.status, 'idle')
  assert.equal(merged.currentRunId, undefined)
  assert.equal(merged.currentRunStartedAt, undefined)
  assert.equal(sessionRuntimeStateIsBusy(merged), false)
})

test('runtime reducer marks run start and completion as distinct states', () => {
  const startedEvent: AgentEventSummary = {
    type: 'run_started',
    runId: 'run-2',
    createdAt: '2026-09-07T00:00:00.000Z'
  }
  const completedEvent: AgentEventSummary = {
    type: 'run_completed',
    runId: 'run-2',
    createdAt: '2026-09-07T00:02:00.000Z'
  }

  const running = reduceSessionRuntimeState(idleSessionRuntimeState(), startedEvent)
  assert.equal(running.status, 'running')
  assert.equal(running.currentRunId, 'run-2')

  const completed = reduceSessionRuntimeState(running, completedEvent)
  assert.equal(completed.status, 'completed_unread')
  assert.equal(completed.unreadKind, 'completed')
  assert.equal(sessionRuntimeStatesEqual(running, completed), false)
})

test('a denied approval does not fail a run that later completes', () => {
  const started = reduceSessionRuntimeState(idleSessionRuntimeState(), {
    type: 'run_started',
    runId: 'run-1',
    createdAt: '2026-09-07T00:00:00.000Z'
  })
  const denied = reduceSessionRuntimeState(started, {
    type: 'approval_denied',
    runId: 'run-1',
    createdAt: '2026-09-07T00:01:00.000Z'
  })

  assert.equal(denied.status, 'running')
  assert.equal(denied.unreadKind, null)
  assert.notEqual(denied.lastRunOutcome, 'failed')

  const completed = reduceSessionRuntimeState(denied, {
    type: 'run_completed',
    runId: 'run-1',
    createdAt: '2026-09-07T00:02:00.000Z'
  })

  assert.equal(completed.status, 'completed_unread')
  assert.equal(completed.unreadKind, 'completed')
  assert.equal(completed.lastRunOutcome, 'completed')
  assert.equal(sessionRuntimeStatePausesQueue(completed), false)
})

test('runtime acknowledgement is only needed for terminal unread states', () => {
  assert.equal(sessionRuntimeStateNeedsAcknowledgement(null), false)
  assert.equal(sessionRuntimeStateNeedsAcknowledgement({ unreadKind: null }), false)
  assert.equal(sessionRuntimeStateNeedsAcknowledgement({ unreadKind: 'approval' }), false)
  assert.equal(sessionRuntimeStateNeedsAcknowledgement({ unreadKind: 'completed' }), true)
  assert.equal(sessionRuntimeStateNeedsAcknowledgement({ unreadKind: 'failed' }), true)
})

test('queued prompts pause after failed or stopped runs and resume after a successful run', () => {
  const running = reduceSessionRuntimeState(idleSessionRuntimeState(), {
    type: 'run_started',
    runId: 'run-1'
  })
  const failed = reduceSessionRuntimeState(running, { type: 'run_failed', runId: 'run-1' })
  assert.equal(sessionRuntimeStateIsBusy(failed), false)
  assert.equal(sessionRuntimeStatePausesQueue(failed), true)
  assert.equal(
    sessionRuntimeStatePausesQueue({ status: 'idle', unreadKind: null, lastRunOutcome: 'stopped' }),
    true
  )
  assert.equal(
    sessionRuntimeStatePausesQueue({
      status: 'idle',
      unreadKind: null,
      lastRunOutcome: 'interrupted'
    }),
    true
  )
  assert.equal(
    sessionRuntimeStatePausesQueue({
      status: 'completed_unread',
      unreadKind: 'completed',
      lastRunOutcome: 'completed'
    }),
    false
  )
})

test("a finished background wrapper run does not change a conversation's run status", () => {
  const event = { type: 'wrapper_run_finished', wrapperRunId: 'wrun_abc', state: 'completed' }
  const idle = idleSessionRuntimeState()
  assert.equal(reduceSessionRuntimeState(idle, event), idle)

  const running = reduceSessionRuntimeState(idle, { type: 'run_started', runId: 'run-1' })
  assert.equal(reduceSessionRuntimeState(running, event), running)
})

test('runtime reducer tracks queued status, queue position updates, and dequeue transition', () => {
  const queued = reduceSessionRuntimeState(idleSessionRuntimeState(), {
    type: 'run_started',
    runId: 'run-q',
    queued: true,
    queuePosition: 2,
    createdAt: '2026-12-22T03:16:31.000Z'
  })
  assert.equal(queued.status, 'queued')
  assert.equal(queued.queuePosition, 2)
  assert.equal(sessionRuntimeStateIsBusy(queued), true)
  assert.equal(sessionBeaconKind(queued), 'queued')

  const shifted = reduceSessionRuntimeState(queued, {
    type: 'run_queue_updated',
    runId: 'run-q',
    queuePosition: 1
  })
  assert.equal(shifted.status, 'queued')
  assert.equal(shifted.queuePosition, 1)
  assert.equal(sessionRuntimeStatesEqual(queued, shifted), false)

  const running = reduceSessionRuntimeState(shifted, {
    type: 'run_dequeued',
    runId: 'run-q',
    createdAt: '2026-12-22T03:18:54.000Z'
  })
  assert.equal(running.status, 'running')
  assert.equal(running.queuePosition, undefined)
  assert.equal(running.currentRunStartedAt, '2026-12-22T03:18:54.000Z')
  assert.equal(sessionBeaconKind(running), 'running')
})

test('runtime merge prevents stale queued regression and preserves live queuePosition', () => {
  const dequeuedRunning = {
    status: 'running' as const,
    unreadKind: null,
    currentRunId: 'run-q',
    currentRunStartedAt: '2026-12-22T03:18:54.000Z'
  }
  const staleQueued = {
    status: 'queued' as const,
    unreadKind: null,
    currentRunId: 'run-q',
    queuePosition: 1
  }
  const mergedRunning = mergeSessionRuntimeState(dequeuedRunning, staleQueued)
  assert.equal(sessionRuntimeStatesEqual(mergedRunning, dequeuedRunning), true)
  assert.equal(mergedRunning.status, 'running')
  assert.equal(mergedRunning.queuePosition, undefined)

  const liveQueued = {
    status: 'queued' as const,
    unreadKind: null,
    currentRunId: 'run-q',
    queuePosition: 2
  }
  const persistedQueuedWithoutRank = {
    status: 'queued' as const,
    unreadKind: null,
    currentRunId: 'run-q'
  }
  assert.equal(mergeSessionRuntimeState(liveQueued, persistedQueuedWithoutRank).queuePosition, 2)

  // Non-queued transitions must never retain a stale queuePosition.
  const approvedWait = reduceSessionRuntimeState(liveQueued, {
    type: 'approval_requested',
    runId: 'run-q'
  })
  assert.equal(approvedWait.status, 'needs_approval')
  assert.equal(approvedWait.queuePosition, undefined)
})
