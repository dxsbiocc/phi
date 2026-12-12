import test from 'node:test'
import assert from 'node:assert/strict'

import { buildCapabilityTools } from '../src/main/agent/packages/capability-tools'
import { buildEnvDiagnoseTool } from '../src/main/agent/content/env-diagnose-tool'
import { buildEnvBuildTool } from '../src/main/agent/content/env-build-tool'
import { buildEnvSetupWslTool } from '../src/main/agent/content/env-setup-wsl-tool'
import { buildResourceTools } from '../src/main/agent/resources/resource-tools'
import { buildScriptTools, buildSkillRunTool } from '../src/main/agent/content/skill-tools'
import { buildProjectLearnTool } from '../src/main/agent/memory/learn-tool'
import { buildPaletteRecommendationTool } from '../src/main/agent/palettes/tools'
import { buildInspectDatasetTool } from '../src/main/agent/engine/phi-extension/extensions/inspect-dataset'
import {
  createCapabilityActivationController,
  ensureEssentialCustomTool
} from '../src/main/agent/engine/in-process/capability-activation'
import { createCapabilityToolRegistrar } from '../src/main/agent/engine/in-process/capability-refresh'
import {
  DIRECT_NATIVE_MCP_THRESHOLD,
  MAX_ACTIVE_NATIVE_MCP,
  renderCapabilitiesBlock
} from '../src/main/agent/engine/phi-extension/lib/capabilities-block'
import {
  createCapabilitySearchIndex,
  searchCapabilityIndex
} from '../src/main/agent/packages/capability-matcher'
import {
  createLiveResourcePromptExtension,
  extractLiveSkillsPromptSection
} from '../src/main/agent/engine/in-process/live-resource-prompt'
import type { PhiTool } from '../src/main/agent/engine/types'

type LeasedCustomTool = Parameters<
  ReturnType<typeof createCapabilityActivationController>['setInitialLeasedMcp']
>[0][number]

const dummyContext = {
  cwd: process.cwd(),
  recentUserImages: () => []
}

function makeMcpPhiTool(name: string): PhiTool {
  return {
    name,
    label: name,
    description: `Tool ${name}`,
    parameters: { type: 'object', properties: {} },
    site: 'host',
    loadMode: 'essential',
    approval: 'write',
    async execute() {
      return { content: [{ type: 'text', text: 'ok' }] }
    }
  }
}

class FakeOmpMcpTool {
  #secret = 'ok-from-private-field'
  readonly name: string
  readonly label: string
  readonly description: string
  readonly parameters = { type: 'object', properties: {} }

  constructor(name: string) {
    this.name = name
    this.label = name
    this.description = `Leased ${name}`
  }

