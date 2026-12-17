/**
 * Typed Wrapper Ranking & Stage Disambiguation Core.
 *
 * Implements:
 * - Module two-level Family -> Operation lookup (preserving compound families like
 *   `bowtie2`, `cellranger-arc`; blocking cross-family substitution on typos like
 *   `samtols sort` -> `samtools-sort`, never `bcftools-sort`).
 * - Subworkflow stage disambiguation (`need ⊆ guaranteed` using structured
 *   `requiredSteps`, `includedTools`, `outputs` + text cues; excluding unnecessary
 *   re-sort / trimming steps when prerequisites are already satisfied or prohibited).
 * - Family overview metadata & precomputed wrapper flags for zero-regex hot-path scoring.
 */

import {
  inferModuleFamilyAndOperation,
  inferWrapperKind,
  type WrapperKind
} from './capability-index-store'
import type { CapabilityFamilyOverview } from './capability-service-types'

/** Shared operation verbs that can never independently prove a tool family. */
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

export interface PrecomputedWrapperFlags {
  readonly idLower: string
  readonly summaryLower: string
  readonly hayLower: string
  readonly opLower: string
  readonly familyLower?: string
  readonly toolsLowerSet: ReadonlySet<string>
  readonly requiredStepsLower: readonly string[]
  readonly isTrimWrapper: boolean
  readonly forcesSortSubworkflow: boolean
  readonly hasStatsStep: boolean
  readonly hasFlagstatStep: boolean
  readonly hasIdxstatsStep: boolean
  readonly hasSortStep: boolean
  readonly hasFastpOrTrimStep: boolean
  readonly hasFastqcStep: boolean
  readonly hasDedupOrUmi: boolean
  readonly isSingleCellWorkflow: boolean
  readonly isBulkRnaSeqWorkflow: boolean
}

export interface TypedWrapperItem<T> {
  readonly item: T
  readonly id: string
  readonly title: string
  readonly summary: string
  readonly tools: readonly string[]
  readonly wrapperKind: WrapperKind
  readonly familyId?: string
  readonly operation?: string
  readonly requiredSteps?: readonly string[]
  readonly includedTools?: readonly string[]
  readonly outputs?: readonly string[]
  readonly flags?: PrecomputedWrapperFlags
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
}): { wrapperKind?: WrapperKind; familyId?: string; operation?: string; unverifiedKind?: boolean } {
  const wrapperKind = inferWrapperKind({
    id: input.id,
    category: input.category,
    wrapperKind: input.wrapperKind
  })
  if (!wrapperKind) {
    return { unverifiedKind: true }
  }
  const inferred = inferModuleFamilyAndOperation(input.id, wrapperKind, input.tools)
  return {
    wrapperKind,
    ...(inferred.familyId ? { familyId: inferred.familyId } : {}),
    ...(inferred.operation ? { operation: inferred.operation } : {})
  }
}

