import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { AgentRunRegistry } from '../src/main/agent/agents/registry'
import { parseAgentReport } from '../src/main/agent/agents/report'
import { createAgentRunner, type AgentSessionLike } from '../src/main/agent/agents/runner'
import type { PhiAgentEvent } from '../src/main/agent/engine/types'
import { createPlanExecutor } from '../src/main/agent/plan/execution/plan-executor'
import { buildStepPrompt } from '../src/main/agent/plan/execution/step-prompt'
import type {
  StepOutcome,
  StepRunner,
  StepRunnerStartInput
} from '../src/main/agent/plan/execution/step-runner'
import { reducePlanRun, validatePlanRunState } from '../src/main/agent/plan/model/plan-run-state'
import { extractRetryGuidanceFromEvents } from '../src/main/agent/plan/retry-guidance'
import { registerPlanRunIpc } from '../src/main/ipc/plan-run-ipc'
import { activePlanReadOnlyToolDecision } from '../src/main/agent/engine/phi-extension/lib/plan-mode'
import { IPC } from '../src/shared/ipcChannels'
import {
  PLAN_MAX_AGENT_RETRIES,
  type PlanRunState,
  type PlanSpec
} from '../src/shared/planRunTypes'

const QUESTION = 'Which mouse hippocampus RNA-seq samples are sleep-deprived?'

function makeResearchResult(overrides: Record<string, unknown> = {}): string {
  return (
    '<phi_agent_result>' +
    JSON.stringify({
      status: 'completed',
      missingInputs: [],
      research: {
        subquestion: QUESTION,
        answer: 'Samples 2, 4, 6, and 8 show elevated IEG/heat-shock scores.',
        interpretation: 'Clustering separates sleep-deprived from control samples.',
        rationale: 'All required result tables and QC metrics were generated.',
        evidence: ['results/final_answer.txt', 'results/cluster_assignment.tsv'],
        ...overrides
      }
    }) +
    '</phi_agent_result>'
  )
}

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'phi-step-handoff-retry-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  mkdirSync(join(root, 'results'), { recursive: true })
  return root
}

type Turn = (emit: (event: PhiAgentEvent) => void, prompt: string) => string

function createFakeRunner(
  cwd: string,
  turns: Turn[]
): {
  runner: ReturnType<typeof createAgentRunner>
  prompts: string[]
  sessionCount(): number
} {
  const prompts: string[] = []
  let sessions = 0
  const runner = createAgentRunner({
    agent: 'PlanStep',
    cwd,
    createSession: async (): Promise<AgentSessionLike> => {
      sessions += 1
      let listener: (event: PhiAgentEvent) => void = () => {}
      let content = ''
      return {
        subscribe(cb) {
          listener = cb
          return () => {}
        },
        async prompt(text) {
          const turn = turns[prompts.length]
          assert.ok(turn, `Unexpected extra prompt turn #${prompts.length + 1}`)
          prompts.push(text)
          content = turn(listener, text)
        },
        abort: async () => undefined,
        dispose: () => undefined,
        getLastAssistantMessage: () => ({ stopReason: 'stop', content })
      }
    }
  })
  return { runner, prompts, sessionCount: () => sessions }
}

function emitToolCall(emit: (event: PhiAgentEvent) => void): void {
  emit({
    type: 'tool_execution_start',
    toolCallId: 't1',
    toolName: 'bash',
    args: { command: 'python run.py' }
  })
  emit({
    type: 'tool_execution_end',
    toolCallId: 't1',
    toolName: 'bash',
    isError: false,
    result: { content: [{ type: 'text', text: 'wrote results/final_answer.txt' }] }
  })
}

