import assert from 'node:assert/strict'
import test from 'node:test'

import { discoverTaskCapabilities } from '../src/main/agent/engine/phi-extension/lib/capability-discovery'
import type {
  CatalogCapabilityEntry,
  DiscoveryContext
} from '../src/main/agent/engine/phi-extension/lib/capability-discovery-types'
import {
  inferModuleFamilyAndOperation,
  inferWrapperKind
} from '../src/main/agent/packages/capability-index-store'
import {
  createCapabilitySearchSessionState,
  formatCapabilitySearchResultForModel
} from '../src/main/agent/packages/capability-search-state'
import {
  createCapabilityService,
  type CapabilityService
} from '../src/main/agent/packages/capability-service'
import { buildCapabilityTools } from '../src/main/agent/packages/capability-tools'
import type {
  LocalRegistry,
  RegistryPackageEntry
} from '../src/main/agent/packages/installer-types'
import { rankWrapperEntries } from '../src/main/agent/wrappers/composition/search'

function makeWrapperEntry(
  id: string,
  title: string,
  summary: string,
  extra?: { category?: string; tools?: string[] }
): RegistryPackageEntry {
  return {
    type: 'wrapper',
    id,
    version: '1.0.0',
    title,
    summary,
    ...(extra?.category ? { category: extra.category } : {}),
    ...(extra?.tools ? { tools: extra.tools } : {}),
    sha256: '0'.repeat(64),
    size: 1024,
    archive: `${id}.tar.gz`
  } as RegistryPackageEntry
}

const CONTROL_GROUP_REGISTRY: LocalRegistry = {
  id: 'phi-packages',
  dir: '/tmp/phi-typed-search-registry',
  schemaVersion: 1,
  generatedAt: '2026-04-20T00:00:00Z',
  kind: 'official',
  trust: 'official',
  packages: [
    makeWrapperEntry(
      'module-nf-core-samtools-sort',
      'Samtools Sort',
      'Sort BAM/SAM/CRAM alignment files by coordinate or read name using samtools',
      { category: 'modules', tools: ['samtools'] }
    ),
    makeWrapperEntry(
      'module-nf-core-samtools-flagstat',
      'Samtools Flagstat',
      'Count alignments in a BAM/CRAM/SAM file for each FLAG type.',
      { category: 'modules', tools: ['samtools'] }
    ),
    makeWrapperEntry(
      'module-nf-core-sambamba-flagstat',
      'Sambamba Flagstat',
      'Summarise read flags with sambamba flagstat.',
      { category: 'modules', tools: ['sambamba'] }
    ),
    makeWrapperEntry(
      'module-nf-core-samtools-index',
      'Samtools Index',
      'Create BAI/CSI index for a coordinate-sorted BAM file using samtools index',
      { category: 'modules', tools: ['samtools'] }
    ),
    makeWrapperEntry(
      'module-nf-core-samtools-stats',
      'Samtools Stats',
      'Generate comprehensive BAM alignment statistics with samtools stats',
      { category: 'modules', tools: ['samtools'] }
    ),
    makeWrapperEntry(
      'module-nf-core-bcftools-sort',
      'Bcftools Sort',
      'Sort VCF/BCF variant files using bcftools sort',
      { category: 'modules', tools: ['bcftools'] }
    ),
    makeWrapperEntry(
      'module-nf-core-bowtie-align',
      'Bowtie Align',
      'Align short reads using Bowtie 1',
      { category: 'modules', tools: ['bowtie'] }
    ),
    makeWrapperEntry(
      'module-nf-core-bowtie2-align',
      'Bowtie2 Align',
      'Align sequencing reads to reference genome using Bowtie2',
      { category: 'modules', tools: ['bowtie2'] }
    ),
    makeWrapperEntry(
      'module-nf-core-fastqc',
      'FastQC',
      'Run FastQC quality control report on raw or trimmed FASTQ reads without trimming',
      { category: 'modules', tools: ['fastqc'] }
    ),
    makeWrapperEntry(
      'subworkflow-nf-core-bam-sort-stats-samtools',
      'BAM Sort and Stats (Samtools)',
      'Sort BAM, create BAI index, and run samtools stats, flagstat, and idxstats',
      { category: 'subworkflows', tools: ['samtools'] }
    ),
    makeWrapperEntry(
      'subworkflow-nf-core-bam-stats-samtools',
      'BAM Stats (Samtools)',
      'Run samtools stats, flagstat, and idxstats on an already sorted and indexed BAM',
      { category: 'subworkflows', tools: ['samtools'] }
    ),
    makeWrapperEntry(
      'subworkflow-nf-core-fastq-trim-fastp-fastqc',
      'FASTQ Trim Fastp FastQC',
      'Trim adapters with fastp and run FastQC quality control report on trimmed FASTQ reads',
      { category: 'subworkflows', tools: ['fastp', 'fastqc'] }
    ),
    makeWrapperEntry(
      'module-nf-core-mafft-align',
      'MAFFT Align',
      'Multiple sequence alignment with MAFFT module',
      { category: 'modules', tools: ['mafft'] }
    ),
    makeWrapperEntry(
      'subworkflow-nf-core-mafft-align',
      'MAFFT Align',
      'Multi-step multiple sequence alignment subworkflow with MAFFT',
      { category: 'subworkflows', tools: ['mafft'] }
    ),
    makeWrapperEntry(
      'workflow-nf-core-rna-seq',
      'nf-core/rnaseq',
      'End-to-end bulk RNA-seq alignment, quantification, and QC workflow',
      { category: 'workflows', tools: ['star', 'salmon', 'fastqc'] }
    )
  ]
}

function createTestService(): CapabilityService {
  return createCapabilityService({
    agentDir: '/tmp/phi-v6-typed-search-nonexistent',
    appVersion: '1.0.0',
    listInstalled: () => [],
    loadRegistries: async () => ({ registries: [CONTROL_GROUP_REGISTRY], errors: [] }),
    confirm: async () => true
  })
}

const CTX = { originSessionId: 'sess-v6', toolCallId: 'tc-1' }

test('pure Chinese wrapper query does not degrade into listing all wrappers', () => {
  const catalog = CONTROL_GROUP_REGISTRY.packages.map((p) => ({
    manifest: { id: p.id, name: p.title, summary: p.summary }
  }))
  const zhOnly = rankWrapperEntries(catalog, '单细胞')
  assert.equal(
    zhOnly.entries.length,
    0,
    'non-matching Chinese query must return 0 entries, not all'
  )
  assert.equal(zhOnly.unmatchedWords.includes('单细胞'), true)

  const blank = rankWrapperEntries(catalog, '   ')
  assert.equal(blank.entries.length, catalog.length, 'blank query still lists all')
})

