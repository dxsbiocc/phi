/**
 * Pure L1 Wrapper & Stage Disambiguation Scorer inside `phi-extension/lib`.
 *
 * Aligns L1 `<phi_task_candidates>` (`capability-discovery.ts`) with active
 * typed wrapper search (`wrapper-typed-search.ts`) on §4.2 Family->Operation,
 * §4.3 stage/prohibition disambiguation, typo family guard, and 10x single-cell
 * upstream workflow routing without any Node/Electron runtime dependency.
 */

import { COMPOUND_TOOL_FAMILIES } from '../../../wrappers/packages/routing-metadata'
import type { CatalogCapabilityEntry } from './capability-discovery-types'
import { damerauLevenshtein } from './capability-text-utils'

export interface L1WrapperStageSignals {
  readonly prohibitResort: boolean
  readonly prohibitTrim: boolean
  readonly wantsSort: boolean
  readonly wantsBamStatsBundle: boolean
  readonly wantsSingleFlagstat: boolean
  readonly wantsSingleIdxstats: boolean
  readonly wantsTrim: boolean
  readonly wantsFastqc: boolean
  readonly asksSingleCellUpstream: boolean
  readonly asksDedupOrUmi: boolean
  readonly detectedFamily?: string
  readonly typoFamily?: string
  readonly opHints: readonly string[]
}

const COMPOUND_FAMILIES = COMPOUND_TOOL_FAMILIES

const ZH_OP_HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/排序/, 'sort'],
  [/建索引|索引/, 'index'],
  [/剪切|去接头|过滤低质量/, 'trim']
]

const NON_OP_WORDS = new Set([
  'bam',
  'sam',
  'cram',
  'vcf',
  'bcf',
  'bed',
  'fastq',
  'fq',
  'fasta',
  'fa',
  'gtf',
  'gff',
  'only',
  'run',
  'use',
  'for',
  'the',
  'this',
  'that',
  'with',
  'and',
  'sorted',
  'indexed'
])

function inferWrapperKindFromId(value: string): 'module' | 'subworkflow' | 'workflow' | undefined {
  if (/^(?:module[-_]|(?:[^/]+\/)?modules\/)/.test(value)) return 'module'
  if (/^(?:subworkflow[-_]|(?:[^/]+\/)?subworkflows\/)/.test(value)) return 'subworkflow'
  if (/^(?:workflow[-_]|(?:[^/]+\/)?workflows\/)/.test(value)) return 'workflow'
  return undefined
}