export function precomputeWrapperFlags(input: {
  id: string
  title: string
  summary: string
  wrapperKind: WrapperKind
  familyId?: string
  operation?: string
  tools?: readonly string[]
  requiredSteps?: readonly string[]
  includedTools?: readonly string[]
  outputs?: readonly string[]
}): PrecomputedWrapperFlags {
  const idLower = input.id.toLowerCase()
  const titleLower = input.title.toLowerCase()
  const summaryLower = input.summary.toLowerCase()
  const opLower = (input.operation ?? '').toLowerCase()
  const familyLower = input.familyId?.toLowerCase()
  const toolsLowerSet = new Set<string>()
  for (const t of input.tools ?? []) toolsLowerSet.add(t.toLowerCase())
  for (const t of input.includedTools ?? []) toolsLowerSet.add(t.toLowerCase())
  const requiredStepsLower = (input.requiredSteps ?? []).map((s) => s.toLowerCase())
  const outputsLower = (input.outputs ?? []).map((o) => o.toLowerCase())
  const combinedText = `${idLower} ${titleLower} ${summaryLower}`
  const hayLower = `${combinedText} ${[...toolsLowerSet].join(' ')} ${requiredStepsLower.join(' ')} ${outputsLower.join(' ')}`

  const stepMatches = (re: RegExp): boolean =>
    re.test(combinedText) || requiredStepsLower.some((s) => re.test(s))

  const isTrimWrapper =
    (input.wrapperKind === 'subworkflow' &&
      stepMatches(/\b(?:trim|fastp|fastplong|trimgalore|cutadapt|trimmomatic)\b/i)) ||
    (input.wrapperKind === 'module' &&
      (/(?:^|[-_/])(?:trim|trimgalore|cutadapt|trimmomatic|fastp|fastplong)(?:[-_/]|$)/i.test(
        idLower
      ) ||
        /\b(?:adapter|quality|read)[\s/]+trim(?:ming)?\b|\btrim\s+(?:adapters?|reads?)\b/i.test(
          summaryLower
        )))

  const hasSortStep =
    /(?:^|[-_/])sort(?:[-_/]|$)/i.test(idLower) ||
    requiredStepsLower.some((s) => /(?:^|[-_/])sort(?:[-_/]|$)/i.test(s))
  const forcesSortSubworkflow = input.wrapperKind === 'subworkflow' && hasSortStep
  const hasStatsStep =
    stepMatches(/\bstats\b/i) || outputsLower.some((o) => o === 'stats' || o.endsWith('.stats'))
  const hasFlagstatStep =
    stepMatches(/\bflagstat\b/i) ||
    outputsLower.some((o) => o === 'flagstat' || o.endsWith('.flagstat'))
  const hasIdxstatsStep =
    stepMatches(/\bidxstats\b/i) ||
    outputsLower.some((o) => o === 'idxstats' || o.endsWith('.idxstats'))
  const hasFastpOrTrimStep = stepMatches(/\b(?:trim|fastp)\b/i)
  const hasFastqcStep = stepMatches(/\bfastqc\b/i)
  const hasDedupOrUmi =
    /(?:dedup|markdup|umicollapse|umi)/i.test(idLower) ||
    requiredStepsLower.some((s) => /(?:dedup|markdup|umicollapse|umi)/i.test(s))
  const isSingleCellWorkflow =
    input.wrapperKind === 'workflow' && /(?:scrna|single[-_ ]?cell|cellranger)/i.test(combinedText)
  const isBulkRnaSeqWorkflow =
    input.wrapperKind === 'workflow' && /(?:^|[-_/])rna[-_]?seq(?:[-_/]|$)/i.test(idLower)

  return {
    idLower,
    summaryLower,
    hayLower,
    opLower,
    ...(familyLower ? { familyLower } : {}),
    toolsLowerSet,
    requiredStepsLower,
    isTrimWrapper,
    forcesSortSubworkflow,
    hasStatsStep,
    hasFlagstatStep,
    hasIdxstatsStep,
    hasSortStep,
    hasFastpOrTrimStep,
    hasFastqcStep,
    hasDedupOrUmi,
    isSingleCellWorkflow,
    isBulkRnaSeqWorkflow
  }
}

