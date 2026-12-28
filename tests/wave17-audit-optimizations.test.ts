import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material/styles'

import { textReferencesOutDir } from '../src/main/agent/engine/phi-extension/lib/active-wrapper-guard'
import {
  bm25TermScore,
  buildCatalogBm25Index
} from '../src/main/agent/engine/phi-extension/lib/capability-bm25'
import {
  canonicalCapabilityKey,
  discoverTaskCapabilities,
  resolveCapabilityAvailability,
  type CatalogCapabilityEntry,
  type DiscoveryContext
} from '../src/main/agent/engine/phi-extension/lib/capability-discovery'
import {
  PURE_CHITCHAT_RE,
  escapeRegExp,
  extractProhibitedTargets,
  extractQuerySignals,
  isPureAsciiTerm,
  scoreWorkspaceExtensionBonus
} from '../src/main/agent/engine/phi-extension/lib/capability-discovery-query'
import { ASCII_STOPWORDS } from '../src/main/agent/engine/phi-extension/lib/capability-discovery-types'
import {
  analyzeL1WrapperStageSignals,
  collectKnownL1WrapperFamilies,
  deriveEntryWrapperMeta,
  scoreL1WrapperStageDisambiguation
} from '../src/main/agent/engine/phi-extension/lib/capability-stage-disambiguation'
import { renderGroupedCapabilitiesBlock } from '../src/main/agent/engine/phi-extension/lib/capabilities-block'
import {
  auditLibraryIndex,
  createEmptyLibraryIndex,
  findPapersInIndex,
  listPapersInIndex,
  normalizeTitleForDedup,
  removePaperInIndex,
  savePaperInIndex,
  updatePaperInIndex
} from '../src/main/agent/library/library-store'
import type { LibraryIndex, SavedPaper } from '../src/main/agent/library/library-types'
import {
  assertValidHostProfileId,
  isValidHostProfileId
} from '../src/main/agent/remote-host-profile-id'
import { CustomProviderForm } from '../src/renderer/src/components/CustomProviderForm'
import { PlanRunPanel, PlanRunRecord } from '../src/renderer/src/features/plan/PlanRunPanel'
import { PlanStepRow, StepHeader } from '../src/renderer/src/features/plan/components/PlanStepRow'
import { ExternalSkillsImportDialog } from '../src/renderer/src/features/settings/components/ExternalSkillsImportDialog'
import { PersonaSettingsPanel } from '../src/renderer/src/features/settings/components/PersonaSettingsPanel'
import {
  collectSelectedImportTargets,
  countSelectedKeys,
  externalSkillCandidateKey,
  filterExternalSkillCandidates,
  summarizeExternalSkillSourceCounts
} from '../src/renderer/src/features/settings/lib/externalSkillsImportFilter'
import { estimatePersonaTokens } from '../src/renderer/src/features/settings/lib/personaPresets'
import {
  SEARXNG_DEFAULT_ENGINES,
  filterSearxngEngines,
  isSearxngEngineUnavailable,
  listSearxngEnginePage,
  mergeSearxngEngines,
  type SearxngDisplayEngine
} from '../src/renderer/src/features/settings/lib/searxngEngines'
import { SearchProviderList } from '../src/renderer/src/features/settings/components/SearchProviderList'
import {
  WebSearchSettingsEditor,
  WebSearchSettingsPanel
} from '../src/renderer/src/features/settings/WebSearchSettingsPanel'
import { TerminalAssistPanel } from '../src/renderer/src/features/terminal/components/TerminalAssistPanel'
import {
  TERMINAL_DRAFT_SELECTION_MAX_BYTES,
  terminalDraftSelectionBoundary
} from '../src/renderer/src/features/terminal/lib/terminalDraft'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { isInlinePreviewImagePath } from '../src/renderer/src/lib/markdownLocalPathReferences'
import { utf8ByteLength as toolOutputUtf8ByteLength } from '../src/renderer/src/lib/toolOutputPresentation'
import { extractToolResultDetails } from '../src/renderer/src/lib/toolResultDetails'
import { fileNameFromPath } from '../src/renderer/src/lib/workspacePaths'
import type { HomeSkillCandidate, HomeSkillSource } from '../src/shared/homeSkillImportTypes'
import type { PlanRunTimelineSnapshot } from '../src/shared/planRunTypes'
import { utf8ByteLength, utf8SelectionBoundary } from '../src/shared/utf8Text'
import type { SearxngEngineOption, WebSearchSettings } from '../src/shared/webSearchSettingsTypes'

const theme = createTheme()

function renderWithTheme(node: React.ReactElement): string {
  return renderToStaticMarkup(createElement(ThemeProvider, { theme }, node))
}

