import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { PhiAgentDefinition } from '../src/main/agent/agents/definition'
import {
  buildCapabilityCatalogSnapshot,
  CAPABILITY_HINT_PREFIX,
  formatCapabilityHintBlock,
  matchWrapperCapabilitiesForTerms,
  prerouteCapabilitiesForPrompt,
  type PrerouterCachedRegistry
} from '../src/main/agent/engine/in-process/capability-prerouter'
import { normalizeToolFamilyAlias } from '../src/main/agent/packages/capability-matcher'
import { createLiveResourcePromptExtension } from '../src/main/agent/engine/in-process/live-resource-prompt'
import {
  sessionCapabilityCatalog,
  type SessionResourceSnapshot
} from '../src/main/agent/engine/in-process/session-resource-input'
import type { PreRoutedCapabilityHint } from '../src/main/agent/engine/phi-extension'
import { warmOfficialRegistryCachesInBackground } from '../src/main/agent/packages/startup-registry-warmup'
import {
  resourcesReloadParamsSchema,
  sessionCreateParamsSchema
} from '../src/shared/kernel-protocol/methods'

function makeAgent(
  name: string,
  description: string,
  extra: Partial<PhiAgentDefinition> = {}
): PhiAgentDefinition {
  return {
    name,
    description,
    tools: [],
    skills: [],
    visibility: 'entry',
    warnings: [],
    systemPrompt: `Act as ${name}.`,
    source: 'phi',
    filePath: `/agent/agents/${name}.md`,
    ...extra
  }
}

const SAMPLE_REGISTRIES: readonly PrerouterCachedRegistry[] = [
  {
    packages: [
      {
        type: 'wrapper',
        id: 'scrna-deg-workflow',
        title: 'Single-Cell Differential Expression Pipeline',
        summary: 'Run Scanpy and DESeq2 single-cell differential expression analysis.',
        category: 'single-cell'
      },
      {
        type: 'plugin',
        id: 'rnaseq-deseq2',
        title: 'DESeq2 Differential Expression',
        summary: 'Bulk RNA-seq differential expression with DESeq2 and volcano plots.',
        category: 'transcriptomics'
      },
      {
        type: 'mcp',
        id: 'pubmed-mcp',
        title: 'PubMed Literature Connector',
        summary: 'Search biomedical literature and abstracts on PubMed.',
        category: 'literature'
      }
    ]
  }
]

const SAMPLE_SNAPSHOT: SessionResourceSnapshot = {
  personaMarkdown: '',
  skills: [
    {
      name: 'scanpy-qc',
      description: 'Single-cell RNA-seq quality control and differential expression with Scanpy.'
    },
    {
      name: 'hidden-scrna',
      description: 'Hidden single-cell differential expression skill.',
      hide: true
    },
    {
      name: 'learn',
      description: 'Generic internal learning skill for saving analysis notes.'
    }
  ],
  phiAgents: [
    makeAgent('General', 'General purpose assistant for single-cell and differential expression.'),
    makeAgent('Wrapper', 'Runs installed wrappers for single-cell differential expression.'),
    makeAgent(
      'SingleCellSpecialist',
      'Specialist for single-cell RNA-seq clustering and differential expression analysis.',
      { skills: ['scanpy', 'seurat'] }
    )
  ]
}

test('unrelated English and Chinese prompts return empty hints and undefined hint block', () => {
  const unrelatedPrompts = [
    '',
    '   ',
    'hello, how are you?',
    'fix typo in README.md',
    'what is 2 + 2?',
    '今天天气怎么样？',
    '帮我把这个函数里的拼写错误改一下'
  ]

  for (const prompt of unrelatedPrompts) {
    const hints = prerouteCapabilitiesForPrompt(prompt, {
      snapshot: SAMPLE_SNAPSHOT,
      cachedRegistries: SAMPLE_REGISTRIES,
      mcpTools: [
        {
          name: 'mcp__pubmed__search_articles',
          description: 'Search PubMed biomedical literature'
        }
      ]
    })
    assert.deepEqual(hints, [], `expected no hints for unrelated prompt: ${prompt}`)
  }

  assert.equal(formatCapabilityHintBlock([]), undefined)
})

