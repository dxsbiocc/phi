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

import { extractProhibitedTargets } from '../engine/phi-extension/lib/capability-discovery-query'
import { extractSharedStageIntent } from '../engine/phi-extension/lib/capability-stage-disambiguation'
import { damerauLevenshtein as levenshtein } from '../engine/phi-extension/lib/capability-text-utils'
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
  readonly inputsLower: readonly string[]
  readonly outputsLower: readonly string[]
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
  readonly inputs?: readonly string[]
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

function detectIsTrimWrapper(
  wrapperKind: WrapperKind,
  idLower: string,
  summaryLower: string,
  stepMatches: (re: RegExp) => boolean
): boolean {
  if (wrapperKind === 'subworkflow') {
    return stepMatches(/\b(?:trim|fastp|fastplong|trimgalore|cutadapt|trimmomatic)\b/i)
  }
  if (wrapperKind !== 'module') return false
  return (
    /(?:^|[-_/])(?:trim|trimgalore|cutadapt|trimmomatic|fastp|fastplong)(?:[-_/]|$)/i.test(
      idLower
    ) ||
    /\b(?:adapter|quality|read)[\s/]+trim(?:ming)?\b|\btrim\s+(?:adapters?|reads?)\b/i.test(
      summaryLower
    )
  )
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
  inputs?: readonly string[]
  outputs?: readonly string[]
}): PrecomputedWrapperFlags {
  const idLower = input.id.toLowerCase()
  const titleLower = input.title.toLowerCase()
  const summaryLower = input.summary.toLowerCase()
  const opLower = (input.operation ?? '').toLowerCase()
  const familyLower = input.familyId?.toLowerCase()
  const toolsLowerSet = new Set<string>([
    ...(input.tools ?? []).map((t) => t.toLowerCase()),
    ...(input.includedTools ?? []).map((t) => t.toLowerCase())
  ])
  const requiredStepsLower = (input.requiredSteps ?? []).map((s) => s.toLowerCase())
  const inputsLower = (input.inputs ?? []).map((i) => i.toLowerCase())
  const outputsLower = (input.outputs ?? []).map((o) => o.toLowerCase())
  const combinedText = `${idLower} ${titleLower} ${summaryLower}`
  const hayLower = `${combinedText} ${[...toolsLowerSet].join(' ')} ${requiredStepsLower.join(' ')} ${inputsLower.join(' ')} ${outputsLower.join(' ')}`

  const stepMatches = (re: RegExp): boolean =>
    re.test(combinedText) || requiredStepsLower.some((s) => re.test(s))
  const hasOutputNamed = (name: string): boolean =>
    outputsLower.some((o) => o === name || o.endsWith(`.${name}`))

  const isTrimWrapper = detectIsTrimWrapper(input.wrapperKind, idLower, summaryLower, stepMatches)
  const hasSortStep =
    /(?:^|[-_/])sort(?:[-_/]|$)/i.test(idLower) ||
    requiredStepsLower.some((s) => /(?:^|[-_/])sort(?:[-_/]|$)/i.test(s))
  const forcesSortSubworkflow = input.wrapperKind === 'subworkflow' && hasSortStep
  const hasStatsStep = stepMatches(/\bstats\b/i) || hasOutputNamed('stats')
  const hasFlagstatStep = stepMatches(/\bflagstat\b/i) || hasOutputNamed('flagstat')
  const hasIdxstatsStep = stepMatches(/\bidxstats\b/i) || hasOutputNamed('idxstats')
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
    inputsLower,
    outputsLower,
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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const MAX_CACHED_WRAPPER_REGEXES = 256
const wordBoundaryTokenRegexCache = new Map<string, RegExp>()
const prohibitedTokenIdRegexCache = new Map<string, RegExp>()

function getWordBoundaryTokenRegex(token: string): RegExp {
  let cached = wordBoundaryTokenRegexCache.get(token)
  if (!cached) {
    if (wordBoundaryTokenRegexCache.size >= MAX_CACHED_WRAPPER_REGEXES) {
      wordBoundaryTokenRegexCache.clear()
    }
    cached = new RegExp(`\\b${escapeRegExp(token)}\\b`, 'g')
    wordBoundaryTokenRegexCache.set(token, cached)
  }
  cached.lastIndex = 0
  return cached
}

function getProhibitedTokenIdRegex(token: string): RegExp {
  let cached = prohibitedTokenIdRegexCache.get(token)
  if (!cached) {
    if (prohibitedTokenIdRegexCache.size >= MAX_CACHED_WRAPPER_REGEXES) {
      prohibitedTokenIdRegexCache.clear()
    }
    cached = new RegExp(`(?:^|[-_/])${escapeRegExp(token)}(?:[-_/]|$)`, 'i')
    prohibitedTokenIdRegexCache.set(token, cached)
  }
  return cached
}

export function hasNonFamilyQueryTerms(
  positiveQuery: string,
  matchedFamilyToken?: string,
  lockedFamily?: string
): boolean {
  const normalizedToken = matchedFamilyToken?.trim().toLowerCase() ?? ''
  const lowered = positiveQuery.toLowerCase()
  const cleaned = (
    normalizedToken.length > 0
      ? lowered.replace(getWordBoundaryTokenRegex(normalizedToken), ' ')
      : lowered
  ).trim()
  if (/[\u4e00-\u9fff]{2,}/.test(cleaned)) return true
  if (lockedFamily !== undefined && /[a-z0-9]{2,}/.test(cleaned)) return true
  return false
}

export function extractProhibitedTools(query: string): {
  prohibitedTokens: Set<string>
  positiveQuery: string
} {
  const shared = extractProhibitedTargets(query)
  const prohibitedTokens = new Set<string>()
  for (const tok of shared.prohibitedIds) {
    if (tok.length >= 2 && !NEGATION_FILLER_TOKENS.has(tok)) prohibitedTokens.add(tok)
  }
  const pattern =
    /(?:(?:不要用|不用|不做|不要|跳过|排除|别用|禁止)\s*|\b(?:without|no|skip|exclude|avoid|not\s+using|don'?t\s+use)\s+)([a-z0-9][a-z0-9_-]{1,31})/giu
  const positiveQuery = shared.strippedPrompt.replace(pattern, (match, rawTok: string) => {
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
  const shared = extractSharedStageIntent(query, positiveQuery, prohibitedTokens, inputs, outputs)
  return {
    ...shared,
    prohibitedTokens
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

interface FamilyTypoEntry {
  readonly family: string
  readonly charMask: number
  readonly baseNoDigits: string
}

interface FamilyTypoIndex {
  readonly size: number
  readonly byLength: ReadonlyMap<number, readonly FamilyTypoEntry[]>
}

const familyTypoIndexCache = new WeakMap<ReadonlySet<string>, FamilyTypoIndex>()

function computeFamilyCharMask(text: string): number {
  let mask = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 97 && code <= 122) {
      mask |= 1 << (code - 97)
    } else if (code >= 48 && code <= 52) {
      mask |= 1 << (26 + (code - 48))
    } else if (code === 45 || code === 95) {
      mask |= 1 << 31
    }
  }
  return mask
}

function popcount32(x: number): number {
  let v = x - ((x >>> 1) & 0x55555555)
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}

function getFamilyTypoIndex(knownFamilies: ReadonlySet<string>): FamilyTypoIndex {
  const hit = familyTypoIndexCache.get(knownFamilies)
  if (hit && hit.size === knownFamilies.size) return hit

  const byLength = new Map<number, FamilyTypoEntry[]>()
  for (const family of knownFamilies) {
    const entry: FamilyTypoEntry = {
      family,
      charMask: computeFamilyCharMask(family),
      baseNoDigits: family.replace(/\d+$/, '')
    }
    const bucket = byLength.get(family.length)
    if (bucket) bucket.push(entry)
    else byLength.set(family.length, [entry])
  }
  const index: FamilyTypoIndex = { size: knownFamilies.size, byLength }
  familyTypoIndexCache.set(knownFamilies, index)
  return index
}

function findClosestFamily(
  tokens: readonly string[],
  knownFamilies: ReadonlySet<string>,
  allowFuzzyTypo = true
): { familyId: string; exact: boolean; matchedToken: string } | undefined {
  let genericFallback: { familyId: string; exact: boolean; matchedToken: string } | undefined
  for (const tok of tokens) {
    if (SHARED_OPERATION_WORDS.has(tok)) continue
    if (knownFamilies.has(tok)) {
      if (!NON_FAMILY_TYPO_WORDS.has(tok)) {
        return { familyId: tok, exact: true, matchedToken: tok }
      }
      if (!genericFallback) {
        genericFallback = { familyId: tok, exact: true, matchedToken: tok }
      }
    }
    // Treat explicit v1 shorthand (e.g. "bowtie1" -> "bowtie") as exact family match when no distinct v1 family exists.
    if (tok.length >= 4 && tok.endsWith('1')) {
      const base = tok.slice(0, -1)
      if (knownFamilies.has(base) && !NON_FAMILY_TYPO_WORDS.has(base)) {
        return { familyId: base, exact: true, matchedToken: tok }
      }
    }
  }
  if (genericFallback) return genericFallback
  if (!allowFuzzyTypo || knownFamilies.size === 0) return undefined

  const typoIndex = getFamilyTypoIndex(knownFamilies)
  let best: { familyId: string; dist: number; matchedToken: string } | undefined
  for (const tok of tokens) {
    if (tok.length < 5 || SHARED_OPERATION_WORDS.has(tok) || NON_FAMILY_TYPO_WORDS.has(tok))
      continue
    const maxDist = tok.length >= 7 ? 2 : 1
    const maxMaskDiff = maxDist * 2
    const tokMask = computeFamilyCharMask(tok)
    const tokBaseNoDigits = tok.replace(/\d+$/, '')
    const minLen = Math.max(1, tok.length - maxDist)
    const maxLen = tok.length + maxDist
    for (let len = minLen; len <= maxLen; len += 1) {
      const bucket = typoIndex.byLength.get(len)
      if (!bucket) continue
      for (let i = 0; i < bucket.length; i += 1) {
        const candidate = bucket[i]!
        if (candidate.baseNoDigits === tokBaseNoDigits) continue
        if (popcount32(tokMask ^ candidate.charMask) > maxMaskDiff) continue
        const dist = levenshtein(tok, candidate.family)
        if (dist <= 0 || dist > maxDist) continue
        if (!best || dist < best.dist || (dist === best.dist && candidate.family < best.familyId)) {
          best = { familyId: candidate.family, dist, matchedToken: tok }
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

function scoreModuleOperationHints(
  flags: PrecomputedWrapperFlags,
  opHints: readonly string[]
): { bonus: number; matched: boolean } {
  let bonus = 0
  let matched = false
  for (const hint of opHints) {
    if (
      flags.opLower === hint ||
      flags.idLower.endsWith(`-${hint}`) ||
      flags.idLower.endsWith(`/${hint}`)
    ) {
      bonus += 120
      matched = true
      continue
    }
    if (flags.opLower && hint.length >= 4) {
      const maxDist = hint.length >= 6 && flags.opLower.length >= 5 ? 2 : 1
      const dist =
        Math.abs(hint.length - flags.opLower.length) <= maxDist
          ? levenshtein(hint, flags.opLower)
          : maxDist + 1
      if (dist <= maxDist) {
        bonus += dist === 1 ? 60 : 40
        matched = true
        continue
      }
    }
    if (flags.summaryLower.includes(hint)) {
      bonus += 25
      matched = true
    }
  }
  return { bonus, matched }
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
    // Prevent cross-family module substitution (e.g. "samtols sort" -> never bcftools-sort),
    // while still allowing non-module workflows/subworkflows if explicitly relevant.
    pool = pool.filter(
      (w) =>
        w.wrapperKind !== 'module' ||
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

  const hasNonFamilyTerms = hasNonFamilyQueryTerms(
    analyzed.positiveQuery,
    detectedFamily?.matchedToken,
    explicitFamily
  )

  const shouldAttachFamilyOverview =
    detectedFamily !== undefined &&
    (detectedFamily.exact || explicitFamily !== undefined) &&
    familyMembers.length > 1 &&
    opHints.length === 0 &&
    !signals.wantsSort &&
    !signals.wantsFlagstat &&
    !signals.wantsIdxstats &&
    !signals.wantsStats &&
    !signals.wantsTrim &&
    !signals.wantsFastqc &&
    (params.outputs?.length ?? 0) === 0

  const sortedFamilyMembers = shouldAttachFamilyOverview
    ? [...familyMembers].sort((a, b) => a.id.localeCompare(b.id, 'en'))
    : undefined

  const familyOverview =
    shouldAttachFamilyOverview && sortedFamilyMembers
      ? (() => {
          const seenOps = new Set<string>()
          const operations: string[] = []
          for (const m of sortedFamilyMembers) {
            const op = m.operation || m.id
            if (!seenOps.has(op)) {
              seenOps.add(op)
              operations.push(op)
              if (operations.length >= 60) break
            }
          }
          return {
            familyId: detectedFamily!.familyId,
            totalVisible: sortedFamilyMembers.length,
            operations
          }
        })()
      : undefined

  const isFamilyBrowse = shouldAttachFamilyOverview && !hasNonFamilyTerms

  if (isFamilyBrowse && familyOverview && sortedFamilyMembers) {
    return {
      ranked: sortedFamilyMembers.map((m) => ({
        item: m.item,
        wrapperKind: m.wrapperKind,
        ...(m.familyId ? { familyId: m.familyId } : {})
      })),
      familyOverview,
      ...(didYouMeanFamily ? { didYouMeanFamily } : {}),
      totalMatched: sortedFamilyMembers.length
    }
  }

  const scored: Array<{ entry: TypedWrapperItem<T>; score: number }> = []
  const qNorm = params.query.trim().toLowerCase()
  const prohibitedPatterns =
    signals.prohibitedTokens.size > 0
      ? [...signals.prohibitedTokens].map((tok) => ({
          tok,
          idRegex: getProhibitedTokenIdRegex(tok)
        }))
      : []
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
        inputs: w.inputs,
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
        const opEval = scoreModuleOperationHints(flags, opHints)
        score += opEval.bonus
        if (explicitFamily && !opEval.matched) continue
        if (
          !explicitFamily &&
          !opEval.matched &&
          w.baseScore <= 0 &&
          !signals.wantsBamStatsBundle
        ) {
          // §4.2: when the family is known and an explicit operation hint is misspelled/unmatched,
          // do not fall back to arbitrary alphabetical family members.
          continue
        }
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
        if (matchesFlagstat && !detectedFamily) {
          score = Math.min(w.baseScore, 15) + 45 + 90 + (flags.familyLower === 'samtools' ? 12 : 0)
        } else if (matchesFlagstat || matchesSort || matchesFastqc) {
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

    // Generic §4.3 contract check (`need ⊆ guaranteed` & input compatibility across all formats)
    if (params.inputs && params.inputs.length > 0) {
      const tokenizedInputs = params.inputs.map(tokenizeAscii).filter((t) => t.length > 0)
      if (tokenizedInputs.length > 0) {
        const inputHay = flags.inputsLower.length > 0 ? flags.inputsLower.join(' ') : flags.hayLower
        let matchedInputs = 0
        for (const inTokens of tokenizedInputs) {
          if (inTokens.some((t) => t.length >= 2 && inputHay.includes(t))) matchedInputs += 1
        }
        if (matchedInputs > 0) score += matchedInputs * 20
      }
    }

    if (tokenizedOutputs && tokenizedOutputs.length > 0) {
      const guaranteedHay = flags.outputsLower.join(' ')
      let structuredCovered = 0
      let fallbackCovered = 0
      for (const outTokens of tokenizedOutputs) {
        if (flags.outputsLower.length > 0 && outTokens.every((t) => guaranteedHay.includes(t))) {
          structuredCovered += 1
        } else if (outTokens.every((t) => flags.hayLower.includes(t))) {
          fallbackCovered += 1
        }
      }
      const totalCovered = structuredCovered + fallbackCovered
      if (totalCovered > 0) {
        score += structuredCovered * 45 + fallbackCovered * 30
        if (totalCovered === tokenizedOutputs.length) score += 60
      } else if (flags.outputsLower.length > 0) {
        score -= 30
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
    ...(familyOverview ? { familyOverview } : {}),
    ...(didYouMeanFamily ? { didYouMeanFamily } : {}),
    totalMatched: scored.length
  }
}
