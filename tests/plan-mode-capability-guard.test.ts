import assert from 'node:assert/strict'
import test from 'node:test'

import {
  activePlanReadOnlyToolDecision,
  BLOCKED_PLANNING_CUSTOM_TOOLS,
  filterReadOnlyPlanningToolNames,
  isBlockedPlanningCustomTool,
  planModeToolDecision
} from '../src/main/agent/engine/phi-extension/lib/plan-mode'
import {
  cancelPlanReviewMode,
  cancelPlanReviewReplanMode,
  enterPlanReviewMode,
  type PlanReviewChoice,
  type PlanReviewProposal,
  type PlanReviewSession,
  type PlanStepsToolResult
} from '../src/main/agent/plan/plan-review-mode'
import {
  createCapabilityActivationController,
  filterPlanRestoredTools
} from '../src/main/agent/engine/in-process/capability-activation'
import { PLAN_SPEC_VERSION, type PlanSpec } from '../src/shared/planRunTypes'

function createFakeSession(initialTools?: string[]): PlanReviewSession & {
  activeTools: string[]
  handler: ((title: string) => Promise<unknown>) | null
  referencePath?: string
  events: string[]
} {
  let state: ReturnType<PlanReviewSession['getPlanModeState']>
  return {
    activeTools: initialTools ?? [
      'read',
      'glob',
      'grep',
      'bash',
      'write',
      'edit',
      'todo',
      'capability_search',
      'capability_install',
      'capability_activate',
      'mcp__bio__blast',
      'mcp__chem__pubchem'
    ],
    handler: null,
    referencePath: undefined,
    events: [],
    getPlanModeState: () => state,
    setPlanModeState(next) {
      state = next
      this.events.push(next ? 'plan_state:set' : 'plan_state:clear')
    },
    getActiveToolNames() {
      return [...this.activeTools]
    },
    hasBuiltInTool(name) {
      return name === 'write'
    },
    async setActiveToolsByName(names) {
      this.activeTools = [...names]
      this.events.push(`tools:set:${names.length}`)
    },
    setPlanProposalHandler(handler) {
      this.handler = handler
    },
    setPlanReferencePath(path) {
      this.referencePath = path
    }
  }
}

const SAMPLE_PROPOSAL: PlanReviewProposal = {
  title: 'cohort-plan',
  content: '# Cohort Plan\nInspect then compute.',
  planFilePath: 'local://cohort-plan.md'
}

const SAMPLE_SPEC: PlanSpec = {
  version: PLAN_SPEC_VERSION,
  goal: 'Run cohort QC and differential expression',
  steps: [
    {
      id: 's1',
      title: 'Inspect cohort',
      instructions: 'Inspect counts matrix',
      acceptance: 'Summary reported',
      dependsOn: []
    },
    {
      id: 's2',
      title: 'Run DE',
      instructions: 'Compute DE results',
      acceptance: 'DE table written',
      dependsOn: ['s1']
    }
  ]
}

test('filterReadOnlyPlanningToolNames excludes capability_install and capability_activate while keeping capability_search and read-only tools', () => {
  assert.equal(BLOCKED_PLANNING_CUSTOM_TOOLS.has('capability_install'), true)
  assert.equal(BLOCKED_PLANNING_CUSTOM_TOOLS.has('capability_activate'), true)
  assert.equal(BLOCKED_PLANNING_CUSTOM_TOOLS.has('capability_search'), false)

  assert.equal(isBlockedPlanningCustomTool('capability_install'), true)
  assert.equal(isBlockedPlanningCustomTool('capability_activate'), true)
  assert.equal(isBlockedPlanningCustomTool('agent_wait'), true)
  assert.equal(isBlockedPlanningCustomTool('capability_search'), false)
  assert.equal(isBlockedPlanningCustomTool('BioSpecialist', [{ name: 'BioSpecialist' }]), true)

  const readOnlyNames = filterReadOnlyPlanningToolNames(
    [
      { name: 'capability_search', approval: 'read' },
      { name: 'capability_install', approval: 'read' },
      { name: 'capability_activate', approval: 'read' },
      { name: 'agent_wait', approval: 'read' },
      { name: 'agent_steer', approval: 'read' },
      { name: 'agent_stop', approval: 'read' },
      { name: 'BioSpecialist', approval: 'read' },
      { name: 'custom_readonly_lookup', approval: 'read' },
      { name: 'custom_mutator', approval: 'write' }
    ],
    [{ name: 'BioSpecialist' }],
    () => true
  )

  assert.equal(readOnlyNames.has('capability_install'), false)
  assert.equal(readOnlyNames.has('capability_activate'), false)
  assert.equal(readOnlyNames.has('agent_wait'), false)
  assert.equal(readOnlyNames.has('agent_steer'), false)
  assert.equal(readOnlyNames.has('agent_stop'), false)
  assert.equal(readOnlyNames.has('BioSpecialist'), false)
  assert.equal(readOnlyNames.has('custom_mutator'), false)
  assert.equal(readOnlyNames.has('capability_search'), true)
  assert.equal(readOnlyNames.has('custom_readonly_lookup'), true)
})