test('continuous Chinese bioinformatics prompt matches installed and cached catalog entries accurately', () => {
  const hints = prerouteCapabilitiesForPrompt('帮我做单细胞差异表达分析', {
    snapshot: SAMPLE_SNAPSHOT,
    cachedRegistries: SAMPLE_REGISTRIES,
    maxResults: 5
  })

  assert.ok(hints.length >= 3, `expected at least 3 matches, got ${hints.length}`)

  const skillHint = hints.find((h) => h.type === 'skill' && h.id === 'scanpy-qc')
  assert.ok(skillHint, 'expected installed skill scanpy-qc to match')
  assert.equal(skillHint.installed, true)
  assert.equal(skillHint.action, 'read skill://scanpy-qc')

  const specialistHint = hints.find((h) => h.type === 'agent' && h.id === 'SingleCellSpecialist')
  assert.ok(specialistHint, 'expected installed specialist SingleCellSpecialist to match')
  assert.equal(specialistHint.installed, true)
  assert.equal(specialistHint.action, 'delegate to SingleCellSpecialist')

  const catalogWrapper = hints.find((h) => h.type === 'wrapper' && h.id === 'scrna-deg-workflow')
  assert.ok(catalogWrapper, 'expected uninstalled cached wrapper scrna-deg-workflow to match')
  assert.equal(catalogWrapper.installed, false)
  assert.equal(
    catalogWrapper.action,
    'call capability_search(query="scrna-deg-workflow") then capability_install'
  )

  // Hidden skill and built-in agents must be excluded
  assert.equal(
    hints.some((h) => h.id === 'hidden-scrna'),
    false
  )
  assert.equal(
    hints.some((h) => h.id === 'General' || h.id === 'Wrapper'),
    false
  )

  const block = formatCapabilityHintBlock(hints.slice(0, 3))
  assert.ok(block)
  assert.ok(block.startsWith(CAPABILITY_HINT_PREFIX))
  assert.ok(block.endsWith('</phi_capability_hint>'))
  assert.ok(block.includes('[installed]'))
  assert.ok(block.includes('[available]'))
})

test('deduplication prefers installed capability over uninstalled catalog entry', () => {
  const snapshot: SessionResourceSnapshot = {
    personaMarkdown: '',
    skills: [
      {
        name: 'deseq2-deg',
        description: 'Differential expression analysis with DESeq2'
      }
    ]
  }
  const registries: readonly PrerouterCachedRegistry[] = [
    {
      packages: [
        {
          type: 'skill',
          id: 'deseq2-deg',
          title: 'DESeq2 Differential Expression Skill',
          summary: 'Differential expression analysis with DESeq2 and volcano plots',
          category: 'differential-expression'
        }
      ]
    }
  ]

  const hints = prerouteCapabilitiesForPrompt('帮我用 DESeq2 做差异表达分析', {
    snapshot,
    cachedRegistries: registries
  })

  const matching = hints.filter((h) => h.type === 'skill' && h.id === 'deseq2-deg')
  assert.equal(matching.length, 1)
  assert.equal(matching[0].installed, true)
  assert.equal(matching[0].action, 'read skill://deseq2-deg')
})

test('connected MCP tools match and format xd:// action', () => {
  const hints = prerouteCapabilitiesForPrompt('帮我检索 PubMed 文献', {
    cachedRegistries: [],
    mcpTools: [
      {
        name: 'mcp__pubmed__search_articles',
        description: 'Search biomedical literature and papers on PubMed'
      }
    ]
  })

  assert.equal(hints.length, 1)
  assert.equal(hints[0].type, 'mcp')
  assert.equal(hints[0].id, 'mcp__pubmed__search_articles')
  assert.equal(hints[0].installed, true)
  assert.equal(hints[0].action, 'use xd://mcp__pubmed__search_articles')
})

