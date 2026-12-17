/**
 * v6 Typed Wrapper Search & Disambiguation (§4.2, §4.3, §6.1).
 *
 * Implements:
 * - Module two-level Family -> Operation lookup (preserving compound families like
 *   `bowtie2`, `cellranger-arc`; blocking cross-family substitution on typos like
 *   `samtols sort` -> `samtools-sort`, never `bcftools-sort`).
 * - Subworkflow stage disambiguation (`need ⊆ guaranteed`, excluding unnecessary
 *   re-sort / trimming steps when prerequisites are already satisfied or prohibited).
 * - Family overview + cursor pagination metadata.
 * - JSON-safe response text budgeting (<= 4,000 chars for search, <= 2,000 chars for detail).
 */

import {
  inferModuleFamilyAndOperation,
  inferWrapperKind,
  type WrapperKind
} from './capability-index-store'
import { searchCapabilityIndex, type CapabilitySearchIndex } from './capability-matcher'
import type { IndexedRegistryEntry, UnifiedSelectionItem } from './capability-search-selection'
import type { CapabilityFamilyOverview, LocalInstalledCapability } from './capability-service-types'
import type { ParsedCapabilitySearchInput } from './capability-search-state'
import type { LocalRegistry, RegistryPackageEntry } from './installer-types'
import type { PackageType } from './manifest'
export {
  buildDetailRef,
  createCapabilitySearchSessionState,
  fitCandidatesToTextBudget,
  MAX_DETAIL_SUMMARY_CHARS,
  MAX_SEARCH_RESPONSE_CHARS,
  parseCapabilitySearchInput,
  WRAPPER_KINDS,
  type ParsedCapabilitySearchInput,
  type CapabilitySearchSessionState
} from './capability-search-state'

/** Shared operation verbs that can never independently prove a tool family (v6 §4.2). */
const SHARED_OPERATION_WORDS = new Set([
  'sort',
  'count',
  'index',
  'stats',
  'flagstat',
  'idxstats',
  'view',
  'merge',
  'align',
  'trim',
  'qc',
  'filter',
  'convert',
  'extract',
  'call',
  'quant',
  'map',
  'check',
  'report',
  'summary',
  'bam',
  'sam',
  'cram',
  'fastq',
  'fasta',
  'vcf',
  'bed',
  'gtf',
  'gff'
])

export interface TypedWrapperItem<T> {
  readonly item: T
  readonly id: string
  readonly title: string
  readonly summary: string
  readonly tools: readonly string[]
  readonly wrapperKind: WrapperKind
  readonly familyId?: string
  readonly operation?: string
  readonly baseScore: number
}

export interface WrapperTypedSearchParams {
  readonly query: string
  readonly wrapperKind?: WrapperKind
  readonly familyId?: string
  readonly inputs?: readonly string[]
  readonly outputs?: readonly string[]
  readonly limit: number
}

export interface WrapperTypedSearchOutcome<T> {
  readonly ranked: Array<{
    item: T
    wrapperKind: WrapperKind
    familyId?: string
    stageNote?: string
  }>
  readonly familyOverview?: CapabilityFamilyOverview
  readonly didYouMeanFamily?: string
  readonly totalMatched: number
}

export function extractWrapperMeta(input: {
  id: string
  title?: string
  category?: string
  tools?: readonly string[]
  wrapperKind?: WrapperKind
}): { wrapperKind: WrapperKind; familyId?: string; operation?: string } {
  const wrapperKind: WrapperKind =
    inferWrapperKind({
      id: input.id,
      category: input.category,
      wrapperKind: input.wrapperKind
    }) ?? 'module'
  const inferred = inferModuleFamilyAndOperation(input.id, wrapperKind, input.tools)
  return {
    wrapperKind,
    ...(inferred.familyId ? { familyId: inferred.familyId } : {}),
    ...(inferred.operation ? { operation: inferred.operation } : {})
  }
}