test('v6 §4.2 Module Family->Operation lookup, family browse, typo guard, and compound family preservation', async () => {
  const svc = createTestService()

  // 1. Single-step sort -> module samtools-sort #1
  const sortRes = await svc.search(
    { runtimeSessionId: 'sess-v6', type: 'wrapper', query: '用 samtools，只排序这个 BAM' },
    CTX
  )
  assert.equal(sortRes.candidates[0]?.id, 'module-nf-core-samtools-sort')
  assert.equal(sortRes.candidates[0]?.wrapperKind, 'module')
  assert.equal(sortRes.candidates[0]?.familyId, 'samtools')
  assert.ok(sortRes.candidates[0]?.detailRef)

  // 2. Typo `samtols sort` -> suggests samtools family and NEVER returns bcftools-sort
  const typoRes = await svc.search(
    { runtimeSessionId: 'sess-v6', type: 'wrapper', query: 'samtols sort' },
    CTX
  )
  assert.equal(typoRes.didYouMeanFamily, 'samtools')
  assert.equal(typoRes.candidates[0]?.id, 'module-nf-core-samtools-sort')
  assert.equal(
    typoRes.candidates.some((c) => c.id === 'module-nf-core-bcftools-sort'),
    false,
    'must never cross-family substitute bcftools-sort for samtols sort'
  )

  // 3. Family browse `samtools` returns familyOverview (operations + totalVisible) and nextCursor when limit < totalVisible (§6.1)
  const browseRes = await svc.search(
    { runtimeSessionId: 'sess-v6', type: 'wrapper', query: 'samtools', limit: 2 },
    CTX
  )
  assert.equal(browseRes.familyOverview?.familyId, 'samtools')
  assert.equal(browseRes.familyOverview?.totalVisible, 4)
  assert.ok(browseRes.nextCursor, 'family browse with limit < totalVisible must return nextCursor')

  // 4. Standard multi-hit search with limit < total returns cursor pagination without duplicates
  const alignPage1 = await svc.search(
    { runtimeSessionId: 'sess-v6', type: 'wrapper', query: 'align', limit: 2 },
    CTX
  )
  assert.equal(alignPage1.candidates.length, 2)
  assert.ok(alignPage1.nextCursor, 'multi-hit search with limit < total must return nextCursor')
  const page2 = await svc.search(
    { runtimeSessionId: 'sess-v6', cursor: alignPage1.nextCursor },
    CTX
  )
  assert.ok(page2.candidates.length >= 1)
  const page1Ids = new Set(alignPage1.candidates.map((c) => c.id))
  for (const c of page2.candidates) {
    assert.equal(page1Ids.has(c.id), false, 'cursor page 2 must not repeat page 1 items')
  }

  // 5. Explicit familyId + Chinese query `只看 flagstat`
  const flagRes = await svc.search(
    {
      runtimeSessionId: 'sess-v6',
      type: 'wrapper',
      wrapperKind: 'module',
      familyId: 'samtools',
      query: '只看 flagstat'
    },
    CTX
  )
  assert.equal(flagRes.candidates[0]?.id, 'module-nf-core-samtools-flagstat')

  // 6. Compound family `bowtie2` is not conflated with `bowtie`
  const bowtie2Res = await svc.search(
    { runtimeSessionId: 'sess-v6', type: 'wrapper', query: 'bowtie2 align' },
    CTX
  )
  assert.equal(bowtie2Res.candidates[0]?.id, 'module-nf-core-bowtie2-align')
  assert.equal(bowtie2Res.candidates[0]?.familyId, 'bowtie2')
})

test('v6 §4.3 Subworkflow stage disambiguation control group and same-title type conflict', async () => {
  const svc = createTestService()

  // 1. Sort + index + stats/flagstat/idxstats -> bam-sort-stats-samtools
  const fullBam = await svc.search(
    {
      runtimeSessionId: 'sess-v6',
      type: 'wrapper',
      query: '这个 BAM 要排序、建索引并出 stats、flagstat、idxstats'
    },
    CTX
  )
  assert.equal(fullBam.candidates[0]?.id, 'subworkflow-nf-core-bam-sort-stats-samtools')

  // 2. Already sorted + indexed BAM -> bam-stats-samtools, excluding bam-sort-stats-samtools
  const statsOnly = await svc.search(
    {
      runtimeSessionId: 'sess-v6',
      type: 'wrapper',
      wrapperKind: 'subworkflow',
      query: '已有排序和索引，只补三份统计',
      inputs: ['sorted BAM', 'index'],
      outputs: ['stats', 'flagstat', 'idxstats']
    },
    CTX
  )
  assert.equal(statsOnly.candidates[0]?.id, 'subworkflow-nf-core-bam-stats-samtools')
  assert.equal(
    statsOnly.candidates.some((c) => c.id === 'subworkflow-nf-core-bam-sort-stats-samtools'),
    false,
    'must exclude re-sorting subworkflow when BAM is already sorted'
  )

  // 3. Only flagstat (unnamed family) -> canonical samtools-flagstat #1 even when sambamba repeats flagstat
  const onlyFlagstat = await svc.search(
    { runtimeSessionId: 'sess-v6', type: 'wrapper', query: '只补 flagstat' },
    CTX
  )
  assert.equal(onlyFlagstat.candidates[0]?.id, 'module-nf-core-samtools-flagstat')

  // 3b. Explicit sambamba flagstat -> sambamba-flagstat #1
  const explicitSambamba = await svc.search(
    { runtimeSessionId: 'sess-v6', type: 'wrapper', query: 'sambamba flagstat' },
    CTX
  )
  assert.equal(explicitSambamba.candidates[0]?.id, 'module-nf-core-sambamba-flagstat')

  // 3c. Explicit tool prohibition (`不要用 fastp，只要 fastqc`) -> excludes fastp subworkflow
  const noFastp = await svc.search(
    { runtimeSessionId: 'sess-v6', type: 'wrapper', query: '不要用 fastp，只要 fastqc' },
    CTX
  )
  assert.equal(noFastp.candidates[0]?.id, 'module-nf-core-fastqc')
  assert.equal(
    noFastp.candidates.some((c) => /fastp/i.test(c.id)),
    false,
    'explicitly prohibited tool fastp must be excluded'
  )

  // 3d. Operation typo dist-2 (`flgasat` -> `flagstat`) recovers within explicit family
  const opTypo = await svc.search(
    {
      runtimeSessionId: 'sess-v6',
      type: 'wrapper',
      wrapperKind: 'module',
      familyId: 'samtools',
      query: 'flgasat'
    },
    CTX
  )
  assert.equal(opTypo.candidates[0]?.id, 'module-nf-core-samtools-flagstat')

  // 4. Only FastQC, no trimming -> module fastqc #1, excludes fastq-trim-fastp-fastqc
  const fastqcOnly = await svc.search(
    { runtimeSessionId: 'sess-v6', type: 'wrapper', query: '只出 FastQC 报告，不做剪切' },
    CTX
  )
  assert.equal(fastqcOnly.candidates[0]?.id, 'module-nf-core-fastqc')
  assert.equal(
    fastqcOnly.candidates.some((c) => c.id === 'subworkflow-nf-core-fastq-trim-fastp-fastqc'),
    false,
    'must exclude trimming subworkflow when user prohibits trimming'
  )

  // 5. Fastp trim + FastQC -> subworkflow fastq-trim-fastp-fastqc #1
  const trimAndFastqc = await svc.search(
    {
      runtimeSessionId: 'sess-v6',
      type: 'wrapper',
      query: '需要 fastp 剪切和剪切后的 FastQC 报告'
    },
    CTX
  )
  assert.equal(trimAndFastqc.candidates[0]?.id, 'subworkflow-nf-core-fastq-trim-fastp-fastqc')

  // 6. Same-title different-type collision: module-nf-core-mafft-align vs subworkflow-nf-core-mafft-align
  const mafftMod = await svc.search(
    { runtimeSessionId: 'sess-v6', type: 'wrapper', wrapperKind: 'module', query: 'mafft align' },
    CTX
  )
  assert.equal(mafftMod.candidates[0]?.id, 'module-nf-core-mafft-align')
  assert.equal(mafftMod.candidates[0]?.wrapperKind, 'module')

  const mafftSub = await svc.search(
    {
      runtimeSessionId: 'sess-v6',
      type: 'wrapper',
      wrapperKind: 'subworkflow',
      query: 'mafft align'
    },
    CTX
  )
  assert.equal(mafftSub.candidates[0]?.id, 'subworkflow-nf-core-mafft-align')
  assert.equal(mafftSub.candidates[0]?.wrapperKind, 'subworkflow')
})