test('createLiveResourcePromptExtension replaces stale capability hint and clears on unrelated follow-up', () => {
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
  const recordedHints: Array<readonly PreRoutedCapabilityHint[]> = []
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
    includeSkills: true,
    onPreRoutedCapabilities: (hints) => {
      recordedHints.push(hints)
    }
  })

  factory({
    on: (name: string, handler: typeof beforeAgentStart) => {
      if (name === 'before_agent_start') beforeAgentStart = handler
    }
  } as never)

  assert.ok(beforeAgentStart)

  // Turn 1: domain prompt produces capability hint block
  const turn1 = beforeAgentStart({
    type: 'before_agent_start',
    prompt: '帮我做单细胞差异表达分析',
    systemPrompt: ['base system prompt']
  })
  assert.ok(turn1?.systemPrompt)
  assert.equal(recordedHints.length, 1)
  assert.ok(recordedHints[0].length >= 1)
  const turn1HintBlocks = turn1.systemPrompt.filter((b) => b.startsWith(CAPABILITY_HINT_PREFIX))
  assert.equal(turn1HintBlocks.length, 1)
  assert.ok(turn1HintBlocks[0].includes('scanpy-qc'))

  // Turn 2: another domain prompt replaces previous hint block instead of accumulating
  const turn2 = beforeAgentStart({
    type: 'before_agent_start',
    prompt: 'run scanpy single-cell differential expression',
    systemPrompt: turn1.systemPrompt
  })
  assert.ok(turn2?.systemPrompt)
  const turn2HintBlocks = turn2.systemPrompt.filter((b) => b.startsWith(CAPABILITY_HINT_PREFIX))
  assert.equal(turn2HintBlocks.length, 1)

  // Turn 3: unrelated follow-up strips stale hint block and resets callback to []
  const turn3 = beforeAgentStart({
    type: 'before_agent_start',
    prompt: 'thanks, fix a typo in README.md',
    systemPrompt: turn2.systemPrompt
  })
  assert.ok(turn3?.systemPrompt)
  assert.equal(recordedHints.length, 3)
  assert.deepEqual(recordedHints[2], [])
  assert.equal(
    turn3.systemPrompt.some((b) => b.includes(CAPABILITY_HINT_PREFIX)),
    false
  )
})

