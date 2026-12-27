/**
 * Reusable module-level TypedArray Term-At-A-Time (TAAT) posting accumulator
 * and IEEE-754 packed Float64 native sorter for sub-millisecond L1 capability
 * discovery.
 */

import {
  GENERIC_TABULAR_EXTENSIONS,
  WORKSPACE_EXTENSION_SIGNALS
} from './capability-discovery-types'
import { hasAsciiIdentifierBoundaryMatch } from './capability-discovery-query'
import type {
  PreparedBm25Posting,
  PreparedDiscoveryCatalog,
  PreparedDiscoveryEntry,
  PreparedWorkspaceSignalPosting
} from './capability-discovery-index'
import type { L1WrapperStageSignals } from './capability-stage-disambiguation'

const ALL_WORKSPACE_SIGNAL_TERMS: ReadonlySet<string> = new Set(
  Object.values(WORKSPACE_EXTENSION_SIGNALS).flat()
)

export interface WorkspaceExtSpec {
  readonly ext: string
  readonly baseExt: string
  readonly isGenericTabular: boolean
  readonly label: string
}

export function buildWorkspaceExtSpecs(rawExts: readonly string[] | undefined): WorkspaceExtSpec[] {
  if (!rawExts || rawExts.length === 0) return []
  const specs: WorkspaceExtSpec[] = []
  for (let i = 0; i < rawExts.length; i += 1) {
    const ext = rawExts[i]!.toLowerCase().replace(/^\./, '')
    if (!ext) continue
    const baseExt = ext.endsWith('.gz') ? ext.slice(0, -3) : ext
    const isGenericTabular =
      GENERIC_TABULAR_EXTENSIONS.has(ext) || GENERIC_TABULAR_EXTENSIONS.has(baseExt)
    specs.push({
      ext,
      baseExt,
      isGenericTabular,
      label: `workspace:.${ext}`
    })
  }
  return specs
}

export function hasProhibitedWorkspaceSignal(inlineProhibitedIds: ReadonlySet<string>): boolean {
  if (inlineProhibitedIds.size === 0) return false
  for (const id of inlineProhibitedIds) {
    if (ALL_WORKSPACE_SIGNAL_TERMS.has(id)) return true
  }
  return false
}

export interface ReusableTaatScratch {
  capacity: number
  readonly touchedDocs: number[]
  inTouched: Uint8Array
  scoreBuf: Float64Array
  wsNonGenericBonusBuf: Uint8Array
  wsGenericBonusBuf: Uint8Array
  bm25HitCountBuf: Uint8Array
  firstBm25TermBuf: Array<string | undefined>
  exactIdMatchedBuf: Uint8Array
  exactAliasesBuf: Array<Set<string> | undefined>
  coveredSubsegBuf: Array<Set<string> | undefined>
  finalScoreBuf: Int32Array
  availCodeBuf: Uint8Array
  sortKeyBuf: Float64Array
  sortedDocIdxsBuf: Int32Array
  groupStamp: number
  groupStampBuf: Int32Array
  groupBestPtsBuf: Float64Array
  groupBestTermIdxBuf: Int32Array
  readonly groupTouchedDocs: number[]
}

const sharedScratch: ReusableTaatScratch = {
  capacity: 0,
  touchedDocs: [],
  inTouched: new Uint8Array(0),
  scoreBuf: new Float64Array(0),
  wsNonGenericBonusBuf: new Uint8Array(0),
  wsGenericBonusBuf: new Uint8Array(0),
  bm25HitCountBuf: new Uint8Array(0),
  firstBm25TermBuf: [],
  exactIdMatchedBuf: new Uint8Array(0),
  exactAliasesBuf: [],
  coveredSubsegBuf: [],
  finalScoreBuf: new Int32Array(0),
  availCodeBuf: new Uint8Array(0),
  sortKeyBuf: new Float64Array(0),
  sortedDocIdxsBuf: new Int32Array(0),
  groupStamp: 1,
  groupStampBuf: new Int32Array(0),
  groupBestPtsBuf: new Float64Array(0),
  groupBestTermIdxBuf: new Int32Array(0),
  groupTouchedDocs: []
}