export function deriveEntryWrapperMeta(entry: CatalogCapabilityEntry): {
  wrapperKind?: 'module' | 'subworkflow' | 'workflow'
  familyId?: string
  operation?: string
} {
  if (entry.ref.kind !== 'wrapper') return {}
  const pkgLower = (entry.ref.packageId ?? '').trim().toLowerCase()
  const refLower = entry.ref.id.trim().toLowerCase()
  const wrapperKind =
    entry.wrapperKind ?? inferWrapperKindFromId(pkgLower) ?? inferWrapperKindFromId(refLower)
  if (wrapperKind !== 'module') return { ...(wrapperKind ? { wrapperKind } : {}) }
  if (entry.familyId) {
    return {
      wrapperKind,
      familyId: entry.familyId.toLowerCase(),
      ...(entry.operation ? { operation: entry.operation.toLowerCase() } : {})
    }
  }
  const idLower = inferWrapperKindFromId(pkgLower) ? pkgLower : refLower || pkgLower
  const body = idLower
    .replace(/^(?:(?:[^/]+\/)?modules\/|module-nf-core-|module-local-|module-)/, '')
    .replace(/\//g, '-')
  for (const cf of COMPOUND_FAMILIES) {
    if (body === cf) return { wrapperKind, familyId: cf }
    if (body.startsWith(`${cf}-`)) {
      return { wrapperKind, familyId: cf, operation: body.slice(cf.length + 1) }
    }
  }
  const dash = body.indexOf('-')
  if (dash <= 0) return { wrapperKind, familyId: body }
  return { wrapperKind, familyId: body.slice(0, dash), operation: body.slice(dash + 1) }
}

export interface PreparedWrapperStageMeta {
  readonly isWrapper: boolean
  readonly wrapperKind?: 'module' | 'subworkflow' | 'workflow'
  readonly familyId?: string
  readonly operation?: string
  readonly stepCount: number
  readonly isSortWrapper: boolean
  readonly isTrimWrapper: boolean
  readonly hasDedupOrUmi: boolean
  readonly isBamSortStats: boolean
  readonly isBamStatsOnly: boolean
  readonly isFastpFastqc: boolean
  readonly hasFastp: boolean
  readonly isScrnaseqWorkflow: boolean
  readonly isRnaseqWorkflow: boolean
}

const NON_WRAPPER_STAGE_META: PreparedWrapperStageMeta = {
  isWrapper: false,
  stepCount: 0,
  isSortWrapper: false,
  isTrimWrapper: false,
  hasDedupOrUmi: false,
  isBamSortStats: false,
  isBamStatsOnly: false,
  isFastpFastqc: false,
  hasFastp: false,
  isScrnaseqWorkflow: false,
  isRnaseqWorkflow: false
}

const wrapperStageMetaCache = new WeakMap<CatalogCapabilityEntry, PreparedWrapperStageMeta>()

export function getPreparedWrapperStageMeta(
  entry: CatalogCapabilityEntry
): PreparedWrapperStageMeta {
  if (entry.ref.kind !== 'wrapper') return NON_WRAPPER_STAGE_META
  let cached = wrapperStageMetaCache.get(entry)
  if (cached) return cached

  const idLower = (entry.ref.packageId ?? entry.ref.id).toLowerCase()
  const meta = deriveEntryWrapperMeta(entry)
  const steps = entry.requiredSteps ?? []
  const hasFastp = /fastp/.test(idLower)

  cached = {
    isWrapper: true,
    wrapperKind: meta.wrapperKind,
    familyId: meta.familyId,
    operation: meta.operation,
    stepCount: steps.length,
    isSortWrapper:
      entry.stage === 'bam_sort_stats' ||
      /(?:^|[-_/])sort(?:[-_/]|$)/.test(idLower) ||
      steps.some((s) => /(?:^|[-_/])sort(?:[-_/]|$)/.test(s)),
    isTrimWrapper:
      entry.stage === 'qc_trim' ||
      /(?:fastp|trimgalore|cutadapt|[-_/]trim[-_/]|[-_/]trim$)/.test(idLower) ||
      steps.some((s) => /(?:fastp|trimgalore|cutadapt|trim)/.test(s)),
    hasDedupOrUmi:
      /(?:dedup|markdup|umitools|umicollapse|(?:^|[-_/])umi(?:[-_/]|$))/.test(idLower) ||
      steps.some((s) => /(?:dedup|markdup|umitools|umicollapse|(?:^|[-_/])umi(?:[-_/]|$))/.test(s)),
    isBamSortStats:
      entry.stage === 'bam_sort_stats' || /bam[-_]sort[-_]stats[-_]samtools/.test(idLower),
    isBamStatsOnly: entry.stage === 'bam_stats' || /bam[-_]stats[-_]samtools/.test(idLower),
    isFastpFastqc: entry.stage === 'qc_trim' || (hasFastp && /fastqc/.test(idLower)),
    hasFastp,
    isScrnaseqWorkflow: meta.wrapperKind === 'workflow' && /scrnaseq/.test(idLower),
    isRnaseqWorkflow: meta.wrapperKind === 'workflow' && /rna[-_]?seq/.test(idLower)
  }
  wrapperStageMetaCache.set(entry, cached)
  return cached
}

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 1) return false
  return damerauLevenshtein(a, b) <= 1
}