test('missing or corrupt agentDir cache never throws and valid disk cache works', () => {
  // Missing directory
  const missingResult = prerouteCapabilitiesForPrompt('帮我做单细胞差异表达分析', {
    agentDir: join(tmpdir(), 'phi-nonexistent-prerouter-dir-' + Date.now())
  })
  assert.deepEqual(missingResult, [])

  const dir = mkdtempSync(join(tmpdir(), 'phi-prerouter-cache-'))
  try {
    // Corrupt current.json
    const websiteRoot = join(dir, 'cache', 'registries', 'phi-packages-website')
    mkdirSync(websiteRoot, { recursive: true })
    writeFileSync(join(websiteRoot, 'current.json'), '{not valid json', 'utf8')

    const corruptResult = prerouteCapabilitiesForPrompt('帮我做单细胞差异表达分析', {
      agentDir: dir
    })
    assert.deepEqual(corruptResult, [])

    // Valid disk cache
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

    const validResult = prerouteCapabilitiesForPrompt('帮我做单细胞差异表达分析', {
      agentDir: dir
    })
    assert.equal(validResult.length, 1)
    assert.equal(validResult[0].id, 'scrna-deg-disk')
    assert.equal(validResult[0].installed, false)

    // Subsequent call hits in-memory generation cache
    const cachedResult = prerouteCapabilitiesForPrompt('帮我做单细胞差异表达分析', {
      agentDir: dir
    })
    assert.deepEqual(cachedResult, validResult)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('remote session catalogSnapshot produces identical pre-routing results to local disk cache and passes kernel protocol schemas', () => {
  const desktopAgentDir = mkdtempSync(join(tmpdir(), 'phi-prerouter-desktop-'))
  const remoteEmptyAgentDir = mkdtempSync(join(tmpdir(), 'phi-prerouter-remote-'))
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

    // Verify strict kernel protocol schemas accept the snapshot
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

    // Local disk path vs remote empty agentDir + catalogSnapshot must match identically
    const prompt = '帮我跑一下 bulk RNA-seq 差异表达分析'
    const localHints = prerouteCapabilitiesForPrompt(prompt, { agentDir: desktopAgentDir })
    const remoteHints = prerouteCapabilitiesForPrompt(prompt, {
      agentDir: remoteEmptyAgentDir,
      catalogSnapshot: parsedInput
    })
    assert.equal(localHints.length, 1)
    assert.deepEqual(remoteHints, localHints)
    assert.equal(remoteHints[0].id, 'nf-core-rnaseq')

    // Live resource prompt extension on remote kernel injects the hint using snapshot.capabilityCatalog
    const snapshot: SessionResourceSnapshot = {
      personaMarkdown: '',
      skills: [],
      phiAgents: [],
      capabilityCatalog: parsedInput
    }
    const loader = { getAgentsFiles: () => ({ agentsFiles: [] }) }
    const observed: Array<readonly PreRoutedCapabilityHint[]> = []
    let beforeAgentStart:
      | ((event: { type: 'before_agent_start'; prompt: string; systemPrompt: string[] }) =>
          | {
              systemPrompt?: string[]
            }
          | undefined)
      | undefined
    const ext = createLiveResourcePromptExtension({
      snapshot,
      loader: () => loader as never,
      includeSkills: true,
      agentDir: remoteEmptyAgentDir,
      onPreRoutedCapabilities: (hints) => observed.push(hints)
    })
    ext({
      on: (name: string, handler: typeof beforeAgentStart) => {
        if (name === 'before_agent_start') beforeAgentStart = handler
      }
    } as never)
    assert.ok(beforeAgentStart)
    const out = beforeAgentStart({
      type: 'before_agent_start',
      prompt,
      systemPrompt: ['base']
    })
    assert.ok(out?.systemPrompt?.some((block) => block.includes('nf-core-rnaseq')))
    assert.equal(observed.length, 1)
    assert.equal(observed[0][0].id, 'nf-core-rnaseq')
  } finally {
    rmSync(desktopAgentDir, { recursive: true, force: true })
    rmSync(remoteEmptyAgentDir, { recursive: true, force: true })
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

test('prerouteCapabilitiesForPrompt routes BLAST subcommands and 16S microbiology prompts to blast wrapper', () => {
  const registries: readonly PrerouterCachedRegistry[] = [
    {
      packages: [
        {
          type: 'wrapper',
          id: 'blast',
          title: 'NCBI BLAST+',
          summary: 'Sequence homology search and database indexing.',
          category: 'sequence'
        },
        {
          type: 'wrapper',
          id: 'kraken2',
          title: 'Kraken2 Taxonomic Classification',
          summary: 'Taxonomic classification of metagenomic and microbial reads.',
          category: 'microbiome'
        }
      ]
    }
  ]

  for (const prompt of [
    'What bacteria is found in this sequenced dataset?',
    'run blastn against nt',
    'makeblastdb -in ref.fa -dbtype nucl',
    'run update_blastdb.pl --decompress 16S_ribosomal_RNA',
    '帮我做细菌16S菌种鉴定和同源比对'
  ]) {
    const hints = prerouteCapabilitiesForPrompt(prompt, {
      snapshot: SAMPLE_SNAPSHOT,
      cachedRegistries: registries
    })
    assert.ok(
      hints.some((h) => h.type === 'wrapper' && h.id === 'blast'),
      `expected blast wrapper to match prompt: ${prompt}`
    )
  }

  // Unrelated update prompt must not false-match
  assert.deepEqual(
    prerouteCapabilitiesForPrompt('update the README file please', {
      snapshot: SAMPLE_SNAPSHOT,
      cachedRegistries: registries
    }),
    []
  )
})

test('matchWrapperCapabilitiesForTerms matches wrappers only, respects priority, and normalizes specs', () => {
  const catalogSnapshot = {
    installedWrappers: [
      {
        id: 'blast-wrapper',
        packageId: 'blast',
        title: 'Installed BLAST+ Wrapper',
        summary: 'Local BLAST wrapper',
        tags: ['blast', 'ncbi-blast']
      },
      {
        id: 'samtools',
        title: 'SAMtools Wrapper',
        summary: 'Installed SAMtools wrapper',
        tags: ['bam']
      }
    ],
    catalogPackages: [
      {
        type: 'wrapper',
        id: 'blast',
        title: 'Catalog BLAST+',
        summary: 'Should be deduped by installed packageId'
      },
      {
        type: 'wrapper',
        id: 'fastqc',
        title: 'FastQC Wrapper',
        summary: 'Quality control for FASTQ'
      },
      {
        type: 'wrapper',
        id: 'blast-blastn',
        title: 'BLASTN Subcommand Wrapper',
        summary: 'Nucleotide BLAST'
      },
      {
        type: 'skill',
        id: 'fastp',
        title: 'Fastp Skill',
        summary: 'Non-wrapper skill must be ignored'
      },
      {
        type: 'wrapper',
        id: 'bwa',
        title: 'BWA Wrapper',
        summary: 'Short read aligner'
      }
    ]
  }

  // Matches installed wrapper via alias + conda prefix/version + script suffix, dedupes catalog `blast`
  const blastMatches = matchWrapperCapabilitiesForTerms(
    ['bioconda::update_blastdb.pl>=2.14', 'blastn'],
    { catalogSnapshot }
  )
  assert.ok(blastMatches.some((m) => m.id === 'blast-wrapper' && m.installed === true))
  assert.equal(
    blastMatches.some((m) => m.id === 'blast' && m.installed === false),
    false
  )
  assert.ok(blastMatches.some((m) => m.id === 'blast-blastn' && m.installed === false))

  // Ignores non-wrapper `skill` (`fastp`) and matches wrapper `fastqc` and `samtools`
  const multiMatches = matchWrapperCapabilitiesForTerms(
    ['conda-forge::fastp=0.23', 'bioconda::fastqc>=0.12', 'samtools=1.19'],
    { catalogSnapshot }
  )
  assert.equal(
    multiMatches.some((m) => m.id === 'fastp'),
    false
  )
  assert.ok(multiMatches.some((m) => m.id === 'samtools' && m.installed === true))
  assert.ok(multiMatches.some((m) => m.id === 'fastqc' && m.installed === false))

  // Respects maxResults cap and handles empty/unrelated terms
  assert.equal(
    matchWrapperCapabilitiesForTerms(['blastn', 'samtools', 'fastqc', 'bwa'], {
      catalogSnapshot,
      maxResults: 2
    }).length,
    2
  )
  assert.deepEqual(
    matchWrapperCapabilitiesForTerms(['', 'nonexistent-pkg'], { catalogSnapshot }),
    []
  )

  // False-positive boundary: generic/short/English words must not match tool IDs by substring/prefix
  const boundaryCatalog = {
    installedWrappers: [
      { id: 'star', title: 'STAR Aligner', summary: 'Spliced read alignment' },
      { id: 'samtools-view', title: 'SAMtools view', summary: 'Filter BAM files' },
      { id: 'nf-core-rnaseq', title: 'nf-core/rnaseq', summary: 'RNA-seq pipeline' }
    ],
    catalogPackages: [
      { type: 'wrapper', id: 'blast-blastn', title: 'BLASTN', summary: 'Nucleotide BLAST' }
    ]
  }
  assert.deepEqual(
    matchWrapperCapabilitiesForTerms(['bl', 'core', 'view', 'start'], {
      catalogSnapshot: boundaryCatalog
    }),
    []
  )
  assert.equal(
    prerouteCapabilitiesForPrompt('start the analysis now', {
      snapshot: SAMPLE_SNAPSHOT,
      catalogSnapshot: boundaryCatalog
    }).some((hint) => hint.id === 'star'),
    false
  )
  assert.equal(
    prerouteCapabilitiesForPrompt('run star-fusion on reads', {
      snapshot: SAMPLE_SNAPSHOT,
      catalogSnapshot: boundaryCatalog
    }).some((hint) => hint.id === 'star'),
    true
  )

  // >=5-char English-word prefix extensions must not false-match tool IDs
  const wordCatalog = {
    installedWrappers: [
      { id: 'check', title: 'Check Tool', summary: 'Check wrapper' },
      { id: 'learn', title: 'Learn Wrapper', summary: 'Learn wrapper' },
      { id: 'iqtree', title: 'IQ-TREE', summary: 'Phylogeny inference' }
    ],
    catalogPackages: []
  }
  assert.deepEqual(
    matchWrapperCapabilitiesForTerms(['checkpoint', 'learning', 'learned'], {
      catalogSnapshot: wordCatalog
    }),
    []
  )
  assert.ok(
    matchWrapperCapabilitiesForTerms(['iqtree2'], { catalogSnapshot: wordCatalog }).some(
      (hint) => hint.id === 'iqtree'
    )
  )
})
