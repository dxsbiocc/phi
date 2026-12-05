import assert from 'node:assert/strict'
import test from 'node:test'

import {
  failedResearchReport,
  readScientificHandoff,
  summarizeSpecialistRuntimeError
} from '../src/main/agent/agents/research-handoff'
import { createPlanStepsExtension } from '../src/main/agent/engine/phi-extension/extensions/plan-steps'
import {
  LOOP_BLOCK_READONLY_BLIND_SCAN,
  LOOP_WARN_READONLY_BLIND_SCAN,
  ToolLoopGuard
} from '../src/main/agent/engine/phi-extension/lib/tool-loop-guard'
import { buildStepPrompt } from '../src/main/agent/plan/execution/step-prompt'
import {
  decideFailurePolicy,
  resolvePlanStepFailure
} from '../src/main/agent/plan/model/failure-policy'
import { reducePlanRun, validatePlanRunState } from '../src/main/agent/plan/model/plan-run-state'
import { replanPrompt } from '../src/main/agent/plan/replan-prompt'
import { researchPlanPause } from '../src/main/agent/plan/research-plan-pause'
import { PLAN_STEP_PROMPT_MAX_BYTES, type PlanRunState } from '../src/shared/planRunTypes'

const QUESTION = 'Which RNA-seq samples have aberrant library sizes?'

test('decideFailurePolicy skips blind automatic retry on blocked or not_found while keeping retry for transient failures', () => {
  assert.equal(
    decideFailurePolicy({
      attempts: 1,
      report: {
        status: 'blocked',
        text: 'Step requires bash/python to compute library sizes.',
        missingInputs: []
      }
    }),
    'step_failed'
  )

  assert.equal(
    decideFailurePolicy({
      attempts: 1,
      report: {
        status: 'not_found',
        text: 'counts/raw_matrix.csv does not exist in workspace.',
        missingInputs: []
      }
    }),
    'step_failed'
  )

  assert.equal(
    decideFailurePolicy({
      attempts: 1,
      report: {
        status: 'blocked',
        text: 'Need sample metadata path.',
        missingInputs: ['metadata/samples.tsv']
      }
    }),
    'needs_input'
  )

  // Transient runtime error and partial status still get 1 automatic retry.
  assert.equal(decideFailurePolicy({ attempts: 1, error: 'ETIMEDOUT' }), 'retry')
  assert.equal(
    decideFailurePolicy({
      attempts: 1,
      report: { status: 'partial', text: 'Incomplete handoff', missingInputs: [] }
    }),
    'retry'
  )

  const settled = resolvePlanStepFailure({
    current: { status: 'running', attempts: 1 },
    report: {
      status: 'blocked',
      text: 'No script execution tools in read mode.',
      missingInputs: []
    },
    at: '2026-12-04T00:00:00.000Z',
    needsInput: false
  })
  assert.equal(settled.status, 'failed')
  assert.equal(settled.previousAttempt?.attempt, 1)
})