test('v6 §6.1 parameter conflict validation and detailRef read-only lookup', async () => {
  const svc = createTestService()

  await assert.rejects(
    () =>
      svc.search(
        { runtimeSessionId: 'sess-v6', type: 'mcp', wrapperKind: 'module', query: 'pubmed' },
        CTX
      ),
    /参数冲突/
  )
  await assert.rejects(
    () =>
      svc.search(
        {
          runtimeSessionId: 'sess-v6',
          type: 'wrapper',
          wrapperKind: 'workflow',
          familyId: 'samtools',
          query: 'rnaseq'
        },
        CTX
      ),
    /参数冲突/
  )
  await assert.rejects(
    () =>
      svc.search(
        { runtimeSessionId: 'sess-v6', detail: 'cap:v6:wrapper:x', query: 'samtools' },
        CTX
      ),
    /参数冲突/
  )

  const searchRes = await svc.search(
    { runtimeSessionId: 'sess-v6', type: 'wrapper', query: 'workflow-nf-core-rna-seq' },
    CTX
  )
  const detailRef = searchRes.candidates[0]?.detailRef
  assert.ok(detailRef)

  const detailRes = await svc.search({ runtimeSessionId: 'sess-v6', detail: detailRef }, CTX)
  assert.equal(detailRes.detail?.id, 'workflow-nf-core-rna-seq')
  assert.equal(detailRes.detail?.wrapperKind, 'workflow')
  assert.ok(JSON.stringify(detailRes.detail).length <= 2000)

  // Redundant filter hints alongside detail (without query/cursor) are tolerated so LLMs do not waste a self-correction turn
  const detailWithRedundantType = await svc.search(
    { runtimeSessionId: 'sess-v6', detail: detailRef, type: 'wrapper' },
    CTX
  )
  assert.equal(detailWithRedundantType.detail?.id, 'workflow-nf-core-rna-seq')
})

test('v6 §5.5 L1 <phi_task_candidates> delivers concise summary directly', () => {
  const catalog: CatalogCapabilityEntry[] = [
    {
      ref: { kind: 'wrapper', id: 'nf-core/workflows/scrnaseq', source: 'official_package' },
      title: 'nf-core/scrnaseq',
      summary: 'Single-cell RNA-seq quantification with STARsolo, Alevin, and Kallisto',
      wrapperKind: 'workflow',
      aliases: ['starsolo', 'scrnaseq'],
      tags: ['single-cell', 'fastq'],
      generation: 'g1',
      executionLocality: 'target_bound',
      installed: true
    }
  ]
  const ctx: DiscoveryContext = {
    projectId: 'p1',
    taskGoal: 'Quantify 10x single-cell RNA-seq FASTQ files with STARsolo',
    role: 'main',
    mode: 'direct',
    executionHost: 'local',
    platform: 'darwin',
    catalogGeneration: 'g1',
    permissionVersion: 1,
    envFingerprint: 'e1',
    registeredTools: ['Wrapper', 'capability_search']
  }
  const delivery = discoverTaskCapabilities({ catalog, context: ctx, mode: 'inject' })
  assert.equal(delivery.delivered.length, 1)
  assert.ok(
    delivery.delivered[0]?.summary?.includes('STARsolo'),
    'L1 candidate must carry concise summary directly'
  )
  assert.equal(delivery.delivered[0]?.wrapperKind, 'workflow')
  assert.ok(delivery.injectedBlock?.includes('"summary":'))
})

test('capability-matcher: compound joining (ATAC-seq -> atacseq) and Chinese domain concepts', async () => {
  const registry: LocalRegistry = {
    id: 'phi-packages',
    dir: '/tmp/phi-matcher-registry',
    schemaVersion: 1,
    generatedAt: '2026-04-20T00:00:00Z',
    kind: 'official',
    trust: 'official',
    packages: [
      makeWrapperEntry(
        'workflow-nf-core-atacseq',
        'nf-core/atacseq',
        'Chromatin accessibility ATAC-seq alignment, peak calling, and QC pipeline'
      ),
      makeWrapperEntry(
        'workflow-nf-core-rna-seq',
        'nf-core/rnaseq',
        'Bulk RNA-seq quantification, alignment, and QC pipeline'
      ),
      {
        type: 'plugin',
        id: 'mendelian-randomization',
        version: '1.0.0',
        title: 'Mendelian Randomization',
        summary:
          'Two-sample Mendelian randomization and causal inference from GWAS summary statistics',
        sha256: '0'.repeat(64),
        size: 1024,
        archive: 'mendelian-randomization.tar.gz'
      } as RegistryPackageEntry,
      {
        type: 'plugin',
        id: 'gwas-analysis',
        version: '1.0.0',
        title: 'GWAS Analysis',
        summary: 'Genome-wide association study quality control and association testing',
        sha256: '0'.repeat(64),
        size: 1024,
        archive: 'gwas-analysis.tar.gz'
      } as RegistryPackageEntry,
      {
        type: 'skill',
        id: 'manuscript-polishing',
        version: '1.0.0',
        title: 'Manuscript Polishing',
        summary: 'Polish and tighten academic prose while preserving scientific facts',
        sha256: '0'.repeat(64),
        size: 1024,
        archive: 'manuscript-polishing.tar.gz'
      } as RegistryPackageEntry,
      {
        type: 'skill',
        id: 'manuscript-writing',
        version: '1.0.0',
        title: 'Manuscript Writing',
        summary: 'Draft and restructure scientific manuscript sections from evidence',
        sha256: '0'.repeat(64),
        size: 1024,
        archive: 'manuscript-writing.tar.gz'
      } as RegistryPackageEntry
    ]
  }

  const svc = createCapabilityService({
    agentDir: '/tmp/phi-v6-typed-search-nonexistent',
    appVersion: '1.0.0',
    listInstalled: () => [],
    loadRegistries: async () => ({ registries: [registry], errors: [] }),
    confirm: async () => true
  })

  const atacRes = await svc.search(
    { runtimeSessionId: 'sess-reg', type: 'wrapper', query: 'ATAC-seq 染色质开放性上游流程' },
    CTX
  )
  assert.equal(atacRes.candidates[0]?.id, 'workflow-nf-core-atacseq')

  const mrRes = await svc.search({ runtimeSessionId: 'sess-reg', query: '孟德尔随机化分析' }, CTX)
  assert.equal(mrRes.candidates[0]?.id, 'mendelian-randomization')

  const polishRes = await svc.search(
    { runtimeSessionId: 'sess-reg', query: '写一份英文科研论文润色' },
    CTX
  )
  assert.equal(polishRes.candidates[0]?.id, 'manuscript-polishing')
})