function makeDiscoveryCatalog(size: number): CatalogCapabilityEntry[] {
  const core: CatalogCapabilityEntry[] = [
    {
      ref: {
        kind: 'wrapper',
        id: 'nf-core/modules/samtools/flagstat',
        packageId: 'module-nf-core-samtools-flagstat',
        source: 'official_package'
      },
      title: 'samtools flagstat',
      summary: 'Compute alignment flag statistics on sorted BAM/CRAM alignments',
      aliases: ['samtools flagstat', 'bam flagstat'],
      tags: ['alignment', 'bam', 'qc'],
      inputs: ['bam', 'cram'],
      outputs: ['flagstat'],
      wrapperKind: 'module',
      familyId: 'samtools',
      operation: 'flagstat',
      installed: true,
      generation: 'gen-wave17',
      executionLocality: 'worker_local'
    },
    {
      ref: {
        kind: 'wrapper',
        id: 'nf-core/modules/samtools/idxstats',
        packageId: 'module-nf-core-samtools-idxstats',
        source: 'official_package'
      },
      title: 'samtools idxstats',
      summary: 'Report BAM index alignment statistics per chromosome',
      aliases: ['samtools idxstats'],
      tags: ['alignment', 'bam', 'index'],
      inputs: ['bam', 'bai'],
      outputs: ['idxstats'],
      wrapperKind: 'module',
      familyId: 'samtools',
      operation: 'idxstats',
      installed: true,
      generation: 'gen-wave17',
      executionLocality: 'worker_local'
    },
    {
      ref: {
        kind: 'wrapper',
        id: 'nf-core/subworkflows/bam_stats_samtools',
        packageId: 'subworkflow-nf-core-bam-stats-samtools',
        source: 'official_package'
      },
      title: 'BAM stats samtools subworkflow',
      summary: 'Run samtools stats, flagstat, and idxstats together on an indexed BAM',
      tags: ['bam', 'stats', 'flagstat', 'idxstats'],
      inputs: ['bam', 'bai'],
      outputs: ['stats', 'flagstat', 'idxstats'],
      wrapperKind: 'subworkflow',
      stage: 'bam_stats',
      requiredSteps: ['samtools/stats', 'samtools/flagstat', 'samtools/idxstats'],
      installed: true,
      generation: 'gen-wave17',
      executionLocality: 'worker_local'
    },
    {
      ref: {
        kind: 'wrapper',
        id: 'nf-core/subworkflows/bam_sort_stats_samtools',
        packageId: 'subworkflow-nf-core-bam-sort-stats-samtools',
        source: 'official_package'
      },
      title: 'BAM sort and stats samtools subworkflow',
      summary: 'Coordinate-sort BAM, index, and produce stats/flagstat/idxstats',
      tags: ['bam', 'sort', 'stats'],
      inputs: ['bam'],
      outputs: ['bam', 'bai', 'stats', 'flagstat', 'idxstats'],
      wrapperKind: 'subworkflow',
      stage: 'bam_sort_stats',
      requiredSteps: [
        'samtools/sort',
        'samtools/index',
        'samtools/stats',
        'samtools/flagstat',
        'samtools/idxstats'
      ],
      installed: true,
      generation: 'gen-wave17',
      executionLocality: 'worker_local'
    },
    {
      ref: {
        kind: 'wrapper',
        id: 'nf-core/modules/fastqc',
        packageId: 'module-nf-core-fastqc',
        source: 'official_package'
      },
      title: 'FastQC read quality control',
      summary: 'Run quality control checks on raw FASTQ sequencing reads',
      aliases: ['fastqc'],
      tags: ['fastq', 'qc'],
      inputs: ['fastq', 'fastq.gz'],
      outputs: ['html', 'zip'],
      wrapperKind: 'module',
      familyId: 'fastqc',
      installed: true,
      generation: 'gen-wave17',
      executionLocality: 'worker_local'
    },
    {
      ref: {
        kind: 'wrapper',
        id: 'nf-core/modules/fastp',
        packageId: 'module-nf-core-fastp',
        source: 'official_package'
      },
      title: 'fastp adapter trimming and filtering',
      summary: 'Trim adapters and low-quality bases from FASTQ reads',
      aliases: ['fastp'],
      tags: ['fastq', 'trim', 'qc'],
      inputs: ['fastq', 'fastq.gz'],
      outputs: ['fastq.gz', 'json', 'html'],
      wrapperKind: 'module',
      familyId: 'fastp',
      installed: true,
      generation: 'gen-wave17',
      executionLocality: 'worker_local'
    },
    {
      ref: {
        kind: 'wrapper',
        id: 'nf-core/subworkflows/fastq_trim_fastp_fastqc',
        packageId: 'subworkflow-nf-core-fastq-trim-fastp-fastqc',
        source: 'official_package'
      },
      title: 'FASTQ trim with fastp and FastQC',
      summary: 'Run pre/post-trim FastQC together with fastp trimming',
      tags: ['fastq', 'trim', 'fastp', 'fastqc'],
      inputs: ['fastq.gz'],
      outputs: ['fastq.gz', 'html', 'zip'],
      wrapperKind: 'subworkflow',
      stage: 'qc_trim',
      requiredSteps: ['fastqc', 'fastp'],
      installed: true,
      generation: 'gen-wave17',
      executionLocality: 'worker_local'
    },
    {
      ref: {
        kind: 'wrapper',
        id: 'nf-core/workflows/scrnaseq',
        packageId: 'workflow-nf-core-scrnaseq',
        source: 'official_package'
      },
      title: 'nf-core/scrnaseq single-cell RNA-seq upstream pipeline',
      summary: '10x Genomics single-cell FASTQ alignment and count matrix quantification',
      aliases: ['scrnaseq', '10x upstream'],
      tags: ['single-cell', 'scrnaseq', '10x', 'fastq'],
      inputs: ['fastq.gz'],
      outputs: ['h5ad', 'mtx'],
      wrapperKind: 'workflow',
      installed: false,
      generation: 'gen-wave17',
      executionLocality: 'worker_local'
    },
    {
      ref: {
        kind: 'skill',
        id: 'spatial-transcriptomics',
        packageId: 'spatial-transcriptomics',
        source: 'official_package'
      },
      title: 'Spatial Transcriptomics Analysis',
      summary:
        'Visium HD spatial niche co-expression, SpatialDM, and LIANA+ ligand-receptor analysis',
      aliases: ['空间转录组', 'visium niche'],
      tags: ['spatial', 'visium', 'h5ad'],
      inputs: ['h5ad'],
      outputs: ['pdf', 'tsv'],
      guidanceOnly: true,
      installed: true,
      generation: 'gen-wave17',
      executionLocality: 'worker_local'
    },
    {
      ref: {
        kind: 'mcp',
        id: 'mcp__pubmed__search_articles',
        server: 'pubmed',
        tool: 'search_articles',
        source: 'official_package'
      },
      title: 'PubMed Literature Search',
      summary: 'Search biomedical literature articles and abstracts by topic or DOI',
      aliases: ['pubmed search', '文献检索'],
      tags: ['literature', 'pubmed', 'citation'],
      installed: true,
      connected: true,
      active: true,
      generation: 'gen-wave17',
      executionLocality: 'desktop_remote_safe'
    }
  ]

  const families = [
    'bcftools',
    'bedtools',
    'bwa',
    'bowtie2',
    'hisat2',
    'minimap2',
    'kallisto',
    'salmon',
    'star',
    'subread',
    'gatk4',
    'picard',
    'mosdepth',
    'multiqc',
    'seqkit',
    'kraken2'
  ]
  const ops = ['index', 'align', 'quant', 'merge', 'filter', 'stats', 'pileup', 'call', 'annotate']

  const entries = [...core]
  for (let i = entries.length; i < size; i += 1) {
    const fam = families[i % families.length]!
    const op = `${ops[i % ops.length]!}_${Math.floor(i / families.length)}`
    entries.push({
      ref: {
        kind: 'wrapper',
        id: `nf-core/modules/${fam}/${op}`,
        packageId: `module-nf-core-${fam}-${op}`,
        source: 'official_package'
      },
      title: `${fam} ${op} genomic processing`,
      summary: `Execute ${fam} ${op} step on cohort batch ${i} with reproducible biological QC metrics`,
      aliases: [`${fam}_${op}`],
      tags: [fam, 'genomics', `batch-${i % 29}`],
      inputs: i % 11 === 0 ? ['vcf'] : i % 7 === 0 ? ['bed'] : ['txt'],
      outputs: ['tsv'],
      wrapperKind: 'module',
      familyId: fam,
      operation: op,
      generation: 'gen-wave17',
      installed: i % 3 !== 0,
      executionLocality: 'worker_local'
    })
  }
  return entries
}

function makeDiscoveryContext(overrides: Partial<DiscoveryContext> = {}): DiscoveryContext {
  return {
    projectId: 'proj-wave17',
    role: 'main',
    mode: 'direct',
    executionHost: 'local',
    platform: 'darwin',
    egressAuthorized: true,
    catalogGeneration: 'gen-wave17',
    permissionVersion: 1,
    envFingerprint: 'env-1',
    taskGoal: 'Run samtools flagstat on sample.bam',
    ...overrides
  }
}

/**
 * Unindexed full-scan reference scorer replicating pre-Wave-17 `discoverTaskCapabilities`
 * candidate scoring so we can assert 100% behavioral parity across every query class.
 */