test('ToolLoopGuard warns at 5 and blocks at 8 cross-path blind scans in pure read-only sessions even with interleaved successful globs', () => {
  const guard = new ToolLoopGuard()
  const readOnlyTools = new Set([
    'read',
    'glob',
    'grep',
    'find',
    'inspect_dataset',
    'ask_user_question'
  ])

  for (let i = 1; i <= LOOP_BLOCK_READONLY_BLIND_SCAN; i += 1) {
    const pre = guard.checkBeforeToolCall({
      toolCallId: `c-${i}`,
      toolName: 'read',
      args: { path: `/nonexistent/script_${i}.py` },
      activeTools: readOnlyTools
    })
    assert.equal(pre, undefined)

    const notice = guard.recordToolResult({
      toolCallId: `c-${i}`,
      toolName: 'read',
      args: { path: `/nonexistent/script_${i}.py` },
      activeTools: readOnlyTools,
      isError: true,
      resultText: `ENOENT: no such file or directory, open '/nonexistent/script_${i}.py'`
    })

    // Interleave a non-error glob call; cumulative blind-scan counter must NOT reset!
    guard.recordToolResult({
      toolCallId: `g-${i}`,
      toolName: 'glob',
      args: { pattern: `*.py` },
      activeTools: readOnlyTools,
      isError: false,
      resultText: 'No matches'
    })

    if (i < LOOP_WARN_READONLY_BLIND_SCAN) {
      assert.equal(notice, undefined)
    } else {
      assert.ok(notice)
      assert.match(notice, /restricted read-only session/i)
      assert.match(notice, /status: "blocked"/)
    }
  }

  // Call #9 on yet another brand-new path is hard-blocked before execution!
  const blocked = guard.checkBeforeToolCall({
    toolCallId: 'c-9',
    toolName: 'grep',
    args: { pattern: 'library_size', path: '/tmp/another_missing' },
    activeTools: readOnlyTools
  })
  assert.ok(blocked)
  assert.match(blocked, /^Phi loop guard blocked further read-only blind scanning/)
  assert.match(blocked, /inspect_dataset/)

  // Non-scan escape hatches (inspect_dataset, ask_user_question) remain unblocked!
  assert.equal(
    guard.checkBeforeToolCall({
      toolCallId: 'esc-1',
      toolName: 'inspect_dataset',
      args: { path: 'data/counts.csv' },
      activeTools: readOnlyTools
    }),
    undefined
  )
  assert.equal(
    guard.checkBeforeToolCall({
      toolCallId: 'esc-2',
      toolName: 'ask_user_question',
      args: {},
      activeTools: readOnlyTools
    }),
    undefined
  )
})

test('summarizeSpecialistRuntimeError preserves trusted host verification diagnostics idempotently in research mode while still scrubbing untrusted stderr', () => {
  const verificationErr =
    'Post-step verification failed: keyMetric "library_size" mismatch in "results/qc.tsv" (total_counts): claimed 100000, observed 245890'
  const summarized = summarizeSpecialistRuntimeError(verificationErr)
  assert.equal(summarized, verificationErr)

  // Verify idempotency through failedResearchReport -> readScientificHandoff -> validatePlanRunState -> buildStepPrompt -> researchPlanPause
  const failedReport = failedResearchReport(QUESTION, false, verificationErr)
  const replayed = readScientificHandoff(failedReport.text, QUESTION, 'failed')
  assert.equal(replayed.status, 'failed')
  assert.match(replayed.text, /keyMetric \\"library_size\\" mismatch/)

  // Untrusted raw stderr must STILL return undefined and never leak
  assert.equal(
    summarizeSpecialistRuntimeError('RAW_STDERR_SECRET_MARKER: ValueError in line 42'),
    undefined
  )
  assert.equal(summarizeSpecialistRuntimeError('SECRET_RAW_STDERR_LINE_DO_NOT_LEAK'), undefined)

  const pausedState: PlanRunState = {
    id: 'run-research-1',
    sessionId: 'sess-1',
    spec: {
      version: 1,
      goal: QUESTION,
      researchQuestion: QUESTION,
      steps: [
        {
          id: 'qc-step',
          title: 'QC counts',
          instructions: 'Compute library sizes.',
          acceptance: 'Write results/qc.tsv.',
          dependsOn: [],
          access: 'write',
          writes: ['results/qc.tsv']
        }
      ]
    },
    status: 'paused',
    pause: { reason: 'step_failed', stepId: 'qc-step' },
    steps: {
      'qc-step': {
        status: 'failed',
        attempts: 2,
        error: verificationErr
      }
    },
    replans: 0,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:01:00.000Z'
  }

  const pauseEvent = researchPlanPause(pausedState)
  assert.ok(pauseEvent?.error)
  assert.match(pauseEvent.error, /Post-step verification failed: keyMetric/)

  const retried = reducePlanRun(pausedState, {
    type: 'retry_step',
    stepId: 'qc-step',
    guidance: 'Update reported total_counts from results/qc.tsv.',
    source: 'agent',
    at: '2026-12-04T00:02:00.000Z'
  })
  const restored = validatePlanRunState(JSON.parse(JSON.stringify(retried)))
  assert.ok(restored)
  const stepPrompt = buildStepPrompt(restored, 'qc-step')
  assert.match(stepPrompt, /Post-step verification failed: keyMetric/)
  assert.match(stepPrompt, /Update reported total_counts from results\/qc\.tsv\./)
})

