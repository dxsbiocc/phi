import assert from 'node:assert/strict'
import test from 'node:test'

import {
  cancelPlanReviewReplanMode,
  enterPlanReviewMode,
  type PlanReviewSession
} from '../src/main/agent/plan/plan-review-mode'
import {
  planModeToolDecision,
  sanitizePlanReviewPromptContext,
  suppressPlanExecutePromptContext
} from '../src/main/agent/engine/phi-extension'
import { buildPhiMainSystemPrompt } from '../src/main/agent/main-system-prompt'
import { planReviewContent } from '../src/main/agent/plan/plan-review-content'
import type { PlanSpec } from '../src/shared/planRunTypes'

function fakeSession(): PlanReviewSession & {
  activeTools: string[]
  handler: ((title: string) => Promise<unknown>) | null
  referencePath?: string
} {
  let state: ReturnType<PlanReviewSession['getPlanModeState']>
  return {
    activeTools: ['read', 'glob', 'grep', 'bash', 'write', 'edit', 'todo', 'download_file'],
    handler: null,
    referencePath: undefined,
    getPlanModeState: () => state,
    setPlanModeState(next) {
      state = next
    },
    getActiveToolNames() {
      return [...this.activeTools]
    },
    hasBuiltInTool(name) {
      return name === 'write'
    },
    async setActiveToolsByName(names) {
      this.activeTools = [...names]
    },
    setPlanProposalHandler(handler) {
      this.handler = handler
    },
    setPlanReferencePath(path) {
      this.referencePath = path
    }
  }
}

test('plan review limits tools until approval and restores them after approval', async () => {
  const session = fakeSession()
  const fullTools = [...session.activeTools]
  const proposal = {
    title: 'analysis-plan',
    content: '# Analysis plan\nRead then edit.',
    planFilePath: 'local://analysis-plan.md'
  }
  const entered = await enterPlanReviewMode(
    session,
    async () => proposal,
    async () => ({ decision: 'approve' })
  )
  assert.equal(entered, true)
  assert.equal(session.getPlanModeState()?.enabled, true)
  assert.deepEqual(session.activeTools, [
    'read',
    'glob',
    'grep',
    'write',
    'edit',
    'todo',
    'check_environment'
  ])
  assert.ok(session.handler)
  const result = await session.handler('analysis-plan')
  assert.match(JSON.stringify(result), /Plan approved/)
  assert.equal(session.getPlanModeState(), undefined)
  assert.equal(session.referencePath, proposal.planFilePath)
  assert.equal(session.handler, null)
  assert.deepEqual(session.activeTools, fullTools)
})

test('revision keeps plan mode active and cancellation exits without execution', async () => {
  const session = fakeSession()
  const proposal = {
    title: 'analysis-plan',
    content: '# Plan',
    planFilePath: 'local://analysis-plan.md'
  }
  let decision: 'revise' | 'cancel' = 'revise'
  await enterPlanReviewMode(
    session,
    async () => proposal,
    async () => ({ decision, note: 'Add tests' })
  )
  assert.ok(session.handler)
  const revised = await session.handler('analysis-plan')
  assert.match(JSON.stringify(revised), /Add tests/)
  assert.equal(session.getPlanModeState()?.enabled, true)
  assert.equal(session.getPlanModeState()?.planFilePath, proposal.planFilePath)
  assert.deepEqual(session.activeTools, [
    'read',
    'glob',
    'grep',
    'write',
    'edit',
    'todo',
    'check_environment'
  ])
  decision = 'cancel'
  const cancelled = await session.handler('analysis-plan')
  assert.match(JSON.stringify(cancelled), /Do not implement/)
  assert.equal(session.getPlanModeState(), undefined)
  assert.equal(session.handler, null)
})

test('entering plan review again does not overwrite its original tool set', async () => {
  const session = fakeSession()
  const proposal = { title: 'plan', content: '# Plan', planFilePath: 'local://plan.md' }
  await enterPlanReviewMode(
    session,
    async () => proposal,
    async () => ({ decision: 'revise' })
  )
  assert.equal(
    await enterPlanReviewMode(
      session,
      async () => proposal,
      async () => ({ decision: 'approve' })
    ),
    false
  )
})

test('replan request identity stays in plan-mode state until review ends', async () => {
  const session = fakeSession()
  let structured: ((input: unknown) => Promise<unknown>) | null = null
  await enterPlanReviewMode(
    session,
    async () => ({ title: 'unused', content: 'unused', planFilePath: 'local://PLAN.md' }),
    async () => ({ decision: 'cancel' }),
    {
      execute: true,
      replanRequestId: 'replan-1',
      reviewSteps: async () => ({
        ok: true,
        spec: { version: 2, goal: 'Goal', steps: [] },
        choice: { decision: 'cancel' }
      }),
      setProposalHandler: (handler) => {
        structured = handler
      }
    }
  )
  assert.equal(session.getPlanModeState()?.replanRequestId, 'replan-1')
  assert.ok(structured)
  await (structured as (input: unknown) => Promise<unknown>)({})
  assert.equal(session.getPlanModeState(), undefined)
})