test('adversarial audit: slash-delimited wrapper IDs, single-use cursor, and 2000-char detail cap', () => {
  assert.equal(inferWrapperKind({ id: 'nf-core/workflows/rna-seq' }), 'workflow')
  assert.equal(inferWrapperKind({ id: 'nf-core/subworkflows/bam-qc-rnaseq' }), 'subworkflow')
  assert.equal(inferWrapperKind({ id: 'nf-core/modules/samtools-sort' }), 'module')
  assert.equal(inferWrapperKind({ id: 'local/workflows/wsi_pathology_cohort' }), 'workflow')
  const fam = inferModuleFamilyAndOperation('nf-core/modules/samtools-sort', 'module')
  assert.equal(fam.familyId, 'samtools')
  assert.equal(fam.operation, 'sort')

  const state = createCapabilitySearchSessionState(() => 'v6')
  const hugeTools = Array.from({ length: 80 }, (_, i) => `tool_name_with_long_suffix_${i}`)
  const ref = state.rememberDetail('s1', {
    candidateId: 'c1',
    type: 'mcp',
    id: 'huge-mcp',
    version: '1.0.0',
    title: 'Huge MCP',
    summary: 'A'.repeat(1900),
    source: 'official',
    trust: 'official',
    installed: true,
    enabled: true,
    size: 0,
    tools: hugeTools
  })
  const detail = state.getDetail('s1', ref)
  assert.ok(detail)
  assert.ok(JSON.stringify(detail).length <= 2000, 'detail payload must stay <= 2000 chars')
  assert.ok((detail.tools?.length ?? 0) <= 16)

  const cur = state.createCursor(
    's1',
    [
      {
        candidateId: 'c1',
        type: 'wrapper',
        id: 'w1',
        version: '1.0.0',
        title: 'w1',
        summary: 's',
        source: 'official',
        trust: 'official',
        installed: false,
        enabled: false,
        size: 0
      }
    ],
    1
  )
  const first = state.consumeCursor('s1', cur)
  assert.equal(first?.candidates.length, 1)
  const replay = state.consumeCursor('s1', cur)
  assert.equal(replay, undefined, 'cursor must be single-use')
})

test('round-4 audit: familyId-only browse without query and native Windows L1 wrapper filtering', async () => {
  const svc = createTestService()
  const familyBrowse = await svc.search(
    { runtimeSessionId: 'sess-r4', type: 'wrapper', familyId: 'samtools' } as never,
    CTX
  )
  assert.ok(familyBrowse.candidates.length >= 2)
  assert.ok(familyBrowse.candidates.every((c) => c.familyId === 'samtools'))

  const catalog: CatalogCapabilityEntry[] = [
    {
      ref: { kind: 'wrapper', id: 'nf-core/workflows/scrnaseq', source: 'official_package' },
      title: 'nf-core/scrnaseq',
      summary: 'Single-cell RNA-seq quantification with STARsolo',
      wrapperKind: 'workflow',
      aliases: ['starsolo', 'scrnaseq'],
      tags: ['single-cell', 'fastq'],
      generation: 'g1',
      executionLocality: 'target_bound',
      installed: true
    }
  ]
  const winCtx: DiscoveryContext = {
    projectId: 'p1',
    taskGoal: 'Quantify 10x single-cell RNA-seq FASTQ files with STARsolo',
    role: 'main',
    mode: 'direct',
    executionHost: 'local',
    platform: 'win32',
    catalogGeneration: 'g1',
    permissionVersion: 1,
    envFingerprint: 'win-native',
    registeredTools: ['Wrapper', 'capability_search']
  }
  const winDelivery = discoverTaskCapabilities({ catalog, context: winCtx, mode: 'inject' })
  assert.equal(
    winDelivery.delivered.length,
    0,
    'native Windows local host must not inject Nextflow wrappers into L1 candidates'
  )

  const sshDelivery = discoverTaskCapabilities({
    catalog: [{ ...catalog[0], platforms: ['linux'] }],
    context: { ...winCtx, executionHost: 'ssh', envFingerprint: 'ssh-linux' },
    mode: 'inject'
  })
  assert.equal(
    sshDelivery.delivered.length,
    1,
    'SSH host must evaluate linux-targeted capabilities as compatible even from win32 client'
  )

  const wslDelivery = discoverTaskCapabilities({
    catalog: [{ ...catalog[0]!, platforms: ['linux'] }],
    context: { ...winCtx, wslAvailable: true, envFingerprint: 'win-wsl2' },
    mode: 'inject'
  })
  assert.equal(
    wslDelivery.delivered.length,
    1,
    'Windows with WSL2 enabled must keep linux-targeted Nextflow wrappers available in L1'
  )

  const winSvc = createCapabilityService({
    agentDir: '/tmp/phi-v6-win-native-nonexistent',
    appVersion: '1.0.0',
    listInstalled: () => [],
    loadRegistries: async () => ({ registries: [CONTROL_GROUP_REGISTRY], errors: [] }),
    confirm: async () => true,
    resolveExecutionProfile: (sid) =>
      sid === 'sess-ssh'
        ? { platform: 'linux', hostKind: 'ssh', wrapperSupported: true }
        : { platform: 'win32', hostKind: 'local', wrapperSupported: false }
  })
  const winWrapRes = await winSvc.search(
    { runtimeSessionId: 'sess-win', type: 'wrapper', query: 'samtools sort' },
    CTX
  )
  assert.equal(winWrapRes.candidates.length, 0)
  assert.match(winWrapRes.notice ?? '', /WSL2|SSH/)

  const winBroadRes = await winSvc.search(
    { runtimeSessionId: 'sess-win', query: 'samtools sort' },
    CTX
  )
  assert.equal(
    winBroadRes.candidates.some((c) => c.type === 'wrapper'),
    false,
    'broad search on native Windows must filter out incompatible wrappers'
  )
  const sshFromWinRes = await winSvc.search(
    { runtimeSessionId: 'sess-ssh', type: 'wrapper', query: 'samtools sort' },
    { originSessionId: 'sess-ssh', toolCallId: 'tc-ssh' }
  )
  assert.equal(
    sshFromWinRes.candidates[0]?.id,
    'module-nf-core-samtools-sort',
    'per-session executionProfile must allow SSH remote wrappers even on a Windows client'
  )
})