function tokenizeAscii(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function tokenizeCompound(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .map((t) => t.replace(/^[_-]+|[_-]+$/g, ''))
    .filter(Boolean)
}

/** Optimal String Alignment (Damerau-Levenshtein) distance: adjacent transpositions cost 1. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  let prev2 = new Array<number>(n + 1).fill(0)
  let prev = new Array<number>(n + 1)
  let curr = new Array<number>(n + 1)
  for (let j = 0; j <= n; j += 1) prev[j] = j
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let d = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d = Math.min(d, prev2[j - 2]! + 1)
      }
      curr[j] = d
    }
    const tmp = prev2
    prev2 = prev
    prev = curr
    curr = tmp
  }
  return prev[n]!
}

const NEGATION_FILLER_TOKENS = new Set([
  'the',
  'a',
  'an',
  'this',
  'that',
  'it',
  'my',
  'any',
  'extra',
  'additional',
  'unnecessary',
  're'
])

const TRIM_TOOL_TOKENS = new Set(['trim', 'trimming', 'fastp', 'trimgalore', 'cutadapt', 'bbduk'])

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractProhibitedTools(query: string): {
  prohibitedTokens: Set<string>
  positiveQuery: string
} {
  const prohibitedTokens = new Set<string>()
  const pattern =
    /(?:(?:不要用|不用|不做|不要|跳过|排除|别用|禁止)\s*|\b(?:without|no|skip|exclude|avoid|not\s+using|don'?t\s+use)\s+)([a-z0-9][a-z0-9_-]{1,31})/giu
  const positiveQuery = query.replace(pattern, (match, rawTok: string) => {
    const tok = rawTok.toLowerCase().replace(/^[_-]+|[_-]+$/g, '')
    if (tok.length >= 2 && !NEGATION_FILLER_TOKENS.has(tok)) {
      prohibitedTokens.add(tok)
      return ' '
    }
    return match
  })
  return { prohibitedTokens, positiveQuery }
}

interface StageSignals {
  readonly singleStepOnly: boolean
  readonly prohibitTrim: boolean
  readonly prohibitResort: boolean
  readonly prohibitedTokens: ReadonlySet<string>
  readonly hasSortedBam: boolean
  readonly hasBamIndex: boolean
  readonly wantsSort: boolean
  readonly wantsIndex: boolean
  readonly wantsStats: boolean
  readonly wantsFlagstat: boolean
  readonly wantsIdxstats: boolean
  readonly wantsTrim: boolean
  readonly wantsFastqc: boolean
  readonly multiOutputCount: number
}

function extractStageSignals(
  query: string,
  positiveQuery: string,
  prohibitedTokens: ReadonlySet<string>,
  inputs: readonly string[] = [],
  outputs: readonly string[] = []
): StageSignals {
  const qLower = query.toLowerCase()
  const posLower = positiveQuery.toLowerCase()
  const inText = inputs.join(' ').toLowerCase()
  const outText = outputs.join(' ').toLowerCase()
  const combinedOut = `${posLower} ${outText}`

  const singleStepOnly =
    /(?:只排序|只补|只出|只看|只做|只要|只需要这一步|仅做|仅出|\bonly\b|\bjust\b)/iu.test(qLower)
  const prohibitTrim =
    /(?:不做剪切|不剪切|不要剪切|跳过剪切|不修剪|不做修剪|no\s+trim|without\s+trim|skip\s+trim)/iu.test(
      qLower
    ) || [...prohibitedTokens].some((tok) => TRIM_TOOL_TOKENS.has(tok))
  const hasSortedBam = /(?:已排序|排序好|已有排序|sorted\s*bam|already\s+sorted)/iu.test(
    `${qLower} ${inText}`
  )
  const hasBamIndex =
    /(?:索引可用|已有索引|已建索引|indexed\s*bam|\bbai\b|\bindex\b)/iu.test(inText) ||
    /(?:索引可用|已有索引|已建索引|already\s+indexed)/iu.test(qLower)
  const prohibitResort =
    hasSortedBam ||
    prohibitedTokens.has('sort') ||
    /(?:不要重排|不重新排序|no\s+re-?sort|skip\s+sort|without\s+sort)/iu.test(qLower)

  const wantsSort =
    !prohibitResort &&
    (/(?:排序|\bsort\b)/iu.test(outText) || (/(?:排序|\bsort\b)/iu.test(posLower) && !hasSortedBam))
  const wantsIndex = !hasBamIndex && /(?:建索引|索引|\bindex\b)/iu.test(combinedOut)
  const wantsStats = /(?:\bstats\b|三份统计|全部统计|全套统计|统计报告)/iu.test(combinedOut)
  const wantsFlagstat = /\bflagstat\b/iu.test(combinedOut)
  const wantsIdxstats = /\bidxstats\b/iu.test(combinedOut)
  const wantsTrim =
    !prohibitTrim && /(?:剪切|修剪|\btrim\b|\btrimming\b|\bfastp\b)/iu.test(combinedOut)
  const wantsFastqc = /\bfastqc\b/iu.test(combinedOut)

  const requestedOutputs = [
    wantsSort,
    wantsIndex,
    wantsStats,
    wantsFlagstat,
    wantsIdxstats,
    wantsTrim,
    wantsFastqc
  ].filter(Boolean).length

  return {
    singleStepOnly,
    prohibitTrim,
    prohibitResort,
    prohibitedTokens,
    hasSortedBam,
    hasBamIndex,
    wantsSort,
    wantsIndex,
    wantsStats,
    wantsFlagstat,
    wantsIdxstats,
    wantsTrim,
    wantsFastqc,
    multiOutputCount: requestedOutputs
  }
}

function itemIncludesStep(
  item: { id: string; title: string; summary: string },
  pattern: RegExp
): boolean {
  return pattern.test(`${item.id} ${item.title} ${item.summary}`)
}

function normalizeFamilyToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^module-nf-core-/, '')
    .replace(/^nf-core\/modules\//, '')
}

/** Common English / bioinformatics domain words that must NEVER be fuzzy-corrected into a module family (e.g. `single` -> `singlem`). */
const NON_FAMILY_TYPO_WORDS = new Set(
  (
    'single double paired short long bulk total spatial human mouse genome genomic genomics ' +
    'transcript transcriptome transcriptomics expression differential variant variants methylation ' +
    'chromatin protein proteomics sequence sequences sequencing alignment alignments quantification ' +
    'annotation assembly pipeline workflow workflows subworkflow subworkflows module modules ' +
    'wrapper wrappers quality control adapter adapters reads clean sorted indexed merged filtered ' +
    'matrix counts peaks calling analysis multi omics clinical cancer tumor immune cells tissue ' +
    'sample samples library reference upstream downstream complete standard primary secondary ' +
    'process processing'
  ).split(' ')
)

function findClosestFamily(
  tokens: readonly string[],
  knownFamilies: ReadonlySet<string>,
  allowFuzzyTypo = true
): { familyId: string; exact: boolean; matchedToken: string } | undefined {
  // 1. Exact compound token match first (preserves `bowtie2`, `cellranger-arc`).
  for (const tok of tokens) {
    if (SHARED_OPERATION_WORDS.has(tok)) continue
    if (knownFamilies.has(tok)) {
      return { familyId: tok, exact: true, matchedToken: tok }
    }
  }

  if (!allowFuzzyTypo) return undefined

  // 2. Fuzzy edit-distance <= 2 against known families for tokens length >= 5 (e.g. `samtols` -> `samtools`).
  let best: { familyId: string; dist: number; matchedToken: string } | undefined
  for (const tok of tokens) {
    if (tok.length < 5 || SHARED_OPERATION_WORDS.has(tok) || NON_FAMILY_TYPO_WORDS.has(tok))
      continue
    for (const family of knownFamilies) {
      if (Math.abs(family.length - tok.length) > 2) continue
      const maxDist = tok.length >= 7 ? 2 : 1
      const dist = levenshtein(tok, family)
      if (dist > 0 && dist <= maxDist) {
        // Guard against matching a different numbered variant like `bowtie` <-> `bowtie2`
        if (family.replace(/\d+$/, '') === tok.replace(/\d+$/, '')) continue
        if (!best || dist < best.dist || (dist === best.dist && family < best.familyId)) {
          best = { familyId: family, dist, matchedToken: tok }
        }
      }
    }
  }
  if (best) {
    return { familyId: best.familyId, exact: false, matchedToken: best.matchedToken }
  }
  return undefined
}

function extractOperationHints(
  query: string,
  familyId: string | undefined,
  matchedFamilyToken: string | undefined
): string[] {
  const tokens = tokenizeAscii(query)
  const ignore = new Set<string>([
    'bam',
    'sam',
    'cram',
    'fastq',
    'fasta',
    'vcf',
    'bed',
    'file',
    'files',
    'with',
    'using',
    'only',
    'just',
    'run',
    'for',
    'the',
    'and',
    'this',
    'process',
    'processing',
    'subcommand',
    'subcommands',
    'command',
    'commands',
    'operation',
    'operations',
    'tool',
    'tools',
    'module',
    'modules',
    'wrapper',
    'wrappers',
    'list',
    'available',
    'all',
    'overview',
    'common',
    'alignment',
    'alignments',
    'sequencing',
    'reads',
    'data',
    'family'
  ])
  if (familyId) ignore.add(familyId)
  if (matchedFamilyToken) ignore.add(matchedFamilyToken)
  const hints: string[] = []
  for (const tok of tokens) {
    if (tok.length < 2 || ignore.has(tok)) continue
    hints.push(tok)
  }
  // Map common Chinese operation cues to canonical operation tokens
  if (/排序/u.test(query) && !/已排序|已有排序|排序好/u.test(query) && !hints.includes('sort')) {
    hints.push('sort')
  }
  if (/建索引/u.test(query) && !hints.includes('index')) {
    hints.push('index')
  }
  if (
    /剪切|修剪/u.test(query) &&
    !/不做剪切|不剪切|不要剪切|跳过剪切/u.test(query) &&
    !hints.includes('trim')
  ) {
    hints.push('trim')
  }
  return hints
}

export function rankTypedWrappers<T>(
  allWrappers: readonly TypedWrapperItem<T>[],
  params: WrapperTypedSearchParams,
  precomputedKnownFamilies?: ReadonlySet<string>
): WrapperTypedSearchOutcome<T> {
  let knownFamilies: ReadonlySet<string>
  if (precomputedKnownFamilies) {
    knownFamilies = precomputedKnownFamilies
  } else {
    const built = new Set<string>()
    for (const w of allWrappers) {
      if (w.wrapperKind === 'module' && w.familyId) {
        built.add(w.familyId.toLowerCase())
      }
    }
    knownFamilies = built
  }

  const { prohibitedTokens, positiveQuery } = extractProhibitedTools(params.query)
  const compoundTokens = tokenizeCompound(positiveQuery)
  const explicitFamily = params.familyId ? normalizeFamilyToken(params.familyId) : undefined
  const signals = extractStageSignals(
    params.query,
    positiveQuery,
    prohibitedTokens,
    params.inputs,
    params.outputs
  )

  // Detect family from explicit parameter or positive (non-negated) query tokens.
  const asksWorkflowOrPipeline =
    /\b(?:workflow|workflows|pipeline|subworkflow|subworkflows|end-to-end)\b|工作流|全流程|端到端/iu.test(
      params.query
    )
  const detectedFamily = explicitFamily
    ? {
        familyId: explicitFamily,
        exact: knownFamilies.has(explicitFamily),
        matchedToken: explicitFamily
      }
    : params.wrapperKind === undefined || params.wrapperKind === 'module'
      ? findClosestFamily(compoundTokens, knownFamilies, !asksWorkflowOrPipeline)
      : undefined

  const didYouMeanFamily =
    detectedFamily && !detectedFamily.exact && !explicitFamily ? detectedFamily.familyId : undefined

  const opHints = extractOperationHints(
    positiveQuery,
    detectedFamily?.familyId,
    detectedFamily?.matchedToken
  )

  // Step 1: Hard filter by explicit wrapperKind / explicit familyId / typo-locked family.
  let pool = [...allWrappers]
  if (params.wrapperKind) {
    pool = pool.filter((w) => w.wrapperKind === params.wrapperKind)
  }
  if (explicitFamily) {
    pool = pool.filter(
      (w) => w.wrapperKind === 'module' && w.familyId?.toLowerCase() === explicitFamily
    )
  } else if (didYouMeanFamily) {
    // Hard guard (v6 §4.2): never cross-family substitute on a family typo (`samtols sort` -> `samtools` only).
    pool = pool.filter(
      (w) => w.wrapperKind === 'module' && w.familyId?.toLowerCase() === didYouMeanFamily
    )
  }

  // Step 2: Check for family-only browse (e.g. `query: "samtools"` or `"用 samtools 处理一下 BAM"` with no operation cues).
  const familyMembers =
    detectedFamily && (params.wrapperKind === undefined || params.wrapperKind === 'module')
      ? pool.filter(
          (w) => w.wrapperKind === 'module' && w.familyId?.toLowerCase() === detectedFamily.familyId
        )
      : []

  const isFamilyBrowse =
    detectedFamily !== undefined &&
    familyMembers.length > 1 &&
    opHints.length === 0 &&
    !signals.wantsSort &&
    !signals.wantsFlagstat &&
    !signals.wantsIdxstats &&
    !signals.wantsStats &&
    !signals.wantsTrim &&
    !signals.wantsFastqc &&
    (params.outputs?.length ?? 0) === 0

  if (isFamilyBrowse) {
    const sortedFamily = [...familyMembers].sort((a, b) => a.id.localeCompare(b.id, 'en'))
    const operations = sortedFamily
      .map((m) => m.operation || m.id)
      .filter((op, idx, arr) => arr.indexOf(op) === idx)
    return {
      ranked: sortedFamily.map((m) => ({
        item: m.item,
        wrapperKind: m.wrapperKind,
        ...(m.familyId ? { familyId: m.familyId } : {})
      })),
      familyOverview: {
        familyId: detectedFamily.familyId,
        totalVisible: sortedFamily.length,
        operations: operations.slice(0, 60)
      },
      ...(didYouMeanFamily ? { didYouMeanFamily } : {}),
      totalMatched: sortedFamily.length
    }
  }

  // Step 3: Score & filter candidates with stage disambiguation (v6 §4.2 + §4.3).
  const scored: Array<{
    entry: TypedWrapperItem<T>
    score: number
    stageNote?: string
  }> = []

  const qNorm = params.query.trim().toLowerCase()

  const prohibitedPatterns = [...signals.prohibitedTokens].map((tok) => ({
    tok,
    idRegex: new RegExp(`(?:^|[-_/])${escapeRegExp(tok)}(?:[-_/]|$)`, 'i')
  }))

  for (const w of pool) {
    // Hard exclusions for explicit prohibitions / already-satisfied prerequisites (v6 §4.3 step 1-2).
    if (prohibitedPatterns.length > 0) {
      const familyLower = w.familyId?.toLowerCase()
      const hitsProhibited = prohibitedPatterns.some(
        ({ tok, idRegex }) =>
          familyLower === tok ||
          idRegex.test(w.id) ||
          w.tools.some((tool) => tool.toLowerCase() === tok)
      )
      if (hitsProhibited) continue
    }

    const isTrimWrapper =
      (w.wrapperKind === 'subworkflow' &&
        itemIncludesStep(w, /\b(?:trim|fastp|fastplong|trimgalore|cutadapt|trimmomatic)\b/i)) ||
      (w.wrapperKind === 'module' &&
        (/(?:^|[-_/])(?:trim|trimgalore|cutadapt|trimmomatic|fastp|fastplong)(?:[-_/]|$)/i.test(
          w.id
        ) ||
          /\b(?:adapter|quality|read)[\s/]+trim(?:ming)?\b|\btrim\s+(?:adapters?|reads?)\b/i.test(
            w.summary
          )))
    if (signals.prohibitTrim && isTrimWrapper) {
      continue
    }

    const forcesSortSubworkflow =
      w.wrapperKind === 'subworkflow' && /(?:^|[-_/])sort(?:[-_/]|$)/i.test(w.id)
    if (signals.prohibitResort && forcesSortSubworkflow) {
      continue
    }

    let score = w.baseScore
    let stageNote: string | undefined

    // Exact package ID match gets top priority.
    if (w.id.toLowerCase() === qNorm) {
      score += 200
    }

    // Family + Operation two-level scoring for modules.
    if (
      detectedFamily &&
      w.wrapperKind === 'module' &&
      w.familyId?.toLowerCase() === detectedFamily.familyId
    ) {
      score += 80
      if (opHints.length > 0) {
        const opLower = (w.operation ?? '').toLowerCase()
        let opMatched = false
        for (const hint of opHints) {
          if (
            opLower === hint ||
            w.id.toLowerCase().endsWith(`-${hint}`) ||
            w.id.toLowerCase().endsWith(`/${hint}`)
          ) {
            score += 120
            opMatched = true
          } else if (opLower && hint.length >= 4) {
            const maxDist = hint.length >= 6 && opLower.length >= 5 ? 2 : 1
            const dist =
              Math.abs(hint.length - opLower.length) <= maxDist
                ? levenshtein(hint, opLower)
                : maxDist + 1
            if (dist <= maxDist) {
              score += dist === 1 ? 60 : 40
              opMatched = true
            } else if (w.summary.toLowerCase().includes(hint)) {
              score += 25
              opMatched = true
            }
          } else if (w.summary.toLowerCase().includes(hint)) {
            score += 25
            opMatched = true
          }
        }
        // If explicit familyId was set and operation did not match at all, do not return arbitrary members.
        if (explicitFamily && !opMatched) {
          continue
        }
      }
    }

    // Single-step preference: prefer module when user requests only one step (v6 §4.3 step 4).
    const wantsOnlySingleStep =
      signals.singleStepOnly ||
      (signals.multiOutputCount === 1 && !signals.wantsStats && !signals.wantsTrim) ||
      (signals.wantsFastqc && signals.prohibitTrim) ||
      (signals.wantsFlagstat && !signals.wantsStats && !signals.wantsIdxstats && !signals.wantsSort)

    if (wantsOnlySingleStep) {
      if (w.wrapperKind === 'module') {
        const matchesFlagstat = signals.wantsFlagstat && /flagstat/i.test(w.id)
        const matchesSort = signals.wantsSort && /sort/i.test(w.id)
        const matchesFastqc = signals.wantsFastqc && /fastqc/i.test(w.id)
        if (matchesFlagstat) {
          // Cap BM25 summary verbosity noise when no family is named so canonical samtools wins cleanly.
          if (!detectedFamily) {
            score =
              Math.min(w.baseScore, 15) +
              45 +
              90 +
              (w.familyId?.toLowerCase() === 'samtools' ? 12 : 0)
          } else {
            score += 45 + 90
          }
        } else if (matchesSort || matchesFastqc) {
          score += 45 + 90
        } else if (score > 0) {
          score += 45
        }
      } else if (score > 0 && (w.wrapperKind === 'subworkflow' || w.wrapperKind === 'workflow')) {
        score -= 40
      }
    }

    // Multi-output / stage subworkflow coverage scoring (`need ⊆ guaranteed`).
    const wantsBamStatsBundle =
      (signals.wantsStats && (signals.wantsFlagstat || signals.wantsIdxstats)) ||
      (signals.wantsFlagstat && signals.wantsIdxstats) ||
      /三份统计/u.test(params.query)

    if (wantsBamStatsBundle && w.wrapperKind === 'subworkflow') {
      const hasStats = itemIncludesStep(w, /\bstats\b/i)
      const hasSort = /(?:^|[-_/])sort(?:[-_/]|$)/i.test(w.id)
      if (signals.hasSortedBam && hasStats && !hasSort) {
        score += 140
        stageNote = '已排序/索引 BAM 直接补齐统计，不重复排序'
      } else if (signals.wantsSort && hasSort && hasStats) {
        score += 140
        stageNote = '覆盖排序、建索引与统计的完整阶段'
      }
      // Penalize unrequested extra stages (e.g. UMI deduplication / markdup) per v6 §4.3 step 4.
      const asksDedupOrUmi = /(?:dedup|markdup|umi|umicollapse|去重)/iu.test(params.query)
      if (!asksDedupOrUmi && /(?:dedup|markdup|umicollapse|umi)/i.test(w.id)) {
        score -= 60
      }
    }

    if (signals.wantsTrim && signals.wantsFastqc) {
      if (
        w.wrapperKind === 'subworkflow' &&
        itemIncludesStep(w, /\b(?:trim|fastp)\b/i) &&
        itemIncludesStep(w, /\bfastqc\b/i)
      ) {
        score += 140
        stageNote = '覆盖剪切与剪切后 FastQC 质控阶段'
      }
    }

    // Single-cell vs bulk RNA-seq disambiguation (prevents bulk `rna-seq` outranking `scrnaseq` for 10x/single-cell queries).
    const asksSingleCell = /(?:single[- ]?cell|\bscrna(?:seq)?\b|\b10x\b|单细胞)/iu.test(
      params.query
    )
    if (asksSingleCell && w.wrapperKind === 'workflow') {
      const isSingleCellWorkflow = /(?:scrna|single[-_ ]?cell|cellranger)/i.test(
        `${w.id} ${w.title} ${w.summary}`
      )
      if (isSingleCellWorkflow) {
        score += 120
      } else if (/(?:^|[-_/])rna[-_]?seq(?:[-_/]|$)/i.test(w.id)) {
        score -= 50
      }
    }

    // Explicit `outputs` matching bonus.
    if (params.outputs && params.outputs.length > 0) {
      const hay = `${w.id} ${w.title} ${w.summary} ${w.tools.join(' ')}`.toLowerCase()
      let covered = 0
      for (const out of params.outputs) {
        const outTokens = tokenizeAscii(out)
        if (outTokens.length > 0 && outTokens.every((t) => hay.includes(t))) {
          covered += 1
        }
      }
      if (covered > 0) {
        score += covered * 35
        if (covered === params.outputs.length) {
          score += 50
          stageNote = stageNote ?? `完整覆盖请求的 ${covered} 项产物`
        }
      }
    }

    if (score <= 0 && !explicitFamily && !didYouMeanFamily) continue
    scored.push({ entry: w, score, ...(stageNote ? { stageNote } : {}) })
  }

  scored.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id, 'en'))

  return {
    ranked: scored.map((s) => ({
      item: s.entry.item,
      wrapperKind: s.entry.wrapperKind,
      ...(s.entry.familyId ? { familyId: s.entry.familyId } : {}),
      ...(s.stageNote ? { stageNote: s.stageNote } : {})
    })),
    ...(didYouMeanFamily ? { didYouMeanFamily } : {}),
    totalMatched: scored.length
  }
}