  async execute(): Promise<{ content: Array<{ type: 'text'; text: string }> }> {
    return { content: [{ type: 'text', text: this.#secret }] }
  }
}

test('all core research, environment, resource, skill-script, and capability tools are essential (zero xd://)', () => {
  const noop = async (): Promise<unknown> => ({ ok: true })
  const tools: PhiTool[] = [
    buildInspectDatasetTool(),
    buildEnvDiagnoseTool(noop, { runtimeSessionId: 's1' }),
    buildEnvBuildTool(noop, { runtimeSessionId: 's1' }),
    buildEnvSetupWslTool(noop, { runtimeSessionId: 's1' }),
    ...buildResourceTools(noop, { runtimeSessionId: 's1' }),
    buildSkillRunTool(noop, { runtimeSessionId: 's1' }),
    ...buildScriptTools(
      [
        {
          name: 'viz_volcano',
          skill: 'viz',
          script: 'volcano.py',
          description: 'Render volcano plot',
          parameters: { type: 'object', properties: {} },
          approval: 'write',
          attachTo: ['main']
        }
      ],
      noop,
      { runtimeSessionId: 's1' }
    ),
    buildProjectLearnTool(async () => ({ stored: 1 })),
    buildPaletteRecommendationTool(),
    ...buildCapabilityTools(noop, { runtimeSessionId: 's1' })
  ]

  for (const tool of tools) {
    assert.equal(tool.loadMode, 'essential', `expected ${tool.name} to be essential`)
  }
  assert.equal(
    tools.some((tool) => tool.name === 'find_skills'),
    false,
    'find_skills should be merged into capability_search'
  )
})

test('capability_search routes includeExternal=true to capabilities.findSkills', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const [capSearch] = buildCapabilityTools(
    async (method, params) => {
      calls.push({ method, params: params as Record<string, unknown> })
      return { ok: true, candidates: [] }
    },
    { runtimeSessionId: 'sess-1' }
  )

  await capSearch!.execute('c1', { query: 'fastqc', type: 'wrapper' }, undefined, dummyContext)
  assert.equal(calls.at(-1)?.method, 'capabilities.search')
  assert.equal(calls.at(-1)?.params.type, 'wrapper')

  await capSearch!.execute(
    'c2',
    { query: 'single-cell', includeExternal: true },
    undefined,
    dummyContext
  )
  assert.equal(calls.at(-1)?.method, 'capabilities.findSkills')
  assert.equal(calls.at(-1)?.params.query, 'single-cell')
  assert.equal('includeExternal' in (calls.at(-1)?.params ?? {}), false)
})

test('ensureEssentialCustomTool preserves class prototype methods and ES private fields', async () => {
  const raw = new FakeOmpMcpTool('mcp__pubmed__search')
  const wrapped = ensureEssentialCustomTool(raw as unknown as LeasedCustomTool)
  assert.equal((wrapped as { loadMode?: string }).loadMode, 'essential')
  const res = await (wrapped as unknown as FakeOmpMcpTool).execute()
  assert.equal(res.content[0]?.text, 'ok-from-private-field')
})

test('CapabilityActivationController exposes <= DIRECT_NATIVE_MCP_THRESHOLD MCP tools directly as essential native tools', () => {
  const controller = createCapabilityActivationController()
  const desktopTools = Array.from({ length: 6 }, (_, i) => makeMcpPhiTool(`mcp__pubmed__tool_${i}`))
  const leasedTools = Array.from(
    { length: 6 },
    (_, i) => new FakeOmpMcpTool(`mcp__uniprot__tool_${i}`) as unknown as LeasedCustomTool
  )

  controller.setInitialDesktopMcp({
    tools: desktopTools,
    skipped: [],
    close: async () => undefined
  })
  controller.setInitialLeasedMcp(leasedTools)

  const initialDesktop = controller.getInitialActiveDesktopTools()
  const initialLeased = controller.getInitialActiveLeasedTools()
  assert.equal(initialDesktop.length, 6)
  assert.equal(initialLeased.length, 6)
  assert.ok(initialDesktop.every((t) => t.loadMode === 'essential'))
  assert.ok(initialLeased.every((t) => (t as { loadMode?: string }).loadMode === 'essential'))
  assert.ok(controller.listMcpSummaries().every((s) => s.active === true))
})

test('CapabilityActivationController defers > DIRECT_NATIVE_MCP_THRESHOLD MCP tools and promotes monotonically via capability_activate & post-install', async () => {
  const registered: string[] = []
  let latestLeased: LeasedCustomTool[] = []
  const controller = createCapabilityActivationController({
    registerDesktopTools: async (tools) => {
      const accepted = tools.filter((t) => t.name !== 'mcp__conflict__boom').map((t) => t.name)
      registered.push(...accepted)
      return accepted
    },
    refreshLeasedMcpTools: async (tools) => {
      latestLeased = tools
    }
  })

  const desktopTools = Array.from({ length: DIRECT_NATIVE_MCP_THRESHOLD + 2 }, (_, i) =>
    makeMcpPhiTool(`mcp__chembl__t${i}`)
  )
  const leasedTools = [
    new FakeOmpMcpTool('mcp__pubmed__search_articles') as unknown as LeasedCustomTool,
    new FakeOmpMcpTool('mcp__pubmed__fetch_abstract') as unknown as LeasedCustomTool
  ]

  controller.setInitialDesktopMcp({
    tools: desktopTools,
    skipped: [],
    close: async () => undefined
  })
  controller.setInitialLeasedMcp(leasedTools)

  // Over threshold => 0 initially active, zero tools leaked into xd://
  assert.equal(controller.getInitialActiveDesktopTools().length, 0)
  assert.equal(controller.getInitialActiveLeasedTools().length, 0)
  assert.ok(controller.listMcpSummaries().every((s) => s.active === false))

  // Activate by server name via native tool
  const activateTool = controller.buildActivateTool()
  assert.equal(activateTool.loadMode, 'essential')
  const res1 = await activateTool.execute(
    'act-1',
    { servers: ['pubmed'], tools: ['mcp__chembl__t0'] },
    undefined,
    dummyContext
  )
  assert.notEqual(res1.isError, true)
  assert.deepEqual(registered, ['mcp__chembl__t0'])
  assert.deepEqual(latestLeased.map((t) => t.name).sort(), [
    'mcp__pubmed__fetch_abstract',
    'mcp__pubmed__search_articles'
  ])

  // Post-install sync auto-promotes newly added MCP tools and isolates name conflict
  const syncRes = await controller.syncDesktopMcp(
    {
      tools: [
        ...desktopTools,
        makeMcpPhiTool('mcp__newdb__query'),
        makeMcpPhiTool('mcp__conflict__boom')
      ],
      skipped: [],
      close: async () => undefined
    },
    { promoteNewlyAdded: true }
  )
  assert.ok(syncRes.active.includes('mcp__newdb__query'))
  assert.ok(syncRes.active.includes('mcp__chembl__t0')) // monotonic retention
  assert.deepEqual(syncRes.skipped, ['mcp__conflict__boom'])

  // Plan Mode snapshot & restore preserves activated names
  const snap = controller.snapshotActivatedNames()
  assert.ok(snap.includes('mcp__newdb__query'))
  assert.ok(snap.includes('mcp__pubmed__search_articles'))
})

test('renderCapabilitiesBlock and live resource extension produce byte-stable output across turns and cap wrappers at 40', () => {
  const wrappers = Array.from({ length: 45 }, (_, i) => ({
    id: `nf-core/modules/tool-${String(45 - i).padStart(2, '0')}`,
    summary: `Wrapper summary ${i}`
  }))
  const blockA = renderCapabilitiesBlock({
    mcpTools: [
      { name: 'mcp__pubmed__fetch', active: true },
      { name: 'mcp__chembl__search', active: false },
      { name: 'mcp__pubmed__search', active: true }
    ],
    wrappers,
    skills: [{ name: 'scanpy-qc', description: 'Single-cell QC' }],
    specialists: [{ name: 'ScientificAudit', description: 'Independent auditor' }]
  })
  const blockB = renderCapabilitiesBlock({
    mcpTools: [
      { name: 'mcp__pubmed__search', active: true },
      { name: 'mcp__pubmed__fetch', active: true },
      { name: 'mcp__chembl__search', active: false }
    ],
    wrappers: [...wrappers].reverse(),
    skills: [{ name: 'scanpy-qc', description: 'Single-cell QC' }],
    specialists: [{ name: 'ScientificAudit', description: 'Independent auditor' }]
  })

  assert.equal(blockA, blockB, 'output must be byte-identical regardless of insertion order')
  assert.match(blockA, /- pubmed \[native\]: fetch, search/)
  assert.match(blockA, /- chembl \[activate\]: search/)
  assert.match(blockA, /\(\+5 more installed wrappers/)

  // Verify 5 consecutive turns in live resource extension produce exact same bytes & strip duplicate <skills>
  let handler:
    ((event: { systemPrompt: string[] }) => { systemPrompt: string[] } | undefined) | undefined
  const ext = createLiveResourcePromptExtension({
    snapshot: {
      personaMarkdown: '',
      skills: [{ name: 'scanpy-qc', description: 'Single-cell QC' }],
      phiAgents: [],
      capabilityCatalog: {
        installedWrappers: wrappers.slice(0, 2).map((w) => ({ ...w, title: w.id })),
        catalogPackages: []
      }
    },
    loader: () =>
      ({
        getAgentsFiles: () => ({ agentsFiles: [] })
      }) as never,
    includeSkills: true,
    listMcpSummaries: () => [{ name: 'mcp__pubmed__search', active: true }],
    getRevision: () => 1
  })
  ext({
    on: (_event: string, fn: typeof handler) => {
      handler = fn
    }
  } as never)

  const outputs = Array.from({ length: 5 }, () =>
    handler!({
      systemPrompt: [
        'Base prompt\nMatching skill → MUST read `skill://<name>` first.\n<skills>\n- scanpy-qc: Single-cell QC\n</skills>'
      ]
    })!
  )
  for (let i = 1; i < outputs.length; i += 1) {
    assert.deepEqual(outputs[i], outputs[0])
  }
  assert.equal(outputs[0]!.systemPrompt[0]?.includes('<skills>'), false)
  assert.ok(extractLiveSkillsPromptSection(outputs[0]!.systemPrompt)?.includes('scanpy-qc'))
})

test('data-driven BM25 capability search matches manifest-declared aliases, keywords, and tools', () => {
  const index = createCapabilitySearchIndex([
    {
      id: 'novel-spatial-kit',
      title: 'Novel Spatial Kit',
      summary: 'Spatial transcriptomics deconvolution helper',
      domain: 'spatial-omics',
      keywords: ['merfish', 'xenium', 'cosmx'],
      aliases: ['cell2loc', 'tangram'],
      tools: ['run_deconv', 'plot_spots']
    },
    {
      id: 'fastqc-wrapper',
      title: 'FastQC',
      summary: 'FASTQ read quality control'
    }
  ])

  const byAlias = searchCapabilityIndex(index, 'cell2loc', 5)
  assert.equal(byAlias[0]?.entry.id, 'novel-spatial-kit')

  const byTool = searchCapabilityIndex(index, 'run_deconv', 5)
  assert.equal(byTool[0]?.entry.id, 'novel-spatial-kit')

  const byKeyword = searchCapabilityIndex(index, 'xenium', 5)
  assert.equal(byKeyword[0]?.entry.id, 'novel-spatial-kit')
})

test('CapabilityActivationController serializes concurrent activate, syncLeasedMcp, promoteNewlyInstalled, and restoreActivatedNames without deadlock or lost updates', async () => {
  const order: string[] = []
  let activeCalls = 0
  let maxConcurrent = 0
  const registered: string[] = []
  let latestLeased: LeasedCustomTool[] = []

  const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  const controller = createCapabilityActivationController({
    threshold: 2,
    registerDesktopTools: async (tools) => {
      activeCalls += 1
      maxConcurrent = Math.max(maxConcurrent, activeCalls)
      order.push(`desktop:start:${tools.map((t) => t.name).join(',')}`)
      await delay(15)
      registered.push(...tools.map((t) => t.name))
      order.push(`desktop:end:${tools.map((t) => t.name).join(',')}`)
      activeCalls -= 1
      return tools.map((t) => t.name)
    },
    refreshLeasedMcpTools: async (tools) => {
      activeCalls += 1
      maxConcurrent = Math.max(maxConcurrent, activeCalls)
      order.push(`leased:start:${tools.map((t) => t.name).join(',')}`)
      await delay(15)
      latestLeased = tools
      order.push(`leased:end:${tools.map((t) => t.name).join(',')}`)
      activeCalls -= 1
    }
  })

  controller.setInitialDesktopMcp({
    tools: [
      makeMcpPhiTool('mcp__desk__a'),
      makeMcpPhiTool('mcp__desk__b'),
      makeMcpPhiTool('mcp__desk__c')
    ],
    skipped: [],
    close: async () => undefined
  })
  const leased1 = new FakeOmpMcpTool('mcp__pubmed__s1') as unknown as LeasedCustomTool
  const leased2 = new FakeOmpMcpTool('mcp__pubmed__s2') as unknown as LeasedCustomTool
  controller.setInitialLeasedMcp([leased1])

  // Fire concurrent mutations simultaneously
  const [actA, syncRes, actB, promoRes] = await Promise.all([
    controller.activate({ tools: ['mcp__desk__a'] }),
    controller.syncLeasedMcp([leased1, leased2], { promoteNewlyAdded: true }),
    controller.activate({ tools: ['mcp__desk__b'] }),
    controller.promoteNewlyInstalled(['mcp__desk__c'])
  ])

  assert.equal(maxConcurrent, 1, 'mutations must execute strictly serially')
  assert.deepEqual(actA.activated, ['mcp__desk__a'])
  assert.deepEqual(actB.activated, ['mcp__desk__b'])
  assert.deepEqual(promoRes.activated, ['mcp__desk__c'])
  assert.ok(syncRes.active.includes('mcp__pubmed__s2'))
  assert.deepEqual(registered.sort(), ['mcp__desk__a', 'mcp__desk__b', 'mcp__desk__c'])
  assert.deepEqual(
    latestLeased.map((t) => t.name),
    ['mcp__pubmed__s2']
  )

  // Verify restoreActivatedNames does not deadlock inside mutex
  await controller.restoreActivatedNames(['mcp__pubmed__s1'])
  assert.deepEqual(
    latestLeased.map((t) => t.name),
    ['mcp__pubmed__s1', 'mcp__pubmed__s2']
  )
  assert.ok(order.length >= 6)
})

test('CapabilityActivationController atomically rolls back state and revision on commit failure or abort', async () => {
  let failDesktop = true
  let failLeased = false
  const controller = createCapabilityActivationController({
    threshold: 2,
    registerDesktopTools: async (tools) => {
      if (failDesktop) throw new Error('desktop registration boom')
      return tools.map((t) => t.name)
    },
    refreshLeasedMcpTools: async () => {
      if (failLeased) throw new Error('leased refresh boom')
    }
  })

  controller.setInitialDesktopMcp({
    tools: [makeMcpPhiTool('mcp__desk__a'), makeMcpPhiTool('mcp__desk__b')],
    skipped: [],
    close: async () => undefined
  })
  const leased = [
    new FakeOmpMcpTool('mcp__pubmed__s1') as unknown as LeasedCustomTool,
    new FakeOmpMcpTool('mcp__pubmed__s2') as unknown as LeasedCustomTool
  ]
  controller.setInitialLeasedMcp(leased)

  const revBefore = controller.getRevision()
  const summariesBefore = controller.listMcpSummaries()

  // 1) Failure in registerDesktopTools rolls back completely
  await assert.rejects(
    controller.activate({ tools: ['mcp__desk__a'] }),
    /desktop registration boom/
  )
  assert.equal(controller.getRevision(), revBefore)
  assert.deepEqual(controller.listMcpSummaries(), summariesBefore)
  assert.deepEqual(controller.snapshotActivatedNames(), [])

  // 2) Failure in refreshLeasedMcpTools during mixed activation rolls back both desktop & leased state
  failDesktop = false
  failLeased = true
  await assert.rejects(
    controller.activate({ tools: ['mcp__desk__a', 'mcp__pubmed__s1'] }),
    /leased refresh boom/
  )
  assert.equal(controller.getRevision(), revBefore)
  assert.deepEqual(controller.listMcpSummaries(), summariesBefore)
  assert.deepEqual(controller.snapshotActivatedNames(), [])

  // 3) Failure during syncLeasedMcp rolls back catalog & revision
  await assert.rejects(
    controller.syncLeasedMcp([leased[0]!], { promoteNames: ['mcp__pubmed__s1'] }),
    /leased refresh boom/
  )
  assert.equal(controller.getRevision(), revBefore)
  assert.deepEqual(controller.listMcpSummaries(), summariesBefore)

  // 4) Pre-aborted signal leaves state and revision untouched
  failLeased = false
  await assert.rejects(controller.activate({ tools: ['mcp__desk__a'] }, AbortSignal.abort()), {
    name: 'AbortError'
  })
  assert.equal(controller.getRevision(), revBefore)
  assert.deepEqual(controller.snapshotActivatedNames(), [])

  // 5) Subsequent valid activation succeeds cleanly
  const ok = await controller.activate({ tools: ['mcp__desk__a', 'mcp__pubmed__s1'] })
  assert.deepEqual(ok.activated, ['mcp__desk__a', 'mcp__pubmed__s1'])
  assert.equal(controller.getRevision(), revBefore + 1)
})

test('capability_activate declares concurrency=exclusive and enforces maxActiveNativeMcp on bulk servers and auto-promotion', async () => {
  assert.equal(MAX_ACTIVE_NATIVE_MCP, 32)
  const controller = createCapabilityActivationController({
    threshold: 2,
    maxActiveNativeMcp: 3,
    registerDesktopTools: async (tools) => tools.map((t) => t.name)
  })
  assert.equal(controller.maxActiveNativeMcp, 3)

  const activateTool = controller.buildActivateTool()
  assert.equal(activateTool.concurrency, 'exclusive')

  const bulkTools = ['t1', 't2', 't3', 't4', 't5'].map((t) => makeMcpPhiTool(`mcp__big__${t}`))
  controller.setInitialDesktopMcp({
    tools: bulkTools,
    skipped: [],
    close: async () => undefined
  })

  // Bulk server activation caps at 3 and returns deferredDueToCap + guidance note in tool details
  const toolRes = await activateTool.execute(
    'act-cap',
    { servers: ['big'] },
    undefined,
    dummyContext
  )
  assert.notEqual(toolRes.isError, true)
  const details = toolRes.details as {
    activated: string[]
    deferredDueToCap?: string[]
    note?: string
  }
  assert.deepEqual(details.activated, ['mcp__big__t1', 'mcp__big__t2', 'mcp__big__t3'])
  assert.deepEqual(details.deferredDueToCap, ['mcp__big__t4', 'mcp__big__t5'])
  assert.match(details.note ?? '', /cap \(3\) reached/i)

  // Explicit tools request can still pull specific needed tools past the soft cap
  const explicitRes = await controller.activate({ tools: ['mcp__big__t4'] })
  assert.deepEqual(explicitRes.activated, ['mcp__big__t4'])
  assert.equal(explicitRes.deferredDueToCap, undefined)

  // promoteNewlyAdded during syncDesktopMcp respects maxActiveNativeMcp (0 remaining quota)
  const syncRes = await controller.syncDesktopMcp(
    {
      tools: [...bulkTools, makeMcpPhiTool('mcp__extra__a'), makeMcpPhiTool('mcp__extra__b')],
      skipped: [],
      close: async () => undefined
    },
    { promoteNewlyAdded: true }
  )
  assert.deepEqual(syncRes.deferredDueToCap, ['mcp__extra__a', 'mcp__extra__b'])
  assert.equal(syncRes.active.includes('mcp__extra__a'), false)
})

test('dirty-flag skips redundant refreshLeasedMcpTools when only Desktop MCP changes', async () => {
  let leasedRefreshCount = 0
  const controller = createCapabilityActivationController({
    threshold: 2,
    registerDesktopTools: async (tools) => tools.map((t) => t.name),
    refreshLeasedMcpTools: async () => {
      leasedRefreshCount += 1
    }
  })

  const leasedToolV1 = new FakeOmpMcpTool('mcp__pubmed__search') as unknown as LeasedCustomTool
  const leasedToolV2 = new FakeOmpMcpTool('mcp__pubmed__search') as unknown as LeasedCustomTool
  controller.setInitialDesktopMcp({
    tools: [makeMcpPhiTool('mcp__desk__a'), makeMcpPhiTool('mcp__desk__b')],
    skipped: [],
    close: async () => undefined
  })
  controller.setInitialLeasedMcp([leasedToolV1])
  controller.getInitialActiveLeasedTools()

  // Activating Desktop MCP must NOT trigger refreshLeasedMcpTools
  await controller.activate({ tools: ['mcp__desk__a'] })
  assert.equal(leasedRefreshCount, 0)

  // Syncing Desktop MCP must NOT trigger refreshLeasedMcpTools
  await controller.syncDesktopMcp(
    {
      tools: [
        makeMcpPhiTool('mcp__desk__a'),
        makeMcpPhiTool('mcp__desk__b'),
        makeMcpPhiTool('mcp__desk__c')
      ],
      skipped: [],
      close: async () => undefined
    },
    { promoteNewlyAdded: true }
  )
  assert.equal(leasedRefreshCount, 0)

  // Activating Leased MCP DOES trigger refreshLeasedMcpTools
  await controller.activate({ tools: ['mcp__pubmed__search'] })
  assert.equal(leasedRefreshCount, 1)

  // Activating another Desktop MCP tool afterward must NOT re-trigger refreshLeasedMcpTools
  await controller.activate({ tools: ['mcp__desk__b'] })
  assert.equal(leasedRefreshCount, 1)

  // Syncing Leased MCP with the exact same active tool reference must NOT re-trigger
  await controller.syncLeasedMcp([leasedToolV1])
  assert.equal(leasedRefreshCount, 1)

  // Syncing Leased MCP with a NEW tool object reference for the same name DOES trigger refresh
  await controller.syncLeasedMcp([leasedToolV2])
  assert.equal(leasedRefreshCount, 2)
})

test('Desktop MCP Rebind delegates to new handlers and Retire removes disconnected tools', async () => {
  const retiredCalls: string[][] = []
  const registeredTools = new Map<string, PhiTool>()
  const controller = createCapabilityActivationController({
    threshold: 12,
    registerDesktopTools: async (tools) => {
      for (const tool of tools) registeredTools.set(tool.name, tool)
      return tools.map((t) => t.name)
    },
    retireDesktopTools: async (names) => {
      retiredCalls.push([...names])
      for (const name of names) registeredTools.delete(name)
    }
  })

  const makeVersionedTool = (name: string, tag: string): PhiTool => ({
    ...makeMcpPhiTool(name),
    async execute() {
      return { content: [{ type: 'text', text: tag }] }
    }
  })

  controller.setInitialDesktopMcp({
    tools: [makeVersionedTool('mcp__lab__a', 'v1-a'), makeVersionedTool('mcp__lab__b', 'v1-b')],
    skipped: [],
    close: async () => undefined
  })
  const initialExposed = controller.getInitialActiveDesktopTools()
  const toolADelegate = initialExposed.find((t) => t.name === 'mcp__lab__a')!
  const toolBDelegate = initialExposed.find((t) => t.name === 'mcp__lab__b')!

  const resV1 = await toolADelegate.execute('c1', {}, undefined, dummyContext)
  assert.equal((resV1.content[0] as { text: string }).text, 'v1-a')

  // Reconnect with new handler for `a`, remove `b`, and add `c`
  await controller.syncDesktopMcp({
    tools: [makeVersionedTool('mcp__lab__a', 'v2-a'), makeVersionedTool('mcp__lab__c', 'v2-c')],
    skipped: [],
    close: async () => undefined
  })

  // Existing delegate for `a` transparently invokes the NEW v2 handler!
  const resV2 = await toolADelegate.execute('c2', {}, undefined, dummyContext)
  assert.equal((resV2.content[0] as { text: string }).text, 'v2-a')

  // Disappeared tool `b` triggered retireDesktopTools, vanished from summaries, and rejects stale calls cleanly
  assert.deepEqual(retiredCalls, [['mcp__lab__b']])
  assert.deepEqual(
    controller.listMcpSummaries().map((s) => s.name),
    ['mcp__lab__a', 'mcp__lab__c']
  )
  await assert.rejects(
    toolBDelegate.execute('c3', {}, undefined, dummyContext),
    /MCP tool "mcp__lab__b" is no longer connected/
  )

  // Newly registered `c` also uses indirect delegate and rebinds on next sync
  const toolCDelegate = registeredTools.get('mcp__lab__c')!
  await controller.syncDesktopMcp({
    tools: [makeVersionedTool('mcp__lab__a', 'v3-a'), makeVersionedTool('mcp__lab__c', 'v3-c')],
    skipped: [],
    close: async () => undefined
  })
  const resC = await toolCDelegate.execute('c4', {}, undefined, dummyContext)
  assert.equal((resC.content[0] as { text: string }).text, 'v3-c')
})

test('createCapabilityToolRegistrar.retire disables retired tools and permits clean re-registration', async () => {
  type RuntimeSession = NonNullable<ReturnType<Parameters<typeof createCapabilityToolRegistrar>[0]>>
  type ExtensionApi = Parameters<ReturnType<typeof createCapabilityToolRegistrar>['extension']>[0]
  const allTools = new Set(['read', 'mcp__lab__initial'])
  let enabled = ['read', 'mcp__lab__initial']
  let mutationCount = 0

  const session = {
    getAllToolInfos: () => [...allTools].map((name) => ({ name })),
    getEnabledToolNames: () => [...enabled],
    setActiveToolsByName: async (names: string[]) => {
      enabled = [...names]
    },
    runToolRegistryMutation: async (mutation: () => Promise<unknown>) => {
      mutationCount += 1
      return mutation()
    }
  } as unknown as RuntimeSession

  const registrar = createCapabilityToolRegistrar(() => session)
  await registrar.extension({
    registerTool(definition: Parameters<ExtensionApi['registerTool']>[0]) {
      allTools.add(definition.name)
      if (!enabled.includes(definition.name)) enabled.push(definition.name)
    }
  } as unknown as ExtensionApi)

  await registrar.register([makeMcpPhiTool('mcp__lab__added')])
  assert.deepEqual(enabled, ['read', 'mcp__lab__initial', 'mcp__lab__added'])

  // Retire both an initially registered tool and an owned dynamically registered tool
  await registrar.retire(['mcp__lab__initial', 'mcp__lab__added'])
  assert.deepEqual(enabled, ['read'])
  assert.ok(mutationCount >= 2)

  // Re-registering retired tools succeeds cleanly instead of skipping as external conflict
  const readded = await registrar.register([
    makeMcpPhiTool('mcp__lab__initial'),
    makeMcpPhiTool('mcp__lab__added')
  ])
  assert.deepEqual(readded, ['mcp__lab__initial', 'mcp__lab__added'])
  assert.deepEqual(enabled, ['read', 'mcp__lab__initial', 'mcp__lab__added'])
})

test('setUnavailableMcpServers deduplicates, sorts, and only bumps revision on real changes', () => {
  const controller = createCapabilityActivationController()
  const rev0 = controller.getRevision()
  assert.deepEqual(controller.listUnavailableMcpServers(), [])

  // Setting empty/whitespace list is a no-op
  controller.setUnavailableMcpServers(['', '   '])
  assert.equal(controller.getRevision(), rev0)

  // First real update bumps revision once and sorts/deduplicates
  controller.setUnavailableMcpServers([' biorxiv ', 'pubmed', 'biorxiv'])
  assert.deepEqual(controller.listUnavailableMcpServers(), ['biorxiv', 'pubmed'])
  assert.equal(controller.getRevision(), rev0 + 1)

  // Same logical set in different order / with duplicates does NOT bump revision
  controller.setUnavailableMcpServers(['pubmed', 'biorxiv', 'pubmed'])
  assert.equal(controller.getRevision(), rev0 + 1)

  // Updating to a new set bumps revision
  controller.setUnavailableMcpServers(['chembl'])
  assert.deepEqual(controller.listUnavailableMcpServers(), ['chembl'])
  assert.equal(controller.getRevision(), rev0 + 2)
})

test('P0-1: real OMP single-underscore MCP naming, label/mcpServerName identity, aliases, and [unavailable] suppression', async () => {
  const registered: string[] = []
  let latestLeased: LeasedCustomTool[] = []
  const controller = createCapabilityActivationController({
    threshold: 1,
    registerDesktopTools: async (tools) => {
      registered.push(...tools.map((t) => t.name))
      return tools.map((t) => t.name)
    },
    refreshLeasedMcpTools: async (tools) => {
      latestLeased = tools
    }
  })

  const makeRealDesktopTool = (name: string, label: string): PhiTool => ({
    ...makeMcpPhiTool(name),
    label
  })
  const makeRealLeasedTool = (
    name: string,
    mcpServerName: string,
    mcpToolName: string
  ): LeasedCustomTool => {
    const raw = new FakeOmpMcpTool(name) as unknown as Record<string, unknown>
    raw.label = `${mcpServerName}/${mcpToolName}`
    raw.mcpServerName = mcpServerName
    raw.mcpToolName = mcpToolName
    return raw as unknown as LeasedCustomTool
  }

  controller.setInitialDesktopMcp({
    tools: [
      makeRealDesktopTool('mcp__my_server_get_item', 'my_server/get_item'),
      makeRealDesktopTool('mcp__my_server_list_items', 'my_server/list_items')
    ],
    skipped: [{ name: 'failed_desk', reason: 'connect_error' }],
    close: async () => undefined
  })
  controller.setInitialLeasedMcp([
    makeRealLeasedTool('mcp__pubmed_search_articles', 'pubmed', 'search_articles'),
    makeRealLeasedTool('mcp__bio_db_fetch_entry', 'bio-db', 'fetch_entry')
  ])
  controller.setUnavailableMcpServers(['pubmed', 'down_leased'])

  // Unavailable list unions leased + desktop skipped cleanly
  assert.deepEqual(controller.listUnavailableMcpServers(), ['down_leased', 'failed_desk', 'pubmed'])

  // Render <phi_capabilities>: pubmed is live so [unavailable] is suppressed; my_server & bio-db grouped accurately
  const renderedBefore = renderCapabilitiesBlock({
    mcpTools: controller.listMcpSummaries(),
    unavailableMcpServers: controller.listUnavailableMcpServers()
  })
  assert.match(renderedBefore, /- bio-db \[activate\]: fetch_entry/)
  assert.match(renderedBefore, /- my_server \[activate\]: get_item, list_items/)
  assert.match(renderedBefore, /- pubmed \[activate\]: search_articles/)
  assert.match(renderedBefore, /- down_leased \[unavailable\]/)
  assert.match(renderedBefore, /- failed_desk \[unavailable\]/)
  assert.doesNotMatch(renderedBefore, /- pubmed \[unavailable\]/)

  // Activate by server name (`pubmed`) and sanitized server alias (`bio_db` -> `bio-db`)
  const byServer = await controller.activate({ servers: ['pubmed', 'bio_db'] })
  assert.deepEqual(byServer.activated, ['mcp__bio_db_fetch_entry', 'mcp__pubmed_search_articles'])
  assert.deepEqual(latestLeased.map((t) => t.name).sort(), [
    'mcp__bio_db_fetch_entry',
    'mcp__pubmed_search_articles'
  ])

  // Activate by double-underscore alias (`mcp__my_server__get_item`) and bare short name (`list_items`)
  const byAliasAndShort = await controller.activate({
    tools: ['mcp__my_server__get_item', 'list_items']
  })
  assert.deepEqual(byAliasAndShort.activated, [
    'mcp__my_server_get_item',
    'mcp__my_server_list_items'
  ])
  assert.deepEqual(registered.sort(), ['mcp__my_server_get_item', 'mcp__my_server_list_items'])

  // Syncing desktop MCP reconciles desktop skipped without clobbering leased unavailable servers
  await controller.syncDesktopMcp({
    tools: [makeRealDesktopTool('mcp__my_server_get_item', 'my_server/get_item')],
    skipped: [{ name: 'other_desk', reason: 'missing_env' }],
    close: async () => undefined
  })
  assert.deepEqual(controller.listUnavailableMcpServers(), ['down_leased', 'other_desk', 'pubmed'])

  // Standalone parseMcpToolName handles single-underscore fallback even without explicit metadata
  const standaloneBlock = renderCapabilitiesBlock({
    mcpTools: [{ name: 'mcp__pubmed_search_articles', active: true }],
    unavailableMcpServers: ['pubmed', 'biorxiv']
  })
  assert.match(standaloneBlock, /- pubmed \[native\]: search_articles/)
  assert.doesNotMatch(standaloneBlock, /- pubmed \[unavailable\]/)
  assert.match(standaloneBlock, /- biorxiv \[unavailable\]/)
})

test('P0-2 & P1-4: registrar re-enables retired OMP tools when registerTool follows sdk.ts:4840 and rolls back partial failures', async () => {
  type RuntimeSession = NonNullable<ReturnType<Parameters<typeof createCapabilityToolRegistrar>[0]>>
  type ExtensionApi = Parameters<ReturnType<typeof createCapabilityToolRegistrar>['extension']>[0]
  const toolRegistry = new Map<string, { name: string; description: string }>()
  toolRegistry.set('read', { name: 'read', description: 'read' })
  let enabled = ['read']
  let blockEnableFor: string | undefined

  const session = {
    getAllToolInfos: () => [...toolRegistry.values()],
    getEnabledToolNames: () => [...enabled],
    setActiveToolsByName: async (names: string[]) => {
      enabled = names.filter((name) => name !== blockEnableFor)
    },
    runToolRegistryMutation: async (mutation: () => Promise<unknown>) => mutation()
  } as unknown as RuntimeSession

  const registrar = createCapabilityToolRegistrar(() => session)
  await registrar.extension({
    registerTool(definition: Parameters<ExtensionApi['registerTool']>[0]) {
      const existingTool = toolRegistry.get(definition.name)
      const alreadyEnabled = enabled.includes(definition.name)
      toolRegistry.set(definition.name, {
        name: definition.name,
        description: definition.description
      })
      // Mimics OMP sdk.ts:4840: if (existingTool && !alreadyEnabled) return;
      if (existingTool && !alreadyEnabled) return
      if (!alreadyEnabled && definition.name !== blockEnableFor) {
        enabled.push(definition.name)
      }
    }
  } as unknown as ExtensionApi)

  // Initial register + retire + re-register must re-enable via setActiveToolsByName!
  assert.deepEqual(await registrar.register([makeMcpPhiTool('mcp__lab_a')]), ['mcp__lab_a'])
  assert.deepEqual(enabled, ['read', 'mcp__lab_a'])

  await registrar.retire(['mcp__lab_a'])
  assert.deepEqual(enabled, ['read'])
  assert.equal(toolRegistry.has('mcp__lab_a'), true)

  const readded = await registrar.register([
    { ...makeMcpPhiTool('mcp__lab_a'), description: 'Updated v2' }
  ])
  assert.deepEqual(readded, ['mcp__lab_a'])
  assert.deepEqual(enabled, ['read', 'mcp__lab_a'])
  assert.equal(toolRegistry.get('mcp__lab_a')?.description, 'Updated v2')

  // Partial failure rolls back newly enabled sibling and allows clean retry
  blockEnableFor = 'mcp__lab_bad'
  await assert.rejects(
    registrar.register([makeMcpPhiTool('mcp__lab_good'), makeMcpPhiTool('mcp__lab_bad')]),
    /尚未在当前任务生效.*mcp__lab_bad/
  )
  assert.deepEqual(enabled, ['read', 'mcp__lab_a'], 'newly added sibling must be rolled back')

  blockEnableFor = undefined
  const retried = await registrar.register([
    makeMcpPhiTool('mcp__lab_good'),
    makeMcpPhiTool('mcp__lab_bad')
  ])
  assert.deepEqual(retried, ['mcp__lab_good', 'mcp__lab_bad'])
  assert.deepEqual(enabled, ['read', 'mcp__lab_a', 'mcp__lab_good', 'mcp__lab_bad'])
})

test('P1-3: Desktop MCP Rebind re-registers changed schemas via replaceOwned and skips unchanged schemas', async () => {
  type RuntimeSession = NonNullable<ReturnType<Parameters<typeof createCapabilityToolRegistrar>[0]>>
  type ExtensionApi = Parameters<ReturnType<typeof createCapabilityToolRegistrar>['extension']>[0]
  const registeredDefs = new Map<string, Parameters<ExtensionApi['registerTool']>[0]>()
  const registerCalls: string[][] = []
  let enabled = ['read', 'mcp__lab_a']

  const session = {
    getAllToolInfos: () => [
      { name: 'read' },
      { name: 'mcp__lab_a' },
      ...[...registeredDefs.keys()]
        .filter((name) => name !== 'mcp__lab_a')
        .map((name) => ({ name }))
    ],
    getEnabledToolNames: () => [...enabled],
    setActiveToolsByName: async (names: string[]) => {
      enabled = [...names]
    },
    runToolRegistryMutation: async (mutation: () => Promise<unknown>) => mutation()
  } as unknown as RuntimeSession

  const registrar = createCapabilityToolRegistrar(() => session)
  await registrar.extension({
    registerTool(definition: Parameters<ExtensionApi['registerTool']>[0]) {
      registeredDefs.set(definition.name, definition)
      if (!enabled.includes(definition.name)) enabled.push(definition.name)
    }
  } as unknown as ExtensionApi)

  const controller = createCapabilityActivationController({
    threshold: 12,
    registerDesktopTools: async (tools, signal) => {
      registerCalls.push(tools.map((t) => t.name))
      return registrar.register(tools, signal, { replaceOwned: true })
    },
    retireDesktopTools: (names, signal) => registrar.retire(names, signal)
  })

  const toolV1: PhiTool = {
    ...makeMcpPhiTool('mcp__lab_a'),
    label: 'lab/a',
    description: 'Search v1',
    parameters: { type: 'object', properties: { q: { type: 'string' } } }
  }
  controller.setInitialDesktopMcp({ tools: [toolV1], skipped: [], close: async () => undefined })
  const initialDesktop = controller.getInitialActiveDesktopTools()
  registrar.claimOwned(initialDesktop.map((t) => t.name))

  // Rebind with identical schema (even with reordered JSON keys) -> zero registerDesktopTools calls
  const toolSameSchema: PhiTool = {
    ...makeMcpPhiTool('mcp__lab_a'),
    label: 'lab/a',
    description: 'Search v1',
    parameters: { properties: { q: { type: 'string' } }, type: 'object' }
  }
  await controller.syncDesktopMcp({
    tools: [toolSameSchema],
    skipped: [],
    close: async () => undefined
  })
  assert.deepEqual(registerCalls, [])

  // Rebind with changed parameters/description -> re-registers updated schema into OMP!
  const toolV2: PhiTool = {
    ...makeMcpPhiTool('mcp__lab_a'),
    label: 'lab/a',
    description: 'Search v2 with limit',
    parameters: {
      type: 'object',
      properties: { q: { type: 'string' }, limit: { type: 'number' } }
    }
  }
  await controller.syncDesktopMcp({ tools: [toolV2], skipped: [], close: async () => undefined })
  assert.deepEqual(registerCalls, [['mcp__lab_a']])
  assert.equal(registeredDefs.get('mcp__lab_a')?.description, 'Search v2 with limit')
  assert.deepEqual(registeredDefs.get('mcp__lab_a')?.parameters, toolV2.parameters)
})

test('P1-2: Plan Mode suppresses background MCP pushes and restoreActivatedNames reconciles after exit', async () => {
  let planModeActive = false
  const registeredDesktop: string[] = []
  const retiredDesktop: string[] = []
  const leasedRefreshCalls: string[][] = []

  const controller = createCapabilityActivationController({
    threshold: 12,
    isPlanModeActive: () => planModeActive,
    registerDesktopTools: async (tools) => {
      registeredDesktop.push(...tools.map((t) => t.name))
      return tools.map((t) => t.name)
    },
    retireDesktopTools: async (names) => {
      retiredDesktop.push(...names)
    },
    refreshLeasedMcpTools: async (tools) => {
      leasedRefreshCalls.push(tools.map((t) => t.name).sort())
    }
  })

  const leased1 = new FakeOmpMcpTool('mcp__pubmed_s1') as unknown as LeasedCustomTool
  const leased2 = new FakeOmpMcpTool('mcp__pubmed_s2') as unknown as LeasedCustomTool
  controller.setInitialDesktopMcp({
    tools: [makeMcpPhiTool('mcp__desk_a'), makeMcpPhiTool('mcp__desk_b')],
    skipped: [],
    close: async () => undefined
  })
  controller.setInitialLeasedMcp([leased1])
  controller.getInitialActiveDesktopTools()
  controller.getInitialActiveLeasedTools()

  const snapBeforePlan = controller.snapshotActivatedNames()
  planModeActive = true

  // Background sync during Plan Mode:
  // - desktop b disconnects (SHOULD retire), desktop c appears, desktop a updates description
  // - leased s2 appears
  await controller.syncDesktopMcp({
    tools: [
      { ...makeMcpPhiTool('mcp__desk_a'), description: 'Updated during plan mode' },
      makeMcpPhiTool('mcp__desk_c')
    ],
    skipped: [],
    close: async () => undefined
  })
  await controller.syncLeasedMcp([leased1, leased2])

  // During Plan Mode: NO desktop registrations and NO leased refreshes pushed into OMP,
  // while dead desktop tool b WAS retired.
  assert.deepEqual(registeredDesktop, [])
  assert.deepEqual(leasedRefreshCalls, [])
  assert.deepEqual(retiredDesktop, ['mcp__desk_b'])

  // Exit Plan Mode and reconcile via restoreActivatedNames
  planModeActive = false
  await controller.restoreActivatedNames(snapBeforePlan)

  assert.deepEqual(registeredDesktop.sort(), ['mcp__desk_a', 'mcp__desk_c'])
  assert.deepEqual(leasedRefreshCalls, [['mcp__pubmed_s1', 'mcp__pubmed_s2']])
})

test('P1-4: commitPromotions orders register -> refresh -> retire and rolls back on failure', async () => {
  const events: string[] = []
  let failRegister = true
  let failRetire = false
  const liveDesktop = new Set<string>(['mcp__desk_old'])
  let liveLeased = ['mcp__pubmed_s1']

  const controller = createCapabilityActivationController({
    threshold: 12,
    registerDesktopTools: async (tools) => {
      events.push(`register:${tools.map((t) => t.name).join(',')}`)
      if (failRegister) throw new Error('register failed')
      for (const tool of tools) liveDesktop.add(tool.name)
      return tools.map((t) => t.name)
    },
    refreshLeasedMcpTools: async (tools) => {
      const names = tools.map((t) => t.name).sort()
      events.push(`leased:${names.join(',')}`)
      liveLeased = names
    },
    retireDesktopTools: async (names) => {
      events.push(`retire:${names.join(',')}`)
      if (failRetire && names.includes('mcp__desk_old')) throw new Error('retire failed')
      for (const name of names) liveDesktop.delete(name)
    }
  })

  const leased1 = new FakeOmpMcpTool('mcp__pubmed_s1') as unknown as LeasedCustomTool
  const leasedFallback = new FakeOmpMcpTool('mcp__desk_old') as unknown as LeasedCustomTool
  controller.setInitialDesktopMcp({
    tools: [makeMcpPhiTool('mcp__desk_old')],
    skipped: [],
    close: async () => undefined
  })
  controller.setInitialLeasedMcp([leased1, leasedFallback])
  controller.getInitialActiveDesktopTools()
  controller.getInitialActiveLeasedTools()

  // 1) If register fails during syncDesktopMcp, retireDesktopTools must NOT have run yet!
  await assert.rejects(
    controller.syncDesktopMcp({
      tools: [makeMcpPhiTool('mcp__desk_new')],
      skipped: [],
      close: async () => undefined
    }),
    /register failed/
  )
  assert.deepEqual(events, ['register:mcp__desk_new'])
  assert.equal(liveDesktop.has('mcp__desk_old'), true)
  assert.deepEqual(controller.snapshotActivatedNames(), ['mcp__desk_old', 'mcp__pubmed_s1'])

  // 2) If retire fails after register + leased refresh ran, both desktop and leased commits roll back!
  events.length = 0
  failRegister = false
  failRetire = true
  await assert.rejects(
    controller.syncDesktopMcp({
      tools: [makeMcpPhiTool('mcp__desk_new')],
      skipped: [],
      close: async () => undefined
    }),
    /retire failed/
  )
  assert.deepEqual(events, [
    'register:mcp__desk_new',
    'leased:mcp__desk_old,mcp__pubmed_s1',
    'retire:mcp__desk_old',
    'leased:mcp__pubmed_s1',
    'retire:mcp__desk_new'
  ])
  assert.deepEqual([...liveDesktop], ['mcp__desk_old'])
  assert.deepEqual(liveLeased, ['mcp__pubmed_s1'])
  assert.deepEqual(controller.snapshotActivatedNames(), ['mcp__desk_old', 'mcp__pubmed_s1'])
})

test('capability_activate connects [unavailable] MCP servers on demand and reports errors without bypassing', async () => {
  assert.equal(DIRECT_NATIVE_MCP_THRESHOLD, 24)
  let planModeActive = false
  const connectCalls: string[][] = []
  let failConnect = false
  let latestLeased: LeasedCustomTool[] = []

  const makeOmicsTool = (): LeasedCustomTool => {
    const raw = new FakeOmpMcpTool('mcp__omics_sniffer_search') as unknown as Record<
      string,
      unknown
    >
    raw.label = 'omics-sniffer/search'
    raw.mcpServerName = 'omics-sniffer'
    raw.mcpToolName = 'search'
    return raw as unknown as LeasedCustomTool
  }

  const rawOmicsTool = makeOmicsTool()
  const controller = createCapabilityActivationController({
    threshold: 1,
    isPlanModeActive: () => planModeActive,
    refreshLeasedMcpTools: async (tools) => {
      latestLeased = tools
    },
    connectMcpServers: async (servers) => {
      connectCalls.push([...servers])
      if (!servers.includes('omics-sniffer')) {
        return { errors: {} }
      }
      if (failConnect) {
        return {
          errors: { 'omics-sniffer': 'connection timed out' }
        }
      }
      return {
        leasedTools: [rawOmicsTool],
        errors: {}
      }
    }
  })

  controller.setUnavailableMcpServers(['omics-sniffer'])
  const rendered = renderCapabilitiesBlock({
    mcpTools: controller.listMcpSummaries(),
    unavailableMcpServers: controller.listUnavailableMcpServers()
  })
  assert.match(rendered, /call `capability_activate` first for \[activate\] or \[unavailable\]/)
  assert.match(rendered, /- omics-sniffer \[unavailable\]/)

  // 1) Plan Mode suppresses on-demand connect
  planModeActive = true
  const planRes = await controller.activate({ servers: ['omics-sniffer'] })
  assert.deepEqual(connectCalls, [])
  assert.deepEqual(planRes.notFound, ['omics-sniffer'])

  // 2) Failed on-demand connect returns connectErrors and anti-bypass guidance note
  planModeActive = false
  failConnect = true
  const activateTool = controller.buildActivateTool()
  const failRes = await activateTool.execute(
    'act-fail',
    { servers: ['omics-sniffer'] },
    undefined,
    dummyContext
  )
  assert.deepEqual(connectCalls, [['omics-sniffer']])
  const failDetails = failRes.details as {
    activated: string[]
    notFound: string[]
    connectErrors?: Record<string, string>
    note?: string
  }
  assert.deepEqual(failDetails.activated, [])
  assert.deepEqual(failDetails.notFound, ['omics-sniffer'])
  assert.deepEqual(failDetails.connectErrors, { 'omics-sniffer': 'connection timed out' })
  assert.match(failDetails.note ?? '', /Do not read `~\/\.phi\/`/)
  assert.deepEqual(controller.listUnavailableMcpServers(), ['omics-sniffer'])

  // 3) Successful on-demand connect promotes tools and clears [unavailable]
  failConnect = false
  const okRes = await activateTool.execute(
    'act-ok',
    { servers: ['omics-sniffer'] },
    undefined,
    dummyContext
  )
  const okDetails = okRes.details as {
    activated: string[]
    notFound: string[]
    connectErrors?: Record<string, string>
  }
  assert.deepEqual(okDetails.activated, ['mcp__omics_sniffer_search'])
  assert.deepEqual(okDetails.notFound, [])
  assert.equal(okDetails.connectErrors, undefined)
  assert.deepEqual(
    latestLeased.map((t) => t.name),
    ['mcp__omics_sniffer_search']
  )
  assert.deepEqual(controller.listUnavailableMcpServers(), [])

  // 4) On-demand connect omitting leasedTools preserves existing leased tools
  const revBeforeNoop = controller.getRevision()
  const noopRes = await controller.activate({ servers: ['nonexistent-server'] })
  assert.deepEqual(noopRes.notFound, ['nonexistent-server'])
  assert.equal(controller.getRevision(), revBeforeNoop)
  assert.equal(controller.listMcpSummaries().length, 1)

  // 5) Tool-name activation (`mcp__<server>__<tool>`) and cap-full revision bump
  const makeExistingTool = (): CustomTool =>
    ({
      name: 'mcp__existing_tool',
      label: 'existing: tool',
      description: 'Existing tool',
      parameters: { type: 'object', properties: {} },
      mcpServerName: 'existing',
      mcpToolName: 'tool',
      execute: async () => ({ content: [{ type: 'text', text: 'ok' }] })
    }) as unknown as CustomTool
  const cappedController = createCapabilityActivationController({
    threshold: 1,
    maxActiveNativeMcp: 1,
    connectMcpServers: async (servers) => {
      if (servers.includes('omics-sniffer')) {
        return {
          leasedTools: [makeExistingTool(), makeOmicsTool()],
          errors: {}
        }
      }
      return { errors: {} }
    }
  })
  cappedController.setInitialLeasedMcp([makeExistingTool()])
  cappedController.setUnavailableMcpServers(['omics-sniffer'])
  const revBeforeCapConnect = cappedController.getRevision()
  // Trigger via server name while cap is already full (1/1): newlyActivated=[], deferredDueToCap=[...]
  const capRes = await cappedController.activate({ servers: ['omics-sniffer'] })
  assert.deepEqual(capRes.activated, [])
  assert.deepEqual(capRes.deferredDueToCap, ['mcp__omics_sniffer_search'])
  assert.deepEqual(cappedController.listUnavailableMcpServers(), [])
  assert.ok(
    cappedController.getRevision() > revBeforeCapConnect,
    'revision must bump when on-demand connect mutates catalog even if cap defers all tools'
  )

  // 6) Explicit double-underscore tool name triggers on-demand connect for unavailable server
  const toolConnectCalls: string[][] = []
  const toolController = createCapabilityActivationController({
    connectMcpServers: async (servers) => {
      toolConnectCalls.push([...servers])
      return {
        leasedTools: [
          {
            name: 'mcp__omics_sniffer_search',
            label: 'Omics Sniffer: search',
            description: 'Search omics datasets',
            parameters: { type: 'object', properties: {} },
            mcpServerName: 'omics-sniffer',
            mcpToolName: 'search',
            execute: async () => ({ content: [{ type: 'text', text: 'ok' }] })
          } as unknown as CustomTool
        ],
        errors: {}
      }
    }
  })
  toolController.setUnavailableMcpServers(['omics-sniffer'])
  const byToolRes = await toolController.activate({ tools: ['mcp__omics-sniffer__search'] })
  assert.deepEqual(toolConnectCalls, [['omics-sniffer']])
  assert.deepEqual(byToolRes.activated, ['mcp__omics_sniffer_search'])
  assert.deepEqual(toolController.listUnavailableMcpServers(), [])

  // 7) Follow-up no-op syncLeasedMcp (e.g. from MCPManager onToolsChanged) does not bump revision
  const revAfterActivate = controller.getRevision()
  await controller.syncLeasedMcp([rawOmicsTool])
  assert.equal(controller.getRevision(), revAfterActivate)
})
