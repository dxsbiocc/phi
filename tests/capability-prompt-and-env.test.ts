import assert from 'node:assert/strict'
import test from 'node:test'

import type { PhiAgentDefinition } from '../src/main/agent/agents/definition'
import {
  extractLiveSkillsPromptSection,
  liveResourceBlock
} from '../src/main/agent/engine/in-process/live-resource-prompt'
import type { SessionResourceSnapshot } from '../src/main/agent/engine/in-process/session-resource-input'
import { renderGroupedCapabilitiesBlock } from '../src/main/agent/engine/phi-extension/lib/capabilities-block'
import {
  resolveExecutionProfile,
  selectEnvironmentPromptModuleKey
} from '../src/main/agent/engine/phi-extension/lib/execution-profile'
import { MAIN_PROMPT_MODULES } from '../src/main/agent/engine/phi-extension/lib/generated-main-prompts'
import {
  buildPhiMainSystemPrompt,
  buildPhiRemoteProjectSystemPrompt
} from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'

function makeSpecialist(name: string, description: string): PhiAgentDefinition {
  return {
    name,
    description,
    tools: ['read', 'bash'],
    skills: [],
    visibility: 'entry',
    warnings: [],
    source: 'phi',
    filePath: `/plugins/${name}/agent.md`,
    systemPrompt: `You are ${name}.`,
    delegation: `Delegate ${name} tasks.`
  }
}

test('v6 Markdown prompt modules select environment rules dynamically without hardcoded package names', () => {
  const macProfile = resolveExecutionProfile({ platform: 'darwin', hostKind: 'local' })
  const winNativeProfile = resolveExecutionProfile({ platform: 'win32', hostKind: 'local' })
  const winWslProfile = resolveExecutionProfile({
    platform: 'win32',
    hostKind: 'wsl2',
    wslEnabled: true
  })
  const sshProfile = resolveExecutionProfile({ platform: 'linux', hostKind: 'ssh' })

  assert.equal(macProfile.wrapperSupported, true)
  assert.equal(winNativeProfile.wrapperSupported, false)
  assert.equal(winWslProfile.wrapperSupported, true)
  assert.equal(sshProfile.wrapperSupported, true)

  assert.equal(selectEnvironmentPromptModuleKey(macProfile), 'env/local-posix')
  assert.equal(selectEnvironmentPromptModuleKey(winNativeProfile), 'env/local-win32-native')
  assert.equal(selectEnvironmentPromptModuleKey(winWslProfile), 'env/local-wsl2')
  assert.equal(selectEnvironmentPromptModuleKey(sshProfile), 'env/remote-ssh')

  const winPrompt = buildPhiMainSystemPrompt([], { executionProfile: winNativeProfile }).join('\n')
  assert.match(winPrompt, /Execution Environment \(Windows Native\)/)
  assert.match(winPrompt, /`\[Workflows\]` is intentionally omitted/)

  const remotePrompt = buildPhiRemoteProjectSystemPrompt([], '/local', '/remote/project').join('\n')
  assert.match(remotePrompt, /Execution Environment \(SSH Remote\)/)
  assert.match(remotePrompt, /never silently fall back to local desktop execution/)

  // Verify zero hardcoded domain package IDs inside modular Markdown rules (v6 §5.1).
  const allRules = Object.values(MAIN_PROMPT_MODULES).join('\n')
  assert.equal(allRules.includes('workflow-nf-core-rna-seq'), false)
  assert.equal(allRules.includes('SingleCell'), false)
})

test('v6 liveResourceBlock eliminates <phi_agents> specialist duplication, converges MCP to server summaries, and omits [Workflows] on Windows native', () => {
  const loader = { getAgentsFiles: () => ({ agentsFiles: [] }) }
  const snapshot: SessionResourceSnapshot = {
    personaMarkdown: '',
    skills: [
      { name: 'literature-review', description: 'Systematic literature search and synthesis' }
    ],
    phiAgents: [
      makeSpecialist('SingleCell', 'Single-cell RNA-seq analysis and annotation'),
      makeSpecialist('Visualization', 'Scientific figures and publication plots')
    ],
    capabilityCatalog: {
      installedWrappers: [
        {
          id: 'workflow-nf-core-rna-seq',
          title: 'nf-core/rnaseq',
          summary: 'RNA-seq quantification and QC',
          wrapperKind: 'workflow',
          platforms: ['darwin', 'linux']
        }
      ],
      catalogPackages: [
        {
          type: 'plugin',
          id: 'proteomics',
          title: 'Proteomics',
          summary: 'Proteomics data analysis',
          platforms: ['darwin', 'linux', 'win32']
        },
        {
          type: 'mcp',
          id: 'pubmed',
          title: 'PubMed',
          summary: 'Search biomedical literature and retrieve citations'
        },
        {
          type: 'wrapper',
          id: 'workflow-nf-core-atacseq',
          title: 'nf-core/atacseq',
          summary: 'ATAC-seq peaks and differential analysis',
          category: 'workflows',
          wrapperKind: 'workflow',
          platforms: ['darwin', 'linux']
        }
      ]
    }
  }

  const macBlock = liveResourceBlock(loader as never, snapshot, true, {
    executionProfile: resolveExecutionProfile({ platform: 'darwin', hostKind: 'local' }),
    mcpTools: [
      {
        name: 'mcp__pubmed__search_articles',
        active: true,
        server: 'pubmed',
        tool: 'search_articles'
      },
      {
        name: 'mcp__pubmed__fetch_abstract',
        active: true,
        server: 'pubmed',
        tool: 'fetch_abstract'
      }
    ]
  })

  // Specialist appears ONCE (in <phi_capabilities>, NOT duplicated in <phi_agents>).
  const singleCellOccurrences = macBlock.match(/SingleCell/g)?.length ?? 0
  assert.equal(singleCellOccurrences, 1)
  assert.equal(macBlock.includes('Available agents:'), false)
  assert.match(macBlock, /\[Plugins · installed\]/)
  assert.match(macBlock, /\[Plugins · installable\]/)
  assert.match(macBlock, /\[Skills · installed\]/)
  assert.match(macBlock, /\[MCP · available\]\npubmed — Search biomedical literature/)
  // MCP tools are NOT enumerated one by one in L0.
  assert.equal(macBlock.includes('search_articles'), false)
  assert.equal(macBlock.includes('fetch_abstract'), false)
  // macOS local includes Workflows.
  assert.match(macBlock, /\[Workflows · installed\]\nnf-core\/rnaseq/)
  assert.match(macBlock, /\[Workflows · installable\]\nnf-core\/atacseq/)

  // extractLiveSkillsPromptSection supports v6 grouped format.
  const extractedSkills = extractLiveSkillsPromptSection([macBlock])
  assert.ok(extractedSkills?.includes('literature-review'))

  // Windows native omits [Workflows] completely while keeping Plugins, Skills, MCP.
  const winBlock = liveResourceBlock(loader as never, snapshot, true, {
    executionProfile: resolveExecutionProfile({ platform: 'win32', hostKind: 'local' }),
    mcpTools: [
      {
        name: 'mcp__pubmed__search_articles',
        active: true,
        server: 'pubmed',
        tool: 'search_articles'
      }
    ]
  })
  assert.equal(winBlock.includes('[Workflows'), false)
  assert.equal(winBlock.includes('nf-core/rnaseq'), false)
  assert.equal(winBlock.includes('nf-core/atacseq'), false)
  assert.match(winBlock, /\[Plugins · installed\]/)
  assert.match(winBlock, /\[Skills · installed\]/)
  assert.match(winBlock, /\[MCP · available\]/)
})

