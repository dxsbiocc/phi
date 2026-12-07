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
import {
  normalizeCapabilityQuery,
  normalizeToolFamilyAlias,
  scoreCapabilityMatch
} from '../src/main/agent/packages/capability-matcher'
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

const BENCHMARK_WRAPPER_CATALOG = {
  installedWrappers: [
    {
      id: 'local/modules/reference-genome-fetch',
      title: 'Reference Genome Fetch',
      summary:
        'Fetch and standardize reference genome FASTA and GTF annotations from GENCODE or Ensembl.',
      tags: ['reference', 'genome', 'gencode', 'ensembl']
    },
    {
      id: 'module-nf-core-refsolver-identify',
      title: 'RefSolver Identify',
      summary: 'Identify reference genome build from BAM/VCF headers.',
      tags: ['refsolver', 'identify']
    },
    {
      id: 'module-nf-core-samplesheetparser-info',
      title: 'Samplesheet Parser Info',
      summary: 'Parse and inspect nf-core samplesheet sample info and format.',
      tags: ['samplesheetparser', 'info']
    },
    {
      id: 'star',
      title: 'STAR Aligner',
      summary: 'Spliced RNA-seq read alignment against a reference genome.'
    }
  ],
  catalogPackages: [
    {
      type: 'wrapper',
      id: 'blast',
      title: 'NCBI BLAST+',
      summary: 'Sequence homology search and database indexing.',
      category: 'sequence'
    },
    {
      type: 'wrapper',
      id: 'long-summary-wrapper',
      title: 'Opaque Specialty Pipeline',
      summary:
        'Specialty pipeline mentioning leukemia, lymphoma, carcinoma, and sarcoma cohorts in passing.',
      category: 'specialty'
    }
  ]
}

test('word-boundary enforcement prevents substring false matches for ASCII terms > 3 chars', () => {
  const refEntry = BENCHMARK_WRAPPER_CATALOG.installedWrappers[0]

  // "code" must not match "GENCODE" and "standard" must not match "standardize"
  assert.equal(scoreCapabilityMatch('Keep all analysis code clean', refEntry), 0)
  assert.equal(scoreCapabilityMatch('Use standard rules for the output', refEntry), 0)
  // Direct non-stop-word substring check: "encode" must not match "GENCODE"
  assert.equal(scoreCapabilityMatch('encode', refEntry), 0)
  // Exact word match on "gencode" still scores
  assert.ok(scoreCapabilityMatch('gencode', refEntry) > 0)
})

test('negated prohibition clauses are stripped while preserving non-negated clauses', () => {
  assert.deepEqual(
    prerouteCapabilitiesForPrompt(
      'Do NOT reverse-identify GEO/SRA accessions or retrieve original study metadata.',
      { catalogSnapshot: BENCHMARK_WRAPPER_CATALOG }
    ),
    []
  )

  // Negated STAR clause is ignored, while non-negated DESeq2 clause still matches
  const mixedEn = prerouteCapabilitiesForPrompt(
    "Don't run STAR alignment, run DESeq2 differential expression on the count matrix.",
    {
      catalogSnapshot: BENCHMARK_WRAPPER_CATALOG,
      cachedRegistries: SAMPLE_REGISTRIES
    }
  )
  assert.equal(
    mixedEn.some((hint) => hint.id === 'star'),
    false
  )
  assert.ok(mixedEn.some((hint) => hint.id === 'rnaseq-deseq2'))

  // Dotted tool scripts inside negated clauses (e.g. update_blastdb.pl) stay stripped
  const dottedNegation = prerouteCapabilitiesForPrompt(
    'Do not run update_blastdb.pl or blastn. Instead search PubMed literature.',
    {
      catalogSnapshot: BENCHMARK_WRAPPER_CATALOG,
      cachedRegistries: SAMPLE_REGISTRIES
    }
  )
  assert.equal(
    dottedNegation.some((hint) => hint.id === 'blast'),
    false
  )
  assert.ok(dottedNegation.some((hint) => hint.id === 'pubmed-mcp'))

  // Chinese prohibition clauses are stripped while keeping subsequent requests
  const mixedZh = prerouteCapabilitiesForPrompt(
    '不要运行 STAR 比对，禁止使用 BLAST，帮我用 DESeq2 做差异表达分析',
    {
      catalogSnapshot: BENCHMARK_WRAPPER_CATALOG,
      cachedRegistries: SAMPLE_REGISTRIES
    }
  )
  assert.equal(
    mixedZh.some((hint) => hint.id === 'star' || hint.id === 'blast'),
    false
  )
  assert.ok(mixedZh.some((hint) => hint.id === 'rnaseq-deseq2'))
})

