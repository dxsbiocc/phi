import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import type {
  PlanReplanParallelImpact,
  PlanRunTimelineSnapshot,
  PlanRunTimelineStepSnapshot,
  PlanSpec
} from '../src/shared/planRunTypes'
import type { AgentUserInteractionInput } from '../src/main/agent/user-interaction'
import {
  createPlanReviewRequest,
  type PlanReviewRequestDeps
} from '../src/main/agent/host-requests/plan-review-request'
import { PlanRunPanel } from '../src/renderer/src/features/plan/PlanRunPanel'
import { PlanReviewPanel } from '../src/renderer/src/features/plan/components/PlanReviewPanel'
import type { PlanRunsController } from '../src/renderer/src/features/plan/hooks/usePlanRuns'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

const baseSpec: PlanSpec = {
  version: 1,
  goal: 'Revise remaining analysis steps',
  steps: [
    {
      id: 'step-a',
      title: 'Inspect cohort metadata',
      instructions: 'Verify cohort annotations.',
      acceptance: 'Cohort annotations are validated.',
      dependsOn: [],
      access: 'read'
    }
  ]
}

function makeReviewDeps(): {
  capturedInputs: AgentUserInteractionInput[]
  deps: PlanReviewRequestDeps<Record<string, unknown>>
} {
  const capturedInputs: AgentUserInteractionInput[] = []
  const run = {
    phiSessionId: 'phi-1',
    runId: 'prompt-1',
    cwd: '/workspace',
    projectId: 'project-1',
    sessionGeneration: 1,
    cancelled: false
  }
  return {
    capturedInputs,
    deps: {
      fields: {
        optionalStringField: (record: Record<string, unknown>, key: string) =>
          typeof record[key] === 'string' ? record[key] : undefined
      },
      runs: { findByRuntimeSessionId: (id: string) => (id === 'runtime-1' ? run : null) },
      projects: { getById: () => ({ name: 'Project', location: { kind: 'local' } }) },
      sessions: {
        findById: () => ({ projectLocation: { kind: 'local' }, workMode: 'plan_execute' }),
        sessionPath: () => 'phi-session:phi-1'
      },
      renderer: {
        getActiveWindow: () => null,
        waitForResponse: async (input) => {
          capturedInputs.push(input)
          return {
            requestId: 'review-1',
            answers: [
              {
                questionIndex: 0,
                question: 'plan_review',
                kind: 'option' as const,
                answer: 'approve'
              }
            ]
          }
        }
      },
      timeline: {
        append: (_sessionId: string, event: Record<string, unknown>) => event,
        broadcast: () => undefined
      },
      state: {
        createId: () => 'review-1',
        markNeedsInput: () => undefined,
        markInputCancelled: () => undefined,
        markInputAnswered: () => undefined,
        notifySessionChanged: () => undefined
      }
    }
  }
}

function makeStep(
  overrides: Partial<PlanRunTimelineStepSnapshot> = {}
): PlanRunTimelineStepSnapshot {
  return {
    id: 'step-1',
    title: 'Step 1',
    access: 'read',
    dependsOn: [],
    status: 'pending',
    attempts: 0,
    missingInputs: [],
    ...overrides
  }
}

function makePausedRun(extraSteps: PlanRunTimelineStepSnapshot[]): PlanRunTimelineSnapshot {
  return {
    id: 'plan-replan-1',
    status: 'paused',
    pause: { reason: 'step_failed', stepId: 'failed-step' },
    replans: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:10.000Z',
    goal: 'Run parallel bioinformatics steps',
    steps: [
      makeStep({ id: 'done-step', title: 'Load inputs', status: 'done', attempts: 1 }),
      makeStep({
        id: 'failed-step',
        title: 'Run differential expression',
        access: 'write',
        status: 'failed',
        attempts: 1,
        error: 'Missing covariate column'
      }),
      ...extraSteps
    ]
  }
}

function makeController(run: PlanRunTimelineSnapshot): PlanRunsController {
  return {
    run,
    details: null,
    loading: false,
    pendingAction: null,
    error: null,
    loadDetails: async () => null,
    pause: async () => undefined,
    resume: async () => undefined,
    stop: async () => undefined,
    retryStep: async () => undefined,
    skipStep: async () => undefined,
    replan: async () => undefined
  }
}

function renderReviewPanel(replanImpact?: PlanReplanParallelImpact): string {
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanReviewPanel, {
        request: {
          requestId: 'review-impact-1',
          questions: [],
          planReview: {
            title: 'Revised analysis plan',
            content: '# Revised plan',
            planFilePath: 'local://PLAN.md',
            steps: baseSpec,
            ...(replanImpact ? { replanImpact } : {})
          }
        },
        onRespond: () => undefined
      })
    )
  )
}