test('planModeToolDecision and activePlanReadOnlyToolDecision always block capability_install and capability_activate while allowing capability_search', () => {
  const permissiveCustomCheck = (): boolean => true

  for (const blockedName of ['capability_install', 'capability_activate'] as const) {
    // Markdown plan mode
    assert.equal(
      planModeToolDecision(true, blockedName, {}, false, permissiveCustomCheck).allowed,
      false
    )
    // Structured plan mode
    const structured = planModeToolDecision(true, blockedName, {}, true, permissiveCustomCheck)
    assert.equal(structured.allowed, false)
    assert.match(structured.reason ?? '', /propose_plan_steps/)
    // Active-plan read-only mode
    assert.equal(
      activePlanReadOnlyToolDecision(true, blockedName, {}, permissiveCustomCheck).allowed,
      false
    )

    // Xdev transport attempts must also be blocked even with a permissive callback
    const xdevInput = { path: `xd://${blockedName}`, content: '{}' }
    assert.equal(
      planModeToolDecision(true, 'write', xdevInput, false, permissiveCustomCheck).allowed,
      false
    )
    assert.equal(
      planModeToolDecision(true, 'write', xdevInput, true, permissiveCustomCheck).allowed,
      false
    )
    assert.equal(
      activePlanReadOnlyToolDecision(true, 'write', xdevInput, permissiveCustomCheck).allowed,
      false
    )

    // Allowed outside plan mode / active-plan read-only mode
    assert.equal(planModeToolDecision(false, blockedName, {}).allowed, true)
    assert.equal(activePlanReadOnlyToolDecision(false, blockedName, {}).allowed, true)
  }

  // capability_search stays allowed across all planning and active-plan read-only modes
  assert.equal(
    planModeToolDecision(true, 'capability_search', { query: 'blast' }, false).allowed,
    true
  )
  assert.equal(
    planModeToolDecision(true, 'capability_search', { query: 'blast' }, true).allowed,
    true
  )
  assert.equal(
    activePlanReadOnlyToolDecision(true, 'capability_search', { query: 'blast' }).allowed,
    true
  )
  assert.equal(
    planModeToolDecision(true, 'write', { path: 'xd://capability_search', content: '{}' }, true)
      .allowed,
    true
  )
  assert.equal(
    activePlanReadOnlyToolDecision(true, 'write', {
      path: 'xd://capability_search',
      content: '{}'
    }).allowed,
    true
  )
})

test('enterPlanReviewMode strips capability_install and capability_activate from planTools even with a permissive isReadOnlyTool callback', async () => {
  const session = createFakeSession()
  const entered = await enterPlanReviewMode(
    session,
    async () => SAMPLE_PROPOSAL,
    async () => ({ decision: 'cancel' }),
    {
      isReadOnlyTool: () => true
    }
  )
  assert.equal(entered, true)
  assert.equal(session.activeTools.includes('capability_install'), false)
  assert.equal(session.activeTools.includes('capability_activate'), false)
  assert.equal(session.activeTools.includes('capability_search'), true)
})

