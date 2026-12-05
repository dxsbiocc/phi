import assert from 'node:assert/strict'
import test from 'node:test'

import type { PlanRunTimelineSnapshot, PlanStep } from '../src/shared/planRunTypes'
import { getUiLanguage, setUiLanguage } from '../src/renderer/src/lib/i18n'
import { legacyPlanStepCapabilities } from '../src/renderer/src/features/plan/lib/planReview'
import {
  isPlanStepExpandable,
  latestPlanRun,
  planStepDurationMs,
  planStepActions,
  planStepRetryNeedsConfirmation,
  planRunProgress,
  planRunSnapshotFromUnknown,
  upsertPlanRun
} from '../src/renderer/src/features/plan/lib/planRunView'

function runSnapshot(): PlanRunTimelineSnapshot {
  return {
    id: 'plan-1',
    specVersion: 2,
    status: 'running',
    replans: 0,
    createdAt: '2026-10-23T00:00:00.000Z',
    updatedAt: '2026-10-23T00:00:03.000Z',
    goal: 'Ship the renderer loop',
    steps: [
      {
        id: 'read',
        title: 'Inspect the code',

        dependsOn: [],
        status: 'done',
        attempts: 1,
        missingInputs: []
      },
      {
        id: 'write',
        title: 'Implement the panel',

        dependsOn: ['read'],
        status: 'running',
        attempts: 1,
        missingInputs: []
      }
    ]
  }
}

test('planRunProgress reports completed and total steps', () => {
  assert.deepEqual(planRunProgress(runSnapshot()), { completed: 1, total: 2 })
})

test('planStepActions only exposes recovery actions on the paused problem step', () => {
  const run = runSnapshot()
  run.status = 'paused'
  run.pause = { reason: 'step_failed', stepId: 'write' }
  run.steps[1]!.status = 'failed'

  assert.deepEqual(planStepActions(run, 'read'), [])
  assert.deepEqual(planStepActions(run, 'write'), ['retry', 'skip'])
  run.pause = { reason: 'interrupted', stepId: 'write' }
  run.steps[1]!.status = 'interrupted'
  assert.deepEqual(planStepActions(run, 'write'), ['retry', 'skip'])
  run.steps[1]!.status = 'pending'
  assert.deepEqual(planStepActions(run, 'write'), [])
  run.pause = { reason: 'user' }
  assert.deepEqual(planStepActions(run, 'write'), [])
  run.pause = { reason: 'step_failed', stepId: 'write' }
  run.steps[1]!.status = 'failed'
  run.steps[0]!.status = 'unknown'
  assert.deepEqual(planStepActions(run, 'write'), [])
})

test('retry asks for confirmation when a step can write to the workspace', () => {
  assert.equal(planStepRetryNeedsConfirmation({ agent: 'PlanStep' }), true)
  assert.equal(planStepRetryNeedsConfirmation({ agent: 'PlanInspect' }), false)
})

test('pending steps in a stopped V1 plan can open their archived permissions', () => {
  const run = runSnapshot()
  run.status = 'stopped'
  const step = run.steps[1]!
  step.status = 'pending'
  assert.equal(isPlanStepExpandable(run, step), false)

  run.specVersion = 1
  step.access = 'read'
  assert.equal(isPlanStepExpandable(run, step), true)
  assert.deepEqual(planStepActions(run, step.id), [])
})

test('archived permissions follow the current interface language', () => {
  const originalLanguage = getUiLanguage()
  const step = { access: 'read', capabilities: ['read', 'compute'] } satisfies Pick<
    PlanStep,
    'access' | 'capabilities'
  >
  try {
    setUiLanguage('en')
    assert.equal(legacyPlanStepCapabilities(step), 'Read · Compute')
    setUiLanguage('zh-CN')
    assert.equal(legacyPlanStepCapabilities(step), '读取 · 计算')
  } finally {
    setUiLanguage(originalLanguage)
  }
})

test('planStepDurationMs uses the finish time or the supplied current time', () => {
  const finished = runSnapshot().steps[0]!
  finished.startedAt = '2026-10-23T00:00:01.000Z'
  finished.finishedAt = '2026-10-23T00:00:03.500Z'
  assert.equal(planStepDurationMs(finished, Date.parse('2026-10-23T00:01:00.000Z')), 2_500)

  const running = runSnapshot().steps[1]!
  running.startedAt = '2026-10-23T00:00:04.000Z'
  assert.equal(planStepDurationMs(running, Date.parse('2026-10-23T00:00:09.000Z')), 5_000)
})

test('latestPlanRun selects the newest run by creation time', () => {
  const older = runSnapshot()
  const newer = { ...runSnapshot(), id: 'plan-2', createdAt: '2026-10-23T01:00:00.000Z' }
  assert.equal(latestPlanRun([newer, older])?.id, 'plan-2')
  assert.equal(latestPlanRun([]), null)
})

test('timeline snapshots validate and cannot overwrite a newer run state', () => {
  const current = runSnapshot()
  const older = {
    ...runSnapshot(),
    status: 'paused' as const,
    updatedAt: '2026-10-22T23:59:00.000Z'
  }
  const parsed = planRunSnapshotFromUnknown(current)
  assert.deepEqual(parsed, current)
  assert.equal(planRunSnapshotFromUnknown({ ...current, steps: [{ nope: true }] }), null)
  assert.equal(upsertPlanRun([current], older)[0], current)
})

test('legacy timeline snapshots stay visible but never expose execution recovery', () => {
  const current = runSnapshot()
  current.status = 'paused'
  current.pause = { reason: 'step_failed', stepId: 'write' }
  current.steps[1]!.status = 'failed'
  const legacy = {
    ...current,
    specVersion: 1 as const,
    steps: current.steps.map((step) => ({ ...step, access: 'write' as const }))
  }
  assert.deepEqual(planRunSnapshotFromUnknown(legacy), legacy)
  assert.deepEqual(planStepActions(legacy, 'write'), [])
  const oldSnapshot: PlanRunTimelineSnapshot = { ...legacy }
  delete oldSnapshot.specVersion
  assert.deepEqual(planRunSnapshotFromUnknown(oldSnapshot), oldSnapshot)
  assert.deepEqual(planStepActions(oldSnapshot, 'write'), [])
  assert.equal(planRunSnapshotFromUnknown({ ...legacy, specVersion: 2 }), null)
  assert.equal(planStepRetryNeedsConfirmation({ agent: 'ScientificAudit' }), false)
  assert.equal(planStepRetryNeedsConfirmation({}), true)
})