export interface TypedUnifiedSelectionItem extends UnifiedSelectionItem {
  wrapperKind?: WrapperKind
  familyId?: string
  stageNote?: string
}

interface CachedRegistryWrapperEntry {
  readonly key: string
  readonly registry: LocalRegistry
  readonly entry: RegistryPackageEntry
  readonly id: string
  readonly title: string
  readonly summary: string
  readonly tools: readonly string[]
  readonly wrapperKind: WrapperKind
  readonly familyId?: string
  readonly operation?: string
}

interface CachedRegistryWrapperCatalog {
  readonly entries: readonly CachedRegistryWrapperEntry[]
  readonly keySet: ReadonlySet<string>
  readonly knownFamilies: ReadonlySet<string>
}

const cachedRegistryWrapperCatalogs = new WeakMap<
  CapabilitySearchIndex<IndexedRegistryEntry>,
  CachedRegistryWrapperCatalog
>()

function getCachedRegistryWrapperCatalog(
  regIndex: CapabilitySearchIndex<IndexedRegistryEntry>,
  preferred: ReadonlyMap<string, { registry: LocalRegistry; entry: RegistryPackageEntry }>
): CachedRegistryWrapperCatalog {
  const existing = cachedRegistryWrapperCatalogs.get(regIndex)
  if (existing) return existing
  const entries: CachedRegistryWrapperEntry[] = []
  const keySet = new Set<string>()
  const knownFamilies = new Set<string>()
  for (const [key, { registry, entry }] of preferred) {
    if (entry.type !== 'wrapper') continue
    const tools = (entry as { tools?: readonly string[] }).tools ?? []
    const meta = extractWrapperMeta({
      id: entry.id,
      title: entry.title,
      category: entry.category,
      tools
    })
    keySet.add(key)
    if (meta.wrapperKind === 'module' && meta.familyId) {
      knownFamilies.add(meta.familyId.toLowerCase())
    }
    entries.push({
      key,
      registry,
      entry,
      id: entry.id,
      title: entry.title,
      summary: entry.summary,
      tools,
      wrapperKind: meta.wrapperKind,
      ...(meta.familyId ? { familyId: meta.familyId } : {}),
      ...(meta.operation ? { operation: meta.operation } : {})
    })
  }
  const built: CachedRegistryWrapperCatalog = { entries, keySet, knownFamilies }
  cachedRegistryWrapperCatalogs.set(regIndex, built)
  return built
}