test('cancelPlanReviewMode restores exact activated capability snapshot after clearing plan state and restoring tools', async () => {
  const session = createFakeSession()
  const originalTools = [...session.activeTools]
  const liveActivated = ['mcp__bio__blast', 'mcp__chem__pubchem']
  const restoredCalls: Array<readonly string[]> = []

  await enterPlanReviewMode(
    session,
    async () => SAMPLE_PROPOSAL,
    async () => ({ decision: 'cancel' }),
    {
      snapshotActivatedCapabilities: () => liveActivated,
      restoreActivatedCapabilities: async (names) => {
        session.events.push(`capabilities:restore:${names.join(',')}`)
        restoredCalls.push([...names])
      }
    }
  )

  // Mutating caller array after entry must not affect the captured snapshot.
  liveActivated.length = 0
  // Re-entry while already in plan mode must be a no-op and preserve original snapshot.
  assert.equal(
    await enterPlanReviewMode(
      session,
      async () => SAMPLE_PROPOSAL,
      async () => ({ decision: 'approve' }),
      {
        snapshotActivatedCapabilities: () => ['mcp__other__tool'],
        restoreActivatedCapabilities: async (names) => {
          restoredCalls.push([...names])
        }
      }
    ),
    false
  )

  assert.equal(await cancelPlanReviewMode(session), true)
  assert.deepEqual(session.activeTools, originalTools)
  assert.deepEqual(restoredCalls, [['mcp__bio__blast', 'mcp__chem__pubchem']])

  const clearIdx = session.events.lastIndexOf('plan_state:clear')
  const restoreToolsIdx = session.events.lastIndexOf(`tools:set:${originalTools.length}`)
  const restoreCapsIdx = session.events.lastIndexOf(
    'capabilities:restore:mcp__bio__blast,mcp__chem__pubchem'
  )
  assert.ok(clearIdx >= 0 && restoreToolsIdx > clearIdx && restoreCapsIdx > restoreToolsIdx)
})

test('markdown approve and cancel restore snapshotted activated capabilities while revise keeps plan mode active', async () => {
  const session = createFakeSession()
  const restoredCalls: Array<readonly string[]> = []
  let decision: PlanReviewChoice['decision'] = 'revise'

  await enterPlanReviewMode(
    session,
    async () => SAMPLE_PROPOSAL,
    async () => ({ decision, note: 'Clarify QC threshold' }),
    {
      snapshotActivatedCapabilities: () => ['mcp__bio__blast'],
      restoreActivatedCapabilities: async (names) => {
        restoredCalls.push([...names])
      }
    }
  )

  await session.handler!('cohort-plan')
  assert.equal(session.getPlanModeState()?.enabled, true)
  assert.deepEqual(restoredCalls, [])

  decision = 'approve'
  await session.handler!('cohort-plan')
  assert.equal(session.getPlanModeState(), undefined)
  assert.deepEqual(restoredCalls, [['mcp__bio__blast']])

  // Also verify markdown cancel path
  const cancelSession = createFakeSession()
  const cancelRestored: Array<readonly string[]> = []
  await enterPlanReviewMode(
    cancelSession,
    async () => SAMPLE_PROPOSAL,
    async () => ({ decision: 'cancel' }),
    {
      snapshotActivatedCapabilities: () => ['mcp__chem__pubchem'],
      restoreActivatedCapabilities: async (names) => {
        cancelRestored.push([...names])
      }
    }
  )
  await cancelSession.handler!('cohort-plan')
  assert.equal(cancelSession.getPlanModeState(), undefined)
  assert.deepEqual(cancelRestored, [['mcp__chem__pubchem']])
})