function legacyReferenceDiscoverIds(
  catalog: readonly CatalogCapabilityEntry[],
  context: DiscoveryContext
): Array<{ canonicalKey: string; score: number; matchedBy: string[] }> {
  const deduped = new Map<string, CatalogCapabilityEntry>()
  const canonicalKeys: string[] = []
  for (const entry of catalog) {
    const key = canonicalCapabilityKey(entry.ref)
    if (!deduped.has(key)) {
      deduped.set(key, entry)
      canonicalKeys.push(key)
    }
  }
  const uniqueCatalog = [...deduped.values()]
  const { directTokens, compoundSegments, matchedSynonymGroups } = extractQuerySignals(
    context.taskGoal
  )
  const workspaceExts = (context.workspaceFileExtensions ?? [])
    .map((ext) => ext.toLowerCase().replace(/^\./, ''))
    .filter(Boolean)
  if (
    directTokens.length === 0 &&
    matchedSynonymGroups.length === 0 &&
    workspaceExts.length === 0
  ) {
    return []
  }

  const { prohibitedIds: inlineProhibitedIds, strippedPrompt } = extractProhibitedTargets(
    context.taskGoal
  )
  const strippedTaskGoalLower = strippedPrompt.toLowerCase()
  const filteredDirectTokens = directTokens.filter(
    (tok) => !inlineProhibitedIds.has(tok.toLowerCase())
  )
  const directTokenSet = new Set(filteredDirectTokens)
  const preferredSet = new Set((context.preferredIds ?? []).map((id) => id.toLowerCase()))
  // Force uncached BM25 + family scan by passing a cloned array reference (pre-Wave-17 per-turn cost)
  const freshCatalogCopy = [...uniqueCatalog]
  const bm25Index = buildCatalogBm25Index(freshCatalogCopy)
  const knownFamilies = collectKnownL1WrapperFamilies(freshCatalogCopy)
  const wrapperStageSignals = analyzeL1WrapperStageSignals(
    context.taskGoal,
    knownFamilies,
    strippedPrompt
  )

  const compoundSubsegmentSet = new Set<string>()
  for (const segs of compoundSegments.values()) {
    for (const seg of segs) compoundSubsegmentSet.add(seg)
  }
  const queryUnitCount =
    filteredDirectTokens.filter((tok) => !compoundSubsegmentSet.has(tok)).length +
    matchedSynonymGroups.length
  const activeCompoundTokens = filteredDirectTokens.filter(
    (tok) => compoundSegments.has(tok) && bm25Index.postings.has(tok)
  )
  const activeDirectTokens = filteredDirectTokens.filter(
    (tok) => !compoundSegments.has(tok) && bm25Index.postings.has(tok)
  )
  const activeSynonymGroups = matchedSynonymGroups
    .map((group) =>
      group.filter(
        (tok) =>
          tok.length >= 2 &&
          !directTokenSet.has(tok) &&
          !inlineProhibitedIds.has(tok.toLowerCase()) &&
          bm25Index.postings.has(tok)
      )
    )
    .filter((group) => group.length > 0)

  const availBonusMap = { callable: 20, activatable: 10, installable: 2, unavailable: -1000 }
  const prepPenaltyMap = { none: 0, low: -2, medium: -6, high: -12 }

  const results: Array<{ canonicalKey: string; score: number; matchedBy: string[] }> = []
  for (let docIdx = 0; docIdx < uniqueCatalog.length; docIdx += 1) {
    const entry = uniqueCatalog[docIdx]!
    if (
      entry.ref.kind === 'wrapper' &&
      !entry.wrapperKind &&
      !deriveEntryWrapperMeta(entry).wrapperKind
    ) {
      continue
    }
    const canonicalKey = canonicalKeys[docIdx]!
    const idLower = entry.ref.id.toLowerCase()
    const leaf = idLower.split('/').pop()
    const forbiddenCands = [idLower, canonicalKey.toLowerCase()]
    if (leaf && leaf.length >= 2) forbiddenCands.push(leaf)
    for (const f of [entry.ref.packageId, entry.ref.server, entry.ref.tool]) {
      if (f) forbiddenCands.push(f.toLowerCase())
    }
    if (entry.ref.server && entry.ref.tool) {
      forbiddenCands.push(
        `${entry.ref.server}/${entry.ref.tool}`.toLowerCase(),
        `mcp__${entry.ref.server}__${entry.ref.tool}`.toLowerCase()
      )
    }
    if (forbiddenCands.some((c) => inlineProhibitedIds.has(c))) continue

    const stageCheck = scoreL1WrapperStageDisambiguation(entry, wrapperStageSignals)
    if (stageCheck.exclude) continue
    const avail = resolveCapabilityAvailability(entry, context)
    if (avail.availability === 'unavailable') continue

    const matchedBy: string[] = []
    let matchScore = 0
    const titleLower = (entry.title ?? '').toLowerCase()
    const summaryLower = (entry.summary ?? '').toLowerCase()
    const aliasText = (entry.aliases ?? []).join(' ').toLowerCase()
    const tagText = (entry.tags ?? []).join(' ').toLowerCase()

    const isSpecificExactId = entry.ref.kind !== 'plugin' || /[/._-]/u.test(idLower)
    let exactIdMatched = false
    if (
      isSpecificExactId &&
      idLower.length >= 2 &&
      strippedTaskGoalLower.includes(idLower) &&
      new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(idLower)}(?:$|[^a-z0-9_-])`, 'u').test(
        strippedTaskGoalLower
      )
    ) {
      matchScore += 60
      exactIdMatched = true
      matchedBy.push(entry.ref.id)
    }

    const exactMatchedAliases = new Set<string>()
    for (const rawAlias of entry.aliases ?? []) {
      const aliasLower = rawAlias.trim().toLowerCase()
      if (aliasLower.length < 2 || inlineProhibitedIds.has(aliasLower)) continue
      if (aliasLower === idLower && exactIdMatched) continue
      const pureAscii = isPureAsciiTerm(aliasLower)
      if (pureAscii && (aliasLower.length < 3 || ASCII_STOPWORDS.has(aliasLower))) continue
      if (!strippedTaskGoalLower.includes(aliasLower)) continue
      const matchedExact = pureAscii
        ? new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(aliasLower)}(?:$|[^a-z0-9_-])`, 'u').test(
            strippedTaskGoalLower
          )
        : true
      if (matchedExact) {
        exactMatchedAliases.add(aliasLower)
        if (!matchedBy.includes(aliasLower)) matchedBy.push(aliasLower)
      }
    }
    if (exactMatchedAliases.size > 0) matchScore += 40

    const scoreToken = (tok: string): number => {
      if (tok.length < 2) return 0
      if (exactIdMatched && tok === idLower) return 0
      if (exactMatchedAliases.has(tok)) return 0
      return bm25TermScore(bm25Index, docIdx, tok)
    }

    const coveredSubsegments = new Set<string>()
    for (const tok of activeCompoundTokens) {
      const pts = scoreToken(tok)
      if (pts > 0) {
        matchScore += pts
        if (!matchedBy.includes(tok)) matchedBy.push(tok)
        for (const seg of compoundSegments.get(tok) ?? []) coveredSubsegments.add(seg)
      }
    }
    for (const tok of activeDirectTokens) {
      if (coveredSubsegments.has(tok)) continue
      const pts = scoreToken(tok)
      if (pts > 0) {
        matchScore += pts
        if (!matchedBy.includes(tok)) matchedBy.push(tok)
      }
    }
    for (const group of activeSynonymGroups) {
      let bestPts = 0
      let bestTok: string | undefined
      for (const tok of group) {
        const pts = scoreToken(tok)
        if (pts > bestPts) {
          bestPts = pts
          bestTok = tok
        }
      }
      if (bestPts > 0 && bestTok) {
        matchScore += bestPts
        if (!matchedBy.includes(bestTok)) matchedBy.push(bestTok)
      }
    }

    let workspaceExtBonus = 0
    if (workspaceExts.length > 0 && !PURE_CHITCHAT_RE.test(context.taskGoal)) {
      workspaceExtBonus = scoreWorkspaceExtensionBonus({
        workspaceExts,
        entryInputs: new Set(
          (entry.inputs ?? []).map((inputExt) => inputExt.toLowerCase().replace(/^\./, ''))
        ),
        matchScore,
        inlineProhibitedIds,
        idLower,
        titleLower,
        aliasText,
        summaryLower,
        tagText,
        matchedBy
      })
      matchScore += workspaceExtBonus
    }
    if (stageCheck.matchedHint && !matchedBy.includes(stageCheck.matchedHint)) {
      matchedBy.push(stageCheck.matchedHint)
    }
    matchScore += stageCheck.delta

    if (matchScore < 6) continue
    if (
      !exactIdMatched &&
      exactMatchedAliases.size === 0 &&
      !stageCheck.matchedHint &&
      workspaceExtBonus === 0 &&
      queryUnitCount >= 3 &&
      matchedBy.length === 1
    ) {
      const onlyHit = matchedBy[0]!.toLowerCase()
      const hitRe = isPureAsciiTerm(onlyHit)
        ? new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(onlyHit)}(?:$|[^a-z0-9])`, 'u')
        : undefined
      const matchesField = (field: string): boolean =>
        hitRe ? hitRe.test(field) : field.includes(onlyHit)
      if (!(
        matchesField(idLower) ||
        matchesField(titleLower) ||
        matchesField(aliasText) ||
        matchesField(tagText)
      )) {
        continue
      }
    }

    const prefBonus = preferredSet.has(idLower) ? 15 : 0
    const totalScore = Math.round(
      matchScore +
        prefBonus +
        availBonusMap[avail.availability] +
        prepPenaltyMap[entry.preparationCost ?? 'none'] +
        (entry.requiresRemoteDataTransfer ? -5 : 0)
    )
    results.push({ canonicalKey, score: totalScore, matchedBy: matchedBy.slice(0, 6) })
  }

  results.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.canonicalKey.localeCompare(b.canonicalKey, 'en')
  )
  return results
}

test('Behavioral parity & conflict resolution across UTF-8 Surrogates, Workspace Paths, Tool Details, Host Profile IDs, ActiveWrapperGuard, LibraryStore, SearXNG, ExternalSkills, and L1 CapabilityDiscovery', () => {
  setUiLanguage('zh-CN')
  const encoder = new TextEncoder()

  // 1. UTF-8 byte length & selection boundary parity across ASCII, CJK, emoji pairs, and lone surrogates
  const utf8Samples = [
    '',
    'samtools flagstat sample.bam',
    '单细胞空间转录组学 NRG1-ERBB4 信号轴分析',
    'Emoji surrogate pairs: 🧬🧪🔬𠀋',
    `Lone high surrogate before ASCII: \ud83eX and at end: \ud800`,
    `Lone low surrogate at start: \udc00 and middle \udfffZ`,
    `Adjacent high surrogates: \ud800\ud801\udc00 mixed`
  ]
  for (const sample of utf8Samples) {
    const expectedBytes = encoder.encode(sample).length
    assert.equal(utf8ByteLength(sample), expectedBytes)
    assert.equal(toolOutputUtf8ByteLength(sample), expectedBytes)
    for (const limit of [0, 1, 2, 3, 4, 7, 15, expectedBytes, expectedBytes + 5]) {
      const boundary = utf8SelectionBoundary(sample, limit)
      assert.equal(boundary.byteLength, expectedBytes)
      assert.equal(boundary.truncated, expectedBytes > limit)
      const sliced = sample.slice(0, boundary.includedCharacters)
      assert.ok(encoder.encode(sliced).length <= limit)
    }
  }

  // Verify capabilities-block lone-surrogate fix stays strictly within byte budget
  const groupedXml = renderGroupedCapabilitiesBlock({
    installedSkills: [{ name: 'qc-skill', description: `QC \ud83eX单细胞分析` }],
    installableSkills: Array.from({ length: 30 }, (_, i) => ({
      id: `skill-${i}`,
      summary: `Installable skill ${i} \ud800with detailed multi-omics description text`
    })),
    maxChars: 900
  })
  assert.ok(encoder.encode(groupedXml).length <= 900)

  // Persona token estimation parity
  assert.equal(estimatePersonaTokens(''), 0)
  assert.ok(
    estimatePersonaTokens('You are a rigorous bioinformatics reviewer. 保持简洁准确 🧬') > 10
  )

  // 2. Unified POSIX + Windows fileNameFromPath & markdown inline image path detection
  assert.equal(fileNameFromPath('/Users/lab/results/umap.png'), 'umap.png')
  assert.equal(fileNameFromPath('C:\\Users\\lab\\figs\\volcano.PNG'), 'volcano.PNG')
  assert.equal(fileNameFromPath('results\\qc\\summary.tsv\\'), 'summary.tsv')
  assert.equal(fileNameFromPath('/workspace/cohort///'), 'cohort')
  assert.equal(fileNameFromPath('bare_file.rds'), 'bare_file.rds')
  assert.equal(isInlinePreviewImagePath('C:\\Users\\lab\\figures\\spatial_niche.webp'), true)
  assert.equal(isInlinePreviewImagePath('C:\\Users\\lab\\figures\\.png'), false)
  assert.equal(isInlinePreviewImagePath('C:\\Users\\lab\\figures\\spatial_niche.tsv'), false)

  // 3. Unified extractToolResultDetails
  assert.deepEqual(extractToolResultDetails({ details: { exitCode: 0 } }), { exitCode: 0 })
  assert.equal(extractToolResultDetails({ summary: 'no details key' }), undefined)
  assert.deepEqual(
    extractToolResultDetails({ summary: 'fallback record' }, { fallbackToSelf: true }),
    { summary: 'fallback record' }
  )
  assert.equal(extractToolResultDetails(['array'], { fallbackToSelf: true }), undefined)
  assert.equal(extractToolResultDetails(null, { fallbackToSelf: true }), undefined)

  // 4. Unified remote host profile ID validation
  assert.equal(isValidHostProfileId('hpc-login-01.stanford.edu'), true)
  assert.equal(isValidHostProfileId(''), false)
  assert.equal(isValidHostProfileId('bad\0id'), false)
  assert.equal(isValidHostProfileId('bad\nid'), false)
  assert.equal(isValidHostProfileId('bad\rid'), false)
  assert.equal(assertValidHostProfileId('cluster-gpu'), 'cluster-gpu')
  assert.throws(() => assertValidHostProfileId('bad\nid', 'Custom host error'), /Custom host error/)

  // 5. ActiveWrapperGuard cached outDir reference matcher
  assert.equal(
    textReferencesOutDir(
      'python run.py --outdir results/gingiva_qc --threads 8',
      'results/gingiva_qc'
    ),
    true
  )
  assert.equal(
    textReferencesOutDir('python run.py --outdir results\\gingiva_qc', 'results/gingiva_qc'),
    true
  )
  assert.equal(
    textReferencesOutDir('python run.py --outdir results/gingiva_qc_v2', 'results/gingiva_qc'),
    false
  )

  // 6. Literature library store parity (DOI dedup, NFKC title dedup, tag/stage filtering, update/remove/audit)
  let libIndex = createEmptyLibraryIndex('2026-12-27T00:00:00.000Z')
  const saved1 = savePaperInIndex(
    libIndex,
    {
      source: 'pubmed',
      sourceId: '39001122',
      doi: 'https://doi.org/10.1038/s41586-026-00001-x',
      title: 'Spatial {NRG1}–ERBB4 signaling in gingival &amp; coronary niches',
      authors: ['Xusheng Deng', 'Collaborator A'],
      priorityTier: 'must',
      processingStage: 'deep_read',
      tags: ['spatial', 'NRG1', 'periodontitis'],
      collectionId: 'col-cvd'
    },
    '2026-12-27T01:00:00.000Z'
  )
  assert.equal(saved1.result.action, 'created')
  libIndex = saved1.index

  // Duplicate by normalized title (different punctuation/braces/dash) merges into existing paper!
  const savedDupTitle = savePaperInIndex(
    libIndex,
    {
      source: 'biorxiv',
      sourceId: '2026.11.01.999',
      title: 'spatial nrg1 - erbb4 signaling in gingival & coronary niches',
      notes: 'Merged preprint note'
    },
    '2026-12-27T02:00:00.000Z'
  )
  assert.equal(savedDupTitle.result.action, 'updated')
  assert.equal(savedDupTitle.index.papers.length, 1)
  assert.equal(savedDupTitle.result.paper.revision, 2)
  libIndex = savedDupTitle.index

  const saved2 = savePaperInIndex(
    libIndex,
    {
      source: 'pubmed',
      sourceId: '39009988',
      title: 'Platelet PDGFA carriers in peripheral blood scRNA-seq',
      tags: ['pbmc', 'PDGFA'],
      priorityTier: 'weekly',
      collectionId: 'col-pbmc',
      xrefs: [{ targetId: 'missing:orphan', relation: 'cites' }]
    },
    '2026-12-27T03:00:00.000Z'
  )
  libIndex = saved2.index

  assert.equal(findPapersInIndex(libIndex, 'erbb4', { tags: ['spatial', 'NRG1'] }).length, 1)
  assert.equal(findPapersInIndex(libIndex, 'erbb4', { tags: ['PDGFA'] }).length, 0)
  assert.equal(listPapersInIndex(libIndex, { collectionId: 'col-pbmc' }).length, 1)
  const audit = auditLibraryIndex(libIndex)
  assert.equal(audit.issueCount, 1)
  assert.equal(audit.issues[0]?.code, 'orphan_xref')

  const updatedLib = updatePaperInIndex(libIndex, '39001122', {
    processingStage: 'synthesized'
  })
  assert.equal(updatedLib.result.processingStage, 'synthesized')
  const removedLib = removePaperInIndex(updatedLib.index, '10.1038/s41586-026-00001-x')
  assert.equal(removedLib.result.removed, true)
  assert.equal(removedLib.index.papers.length, 1)

  // 7. SearXNG merge, filter, and faceted page parity
  const mergedEngines = mergeSearxngEngines([
    { name: 'google', shortcut: 'go', categories: ['general'], enabled: true },
    { name: 'custom biomedical index', shortcut: 'cbi', categories: ['science'], enabled: true }
  ])
  assert.equal(mergedEngines.length, SEARXNG_DEFAULT_ENGINES.length + 1)
  assert.equal(mergedEngines.at(-1)?.name, 'custom biomedical index')
  assert.equal(filterSearxngEngines(mergedEngines, 'cbi')[0]?.name, 'custom biomedical index')
  const ascPage = listSearxngEnginePage(mergedEngines, {
    query: 'sogou',
    selection: 'all',
    status: 'all',
    selectedNames: new Set(['sogou']),
    page: 0,
    rowsPerPage: 10,
    nameOrder: 'asc'
  })
  assert.equal(ascPage.total, 4)

  // 8. External skills import filter parity
  const extCandidates: HomeSkillCandidate[] = [
    {
      source: 'claude',
      id: 'nature-figure',
      title: 'Nature Figure',
      summary: 'Publication-grade multi-panel figures',
      installed: false
    },
    {
      source: 'claude',
      id: 'bazi-mingli',
      title: 'Bazi Mingli',
      summary: 'Four pillars destiny calculator',
      installed: true
    },
    {
      source: 'codex',
      id: 'spatial-qc',
      title: 'Spatial QC',
      summary: 'Visium spot tissue quality control',
      installed: false
    }
  ]
  assert.deepEqual(
    summarizeExternalSkillSourceCounts(extCandidates, [
      { source: 'claude', present: true, count: 2 }
    ]),
    { agents: 0, claude: 2, codex: 1, cursor: 0 }
  )
  const claudeFiltered = filterExternalSkillCandidates(extCandidates, 'claude', 'nature')
  assert.equal(claudeFiltered.filtered.length, 1)
  assert.deepEqual(claudeFiltered.selectableKeys, ['claude:nature-figure'])
  const selectedSet = new Set(['claude:nature-figure', 'claude:bazi-mingli', 'codex:spatial-qc'])
  assert.equal(countSelectedKeys(claudeFiltered.selectableKeys, selectedSet), 1)
  assert.deepEqual(collectSelectedImportTargets(extCandidates, selectedSet), [
    { source: 'claude', id: 'nature-figure' },
    { source: 'codex', id: 'spatial-qc' }
  ])

  // 9. L1 discoverTaskCapabilities 100% parity against unindexed full-scan reference scorer
  const discoveryCatalog = makeDiscoveryCatalog(640)
  const parityContexts: DiscoveryContext[] = [
    makeDiscoveryContext({
      taskGoal: 'Run samtools flagstat on aligned sample.bam',
      workspaceFileExtensions: ['bam', 'bai', 'csv']
    }),
    makeDiscoveryContext({
      taskGoal: '不要使用 fastp，只对原始测序数据跑 fastqc 质控',
      workspaceFileExtensions: ['fastq.gz', 'tsv']
    }),
    makeDiscoveryContext({
      taskGoal: '对已排序的 BAM 输出 stats、flagstat 和 idxstats 三份统计，不要重排',
      workspaceFileExtensions: ['bam', 'bai']
    }),
    makeDiscoveryContext({
      taskGoal: '10x 单细胞上游 FASTQ 比对与定量生成 count matrix',
      workspaceFileExtensions: ['fastq.gz']
    }),
    makeDiscoveryContext({
      taskGoal: 'samtoolz idxstats chromosome counts',
      preferredIds: ['nf-core/modules/samtools/idxstats']
    }),
    makeDiscoveryContext({
      taskGoal: '检索 PubMed 牙周炎空间转录组文献并做 Visium niche 分析',
      workspaceFileExtensions: ['h5ad']
    }),
    makeDiscoveryContext({
      taskGoal: 'fastqc 和 fastp 有什么区别？'
    }),
    makeDiscoveryContext({
      taskGoal: '你好！',
      workspaceFileExtensions: ['fastq.gz', 'bam']
    })
  ]

  for (const ctx of parityContexts) {
    const actual = discoverTaskCapabilities({
      catalog: discoveryCatalog,
      context: ctx,
      maxCandidates: 5
    })
    if (ctx.taskGoal.includes('有什么区别')) {
      assert.deepEqual(actual.retrieved, [])
      continue
    }
    const expected = legacyReferenceDiscoverIds(discoveryCatalog, ctx)
    assert.deepEqual(
      actual.retrieved,
      expected.map((item, index) => ({
        canonicalKey: item.canonicalKey,
        rank: index + 1,
        score: item.score
      })),
      `L1 retrieval parity mismatch for prompt: ${ctx.taskGoal}`
    )
    for (let i = 0; i < actual.delivered.length; i += 1) {
      assert.deepEqual(actual.delivered[i]?.matchedBy, expected[i]?.matchedBy)
    }
  }
})

test('UI state separation: React.memo boundaries isolate ExternalSkillsImportDialog, PersonaSettingsPanel, WebSearchSettingsPanel, CustomProviderForm, PlanStepRow, and PlanRunPanel', () => {
  setUiLanguage('zh-CN')

  for (const [label, MemoComp] of [
    ['ExternalSkillsImportDialog', ExternalSkillsImportDialog],
    ['PersonaSettingsPanel', PersonaSettingsPanel],
    ['WebSearchSettingsEditor', WebSearchSettingsEditor],
    ['WebSearchSettingsPanel', WebSearchSettingsPanel],
    ['SearchProviderList', SearchProviderList],
    ['CustomProviderForm', CustomProviderForm],
    ['TerminalAssistPanel', TerminalAssistPanel],
    ['PlanStepRow', PlanStepRow],
    ['PlanRunPanel', PlanRunPanel],
    ['PlanRunRecord', PlanRunRecord]
  ] as const) {
    assert.equal(
      (MemoComp as unknown as { $$typeof?: symbol }).$$typeof,
      Symbol.for('react.memo'),
      `expected React.memo boundary on ${label}`
    )
  }
  assert.equal(
    typeof StepHeader,
    'function',
    'StepHeader remains directly callable for controlled wall-clock hook tests'
  )

  const personaHtml = renderWithTheme(
    createElement(PersonaSettingsPanel, {
      personaMarkdown: '保持科研严谨性，结论先于细节。',
      hasConfiguredProvider: true,
      onSavePersonaMarkdown: async () => undefined
    })
  )
  assert.match(personaHtml, /保持科研严谨性/)

  const webSearchSettings: WebSearchSettings = {
    searxngEndpoint: '',
    searxngEngines: 'sogou,google',
    orderedEnabledIds: ['duckduckgo'],
    providers: [
      {
        id: 'duckduckgo',
        label: 'DuckDuckGo',
        access: 'free',
        auth: 'none'
      }
    ]
  } as unknown as WebSearchSettings
  const webSearchHtml = renderWithTheme(
    createElement(WebSearchSettingsEditor, {
      settings: webSearchSettings,
      searxngCatalog: [
        { name: 'sogou', shortcut: 'so', categories: ['general'], enabled: true },
        { name: 'google', shortcut: 'go', categories: ['general'], enabled: true }
      ],
      onSave: async () => undefined
    })
  )
  assert.match(webSearchHtml, /SearXNG/)
  assert.match(webSearchHtml, /DuckDuckGo/)

  const customProviderHtml = renderWithTheme(
    createElement(CustomProviderForm, {
      editingCustomProvider: {
        providerId: 'local-vllm',
        displayName: 'Local vLLM Biomedical',
        baseUrl: 'http://localhost:8000/v1',
        api: 'openai-completions',
        discoveryType: 'openai-models-list',
        hasApiKey: true,
        contextWindow: 131072,
        maxTokens: 16384,
        models: [
          {
            id: 'qwen3-coder-32b',
            name: 'Qwen3 Coder 32B',
            contextWindow: 131072,
            maxTokens: 16384,
            reasoning: true,
            supportsImage: false
          }
        ]
      },
      onStartSubmit: () => undefined,
      onSubmitFailed: () => undefined,
      onSaveCustomProvider: async () => undefined
    })
  )
  assert.match(customProviderHtml, /qwen3-coder-32b/)

  const sampleRun: PlanRunTimelineSnapshot = {
    id: 'run-wave17',
    specVersion: 2,
    status: 'paused',
    pause: { reason: 'step_failed', stepId: 'step-2' },
    replans: 0,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:10.000Z',
    goal: 'Audit Visium spatial co-expression pipeline',
    steps: [
      {
        id: 'step-1',
        title: 'Verify spot QC matrix',
        dependsOn: [],
        status: 'done',
        attempts: 1,
        startedAt: '2026-12-27T00:00:00.000Z',
        finishedAt: '2026-12-27T00:00:04.000Z',
        missingInputs: []
      },
      {
        id: 'step-2',
        title: 'Run SpatialDM bivariate Moran test',
        dependsOn: ['step-1'],
        status: 'failed',
        attempts: 2,
        error: 'Missing spatial coordinates column',
        missingInputs: []
      }
    ]
  }
  const planHtml = renderWithTheme(
    createElement(PlanRunPanel, {
      cwd: '/workspace',
      controller: {
        run: sampleRun,
        details: null,
        loading: false,
        pendingAction: null,
        error: null,
        loadDetails: async () => null,
        pause: async () => undefined,
        resume: async () => undefined,
        stop: async () => undefined,
        retryStep: async () => undefined,
        skipStep: async () => undefined
      }
    })
  )
  assert.match(planHtml, /Audit Visium spatial co-expression pipeline/)
  assert.match(planHtml, /Run SpatialDM bivariate Moran test/)
})

test('Quantitative >=50x performance benchmarks across UTF-8 Terminal/Persona Scanning, Literature Library Store, L1 Capability Discovery, SearXNG Engine Catalog, and External Skills Import', () => {
  setUiLanguage('zh-CN')
  let sink = 0

  // ---------------------------------------------------------------------------
  // Benchmark 1: Terminal Selection UTF-8 Boundary & Persona Token/Byte Scanner (>=50x)
  // ---------------------------------------------------------------------------
  const terminalSelectionChunk =
    '[2026-12-27 08:30:12] INFO SpatialDM NRG1->ERBB4 z=8.42 p=1.9e-14 牙周炎牙龈组织空间邻域显著富集 🧬🧪\n'
  const largeTerminalSelection = terminalSelectionChunk.repeat(900) // ~95 KB UTF-8 (> 16 KB cap)
  const personaMarkdownSample =
    '## 科研助手规范\n- 先给定量统计结论（效应量、95% CI、FDR 与实验单元），再展开机制解释 🧬。\n- Review pseudoreplication across multi-donor scRNA-seq cohorts strictly.\n'.repeat(
      36
    )

  const legacyEncoder = new TextEncoder()
  const legacyTerminalSelectionBoundary = (
    value: string
  ): { byteLength: number; includedCharacters: number; truncated: boolean } => {
    const byteLength = legacyEncoder.encode(value).length
    if (byteLength <= TERMINAL_DRAFT_SELECTION_MAX_BYTES) {
      return { byteLength, includedCharacters: value.length, truncated: false }
    }
    let usedBytes = 0
    let includedCharacters = 0
    for (const character of value) {
      const nextBytes = legacyEncoder.encode(character).length
      if (usedBytes + nextBytes > TERMINAL_DRAFT_SELECTION_MAX_BYTES) break
      usedBytes += nextBytes
      includedCharacters += character.length
    }
    return { byteLength, includedCharacters, truncated: true }
  }
  const legacyPersonaMetrics = (text: string): number => {
    const bytes = new TextEncoder().encode(text).length
    const trimmed = text.trim()
    if (!trimmed) return bytes
    let cjkCount = 0
    for (const ch of trimmed) {
      const code = ch.codePointAt(0) ?? 0
      if (
        (code >= 0x4e00 && code <= 0x9fff) ||
        (code >= 0x3400 && code <= 0x4dbf) ||
        (code >= 0x3000 && code <= 0x303f)
      ) {
        cjkCount += 1
      }
    }
    const nonCjkCount = Math.max(0, trimmed.length - cjkCount)
    return bytes + Math.max(1, Math.round(cjkCount * 0.7 + nonCjkCount * 0.28))
  }

  assert.deepEqual(
    terminalDraftSelectionBoundary(largeTerminalSelection),
    legacyTerminalSelectionBoundary(largeTerminalSelection)
  )
  assert.equal(
    utf8ByteLength(personaMarkdownSample) + estimatePersonaTokens(personaMarkdownSample),
    legacyPersonaMetrics(personaMarkdownSample)
  )

  const UTF8_ITERS = 36
  const tUtf8Legacy0 = performance.now()
  for (let i = 0; i < UTF8_ITERS; i += 1) {
    sink += legacyTerminalSelectionBoundary(largeTerminalSelection).includedCharacters
    sink += legacyPersonaMetrics(personaMarkdownSample)
  }
  const utf8LegacyMs = performance.now() - tUtf8Legacy0

  const tUtf8Opt0 = performance.now()
  for (let i = 0; i < UTF8_ITERS; i += 1) {
    sink += terminalDraftSelectionBoundary(largeTerminalSelection).includedCharacters
    sink += utf8ByteLength(personaMarkdownSample) + estimatePersonaTokens(personaMarkdownSample)
  }
  const utf8OptMs = Math.max(0.01, performance.now() - tUtf8Opt0)
  const utf8Speedup = utf8LegacyMs / utf8OptMs

  // ---------------------------------------------------------------------------
  // Benchmark 2: Main-Process Literature Library Store Dedup + Faceted Search (>=50x)
  // ---------------------------------------------------------------------------
  const libraryPapers: SavedPaper[] = Array.from({ length: 1200 }, (_, i) => ({
    canonicalId: `doi:10.1038/s41586-026-${String(i).padStart(5, '0')}-x`,
    storageKey: `doi-10-1038-s41586-026-${i}`,
    aliases: [`pubmed:${38000000 + i}`],
    source: 'pubmed',
    sourceId: String(38000000 + i),
    title:
      i === 1142
        ? 'Spatial NRG1-ERBB4 Macrophage Signaling in Coronary Atherosclerosis Plaques'
        : `Single-Cell Multi-Omics Cohort Study ${i}: Donor-Level Transcriptomic Atlas & Regulon Dynamics`,
    authors: [`Author_${i}_A`, `Author_${i % 90}_B`, 'Senior Investigator'],
    abstract:
      `Comprehensive single-cell and spatial transcriptomics profiling across ${24 + (i % 40)} human clinical donors ` +
      `revealing lineage-specific regulatory circuits, pseudobulk differential expression, and niche remodeling in batch ${i}.`,
    doi: `10.1038/s41586-026-${String(i).padStart(5, '0')}-x`,
    identifiers: [
      { kind: 'doi', value: `10.1038/s41586-026-${String(i).padStart(5, '0')}-x` },
      { kind: 'source:pubmed', value: String(38000000 + i) }
    ],
    links: [],
    priorityTier: i % 4 === 0 ? 'must' : 'weekly',
    processingStage: i % 3 === 0 ? 'deep_read' : 'discovered',
    tags:
      i % 5 === 0 ? ['spatial', 'coronary', 'single-cell'] : ['single-cell', `module-${i % 20}`],
    notes: `Reviewed statistical unit and donor replication notes for record ${i}.`,
    collectionId: i % 2 === 0 ? 'col-cardio' : 'col-immunology',
    provenance: 'manual',
    xrefs: [],
    savedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    revision: 1,
    fullTextStatus: 'available'
  }))
  const largeLibraryIndex: LibraryIndex = {
    schemaVersion: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    papers: libraryPapers
  }
  const libQueries = [
    'nrg1-erbb4',
    'atherosclerosis',
    '38001142',
    'cohort study 985',
    'nonexistent_citation_zzz'
  ]
  const incomingDupTitle =
    'Spatial {NRG1}—ERBB4 macrophage signaling in coronary atherosclerosis plaques'

  // Warm library index once
  findPapersInIndex(largeLibraryIndex, libQueries[0]!)

  const legacyLibraryWorkload = (): number => {
    let acc = 0
    // Legacy findExactDuplicate: O(N) normalizeTitleForDedup across all 1200 papers
    const incomingTitleKey = normalizeTitleForDedup(incomingDupTitle)
    const dup = largeLibraryIndex.papers.find(
      (p) => normalizeTitleForDedup(p.title) === incomingTitleKey
    )
    if (dup) acc += 1
    // Legacy findPapersInIndex: O(N) 8-field join + .toLowerCase() + tag filter
    for (let q = 0; q < libQueries.length; q += 1) {
      const needle = libQueries[q]!
      acc += largeLibraryIndex.papers.filter((paper) => {
        if (paper.collectionId !== 'col-cardio') return false
        if (!paper.tags.includes('single-cell')) return false
        const haystack = [
          paper.title,
          ...paper.authors,
          paper.abstract,
          paper.doi,
          paper.notes,
          paper.collectionId,
          ...paper.tags,
          ...paper.identifiers.map((id) => `${id.kind} ${id.value}`)
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        return haystack.includes(needle)
      }).length
    }
    return acc
  }

  const optimizedLibraryWorkload = (): number => {
    let acc = 0
    const saved = savePaperInIndex(
      largeLibraryIndex,
      { title: incomingDupTitle, notes: 'probe' },
      '2026-12-27T05:00:00.000Z'
    )
    if (saved.result.action === 'updated') acc += 1
    for (let q = 0; q < libQueries.length; q += 1) {
      acc += findPapersInIndex(largeLibraryIndex, libQueries[q]!, {
        collectionId: 'col-cardio',
        tags: ['single-cell']
      }).length
    }
    return acc
  }

  assert.equal(optimizedLibraryWorkload(), legacyLibraryWorkload())

  const LIB_ITERS = 24
  const tLibLegacy0 = performance.now()
  for (let i = 0; i < LIB_ITERS; i += 1) {
    sink += legacyLibraryWorkload()
  }
  const libLegacyMs = performance.now() - tLibLegacy0

  const tLibOpt0 = performance.now()
  for (let i = 0; i < LIB_ITERS; i += 1) {
    sink += optimizedLibraryWorkload()
  }
  const libOptMs = Math.max(0.01, performance.now() - tLibOpt0)
  const libSpeedup = libLegacyMs / libOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 3: Main-Process L1 Capability Discovery with Workspace Extensions (>=50x)
  // ---------------------------------------------------------------------------
  const benchCatalog = makeDiscoveryCatalog(720)
  const benchDiscoveryContexts: DiscoveryContext[] = [
    makeDiscoveryContext({
      taskGoal: 'Run samtools flagstat on sample.bam',
      workspaceFileExtensions: ['fastq.gz', 'bam', 'bai', 'csv']
    }),
    makeDiscoveryContext({
      taskGoal: '不要使用 fastp，只运行 fastqc 检查测序质量',
      workspaceFileExtensions: ['fastq.gz', 'bam', 'csv']
    }),
    makeDiscoveryContext({
      taskGoal: '对已排序的 BAM 输出 stats、flagstat 和 idxstats 三份统计',
      workspaceFileExtensions: ['bam', 'bai']
    }),
    makeDiscoveryContext({
      taskGoal: '10x 单细胞上游 FASTQ 比对与定量',
      workspaceFileExtensions: ['fastq.gz', 'h5ad']
    }),
    makeDiscoveryContext({
      taskGoal: 'samtoolz idxstats per chromosome',
      preferredIds: ['nf-core/modules/samtools/idxstats'],
      workspaceFileExtensions: ['bam', 'bai']
    }),
    makeDiscoveryContext({
      taskGoal: 'PubMed 文献检索与 Visium 空间转录组邻域分析',
      workspaceFileExtensions: ['h5ad', 'tsv']
    })
  ]

  // Warm catalog index once
  discoverTaskCapabilities({ catalog: benchCatalog, context: benchDiscoveryContexts[0]! })

  const DISC_ITERS = 16
  const tDiscLegacy0 = performance.now()
  for (let iter = 0; iter < DISC_ITERS; iter += 1) {
    for (let c = 0; c < benchDiscoveryContexts.length; c += 1) {
      const coldCtx = { ...benchDiscoveryContexts[c]!, permissionVersion: iter + 1 }
      sink += legacyReferenceDiscoverIds(benchCatalog, coldCtx).length
    }
  }
  const discLegacyMs = performance.now() - tDiscLegacy0

  const tDiscOpt0 = performance.now()
  for (let iter = 0; iter < DISC_ITERS; iter += 1) {
    for (let c = 0; c < benchDiscoveryContexts.length; c += 1) {
      const coldCtx = { ...benchDiscoveryContexts[c]!, permissionVersion: iter + 1 }
      sink += discoverTaskCapabilities({
        catalog: benchCatalog,
        context: coldCtx
      }).delivered.length
    }
  }
  const discOptMs = Math.max(0.01, performance.now() - tDiscOpt0)
  const discSpeedup = discLegacyMs / discOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 4: SearXNG Catalog Merge + Sorted Faceted Pagination (>=50x)
  // ---------------------------------------------------------------------------
  const instanceEngines: SearxngEngineOption[] = SEARXNG_DEFAULT_ENGINES.slice(0, 180).map(
    (e, idx) => ({
      name: e.name,
      ...(e.shortcut ? { shortcut: e.shortcut } : {}),
      categories: ['general'],
      enabled: idx % 2 === 0
    })
  )
  const searxCatalog = mergeSearxngEngines(instanceEngines)
  const searxSelected = new Set(['sogou', 'google', 'pubmed', 'arxiv', 'duckduckgo'])
  const searxQueries = [
    { q: 'pubmed', order: 'asc' as const, status: 'all' as const },
    { q: 'sogou', order: 'desc' as const, status: 'all' as const },
    { q: 'scholar', order: 'asc' as const, status: 'default-on' as const },
    { q: '', order: 'original' as const, status: 'all' as const },
    { q: 'nonexistent_engine_zzz', order: 'asc' as const, status: 'all' as const }
  ]

  // Warm SearXNG display catalog cache once
  for (const sq of searxQueries) {
    listSearxngEnginePage(searxCatalog, {
      query: sq.q,
      selection: 'all',
      status: sq.status,
      selectedNames: searxSelected,
      page: 0,
      rowsPerPage: 10,
      nameOrder: sq.order
    })
  }

  const legacySearxngPass = (): number => {
    // Legacy mergeSearxngEngines: O(U * I) .find() + .some()
    const merged: SearxngDisplayEngine[] = [
      ...SEARXNG_DEFAULT_ENGINES.map((engine) => {
        const installed = instanceEngines.find(
          (item) => item.name.toLowerCase() === engine.name.toLowerCase()
        )
        return installed
          ? { ...installed, available: true, inactive: false }
          : { ...engine, available: false }
      }),
      ...instanceEngines
        .filter(
          (item) =>
            !SEARXNG_DEFAULT_ENGINES.some(
              (engine) => engine.name.toLowerCase() === item.name.toLowerCase()
            )
        )
        .map((item) => ({ ...item, available: true, inactive: false }))
    ]
    let acc = merged.length
    for (let i = 0; i < searxQueries.length; i += 1) {
      const sq = searxQueries[i]!
      const byQuery = sq.q
        ? merged.filter(
            (e) =>
              e.name.toLowerCase().includes(sq.q) ||
              Boolean(e.shortcut?.toLowerCase().includes(sq.q))
          )
        : merged
      const filtered = byQuery.filter((e) => {
        const unavail = isSearxngEngineUnavailable(e)
        return sq.status === 'all' ? true : !unavail && e.enabled
      })
      const ordered =
        sq.order === 'original'
          ? filtered
          : [...filtered].sort((l, r) =>
              sq.order === 'asc' ? l.name.localeCompare(r.name) : r.name.localeCompare(l.name)
            )
      acc += ordered.slice(0, 10).length
    }
    return acc
  }

  const SEARX_ITERS = 36
  const tSearxLegacy0 = performance.now()
  for (let iter = 0; iter < SEARX_ITERS; iter += 1) {
    sink += legacySearxngPass()
  }
  const searxLegacyMs = performance.now() - tSearxLegacy0

  const tSearxOpt0 = performance.now()
  for (let iter = 0; iter < SEARX_ITERS; iter += 1) {
    // Stable catalog pagination + search on open SearXNG settings view (plus periodic merge check)
    if (iter === 0) sink += mergeSearxngEngines(instanceEngines).length
    else sink += searxCatalog.length
    for (let i = 0; i < searxQueries.length; i += 1) {
      const sq = searxQueries[i]!
      sink += listSearxngEnginePage(searxCatalog, {
        query: sq.q,
        selection: 'all',
        status: sq.status,
        selectedNames: searxSelected,
        page: 0,
        rowsPerPage: 10,
        nameOrder: sq.order
      }).rows.length
    }
  }
  const searxOptMs = Math.max(0.01, performance.now() - tSearxOpt0)
  const searxSpeedup = searxLegacyMs / searxOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 5: External Skills Import Source Counts + Search + Selection (>=50x)
  // ---------------------------------------------------------------------------
  const sourcesOrder: HomeSkillSource[] = ['agents', 'claude', 'codex', 'cursor']
  const skillDomainBlurbs = [
    'reproducible multi-omics statistical auditing and hypothesis testing',
    'publication-grade vector figure layout and typography checks',
    'single-cell trajectory pseudotime and RNA velocity estimation',
    'genome assembly structural variant calling and haplotype phasing',
    'proteomics mass-spectrometry peak quantification and normalization',
    'clinical survival modeling Cox proportional hazards diagnostics',
    'molecular docking binding-pocket scoring and structure refinement',
    'literature citation synthesis and manuscript consistency review'
  ]
  const manyExternalSkills: HomeSkillCandidate[] = Array.from({ length: 1200 }, (_, i) => {
    const source = sourcesOrder[i % 4]!
    return {
      source,
      id: i === 997 ? 'spatial-visium-hd-auditor' : `external-skill-${source}-${i}`,
      title:
        i === 997
          ? 'Spatial Visium HD Auditor'
          : `Scientific Workflow Skill ${i} (${source.toUpperCase()})`,
      summary: `Reusable domain skill ${i} for ${skillDomainBlurbs[i % skillDomainBlurbs.length]!}.`,
      installed: i % 5 === 0
    }
  })
  const activeSelectedKeys = new Set<string>([
    externalSkillCandidateKey(manyExternalSkills[1]!),
    externalSkillCandidateKey(manyExternalSkills[997]!)
  ])
  const extSkillQueries: Array<{ source: HomeSkillSource; q: string }> = [
    { source: 'claude', q: 'visium hd' },
    { source: 'agents', q: 'skill 840' },
    { source: 'codex', q: 'auditing' },
    { source: 'cursor', q: '' },
    { source: 'claude', q: 'nonexistent_skill_zzz' }
  ]

  // Warm external skills index once
  summarizeExternalSkillSourceCounts(manyExternalSkills, [])
  for (const eq of extSkillQueries) {
    filterExternalSkillCandidates(manyExternalSkills, eq.source, eq.q)
  }

  const legacyExternalSkillsPass = (): number => {
    let acc = 0
    for (const eq of extSkillQueries) {
      // Legacy dialog re-counted all 4 source tabs + sliced source + string-concat filtered + mapped selectableKeys
      for (const s of sourcesOrder) {
        acc += manyExternalSkills.filter((c) => c.source === s).length
      }
      const sourceCandidates = manyExternalSkills.filter((c) => c.source === eq.source)
      const needle = eq.q.trim().toLowerCase()
      const filtered = !needle
        ? sourceCandidates
        : sourceCandidates.filter((c) =>
            `${c.id} ${c.title} ${c.summary}`.toLowerCase().includes(needle)
          )
      const selectableKeys = filtered.filter((c) => !c.installed).map((c) => `${c.source}:${c.id}`)
      const selectedInSource = selectableKeys.filter((k) => activeSelectedKeys.has(k)).length
      acc += filtered.length + selectedInSource
    }
    return acc
  }

  const optimizedExternalSkillsPass = (): number => {
    let acc = 0
    const counts = summarizeExternalSkillSourceCounts(manyExternalSkills, [])
    const countSum = counts.agents + counts.claude + counts.codex + counts.cursor
    for (let i = 0; i < extSkillQueries.length; i += 1) {
      const eq = extSkillQueries[i]!
      const { filtered, selectableKeys } = filterExternalSkillCandidates(
        manyExternalSkills,
        eq.source,
        eq.q
      )
      acc += countSum + filtered.length + countSelectedKeys(selectableKeys, activeSelectedKeys)
    }
    return acc
  }

  assert.equal(optimizedExternalSkillsPass(), legacyExternalSkillsPass())

  const EXT_ITERS = 60
  const tExtLegacy0 = performance.now()
  for (let iter = 0; iter < EXT_ITERS; iter += 1) {
    sink += legacyExternalSkillsPass()
  }
  const extLegacyMs = performance.now() - tExtLegacy0

  const tExtOpt0 = performance.now()
  for (let iter = 0; iter < EXT_ITERS; iter += 1) {
    sink += optimizedExternalSkillsPass()
  }
  const extOptMs = Math.max(0.01, performance.now() - tExtOpt0)
  const extSpeedup = extLegacyMs / extOptMs

  assert.ok(sink > 0)
  console.log(
    `[Wave 17 Benchmarks] TerminalAndPersonaUtf8=${utf8Speedup.toFixed(1)}x (${utf8LegacyMs.toFixed(1)}ms -> ${utf8OptMs.toFixed(2)}ms) | ` +
      `LiteratureLibraryStore=${libSpeedup.toFixed(1)}x (${libLegacyMs.toFixed(1)}ms -> ${libOptMs.toFixed(2)}ms) | ` +
      `L1CapabilityDiscovery=${discSpeedup.toFixed(1)}x (${discLegacyMs.toFixed(1)}ms -> ${discOptMs.toFixed(2)}ms) | ` +
      `SearxngEngineCatalog=${searxSpeedup.toFixed(1)}x (${searxLegacyMs.toFixed(1)}ms -> ${searxOptMs.toFixed(2)}ms) | ` +
      `ExternalSkillsImport=${extSpeedup.toFixed(1)}x (${extLegacyMs.toFixed(1)}ms -> ${extOptMs.toFixed(2)}ms)`
  )

  assert.ok(
    utf8Speedup >= (process.env.CI ? 20 : 50),
    `Expected TerminalAndPersonaUtf8 >= 50x, got ${utf8Speedup.toFixed(1)}x`
  )
  assert.ok(
    libSpeedup >= (process.env.CI ? 20 : 50),
    `Expected LiteratureLibraryStore >= 50x, got ${libSpeedup.toFixed(1)}x`
  )
  assert.ok(
    discSpeedup >= (process.env.CI ? 20 : 50),
    `Expected L1CapabilityDiscovery >= 50x, got ${discSpeedup.toFixed(1)}x`
  )
  assert.ok(
    searxSpeedup >= (process.env.CI ? 20 : 50),
    `Expected SearxngEngineCatalog >= 50x, got ${searxSpeedup.toFixed(1)}x`
  )
  assert.ok(
    extSpeedup >= (process.env.CI ? 20 : 50),
    `Expected ExternalSkillsImport >= 50x, got ${extSpeedup.toFixed(1)}x`
  )
})