export function collectKnownL1WrapperFamilies(
  catalog: readonly CatalogCapabilityEntry[]
): Set<string> {
  const families = new Set<string>()
  for (const entry of catalog) {
    if (entry.ref.kind !== 'wrapper') continue
    const meta = getPreparedWrapperStageMeta(entry)
    if (meta.wrapperKind === 'module' && meta.familyId) families.add(meta.familyId)
  }
  return families
}

const SHARED_TRIM_TOOL_TOKENS = new Set([
  'trim',
  'trimming',
  'fastp',
  'trimgalore',
  'cutadapt',
  'bbduk'
])

export interface SharedStageIntent {
  readonly singleStepOnly: boolean
  readonly prohibitTrim: boolean
  readonly hasSortedBam: boolean
  readonly hasBamIndex: boolean
  readonly prohibitResort: boolean
  readonly wantsSort: boolean
  readonly wantsIndex: boolean
  readonly wantsStats: boolean
  readonly wantsFlagstat: boolean
  readonly wantsIdxstats: boolean
  readonly wantsTrim: boolean
  readonly wantsFastqc: boolean
  readonly wantsBamStatsBundle: boolean
  readonly asksSingleCell: boolean
  readonly asksSingleCellUpstream: boolean
  readonly asksDedupOrUmi: boolean
  readonly multiOutputCount: number
}