export function acquireScratch(docCount: number): ReusableTaatScratch {
  if (sharedScratch.capacity < docCount) {
    const cap = Math.max(docCount, sharedScratch.capacity * 2, 256)
    sharedScratch.capacity = cap
    sharedScratch.inTouched = new Uint8Array(cap)
    sharedScratch.scoreBuf = new Float64Array(cap)
    sharedScratch.wsNonGenericBonusBuf = new Uint8Array(cap)
    sharedScratch.wsGenericBonusBuf = new Uint8Array(cap)
    sharedScratch.bm25HitCountBuf = new Uint8Array(cap)
    sharedScratch.firstBm25TermBuf = new Array<string | undefined>(cap)
    sharedScratch.exactIdMatchedBuf = new Uint8Array(cap)
    sharedScratch.exactAliasesBuf = new Array<Set<string> | undefined>(cap)
    sharedScratch.coveredSubsegBuf = new Array<Set<string> | undefined>(cap)
    sharedScratch.finalScoreBuf = new Int32Array(cap)
    sharedScratch.availCodeBuf = new Uint8Array(cap)
    sharedScratch.sortKeyBuf = new Float64Array(cap)
    sharedScratch.sortedDocIdxsBuf = new Int32Array(cap)
    sharedScratch.groupStampBuf = new Int32Array(cap)
    sharedScratch.groupBestPtsBuf = new Float64Array(cap)
    sharedScratch.groupBestTermIdxBuf = new Int32Array(cap)
  } else {
    for (let i = 0; i < sharedScratch.touchedDocs.length; i += 1) {
      const idx = sharedScratch.touchedDocs[i]!
      sharedScratch.inTouched[idx] = 0
      sharedScratch.scoreBuf[idx] = 0
      sharedScratch.wsNonGenericBonusBuf[idx] = 0
      sharedScratch.wsGenericBonusBuf[idx] = 0
      sharedScratch.bm25HitCountBuf[idx] = 0
      sharedScratch.firstBm25TermBuf[idx] = undefined
      sharedScratch.exactIdMatchedBuf[idx] = 0
      sharedScratch.exactAliasesBuf[idx] = undefined
      sharedScratch.coveredSubsegBuf[idx] = undefined
    }
  }
  sharedScratch.touchedDocs.length = 0
  return sharedScratch
}

function markDocTouched(acc: ReusableTaatScratch, docIdx: number): void {
  if (acc.inTouched[docIdx] === 0) {
    acc.inTouched[docIdx] = 1
    acc.touchedDocs.push(docIdx)
  }
}

function recordBm25TermHit(acc: ReusableTaatScratch, docIdx: number, tok: string): void {
  markDocTouched(acc, docIdx)
  const count = acc.bm25HitCountBuf[docIdx]!
  if (count === 0) {
    acc.bm25HitCountBuf[docIdx] = 1
    acc.firstBm25TermBuf[docIdx] = tok
  } else if (count === 1 && acc.firstBm25TermBuf[docIdx] !== tok) {
    acc.bm25HitCountBuf[docIdx] = 2
  }
}

function touchDocList(acc: ReusableTaatScratch, list: readonly number[] | undefined): void {
  if (!list) return
  for (let i = 0; i < list.length; i += 1) {
    markDocTouched(acc, list[i]!)
  }
}

function matchEntryAliases(
  p: PreparedDiscoveryEntry,
  exactIdMatched: boolean,
  strippedTaskGoalLower: string,
  inlineProhibitedIds: ReadonlySet<string>
): Set<string> | undefined {
  let aliasSet: Set<string> | undefined
  for (let i = 0; i < p.preparedAliases.length; i += 1) {
    const alias = p.preparedAliases[i]!
    if (inlineProhibitedIds.has(alias.lower)) continue
    if (alias.lower === p.idLower && exactIdMatched) continue
    const matched = alias.pureAscii
      ? hasAsciiIdentifierBoundaryMatch(strippedTaskGoalLower, alias.lower)
      : strippedTaskGoalLower.includes(alias.lower)
    if (matched) {
      aliasSet ??= new Set<string>()
      aliasSet.add(alias.lower)
    }
  }
  return aliasSet
}