test('§6.1 structured Turn 1 search, family overview, Turn 2 enriched detail, and §3.2/§2.3/§6.2 regressions', async () => {
  const svc = createTestService()
  const sid = 'Sess-MixedCase-V6'

  // 1. Standard Turn 1 progressive disclosure:
  //    - Standard official wrapper modules return compact name + status + detailRef (omitting redundant summary)
  //    - Subworkflows/workflows/plugins/skills/MCP retain concise summary for disambiguation
  const listRes = await svc.search(
    { runtimeSessionId: sid, type: 'wrapper', query: 'samtools sort' },
    CTX
  )
  const listRaw = formatCapabilitySearchResultForModel(listRes)
  assert.ok(Array.from(listRaw).length <= 4000, 'Turn 1 output must stay <= 4,000 code points')
  const listParsed = JSON.parse(listRaw)
  assert.ok(Array.isArray(listParsed.candidates) && listParsed.candidates.length > 0)
  const first = listParsed.candidates[0]
  assert.equal(first.name, 'module:samtools-sort')
  assert.equal(first.kind, 'module')
  assert.equal(first.summary, undefined, 'standard official wrapper module omits summary in Turn 1')
  assert.ok(typeof first.detailRef === 'string' && first.detailRef.startsWith('cap:'))
  assert.ok(typeof first.candidateId === 'string' && first.candidateId.length > 0)
  assert.equal(first.nextAction, 'install')

  // Subworkflow Turn 1 retains concise summary so LLM can distinguish multi-step scope
  const swListRes = await svc.search(
    {
      runtimeSessionId: sid,
      type: 'wrapper',
      wrapperKind: 'subworkflow',
      query: 'bam sort stats flagstat idxstats'
    },
    CTX
  )
  const swListParsed = JSON.parse(formatCapabilitySearchResultForModel(swListRes))
  assert.ok(
    typeof swListParsed.candidates[0]?.summary === 'string' &&
      swListParsed.candidates[0].summary.length > 0,
    'subworkflow Turn 1 must keep summary for stage/scope disambiguation'
  )

  // 2. Family overview returns { family, totalVisible, operations, candidates, nextCursor? }
  const famRes = await svc.search(
    { runtimeSessionId: sid, type: 'wrapper', query: 'samtools', limit: 2 },
    CTX
  )
  const famParsed = JSON.parse(formatCapabilitySearchResultForModel(famRes))
  assert.equal(famParsed.family, 'samtools')
  assert.ok(typeof famParsed.totalVisible === 'number' && famParsed.totalVisible >= 3)
  assert.ok(Array.isArray(famParsed.operations) && famParsed.operations.includes('sort'))
  assert.ok(Array.isArray(famParsed.candidates) && famParsed.candidates.length > 0)
  assert.equal(typeof famParsed.nextCursor, 'string')

  // 3. Turn 2 detail accepts detailRef, kind:name, bare shortName, and slash form; returns §5.5 fields <= 2,000 code points
  for (const ref of [
    first.detailRef,
    'module:samtools-sort',
    'samtools-sort',
    'module:samtools/sort'
  ]) {
    const dRes = await svc.search({ runtimeSessionId: sid, detail: ref }, CTX)
    const dRaw = formatCapabilitySearchResultForModel(dRes)
    assert.ok(Array.from(dRaw).length <= 2000, 'Turn 2 detail must stay <= 2,000 code points')
    const dParsed = JSON.parse(dRaw)
    assert.equal(dParsed.name, 'samtools-sort')
    assert.equal(dParsed.kind, 'module')
    assert.equal(dParsed.detailRef, first.detailRef)
    assert.equal(dParsed.version, '1.0.0')
    assert.equal(dParsed.source, 'Phi Packages')
    assert.ok(typeof dParsed.description === 'string' && dParsed.description.length > 0)
    assert.ok(
      typeof dParsed.invoke === 'string' && dParsed.invoke.includes('nf-core/modules/samtools-sort')
    )
    assert.ok(typeof dParsed.candidateId === 'string' && dParsed.candidateId.length > 0)
    assert.equal(dParsed.candidates, undefined)
    assert.equal(dParsed.errors, undefined)
  }

  // 4. §3.2 Fail-closed unknown wrapperKind: excluded from active ranking
  const unknownRegistry: LocalRegistry = {
    id: 'phi-packages',
    dir: '/tmp/phi-unknown-kind-registry',
    schemaVersion: 1,
    generatedAt: '2026-04-20T00:00:00Z',
    kind: 'official',
    trust: 'official',
    packages: [
      {
        id: 'mystery-samtools-wrapper',
        type: 'wrapper',
        title: 'Mystery Samtools Wrapper',
        summary: 'Unclassified samtools sort wrapper with missing wrapperKind',
        version: '1.0.0',
        tags: ['samtools', 'sort']
      },
      makeWrapperEntry(
        'module-nf-core-samtools-sort',
        'samtools sort',
        'Sort BAM files using samtools',
        { category: 'modules', tools: ['samtools'] }
      )
    ]
  }
  const unknownSvc = createCapabilityService({
    loadRegistries: () => ({ registries: [unknownRegistry], errors: [] }),
    listInstalled: () => [],
    searchOfficial: async () => ({ available: false, matches: [] }),
    getExecutionProfile: () => ({ platform: 'darwin', hostKind: 'local', wrapperSupported: true })
  })
  const activeRes = await unknownSvc.search(
    { runtimeSessionId: 'sess-unknown', type: 'wrapper', query: 'mystery samtools sort' },
    CTX
  )
  assert.equal(
    activeRes.candidates.some((c) => c.id === 'mystery-samtools-wrapper'),
    false,
    '§3.2: unknown wrapperKind must be excluded from active recommendations'
  )

  // 5. §2.3 Pure Chinese wrapper_search recalls matching English wrappers & never degrades to listing all
  const { rankWrapperEntries } = await import('../src/main/agent/wrappers/composition/search')
  const wrapperFixtures = [
    {
      manifest: {
        id: 'nf-core/workflows/scrnaseq',
        name: 'nf-core/scrnaseq',
        summary: 'Single-cell RNA-seq quantification with CellRanger and STARsolo'
      }
    },
    {
      manifest: {
        id: 'nf-core/modules/samtools-sort',
        name: 'samtools sort',
        summary: 'Sort BAM alignment files'
      }
    }
  ]
  const zhHit = rankWrapperEntries(wrapperFixtures, '单细胞')
  assert.equal(zhHit.entries.length, 1)
  assert.equal(zhHit.entries[0]?.manifest.id, 'nf-core/workflows/scrnaseq')
  const zhMiss = rankWrapperEntries(wrapperFixtures, '完全不存在的虚构生物学术语')
  assert.equal(zhMiss.entries.length, 0)

  // 6. §5.5 & §6.2 L1 contractStatus 待核实, competing diff, and composite dedup key
  const { buildDiscoveryDeliveryDedupKey } =
    await import('../src/main/agent/engine/phi-extension/lib/capability-discovery')
  const l1Catalog: CatalogCapabilityEntry[] = [
    {
      ref: { kind: 'wrapper', id: 'module-nf-core-mafft-align', source: 'official_package' },
      title: 'mafft align',
      summary: 'Multiple sequence alignment with MAFFT',
      wrapperKind: 'module',
      aliases: ['msa'],
      generation: 'g1',
      executionLocality: 'worker_local',
      installed: true
    },
    {
      ref: {
        kind: 'wrapper',
        id: 'subworkflow-nf-core-mafft-align',
        source: 'official_package'
      },
      title: 'mafft align',
      summary: 'Multi-step MAFFT multiple sequence alignment subworkflow',
      wrapperKind: 'subworkflow',
      aliases: ['msa'],
      generation: 'g1',
      executionLocality: 'worker_local',
      inputs: ['fasta'],
      installed: true
    }
  ]
  const l1Ctx: DiscoveryContext = {
    projectId: 'p1',
    taskGoal: 'Run msa alignment on FASTA sequences',
    role: 'main',
    mode: 'direct',
    executionHost: 'local',
    platform: 'darwin',
    catalogGeneration: 'g1',
    permissionVersion: 1,
    envFingerprint: 'e1'
  }
  const firstL1 = discoverTaskCapabilities({ catalog: l1Catalog, context: l1Ctx, mode: 'inject' })
  assert.ok(firstL1.injectedBlock?.includes('"contractStatus": "待核实"'))
  assert.ok(firstL1.injectedBlock?.includes('"diff":'))
  const dedupKeyPending = buildDiscoveryDeliveryDedupKey(
    firstL1.delivered[0]!.canonicalKey,
    l1Ctx,
    'pending'
  )
  const secondL1SameState = discoverTaskCapabilities({
    catalog: l1Catalog,
    context: l1Ctx,
    mode: 'inject',
    alreadyRecommendedKeys: new Set([dedupKeyPending])
  })
  assert.equal(
    secondL1SameState.delivered.some((d) => d.canonicalKey === firstL1.delivered[0]!.canonicalKey),
    false
  )
  // Changing stage (plan_review) allows re-delivery under §6.2 composite dedup key
  const secondL1DiffStage = discoverTaskCapabilities({
    catalog: l1Catalog,
    context: { ...l1Ctx, mode: 'plan_review', role: 'PlanReview' },
    mode: 'inject',
    alreadyRecommendedKeys: new Set([dedupKeyPending])
  })
  assert.equal(
    secondL1DiffStage.delivered.some((d) => d.canonicalKey === firstL1.delivered[0]!.canonicalKey),
    true
  )
})