test('replanPrompt retains step error and failureHistory for paused non-research and research plans', () => {
  const state: PlanRunState = {
    id: 'run-replan-1',
    sessionId: 'sess-1',
    spec: {
      version: 1,
      goal: 'Quantify matrix',
      steps: [
        {
          id: 'step-1',
          title: 'Inspect matrix',
          instructions: 'Check counts.',
          acceptance: 'Verified.',
          dependsOn: [],
          access: 'read'
        }
      ]
    },
    status: 'paused',
    pause: { reason: 'step_failed', stepId: 'step-1' },
    steps: {
      'step-1': {
        status: 'failed',
        attempts: 1,
        error: 'Post-step verification failed: missing column sample_1',
        failureHistory: [
          {
            attempt: 1,
            report: {
              status: 'blocked',
              text: 'Need write access to run custom R script.',
              missingInputs: []
            },
            error: 'Post-step verification failed: missing column sample_1'
          }
        ]
      }
    },
    replans: 0,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:01:00.000Z'
  }

  const prompt = replanPrompt(state)
  assert.match(prompt, /Post-step verification failed: missing column sample_1/)
  assert.match(prompt, /Need write access to run custom R script\./)
  assert.match(prompt, /"failureHistory":/)
})

test('buildStepPrompt injects read capability boundary on read steps and bounded procedural lessons', () => {
  const state: PlanRunState = {
    id: 'run-prompt-1',
    sessionId: 'sess-1',
    spec: {
      version: 1,
      goal: 'Inspect dataset',
      steps: [
        {
          id: 'inspect-counts',
          title: 'Inspect counts',
          instructions: 'Summarize counts.csv.',
          acceptance: 'Report library sizes.',
          dependsOn: [],
          access: 'read'
        },
        {
          id: 'run-de',
          title: 'Run DESeq2',
          instructions: 'Write de.tsv.',
          acceptance: 'de.tsv exists.',
          dependsOn: ['inspect-counts'],
          access: 'write',
          writes: ['results/de.tsv']
        }
      ]
    },
    status: 'running',
    steps: {
      'inspect-counts': { status: 'pending', attempts: 0 },
      'run-de': { status: 'pending', attempts: 0 }
    },
    replans: 0,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z'
  }

  const readPrompt = buildStepPrompt(state, 'inspect-counts', {
    learnedLessons: [
      'Strip Ensembl version suffixes (.12) before joining with GTF annotations.',
      'Use /scratch for temporary sorting when needed.'
    ]
  })
  assert.match(readPrompt, /Capability boundary \(approved: read \+ compute\)/)
  assert.match(readPrompt, /inspect_dataset/)
  assert.match(readPrompt, /## Project procedural lessons/)
  assert.match(readPrompt, /Strip Ensembl version suffixes/)
  assert.ok(Buffer.byteLength(readPrompt, 'utf8') <= PLAN_STEP_PROMPT_MAX_BYTES)

  const writePrompt = buildStepPrompt(state, 'run-de')
  assert.match(writePrompt, /Capability boundary \(approved: read \+ compute \+ write\)/)
})

test('propose_plan_steps schema documents read vs write capability boundary', () => {
  let registered: { description?: string; parameters?: unknown } | undefined
  const ext = createPlanStepsExtension({
    planExecuteModeActive: () => true,
    proposePlanSteps: async () => ({ content: [] })
  } as never)
  ext({
    registerTool(def: { description?: string; parameters?: unknown }) {
      registered = def
    }
  } as never)

  assert.ok(registered)
  assert.match(registered.description ?? '', /inspect_dataset/)
  assert.match(JSON.stringify(registered.parameters), /inspect_dataset/)
})