export function accumulateExactMentions(
  acc: ReusableTaatScratch,
  preparedCatalog: PreparedDiscoveryCatalog,
  directTokens: readonly string[],
  strippedTaskGoalLower: string,
  inlineProhibitedIds: ReadonlySet<string>
): void {
  const exactCandidates = new Set<number>(preparedCatalog.specialMentionDocIdxs)
  for (let i = 0; i < directTokens.length; i += 1) {
    const list = preparedCatalog.exactMentionByToken.get(directTokens[i]!)
    if (!list) continue
    for (let k = 0; k < list.length; k += 1) exactCandidates.add(list[k]!)
  }

  for (const docIdx of exactCandidates) {
    const p = preparedCatalog.entries[docIdx]!
    const exactIdMatched =
      p.isSpecificExactId &&
      p.idLower.length >= 2 &&
      hasAsciiIdentifierBoundaryMatch(strippedTaskGoalLower, p.idLower)
    if (exactIdMatched) {
      acc.exactIdMatchedBuf[docIdx] = 1
      acc.scoreBuf[docIdx] += 60
      markDocTouched(acc, docIdx)
    }
    const aliasSet = matchEntryAliases(
      p,
      exactIdMatched,
      strippedTaskGoalLower,
      inlineProhibitedIds
    )
    if (aliasSet && aliasSet.size > 0) {
      acc.exactAliasesBuf[docIdx] = aliasSet
      acc.scoreBuf[docIdx] += 40
      markDocTouched(acc, docIdx)
    }
  }
}

function isSkippedByExactMatch(
  acc: ReusableTaatScratch,
  entries: readonly PreparedDiscoveryEntry[],
  docIdx: number,
  tok: string
): boolean {
  if (acc.exactIdMatchedBuf[docIdx] === 1 && tok === entries[docIdx]!.idLower) return true
  const aliasSet = acc.exactAliasesBuf[docIdx]
  return aliasSet !== undefined && aliasSet.has(tok)
}

function recordCompoundSubsegments(
  acc: ReusableTaatScratch,
  docIdx: number,
  segs: readonly string[] | undefined
): void {
  if (!segs || segs.length === 0) return
  let cov = acc.coveredSubsegBuf[docIdx]
  if (!cov) {
    cov = new Set<string>()
    acc.coveredSubsegBuf[docIdx] = cov
  }
  for (let s = 0; s < segs.length; s += 1) cov.add(segs[s]!)
}

function accumulateSynonymGroupPostings(
  acc: ReusableTaatScratch,
  entries: readonly PreparedDiscoveryEntry[],
  scoredBm25Postings: ReadonlyMap<string, PreparedBm25Posting>,
  group: readonly string[]
): void {
  if (group.length === 1) {
    const tok = group[0]!
    const posting = scoredBm25Postings.get(tok)
    if (!posting) return
    const { docIdxs, scores } = posting
    for (let k = 0; k < docIdxs.length; k += 1) {
      const docIdx = docIdxs[k]!
      if (isSkippedByExactMatch(acc, entries, docIdx, tok)) continue
      const pts = scores[k]!
      if (pts > 0) {
        acc.scoreBuf[docIdx] += pts
        recordBm25TermHit(acc, docIdx, tok)
      }
    }
    return
  }

  let stamp = acc.groupStamp + 1
  if (stamp >= 0x7ffffff0) {
    acc.groupStampBuf.fill(0)
    stamp = 1
  }
  acc.groupStamp = stamp
  acc.groupTouchedDocs.length = 0

  for (let t = 0; t < group.length; t += 1) {
    const tok = group[t]!
    const posting = scoredBm25Postings.get(tok)
    if (!posting) continue
    const { docIdxs, scores } = posting
    for (let k = 0; k < docIdxs.length; k += 1) {
      const docIdx = docIdxs[k]!
      if (isSkippedByExactMatch(acc, entries, docIdx, tok)) continue
      const pts = scores[k]!
      if (pts <= 0) continue
      if (acc.groupStampBuf[docIdx] !== stamp) {
        acc.groupStampBuf[docIdx] = stamp
        acc.groupBestPtsBuf[docIdx] = pts
        acc.groupBestTermIdxBuf[docIdx] = t
        acc.groupTouchedDocs.push(docIdx)
      } else if (pts > acc.groupBestPtsBuf[docIdx]!) {
        acc.groupBestPtsBuf[docIdx] = pts
        acc.groupBestTermIdxBuf[docIdx] = t
      }
    }
  }

  for (let i = 0; i < acc.groupTouchedDocs.length; i += 1) {
    const docIdx = acc.groupTouchedDocs[i]!
    const bestPts = acc.groupBestPtsBuf[docIdx]!
    const bestTok = group[acc.groupBestTermIdxBuf[docIdx]!]!
    acc.scoreBuf[docIdx] += bestPts
    recordBm25TermHit(acc, docIdx, bestTok)
  }
}