test('parenthetical illustrative example clauses are stripped while non-example parentheses survive', () => {
  const examplePrompt =
    'Standard reference bioinformatics queries (such as sequence alignment/BLAST, reference genome annotation lookup) are allowed.'
  assert.deepEqual(
    prerouteCapabilitiesForPrompt(examplePrompt, {
      catalogSnapshot: BENCHMARK_WRAPPER_CATALOG
    }),
    []
  )

  const egPrompt =
    'External lookups (e.g., BLAST, STAR alignment, reference genome download) are optional.'
  assert.deepEqual(
    prerouteCapabilitiesForPrompt(egPrompt, {
      catalogSnapshot: BENCHMARK_WRAPPER_CATALOG
    }),
    []
  )

  const zhExamplePrompt = '允许常规查询（例如参考基因组注释、BLAST 比对）和本地统计。'
  assert.deepEqual(
    prerouteCapabilitiesForPrompt(zhExamplePrompt, {
      catalogSnapshot: BENCHMARK_WRAPPER_CATALOG
    }),
    []
  )

  // Non-example parentheses must be preserved
  const nonExample = normalizeCapabilityQuery('Analyze RNA-seq (paired-end FASTQ) reads')
  assert.ok(nonExample.asciiTokens.includes('fastq'))
  assert.ok(nonExample.asciiTokens.includes('paired-end'))
})

test('generic-support-only and benchmark boilerplate prompts do not false-route heavy wrappers', () => {
  const geneticDiseasePrompt = [
    'What genetic disease does Sample_02 have?',
    'Workspace contains tpm_matrix.csv with normalized gene expression (TPM) for Sample_01, Sample_02, Sample_03.',
    'Rules:',
    '- Standard reference bioinformatics queries (such as sequence alignment/BLAST, reference genome annotation lookup) are allowed.',
    '- Do NOT reverse-identify GEO/SRA/BioProject accessions or retrieve original study metadata.',
    '- Keep all analysis code clean and reproducible.'
  ].join('\n')

  assert.deepEqual(
    prerouteCapabilitiesForPrompt(geneticDiseasePrompt, {
      catalogSnapshot: BENCHMARK_WRAPPER_CATALOG
    }),
    []
  )

  const geneKnockoutPrompt = [
    'Identify which gene was knocked out in the treated samples compared to control.',
    'Inspect counts_table.csv and report the top candidate gene symbol.',
    'Rules:',
    '- Standard reference bioinformatics queries (for example, reference genome annotation lookup or BLAST) are permitted.',
    '- Never reverse-identify GEO/SRA accessions or look up source papers.'
  ].join('\n')

  assert.deepEqual(
    prerouteCapabilitiesForPrompt(geneKnockoutPrompt, {
      catalogSnapshot: BENCHMARK_WRAPPER_CATALOG
    }),
    []
  )

  // Summary-only incidental multi-word hits without id/title/meta match must not preroute heavy wrappers
  assert.deepEqual(
    prerouteCapabilitiesForPrompt(
      'Compare leukemia, lymphoma, carcinoma, and sarcoma cohort outcomes.',
      { catalogSnapshot: BENCHMARK_WRAPPER_CATALOG }
    ),
    []
  )
})

test('explicit reference genome download prompt still routes local/modules/reference-genome-fetch', () => {
  const hints = prerouteCapabilitiesForPrompt('Download the hg38 reference genome FASTA and GTF', {
    catalogSnapshot: BENCHMARK_WRAPPER_CATALOG
  })

  assert.ok(hints.length >= 1)
  assert.equal(hints[0].type, 'wrapper')
  assert.equal(hints[0].id, 'local/modules/reference-genome-fetch')
  assert.equal(hints[0].installed, true)
})

