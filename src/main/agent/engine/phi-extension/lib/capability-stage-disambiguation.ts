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

export function deriveEntryWrapperMeta(entry: CatalogCapabilityEntry): {
  wrapperKind?: 'module' | 'subworkflow' | 'workflow'
  familyId?: string
  operation?: string
} {
  if (entry.ref.kind !== 'wrapper') return {}
  const pkgLower = (entry.ref.packageId ?? '').trim().toLowerCase()
  const refLower = entry.ref.id.trim().toLowerCase()
  const inferKindFromId = (value: string): 'module' | 'subworkflow' | 'workflow' | undefined => {
    if (/^(?:module[-_]|(?:[^/]+\/)?modules\/)/.test(value)) return 'module'
    if (/^(?:subworkflow[-_]|(?:[^/]+\/)?subworkflows\/)/.test(value)) return 'subworkflow'
    if (/^(?:workflow[-_]|(?:[^/]+\/)?workflows\/)/.test(value)) return 'workflow'
    return undefined
  }
  const wrapperKind = entry.wrapperKind ?? inferKindFromId(pkgLower) ?? inferKindFromId(refLower)
  if (wrapperKind !== 'module') return { ...(wrapperKind ? { wrapperKind } : {}) }
  if (entry.familyId) {
    return {
      wrapperKind,
      familyId: entry.familyId.toLowerCase(),
      ...(entry.operation ? { operation: entry.operation.toLowerCase() } : {})
    }
  }
  const idLower = inferKindFromId(pkgLower) ? pkgLower : refLower || pkgLower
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
    const meta = deriveEntryWrapperMeta(entry)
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
  const prohibitTrim =
    /(?:不做剪切|不剪切|不要剪切|无需剪切|不用剪切|跳过剪切|不修剪|不做修剪|不要用\s*fastp|不用\s*fastp|\bwithout\s+trim(?:ming)?\b|\bno\s+trim(?:ming)?\b|\bskip\s+trim(?:ming)?\b|\bdon['’]?t\s+trim\b)/iu.test(
      qLower
    ) || [...prohibitedTokens].some((tok) => SHARED_TRIM_TOOL_TOKENS.has(tok))
  const hasSortedBam =
    /(?:已排序|已经排序|排序好|已有排序|sorted\s*bam|\balready\s+sorted\b|\bpre-?sorted\b)/iu.test(
      `${qLower} ${inText}`
    )
  const hasBamIndex =
    /(?:索引可用|已有索引|已建索引|indexed\s*bam|\bbai\b|\bindex\b)/iu.test(inText) ||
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
  const posLower = positiveQuery.toLowerCase()
  const inText = inputs.join(' ').toLowerCase()
  const outText = outputs.join(' ').toLowerCase()
  const combinedOut = `${posLower} ${outText}`

  const singleStepOnly =
    /(?:只排序|只补|只出|只看|只做|只要|只需要这一步|仅做|仅出|\bonly\b|\bjust\b)/iu.test(qLower)
  const { prohibitTrim, hasSortedBam, hasBamIndex, prohibitResort } = detectStageProhibitions(
    qLower,
    inText,
    prohibitedTokens
  )

  const wantsSort =
    !prohibitResort &&
    (/(?:排序|\bsort(?:ing)?\b)/iu.test(outText) ||
      (/(?:排序|\bsort(?:ing)?\b)/iu.test(posLower) && !hasSortedBam))
  const wantsIndex = !hasBamIndex && /(?:建索引|索引|\bindex\b)/iu.test(combinedOut)
  const wantsStats =
    /(?:(?:^|[^a-z])stats(?:$|[^a-z])|三份统计|三种统计|全部统计|全套统计|统计报告|\bthree\s+stats\b)/iu.test(
      combinedOut
    )
  const wantsFlagstat = /\bflagstat\b/iu.test(combinedOut)
  const wantsIdxstats = /\bidxstats\b/iu.test(combinedOut)
  const wantsTrim =
    !prohibitTrim &&
    /(?:剪切|修剪|去接头|\btrim(?:ming)?\b|\bfastp\b|\btrimgalore\b|\bcutadapt\b)/iu.test(
      combinedOut
    )
  const wantsFastqc = /\bfastqc\b/iu.test(combinedOut)
  const statsCount = Number(wantsFlagstat) + Number(wantsIdxstats) + Number(wantsStats)
  const wantsBamStatsBundle =
    statsCount >= 2 || /(?:三份统计|三种统计|\bthree\s+stats\b)/iu.test(query)
  const asksSingleCell =
    /(?:single[- ]?cell|\bscrna(?:seq)?\b|\b10x\b|\bcellranger\b|\bstarsolo\b|单细胞)/iu.test(query)
  const asksSingleCellUpstream =
    asksSingleCell && /(?:\bfastq\b|上游|比对|定量|\balign|\bquant|\bupstream\b)/iu.test(qLower)
  const asksDedupOrUmi = /(?:dedup|markdup|umi|umitools|umicollapse|去重)/iu.test(query)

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

function findSingleTypoFamily(
  asciiWords: readonly string[],
  knownFamilies: ReadonlySet<string>
): string | undefined {
  for (const candidateWord of asciiWords) {
    if (candidateWord.length < 5 || NON_OP_WORDS.has(candidateWord)) continue
    const matches = [...knownFamilies].filter(
      (fam) =>
        fam.length >= 5 && fam[0] === candidateWord[0] && editDistanceAtMostOne(candidateWord, fam)
    )
    if (matches.length === 1) return matches[0]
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
  const {
    prohibitResort,
    prohibitTrim,
    wantsSort,
    wantsBamStatsBundle,
    wantsTrim,
    wantsFastqc,
    asksSingleCellUpstream,
    asksDedupOrUmi
  } = shared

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
    prohibitResort,
    prohibitTrim,
    wantsSort,
    wantsBamStatsBundle,
    wantsSingleFlagstat,
    wantsSingleIdxstats,
    wantsTrim,
    wantsFastqc,
    asksSingleCellUpstream,
    asksDedupOrUmi,
    ...(detectedFamily ? { detectedFamily } : {}),
    ...(typoFamily ? { typoFamily } : {}),
    opHints
  }
}

export function scoreL1WrapperStageDisambiguation(
  entry: CatalogCapabilityEntry,
  signals: L1WrapperStageSignals
): { exclude: boolean; delta: number; matchedHint?: string } {
  if (entry.ref.kind !== 'wrapper') return { exclude: false, delta: 0 }
  const idLower = (entry.ref.packageId ?? entry.ref.id).toLowerCase()
  const meta = deriveEntryWrapperMeta(entry)
  const steps = entry.requiredSteps ?? []
  const isSortWrapper =
    entry.stage === 'bam_sort_stats' ||
    /(?:^|[-_/])sort(?:[-_/]|$)/.test(idLower) ||
    steps.some((s) => /(?:^|[-_/])sort(?:[-_/]|$)/.test(s))
  const isTrimWrapper =
    entry.stage === 'qc_trim' ||
    /(?:fastp|trimgalore|cutadapt|[-_/]trim[-_/]|[-_/]trim$)/.test(idLower) ||
    steps.some((s) => /(?:fastp|trimgalore|cutadapt|trim)/.test(s))

  if (signals.prohibitResort && isSortWrapper && meta.wrapperKind === 'subworkflow') {
    return { exclude: true, delta: 0 }
  }
  if (signals.prohibitTrim && isTrimWrapper) return { exclude: true, delta: 0 }
  if (signals.typoFamily && meta.wrapperKind === 'module' && meta.familyId !== signals.typoFamily) {
    return { exclude: true, delta: 0 }
  }

  let delta = 0
  let matchedHint: string | undefined

  if (signals.typoFamily && meta.familyId === signals.typoFamily) {
    delta += 45
    matchedHint = signals.typoFamily
  }

  const hasDedupOrUmi =
    /(?:dedup|markdup|umitools|umicollapse|(?:^|[-_/])umi(?:[-_/]|$))/.test(idLower) ||
    steps.some((s) => /(?:dedup|markdup|umitools|umicollapse|(?:^|[-_/])umi(?:[-_/]|$))/.test(s))
  if (meta.wrapperKind === 'subworkflow' && !signals.asksDedupOrUmi && hasDedupOrUmi) {
    delta -= 50
  }

  if (signals.wantsBamStatsBundle) {
    const isBamSortStats =
      entry.stage === 'bam_sort_stats' || /bam[-_]sort[-_]stats[-_]samtools/.test(idLower)
    const isBamStatsOnly = entry.stage === 'bam_stats' || /bam[-_]stats[-_]samtools/.test(idLower)
    if (signals.wantsSort && isBamSortStats) delta += 70
    else if (!signals.wantsSort && isBamStatsOnly) delta += 70
    else if (meta.wrapperKind === 'module') delta -= 15
  } else if (signals.wantsTrim && signals.wantsFastqc) {
    if (entry.stage === 'qc_trim' || (/fastp/.test(idLower) && /fastqc/.test(idLower))) {
      delta += 65
      if (
        (signals.detectedFamily === 'fastp' || signals.opHints.includes('fastp')) &&
        /fastp/.test(idLower)
      ) {
        delta += 20
      }
      if (meta.wrapperKind === 'subworkflow' && steps.length > 2) {
        delta -= Math.min(40, (steps.length - 2) * 10)
      }
    }
  } else if (signals.asksSingleCellUpstream) {
    if (meta.wrapperKind === 'workflow' && /scrnaseq/.test(idLower)) delta += 75
    else if (meta.wrapperKind === 'workflow' && /rna[-_]?seq/.test(idLower)) delta -= 25
  } else {
    const targetFamily = signals.detectedFamily ?? signals.typoFamily
    if (targetFamily && meta.wrapperKind === 'module' && meta.familyId === targetFamily) {
      if (
        meta.operation &&
        signals.opHints.some((op) => meta.operation === op || meta.operation!.startsWith(`${op}-`))
      ) {
        delta += 55
        matchedHint = `${targetFamily}:${meta.operation}`
      } else if (signals.opHints.length === 0) {
        delta += meta.operation ? 30 : 40
      }
    } else if (targetFamily && meta.wrapperKind === 'module' && meta.familyId !== targetFamily) {
      delta -= 25
    } else if (
      (targetFamily ||
        signals.wantsSingleFlagstat ||
        signals.wantsSingleIdxstats ||
        (signals.wantsFastqc && !signals.wantsTrim)) &&
      (meta.wrapperKind === 'subworkflow' || meta.wrapperKind === 'workflow')
    ) {
      delta -= 35
    }
    if (
      signals.wantsSingleFlagstat &&
      meta.wrapperKind === 'module' &&
      meta.operation === 'flagstat'
    ) {
      delta += meta.familyId === 'samtools' && !signals.detectedFamily ? 45 : 35
    }
    if (
      signals.wantsSingleIdxstats &&
      meta.wrapperKind === 'module' &&
      meta.operation === 'idxstats'
    ) {
      delta += meta.familyId === 'samtools' && !signals.detectedFamily ? 45 : 35
    }
    if (
      signals.wantsFastqc &&
      !signals.wantsTrim &&
      meta.wrapperKind === 'module' &&
      meta.familyId === 'fastqc'
    ) {
      delta += 50
    }
  }

  return { exclude: false, delta, ...(matchedHint ? { matchedHint } : {}) }
}