export function accumulateBm25Postings(params: {
  acc: ReusableTaatScratch
  preparedCatalog: PreparedDiscoveryCatalog
  activeCompoundTokens: readonly string[]
  activeDirectTokens: readonly string[]
  activeSynonymGroups: readonly (readonly string[])[]
  compoundSegments: ReadonlyMap<string, readonly string[]>
}): void {
  const { acc, preparedCatalog } = params
  const { entries, scoredBm25Postings } = preparedCatalog

  for (let i = 0; i < params.activeCompoundTokens.length; i += 1) {
    const tok = params.activeCompoundTokens[i]!
    const posting = scoredBm25Postings.get(tok)
    if (!posting) continue
    const segs = params.compoundSegments.get(tok)
    const { docIdxs, scores } = posting
    for (let k = 0; k < docIdxs.length; k += 1) {
      const docIdx = docIdxs[k]!
      if (isSkippedByExactMatch(acc, entries, docIdx, tok)) continue
      const pts = scores[k]!
      if (pts <= 0) continue
      acc.scoreBuf[docIdx] += pts
      recordBm25TermHit(acc, docIdx, tok)
      recordCompoundSubsegments(acc, docIdx, segs)
    }
  }

  for (let i = 0; i < params.activeDirectTokens.length; i += 1) {
    const tok = params.activeDirectTokens[i]!
    const posting = scoredBm25Postings.get(tok)
    if (!posting) continue
    const { docIdxs, scores } = posting
    for (let k = 0; k < docIdxs.length; k += 1) {
      const docIdx = docIdxs[k]!
      if (acc.coveredSubsegBuf[docIdx]?.has(tok)) continue
      if (isSkippedByExactMatch(acc, entries, docIdx, tok)) continue
      const pts = scores[k]!
      if (pts <= 0) continue
      acc.scoreBuf[docIdx] += pts
      recordBm25TermHit(acc, docIdx, tok)
    }
  }

  for (let g = 0; g < params.activeSynonymGroups.length; g += 1) {
    accumulateSynonymGroupPostings(acc, entries, scoredBm25Postings, params.activeSynonymGroups[g]!)
  }
}

function applyInputExtPosting(
  acc: ReusableTaatScratch,
  docs: Int32Array | undefined,
  pts: number,
  isGenericTabular: boolean
): void {
  if (!docs) return
  if (isGenericTabular) {
    for (let k = 0; k < docs.length; k += 1) {
      const docIdx = docs[k]!
      if (acc.inTouched[docIdx] === 1 && pts > acc.wsGenericBonusBuf[docIdx]!) {
        acc.wsGenericBonusBuf[docIdx] = pts
      }
    }
    return
  }
  for (let k = 0; k < docs.length; k += 1) {
    const docIdx = docs[k]!
    markDocTouched(acc, docIdx)
    if (pts > acc.wsNonGenericBonusBuf[docIdx]!) {
      acc.wsNonGenericBonusBuf[docIdx] = pts
    }
  }
}

function applyDerivedSignalPosting(
  acc: ReusableTaatScratch,
  posting: PreparedWorkspaceSignalPosting | undefined
): void {
  if (!posting) return
  const { docIdxs, bonuses } = posting
  for (let k = 0; k < docIdxs.length; k += 1) {
    const docIdx = docIdxs[k]!
    markDocTouched(acc, docIdx)
    const b = bonuses[k]!
    if (b > acc.wsNonGenericBonusBuf[docIdx]!) {
      acc.wsNonGenericBonusBuf[docIdx] = b
    }
  }
}

