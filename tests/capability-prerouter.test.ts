import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildCapabilityCatalogSnapshot } from '../src/main/agent/engine/in-process/capability-prerouter'
import { createLiveResourcePromptExtension } from '../src/main/agent/engine/in-process/live-resource-prompt'
import {
  sessionCapabilityCatalog,
  type SessionResourceSnapshot
} from '../src/main/agent/engine/in-process/session-resource-input'
import { normalizeToolFamilyAlias } from '../src/main/agent/packages/capability-matcher'
import { warmOfficialRegistryCachesInBackground } from '../src/main/agent/packages/startup-registry-warmup'
import {
  resourcesReloadParamsSchema,
  sessionCreateParamsSchema
} from '../src/shared/kernel-protocol/methods'

test('createLiveResourcePromptExtension strips legacy capability hints and never injects heuristic hints', () => {
  const snapshot: SessionResourceSnapshot = {
    personaMarkdown: '',
    skills: [
      {
        name: 'scanpy-qc',
        description: 'Single-cell RNA-seq quality control and differential expression with Scanpy.'
      }
    ],
    phiAgents: []
  }
  const loader = {
    getAgentsFiles: () => ({ agentsFiles: [] })
  }
  let beforeAgentStart:
    | ((event: { type: 'before_agent_start'; prompt: string; systemPrompt: string[] }) =>
        | {
            systemPrompt?: string[]
          }
        | undefined)
    | undefined

  const factory = createLiveResourcePromptExtension({
    snapshot,
    loader: () => loader as never,
    includeSkills: true
  })

  factory({
    on: (name: string, handler: typeof beforeAgentStart) => {
      if (name === 'before_agent_start') beforeAgentStart = handler
    }
  } as never)

  assert.ok(beforeAgentStart)

  const turn1 = beforeAgentStart({
    type: 'before_agent_start',
    prompt: '帮我做单细胞差异表达分析',
    systemPrompt: [
      'base system prompt',
      '<phi_capability_hint>\nstale hint\n</phi_capability_hint>'
    ]
  })
  assert.ok(turn1?.systemPrompt)
  assert.equal(
    turn1.systemPrompt.some((b) => b.includes('<phi_capability_hint>')),
    false,
    'live resource extension must strip legacy heuristic capability hints'
  )
  assert.ok(turn1.systemPrompt.some((b) => b.includes('scanpy-qc')))
})

