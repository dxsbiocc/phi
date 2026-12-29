/**
 * WeakMap-cached pre-indexed capability catalog metadata, pre-scored BM25
 * typed-array postings, pre-ranked canonical sort order, and multi-signal
 * inverted postings for sub-millisecond L1 task capability discovery.
 */

import {
  ASCII_STOPWORDS,
  CJK_STOP_BIGRAMS,
  WORKSPACE_EXTENSION_SIGNALS,
  sanitizeCapabilityMetadataText,
  type CanonicalCapabilityRef,
  type CatalogCapabilityEntry
} from './capability-discovery-types'
import { isPureAsciiTerm, textMatchesToken } from './capability-discovery-query'
import {
  bm25TermScore,
  buildCatalogBm25Index,
  getPreparedCatalog,
  type CatalogBm25Index
} from './capability-bm25'
import {
  deriveEntryWrapperMeta,
  getPreparedWrapperStageMeta,
  type PreparedWrapperStageMeta
} from './capability-stage-disambiguation'
import { codePointLength, joinHyphenatedCompoundToken } from './capability-text-utils'

export interface PreparedAliasEntry {
  readonly lower: string
  readonly pureAscii: boolean
}

export interface PreparedBm25Posting {
  readonly docIdxs: Int32Array
  readonly scores: Float64Array
}

export interface PreparedWorkspaceSignalPosting {
  readonly docIdxs: Int32Array
  readonly bonuses: Uint8Array
}

export interface PreparedDiscoveryEntry {
  readonly entry: CatalogCapabilityEntry
  readonly canonicalKey: string
  readonly canonicalOrderRank: number
  readonly idLower: string
  readonly isSpecificExactId: boolean
  readonly titleLower: string
  readonly summaryLower: string
  readonly aliasText: string
  readonly tagText: string
  readonly preparedAliases: readonly PreparedAliasEntry[]
  readonly inputExtSet: ReadonlySet<string>
  readonly workspaceSignalBonusByExt: ReadonlyMap<string, number>
  readonly forbiddenCandidates: readonly string[]
  readonly wrapperStageMeta: PreparedWrapperStageMeta
  readonly derivedWrapperKind: 'module' | 'subworkflow' | 'workflow' | undefined
  readonly hasValidWrapperKind: boolean
  readonly fastUnconstrainedAvailCode: number
  readonly staticPrepPenalty: number
  readonly compactSummary: string | undefined
  readonly safeLimitations: string | undefined
  readonly safeAcceptance: string | undefined
  readonly safeId: string
  readonly safeInputs6: readonly string[]
  readonly safeOutputs6: readonly string[]
  readonly baseProjectedMinPoints: number
  readonly safeCapabilityRef: CanonicalCapabilityRef
}

