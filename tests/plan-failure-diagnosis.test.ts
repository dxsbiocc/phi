import assert from 'node:assert/strict'
import test from 'node:test'

import { RESEARCH_RESULT_REVIEW } from '../src/main/agent/agents/leader-prompt'
import { scientificReport } from '../src/main/agent/agents/research-handoff'
import { projectKernelEvent } from '../src/main/agent/engine/kernel-event-projection'
import type { SessionBinding } from '../src/main/agent/engine/kernel-session-support'
import type { PhiAgentEvent } from '../src/main/agent/engine/types'
import { planRunTimelineSnapshot } from '../src/main/agent/plan/plan-run-service'
import {
  researchPlanPause,
  researchPlanPausePrompt
} from '../src/main/agent/plan/research-plan-pause'
import type { JsonValue, KernelEventFrame } from '../src/shared/kernel-protocol'
import type { PlanRunState, ResearchPlanPausedEvent } from '../src/shared/planRunTypes'

function makePlanRunState(overrides: Partial<PlanRunState> = {}): PlanRunState {
  return {
    id: 'plan-diag-1',
    sessionId: 'kernel-session-diag',
    spec: {
      version: 1,
      goal: 'Build and verify alignment pipeline',
      steps: [
        {
          id: 'align-reads',
          title: 'Align FASTQ reads',
          instructions: 'Run alignment.',
          acceptance: 'BAM produced.',
          dependsOn: [],
          access: 'write'
        },
        {
          id: 'qc-stats',
          title: 'Compute QC stats',
          instructions: 'Compute metrics.',
          acceptance: 'QC table exists.',
          dependsOn: [],
          access: 'read'
        },
        {
          id: 'summarize',
          title: 'Summarize results',
          instructions: 'Summarize outputs.',
          acceptance: 'Summary ready.',
          dependsOn: ['align-reads', 'qc-stats'],
          access: 'read'
        }
      ]
    },
    status: 'paused',
    pause: { reason: 'step_failed', stepId: 'align-reads' },
    steps: {
      'align-reads': {
        status: 'failed',
        attempts: 2,
        error: 'Reference index /data/hg38.fa.fai not found',
        report: {
          status: 'failed',
          text: 'bwa-mem exited with code 1 because the index file was missing.',
          missingInputs: []
        }
      },
      'qc-stats': {
        status: 'running',
        attempts: 1,
        agentRunId: 'run-qc-1'
      },
      summarize: {
        status: 'pending',
        attempts: 0
      }
    },
    replans: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:05:00.000Z',
    ...overrides
  }
}

test('non-research step_failed pause emits diagnostic event with stepTitle, error, truncated report, and runningSteps', () => {
  const longReport = 'x'.repeat(4_500)
  const state = makePlanRunState()
  state.steps['align-reads'] = {
    ...state.steps['align-reads'],
    report: { status: 'failed', text: longReport, missingInputs: [] }
  }

  const event = researchPlanPause(state)
  assert.ok(event)
  assert.equal(event.type, 'research_plan_paused')
  assert.equal(event.runId, 'plan-diag-1')
  assert.equal(event.stepId, 'align-reads')
  assert.equal(event.stepTitle, 'Align FASTQ reads')
  assert.equal(event.attempt, 2)
  assert.equal(event.reason, 'step_failed')
  assert.equal(event.isResearch, false)
  assert.equal(event.originalQuestion, 'Build and verify alignment pipeline')
  assert.equal(event.error, 'Reference index /data/hg38.fa.fai not found')
  assert.deepEqual(event.runningSteps, [{ id: 'qc-stats', title: 'Compute QC stats' }])
  assert.ok(event.report)
  assert.ok(event.report.length <= 4_000)
  assert.match(event.report, /\(truncated\)$/)

  const userPaused = makePlanRunState({ pause: { reason: 'user' } })
  assert.equal(researchPlanPause(userPaused), undefined)
})

test('research needs_input and step_failed pauses preserve isResearch, originalQuestion, and scientific handoff behavior', () => {
  const question = 'Which pathways are enriched across donors?'
  const handoff = scientificReport(question, 'blocked', {
    missingInputs: ['donor-to-sample mapping'],
    research: {
      subquestion: 'Can donor-level contrast be estimated?',
      answer: 'Donor IDs are missing from metadata.',
      interpretation: 'Independent biological units cannot be verified.',
      rationale: 'Request donor mapping before differential testing.',
      evidence: ['qc/samples.tsv']
    }
  })
  assert.ok(handoff.structured)

  const base = makePlanRunState()
  const needsInputState: PlanRunState = {
    ...base,
    spec: { ...base.spec, researchQuestion: question },
    pause: { reason: 'needs_input', stepId: 'align-reads' },
    steps: {
      ...base.steps,
      'align-reads': { status: 'failed', attempts: 1, report: handoff }
    }
  }

  const needsInputEvent = researchPlanPause(needsInputState)
  assert.ok(needsInputEvent)
  assert.equal(needsInputEvent.isResearch, true)
  assert.equal(needsInputEvent.originalQuestion, question)
  assert.equal(needsInputEvent.reason, 'needs_input')
  assert.equal(needsInputEvent.stepTitle, 'Align FASTQ reads')
  assert.equal(needsInputEvent.report, handoff.text)
  assert.deepEqual(needsInputEvent.runningSteps, [{ id: 'qc-stats', title: 'Compute QC stats' }])

  const rawFailedState: PlanRunState = {
    ...needsInputState,
    pause: { reason: 'step_failed', stepId: 'align-reads' },
    steps: {
      ...base.steps,
      'align-reads': {
        status: 'failed',
        attempts: 2,
        error: 'PRIVATE-INTERMEDIATE-STACK-TRACE'
      }
    }
  }
  const failedEvent = researchPlanPause(rawFailedState)
  assert.ok(failedEvent)
  assert.equal(failedEvent.isResearch, true)
  assert.equal(failedEvent.report, undefined)
  assert.doesNotMatch(failedEvent.error ?? '', /PRIVATE-INTERMEDIATE/)
})