test('long English 10x single-cell workflow query never false-locks onto singlem family typo', async () => {
  const registry: LocalRegistry = {
    id: 'phi-packages',
    dir: '/tmp/phi-singlecell-registry',
    schemaVersion: 1,
    generatedAt: '2026-04-20T00:00:00Z',
    kind: 'official',
    trust: 'official',
    packages: [
      makeWrapperEntry(
        'module-nf-core-singlem-dbdownload',
        'SingleM DB Download',
        'Download SingleM metagenomic reference database',
        { category: 'modules', tools: ['singlem'] }
      ),
      makeWrapperEntry(
        'workflow-nf-core-scrnaseq',
        'nf-core/scrnaseq',
        'Pipeline for processing 10x Genomics single cell rnaseq data',
        { category: 'workflows', tools: ['cellranger', 'starsolo', 'alevin'] }
      ),
      makeWrapperEntry(
        'workflow-nf-core-rna-seq',
        'nf-core/rnaseq',
        'Bulk RNA sequencing analysis pipeline using STAR and Salmon',
        { category: 'workflows', tools: ['star', 'salmon'] }
      )
    ]
  }
  const svc = createCapabilityService({
    agentDir: '/tmp/phi-v6-singlecell-nonexistent',
    appVersion: '1.0.0',
    listInstalled: () => [],
    loadRegistries: async () => ({ registries: [registry], errors: [] }),
    confirm: async () => true
  })
  const res = await svc.search(
    {
      runtimeSessionId: 'sess-sc',
      type: 'wrapper',
      query: '10x single cell RNA-seq FASTQ alignment quantification workflow'
    },
    CTX
  )
  assert.equal(res.didYouMeanFamily, undefined, 'must not trigger singlem typo guard on "single"')
  assert.equal(res.candidates[0]?.id, 'workflow-nf-core-scrnaseq')
})