export function accumulateWorkspaceExtensionPostings(
  acc: ReusableTaatScratch,
  preparedCatalog: PreparedDiscoveryCatalog,
  workspaceSpecs: readonly WorkspaceExtSpec[],
  useFastPostings: boolean
): void {
  for (let i = 0; i < workspaceSpecs.length; i += 1) {
    const spec = workspaceSpecs[i]!
    if (spec.isGenericTabular) continue
    applyInputExtPosting(acc, preparedCatalog.byInputExt.get(spec.ext), 16, false)
    if (spec.baseExt !== spec.ext) {
      applyInputExtPosting(acc, preparedCatalog.byInputExt.get(spec.baseExt), 16, false)
    }
    if (useFastPostings) {
      applyDerivedSignalPosting(
        acc,
        preparedCatalog.byDerivedWorkspaceExt.get(spec.ext) ??
          preparedCatalog.byDerivedWorkspaceExt.get(spec.baseExt)
      )
    }
  }
  if (!useFastPostings) return
  for (let i = 0; i < workspaceSpecs.length; i += 1) {
    const spec = workspaceSpecs[i]!
    if (!spec.isGenericTabular) continue
    applyInputExtPosting(acc, preparedCatalog.byInputExt.get(spec.ext), 6, true)
    if (spec.baseExt !== spec.ext) {
      applyInputExtPosting(acc, preparedCatalog.byInputExt.get(spec.baseExt), 6, true)
    }
  }
}

export function seedStageCandidateDocs(
  acc: ReusableTaatScratch,
  preparedCatalog: PreparedDiscoveryCatalog,
  sig: L1WrapperStageSignals
): void {
  if (preparedCatalog.uniqueCatalog.length <= 64) {
    for (let i = 0; i < preparedCatalog.uniqueCatalog.length; i += 1) {
      markDocTouched(acc, i)
    }
    return
  }
  if (sig.wantsBamStatsBundle || (sig.wantsTrim && sig.wantsFastqc) || sig.asksSingleCellUpstream) {
    touchDocList(acc, preparedCatalog.subworkflowOrWorkflowDocIdxs)
  }
  const targetFamily = sig.detectedFamily ?? sig.typoFamily
  if (targetFamily) touchDocList(acc, preparedCatalog.byWrapperFamily.get(targetFamily))
  if (sig.wantsSingleFlagstat) touchDocList(acc, preparedCatalog.byWrapperOperation.get('flagstat'))
  if (sig.wantsSingleIdxstats) touchDocList(acc, preparedCatalog.byWrapperOperation.get('idxstats'))
  if (sig.wantsFastqc && !sig.wantsTrim) {
    touchDocList(acc, preparedCatalog.byWrapperFamily.get('fastqc'))
  }
}

export function sortScoredDocIdxs(
  acc: ReusableTaatScratch,
  entries: readonly PreparedDiscoveryEntry[],
  scoredCount: number
): void {
  if (scoredCount <= 1) return
  if (entries.length <= 65536) {
    const sortKeys = acc.sortKeyBuf.subarray(0, scoredCount)
    for (let i = 0; i < scoredCount; i += 1) {
      const docIdx = acc.sortedDocIdxsBuf[i]!
      const biasedScore = acc.finalScoreBuf[docIdx]! + 8192
      const invRank = 65535 - entries[docIdx]!.canonicalOrderRank
      sortKeys[i] = -((biasedScore * 65536 + invRank) * 65536 + docIdx)
    }
    sortKeys.sort()
    for (let i = 0; i < scoredCount; i += 1) {
      acc.sortedDocIdxsBuf[i] = -sortKeys[i]! % 65536
    }
    return
  }

  const slice = Array.from(acc.sortedDocIdxsBuf.subarray(0, scoredCount))
  slice.sort((a, b) => {
    const diff = acc.finalScoreBuf[b]! - acc.finalScoreBuf[a]!
    return diff !== 0 ? diff : entries[a]!.canonicalOrderRank - entries[b]!.canonicalOrderRank
  })
  for (let i = 0; i < scoredCount; i += 1) {
    acc.sortedDocIdxsBuf[i] = slice[i]!
  }
}