test('createPlanReviewRequest forwards valid replanImpact and safely ignores malformed or empty values', async () => {
  const { deps, capturedInputs } = makeReviewDeps()
  const handler = createPlanReviewRequest(deps)
  const baseParams = {
    runtimeSessionId: 'runtime-1',
    title: 'Revised plan',
    planContent: '# Revised plan',
    planFilePath: 'local://PLAN.md',
    steps: baseSpec,
    replanRequestId: 'replan-1'
  }
  const context = { originSessionId: 'runtime-1' }

  const validImpact: PlanReplanParallelImpact = {
    affectedRunningSteps: [{ id: 'step-qc', title: 'Run QC metrics' }],
    preservedRunningSteps: [{ id: 'step-align', title: 'Align reads' }]
  }
  await handler({ ...baseParams, replanImpact: validImpact }, context)
  assert.deepEqual(capturedInputs.at(-1)?.planReview?.replanImpact, validImpact)

  const historyOnly: PlanReplanParallelImpact = {
    affectedRunningSteps: [],
    preservedRunningSteps: [],
    lockedStepIds: ['step-qc'],
    incompleteAuditStepIds: ['step-qc']
  }
  await handler({ ...baseParams, replanImpact: historyOnly }, context)
  assert.deepEqual(capturedInputs.at(-1)?.planReview?.replanImpact, historyOnly)

  const invalidCandidates: unknown[] = [
    { affectedRunningSteps: [], preservedRunningSteps: [] },
    'not-an-object',
    { affectedRunningSteps: [{ id: '   ', title: 'Blank id' }], preservedRunningSteps: [] },
    { affectedRunningSteps: [{ id: 'step-1', title: 123 }], preservedRunningSteps: [] },
    { affectedRunningSteps: [{ id: 'step-1', title: 'Valid' }] }
  ]
  for (const candidate of invalidCandidates) {
    await handler({ ...baseParams, replanImpact: candidate }, context)
    assert.equal(capturedInputs.at(-1)?.planReview?.replanImpact, undefined)
  }
})

test('PlanRunPanel unlocks Replan while parallel steps are running, but still hides it for launching or unknown steps', () => {
  setUiLanguage('en')
  const renderRun = (extraSteps: PlanRunTimelineStepSnapshot[]): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(PlanRunPanel, {
          controller: makeController(makePausedRun(extraSteps)),
          cwd: '/workspace'
        })
      )
    )

  const withRunningParallel = renderRun([
    makeStep({
      id: 'parallel-run',
      title: 'Run pathway enrichment',
      status: 'running',
      attempts: 1
    })
  ])
  assert.match(withRunningParallel, /aria-label="Replan remaining steps"/)

  const withLaunchingParallel = renderRun([
    makeStep({ id: 'parallel-launch', title: 'Launch alignment', status: 'launching', attempts: 1 })
  ])
  assert.doesNotMatch(withLaunchingParallel, /aria-label="Replan remaining steps"/)

  const withUnknownParallel = renderRun([
    makeStep({ id: 'parallel-unknown', title: 'Remote step', status: 'unknown', attempts: 1 })
  ])
  assert.doesNotMatch(withUnknownParallel, /aria-label="Replan remaining steps"/)
})

test('PlanReviewPanel renders warning alert for affected running steps and info alert for preserved-only steps', () => {
  const mixedImpact: PlanReplanParallelImpact = {
    affectedRunningSteps: [
      { id: 'step-qc', title: 'QC filtering' },
      { id: 'step-norm', title: '' }
    ],
    preservedRunningSteps: [{ id: 'step-align', title: 'Read alignment' }]
  }

  setUiLanguage('en')
  const warningEn = renderReviewPanel(mixedImpact)
  assert.match(warningEn, /data-phi-replan-impact="warning"/)
  assert.match(warningEn, /Approving this revised plan will stop affected running parallel steps/)
  assert.match(warningEn, /Will stop: QC filtering, step-norm/)
  assert.match(warningEn, /Unaffected \(will keep running\): Read alignment/)

  setUiLanguage('zh-CN')
  const warningZh = renderReviewPanel(mixedImpact)
  assert.match(warningZh, /data-phi-replan-impact="warning"/)
  assert.match(warningZh, /批准此修订计划将先终止受影响的并行步骤/)
  assert.match(warningZh, /将先终止：QC filtering、step-norm/)
  assert.match(warningZh, /不受影响（继续运行）：Read alignment/)

  const affectedOnlyImpact: PlanReplanParallelImpact = {
    affectedRunningSteps: [{ id: 'step-qc', title: 'QC filtering' }],
    preservedRunningSteps: []
  }
  setUiLanguage('en')
  const affectedOnlyEn = renderReviewPanel(affectedOnlyImpact)
  assert.match(affectedOnlyEn, /data-phi-replan-impact="warning"/)
  assert.match(affectedOnlyEn, /Will stop: QC filtering/)
  assert.doesNotMatch(affectedOnlyEn, /Unaffected \(will keep running\)/)

  const preservedOnlyImpact: PlanReplanParallelImpact = {
    affectedRunningSteps: [],
    preservedRunningSteps: [
      { id: 'step-align', title: 'Read alignment' },
      { id: 'step-count', title: 'Feature counting' }
    ]
  }
  const preservedEn = renderReviewPanel(preservedOnlyImpact)
  assert.match(preservedEn, /data-phi-replan-impact="preserved"/)
  assert.match(
    preservedEn,
    /Running parallel steps remain unaffected and will continue: Read alignment, Feature counting/
  )

  setUiLanguage('zh-CN')
  const preservedZh = renderReviewPanel(preservedOnlyImpact)
  assert.match(preservedZh, /data-phi-replan-impact="preserved"/)
  assert.match(
    preservedZh,
    /以下正在运行的并行步骤不受影响，批准后将继续执行：Read alignment、Feature counting/
  )

  assert.doesNotMatch(renderReviewPanel(), /data-phi-replan-impact=/)
  assert.doesNotMatch(
    renderReviewPanel({ affectedRunningSteps: [], preservedRunningSteps: [] }),
    /data-phi-replan-impact=/
  )
})
