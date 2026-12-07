import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test from 'node:test'

import {
  CORE_PLANNING_READ_ONLY_TOOLS,
  planModeToolDecision
} from '../src/main/agent/engine/phi-extension/lib/plan-mode'
import { buildPhiMainSystemPrompt } from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'
import { rpcWorkModePrompt } from '../src/main/agent/engine/phi-extension/lib/rpc-plan-prompt'
import { rpcPlanningToolDecision } from '../src/main/agent/engine/phi-extension/lib/rpc-prompt-policy'
import {
  enterPlanReviewMode,
  type PlanReviewSession
} from '../src/main/agent/plan/plan-review-mode'

function createPlanSession(initialTools: string[]): PlanReviewSession & { activeTools: string[] } {
  let state: ReturnType<PlanReviewSession['getPlanModeState']>
  let referencePath: string | undefined
  let proposalHandler: ((title: string) => Promise<unknown>) | null = null
  return {
    activeTools: [...initialTools],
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
      proposalHandler = handler
      void proposalHandler
    },
    setPlanReferencePath(path) {
      referencePath = path
      void referencePath
    }
  }
}

test('planning allowlists admit resource_search and never resource_store_configure', async () => {
  const coreTools: readonly string[] = CORE_PLANNING_READ_ONLY_TOOLS
  assert.equal(coreTools.includes('resource_search'), true)
  assert.equal(coreTools.includes('resource_store_configure'), false)

  for (const structured of [false, true]) {
    assert.equal(planModeToolDecision(true, 'resource_search', {}, structured).allowed, true)
    assert.equal(
      planModeToolDecision(
        true,
        'resource_store_configure',
        { writableRoot: '/data/ref' },
        structured
      ).allowed,
      false
    )
  }

  const session = createPlanSession([
    'read',
    'write',
    'bash',
    'resource_search',
    'resource_store_configure'
  ])
  const entered = await enterPlanReviewMode(
    session,
    async () => ({ title: 'plan', content: '# Plan', planFilePath: 'local://PLAN.md' }),
    async () => ({ decision: 'cancel' })
  )
  assert.equal(entered, true)
  assert.equal(session.activeTools.includes('resource_search'), true)
  assert.equal(session.activeTools.includes('resource_store_configure'), false)
})

test('rpcPlanningToolDecision admits resource_search and rejects resource_store_configure in plan modes', () => {
  for (const mode of ['plan', 'plan_execute'] as const) {
    assert.equal(
      rpcPlanningToolDecision(mode, 'resource_search', { kind: 'star_index' }).allowed,
      true
    )
    assert.equal(
      rpcPlanningToolDecision(mode, 'resource_store_configure', { writableRoot: '/work/ref' })
        .allowed,
      false
    )
  }
})

test('buildPhiMainSystemPrompt gates resource_search and resource_store_configure on activeTools', () => {
  // Default (activeTools omitted) includes both guidance clauses
  const defaultPrompt = buildPhiMainSystemPrompt([]).join('\n\n')
  assert.match(defaultPrompt, /\bresource_search\b/)
  assert.match(defaultPrompt, /\bresource_store_configure\b/)

  // Plan and plan_execute modes mention resource_search when activeTools is omitted
  for (const workMode of ['plan', 'plan_execute'] as const) {
    const modePrompt = buildPhiMainSystemPrompt([], { workMode }).join('\n\n')
    assert.match(modePrompt, /resource_search/)
    assert.match(modePrompt, /skip redundant download\/index stages/)
  }

  // Only resource_search active: includes resource_search, omits resource_store_configure
  const searchOnlyPrompt = buildPhiMainSystemPrompt([], {
    workMode: 'plan_execute',
    activeTools: new Set(['read', 'propose_plan_steps', 'resource_search'])
  }).join('\n\n')
  assert.match(searchOnlyPrompt, /\bresource_search\b/)
  assert.doesNotMatch(searchOnlyPrompt, /\bresource_store_configure\b/)

  // Both active: includes both
  const bothActivePrompt = buildPhiMainSystemPrompt([], {
    activeTools: new Set(['read', 'resource_search', 'resource_store_configure'])
  }).join('\n\n')
  assert.match(bothActivePrompt, /\bresource_search\b/)
  assert.match(bothActivePrompt, /\bresource_store_configure\b/)

  // Neither active: omits both even in plan / plan_execute modes
  for (const workMode of ['direct', 'plan', 'plan_execute'] as const) {
    const prunedPrompt = buildPhiMainSystemPrompt([], {
      workMode,
      activeTools: new Set(['read', 'glob', 'grep', 'propose_plan_steps'])
    }).join('\n\n')
    assert.doesNotMatch(prunedPrompt, /\bresource_search\b/)
    assert.doesNotMatch(prunedPrompt, /\bresource_store_configure\b/)
  }
})

test('rpcWorkModePrompt mentions resource_search in plan and plan_execute modes', () => {
  const planPrompt = rpcWorkModePrompt('plan', ['propose_plan_markdown'], ['propose_plan_markdown'])
  assert.ok(planPrompt)
  assert.match(planPrompt, /\bresource_search\b/)

  const planExecutePrompt = rpcWorkModePrompt(
    'plan_execute',
    ['propose_plan_steps'],
    ['propose_plan_steps']
  )
  assert.ok(planExecutePrompt)
  assert.match(planExecutePrompt, /\bresource_search\b/)
})

test('Wrapper.md guides checking resource_search and returning status blocked without ask_user_question', async () => {
  const raw = await readFile(resolve(process.cwd(), 'resources/agents/Wrapper.md'), 'utf8')
  const frontmatterMatch = /^---\n[\s\S]*?\n---\n([\s\S]*)$/.exec(raw)
  assert.ok(frontmatterMatch, 'Wrapper.md must have YAML frontmatter and body')
  const wrapperBody = frontmatterMatch[1]

  assert.match(wrapperBody, /\bresource_search\b/)
  assert.match(wrapperBody, /status:\s*"blocked"/)
  assert.match(wrapperBody, /unconfigured shared reference store/)
  assert.doesNotMatch(wrapperBody, /\bask_user_question\b/)
})