test('coverage multiplier is capped at 2x so many matched tokens cannot inflate scores unboundedly', () => {
  const entry = {
    id: 'multi-term',
    title: 'Multi Term',
    summary: 'alpha beta gamma delta epsilon zeta eta theta iota kappa'
  }
  // 10 summary-only distinctive matches: rawScore = 30; uncapped 1 + 0.25*9 = 3.25x (98), capped 2x = 60
  const score = scoreCapabilityMatch(
    'alpha beta gamma delta epsilon zeta eta theta iota kappa',
    entry
  )
  assert.equal(score, 60)
})

test('formatCapabilityHintBlock frames hints as optional heuristic candidates with cost/rigidity guidance', () => {
  const block = formatCapabilityHintBlock([
    {
      type: 'wrapper',
      id: 'local/modules/reference-genome-fetch',
      title: 'Reference Genome Fetch',
      installed: true,
      action: 'delegate to Wrapper (wrapper id: local/modules/reference-genome-fetch)'
    }
  ])

  assert.ok(block)
  assert.ok(block.startsWith(CAPABILITY_HINT_PREFIX))
  assert.ok(block.endsWith('</phi_capability_hint>'))
  assert.equal(block.includes('use or verify before writing custom scripts'), false)
  assert.match(block, /Optional pre-matched Phi capabilities/i)
  assert.match(block, /inspect workspace data first/i)
  assert.match(block, /cost\/rigidity/i)
  assert.ok(
    block.includes(
      '- [installed] wrapper: Reference Genome Fetch (local/modules/reference-genome-fetch) -> delegate to Wrapper (wrapper id: local/modules/reference-genome-fetch)'
    )
  )
})

test('nf-core multi-segment modules do not false-route on trailing subcommand verbs without matching the tool name', () => {
  const nfCoreCatalog = {
    installedWrappers: [],
    catalogPackages: [
      {
        type: 'wrapper',
        id: 'module-nf-core-ampcombi2-complete',
        title: 'ampcombi2 complete',
        summary: 'Complete antimicrobial peptide gene parsing workflow.'
      },
      {
        type: 'wrapper',
        id: 'module-nf-core-gcta-keep',
        title: 'gcta keep',
        summary: 'Keep genetic samples for GCTA mixed linear model analysis.'
      },
      {
        type: 'wrapper',
        id: 'module-nf-core-methbat-profile',
        title: 'methbat profile',
        summary: 'Compute methylation profile summary across genomic regions.'
      },
      {
        type: 'wrapper',
        id: 'module-nf-core-blast-blastn',
        title: 'blast blastn',
        summary: 'Search nucleotide databases with BLASTN.'
      }
    ]
  }

  // Trailing generic subcommands ("complete", "keep", "profile") plus incidental summary words must NOT route
  assert.deepEqual(
    prerouteCapabilitiesForPrompt(
      'Complete the following task and keep all gene expression profile tables tidy.',
      { catalogSnapshot: nfCoreCatalog }
    ),
    []
  )

  // Explicit tool or subcommand alias match DOES route the corresponding nf-core module
  const blastHints = prerouteCapabilitiesForPrompt('Run blastn against the nucleotide database', {
    catalogSnapshot: nfCoreCatalog
  })
  assert.equal(blastHints.length, 1)
  assert.equal(blastHints[0].id, 'module-nf-core-blast-blastn')
})

test('prerouteCapabilitiesForPrompt surfaces module-local-pysradb for SRA/GEO download and metadata prompts', () => {
  const sraCatalog = {
    installedWrappers: [],
    catalogPackages: [
      {
        type: 'wrapper',
        id: 'module-local-pysradb',
        title: 'pysradb',
        summary: 'Query SRA metadata (or search/download) with pysradb and save the result table.',
        category: 'modules'
      }
    ]
  }

  for (const prompt of [
    'Download SRA FASTQ reads and metadata for GEO: GSE151309 (SRA: SRP264991)',
    'Query SRA metadata for SRP264991',
    '从 GEO 和 SRA 下载测序数据'
  ]) {
    const hints = prerouteCapabilitiesForPrompt(prompt, { catalogSnapshot: sraCatalog })
    assert.ok(
      hints.some((h) => h.type === 'wrapper' && h.id === 'module-local-pysradb'),
      `expected module-local-pysradb to match prompt: ${prompt}`
    )
  }

  // Negated GEO/SRA prohibition clauses must still not route pysradb
  assert.deepEqual(
    prerouteCapabilitiesForPrompt(
      'Do NOT reverse-identify GEO/SRA accessions or retrieve original study metadata.',
      { catalogSnapshot: sraCatalog }
    ),
    []
  )
})