export interface PreparedDiscoveryCatalog {
  readonly length: number
  readonly deduped: ReadonlyMap<string, CatalogCapabilityEntry>
  readonly uniqueCatalog: readonly CatalogCapabilityEntry[]
  readonly canonicalKeys: readonly string[]
  readonly entries: readonly PreparedDiscoveryEntry[]
  readonly bm25Index: CatalogBm25Index
  readonly scoredBm25Postings: ReadonlyMap<string, PreparedBm25Posting>
  readonly exactMentionByToken: ReadonlyMap<string, readonly number[]>
  readonly knownWrapperFamilies: ReadonlySet<string>
  readonly subworkflowOrWorkflowDocIdxs: readonly number[]
  readonly specialMentionDocIdxs: readonly number[]
  readonly byIdLower: ReadonlyMap<string, readonly number[]>
  readonly byInputExt: ReadonlyMap<string, Int32Array>
  readonly byDerivedWorkspaceExt: ReadonlyMap<string, PreparedWorkspaceSignalPosting>
  readonly byWrapperFamily: ReadonlyMap<string, readonly number[]>
  readonly byWrapperOperation: ReadonlyMap<string, readonly number[]>
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const EMPTY_BONUS_MAP: ReadonlyMap<string, number> = new Map()
const SPECIFIC_ID_PUNCT_RE = /[/._-]/u
const EN_COLLATOR = new Intl.Collator('en')
const WORKSPACE_SIGNAL_ENTRIES = Object.entries(WORKSPACE_EXTENSION_SIGNALS)
const discoveryCatalogCache = new WeakMap<
  readonly CatalogCapabilityEntry[],
  PreparedDiscoveryCatalog
>()

function pushPosting(map: Map<string, number[]>, key: string, docIdx: number): void {
  if (!key) return
  let list = map.get(key)
  if (!list) {
    list = [docIdx]
    map.set(key, list)
  } else if (list[list.length - 1] !== docIdx) {
    list.push(docIdx)
  }
}

function isIndexedNonStopToken(
  candidate: string,
  bm25Index: CatalogBm25Index,
  docIdx: number
): boolean {
  return (
    candidate.length >= 2 &&
    !ASCII_STOPWORDS.has(candidate) &&
    Boolean(bm25Index.postings.get(candidate)?.has(docIdx))
  )
}

function findFirstAsciiSeedToken(
  lowerTerm: string,
  bm25Index: CatalogBm25Index,
  docIdx: number
): string | undefined {
  for (const match of lowerTerm.matchAll(/[a-z0-9][a-z0-9_./-]{1,}/gu)) {
    const token = match[0].replace(/[./-]+$/u, '')
    if (token.length < 2) continue
    if (isIndexedNonStopToken(token, bm25Index, docIdx)) return token
    const segs = token.split(/[/_.-]+/u).filter((s) => s.length > 0)
    const joined = joinHyphenatedCompoundToken(token, segs)
    if (joined && isIndexedNonStopToken(joined, bm25Index, docIdx)) return joined
    for (let i = 0; segs.length > 1 && i < segs.length; i += 1) {
      const seg = segs[i]!
      if (isIndexedNonStopToken(seg, bm25Index, docIdx)) return seg
    }
  }
  return undefined
}

function findFirstIndexedSeedToken(
  lowerTerm: string,
  bm25Index: CatalogBm25Index,
  docIdx: number
): string | undefined {
  const asciiSeed = findFirstAsciiSeedToken(lowerTerm, bm25Index, docIdx)
  if (asciiSeed) return asciiSeed
  for (const match of lowerTerm.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const phrase = match[0]
    if (!CJK_STOP_BIGRAMS.has(phrase) && bm25Index.postings.get(phrase)?.has(docIdx)) {
      return phrase
    }
    for (let i = 0; i < phrase.length - 1; i += 1) {
      const bg = phrase.slice(i, i + 2)
      if (!CJK_STOP_BIGRAMS.has(bg) && bm25Index.postings.get(bg)?.has(docIdx)) {
        return bg
      }
    }
  }
  return undefined
}

function buildForbiddenCandidates(
  entry: CatalogCapabilityEntry,
  idLower: string,
  canonicalKey: string
): readonly string[] {
  const leaf = idLower.split('/').pop()
  const candidates: string[] = [idLower, canonicalKey.toLowerCase()]
  if (leaf && leaf.length >= 2) candidates.push(leaf)
  for (const field of [entry.ref.packageId, entry.ref.server, entry.ref.tool]) {
    if (field) candidates.push(field.toLowerCase())
  }
  if (entry.ref.server && entry.ref.tool) {
    candidates.push(
      `${entry.ref.server}/${entry.ref.tool}`.toLowerCase(),
      `mcp__${entry.ref.server}__${entry.ref.tool}`.toLowerCase()
    )
  }
  return candidates
}

function buildCanonicalOrderRanks(canonicalKeys: readonly string[]): Int32Array {
  const count = canonicalKeys.length
  const order = Array.from({ length: count }, (_, idx) => idx)
  order.sort((a, b) => EN_COLLATOR.compare(canonicalKeys[a]!, canonicalKeys[b]!))
  const ranks = new Int32Array(count)
  for (let rank = 0; rank < count; rank += 1) {
    ranks[order[rank]!] = rank
  }
  return ranks
}

function buildScoredBm25Postings(
  bm25Index: CatalogBm25Index
): ReadonlyMap<string, PreparedBm25Posting> {
  const scoredMap = new Map<string, PreparedBm25Posting>()
  for (const [term, tfMap] of bm25Index.postings.entries()) {
    const size = tfMap.size
    const docIdxs = new Int32Array(size)
    const scores = new Float64Array(size)
    let k = 0
    for (const docIdx of tfMap.keys()) {
      docIdxs[k] = docIdx
      scores[k] = bm25TermScore(bm25Index, docIdx, term)
      k += 1
    }
    scoredMap.set(term, { docIdxs, scores })
  }
  return scoredMap
}

function computeStaticWorkspaceSignalBonus(
  derivedSignals: readonly string[],
  strongText: string,
  weakText: string
): number {
  let best = 0
  for (let k = 0; k < derivedSignals.length; k += 1) {
    const sig = derivedSignals[k]!
    if (textMatchesToken(strongText, sig)) return 14
    if (best < 10 && textMatchesToken(weakText, sig)) {
      best = 10
    }
  }
  return best
}

function computeBaseProjectedMinPoints(params: {
  safeId: string
  kindLen: number
  derivedWrapperKind: string | undefined
  compactSummary: string | undefined
  safeInputs6: readonly string[]
  safeOutputs6: readonly string[]
  safeLimitations: string | undefined
}): number {
  let pts = 62 + codePointLength(params.safeId) + params.kindLen
  if (params.derivedWrapperKind) pts += 22 + params.derivedWrapperKind.length
  if (params.compactSummary) pts += 18 + codePointLength(params.compactSummary)
  if (params.safeInputs6.length > 0) {
    pts += 24
    for (let i = 0; i < params.safeInputs6.length; i += 1) {
      pts += 9 + codePointLength(params.safeInputs6[i]!)
    }
  }
  if (params.safeOutputs6.length > 0) {
    pts += 25
    for (let i = 0; i < params.safeOutputs6.length; i += 1) {
      pts += 9 + codePointLength(params.safeOutputs6[i]!)
    }
  }
  if (params.safeLimitations) pts += 22 + codePointLength(params.safeLimitations)
  return pts
}

function computeStaticPrepPenalty(entry: CatalogCapabilityEntry): number {
  const prepCost = entry.preparationCost ?? 'none'
  const base = prepCost === 'low' ? -2 : prepCost === 'medium' ? -6 : prepCost === 'high' ? -12 : 0
  return base + (entry.requiresRemoteDataTransfer ? -5 : 0)
}

function computeFastUnconstrainedAvailCode(
  entry: CatalogCapabilityEntry,
  hasInputExtensions: boolean
): number {
  if (entry.allowedRoles || (entry.platforms && entry.platforms.length > 0)) return -1
  const pendingBit = entry.contractStale === true || !hasInputExtensions ? 4 : 0
  if (!entry.installed) return 1 | pendingBit
  if (entry.ref.kind === 'mcp') {
    if (entry.connected === false) return 0
    if (entry.active === false) return 2 | pendingBit
  }
  return 3 | pendingBit
}

interface CatalogPostingAccumulators {
  readonly bm25Index: CatalogBm25Index
  readonly exactMentionByToken: Map<string, number[]>
  readonly knownWrapperFamilies: Set<string>
  readonly subworkflowOrWorkflowDocIdxs: number[]
  readonly specialMentionDocIdxs: number[]
  readonly byIdLower: Map<string, number[]>
  readonly byInputExt: Map<string, number[]>
  readonly byDerivedWorkspaceExtDocs: Map<string, number[]>
  readonly byDerivedWorkspaceExtBonuses: Map<string, number[]>
  readonly byWrapperFamily: Map<string, number[]>
  readonly byWrapperOperation: Map<string, number[]>
}

const KNOWN_PORT_FORMAT_TOKENS = new Set(Object.keys(WORKSPACE_EXTENSION_SIGNALS))

function collectNormalizedInputExtTokens(rawInput: string, out: Set<string>): void {
  const lower = rawInput.trim().toLowerCase().replace(/^\./, '')
  if (!lower) return
  out.add(lower)
  // Extract canonical format/extension tokens from structured `wrapper.yaml` port labels
  // like `ms_files (mzml_files)`, `fasta (protein_fasta)`, `reads (.fastq.gz)`, `fastq_gz_files`.
  for (const match of lower.matchAll(/[a-z0-9]+(?:[._]gz)?/gu)) {
    const tok = match[0].replace('_gz', '.gz')
    if (KNOWN_PORT_FORMAT_TOKENS.has(tok)) {
      out.add(tok)
      if (tok.endsWith('.gz')) out.add(tok.slice(0, -3))
    }
  }
}

function collectPreparedAliases(
  aliases: readonly string[] | undefined,
  bm25Index: CatalogBm25Index,
  docIdx: number,
  exactMentionByToken: Map<string, number[]>
): { preparedAliases: readonly PreparedAliasEntry[]; aliasMissedSeed: boolean } {
  const preparedAliases: PreparedAliasEntry[] = []
  let aliasMissedSeed = false
  for (const rawAlias of aliases ?? []) {
    const aliasLower = rawAlias.trim().toLowerCase()
    if (aliasLower.length < 2) continue
    const pureAscii = isPureAsciiTerm(aliasLower)
    if (pureAscii && (aliasLower.length < 3 || ASCII_STOPWORDS.has(aliasLower))) continue
    preparedAliases.push({ lower: aliasLower, pureAscii })
    const seed = findFirstIndexedSeedToken(aliasLower, bm25Index, docIdx)
    if (seed) pushPosting(exactMentionByToken, seed, docIdx)
    else aliasMissedSeed = true
  }
  return { preparedAliases, aliasMissedSeed }
}

function indexEntryMentionsAndInputs(
  entry: CatalogCapabilityEntry,
  docIdx: number,
  idLower: string,
  isSpecificExactId: boolean,
  acc: CatalogPostingAccumulators
): {
  preparedAliases: readonly PreparedAliasEntry[]
  inputExtSet: ReadonlySet<string>
} {
  let idMissedSeed = false
  if (isSpecificExactId && idLower.length >= 2) {
    const seed = findFirstIndexedSeedToken(idLower, acc.bm25Index, docIdx)
    if (seed) pushPosting(acc.exactMentionByToken, seed, docIdx)
    else idMissedSeed = true
  }
  const { preparedAliases, aliasMissedSeed } = collectPreparedAliases(
    entry.aliases,
    acc.bm25Index,
    docIdx,
    acc.exactMentionByToken
  )
  if (idMissedSeed || aliasMissedSeed) acc.specialMentionDocIdxs.push(docIdx)

  if (!entry.inputs || entry.inputs.length === 0) {
    return { preparedAliases, inputExtSet: EMPTY_STRING_SET }
  }
  const set = new Set<string>()
  for (let i = 0; i < entry.inputs.length; i += 1) {
    collectNormalizedInputExtTokens(entry.inputs[i]!, set)
  }
  for (const ext of set) pushPosting(acc.byInputExt, ext, docIdx)
  return { preparedAliases, inputExtSet: set.size > 0 ? set : EMPTY_STRING_SET }
}

function pushDerivedWorkspaceBonus(
  acc: CatalogPostingAccumulators,
  extKey: string,
  docIdx: number,
  signalBonus: number
): void {
  let docs = acc.byDerivedWorkspaceExtDocs.get(extKey)
  let bonuses = acc.byDerivedWorkspaceExtBonuses.get(extKey)
  if (!docs || !bonuses) {
    docs = [docIdx]
    bonuses = [signalBonus]
    acc.byDerivedWorkspaceExtDocs.set(extKey, docs)
    acc.byDerivedWorkspaceExtBonuses.set(extKey, bonuses)
  } else {
    docs.push(docIdx)
    bonuses.push(signalBonus)
  }
}

function collectWorkspaceSignalBonuses(
  fields: {
    idLower: string
    titleLower: string
    aliasText: string
    summaryLower: string
    tagText: string
  },
  docIdx: number,
  acc: CatalogPostingAccumulators
): ReadonlyMap<string, number> {
  const strongSignalText = `${fields.idLower}\n${fields.titleLower}\n${fields.aliasText}`
  const weakSignalText = `${fields.summaryLower}\n${fields.tagText}`
  let bonusMap: Map<string, number> | null = null
  for (let s = 0; s < WORKSPACE_SIGNAL_ENTRIES.length; s += 1) {
    const [extKey, derivedSignals] = WORKSPACE_SIGNAL_ENTRIES[s]!
    const signalBonus = computeStaticWorkspaceSignalBonus(
      derivedSignals,
      strongSignalText,
      weakSignalText
    )
    if (signalBonus > 0) {
      bonusMap ??= new Map<string, number>()
      bonusMap.set(extKey, signalBonus)
      pushDerivedWorkspaceBonus(acc, extKey, docIdx, signalBonus)
    }
  }
  return bonusMap ?? EMPTY_BONUS_MAP
}

function indexWrapperEntryMetadata(
  entry: CatalogCapabilityEntry,
  docIdx: number,
  acc: CatalogPostingAccumulators
): {
  wrapperStageMeta: PreparedWrapperStageMeta
  derivedWrapperKind: 'module' | 'subworkflow' | 'workflow' | undefined
  hasValidWrapperKind: boolean
} {
  const wrapperMeta = deriveEntryWrapperMeta(entry)
  const wrapperStageMeta = getPreparedWrapperStageMeta(entry)
  const derivedWrapperKind = entry.wrapperKind ?? wrapperMeta.wrapperKind
  const hasValidWrapperKind = entry.ref.kind !== 'wrapper' || Boolean(derivedWrapperKind)
  if (entry.ref.kind === 'wrapper') {
    if (wrapperMeta.wrapperKind === 'module' && wrapperMeta.familyId) {
      acc.knownWrapperFamilies.add(wrapperMeta.familyId)
      pushPosting(acc.byWrapperFamily, wrapperMeta.familyId, docIdx)
    }
    if (wrapperMeta.operation) pushPosting(acc.byWrapperOperation, wrapperMeta.operation, docIdx)
    if (derivedWrapperKind === 'subworkflow' || derivedWrapperKind === 'workflow') {
      acc.subworkflowOrWorkflowDocIdxs.push(docIdx)
    }
  }
  return { wrapperStageMeta, derivedWrapperKind, hasValidWrapperKind }
}

function projectEntryDisplayFields(entry: CatalogCapabilityEntry): {
  compactSummary: string | undefined
  safeLimitations: string | undefined
  safeAcceptance: string | undefined
  safeId: string
  safeInputs6: readonly string[]
  safeOutputs6: readonly string[]
} {
  const rawSummary = sanitizeCapabilityMetadataText(entry.summary || entry.title)
  const compactSummary =
    rawSummary && rawSummary.length > 120 ? `${rawSummary.slice(0, 119).trimEnd()}…` : rawSummary
  return {
    compactSummary,
    safeLimitations: entry.limitations
      ? sanitizeCapabilityMetadataText(entry.limitations)
      : undefined,
    safeAcceptance: entry.acceptance ? sanitizeCapabilityMetadataText(entry.acceptance) : undefined,
    safeId: sanitizeCapabilityMetadataText(entry.ref.id) ?? '',
    safeInputs6: (entry.inputs ?? [])
      .slice(0, 6)
      .map((item) => sanitizeCapabilityMetadataText(item) ?? ''),
    safeOutputs6: (entry.outputs ?? [])
      .slice(0, 6)
      .map((item) => sanitizeCapabilityMetadataText(item) ?? '')
  }
}

function buildSafeCapabilityRef(ref: CanonicalCapabilityRef): CanonicalCapabilityRef {
  return {
    kind: ref.kind,
    id: ref.id,
    ...(ref.source ? { source: ref.source } : {}),
    ...(ref.packageId ? { packageId: ref.packageId } : {}),
    ...(ref.versionConstraint ? { versionConstraint: ref.versionConstraint } : {}),
    ...(ref.server ? { server: ref.server } : {}),
    ...(ref.tool ? { tool: ref.tool } : {})
  }
}

function buildPreparedDiscoveryEntry(params: {
  entry: CatalogCapabilityEntry
  docIdx: number
  canonicalKey: string
  canonicalOrderRank: number
  acc: CatalogPostingAccumulators
}): PreparedDiscoveryEntry {
  const { entry, docIdx, canonicalKey, canonicalOrderRank, acc } = params
  const idLower = entry.ref.id.toLowerCase()
  const isSpecificExactId = entry.ref.kind !== 'plugin' || SPECIFIC_ID_PUNCT_RE.test(idLower)
  const fields = {
    idLower,
    titleLower: (entry.title ?? '').toLowerCase(),
    summaryLower: (entry.summary ?? '').toLowerCase(),
    aliasText: (entry.aliases ?? []).join(' ').toLowerCase(),
    tagText: (entry.tags ?? []).join(' ').toLowerCase()
  }
  const { preparedAliases, inputExtSet } = indexEntryMentionsAndInputs(
    entry,
    docIdx,
    idLower,
    isSpecificExactId,
    acc
  )
  const workspaceSignalBonusByExt = collectWorkspaceSignalBonuses(fields, docIdx, acc)
  const { wrapperStageMeta, derivedWrapperKind, hasValidWrapperKind } = indexWrapperEntryMetadata(
    entry,
    docIdx,
    acc
  )
  pushPosting(acc.byIdLower, idLower, docIdx)
  const display = projectEntryDisplayFields(entry)

  return {
    entry,
    canonicalKey,
    canonicalOrderRank,
    ...fields,
    isSpecificExactId,
    preparedAliases,
    inputExtSet,
    workspaceSignalBonusByExt,
    forbiddenCandidates: buildForbiddenCandidates(entry, idLower, canonicalKey),
    wrapperStageMeta,
    derivedWrapperKind,
    hasValidWrapperKind,
    fastUnconstrainedAvailCode: computeFastUnconstrainedAvailCode(entry, inputExtSet.size > 0),
    staticPrepPenalty: computeStaticPrepPenalty(entry),
    ...display,
    baseProjectedMinPoints: computeBaseProjectedMinPoints({
      safeId: display.safeId,
      kindLen: entry.ref.kind.length,
      derivedWrapperKind,
      compactSummary: display.compactSummary,
      safeInputs6: display.safeInputs6,
      safeOutputs6: display.safeOutputs6,
      safeLimitations: display.safeLimitations
    }),
    safeCapabilityRef: buildSafeCapabilityRef(entry.ref)
  }
}

export function getPreparedDiscoveryCatalog(
  catalog: readonly CatalogCapabilityEntry[],
  canonicalKeyFn: (ref: CanonicalCapabilityRef) => string
): PreparedDiscoveryCatalog {
  const cached = discoveryCatalogCache.get(catalog)
  if (cached && cached.length === catalog.length) return cached

  const { deduped, uniqueCatalog, canonicalKeys } = getPreparedCatalog(catalog, canonicalKeyFn)
  const bm25Index = buildCatalogBm25Index(uniqueCatalog, catalog)
  const scoredBm25Postings = buildScoredBm25Postings(bm25Index)
  const canonicalOrderRanks = buildCanonicalOrderRanks(canonicalKeys)

  const acc: CatalogPostingAccumulators = {
    bm25Index,
    exactMentionByToken: new Map(),
    knownWrapperFamilies: new Set(),
    subworkflowOrWorkflowDocIdxs: [],
    specialMentionDocIdxs: [],
    byIdLower: new Map(),
    byInputExt: new Map(),
    byDerivedWorkspaceExtDocs: new Map(),
    byDerivedWorkspaceExtBonuses: new Map(),
    byWrapperFamily: new Map(),
    byWrapperOperation: new Map()
  }

  const count = uniqueCatalog.length
  const entries = new Array<PreparedDiscoveryEntry>(count)
  for (let docIdx = 0; docIdx < count; docIdx += 1) {
    entries[docIdx] = buildPreparedDiscoveryEntry({
      entry: uniqueCatalog[docIdx]!,
      docIdx,
      canonicalKey: canonicalKeys[docIdx]!,
      canonicalOrderRank: canonicalOrderRanks[docIdx]!,
      acc
    })
  }

  const typedByInputExt = new Map<string, Int32Array>()
  for (const [extKey, docs] of acc.byInputExt.entries()) {
    typedByInputExt.set(extKey, Int32Array.from(docs))
  }
  const typedByDerivedWorkspaceExt = new Map<string, PreparedWorkspaceSignalPosting>()
  for (const [extKey, docs] of acc.byDerivedWorkspaceExtDocs.entries()) {
    typedByDerivedWorkspaceExt.set(extKey, {
      docIdxs: Int32Array.from(docs),
      bonuses: Uint8Array.from(acc.byDerivedWorkspaceExtBonuses.get(extKey)!)
    })
  }

  const prepared: PreparedDiscoveryCatalog = {
    length: catalog.length,
    deduped,
    uniqueCatalog,
    canonicalKeys,
    entries,
    bm25Index,
    scoredBm25Postings,
    exactMentionByToken: acc.exactMentionByToken,
    knownWrapperFamilies: acc.knownWrapperFamilies,
    subworkflowOrWorkflowDocIdxs: acc.subworkflowOrWorkflowDocIdxs,
    specialMentionDocIdxs: acc.specialMentionDocIdxs,
    byIdLower: acc.byIdLower,
    byInputExt: typedByInputExt,
    byDerivedWorkspaceExt: typedByDerivedWorkspaceExt,
    byWrapperFamily: acc.byWrapperFamily,
    byWrapperOperation: acc.byWrapperOperation
  }
  discoveryCatalogCache.set(catalog, prepared)
  return prepared
}