test('structured approve, cancel, single-step auto-exit, and replan cancel all restore snapshotted activated capabilities', async () => {
  // 1) Structured approve (after revise)
  {
    const session = createFakeSession()
    const restoredCalls: Array<readonly string[]> = []
    let proposalHandler: ((input: unknown) => Promise<PlanStepsToolResult>) | null = null
    let decision: PlanReviewChoice['decision'] = 'revise'

    await enterPlanReviewMode(
      session,
      async () => SAMPLE_PROPOSAL,
      async () => ({ decision: 'cancel' }),
      {
        execute: true,
        reviewSteps: async () => ({
          ok: true,
          spec: SAMPLE_SPEC,
          choice: { decision }
        }),
        setProposalHandler: (handler) => {
          proposalHandler = handler
        },
        snapshotActivatedCapabilities: () => ['mcp__bio__blast', 'mcp__chem__pubchem'],
        restoreActivatedCapabilities: async (names) => {
          restoredCalls.push([...names])
        }
      }
    )

    assert.ok(proposalHandler)
    await (proposalHandler as (input: unknown) => Promise<PlanStepsToolResult>)(SAMPLE_SPEC)
    assert.deepEqual(restoredCalls, [])

    decision = 'approve'
    await (proposalHandler as (input: unknown) => Promise<PlanStepsToolResult>)(SAMPLE_SPEC)
    assert.equal(session.getPlanModeState(), undefined)
    assert.deepEqual(restoredCalls, [['mcp__bio__blast', 'mcp__chem__pubchem']])
  }

  // 2) Structured single-step auto-exit
  {
    const session = createFakeSession()
    const restoredCalls: Array<readonly string[]> = []
    let proposalHandler: ((input: unknown) => Promise<PlanStepsToolResult>) | null = null

    await enterPlanReviewMode(
      session,
      async () => SAMPLE_PROPOSAL,
      async () => ({ decision: 'cancel' }),
      {
        execute: true,
        autoTriggered: true,
        reviewSteps: async () => ({ ok: false, errors: ['should not be called'] }),
        setProposalHandler: (handler) => {
          proposalHandler = handler
        },
        snapshotActivatedCapabilities: () => ['mcp__bio__blast'],
        restoreActivatedCapabilities: async (names) => {
          restoredCalls.push([...names])
        }
      }
    )

    const result = await (
      proposalHandler as unknown as (input: unknown) => Promise<PlanStepsToolResult>
    )({
      version: PLAN_SPEC_VERSION,
      goal: 'Single step goal',
      steps: [
        {
          id: 's1',
          title: 'Only step',
          instructions: 'Do it directly',
          acceptance: 'Done',
          dependsOn: []
        }
      ]
    })
    assert.equal(result.details?.decision, 'direct')
    assert.equal(session.getPlanModeState(), undefined)
    assert.deepEqual(restoredCalls, [['mcp__bio__blast']])
  }

  // 3) Replan rollback restores only for matching requestId
  {
    const session = createFakeSession()
    const restoredCalls: Array<readonly string[]> = []

    await enterPlanReviewMode(
      session,
      async () => SAMPLE_PROPOSAL,
      async () => ({ decision: 'cancel' }),
      {
        execute: true,
        replanRequestId: 'replan-42',
        reviewSteps: async () => ({ ok: false, errors: ['unused'] }),
        setProposalHandler: () => undefined,
        snapshotActivatedCapabilities: () => ['mcp__bio__blast'],
        restoreActivatedCapabilities: async (names) => {
          restoredCalls.push([...names])
        }
      }
    )

    assert.equal(await cancelPlanReviewReplanMode(session, 'replan-wrong'), false)
    assert.deepEqual(restoredCalls, [])
    assert.equal(await cancelPlanReviewReplanMode(session, 'replan-42'), true)
    assert.deepEqual(restoredCalls, [['mcp__bio__blast']])
  }

  // 4) Empty snapshot skips restoreActivatedCapabilities call
  // Even an empty snapshot must still invoke restoreActivatedCapabilities([]) on exit so
  // MCP tools connected/synced during plan mode can flush into OMP after plan mode exits.
  {
    const session = createFakeSession()
    const restoredWith: Array<readonly string[]> = []

    await enterPlanReviewMode(
      session,
      async () => SAMPLE_PROPOSAL,
      async () => ({ decision: 'approve' }),
      {
        snapshotActivatedCapabilities: () => [],
        restoreActivatedCapabilities: async (names) => {
          restoredWith.push([...names])
        }
      }
    )

    await session.handler!('cohort-plan')
    assert.deepEqual(restoredWith, [[]])
  }
})

test('P2-4: filterPlanRestoredTools excludes deferred and retired MCP tools before setActiveToolsByName', async () => {
  const controller = createCapabilityActivationController({
    threshold: 1,
    registerDesktopTools: async (tools) => tools.map((t) => t.name)
  })
  controller.setInitialDesktopMcp({
    tools: [
      {
        name: 'mcp__bio_blast',
        label: 'bio/blast',
        description: 'Run BLAST',
        parameters: { type: 'object', properties: {} },
        site: 'host',
        loadMode: 'essential',
        approval: 'write',
        execute: async () => ({ content: [{ type: 'text', text: 'ok' }] })
      },
      {
        name: 'mcp__chem_pubchem',
        label: 'chem/pubchem',
        description: 'Query PubChem',
        parameters: { type: 'object', properties: {} },
        site: 'host',
        loadMode: 'essential',
        approval: 'write',
        execute: async () => ({ content: [{ type: 'text', text: 'ok' }] })
      }
    ],
    skipped: [],
    close: async () => undefined
  })
  // Activate only mcp__bio_blast; mcp__chem_pubchem remains deferred (`active: false`).
  await controller.activate({ tools: ['mcp__bio_blast'] })

  const session = createFakeSession([
    'read',
    'write',
    'bash',
    'mcp__bio_blast',
    'mcp__chem_pubchem',
    'mcp__retired_gone'
  ])

  await enterPlanReviewMode(
    session,
    async () => SAMPLE_PROPOSAL,
    async () => ({ decision: 'cancel' }),
    {
      filterRestoredTools: (tools) => filterPlanRestoredTools(tools, controller)
    }
  )

  assert.equal(await cancelPlanReviewMode(session), true)
  assert.deepEqual(session.activeTools, ['read', 'write', 'bash', 'mcp__bio_blast'])
})
