import assert from 'node:assert/strict'
import test from 'node:test'

import { createCapabilityActivationController } from '../src/main/agent/engine/in-process/capability-activation'
import {
  createLiveResourcePromptExtension,
  extractLiveSkillsPromptSection,
  liveResourceBlock
} from '../src/main/agent/engine/in-process/live-resource-prompt'
import type { SessionResourceSnapshot } from '../src/main/agent/engine/in-process/session-resource-input'
import type { PhiAgentDefinition } from '../src/main/agent/agents/definition'
import type { CapabilityMcpToolSummary } from '../src/main/agent/engine/phi-extension/lib/capabilities-block'
import type { PhiTool } from '../src/main/agent/engine/types'

function makeSpecialist(overrides: Partial<PhiAgentDefinition> = {}): PhiAgentDefinition {
  return {
    name: 'ScientificAudit',
    description: 'Independent scientific auditor.',
    delegation: 'Delegate verification of statistical results.',
    tools: ['read'],
    skills: [],
    visibility: 'entry',
    warnings: [],
    systemPrompt: 'Audit carefully.',
    source: 'phi',
    filePath: '/agents/ScientificAudit.md',
    ...overrides
  }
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

function wireBeforeAgentStart(
  extension: ReturnType<typeof createLiveResourcePromptExtension>
): (systemPrompt?: string[]) => string[] {
  let handler:
    ((event: { systemPrompt: string[] }) => { systemPrompt: string[] } | undefined) | undefined
  extension({
    on(event: string, fn: typeof handler) {
      if (event === 'before_agent_start') handler = fn
    }
  } as never)
  assert.ok(handler, 'expected before_agent_start handler to be registered')
  return (systemPrompt = ['base system prompt']) => {
    const out = handler!({ systemPrompt })
    assert.ok(out?.systemPrompt)
    return out.systemPrompt
  }
}

function findLiveBlock(systemPrompt: readonly string[]): string {
  const block = systemPrompt.find((item) => item.startsWith('<phi_live_resource_snapshot>'))
  assert.ok(block, 'expected <phi_live_resource_snapshot> block')
  return block
}

test('liveResourceBlock orders sections from least-frequently-changing to most-frequently-changing', () => {
  const loader = {
    getAgentsFiles: () => ({
      agentsFiles: [{ path: '/project/AGENTS.md', content: 'Always verify units.' }]
    })
  }
  const snapshot: SessionResourceSnapshot = {
    personaMarkdown: 'Be concise and rigorous.',
    skills: [{ name: 'scanpy-qc', description: 'Single-cell RNA-seq QC' }],
    phiAgents: [makeSpecialist()],
    capabilityCatalog: {
      installedWrappers: [
        { id: 'nf-core/modules/fastqc', title: 'FastQC', summary: 'FASTQ read quality control' }
      ],
      catalogPackages: []
    }
  }

  const block = liveResourceBlock(loader as never, snapshot, true, {
    mcpTools: [{ name: 'mcp__pubmed__search', active: true }],
    unavailableMcpServers: ['biorxiv']
  })

  const personaIdx = block.indexOf('<persona>')
  const contextIdx = block.indexOf('<context_files>')
  const leaderIdx = block.indexOf('<phi_agents>')
  const capabilitiesIdx = block.indexOf('<phi_capabilities>')
  const closingIdx = block.indexOf('</phi_live_resource_snapshot>')

  assert.ok(personaIdx > 0, 'persona section should exist')
  assert.ok(contextIdx > personaIdx, '<context_files> must come after <persona>')
  assert.ok(leaderIdx > contextIdx, '<phi_agents> must come after <context_files>')
  assert.ok(capabilitiesIdx > leaderIdx, '<phi_capabilities> must come after <phi_agents>')
  assert.ok(closingIdx > capabilitiesIdx, 'closing tag must follow <phi_capabilities>')
})

test('KV Cache prefix locality: promoting a deferred MCP tool mutates only <phi_capabilities> tail', async () => {
  const controller = createCapabilityActivationController({
    threshold: 2,
    registerDesktopTools: async (tools) => tools.map((tool) => tool.name)
  })
  controller.setInitialDesktopMcp({
    tools: [
      makeMcpPhiTool('mcp__pubmed__search_articles'),
      makeMcpPhiTool('mcp__pubmed__fetch_abstract'),
      makeMcpPhiTool('mcp__chembl__search_molecules')
    ],
    skipped: [],
    close: async () => undefined
  })

  const agentsContent = Array.from(
    { length: 40 },
    (_, i) => `Rule ${i}: preserve reproducibility.`
  ).join('\n')
  const loader = {
    getAgentsFiles: () => ({
      agentsFiles: [{ path: '/project/AGENTS.md', content: agentsContent }]
    })
  }
  const snapshot: SessionResourceSnapshot = {
    personaMarkdown: 'Use rigorous scientific reasoning.',
    skills: [{ name: 'scanpy-qc', description: 'Single-cell QC' }],
    phiAgents: [makeSpecialist()],
    capabilityCatalog: {
      installedWrappers: [
        { id: 'nf-core/modules/fastqc', title: 'FastQC', summary: 'FASTQ read QC' }
      ],
      catalogPackages: []
    }
  }

  const runTurn = wireBeforeAgentStart(
    createLiveResourcePromptExtension({
      snapshot,
      loader: () => loader as never,
      includeSkills: true,
      listMcpSummaries: () => controller.listMcpSummaries(),
      listUnavailableMcpServers: () => controller.listUnavailableMcpServers(),
      getRevision: () => controller.getRevision()
    })
  )

  const beforeBlock = findLiveBlock(runTurn())
  assert.match(beforeBlock, /- pubmed \[activate\]: fetch_abstract, search_articles/)

  await controller.activate({ tools: ['mcp__pubmed__search_articles'] })

  const afterBlock = findLiveBlock(runTurn())
  assert.match(afterBlock, /- pubmed \[native\]: search_articles/)
  assert.match(afterBlock, /- pubmed \[activate\]: fetch_abstract/)

  const beforeCapIdx = beforeBlock.indexOf('<phi_capabilities>')
  const afterCapIdx = afterBlock.indexOf('<phi_capabilities>')
  assert.ok(beforeCapIdx > 0 && afterCapIdx > 0)
  assert.equal(
    beforeBlock.slice(0, beforeCapIdx),
    afterBlock.slice(0, afterCapIdx),
    'entire prefix before <phi_capabilities> must remain byte-for-byte identical'
  )
  assert.notEqual(beforeBlock.slice(beforeCapIdx), afterBlock.slice(afterCapIdx))
})

test('content-fingerprint cache catches same-length and same-count mutations across all inputs', () => {
  const agentsFiles = [{ path: '/project/AGENTS.md', content: 'alpha' }]
  const skills: Array<{ name: string; description?: string; hide?: boolean }> = [
    { name: 'scanpy-qc', description: 'Alpha skill', hide: false }
  ]
  const wrappers = [{ id: 'nf-core/alpha', title: 'Alpha', summary: 'Alpha sum' }]
  const phiAgents = [makeSpecialist()]
  const snapshot: SessionResourceSnapshot = {
    personaMarkdown: 'Be terse',
    skills,
    phiAgents,
    capabilityCatalog: { installedWrappers: wrappers, catalogPackages: [] }
  }
  const loader = { getAgentsFiles: () => ({ agentsFiles }) }
  let unavailable: string[] = []
  let mcpSummaryCalls = 0

  const runTurn = wireBeforeAgentStart(
    createLiveResourcePromptExtension({
      snapshot,
      loader: () => loader as never,
      includeSkills: true,
      listMcpSummaries: () => {
        mcpSummaryCalls += 1
        return [{ name: 'mcp__pubmed__search', active: true }]
      },
      listUnavailableMcpServers: () => unavailable,
      getRevision: () => 1
    })
  )

  // Turn 1 populates cache; Turn 2 hits cache without re-querying MCP summaries.
  const t1 = findLiveBlock(runTurn())
  const callsAfterT1 = mcpSummaryCalls
  const t2 = findLiveBlock(runTurn())
  assert.equal(t2, t1)
  assert.equal(mcpSummaryCalls, callsAfterT1, 'cache hit with revision must skip re-render')

  // 1. Same-length edit to AGENTS.md ("alpha" -> "bravo")
  agentsFiles[0]!.content = 'bravo'
  const t3 = findLiveBlock(runTurn())
  assert.match(t3, /bravo/)
  assert.doesNotMatch(t3, /alpha\n<\/context_files>/)

  // 2. Same-count & same-length edit to Skill description
  skills[0]!.description = 'Bravo skill'
  const t4 = findLiveBlock(runTurn())
  assert.match(t4, /- scanpy-qc — Bravo skill/)
  assert.doesNotMatch(t4, /Alpha skill/)

  // 3. Same-count hide toggle on Skill
  skills[0]!.hide = true
  const t5 = findLiveBlock(runTurn())
  assert.doesNotMatch(t5, /scanpy-qc/)
  skills[0]!.hide = false

  // 4. Same-count swap of installed Wrapper (id and summary)
  wrappers[0] = { id: 'nf-core/bravo', title: 'Bravo', summary: 'Bravo sum' }
  const t6 = findLiveBlock(runTurn())
  assert.match(t6, /- nf-core\/bravo — Bravo sum/)
  assert.doesNotMatch(t6, /nf-core\/alpha/)

  // 5. Same-length edit to personaMarkdown ("Be terse" -> "Be vivid")
  snapshot.personaMarkdown = 'Be vivid'
  const t7 = findLiveBlock(runTurn())
  assert.match(t7, /Be vivid/)
  assert.doesNotMatch(t7, /Be terse/)

  // 6. Same-count edit to specialist delegation
  phiAgents[0] = makeSpecialist({ delegation: 'Delegate updated audit checks.' })
  const t8 = findLiveBlock(runTurn())
  assert.match(t8, /Delegate updated audit checks\./)

  // 7. Changes to listUnavailableMcpServers()
  unavailable = ['biorxiv']
  const t9 = findLiveBlock(runTurn())
  assert.match(t9, /- biorxiv \[unavailable\]/)

  // Same-length swap of unavailable server name
  unavailable = ['chemblx']
  const t10 = findLiveBlock(runTurn())
  assert.match(t10, /- chemblx \[unavailable\]/)
  assert.doesNotMatch(t10, /biorxiv \[unavailable\]/)

  // Order-insensitive unavailable server list hits cache
  unavailable = ['chemblx', 'biorxiv']
  const t11 = findLiveBlock(runTurn())
  const callsAfterT11 = mcpSummaryCalls
  unavailable = ['biorxiv', 'chemblx']
  const t12 = findLiveBlock(runTurn())
  assert.equal(t12, t11)
  assert.equal(mcpSummaryCalls, callsAfterT11, 'reordered unavailable server list should hit cache')
})

test('unversioned extension (without getRevision) hashes listMcpSummaries and invalidates on state change', () => {
  const mcpTools: CapabilityMcpToolSummary[] = [{ name: 'mcp__pubmed__search', active: false }]
  const loader = { getAgentsFiles: () => ({ agentsFiles: [] }) }
  const runTurn = wireBeforeAgentStart(
    createLiveResourcePromptExtension({
      snapshot: { personaMarkdown: '', skills: [], phiAgents: [] },
      loader: () => loader as never,
      includeSkills: true,
      listMcpSummaries: () => mcpTools
    })
  )

  const before = findLiveBlock(runTurn())
  assert.match(before, /- pubmed \[activate\]: search/)
  assert.equal(findLiveBlock(runTurn()), before)

  mcpTools[0] = { name: 'mcp__pubmed__search', active: true }
  const after = findLiveBlock(runTurn())
  assert.match(after, /- pubmed \[native\]: search/)
  assert.doesNotMatch(after, /\[activate\]/)
})

test('unavailable MCP servers render via controller and extractLiveSkillsPromptSection works with tail <phi_capabilities>', () => {
  const controller = createCapabilityActivationController()
  controller.setUnavailableMcpServers(['biorxiv', 'uniprot'])

  const loader = {
    getAgentsFiles: () => ({
      agentsFiles: [{ path: '/project/AGENTS.md', content: 'Project instructions.' }]
    })
  }

  // Case 1: Skills followed by Specialists
  const runWithSpecialists = wireBeforeAgentStart(
    createLiveResourcePromptExtension({
      snapshot: {
        personaMarkdown: 'Careful scientist.',
        skills: [
          { name: 'deseq2-de', description: 'Differential expression analysis' },
          { name: 'scanpy-qc', description: 'Single-cell QC' }
        ],
        phiAgents: [makeSpecialist()]
      },
      loader: () => loader as never,
      includeSkills: true,
      listMcpSummaries: () => controller.listMcpSummaries(),
      listUnavailableMcpServers: () => controller.listUnavailableMcpServers(),
      getRevision: () => controller.getRevision()
    })
  )

  const promptWithSpecialists = runWithSpecialists()
  const blockWithSpecialists = findLiveBlock(promptWithSpecialists)
  assert.match(blockWithSpecialists, /- biorxiv \[unavailable\]/)
  assert.match(blockWithSpecialists, /- uniprot \[unavailable\]/)

  const extractedWithSpecialists = extractLiveSkillsPromptSection(promptWithSpecialists)
  assert.equal(
    extractedWithSpecialists,
    [
      'Skills (read via `read skill://<name>`):',
      '- deseq2-de — Differential expression analysis',
      '- scanpy-qc — Single-cell QC'
    ].join('\n')
  )

  // Case 2: Skills as the very last section inside <phi_capabilities> before closing tags
  const runSkillsLast = wireBeforeAgentStart(
    createLiveResourcePromptExtension({
      snapshot: {
        personaMarkdown: '',
        skills: [{ name: 'scanpy-qc', description: 'Single-cell QC' }],
        phiAgents: []
      },
      loader: () => loader as never,
      includeSkills: true,
      listMcpSummaries: () => controller.listMcpSummaries(),
      listUnavailableMcpServers: () => controller.listUnavailableMcpServers(),
      getRevision: () => controller.getRevision()
    })
  )

  const promptSkillsLast = runSkillsLast()
  const extractedSkillsLast = extractLiveSkillsPromptSection(promptSkillsLast)
  assert.equal(
    extractedSkillsLast,
    ['Skills (read via `read skill://<name>`):', '- scanpy-qc — Single-cell QC'].join('\n')
  )
})

test('P2-1: non-callable agents (PlanStep with invocation=host and PlanInspect) are excluded from <phi_capabilities> Specialists', () => {
  const loader = {
    getAgentsFiles: () => ({ agentsFiles: [] })
  }
  const snapshot: SessionResourceSnapshot = {
    personaMarkdown: '',
    skills: [],
    phiAgents: [
      makeSpecialist({ name: 'ScientificAudit', description: 'Independent scientific auditor.' }),
      makeSpecialist({
        name: 'PlanStep',
        invocation: 'host',
        description: 'Host-driven plan step runner.'
      }),
      makeSpecialist({
        name: 'PlanInspect',
        description: 'Internal read-only plan inspection agent.'
      })
    ]
  }

  const block = liveResourceBlock(loader as never, snapshot, true)
  assert.match(block, /Specialists \(delegate by agent name\):\n- ScientificAudit/)
  assert.doesNotMatch(block, /PlanStep/)
  assert.doesNotMatch(block, /PlanInspect/)
})