function detectStageProhibitions(
  qLower: string,
  inText: string,
  prohibitedTokens: ReadonlySet<string>
): {
  prohibitTrim: boolean
  hasSortedBam: boolean
  hasBamIndex: boolean
  prohibitResort: boolean
} {
  let hasProhibitedTrimToken = false
  for (const tok of prohibitedTokens) {
    if (SHARED_TRIM_TOOL_TOKENS.has(tok)) {
      hasProhibitedTrimToken = true
      break
    }
  }
  const prohibitTrim =
    hasProhibitedTrimToken ||
    /(?:不做剪切|不剪切|不要剪切|无需剪切|不用剪切|跳过剪切|不修剪|不做修剪|不要用\s*fastp|不用\s*fastp|\bwithout\s+trim(?:ming)?\b|\bno\s+trim(?:ming)?\b|\bskip\s+trim(?:ming)?\b|\bdon['’]?t\s+trim\b)/iu.test(
      qLower
    )
  const combinedIn = inText ? `${qLower} ${inText}` : qLower
  const hasSortedBam =
    /(?:已排序|已经排序|排序好|已有排序|sorted\s*bam|\balready\s+sorted\b|\bpre-?sorted\b)/iu.test(
      combinedIn
    )
  const hasBamIndex =
    (inText.length > 0 &&
      /(?:索引可用|已有索引|已建索引|indexed\s*bam|\bbai\b|\bindex\b)/iu.test(inText)) ||
    /(?:索引可用|已有索引|已建索引|already\s+indexed)/iu.test(qLower)
  const prohibitResort =
    hasSortedBam ||
    prohibitedTokens.has('sort') ||
    /(?:不要重排|不重排|不重新排序|无需排序|不用排序|\bdo\s+not\s+(?:re-?)?sort\b|\bno\s+(?:re-?)?sort\b|\bskip\s+sort\b|\bwithout\s+sort\b)/iu.test(
      qLower
    )
  return { prohibitTrim, hasSortedBam, hasBamIndex, prohibitResort }
}

/**
 * Single source of truth for wrapper stage/prohibition/bundle intent signals,
 * shared by both L1 discovery (`discoverTaskCapabilities`) and active
 * `capability_search` (`wrapper-typed-search.ts`).
 */
export function extractSharedStageIntent(
  query: string,
  positiveQuery: string = query,
  prohibitedTokens: ReadonlySet<string> = new Set(),
  inputs: readonly string[] = [],
  outputs: readonly string[] = []
): SharedStageIntent {
  const qLower = query.toLowerCase()
  const posLower = positiveQuery === query ? qLower : positiveQuery.toLowerCase()
  const inText = inputs.length > 0 ? inputs.join(' ').toLowerCase() : ''
  const outText = outputs.length > 0 ? outputs.join(' ').toLowerCase() : ''
  const combinedOut = outText ? `${posLower} ${outText}` : posLower

  const singleStepOnly =
    /(?:只排序|只补|只出|只看|只做|只要|只需要这一步|仅做|仅出|\bonly\b|\bjust\b)/iu.test(qLower)
  const { prohibitTrim, hasSortedBam, hasBamIndex, prohibitResort } = detectStageProhibitions(
    qLower,
    inText,
    prohibitedTokens
  )

  const wantsSort =
    !prohibitResort &&
    ((outText.length > 0 && /(?:排序|\bsort(?:ing)?\b)/iu.test(outText)) ||
      (/(?:排序|\bsort(?:ing)?\b)/iu.test(posLower) && !hasSortedBam))
  const wantsIndex = !hasBamIndex && /(?:建索引|索引|\bindex\b)/iu.test(combinedOut)
  const wantsStats =
    /(?:(?:^|[^a-z])stats(?:$|[^a-z])|三份统计|三种统计|全部统计|全套统计|统计报告|\bthree\s+stats\b)/iu.test(
      combinedOut
    )
  const wantsFlagstat = combinedOut.includes('flagstat') && /\bflagstat\b/iu.test(combinedOut)
  const wantsIdxstats = combinedOut.includes('idxstats') && /\bidxstats\b/iu.test(combinedOut)
  const wantsTrim =
    !prohibitTrim &&
    /(?:剪切|修剪|去接头|\btrim(?:ming)?\b|\bfastp\b|\btrimgalore\b|\bcutadapt\b)/iu.test(
      combinedOut
    )
  const wantsFastqc = combinedOut.includes('fastqc') && /\bfastqc\b/iu.test(combinedOut)
  const statsCount = Number(wantsFlagstat) + Number(wantsIdxstats) + Number(wantsStats)
  const wantsBamStatsBundle =
    statsCount >= 2 || /(?:三份统计|三种统计|\bthree\s+stats\b)/iu.test(qLower)
  const asksSingleCell =
    /(?:single[- ]?cell|\bscrna(?:seq)?\b|\b10x\b|\bcellranger\b|\bstarsolo\b|单细胞)/iu.test(
      qLower
    )
  const asksSingleCellUpstream =
    asksSingleCell && /(?:\bfastq\b|上游|比对|定量|\balign|\bquant|\bupstream\b)/iu.test(qLower)
  const asksDedupOrUmi = /(?:dedup|markdup|umi|umitools|umicollapse|去重)/iu.test(qLower)

  const requestedOutputs =
    Number(wantsSort) +
    Number(wantsIndex) +
    Number(wantsStats) +
    Number(wantsFlagstat) +
    Number(wantsIdxstats) +
    Number(wantsTrim) +
    Number(wantsFastqc)

  return {
    singleStepOnly,
    prohibitTrim,
    hasSortedBam,
    hasBamIndex,
    prohibitResort,
    wantsSort,
    wantsIndex,
    wantsStats,
    wantsFlagstat,
    wantsIdxstats,
    wantsTrim,
    wantsFastqc,
    wantsBamStatsBundle,
    asksSingleCell,
    asksSingleCellUpstream,
    asksDedupOrUmi,
    multiOutputCount: Math.max(requestedOutputs, outputs.length)
  }
}

const familyFirstCharBucketCache = new WeakMap<
  ReadonlySet<string>,
  ReadonlyMap<number, readonly string[]>
>()

function getFamilyBucketsByFirstChar(
  knownFamilies: ReadonlySet<string>
): ReadonlyMap<number, readonly string[]> {
  let cached = familyFirstCharBucketCache.get(knownFamilies)
  if (!cached) {
    const map = new Map<number, string[]>()
    for (const fam of knownFamilies) {
      if (fam.length < 5) continue
      const ch = fam.charCodeAt(0)
      let bucket = map.get(ch)
      if (!bucket) {
        bucket = [fam]
        map.set(ch, bucket)
      } else {
        bucket.push(fam)
      }
    }
    cached = map
    familyFirstCharBucketCache.set(knownFamilies, cached)
  }
  return cached
}

function findSingleTypoFamily(
  asciiWords: readonly string[],
  knownFamilies: ReadonlySet<string>
): string | undefined {
  if (knownFamilies.size === 0) return undefined
  const byFirstChar = getFamilyBucketsByFirstChar(knownFamilies)
  for (const candidateWord of asciiWords) {
    if (candidateWord.length < 5 || NON_OP_WORDS.has(candidateWord)) continue
    const bucket = byFirstChar.get(candidateWord.charCodeAt(0))
    if (!bucket) continue
    let singleMatch: string | undefined
    let matchCount = 0
    for (let i = 0; i < bucket.length; i += 1) {
      const fam = bucket[i]!
      if (editDistanceAtMostOne(candidateWord, fam)) {
        singleMatch = fam
        matchCount += 1
        if (matchCount > 1) break
      }
    }
    if (matchCount === 1 && singleMatch) return singleMatch
  }
  return undefined
}

function collectL1OpHints(
  asciiWords: readonly string[],
  q: string,
  activeFamily: string | undefined,
  typoFamily: string | undefined
): string[] {
  const opHints: string[] = []
  for (const w of asciiWords) {
    if (w === activeFamily || (w === asciiWords[0] && typoFamily)) continue
    if (!NON_OP_WORDS.has(w) && w.length >= 2) opHints.push(w)
  }
  for (const [re, hint] of ZH_OP_HINTS) {
    if (re.test(q) && !opHints.includes(hint)) opHints.push(hint)
  }
  return opHints
}

export function analyzeL1WrapperStageSignals(
  rawTaskGoal: string,
  knownFamilies: ReadonlySet<string>,
  positiveTaskGoal = rawTaskGoal
): L1WrapperStageSignals {
  const q = positiveTaskGoal.toLowerCase()
  const shared = extractSharedStageIntent(rawTaskGoal, positiveTaskGoal)
  const wantsSingleFlagstat =
    shared.wantsFlagstat && !shared.wantsBamStatsBundle && !shared.wantsSort
  const wantsSingleIdxstats =
    shared.wantsIdxstats && !shared.wantsBamStatsBundle && !shared.wantsSort

  const asciiWords = q.match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []
  const detectedFamily = asciiWords.reduce<string | undefined>(
    (best, w) => (knownFamilies.has(w) && (!best || w.length > best.length) ? w : best),
    undefined
  )
  const typoFamily =
    !detectedFamily && asciiWords.length > 0
      ? findSingleTypoFamily(asciiWords, knownFamilies)
      : undefined
  const opHints = collectL1OpHints(asciiWords, q, detectedFamily ?? typoFamily, typoFamily)

  return {
    prohibitResort: shared.prohibitResort,
    prohibitTrim: shared.prohibitTrim,
    wantsSort: shared.wantsSort,
    wantsBamStatsBundle: shared.wantsBamStatsBundle,
    wantsSingleFlagstat,
    wantsSingleIdxstats,
    wantsTrim: shared.wantsTrim,
    wantsFastqc: shared.wantsFastqc,
    asksSingleCellUpstream: shared.asksSingleCellUpstream,
    asksDedupOrUmi: shared.asksDedupOrUmi,
    ...(detectedFamily ? { detectedFamily } : {}),
    ...(typoFamily ? { typoFamily } : {}),
    opHints
  }
}

export interface MutableWrapperStageScore {
  exclude: boolean
  delta: number
  matchedHint: string | undefined
}

function scoreSingleOperationStage(
  meta: PreparedWrapperStageMeta,
  signals: L1WrapperStageSignals,
  out: MutableWrapperStageScore
): void {
  const targetFamily = signals.detectedFamily ?? signals.typoFamily
  if (targetFamily && meta.wrapperKind === 'module' && meta.familyId === targetFamily) {
    if (
      meta.operation &&
      signals.opHints.some((op) => meta.operation === op || meta.operation!.startsWith(`${op}-`))
    ) {
      out.delta += 55
      out.matchedHint = `${targetFamily}:${meta.operation}`
    } else if (signals.opHints.length === 0) {
      out.delta += meta.operation ? 30 : 40
    }
  } else if (targetFamily && meta.wrapperKind === 'module' && meta.familyId !== targetFamily) {
    out.delta -= 25
  } else if (
    (targetFamily ||
      signals.wantsSingleFlagstat ||
      signals.wantsSingleIdxstats ||
      (signals.wantsFastqc && !signals.wantsTrim)) &&
    (meta.wrapperKind === 'subworkflow' || meta.wrapperKind === 'workflow')
  ) {
    out.delta -= 35
  }
  if (
    signals.wantsSingleFlagstat &&
    meta.wrapperKind === 'module' &&
    meta.operation === 'flagstat'
  ) {
    out.delta += meta.familyId === 'samtools' && !signals.detectedFamily ? 45 : 35
  }
  if (
    signals.wantsSingleIdxstats &&
    meta.wrapperKind === 'module' &&
    meta.operation === 'idxstats'
  ) {
    out.delta += meta.familyId === 'samtools' && !signals.detectedFamily ? 45 : 35
  }
  if (
    signals.wantsFastqc &&
    !signals.wantsTrim &&
    meta.wrapperKind === 'module' &&
    meta.familyId === 'fastqc'
  ) {
    out.delta += 50
  }
}

export function scorePreparedWrapperStageInto(
  meta: PreparedWrapperStageMeta,
  signals: L1WrapperStageSignals,
  out: MutableWrapperStageScore
): void {
  out.exclude = false
  out.delta = 0
  out.matchedHint = undefined
  if (!meta.isWrapper) return

  if (signals.prohibitResort && meta.isSortWrapper && meta.wrapperKind === 'subworkflow') {
    out.exclude = true
    return
  }
  if (signals.prohibitTrim && meta.isTrimWrapper) {
    out.exclude = true
    return
  }
  if (signals.typoFamily && meta.wrapperKind === 'module' && meta.familyId !== signals.typoFamily) {
    out.exclude = true
    return
  }

  if (signals.typoFamily && meta.familyId === signals.typoFamily) {
    out.delta += 45
    out.matchedHint = signals.typoFamily
  }
  if (meta.wrapperKind === 'subworkflow' && !signals.asksDedupOrUmi && meta.hasDedupOrUmi) {
    out.delta -= 50
  }

  if (signals.wantsBamStatsBundle) {
    if (signals.wantsSort && meta.isBamSortStats) out.delta += 70
    else if (!signals.wantsSort && meta.isBamStatsOnly) out.delta += 70
    else if (meta.wrapperKind === 'module') out.delta -= 15
    return
  }
  if (signals.wantsTrim && signals.wantsFastqc) {
    if (meta.isFastpFastqc) {
      out.delta += 65
      if (
        (signals.detectedFamily === 'fastp' || signals.opHints.includes('fastp')) &&
        meta.hasFastp
      ) {
        out.delta += 20
      }
      if (meta.wrapperKind === 'subworkflow' && meta.stepCount > 2) {
        out.delta -= Math.min(40, (meta.stepCount - 2) * 10)
      }
    }
    return
  }
  if (signals.asksSingleCellUpstream) {
    if (meta.isScrnaseqWorkflow) out.delta += 75
    else if (meta.isRnaseqWorkflow) out.delta -= 25
    return
  }
  scoreSingleOperationStage(meta, signals, out)
}

export function scoreL1WrapperStageDisambiguation(
  entry: CatalogCapabilityEntry,
  signals: L1WrapperStageSignals
): { exclude: boolean; delta: number; matchedHint?: string } {
  const scratch: MutableWrapperStageScore = { exclude: false, delta: 0, matchedHint: undefined }
  scorePreparedWrapperStageInto(getPreparedWrapperStageMeta(entry), signals, scratch)
  return {
    exclude: scratch.exclude,
    delta: scratch.delta,
    ...(scratch.matchedHint ? { matchedHint: scratch.matchedHint } : {})
  }
}