test('buildCapabilityCatalogSnapshot handles missing or corrupt cache safely and caches valid generations', () => {
  const missingSnap = buildCapabilityCatalogSnapshot(
    join(tmpdir(), 'phi-nonexistent-prerouter-dir-' + Date.now())
  )
  assert.deepEqual(missingSnap.catalogPackages, [])

  const dir = mkdtempSync(join(tmpdir(), 'phi-prerouter-cache-'))
  try {
    const websiteRoot = join(dir, 'cache', 'registries', 'phi-packages-website')
    mkdirSync(websiteRoot, { recursive: true })
    writeFileSync(join(websiteRoot, 'current.json'), '{not valid json', 'utf8')

    const corruptSnap = buildCapabilityCatalogSnapshot(dir)
    assert.deepEqual(corruptSnap.catalogPackages, [])

    const gen = 'a'.repeat(64)
    const genDir = join(websiteRoot, 'generations', gen)
    mkdirSync(genDir, { recursive: true })
    writeFileSync(
      join(websiteRoot, 'current.json'),
      JSON.stringify({ version: 2, generation: gen }),
      'utf8'
    )
    writeFileSync(
      join(genDir, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        packages: [
          {
            type: 'wrapper',
            id: 'scrna-deg-disk',
            title: 'Single-Cell Differential Expression Disk Wrapper',
            summary: 'Run Scanpy single-cell differential expression workflow.',
            category: 'single-cell'
          }
        ]
      }),
      'utf8'
    )

    const validSnap = buildCapabilityCatalogSnapshot(dir)
    assert.equal(validSnap.catalogPackages.length, 1)
    assert.equal(validSnap.catalogPackages[0].id, 'scrna-deg-disk')

    const cachedSnap = buildCapabilityCatalogSnapshot(dir)
    assert.deepEqual(cachedSnap, validSnap)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('catalogSnapshot passes strict kernel protocol schemas and sessionCapabilityCatalog round-trip', () => {
  const desktopAgentDir = mkdtempSync(join(tmpdir(), 'phi-prerouter-desktop-'))
  try {
    const gen = 'b'.repeat(64)
    const websiteRoot = join(desktopAgentDir, 'cache', 'registries', 'phi-packages-website')
    const genDir = join(websiteRoot, 'generations', gen)
    mkdirSync(genDir, { recursive: true })
    writeFileSync(
      join(websiteRoot, 'current.json'),
      JSON.stringify({ version: 2, generation: gen }),
      'utf8'
    )
    writeFileSync(
      join(genDir, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        packages: [
          {
            type: 'wrapper',
            id: 'nf-core-rnaseq',
            title: 'nf-core/rnaseq Pipeline',
            summary:
              'Bulk RNA-seq alignment, quantification, and differential expression pipeline.',
            category: 'rna-seq'
          },
          {
            type: 'mcp',
            id: 'pubmed-connector',
            title: 'PubMed Literature Connector',
            summary: 'Search biomedical articles and abstracts on PubMed.',
            category: 'literature'
          }
        ]
      }),
      'utf8'
    )

    const catalogSnapshot = buildCapabilityCatalogSnapshot(desktopAgentDir)
    assert.equal(catalogSnapshot.catalogPackages.length, 2)

    const parsedCreate = sessionCreateParamsSchema.parse({
      cwd: '/remote/project',
      model: { provider: 'openai', id: 'gpt-5' },
      sessionManager: { kind: 'persistent' },
      capabilityCatalog: catalogSnapshot
    })
    assert.deepEqual(parsedCreate.capabilityCatalog, catalogSnapshot)

    const parsedReload = resourcesReloadParamsSchema.parse({
      cwd: '/remote/project',
      capabilityCatalog: catalogSnapshot
    })
    assert.deepEqual(parsedReload.capabilityCatalog, catalogSnapshot)

    const parsedInput = sessionCapabilityCatalog(catalogSnapshot)
    assert.deepEqual(parsedInput, catalogSnapshot)
  } finally {
    rmSync(desktopAgentDir, { recursive: true, force: true })
  }
})

test('warmOfficialRegistryCachesInBackground runs both syncs and swallows failures safely', async () => {
  const calls: string[] = []
  const failures: Array<{ registry: string; message: string }> = []
  await warmOfficialRegistryCachesInBackground('/tmp/phi-test-agent', {
    syncOfficialWebsite: async (dir) => {
      calls.push(`website:${dir}`)
    },
    syncOfficialConnectors: async (dir) => {
      calls.push(`connectors:${dir}`)
      throw new Error('offline')
    },
    onFailure: (registry, error) => {
      failures.push({
        registry,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  })

  assert.deepEqual(calls.sort(), ['connectors:/tmp/phi-test-agent', 'website:/tmp/phi-test-agent'])
  assert.deepEqual(failures, [{ registry: 'official_connectors', message: 'offline' }])
})

test('normalizeToolFamilyAlias resolves bioinformatics subcommands and script suffixes', () => {
  assert.equal(normalizeToolFamilyAlias('blastn'), 'blast')
  assert.equal(normalizeToolFamilyAlias('makeblastdb'), 'blast')
  assert.equal(normalizeToolFamilyAlias('  update_blastdb.pl  '), 'blast')
  assert.equal(normalizeToolFamilyAlias('TBLASTX'), 'blast')
  assert.equal(normalizeToolFamilyAlias('bowtie2-build'), 'bowtie2')
  assert.equal(normalizeToolFamilyAlias('hisat2-build'), 'hisat2')
  assert.equal(normalizeToolFamilyAlias('spades.py'), 'spades')
  assert.equal(normalizeToolFamilyAlias('iqtree2'), 'iqtree')
  assert.equal(normalizeToolFamilyAlias('samtools'), 'samtools')
  assert.equal(normalizeToolFamilyAlias('unknown-cli-tool'), undefined)
  assert.equal(normalizeToolFamilyAlias('constructor'), undefined)
})