export function tokenizeAscii(text: string): string[] {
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

export function extractProhibitedTools(query: string): {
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

export interface StageSignals {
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
  readonly wantsBamStatsBundle: boolean
  readonly asksSingleCell: boolean
  readonly asksDedupOrUmi: boolean
  readonly multiOutputCount: number
}

export function extractStageSignals(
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
  const wantsBamStatsBundle =
    (wantsStats && (wantsFlagstat || wantsIdxstats)) ||
    (wantsFlagstat && wantsIdxstats) ||
    /三份统计/u.test(query)
  const asksSingleCell = /(?:single[- ]?cell|\bscrna(?:seq)?\b|\b10x\b|单细胞)/iu.test(query)
  const asksDedupOrUmi = /(?:dedup|markdup|umi|umicollapse|去重)/iu.test(query)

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
    wantsBamStatsBundle,
    asksSingleCell,
    asksDedupOrUmi,
    multiOutputCount: requestedOutputs
  }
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
  for (const tok of tokens) {
    if (SHARED_OPERATION_WORDS.has(tok)) continue
    if (knownFamilies.has(tok)) {
      return { familyId: tok, exact: true, matchedToken: tok }
    }
  }
  if (!allowFuzzyTypo) return undefined

  let best: { familyId: string; dist: number; matchedToken: string } | undefined
  for (const tok of tokens) {
    if (tok.length < 5 || SHARED_OPERATION_WORDS.has(tok) || NON_FAMILY_TYPO_WORDS.has(tok))
      continue
    for (const family of knownFamilies) {
      if (Math.abs(family.length - tok.length) > 2) continue
      const maxDist = tok.length >= 7 ? 2 : 1
      const dist = levenshtein(tok, family)
      if (dist > 0 && dist <= maxDist) {
        if (family.replace(/\d+$/, '') === tok.replace(/\d+$/, '')) continue
        if (!best || dist < best.dist || (dist === best.dist && family < best.familyId)) {
          best = { familyId: family, dist, matchedToken: tok }
        }
      }
    }
  }
  return best
    ? { familyId: best.familyId, exact: false, matchedToken: best.matchedToken }
    : undefined
}

const OP_HINT_IGNORE = new Set<string>([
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

function extractOperationHints(
  query: string,
  familyId: string | undefined,
  matchedFamilyToken: string | undefined
): string[] {
  const tokens = tokenizeAscii(query)
  const hints: string[] = []
  for (const tok of tokens) {
    if (
      tok.length < 2 ||
      OP_HINT_IGNORE.has(tok) ||
      tok === familyId ||
      tok === matchedFamilyToken
    ) {
      continue
    }
    hints.push(tok)
  }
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

export interface AnalyzedWrapperQuery {
  readonly positiveQuery: string
  readonly explicitFamily?: string
  readonly detectedFamily?: { familyId: string; exact: boolean; matchedToken: string }
  readonly didYouMeanFamily?: string
  readonly opHints: readonly string[]
  readonly signals: StageSignals
}

export function analyzeWrapperQuery(
  params: WrapperTypedSearchParams,
  knownFamilies: ReadonlySet<string>
): AnalyzedWrapperQuery {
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
  return {
    positiveQuery,
    ...(explicitFamily ? { explicitFamily } : {}),
    ...(detectedFamily ? { detectedFamily } : {}),
    ...(didYouMeanFamily ? { didYouMeanFamily } : {}),
    opHints,
    signals
  }
}

export function rankTypedWrappers<T>(
  allWrappers: readonly TypedWrapperItem<T>[],
  params: WrapperTypedSearchParams,
  precomputedKnownFamilies?: ReadonlySet<string>,
  preAnalyzed?: AnalyzedWrapperQuery
): WrapperTypedSearchOutcome<T> {
  let knownFamilies: ReadonlySet<string>
  if (precomputedKnownFamilies) {
    knownFamilies = precomputedKnownFamilies
  } else {
    const built = new Set<string>()
    for (const w of allWrappers) {
      if (w.wrapperKind === 'module' && w.familyId) built.add(w.familyId.toLowerCase())
    }
    knownFamilies = built
  }

  const analyzed = preAnalyzed ?? analyzeWrapperQuery(params, knownFamilies)
  const { explicitFamily, detectedFamily, didYouMeanFamily, opHints, signals } = analyzed

  let pool: readonly TypedWrapperItem<T>[] = allWrappers
  if (params.wrapperKind) {
    pool = pool.filter((w) => w.wrapperKind === params.wrapperKind)
  }
  if (explicitFamily) {
    pool = pool.filter(
      (w) =>
        w.wrapperKind === 'module' &&
        (w.flags?.familyLower ?? w.familyId?.toLowerCase()) === explicitFamily
    )
  } else if (didYouMeanFamily) {
    pool = pool.filter(
      (w) =>
        w.wrapperKind === 'module' &&
        (w.flags?.familyLower ?? w.familyId?.toLowerCase()) === didYouMeanFamily
    )
  }

  const familyMembers =
    detectedFamily && (params.wrapperKind === undefined || params.wrapperKind === 'module')
      ? pool.filter(
          (w) =>
            w.wrapperKind === 'module' &&
            (w.flags?.familyLower ?? w.familyId?.toLowerCase()) === detectedFamily.familyId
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

  const scored: Array<{ entry: TypedWrapperItem<T>; score: number }> = []
  const qNorm = params.query.trim().toLowerCase()
  const prohibitedPatterns = [...signals.prohibitedTokens].map((tok) => ({
    tok,
    idRegex: new RegExp(`(?:^|[-_/])${escapeRegExp(tok)}(?:[-_/]|$)`, 'i')
  }))
  const tokenizedOutputs =
    params.outputs && params.outputs.length > 0
      ? params.outputs.map((out) => tokenizeAscii(out)).filter((toks) => toks.length > 0)
      : undefined

  for (const w of pool) {
    const flags =
      w.flags ??
      precomputeWrapperFlags({
        id: w.id,
        title: w.title,
        summary: w.summary,
        wrapperKind: w.wrapperKind,
        familyId: w.familyId,
        operation: w.operation,
        tools: w.tools,
        requiredSteps: w.requiredSteps,
        includedTools: w.includedTools,
        outputs: w.outputs
      })

    if (prohibitedPatterns.length > 0) {
      const hitsProhibited = prohibitedPatterns.some(
        ({ tok, idRegex }) =>
          flags.familyLower === tok ||
          flags.toolsLowerSet.has(tok) ||
          idRegex.test(flags.idLower) ||
          flags.requiredStepsLower.some((step) => idRegex.test(step))
      )
      if (hitsProhibited) continue
    }
    if (signals.prohibitTrim && flags.isTrimWrapper) continue
    if (signals.prohibitResort && flags.forcesSortSubworkflow) continue

    let score = w.baseScore
    if (flags.idLower === qNorm) score += 200

    if (
      detectedFamily &&
      w.wrapperKind === 'module' &&
      flags.familyLower === detectedFamily.familyId
    ) {
      score += 80
      if (opHints.length > 0) {
        let opMatched = false
        for (const hint of opHints) {
          if (
            flags.opLower === hint ||
            flags.idLower.endsWith(`-${hint}`) ||
            flags.idLower.endsWith(`/${hint}`)
          ) {
            score += 120
            opMatched = true
          } else if (flags.opLower && hint.length >= 4) {
            const maxDist = hint.length >= 6 && flags.opLower.length >= 5 ? 2 : 1
            const dist =
              Math.abs(hint.length - flags.opLower.length) <= maxDist
                ? levenshtein(hint, flags.opLower)
                : maxDist + 1
            if (dist <= maxDist) {
              score += dist === 1 ? 60 : 40
              opMatched = true
            } else if (flags.summaryLower.includes(hint)) {
              score += 25
              opMatched = true
            }
          } else if (flags.summaryLower.includes(hint)) {
            score += 25
            opMatched = true
          }
        }
        if (explicitFamily && !opMatched) continue
      }
    }

    const wantsOnlySingleStep =
      signals.singleStepOnly ||
      (signals.multiOutputCount === 1 && !signals.wantsStats && !signals.wantsTrim) ||
      (signals.wantsFastqc && signals.prohibitTrim) ||
      (signals.wantsFlagstat && !signals.wantsStats && !signals.wantsIdxstats && !signals.wantsSort)

    if (wantsOnlySingleStep) {
      if (w.wrapperKind === 'module') {
        const matchesFlagstat = signals.wantsFlagstat && flags.hasFlagstatStep
        const matchesSort = signals.wantsSort && flags.hasSortStep
        const matchesFastqc = signals.wantsFastqc && flags.hasFastqcStep
        if (matchesFlagstat) {
          if (!detectedFamily) {
            score =
              Math.min(w.baseScore, 15) + 45 + 90 + (flags.familyLower === 'samtools' ? 12 : 0)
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

    if (signals.wantsBamStatsBundle && w.wrapperKind === 'subworkflow') {
      const fullStatsTriad = flags.hasStatsStep && flags.hasFlagstatStep && flags.hasIdxstatsStep
      const triadBonus = fullStatsTriad ? 15 : 0
      if (signals.hasSortedBam && flags.hasStatsStep && !flags.hasSortStep) {
        score += 140 + triadBonus
      } else if (signals.wantsSort && flags.hasSortStep && flags.hasStatsStep) {
        score += 140 + triadBonus
      }
    }

    if (signals.wantsTrim && signals.wantsFastqc && w.wrapperKind === 'subworkflow') {
      if (flags.hasFastpOrTrimStep && flags.hasFastqcStep) {
        score += 140
      }
    }

    if (w.wrapperKind === 'subworkflow' && !signals.asksDedupOrUmi && flags.hasDedupOrUmi) {
      score -= 60
    }

    if (signals.asksSingleCell && w.wrapperKind === 'workflow') {
      if (flags.isSingleCellWorkflow) score += 120
      else if (flags.isBulkRnaSeqWorkflow) score -= 50
    }

    if (tokenizedOutputs && tokenizedOutputs.length > 0) {
      let covered = 0
      for (const outTokens of tokenizedOutputs) {
        if (outTokens.every((t) => flags.hayLower.includes(t))) covered += 1
      }
      if (covered > 0) {
        score += covered * 35
        if (covered === tokenizedOutputs.length) score += 50
      }
      if (w.wrapperKind === 'subworkflow' && flags.requiredStepsLower.length > 0) {
        const extraSteps = Math.max(
          0,
          flags.requiredStepsLower.length - tokenizedOutputs.length - 1
        )
        if (extraSteps > 0 && !signals.wantsSort) score -= Math.min(36, extraSteps * 8)
      }
    }

    if (score <= 0 && !explicitFamily && !didYouMeanFamily) continue
    scored.push({ entry: w, score })
  }

  scored.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id, 'en'))

  return {
    ranked: scored.map((s) => ({
      item: s.entry.item,
      wrapperKind: s.entry.wrapperKind,
      ...(s.entry.familyId ? { familyId: s.entry.familyId } : {})
    })),
    ...(didYouMeanFamily ? { didYouMeanFamily } : {}),
    totalMatched: scored.length
  }
}