test('researchPlanPausePrompt guides Retry vs Replan, enforces read-only diagnosis, and handles parallel steps', () => {
  const nonResearchEvent: ResearchPlanPausedEvent = {
    type: 'research_plan_paused',
    runId: 'plan-diag-1',
    stepId: 'align-reads',
    stepTitle: 'Align FASTQ reads',
    attempt: 2,
    reason: 'step_failed',
    originalQuestion: 'Build and verify alignment pipeline',
    isResearch: false,
    error: 'Reference index /data/hg38.fa.fai not found',
    report: 'bwa-mem exited with code 1.',
    runningSteps: [{ id: 'qc-stats', title: 'Compute QC stats' }]
  }

  const prompt = researchPlanPausePrompt(nonResearchEvent)
  assert.match(prompt, /^<phi_research_plan_paused>\n/)
  assert.match(prompt, /\n<\/phi_research_plan_paused>$/)
  assert.match(prompt, /"stepTitle":"Align FASTQ reads"/)
  assert.match(prompt, /"error":"Reference index \/data\/hg38\.fa\.fai not found"/)
  assert.match(prompt, /"runningSteps":\[\{"id":"qc-stats","title":"Compute QC stats"\}\]/)
  assert.equal(prompt.includes(RESEARCH_RESULT_REVIEW), false)
  assert.match(prompt, /read-only diagnosis mode/i)
  assert.match(prompt, /MUST NOT write or edit files, run commands, launch or stop subagents/i)
  assert.match(prompt, /Retry/)
  assert.match(prompt, /Replan/)
  assert.match(prompt, /Plan panel/)
  assert.match(prompt, /qc-stats \(Compute QC stats\)/)
  assert.match(prompt, /continuing uninterrupted/i)
  assert.match(prompt, /explicit confirmation in the Plan UI/i)

  const researchPrompt = researchPlanPausePrompt({
    ...nonResearchEvent,
    isResearch: true,
    runningSteps: undefined
  })
  assert.equal(researchPrompt.includes(RESEARCH_RESULT_REVIEW), true)
  assert.doesNotMatch(researchPrompt, /continuing uninterrupted/i)
})

test('projectKernelEvent forwards non-research step_failed pauses when fullState is included', () => {
  const state = makePlanRunState()
  const projected: PhiAgentEvent[] = []
  const pauses: Array<{ phiSessionId: string; runId: string; pause?: ResearchPlanPausedEvent }> = []

  const binding = {
    logicalSessionId: 'logical-diag-1',
    kernelSessionId: state.sessionId,
    params: { phiSessionId: 'phi-session-diag-1' },
    sink: {
      event: (value: PhiAgentEvent) => {
        projected.push(value)
      }
    }
  } as unknown as SessionBinding

  const snapshot = planRunTimelineSnapshot(state)
  const payload = JSON.parse(
    JSON.stringify({
      event: 'plan_run_updated',
      state: snapshot,
      fullState: state
    })
  ) as Record<string, JsonValue>

  const frame: KernelEventFrame = {
    kind: 'event',
    seq: 7,
    type: 'planRun.updated',
    sessionId: state.sessionId,
    payload
  }

  projectKernelEvent(binding, frame, payload, undefined, (phiSessionId, runId, pause) => {
    pauses.push({ phiSessionId, runId, pause })
  })

  assert.equal(pauses.length, 1)
  assert.equal(pauses[0].phiSessionId, 'phi-session-diag-1')
  assert.equal(pauses[0].runId, 'plan-diag-1')
  assert.ok(pauses[0].pause)
  assert.equal(pauses[0].pause.isResearch, false)
  assert.equal(pauses[0].pause.stepId, 'align-reads')
  assert.equal(pauses[0].pause.stepTitle, 'Align FASTQ reads')
  assert.equal(pauses[0].pause.error, 'Reference index /data/hg38.fa.fai not found')
  assert.deepEqual(pauses[0].pause.runningSteps, [{ id: 'qc-stats', title: 'Compute QC stats' }])

  assert.equal(projected.length, 1)
  assert.equal(projected[0].type, 'plan_run_updated')
  assert.equal('fullState' in projected[0], false)
})