test('replan rollback restores tools only for the matching request', async () => {
  const session = fakeSession()
  const originalTools = [...session.activeTools]
  let structured: ((input: unknown) => Promise<unknown>) | null = null
  await enterPlanReviewMode(
    session,
    async () => ({ title: 'unused', content: 'unused', planFilePath: 'local://PLAN.md' }),
    async () => ({ decision: 'cancel' }),
    {
      execute: true,
      replanRequestId: 'replan-1',
      reviewSteps: async () => ({ ok: false, errors: ['unused'] }),
      setProposalHandler: (handler) => {
        structured = handler
      }
    }
  )
  assert.equal(await cancelPlanReviewReplanMode(session, 'replan-2'), false)
  assert.equal(session.getPlanModeState()?.replanRequestId, 'replan-1')
  assert.equal(await cancelPlanReviewReplanMode(session, 'replan-1'), true)
  assert.equal(session.getPlanModeState(), undefined)
  assert.deepEqual(session.activeTools, originalTools)
  assert.equal(structured, null)
  assert.equal(await cancelPlanReviewReplanMode(session, 'replan-1'), false)
})

test('plan tool guard blocks workspace mutations and hidden device calls', () => {
  assert.equal(planModeToolDecision(true, 'read', { path: 'src/index.ts' }).allowed, true)
  assert.equal(planModeToolDecision(true, 'todo', { op: 'init' }).allowed, true)
  assert.equal(
    planModeToolDecision(true, 'write', { path: 'local://analysis-plan.md' }).allowed,
    true
  )
  assert.equal(planModeToolDecision(true, 'write', { path: 'xd://propose' }).allowed, true)
  assert.equal(
    planModeToolDecision(true, 'edit', { path: '[local://analysis-plan.md#ABCD]' }).allowed,
    true
  )
  assert.equal(planModeToolDecision(true, 'write', { path: '[xd://propose]' }).allowed, true)
  for (const [name, input] of [
    ['write', { path: 'src/index.ts' }],
    ['edit', { path: 'src/index.ts' }],
    ['bash', { command: 'git status' }],
    ['download_file', { url: 'https://example.invalid' }],
    ['write', { path: 'xd://resolve' }],
    ['skill_run', { skill: 'echo', script: 'run.py' }],
    ['plot_save', { dest: 'out.txt' }]
  ] as const) {
    assert.equal(planModeToolDecision(true, name, input).allowed, false)
  }
  assert.equal(planModeToolDecision(false, 'bash', { command: 'npm test' }).allowed, true)
})

test('structured plan mode admits reads and planning tools only', () => {
  assert.equal(planModeToolDecision(true, 'propose_plan_steps', { steps: [] }, true).allowed, true)
  assert.equal(planModeToolDecision(true, 'read', { path: 'src/index.ts' }, true).allowed, true)
  assert.equal(
    planModeToolDecision(true, 'check_environment', { commands: ['python3'] }, true).allowed,
    true
  )
  for (const [name, input] of [
    ['write', { path: 'local://PLAN.md' }],
    ['write', { path: 'xd://propose' }],
    ['edit', { path: 'local://PLAN.md' }],
    ['bash', { command: 'git status' }]
  ] as const) {
    const decision = planModeToolDecision(true, name, input, true)
    assert.equal(decision.allowed, false)
    assert.match(decision.reason ?? '', /propose_plan_steps/)
  }
})