test('parseAgentReport accepts fenced JSON, leading prose, and empty optional scientific arrays', () => {
  const payload = JSON.stringify({
    status: 'completed',
    missingInputs: [],
    research: {
      subquestion: QUESTION,
      answer: 'Samples 2, 4, 6, 8 are sleep-deprived.',
      interpretation: 'Supported by IEG markers.',
      rationale: 'Clear separation across all 8 samples.',
      evidence: ['results/final_answer.txt'],
      hypothesisVerdicts: [],
      keyMetrics: [],
      confoundersChecked: []
    }
  })
  const raw = `Here is the completed analysis:\n<phi_agent_result>\n\`\`\`json\n${payload}\n\`\`\`\n</phi_agent_result>`
  const report = parseAgentReport(raw, QUESTION)
  assert.equal(report.structured, true)
  assert.equal(report.status, 'completed')
  assert.match(report.text, /Samples 2, 4, 6, 8/)
})

test('specialist that creates files but outputs empty text recovers in-session via format repair', async (t) => {
  const cwd = project(t)
  writeFileSync(join(cwd, 'results/final_answer.txt'), 'sample2, sample4, sample6, sample8\n')
  writeFileSync(join(cwd, 'results/cluster_assignment.tsv'), 'sample\tcluster\n')

  const fake = createFakeRunner(cwd, [
    (emit) => {
      emitToolCall(emit)
      return ''
    },
    (_emit, repairPrompt) => {
      assert.match(repairPrompt, /no text output/i)
      assert.match(repairPrompt, /Do NOT rerun analyses/i)
      return makeResearchResult()
    }
  ])

  const registry = new AgentRunRegistry()
  const run = await (
    await registry.start({
      agent: 'PlanStep',
      task: 'Identify sleep-deprived samples.',
      researchQuestion: QUESTION,
      background: true,
      runner: fake.runner
    })
  ).done

  assert.equal(run.state, 'done')
  assert.equal(run.reportStatus, 'completed')
  assert.equal(fake.sessionCount(), 1)
  assert.equal(fake.prompts.length, 2)
  assert.match(run.report ?? '', /Samples 2, 4, 6, and 8/)
})

test('specialist with >4 evidence items gets exact schema diagnosis in-session and still verifies files on disk', async (t) => {
  const cwd = project(t)
  writeFileSync(join(cwd, 'results/final_answer.txt'), 'ok\n')
  writeFileSync(join(cwd, 'results/cluster_assignment.tsv'), 'ok\n')

  const tooManyEvidence = makeResearchResult({
    evidence: ['results/a.tsv', 'results/b.tsv', 'results/c.tsv', 'results/d.tsv', 'results/e.tsv']
  })

  const fake = createFakeRunner(cwd, [
    (emit) => {
      emitToolCall(emit)
      return tooManyEvidence
    },
    (_emit, repairPrompt) => {
      assert.match(repairPrompt, /research\.evidence has 5 items/i)
      return makeResearchResult()
    }
  ])

  const registry = new AgentRunRegistry()
  const run = await (
    await registry.start({
      agent: 'PlanStep',
      task: 'Identify sleep-deprived samples.',
      researchQuestion: QUESTION,
      background: true,
      runner: fake.runner
    })
  ).done

  assert.equal(run.reportStatus, 'completed')
  assert.equal(fake.prompts.length, 2)

  // Fail closed when the repaired handoff cites a non-existent file.
  const fabricated = createFakeRunner(cwd, [
    (emit) => {
      emitToolCall(emit)
      return ''
    },
    () => makeResearchResult({ evidence: ['results/does_not_exist.tsv'] })
  ])
  const failedRun = await (
    await registry.start({
      agent: 'PlanStep',
      task: 'Identify sleep-deprived samples.',
      researchQuestion: QUESTION,
      background: true,
      runner: fabricated.runner
    })
  ).done
  assert.equal(failedRun.reportStatus, 'failed')
  assert.match(failedRun.report ?? '', /Insufficient evidence/)
})