test('renderGroupedCapabilitiesBlock folds installable groups when budget is tight while preserving installed entries', () => {
  const manyInstallable = Array.from({ length: 40 }, (_, i) => ({
    id: `plugin-domain-${String(i).padStart(2, '0')}`,
    name: `DomainPlugin${i}`,
    summary: 'Specialized biomedical domain analysis pipeline and statistical modeling'
  }))
  const block = renderGroupedCapabilitiesBlock({
    installedPlugins: [{ name: 'SingleCell', description: 'Single-cell RNA-seq analysis' }],
    installablePlugins: manyInstallable,
    maxChars: 600
  })
  assert.match(block, /\[Plugins · installed\]\nSingleCell — Single-cell RNA-seq analysis/)
  assert.match(block, /\(\+40 installable; use `capability_search/)
  assert.ok(block.length <= 600)
})

test('renderGroupedCapabilitiesBlock signals deferred tools on partially-activated MCP servers', () => {
  const block = renderGroupedCapabilitiesBlock({
    mcpTools: [
      {
        name: 'mcp__pubmed__search',
        server: 'pubmed',
        tool: 'search',
        active: true,
        serverSummary: 'Biomedical literature search'
      },
      {
        name: 'mcp__pubmed__fetch_fulltext',
        server: 'pubmed',
        tool: 'fetch_fulltext',
        active: false,
        serverSummary: 'Biomedical literature search'
      }
    ]
  })
  assert.match(block, /\[MCP · available\]/)
  assert.match(block, /pubmed — Biomedical literature search \(\+more via capability_activate\)/)
})

test('Windows Native L0 is strictly smaller than macOS (no installable reverse bloat) and WSL2 restores Workflows', () => {
  const installablePlugins = Array.from({ length: 20 }, (_, i) => ({
    id: `plugin-${i}`,
    name: `Plugin${i}`,
    summary: 'Specialized biomedical domain plugin for analysis'
  }))
  const installableSkills = Array.from({ length: 20 }, (_, i) => ({
    id: `skill-${i}`,
    name: `Skill${i}`,
    summary: 'Reusable scientific workflow skill for research'
  }))
  const installableMcp = Array.from({ length: 20 }, (_, i) => ({
    id: `mcp-${i}`,
    name: `Mcp${i}`,
    summary: 'Biomedical database connector and literature lookup'
  }))
  const installableWorkflows = Array.from({ length: 14 }, (_, i) => ({
    id: `nf-core/wf-${i}`,
    name: `nf-core/wf-${i}`,
    summary: 'Nextflow sequencing workflow pipeline'
  }))
  const base = {
    installedPlugins: [{ name: 'SingleCell', description: 'Single-cell RNA-seq analysis' }],
    installablePlugins,
    installedSkills: [{ name: 'literature-review', description: 'Literature synthesis' }],
    installableSkills,
    installableMcp,
    installableWorkflows
  }
  const macBlock = renderGroupedCapabilitiesBlock({
    ...base,
    executionProfile: resolveExecutionProfile({ platform: 'darwin', hostKind: 'local' })
  })
  const winBlock = renderGroupedCapabilitiesBlock({
    ...base,
    executionProfile: resolveExecutionProfile({ platform: 'win32', hostKind: 'local' })
  })
  const wslBlock = renderGroupedCapabilitiesBlock({
    ...base,
    executionProfile: resolveExecutionProfile({ platform: 'win32', wslEnabled: true })
  })
  assert.equal(winBlock.includes('[Workflows'), false)
  assert.equal(wslBlock.includes('[Workflows'), true)
  assert.ok(
    Buffer.byteLength(winBlock, 'utf8') <= Buffer.byteLength(macBlock, 'utf8'),
    `Windows Native L0 (${Buffer.byteLength(winBlock, 'utf8')}B) must not exceed macOS (${Buffer.byteLength(macBlock, 'utf8')}B)`
  )
})
