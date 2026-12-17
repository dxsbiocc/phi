/**
 * Pure L1 Wrapper & Stage Disambiguation Scorer inside `phi-extension/lib`.
 *
 * Aligns L1 `<phi_task_candidates>` (`capability-discovery.ts`) with active
 * typed wrapper search (`wrapper-typed-search.ts`) on §4.2 Family->Operation,
 * §4.3 stage/prohibition disambiguation, typo family guard, and 10x single-cell
 * upstream workflow routing without any Node/Electron runtime dependency.
 */

import type { CatalogCapabilityEntry } from './capability-discovery-types'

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

const COMPOUND_FAMILIES = [
  'cellranger-arc',
  'cellranger-multi',
  'cellranger-atac',
  'ea-utils',
  'gatk4-spark',
  'picard-tools',
  'r-seurat',
  'r-deseq2',
  'r-edger'
] as const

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
  const la = a.length
  const lb = b.length
  if (Math.abs(la - lb) > 1) return false
  let i = 0
  let j = 0
  let edits = 0
  while (i < la && j < lb) {
    if (a.charCodeAt(i) === b.charCodeAt(j)) {
      i += 1
      j += 1
      continue
    }
    if (
      i + 1 < la &&
      j + 1 < lb &&
      a.charCodeAt(i + 1) === b.charCodeAt(j) &&
      a.charCodeAt(i) === b.charCodeAt(j + 1)
    ) {
      edits += 1
      if (edits > 1) return false
      i += 2
      j += 2
      continue
    }
    edits += 1
    if (edits > 1) return false
    if (la > lb) i += 1
    else if (lb > la) j += 1
    else {
      i += 1
      j += 1
    }
  }
  if (i < la || j < lb) edits += 1
  return edits <= 1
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

export function analyzeL1WrapperStageSignals(
  taskGoal: string,
  knownFamilies: ReadonlySet<string>
): L1WrapperStageSignals {
  const q = taskGoal.toLowerCase()
  const prohibitResort =
    /(?:已有排序|已排序|已经排序|不要重排|不重排|无需排序|不用排序|\balready\s+sorted\b|\bpre-?sorted\b|\bdo\s+not\s+(?:re-?)?sort\b|\bno\s+(?:re-?)?sort)/i.test(
      q
    )
  const prohibitTrim =
    /(?:不做剪切|不要剪切|无需剪切|不用剪切|不要用\s*fastp|不用\s*fastp|\bwithout\s+trim(?:ming)?\b|\bno\s+trim(?:ming)?\b|\bdon['’]?t\s+trim\b)/i.test(
      q
    )
  const wantsSort = !prohibitResort && /(?:排序|\bsort(?:ing)?\b)/i.test(q)
  const mentionsFlagstat = /\bflagstat\b/i.test(q)
  const mentionsIdxstats = /\bidxstats\b/i.test(q)
  const mentionsThreeStats = /(?:三份统计|三种统计|\bthree\s+stats\b)/i.test(q)
  const mentionsStatsWord = /(?:^|[^a-z])stats(?:$|[^a-z])/i.test(q)
  const statsCount = Number(mentionsFlagstat) + Number(mentionsIdxstats) + Number(mentionsStatsWord)
  const wantsBamStatsBundle = mentionsThreeStats || statsCount >= 2
  const wantsSingleFlagstat = mentionsFlagstat && !wantsBamStatsBundle && !wantsSort
  const wantsSingleIdxstats = mentionsIdxstats && !wantsBamStatsBundle && !wantsSort
  const wantsTrim =
    !prohibitTrim &&
    /(?:\bfastp\b|\btrimgalore\b|\bcutadapt\b|\btrim(?:ming)?\b|剪切|去接头)/i.test(q)
  const wantsFastqc = /\bfastqc\b/i.test(q)
  const asksSingleCellUpstream =
    /(?:\b10x\b|\bcellranger\b|\bstarsolo\b|单细胞|\bsingle[- ]cell\b|\bscrna)/i.test(q) &&
    /(?:\bfastq\b|上游|比对|定量|\balign|\bquant|\bupstream\b)/i.test(q)
  const asksDedupOrUmi = /(?:dedup|markdup|umi|umitools|umicollapse|去重)/i.test(q)

  const asciiWords = q.match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []
  let detectedFamily: string | undefined
  for (const w of asciiWords) {
    if (knownFamilies.has(w)) {
      if (!detectedFamily || w.length > detectedFamily.length) detectedFamily = w
    }
  }
  let typoFamily: string | undefined
  if (!detectedFamily && asciiWords.length > 0 && asciiWords.length <= 4) {
    const first = asciiWords[0]!
    if (first.length >= 5 && !NON_OP_WORDS.has(first)) {
      const matches: string[] = []
      for (const fam of knownFamilies) {
        if (fam.length >= 5 && fam[0] === first[0] && editDistanceAtMostOne(first, fam)) {
          matches.push(fam)
        }
      }
      if (matches.length === 1) typoFamily = matches[0]
    }
  }

  const activeFamily = detectedFamily ?? typoFamily
  const opHints: string[] = []
  for (const w of asciiWords) {
    if (w === activeFamily || (w === asciiWords[0] && typoFamily)) continue
    if (!NON_OP_WORDS.has(w) && w.length >= 2) opHints.push(w)
  }
  for (const [re, hint] of ZH_OP_HINTS) {
    if (re.test(q) && !opHints.includes(hint)) opHints.push(hint)
  }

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

  if (signals.prohibitResort && isSortWrapper) return { exclude: true, delta: 0 }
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