test('non-research runner recovers when tools ran but final assistant text is empty', async (t) => {
  const cwd = project(t)
  const fake = createFakeRunner(cwd, [
    (emit) => {
      emitToolCall(emit)
      return ''
    },
    (_emit, followup) => {
      assert.match(followup, /no final report text after running tools/i)
      return '<phi_agent_result>{"status":"completed","missingInputs":[]}</phi_agent_result>\nWrote results/final_answer.txt.'
    }
  ])

  const registry = new AgentRunRegistry()
  const run = await (
    await registry.start({
      agent: 'PlanStep',
      task: 'Run analysis.',
      background: true,
      runner: fake.runner
    })
  ).done

  assert.equal(run.state, 'done')
  assert.equal(run.reportStatus, 'completed')
  assert.equal(fake.prompts.length, 2)
  assert.match(run.report ?? '', /results\/final_answer\.txt/)
})

test('manual retryStep preserves previous failure report, error, and diagnosis guidance in the retried prompt', async () => {
  const tasks: string[] = []
  let runSeq = 0
  const outcomes: StepOutcome[] = [
    {
      ok: true,
      report: {
        status: 'partial',
        text: 'Missing handoff on attempt 1.',
        missingInputs: [],
        structured: false
      }
    },
    {
      ok: true,
      report: {
        status: 'partial',
        text: 'Missing handoff on attempt 2.',
        missingInputs: [],
        structured: false
      }
    },
    {
      ok: true,
      report: {
        status: 'completed',
        text: 'Done with existing outputs.',
        missingInputs: [],
        structured: true
      }
    }
  ]
  const runner: StepRunner = {
    async start(input: StepRunnerStartInput) {
      tasks.push(input.task)
      const outcome = outcomes[runSeq++]!
      return { runId: `agent-run-${runSeq}`, done: Promise.resolve(outcome) }
    },
    async stop() {
      return undefined
    }
  }

  let tick = 0
  const states: PlanRunState[] = []
  const executor = createPlanExecutor({
    runner,
    store: { write: () => {} },
    events: {
      emit: (event) => {
        if (event.type === 'state_changed') states.push(event.state)
      }
    },
    clock: () => `2026-12-04T00:00:0${++tick}.000Z`,
    ids: () => 'plan-retry-1'
  })

  const spec: PlanSpec = {
    version: 1,
    goal: 'Identify sleep-deprived samples',
    steps: [
      {
        id: 'identify-sd',
        title: 'Identify sleep-deprived hippocampus RNA-seq samples',
        instructions: 'Cluster samples and score IEG markers.',
        acceptance: 'Write results/final_answer.txt and return handoff.',
        dependsOn: [],
        access: 'write'
      }
    ]
  }

  await executor.start(spec, 'session-1')
  // Wait for automatic retry (attempt 2) to finish and pause the plan.
  await new Promise((resolve) => setTimeout(resolve, 20))
  const paused = executor.get('plan-retry-1')!
  assert.equal(paused.status, 'paused')
  assert.equal(paused.steps['identify-sd'].attempts, 2)

  // Manual retry with diagnosis guidance from the parent session.
  const diagnosis =
    'The analysis files already exist in results/final_answer.txt. Only emit the missing structured handoff.'
  await executor.retryStep('plan-retry-1', 'identify-sd', diagnosis)
  await new Promise((resolve) => setTimeout(resolve, 20))

  const finished = executor.get('plan-retry-1')!
  assert.equal(finished.status, 'completed')
  assert.equal(finished.steps['identify-sd'].attempts, 3)
  assert.equal(finished.steps['identify-sd'].previousAttempt, undefined)
  assert.equal(tasks.length, 3)

  // Attempt 1 had no previous attempt section.
  assert.doesNotMatch(tasks[0], /## Previous attempt/)
  // Attempt 2 (auto retry) received attempt 1 failure.
  assert.match(tasks[1], /## Previous attempt/)
  assert.match(tasks[1], /Missing handoff on attempt 1\./)
  // Attempt 3 (manual retry) received attempt 2 failure AND the diagnosis guidance!
  assert.match(tasks[2], /## Previous attempt/)
  assert.match(tasks[2], /Attempt 2 of this step already ran/)
  assert.match(tasks[2], /Missing handoff on attempt 2\./)
  assert.match(tasks[2], /Failure diagnosis and guidance for this retry:/)
  assert.match(tasks[2], /analysis files already exist in results\/final_answer\.txt/)
})

test('validatePlanRunState round-trips previousAttempt and sanitizes research evidence', () => {
  const base: PlanRunState = {
    id: 'plan-1',
    sessionId: 'session-1',
    spec: {
      version: 1,
      goal: QUESTION,
      researchQuestion: QUESTION,
      steps: [
        {
          id: 'step-1',
          title: 'Analyze',
          instructions: 'Run analysis.',
          acceptance: 'Emit handoff.',
          dependsOn: [],
          access: 'write'
        }
      ]
    },
    status: 'paused',
    pause: { reason: 'step_failed', stepId: 'step-1' },
    steps: {
      'step-1': {
        status: 'failed',
        attempts: 2,
        error: 'RAW_STDERR_SECRET_MARKER'
      }
    },
    replans: 0,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:01:00.000Z'
  }

  const retried = reducePlanRun(base, {
    type: 'retry_step',
    stepId: 'step-1',
    guidance: 'Reuse existing results/final_answer.txt and emit valid handoff.',
    at: '2026-12-04T00:02:00.000Z'
  })
  assert.equal(retried.steps['step-1'].status, 'pending')
  assert.equal(retried.steps['step-1'].error, undefined)
  assert.equal(retried.steps['step-1'].previousAttempt?.attempt, 2)
  assert.match(retried.steps['step-1'].previousAttempt?.guidance ?? '', /Reuse existing/)

  const restored = validatePlanRunState(JSON.parse(JSON.stringify(retried)))
  assert.ok(restored)
  assert.doesNotMatch(JSON.stringify(restored), /RAW_STDERR_SECRET_MARKER/)
  assert.match(restored.steps['step-1'].previousAttempt?.guidance ?? '', /Reuse existing/)

  const prompt = buildStepPrompt(restored, 'step-1')
  assert.match(prompt, /Failure diagnosis and guidance for this retry:/)
  assert.match(prompt, /Reuse existing results\/final_answer\.txt/)
  assert.doesNotMatch(prompt, /RAW_STDERR_SECRET_MARKER/)
})

test('extractRetryGuidanceFromEvents collects diagnosis and user follow-up after the matching pause and IPC forwards it', async () => {
  const events = [
    {
      type: 'run_started',
      runId: 'chat-1',
      researchPauses: [{ runId: 'plan-1', stepId: 'other-step', attempt: 1 }]
    },
    { type: 'assistant_message_finalized', runId: 'chat-1', content: 'Unrelated diagnosis.' },
    {
      type: 'run_started',
      runId: 'chat-2',
      researchPauses: [{ runId: 'plan-1', stepId: 'identify-sd', attempt: 2 }]
    },
    {
      type: 'assistant_message_finalized',
      runId: 'chat-2',
      content: 'The files already exist in results/. Click Retry to emit the missing handoff.'
    },
    {
      type: 'user_message',
      content: 'Also make sure evidence lists results/final_answer.txt first.'
    }
  ]

  const guidance = extractRetryGuidanceFromEvents(events, 'plan-1', 'identify-sd')
  assert.ok(guidance)
  assert.match(guidance, /Main agent diagnosis:/)
  assert.match(guidance, /files already exist in results\//)
  assert.match(guidance, /User follow-up:/)
  assert.match(guidance, /results\/final_answer\.txt first/)
  assert.doesNotMatch(guidance, /Unrelated diagnosis/)

  const calls: Array<{ runId: string; stepId: string; guidance?: string }> = []
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  registerPlanRunIpc({
    ipcMain: {
      handle: (channel, listener) => {
        handlers.set(channel, listener as (...args: unknown[]) => unknown)
      }
    },
    readRetryGuidance: () => guidance,
    kernelPlanRuns: () => ({
      list: async () => [],
      get: async () => null,
      stop: async () => ({}) as PlanRunState,
      retryStep: async (runId, stepId, passedGuidance) => {
        calls.push({ runId, stepId, guidance: passedGuidance })
        return {} as PlanRunState
      },
      skipStep: async () => ({}) as PlanRunState,
      requestReplan: async () => ({ requestId: 'r', runId: 'p', prompt: 'p' }),
      cancelReplan: async () => true
    })
  })

  const retryHandler = handlers.get(IPC.planRuns.retryStep)
  assert.ok(retryHandler)
  await retryHandler({}, { phiSessionId: 'sess-1', runId: 'plan-1', stepId: 'identify-sd' })
  assert.deepEqual(calls, [{ runId: 'plan-1', stepId: 'identify-sd', guidance }])
})

test('failureHistory preserves earlier attempts across multi-retry sequences so step never forgets Attempt 1', async () => {
  const tasks: string[] = []
  let seq = 0
  const outcomes: StepOutcome[] = [
    { ok: false, error: 'Attempt 1 failed: missing pandas module' },
    { ok: false, error: 'Attempt 2 failed: wrong column name sample_id' },
    {
      ok: true,
      report: {
        status: 'completed',
        text: 'Fixed both issues.',
        missingInputs: [],
        structured: true
      }
    }
  ]
  const runner: StepRunner = {
    async start(input: StepRunnerStartInput) {
      tasks.push(input.task)
      return { runId: `run-${++seq}`, done: Promise.resolve(outcomes[seq - 1]!) }
    },
    async stop() {
      return undefined
    }
  }
  let tick = 0
  const executor = createPlanExecutor({
    runner,
    store: { write: () => {} },
    events: { emit: () => {} },
    clock: () => `2026-12-04T00:00:0${++tick}.000Z`,
    ids: () => 'plan-history-1'
  })
  await executor.start(
    {
      version: 1,
      goal: 'Analyze counts',
      steps: [
        {
          id: 's1',
          title: 'Run analysis',
          instructions: 'Run script.',
          acceptance: 'Output ready.',
          dependsOn: [],
          access: 'write'
        }
      ]
    },
    'session-1'
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  await executor.retryStep(
    'plan-history-1',
    's1',
    'Use column sample_name and stdlib csv.',
    'agent'
  )
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(tasks.length, 3)
  assert.match(tasks[2], /## Previous attempts/)
  assert.match(tasks[2], /Attempt 1 failed: missing pandas module/)
  assert.match(tasks[2], /Attempt 2 failed: wrong column name sample_id/)
  assert.match(tasks[2], /Use column sample_name and stdlib csv\./)
})

test('main-agent retry_plan_step is allowed in activePlanReadOnly, capped at PLAN_MAX_AGENT_RETRIES, and blocked on needs_input', () => {
  assert.equal(activePlanReadOnlyToolDecision(true, 'retry_plan_step', {}).allowed, true)

  const base: PlanRunState = {
    id: 'plan-cap-1',
    sessionId: 'session-1',
    spec: {
      version: 1,
      goal: 'Run pipeline',
      steps: [
        {
          id: 's1',
          title: 'Step 1',
          instructions: 'Do work.',
          acceptance: 'Done.',
          dependsOn: [],
          access: 'write'
        }
      ]
    },
    status: 'paused',
    pause: { reason: 'step_failed', stepId: 's1' },
    steps: { s1: { status: 'failed', attempts: 2, error: 'Transient failure' } },
    replans: 0,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:01:00.000Z'
  }

  let current = base
  for (let i = 1; i <= PLAN_MAX_AGENT_RETRIES; i += 1) {
    current = reducePlanRun(current, {
      type: 'retry_step',
      stepId: 's1',
      guidance: `Agent fix ${i}`,
      source: 'agent',
      at: `2026-12-04T00:0${i}:00.000Z`
    })
    assert.equal(current.steps.s1.agentRetries, i)
    current = reducePlanRun(current, {
      type: 'step_launched',
      stepId: 's1',
      agentRunId: `run-${i}`,
      at: `2026-12-04T00:0${i}:10.000Z`
    })
    current = reducePlanRun(current, {
      type: 'step_failed',
      stepId: 's1',
      error: `Still failed ${i}`,
      at: `2026-12-04T00:0${i}:20.000Z`
    })
  }

  // Exceeding PLAN_MAX_AGENT_RETRIES must be rejected for source: 'agent'.
  assert.throws(
    () =>
      reducePlanRun(current, {
        type: 'retry_step',
        stepId: 's1',
        guidance: 'One more try',
        source: 'agent',
        at: '2026-12-04T00:09:00.000Z'
      }),
    /Main agent retry limit/
  )

  // User manual retry succeeds and resets agentRetries.
  const userRetried = reducePlanRun(current, {
    type: 'retry_step',
    stepId: 's1',
    guidance: 'User retry',
    source: 'user',
    at: '2026-12-04T00:09:30.000Z'
  })
  assert.equal(userRetried.steps.s1.agentRetries, undefined)

  // Main agent must never auto-retry a needs_input pause.
  const needsInputState: PlanRunState = {
    ...base,
    pause: { reason: 'needs_input', stepId: 's1' }
  }
  assert.throws(
    () =>
      reducePlanRun(needsInputState, {
        type: 'retry_step',
        stepId: 's1',
        guidance: 'Try guessing',
        source: 'agent',
        at: '2026-12-04T00:10:00.000Z'
      }),
    /needs_input/
  )
})

test('AgentRunRegistry injects prior failed attempt memory into subsequent direct tool delegations safely', async () => {
  const registry = new AgentRunRegistry()
  const receivedTasks: string[] = []

  // First direct delegation fails with a concrete error.
  await (
    await registry.start({
      agent: 'Statistics',
      task: 'Run DESeq2 on counts.tsv',
      background: false,
      runner: async (req) => {
        receivedTasks.push(req.task)
        throw new Error('Column padj not found in counts.tsv')
      }
    })
  ).done

  // Second delegation to the same specialist automatically receives prior failure memory.
  await (
    await registry.start({
      agent: 'Statistics',
      task: 'Run DESeq2 on counts.tsv with corrected column mapping',
      background: false,
      runner: async (req) => {
        receivedTasks.push(req.task)
        return {
          text: '<phi_agent_result>{"status":"completed","missingInputs":[]}</phi_agent_result>\nDone.',
          toolCalls: 1
        }
      }
    })
  ).done

  assert.equal(receivedTasks.length, 2)
  assert.doesNotMatch(receivedTasks[0], /Prior failed attempts/)
  assert.match(receivedTasks[1], /## Prior failed attempts by Statistics in this conversation/)
  assert.match(receivedTasks[1], /Column padj not found in counts\.tsv/)

  // Research delegation prior failure memory never leaks raw child stderr/prose.
  const researchRegistry = new AgentRunRegistry()
  const researchTasks: string[] = []
  await (
    await researchRegistry.start({
      agent: 'Statistics',
      task: 'Analyze DE.',
      researchQuestion: QUESTION,
      background: false,
      runner: async (req) => {
        researchTasks.push(req.task)
        throw new Error('SECRET_RAW_STDERR_LINE_DO_NOT_LEAK')
      }
    })
  ).done
  await (
    await researchRegistry.start({
      agent: 'Statistics',
      task: 'Analyze DE again.',
      researchQuestion: QUESTION,
      background: false,
      runner: async (req) => {
        researchTasks.push(req.task)
        return { text: makeResearchResult(), toolCalls: 1 }
      }
    })
  ).done
  assert.match(researchTasks[1], /## Prior failed attempts by Statistics/)
  assert.doesNotMatch(researchTasks[1], /SECRET_RAW_STDERR_LINE_DO_NOT_LEAK/)
})