test('Turn 2 detail enriches live MCP runtime active tools and familyOverview never double-prefixes', async () => {
  const formattedFam = JSON.parse(
    formatCapabilitySearchResultForModel({
      candidates: [],
      familyOverview: {
        familyId: 'samtools',
        totalVisible: 2,
        operations: ['sort', 'module-nf-core-samtools-flagstat']
      }
    })
  )
  assert.deepEqual(formattedFam.candidates, ['module:samtools-sort', 'module:samtools-flagstat'])

  const tools = buildCapabilityTools(
    async (_method, params) => {
      const rec = params as Record<string, unknown>
      if (rec.detail) {
        return {
          candidates: [],
          errors: [],
          officialAvailable: true,
          canFindExternal: false,
          detail: {
            detailRef: 'cap:v6:mcp:pubmed',
            candidateId: 'local:mcp:pubmed',
            type: 'mcp',
            id: 'pubmed',
            shortName: 'pubmed',
            title: 'PubMed',
            summary: 'Search biomedical literature on PubMed',
            version: '1.0.0',
            source: 'local',
            installed: true,
            enabled: true,
            invoke: 'Activate via capability_activate({ servers: ["pubmed"] })',
            nextAction: 'ready'
          }
        }
      }
      return { candidates: [], errors: [], officialAvailable: true, canFindExternal: false }
    },
    {
      runtimeSessionId: 'sess-mcp-live',
      inspectMcpRuntime: () => ({
        summaries: [
          {
            name: 'mcp__pubmed__search_articles',
            active: true,
            server: 'pubmed',
            tool: 'search_articles'
          }
        ],
        unavailableServers: []
      })
    }
  )
  const dummyCtx = {
    cwd: '/tmp',
    recentUserImages: () => [],
    currentUserTurn: () => ({ toolCallIds: new Set<string>() }),
    containsUserQuestion: () => false
  }
  const searchTool = tools.find((t) => t.name === 'capability_search')!
  const out = await searchTool.execute('tc-1', { detail: 'mcp:pubmed' }, undefined, dummyCtx)
  const text = out.content[0]?.type === 'text' ? out.content[0].text : ''
  const parsed = JSON.parse(text)
  assert.equal(parsed.name, 'pubmed')
  assert.match(parsed.invoke, /already active in this session/i)
  assert.deepEqual(parsed.tools, ['mcp__pubmed__search_articles'])

  // Direct 1-step uncached detail lookup (without prior Turn 1 query) + PlanStep direct invoke mode
  const freshSvc = createTestService()
  const uncachedDetail = await freshSvc.search(
    { runtimeSessionId: 'sess-uncached-direct', detail: 'module:samtools-sort' },
    { originSessionId: 'sess-uncached-direct', toolCallId: 'tc-u1' }
  )
  assert.equal(uncachedDetail.detail?.id, 'module-nf-core-samtools-sort')
  assert.ok(uncachedDetail.detail?.candidateId)

  const directTools = buildCapabilityTools(
    async (_method, params) =>
      freshSvc.search(params, { originSessionId: 'sess-planstep', toolCallId: 'tc-ps' }),
    { runtimeSessionId: 'sess-planstep', wrapperInvokeMode: 'direct' }
  )
  const directSearch = directTools.find((t) => t.name === 'capability_search')!
  const directOut = await directSearch.execute(
    'tc-ps',
    { detail: 'module:samtools-sort' },
    undefined,
    dummyCtx
  )
  const directParsed = JSON.parse(
    directOut.content[0]?.type === 'text' ? directOut.content[0].text : '{}'
  )
  assert.match(directParsed.invoke, /wrapper_inspect/)
  assert.equal(/Wrapper \("/.test(directParsed.invoke), false)
})

test('untyped capability_search applies wrapper hard constraints and single-step preference without displacing non-wrapper hits', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const tmp = mkdtempSync(join(tmpdir(), 'phi-untyped-search-'))
  try {
    const websiteRoot = join(tmp, 'cache', 'registries', 'phi-packages-website')
    const gen = 'b'.repeat(64)
    mkdirSync(join(websiteRoot, 'generations', gen), { recursive: true })
    writeFileSync(
      join(websiteRoot, 'current.json'),
      JSON.stringify({ version: 2, generation: gen })
    )
    writeFileSync(
      join(websiteRoot, 'generations', gen, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        packages: [
          {
            id: 'subworkflow-nf-core-fastq-trim-fastp-fastqc',
            type: 'wrapper',
            title: 'FASTQ quality control report and fastp trimming',
            summary: 'Run FastQC quality control report and fastp adapter trimming on FASTQ reads.',
            version: '1.0.0',
            wrapperKind: 'subworkflow',
            requiredSteps: ['fastp', 'fastqc']
          },
          {
            id: 'module-nf-core-fastqc',
            type: 'wrapper',
            title: 'FastQC',
            summary: 'Run FastQC on sequenced reads.',
            version: '1.0.0',
            wrapperKind: 'module',
            familyId: 'fastqc'
          },
          {
            id: 'skill-qc-guide',
            type: 'skill',
            title: 'Quality Control Report Guide',
            summary: 'Best practices for interpreting FastQC quality control reports.',
            version: '1.0.0'
          }
        ]
      })
    )

    const svc = createCapabilityService({
      agentDir: tmp,
      appVersion: '1.0.0',
      listInstalled: () => [],
      loadRegistries: async () => ({ registries: [], errors: [] }),
      confirm: async () => true
    })

    // 1. Untyped query "fastqc quality control report" ranks single-step module-nf-core-fastqc above trim subworkflow
    const res1 = await svc.search(
      { runtimeSessionId: 'sess-untyped', query: 'fastqc quality control report' },
      { originSessionId: 'sess-untyped', toolCallId: 'tc-u-1' }
    )
    const wrapperIds1 = res1.candidates.filter((c) => c.type === 'wrapper').map((c) => c.id)
    assert.equal(
      wrapperIds1[0],
      'module-nf-core-fastqc',
      `expected single-step module-nf-core-fastqc ahead of trim subworkflow, got ${wrapperIds1.join(', ')}`
    )
    assert.ok(
      res1.candidates.some((c) => c.id === 'skill-qc-guide'),
      'non-wrapper skill hit must remain visible in untyped search'
    )

    // 2. Untyped query with hard prohibition "不要用 fastp，只要 fastqc" excludes fastp subworkflow
    const res2 = await svc.search(
      { runtimeSessionId: 'sess-untyped', query: '不要用 fastp，只要 fastqc' },
      { originSessionId: 'sess-untyped', toolCallId: 'tc-u-2' }
    )
    assert.equal(res2.candidates[0]?.id, 'module-nf-core-fastqc')
    assert.equal(
      res2.candidates.some((c) => c.id.includes('fastp')),
      false,
      'prohibited fastp subworkflow must be excluded even when type is omitted'
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('capabilityCatalogSnapshotSchema accepts installed and authRequired fields on catalogPackages', async () => {
  const { capabilityCatalogSnapshotSchema } = await import('../src/shared/kernel-protocol/methods')
  const sample = {
    generation: 'gen-12345678',
    installedWrappers: [],
    catalogPackages: [
      {
        type: 'mcp',
        id: 'connector-gene-pathway',
        title: 'Gene & Pathway',
        summary: 'Query Ensembl and Reactome pathways',
        installed: true,
        authRequired: true,
        source: 'Phi Website'
      }
    ]
  }
  const parsed = capabilityCatalogSnapshotSchema.safeParse(sample)
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues))
})

test('adversarial fixes: read-only Turn 2 detail strips candidateId, fail-closed invalid wrapperKind, contradictory detail+type rejected, and L1 preserves English prohibitions', async () => {
  const { inferWrapperKind } = await import('../src/main/agent/wrappers/packages/routing-metadata')
  const { parseCapabilitySearchInput, scoreDirectDetailTarget } =
    await import('../src/main/agent/packages/capability-search-state')

  // 1. Fail-closed unrecognized explicit wrapperKind
  assert.equal(
    inferWrapperKind({
      id: 'module-nf-core-samtools-sort',
      category: 'modules',
      wrapperKind: 'pipeline'
    }),
    undefined
  )

  // 2. Contradictory detail + type rejects while compatible detail + type succeeds
  assert.throws(
    () =>
      parseCapabilitySearchInput({
        runtimeSessionId: 's1',
        detail: 'module:samtools-sort',
        type: 'plugin'
      }),
    /参数冲突/
  )
  assert.equal(
    parseCapabilitySearchInput({
      runtimeSessionId: 's1',
      detail: 'module:samtools-sort',
      type: 'wrapper'
    }).mode,
    'detail'
  )

  // 3. @source binding in cap:<gen>:<type>:<id>@<source> is enforced
  assert.equal(
    scoreDirectDetailTarget('cap:gen1:wrapper:module-nf-core-fastqc@local_custom', {
      type: 'wrapper',
      id: 'module-nf-core-fastqc',
      wrapperKind: 'module',
      source: 'official_package'
    }),
    0
  )
  assert.equal(
    scoreDirectDetailTarget('cap:gen1:wrapper:module-nf-core-fastqc@local_custom', {
      type: 'wrapper',
      id: 'module-nf-core-fastqc',
      wrapperKind: 'module',
      source: 'local_custom'
    }),
    3
  )

  // 4. Read-only role (activeTools omitting capability_install) never receives candidateId or install invoke on Turn 2 detail
  const fs = await import('node:fs')
  const path = await import('node:path')
  const os = await import('node:os')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phi-readonly-detail-'))
  try {
    const gen = 'c'.repeat(64)
    const websiteRoot = path.join(tmp, 'cache', 'registries', 'phi-packages-website')
    const genDir = path.join(websiteRoot, 'generations', gen)
    fs.mkdirSync(genDir, { recursive: true })
    fs.writeFileSync(
      path.join(websiteRoot, 'current.json'),
      JSON.stringify({ version: 2, generation: gen })
    )
    fs.writeFileSync(
      path.join(genDir, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        packages: [
          {
            id: 'module-nf-core-fastqc',
            type: 'wrapper',
            title: 'fastqc',
            summary: 'Run FastQC quality control on FASTQ files',
            category: 'modules',
            version: '1.0.0'
          }
        ]
      })
    )
    const svc = createCapabilityService({
      agentDir: tmp,
      appVersion: '1.0.0',
      executionProfile: {
        platform: 'darwin',
        hostKind: 'local',
        wrapperSupported: true,
        activeTools: new Set(['capability_search', 'read'])
      },
      loadRegistries: async () => ({ registries: [], errors: [] }),
      listInstalled: () => [],
      confirm: async () => false
    })
    const turn1 = await svc.search(
      { runtimeSessionId: 'sess-ro', type: 'wrapper', query: 'fastqc' },
      { originSessionId: 'sess-ro', toolCallId: 'tc-ro-1' }
    )
    assert.equal(Boolean(turn1.candidates[0]?.candidateId), false)
    assert.ok(turn1.candidates[0]?.detailRef)
    const turn2 = await svc.search(
      { runtimeSessionId: 'sess-ro', detail: turn1.candidates[0]!.detailRef },
      { originSessionId: 'sess-ro', toolCallId: 'tc-ro-2' }
    )
    assert.equal(turn2.detail?.candidateId, undefined)
    assert.equal(turn2.detail?.invoke?.includes('capability_install('), false)
    // Stale generation detailRef must be rejected rather than silently resolving
    await assert.rejects(
      () =>
        svc.search(
          { runtimeSessionId: 'sess-ro', detail: 'cap:stalegen000:wrapper:module-nf-core-fastqc' },
          { originSessionId: 'sess-ro', toolCallId: 'tc-ro-3' }
        ),
      /过期/
    )

    // Production profiles carry no tool list; the calling tool reports canInstall: false
    // when its session cannot install (main session while planning).
    const planning = createCapabilityService({
      agentDir: tmp,
      appVersion: '1.0.0',
      executionProfile: { platform: 'darwin', hostKind: 'local', wrapperSupported: true },
      loadRegistries: async () => ({ registries: [], errors: [] }),
      listInstalled: () => [],
      confirm: async () => false
    })
    const planTurn1 = await planning.search(
      { runtimeSessionId: 'sess-plan', type: 'wrapper', query: 'fastqc', canInstall: false },
      { originSessionId: 'sess-plan', toolCallId: 'tc-plan-1' }
    )
    assert.equal(Boolean(planTurn1.candidates[0]?.candidateId), false)
    const planTurn2 = await planning.search(
      {
        runtimeSessionId: 'sess-plan',
        detail: planTurn1.candidates[0]!.detailRef,
        canInstall: false
      },
      { originSessionId: 'sess-plan', toolCallId: 'tc-plan-2' }
    )
    assert.equal(planTurn2.detail?.candidateId, undefined)
    assert.equal(planTurn2.detail?.invoke?.includes('capability_install('), false)
    const execTurn = await planning.search(
      { runtimeSessionId: 'sess-exec', type: 'wrapper', query: 'fastqc' },
      { originSessionId: 'sess-exec', toolCallId: 'tc-exec-1' }
    )
    assert.ok(
      execTurn.candidates[0]?.candidateId,
      'sessions that can install still get candidateId'
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  // 5. L1 discoverTaskCapabilities preserves English prohibition ("without trimming") before stage disambiguation
  const l1Catalog = [
    {
      ref: {
        kind: 'wrapper' as const,
        id: 'module-nf-core-fastqc',
        source: 'official_package' as const
      },
      title: 'fastqc',
      summary: 'Run FastQC quality control report on raw FASTQ reads',
      wrapperKind: 'module' as const,
      familyId: 'fastqc',
      generation: 'g1',
      executionLocality: 'worker_local' as const,
      installed: false
    },
    {
      ref: {
        kind: 'wrapper' as const,
        id: 'subworkflow-nf-core-fastq-trim-fastp-fastqc',
        source: 'official_package' as const
      },
      title: 'fastq-trim-fastp-fastqc',
      summary: 'Trim adapters with fastp and run FastQC on trimmed FASTQ reads',
      wrapperKind: 'subworkflow' as const,
      requiredSteps: ['fastp', 'fastqc'],
      generation: 'g1',
      executionLocality: 'worker_local' as const,
      installed: false
    }
  ]
  const l1Res = discoverTaskCapabilities({
    catalog: l1Catalog,
    context: {
      projectId: 'p1',
      taskGoal: 'Run FastQC on these FASTQ files without trimming',
      role: 'main',
      mode: 'direct',
      executionHost: 'local',
      platform: 'darwin',
      catalogGeneration: 'g1',
      permissionVersion: 1,
      envFingerprint: 'e1',
      registeredTools: ['capability_search', 'capability_install', 'Wrapper']
    }
  })
  assert.equal(l1Res.delivered[0]?.capability.id, 'module-nf-core-fastqc')
  assert.equal(
    l1Res.delivered.some((d) => d.capability.id.includes('trim')),
    false,
    'L1 must exclude trim subworkflow when user says "without trimming"'
  )
})

test('MCP search pagination accounts for post-budget invokeHint enrichment with zero dropped candidates', async () => {
  const totalServers = 18
  const localMcps = Array.from({ length: totalServers }, (_, index) => {
    const num = String(index + 1).padStart(2, '0')
    return {
      type: 'mcp' as const,
      id: `bio-database-connector-${num}`,
      title: `Bio Database Connector ${num}`,
      summary: `Query curated biomedical literature, gene annotations, pathway records, and structured metadata from connector ${num}.`,
      installed: true,
      enabled: true,
      source: 'user' as const
    }
  })

  const svc = createCapabilityService({
    agentDir: '/tmp/phi-mcp-pagination-budget-nonexistent',
    appVersion: '1.0.0',
    listInstalled: () => [],
    listLocalInstalledCapabilities: async () => localMcps,
    loadRegistries: async () => ({ registries: [], errors: [] }),
    confirm: async () => true
  })

  const tools = buildCapabilityTools(
    async (_method, params) =>
      svc.search(params as Record<string, unknown>, {
        originSessionId: 'sess-mcp-page',
        toolCallId: 'tc-mcp-page'
      }),
    {
      runtimeSessionId: 'sess-mcp-page',
      inspectMcpRuntime: () => ({
        summaries: [],
        unavailableServers: localMcps.map((item) => item.id)
      })
    }
  )
  const searchTool = tools.find((tool) => tool.name === 'capability_search')
  assert.ok(searchTool, 'capability_search tool must be registered')

  const seenNames: string[] = []
  let cursor: string | undefined
  let pages = 0

  do {
    const res = await searchTool.execute(
      `tc-mcp-page-${pages}`,
      cursor ? { cursor } : { query: 'biomedical connector', type: 'mcp', limit: 20 }
    )
    const text = res.content[0]?.type === 'text' ? res.content[0].text : ''
    assert.ok(
      Array.from(text).length <= 4_000,
      `page ${pages + 1} exceeded 4,000 code points (got ${Array.from(text).length})`
    )
    const parsed = JSON.parse(text) as {
      candidates: Array<{ name: string; invokeHint?: string }>
      nextCursor?: string
    }
    const rawDetails = res.details as { candidates: unknown[] }
    assert.equal(
      parsed.candidates.length,
      rawDetails.candidates.length,
      `page ${pages + 1} must not silently drop candidates after enrichMcpSearchCandidates`
    )
    for (const candidate of parsed.candidates) {
      assert.ok(candidate.invokeHint, `${candidate.name} should carry enriched invokeHint`)
      seenNames.push(candidate.name)
    }
    cursor = parsed.nextCursor
    pages += 1
  } while (cursor && pages < 10)

  assert.equal(cursor, undefined, 'pagination must terminate cleanly')
  assert.ok(
    pages >= 2,
    `18 enriched ready MCPs must span >= 2 pages within 4,000 cp (got ${pages})`
  )
  assert.equal(
    seenNames.length,
    totalServers,
    'every ready MCP candidate must be returned across pages'
  )
  assert.equal(new Set(seenNames).size, totalServers, 'paginated MCP candidates must not duplicate')
})
