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
import type {
  CapabilityCandidate,
  CapabilityFamilyOverview,
  LocalInstalledCapability
} from './capability-service-types'
import type { LocalRegistry, RegistryPackageEntry } from './installer-types'
import type { PackageType } from './manifest'

export const WRAPPER_KINDS: readonly WrapperKind[] = ['module', 'subworkflow', 'workflow']
export const MAX_SEARCH_RESPONSE_CHARS = 4000
export const MAX_DETAIL_SUMMARY_CHARS = 2000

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
  readonly ranked: Array<{ item: T; wrapperKind: WrapperKind; familyId?: string; stageNote?: string }>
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

function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  const prev = new Array<number>(b.length + 1)
  const curr = new Array<number>(b.length + 1)
  for (let j = 0; j <= b.length; j += 1) prev[j] = j
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j]!
  }
  return prev[b.length]!
}

interface StageSignals {
  readonly singleStepOnly: boolean
  readonly prohibitTrim: boolean
  readonly prohibitResort: boolean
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
  inputs: readonly string[] = [],
  outputs: readonly string[] = []
): StageSignals {
  const qLower = query.toLowerCase()
  const inText = inputs.join(' ').toLowerCase()
  const outText = outputs.join(' ').toLowerCase()
  const combinedOut = `${qLower} ${outText}`

  const singleStepOnly =
    /(?:只排序|只补|只出|只看|只做|只需要这一步|仅做|仅出|\bonly\b|\bjust\b)/iu.test(qLower)
  const prohibitTrim =
    /(?:不做剪切|不剪切|不要剪切|跳过剪切|不修剪|不做修剪|no\s+trim|without\s+trim|skip\s+trim)/iu.test(
      qLower
    )
  const hasSortedBam =
    /(?:已排序|排序好|已有排序|sorted\s*bam|already\s+sorted)/iu.test(`${qLower} ${inText}`)
  const hasBamIndex =
    /(?:索引可用|已有索引|已建索引|indexed\s*bam|\bbai\b|\bindex\b)/iu.test(inText) ||
    /(?:索引可用|已有索引|已建索引|already\s+indexed)/iu.test(qLower)
  const prohibitResort =
    hasSortedBam ||
    /(?:不要重排|不重新排序|no\s+re-?sort|skip\s+sort|without\s+sort)/iu.test(qLower)

  const wantsSort =
    !prohibitResort &&
    (/(?:排序|\bsort\b)/iu.test(outText) ||
      (/(?:排序|\bsort\b)/iu.test(qLower) && !hasSortedBam))
  const wantsIndex =
    !hasBamIndex && (/(?:建索引|索引|\bindex\b)/iu.test(combinedOut))
  const wantsStats =
    /(?:\bstats\b|三份统计|全部统计|全套统计|统计报告)/iu.test(combinedOut)
  const wantsFlagstat = /\bflagstat\b/iu.test(combinedOut)
  const wantsIdxstats = /\bidxstats\b/iu.test(combinedOut)
  const wantsTrim =
    !prohibitTrim && (/(?:剪切|修剪|\btrim\b|\btrimming\b|\bfastp\b)/iu.test(combinedOut))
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

function itemIncludesStep(item: { id: string; title: string; summary: string }, pattern: RegExp): boolean {
  return pattern.test(`${item.id} ${item.title} ${item.summary}`)
}

function normalizeFamilyToken(value: string): string {
  return value.trim().toLowerCase().replace(/^module-nf-core-/, '').replace(/^nf-core\/modules\//, '')
}

function findClosestFamily(
  tokens: readonly string[],
  knownFamilies: ReadonlySet<string>
): { familyId: string; exact: boolean; matchedToken: string } | undefined {
  // 1. Exact compound token match first (preserves `bowtie2`, `cellranger-arc`).
  for (const tok of tokens) {
    if (SHARED_OPERATION_WORDS.has(tok)) continue
    if (knownFamilies.has(tok)) {
      return { familyId: tok, exact: true, matchedToken: tok }
    }
  }

  // 2. Fuzzy edit-distance <= 2 against known families for tokens length >= 5 (e.g. `samtols` -> `samtools`).
  let best: { familyId: string; dist: number; matchedToken: string } | undefined
  for (const tok of tokens) {
    if (tok.length < 5 || SHARED_OPERATION_WORDS.has(tok)) continue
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
  const ignore = new Set<string>(['bam', 'sam', 'cram', 'fastq', 'fasta', 'vcf', 'bed', 'file', 'files', 'with', 'using', 'only', 'just', 'run', 'for', 'the', 'and', 'this'])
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
  if (/剪切|修剪/u.test(query) && !/不做剪切|不剪切|不要剪切|跳过剪切/u.test(query) && !hints.includes('trim')) {
    hints.push('trim')
  }
  return hints
}

export function rankTypedWrappers<T>(
  allWrappers: readonly TypedWrapperItem<T>[],
  params: WrapperTypedSearchParams
): WrapperTypedSearchOutcome<T> {
  const knownFamilies = new Set<string>()
  for (const w of allWrappers) {
    if (w.wrapperKind === 'module' && w.familyId) {
      knownFamilies.add(w.familyId.toLowerCase())
    }
  }

  const compoundTokens = tokenizeCompound(params.query)
  const explicitFamily = params.familyId ? normalizeFamilyToken(params.familyId) : undefined
  const signals = extractStageSignals(params.query, params.inputs, params.outputs)

  // Detect family from explicit parameter or query tokens (exact or typo).
  const detectedFamily = explicitFamily
    ? { familyId: explicitFamily, exact: knownFamilies.has(explicitFamily), matchedToken: explicitFamily }
    : params.wrapperKind === undefined || params.wrapperKind === 'module'
      ? findClosestFamily(compoundTokens, knownFamilies)
      : undefined

  const didYouMeanFamily =
    detectedFamily && !detectedFamily.exact && !explicitFamily ? detectedFamily.familyId : undefined

  const opHints = extractOperationHints(
    params.query,
    detectedFamily?.familyId,
    detectedFamily?.matchedToken
  )

  // Step 1: Hard filter by explicit wrapperKind / explicit familyId / typo-locked family.
  let pool = [...allWrappers]
  if (params.wrapperKind) {
    pool = pool.filter((w) => w.wrapperKind === params.wrapperKind)
  }
  if (explicitFamily) {
    pool = pool.filter((w) => w.wrapperKind === 'module' && w.familyId?.toLowerCase() === explicitFamily)
  } else if (didYouMeanFamily) {
    // Hard guard (v6 §4.2): never cross-family substitute on a family typo (`samtols sort` -> `samtools` only).
    pool = pool.filter((w) => w.wrapperKind === 'module' && w.familyId?.toLowerCase() === didYouMeanFamily)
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
        operations: operations.slice(0, 20)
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

  for (const w of pool) {
    // Hard exclusions for explicit prohibitions / already-satisfied prerequisites (v6 §4.3 step 1-2).
    const isTrimSubworkflow =
      w.wrapperKind === 'subworkflow' &&
      itemIncludesStep(w, /\b(?:trim|fastp|trimgalore|cutadapt)\b/i)
    if (signals.prohibitTrim && isTrimSubworkflow) {
      continue
    }

    const forcesSortSubworkflow =
      w.wrapperKind === 'subworkflow' &&
      /(?:^|[-_/])sort(?:[-_/]|$)/i.test(w.id)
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
    if (detectedFamily && w.wrapperKind === 'module' && w.familyId?.toLowerCase() === detectedFamily.familyId) {
      score += 80
      if (opHints.length > 0) {
        const opLower = (w.operation ?? '').toLowerCase()
        let opMatched = false
        for (const hint of opHints) {
          if (opLower === hint || w.id.toLowerCase().endsWith(`-${hint}`) || w.id.toLowerCase().endsWith(`/${hint}`)) {
            score += 120
            opMatched = true
          } else if (opLower && levenshtein(hint, opLower) <= 1 && hint.length >= 4) {
            score += 55
            opMatched = true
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
        score += 45
        if (signals.wantsFlagstat && /flagstat/i.test(w.id)) {
          score += 90
          if (!detectedFamily && w.familyId?.toLowerCase() === 'samtools') score += 5
        }
        if (signals.wantsSort && /sort/i.test(w.id)) score += 90
        if (signals.wantsFastqc && /fastqc/i.test(w.id)) score += 90
      } else if (w.wrapperKind === 'subworkflow' || w.wrapperKind === 'workflow') {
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

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.entry.id.localeCompare(b.entry.id, 'en')
  )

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

export function buildDetailRef(generation: string, type: string, id: string): string {
  const safeGen = generation.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 24) || 'v1'
  return `cap:${safeGen}:${type}:${id}`
}

/**
 * Enforces the v6 §6.1 4,000-character JSON-safe text budget on search candidates
 * without ever truncating JSON structure or dropping required identifiers.
 */
export function fitCandidatesToTextBudget(
  candidates: readonly CapabilityCandidate[],
  maxChars: number = MAX_SEARCH_RESPONSE_CHARS
): CapabilityCandidate[] {
  const out: CapabilityCandidate[] = []
  let used = 256 // reserve overhead for envelope fields
  for (const candidate of candidates) {
    const cost = JSON.stringify(candidate).length + 2
    if (out.length > 0 && used + cost > maxChars) break
    out.push(candidate)
    used += cost
  }
  return out
}

export interface ParsedCapabilitySearchInput {
  readonly runtimeSessionId: string
  readonly mode: 'query' | 'detail' | 'cursor'
  readonly query: string
  readonly type?: import('./manifest').PackageType
  readonly limit: number
  readonly wrapperKind?: WrapperKind
  readonly familyId?: string
  readonly inputs?: readonly string[]
  readonly outputs?: readonly string[]
  readonly detailRef?: string
  readonly cursor?: string
}

const VALID_PACKAGE_TYPES = new Set(['plugin', 'skill', 'wrapper', 'mcp'])

function parseStringArray(raw: unknown, field: string): readonly string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 10) {
    throw new Error(`功能搜索参数无效：${field} 必须是最多 10 项的字符串数组`)
  }
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || item.length > 120) {
      throw new Error(`功能搜索参数无效：${field} 中包含无效条目`)
    }
    out.push(item.trim())
  }
  return out
}

export function parseCapabilitySearchInput(params: unknown): ParsedCapabilitySearchInput {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new Error('功能搜索参数无效')
  }
  const rec = params as Record<string, unknown>
  const sessionId = rec.runtimeSessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256) {
    throw new Error('功能搜索参数无效')
  }

  const hasDetail = rec.detail !== undefined
  const hasCursor = rec.cursor !== undefined
  const hasQuery = rec.query !== undefined
  const hasFilter =
    rec.type !== undefined ||
    rec.wrapperKind !== undefined ||
    rec.familyId !== undefined ||
    rec.inputs !== undefined ||
    rec.outputs !== undefined

  if (hasDetail && (hasCursor || hasQuery || hasFilter)) {
    throw new Error('功能搜索参数冲突：detail 与 query/cursor/过滤参数互斥，请单独传入 detail')
  }
  if (hasCursor && (hasDetail || hasQuery || hasFilter)) {
    throw new Error('功能搜索参数冲突：cursor 与 query/detail/过滤参数互斥，请单独传入 cursor')
  }

  if (hasDetail) {
    if (typeof rec.detail !== 'string' || !rec.detail.trim() || rec.detail.length > 200) {
      throw new Error('功能搜索参数无效：detail 必须是非空 detailRef 字符串')
    }
    return {
      runtimeSessionId: sessionId,
      mode: 'detail',
      query: '',
      limit: 1,
      detailRef: rec.detail.trim()
    }
  }

  if (hasCursor) {
    if (typeof rec.cursor !== 'string' || !rec.cursor.trim() || rec.cursor.length > 200) {
      throw new Error('功能搜索参数无效：cursor 必须是非空游标字符串')
    }
    return {
      runtimeSessionId: sessionId,
      mode: 'cursor',
      query: '',
      limit: 8,
      cursor: rec.cursor.trim()
    }
  }

  if (typeof rec.query !== 'string' || !rec.query.trim() || rec.query.length > 500) {
    throw new Error('功能搜索参数无效')
  }

  let normalizedType: import('./manifest').PackageType | undefined
  if (rec.type !== undefined) {
    const rawType = rec.type === 'connector' ? 'mcp' : rec.type
    if (typeof rawType !== 'string' || !VALID_PACKAGE_TYPES.has(rawType)) {
      throw new Error('功能搜索参数无效')
    }
    normalizedType = rawType as import('./manifest').PackageType
  }

  let wrapperKind: WrapperKind | undefined
  if (rec.wrapperKind !== undefined) {
    if (typeof rec.wrapperKind !== 'string' || !WRAPPER_KINDS.includes(rec.wrapperKind as WrapperKind)) {
      throw new Error('功能搜索参数无效：wrapperKind 仅支持 module、subworkflow 或 workflow')
    }
    wrapperKind = rec.wrapperKind as WrapperKind
  }

  let familyId: string | undefined
  if (rec.familyId !== undefined) {
    if (typeof rec.familyId !== 'string' || !rec.familyId.trim() || rec.familyId.length > 80) {
      throw new Error('功能搜索参数无效：familyId 必须是非空字符串')
    }
    familyId = rec.familyId.trim()
  }

  const inputs = parseStringArray(rec.inputs, 'inputs')
  const outputs = parseStringArray(rec.outputs, 'outputs')

  const hasWrapperOnlyParams =
    wrapperKind !== undefined ||
    familyId !== undefined ||
    (inputs !== undefined && inputs.length > 0) ||
    (outputs !== undefined && outputs.length > 0)

  if (hasWrapperOnlyParams && normalizedType !== undefined && normalizedType !== 'wrapper') {
    throw new Error(
      `功能搜索参数冲突：wrapperKind/familyId/inputs/outputs 仅适用于 type="wrapper"，不能与 type="${normalizedType}" 同时使用`
    )
  }

  if (familyId !== undefined && wrapperKind !== undefined && wrapperKind !== 'module') {
    throw new Error(
      `功能搜索参数冲突：familyId 仅适用于 wrapperKind="module"，不能与 wrapperKind="${wrapperKind}" 同时使用`
    )
  }

  if (hasWrapperOnlyParams && normalizedType === undefined) {
    normalizedType = 'wrapper'
  }
  if (familyId !== undefined && wrapperKind === undefined) {
    wrapperKind = 'module'
  }

  if (
    rec.limit !== undefined &&
    (!Number.isInteger(rec.limit) || Number(rec.limit) < 1 || Number(rec.limit) > 50)
  ) {
    throw new Error('功能搜索参数无效')
  }

  return {
    runtimeSessionId: sessionId,
    mode: 'query',
    query: rec.query.trim(),
    ...(normalizedType !== undefined ? { type: normalizedType } : {}),
    limit: Math.min(20, Number(rec.limit ?? 8)),
    ...(wrapperKind !== undefined ? { wrapperKind } : {}),
    ...(familyId !== undefined ? { familyId } : {}),
    ...(inputs !== undefined ? { inputs } : {}),
    ...(outputs !== undefined ? { outputs } : {})
  }
}

export interface SearchV6SessionState {
  rememberDetail(sessionId: string, candidate: CapabilityCandidate): string
  getDetail(
    sessionId: string,
    detailRef: string
  ): import('./capability-service-types').CapabilityDetailSummary | undefined
  createCursor(
    sessionId: string,
    remaining: readonly CapabilityCandidate[],
    pageSize: number
  ): string
  consumeCursor(
    sessionId: string,
    cursor: string
  ): { candidates: CapabilityCandidate[]; nextCursor?: string } | undefined
}

export function createSearchV6SessionState(generationProvider: () => string): SearchV6SessionState {
  const details = new Map<
    string,
    {
      sessionId: string
      createdAt: number
      summary: import('./capability-service-types').CapabilityDetailSummary
    }
  >()
  const cursors = new Map<
    string,
    { sessionId: string; createdAt: number; remaining: CapabilityCandidate[]; pageSize: number }
  >()
  let cursorSeq = 0

  function prune(): void {
    const now = Date.now()
    const ttl = 10 * 60 * 1000
    for (const [k, v] of details) if (now - v.createdAt > ttl) details.delete(k)
    for (const [k, v] of cursors) if (now - v.createdAt > ttl) cursors.delete(k)
    while (details.size > 512) details.delete(details.keys().next().value!)
    while (cursors.size > 128) cursors.delete(cursors.keys().next().value!)
  }

  return {
    rememberDetail(sessionId, candidate) {
      prune()
      const ref =
        candidate.detailRef || buildDetailRef(generationProvider(), candidate.type, candidate.id)
      const clampedSummary =
        candidate.summary.length > MAX_DETAIL_SUMMARY_CHARS - 300
          ? `${candidate.summary.slice(0, MAX_DETAIL_SUMMARY_CHARS - 301).trimEnd()}…`
          : candidate.summary
      details.set(`${sessionId}\0${ref}`, {
        sessionId,
        createdAt: Date.now(),
        summary: {
          detailRef: ref,
          type: candidate.type,
          id: candidate.id,
          title: candidate.title,
          summary: clampedSummary,
          version: candidate.version,
          source: candidate.source,
          installed: candidate.installed,
          enabled: candidate.enabled,
          ...(candidate.wrapperKind ? { wrapperKind: candidate.wrapperKind } : {}),
          ...(candidate.familyId ? { familyId: candidate.familyId } : {}),
          ...(candidate.tools && candidate.tools.length > 0 ? { tools: [...candidate.tools] } : {}),
          ...(candidate.nextAction ? { nextAction: candidate.nextAction } : {})
        }
      })
      return ref
    },
    getDetail(sessionId, detailRef) {
      prune()
      return details.get(`${sessionId}\0${detailRef}`)?.summary
    },
    createCursor(sessionId, remaining, pageSize) {
      prune()
      cursorSeq += 1
      const token = `cur_${Date.now().toString(36)}_${cursorSeq.toString(36)}`
      cursors.set(`${sessionId}\0${token}`, {
        sessionId,
        createdAt: Date.now(),
        remaining: [...remaining],
        pageSize
      })
      return token
    },
    consumeCursor(sessionId, cursor) {
      prune()
      const entry = cursors.get(`${sessionId}\0${cursor}`)
      if (!entry) return undefined
      const page = fitCandidatesToTextBudget(entry.remaining.slice(0, entry.pageSize))
      const rest = entry.remaining.slice(page.length)
      let nextCursor: string | undefined
      if (rest.length > 0) {
        nextCursor = this.createCursor(sessionId, rest, entry.pageSize)
      }
      return { candidates: page, ...(nextCursor ? { nextCursor } : {}) }
    }
  }
}

export interface TypedUnifiedSelectionItem extends UnifiedSelectionItem {
  wrapperKind?: WrapperKind
  familyId?: string
  stageNote?: string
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
  const scoreByKey = new Map<string, { score: number; suite?: string }>()
  if (regIndex.docCount > 0) {
    for (const hit of searchCapabilityIndex(regIndex, input.query, regIndex.docCount)) {
      if (hit.entry.entry.type !== 'wrapper') continue
      scoreByKey.set(`wrapper:${hit.entry.entry.id}`, { score: hit.score })
    }
  }
  for (const match of officialMatches) {
    if (match.type !== 'wrapper') continue
    const key = `wrapper:${match.id}`
    const prev = scoreByKey.get(key)
    scoreByKey.set(key, { score: (prev?.score ?? 0) + 35, ...(match.suite ? { suite: match.suite } : {}) })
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
    for (const hit of searchCapabilityIndex(localIndex, input.query, localIndex.docCount)) {
      if (hit.entry.type !== 'wrapper') continue
      const key = resolveLocalMergeKey(hit.entry)
      const prev = scoreByKey.get(key)
      if (!prev || hit.score > prev.score) {
        scoreByKey.set(key, { score: hit.score, ...(prev?.suite ? { suite: prev.suite } : {}) })
      }
    }
  }

  const allKeys = new Set<string>()
  for (const [key, { entry }] of preferred) if (entry.type === 'wrapper') allKeys.add(key)
  for (const key of localByMergedKey.keys()) allKeys.add(key)

  const pool: TypedWrapperItem<UnifiedSelectionItem>[] = []
  for (const key of allKeys) {
    const pref = preferred.get(key)
    const local = localByMergedKey.get(key)
    const entry = pref?.entry
    const id = entry?.id ?? local!.id
    const title = entry?.title ?? local!.title
    const summary = entry?.summary ?? local!.summary
    const tools = [...(local?.tools ?? []), ...((entry as { tools?: readonly string[] } | undefined)?.tools ?? [])]
    const meta = extractWrapperMeta({ id, title, category: entry?.category, tools })
    const hit = scoreByKey.get(key)
    pool.push({
      item: {
        ...(pref ? { registry: pref.registry, entry: pref.entry } : {}),
        ...(hit?.suite ? { suite: hit.suite } : {}),
        ...(local ? { local } : {})
      },
      id,
      title,
      summary,
      tools,
      wrapperKind: meta.wrapperKind,
      ...(meta.familyId ? { familyId: meta.familyId } : {}),
      ...(meta.operation ? { operation: meta.operation } : {}),
      baseScore: hit?.score ?? 0
    })
  }

  const outcome = rankTypedWrappers(pool, {
    query: input.query,
    wrapperKind: input.wrapperKind,
    familyId: input.familyId,
    inputs: input.inputs,
    outputs: input.outputs,
    limit: input.limit
  })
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