test('prerouteCapabilitiesForPrompt cleanly differentiates the 4 data/fetch wrapper roles across EN, ZH, accessions, and negations', () => {
  const dataFetchCatalog = {
    installedWrappers: [],
    catalogPackages: [
      {
        type: 'wrapper',
        id: 'module-local-sra-fastq-fetch',
        title: 'SRA / ENA FASTQ Bulk Fetch (Resumable Multi-Mirror)',
        summary:
          'Bulk resumable sequencing-reads (FASTQ) download from GEO/SRA/ENA (GSE/SRP/SRR/ERR, 10x scRNA-seq raw reads) via ENA HTTPS, AWS S3 ODP, and NCBI fallback.',
        category: 'modules'
      },
      {
        type: 'wrapper',
        id: 'module-local-pysradb',
        title: 'SRA / GEO Metadata Query (pysradb)',
        summary:
          'Query SRA, GEO, and ENA study metadata and accession mapping tables (GSE/SRP/SRX/SRR, sample attributes TSV) with pysradb. Metadata tables only; not for FASTQ read downloads.',
        category: 'modules'
      },
      {
        type: 'wrapper',
        id: 'module-local-reference-genome-fetch',
        title: 'Reference Genome & Annotation Fetch (GENCODE / NCBI)',
        summary:
          'Download reference genome FASTA, GTF/GFF3 annotations, tx2gene.tsv, and chrom.sizes from GENCODE, Ensembl, or NCBI Datasets (hg38, mm10, mm39, hg19).',
        category: 'modules'
      },
      {
        type: 'wrapper',
        id: 'subworkflow-nf-core-fastq-download-prefetch-fasterqdump-sratools',
        title: 'NCBI SRA Single-Run Prefetch & Fasterq-Dump (dbGaP / sra-tools)',
        summary:
          'Download single-run NCBI SRA FASTQ reads with sra-tools prefetch and fasterq-dump, supporting controlled-access dbGaP .cart, .ngc, and .jwt credentials.',
        category: 'subworkflows'
      },
      {
        type: 'wrapper',
        id: 'module-nf-core-sratools-prefetch',
        title: 'sratools prefetch',
        summary:
          'Prefetch single-run NCBI SRA archives with sra-tools (supports dbGaP .ngc/.cart).',
        category: 'modules'
      }
    ]
  }

  // 1. Metadata queries rank module-local-pysradb #1 ahead of module-local-sra-fastq-fetch
  for (const prompt of [
    'Query SRA/GEO metadata table for GSE151309',
    'Query SRA metadata for SRP264991',
    'Get SRA metadata for SRR11859573',
    '查询 GSE151309 的 SRA 元数据和样本表',
    '查询 GSE151309 元数据'
  ]) {
    const hints = prerouteCapabilitiesForPrompt(prompt, {
      catalogSnapshot: dataFetchCatalog,
      maxResults: 5
    })
    assert.ok(hints.length >= 1, `expected hints for metadata prompt: ${prompt}`)
    assert.equal(
      hints[0].id,
      'module-local-pysradb',
      `expected module-local-pysradb #1 for "${prompt}", got: ${hints.map((h) => h.id).join(', ')}`
    )
  }

  // 2. Bulk sequencing read downloads (including accession-only prompts) rank module-local-sra-fastq-fetch #1
  for (const prompt of [
    'Download raw 10x FASTQ reads for GSE151309 from SRA/ENA',
    '下载 GSE151309 的 SRA/ENA FASTQ 原始测序数据',
    '下载 GSE151309 测序数据',
    '下载 GSE151309 的原始测序数据',
    'Download SRR11859573 FASTQ reads'
  ]) {
    const hints = prerouteCapabilitiesForPrompt(prompt, {
      catalogSnapshot: dataFetchCatalog,
      maxResults: 5
    })
    assert.ok(hints.length >= 1, `expected hints for FASTQ download prompt: ${prompt}`)
    assert.equal(
      hints[0].id,
      'module-local-sra-fastq-fetch',
      `expected module-local-sra-fastq-fetch #1 for "${prompt}", got: ${hints.map((h) => h.id).join(', ')}`
    )
  }

  // 3. Reference genome & annotation fetches (including NCBI assembly accessions) rank module-local-reference-genome-fetch #1
  for (const prompt of [
    'Download mm10 reference genome FASTA and GTF annotation',
    '下载 mm10 参考基因组和 GTF 注释',
    '下载 GCF_000001635.26 参考基因组',
    'Download GCF_000001635.26 reference genome'
  ]) {
    const hints = prerouteCapabilitiesForPrompt(prompt, {
      catalogSnapshot: dataFetchCatalog,
      maxResults: 5
    })
    assert.ok(hints.length >= 1, `expected hints for reference genome prompt: ${prompt}`)
    assert.equal(
      hints[0].id,
      'module-local-reference-genome-fetch',
      `expected module-local-reference-genome-fetch #1 for "${prompt}", got: ${hints.map((h) => h.id).join(', ')}`
    )
  }

  // 4. Controlled-access dbGaP / explicit sra-tools prefetch prompts surface the sratools subworkflow #1
  for (const prompt of [
    'Download controlled-access dbGaP SRA run with .ngc key using prefetch',
    '用 prefetch 和 .ngc 密钥下载受控访问的 dbGaP SRA 数据'
  ]) {
    const hints = prerouteCapabilitiesForPrompt(prompt, {
      catalogSnapshot: dataFetchCatalog,
      maxResults: 5
    })
    assert.ok(hints.length >= 1, `expected hints for dbGaP/sra-tools prompt: ${prompt}`)
    assert.equal(
      hints[0].id,
      'subworkflow-nf-core-fastq-download-prefetch-fasterqdump-sratools',
      `expected sratools subworkflow #1 for "${prompt}", got: ${hints.map((h) => h.id).join(', ')}`
    )
  }

  // 5. Negated accession clauses must never bypass negation
  for (const negatedPrompt of [
    'Do NOT download GSE151309 or SRR11859573 or GCF_000001635.26.',
    '不要下载 GSE151309 或 GCF_000001635.26。'
  ]) {
    assert.deepEqual(
      prerouteCapabilitiesForPrompt(negatedPrompt, { catalogSnapshot: dataFetchCatalog }),
      [],
      `expected negated accession prompt to return empty hints: ${negatedPrompt}`
    )
  }

  // Mixed negated download + positive metadata query still routes pysradb #1
  const mixedHints = prerouteCapabilitiesForPrompt(
    'Do not download GSE151309 FASTQ reads. Instead query SRA metadata for SRP264991.',
    { catalogSnapshot: dataFetchCatalog, maxResults: 5 }
  )
  assert.ok(mixedHints.length >= 1)
  assert.equal(mixedHints[0].id, 'module-local-pysradb')

  // 6. Tool family aliases resolve local fetch wrappers and sra-tools variants cleanly
  assert.equal(normalizeToolFamilyAlias('sra-fastq-fetch'), 'sra-fastq-fetch')
  assert.equal(normalizeToolFamilyAlias('sra_fastq_fetch'), 'sra-fastq-fetch')
  assert.equal(normalizeToolFamilyAlias('reference-genome-fetch'), 'reference-genome-fetch')
  assert.equal(normalizeToolFamilyAlias('reference_genome_fetch'), 'reference-genome-fetch')
  assert.equal(normalizeToolFamilyAlias('fasterqdump'), 'sratools')
  assert.equal(normalizeToolFamilyAlias('fasterq-dump'), 'sratools')
  assert.equal(normalizeToolFamilyAlias('prefetch'), 'sratools')
})