export function selectTypedWrapperEntries(params: {
  preferred: ReadonlyMap<string, { registry: LocalRegistry; entry: RegistryPackageEntry }>
  localByKey: ReadonlyMap<string, LocalInstalledCapability>
  regIndex: CapabilitySearchIndex<IndexedRegistryEntry>
  localIndex?: CapabilitySearchIndex<LocalInstalledCapability>
  officialMatches: readonly { type: PackageType; id: string; suite?: string }[]
  input: ParsedCapabilitySearchInput
}): {
  selected: TypedUnifiedSelectionItem[]
  familyOverview?: CapabilityFamilyOverview
  didYouMeanFamily?: string
} {
  const { preferred, localByKey, regIndex, localIndex, officialMatches, input } = params
  const { positiveQuery } = extractProhibitedTools(input.query)
  const bm25Query = positiveQuery.trim() || input.query
  const scoreByKey = new Map<string, { score: number; suite?: string }>()
  if (regIndex.docCount > 0) {
    for (const hit of searchCapabilityIndex(regIndex, bm25Query, regIndex.docCount)) {
      if (hit.entry.entry.type !== 'wrapper') continue
      scoreByKey.set(`wrapper:${hit.entry.entry.id}`, { score: hit.score })
    }
  }
  for (const match of officialMatches) {
    if (match.type !== 'wrapper') continue
    const key = `wrapper:${match.id}`
    const prev = scoreByKey.get(key)
    scoreByKey.set(key, {
      score: (prev?.score ?? 0) + 35,
      ...(match.suite ? { suite: match.suite } : {})
    })
  }
  const localByMergedKey = new Map<string, LocalInstalledCapability>()
  const resolveLocalMergeKey = (local: LocalInstalledCapability): string => {
    const directKey = `${local.type}:${local.id}`
    if (preferred.has(directKey)) return directKey
    if (local.packageId) {
      const packageKey = `${local.type}:${local.packageId}`
      if (preferred.has(packageKey)) return packageKey
    }
    return directKey
  }
  for (const local of localByKey.values()) {
    if (local.type !== 'wrapper') continue
    const mergeKey = resolveLocalMergeKey(local)
    const prior = localByMergedKey.get(mergeKey)
    if (!prior || (local.precedence ?? 0) > (prior.precedence ?? 0)) {
      localByMergedKey.set(mergeKey, local)
    }
  }
  if (localIndex && localIndex.docCount > 0) {
    for (const hit of searchCapabilityIndex(localIndex, bm25Query, localIndex.docCount)) {
      if (hit.entry.type !== 'wrapper') continue
      const key = resolveLocalMergeKey(hit.entry)
      const prev = scoreByKey.get(key)
      if (!prev || hit.score > prev.score) {
        scoreByKey.set(key, { score: hit.score, ...(prev?.suite ? { suite: prev.suite } : {}) })
      }
    }
  }

  const catalog = getCachedRegistryWrapperCatalog(regIndex, preferred)
  const pool: TypedWrapperItem<UnifiedSelectionItem>[] = new Array(catalog.entries.length)
  for (let i = 0; i < catalog.entries.length; i += 1) {
    const cached = catalog.entries[i]!
    const local = localByMergedKey.get(cached.key)
    const hit = scoreByKey.get(cached.key)
    pool[i] = {
      item: {
        registry: cached.registry,
        entry: cached.entry,
        ...(hit?.suite ? { suite: hit.suite } : {}),
        ...(local ? { local } : {})
      },
      id: cached.id,
      title: cached.title,
      summary: cached.summary,
      tools:
        local?.tools && local.tools.length > 0 ? [...local.tools, ...cached.tools] : cached.tools,
      wrapperKind: cached.wrapperKind,
      ...(cached.familyId ? { familyId: cached.familyId } : {}),
      ...(cached.operation ? { operation: cached.operation } : {}),
      baseScore: hit?.score ?? 0
    }
  }

  let knownFamilies: ReadonlySet<string> = catalog.knownFamilies
  let extendedFamilies: Set<string> | undefined
  for (const [key, local] of localByMergedKey) {
    if (catalog.keySet.has(key)) continue
    const tools = local.tools ?? []
    const meta = extractWrapperMeta({ id: local.id, title: local.title, tools })
    if (
      meta.wrapperKind === 'module' &&
      meta.familyId &&
      !catalog.knownFamilies.has(meta.familyId.toLowerCase())
    ) {
      extendedFamilies ??= new Set(catalog.knownFamilies)
      extendedFamilies.add(meta.familyId.toLowerCase())
    }
    const hit = scoreByKey.get(key)
    pool.push({
      item: { local, ...(hit?.suite ? { suite: hit.suite } : {}) },
      id: local.id,
      title: local.title,
      summary: local.summary,
      tools,
      wrapperKind: meta.wrapperKind,
      ...(meta.familyId ? { familyId: meta.familyId } : {}),
      ...(meta.operation ? { operation: meta.operation } : {}),
      baseScore: hit?.score ?? 0
    })
  }
  if (extendedFamilies) knownFamilies = extendedFamilies

  const outcome = rankTypedWrappers(
    pool,
    {
      query: input.query,
      wrapperKind: input.wrapperKind,
      familyId: input.familyId,
      inputs: input.inputs,
      outputs: input.outputs,
      limit: input.limit
    },
    knownFamilies
  )
  return {
    selected: outcome.ranked.map((r) => ({
      ...r.item,
      wrapperKind: r.wrapperKind,
      ...(r.familyId ? { familyId: r.familyId } : {}),
      ...(r.stageNote ? { stageNote: r.stageNote } : {})
    })),
    ...(outcome.familyOverview ? { familyOverview: outcome.familyOverview } : {}),
    ...(outcome.didYouMeanFamily ? { didYouMeanFamily: outcome.didYouMeanFamily } : {})
  }
}