test('plan_execute replaces OMP plan-mode context and its xd://propose reminder', () => {
  const planContext = {
    role: 'custom',
    customType: 'plan-mode-context',
    content: 'Write local://demo-plan.md, then write the slug to xd://propose.',
    display: false,
    timestamp: 1
  }
  const reminder = {
    role: 'developer',
    content: [
      {
        type: 'text',
        text: '<system-reminder>\nPlan mode turn ended without a required tool call.\nWrite the plan to local://demo-plan.md and submit it through xd://propose.\n</system-reminder>'
      }
    ],
    timestamp: 2
  }
  const user = { role: 'user', content: [{ type: 'text', text: 'keep me' }], timestamp: 3 }
  const filtered = suppressPlanExecutePromptContext([planContext, reminder, user])
  assert.ok(filtered)
  assert.equal(filtered.length, 2)
  const serialized = JSON.stringify(filtered)
  assert.doesNotMatch(serialized, /xd:\/\/propose/)
  assert.doesNotMatch(serialized, /local:\/\//)
  assert.match(serialized, /propose_plan_steps/)
  assert.match(serialized, /keep me/)
  assert.equal(suppressPlanExecutePromptContext([user]), undefined)
})

test('plan_execute system prompt points at structured planning tools', () => {
  const prompt = buildPhiMainSystemPrompt(['base instructions'], {
    workMode: 'plan_execute'
  }).join('\n')
  assert.match(prompt, /propose_plan_steps/)
  assert.match(prompt, /check_environment/)
  assert.match(prompt, /no shell \(bash\) while planning/)
  assert.doesNotMatch(prompt, /xd:\/\/propose/)
  assert.doesNotMatch(prompt, /local:\/\//)
})

test('plan review mode injects <phi_plan_review_mode> and sanitizes OMP scout/changelog context while preserving local:// and propose instructions', () => {
  const prompt = buildPhiMainSystemPrompt(['base instructions'], {
    workMode: 'plan'
  }).join('\n')
  assert.match(prompt, /<phi_plan_review_mode>/)
  assert.match(prompt, /ask_user_question/)
  assert.match(prompt, /local:\/\/<slug>-plan\.md/)
  assert.match(prompt, /`propose`/)

  const rawPlanContext = {
    role: 'custom',
    customType: 'plan-mode-context',
    content: [
      'Explore with parallel `scout` subagents (default for multi-area exploration).',
      'Use `ask` only when genuinely ambiguous.',
      '- Order for a building tree: foundation first, dependents after, each step self-contained',
      '- Update affected docs/changelog/release notes; delete dead code',
      'Write plan to local://cohort-plan.md and submit via write to xd://propose.'
    ].join('\n'),
    display: false,
    timestamp: 1
  }
  const reminder = {
    role: 'developer',
    content: [
      {
        type: 'text',
        text: '<system-reminder>\nPlan mode turn ended without a required tool call.\nWrite local://cohort-plan.md or call `ask`.\n</system-reminder>'
      }
    ],
    timestamp: 2
  }
  const sanitized = sanitizePlanReviewPromptContext([rawPlanContext, reminder])
  assert.ok(sanitized)
  const serialized = JSON.stringify(sanitized)
  assert.doesNotMatch(
    serialized,
    /`scout`|Order for a building tree|docs\/changelog|Use `ask`|call `ask`/
  )
  assert.match(serialized, /ask_user_question/)
  assert.match(serialized, /local:\/\/cohort-plan\.md/)
  assert.match(serialized, /xd:\/\/propose/)
})

test('structured review content stays within the host payload limit', () => {
  const spec: PlanSpec = {
    version: 2,
    goal: '目标'.repeat(50_000),
    steps: Array.from({ length: 20 }, (_, index) => ({
      id: `step-${index}`,
      title: `Step ${index}`,
      instructions: '说明'.repeat(2_000),
      acceptance: '完成'.repeat(500),
      dependsOn: [],
      agent: 'PlanInspect'
    }))
  }
  assert.ok(Buffer.byteLength(planReviewContent(spec), 'utf8') < 64 * 1024)
})

test('structured review shows the shared default agent for a step that omits one', () => {
  const content = planReviewContent({
    version: 2,
    goal: 'Finish the plan',
    steps: [
      {
        id: 's1',
        title: 'First step',
        instructions: 'Do the first step',
        acceptance: 'The first step is done',
        dependsOn: []
      }
    ]
  })
  assert.match(content, /agent: PlanStep/)
})

test('leaving plan mode clears planModeState before restoring tools so prompt rebuilds see exited state', async () => {
  const session = fakeSession()
  const statesDuringToolRestore: Array<ReturnType<PlanReviewSession['getPlanModeState']>> = []
  const baseSetActiveTools = session.setActiveToolsByName.bind(session)
  session.setActiveToolsByName = async (names) => {
    statesDuringToolRestore.push(session.getPlanModeState())
    await baseSetActiveTools(names)
  }
  await enterPlanReviewMode(
    session,
    async () => ({ title: 'plan', content: '# Plan', planFilePath: 'local://PLAN.md' }),
    async () => ({ decision: 'approve' })
  )
  assert.equal(statesDuringToolRestore.at(-1)?.enabled, true)
  await session.handler!('plan')
  assert.equal(statesDuringToolRestore.at(-1), undefined)
})

test('OMP 19.7.1 propose tool is enabled in markdown plan review mode and withheld in structured plan_execute mode', async () => {
  const reviewSession = fakeSession()
  reviewSession.activeTools = ['read', 'glob', 'grep', 'bash', 'write', 'edit', 'propose']
  await enterPlanReviewMode(
    reviewSession,
    async () => ({ title: 'plan', content: '# Plan', planFilePath: 'local://plan.md' }),
    async () => ({ decision: 'approve' })
  )
  assert.ok(reviewSession.activeTools.includes('propose'))
  assert.deepEqual(planModeToolDecision(true, 'propose', { title: 'hello' }, false), {
    allowed: true
  })

  const executeSession = fakeSession()
  executeSession.activeTools = ['read', 'glob', 'grep', 'bash', 'write', 'edit', 'propose']
  await enterPlanReviewMode(
    executeSession,
    async () => ({ title: 'unused', content: 'unused', planFilePath: 'local://PLAN.md' }),
    async () => ({ decision: 'cancel' }),
    {
      execute: true,
      reviewSteps: async () => ({
        ok: true,
        spec: { version: 2, goal: 'Goal', steps: [] },
        choice: { decision: 'cancel' }
      }),
      setProposalHandler: () => undefined
    }
  )
  assert.equal(executeSession.activeTools.includes('propose'), false)
  assert.equal(executeSession.activeTools.includes('propose_plan_steps'), true)
  assert.equal(planModeToolDecision(true, 'propose', { title: 'hello' }, true).allowed, false)
})
