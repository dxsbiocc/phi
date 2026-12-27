/**
 * Next-action routing, lazy `matchedBy` reconstruction for top-K delivered
 * items, and incremental JSON prompt-budget formatting for L1 capability
 * discovery.
 */

import {
  sanitizeCapabilityMetadataText,
  sanitizeJsonStrings,
  type CandidateNextAction,
  type CapabilityAvailability,
  type CatalogCapabilityEntry,
  type DiscoveryContext,
  type DiscoveryRole,
  type TaskCapabilityCandidate
} from './capability-discovery-types'
import { bm25TermScore } from './capability-bm25'
import {
  hasAsciiIdentifierBoundaryMatch,
  scoreWorkspaceExtensionBonus
} from './capability-discovery-query'
import type { PreparedDiscoveryCatalog, PreparedDiscoveryEntry } from './capability-discovery-index'
import type { WorkspaceExtSpec } from './capability-discovery-taat'
import { codePointLength } from './capability-text-utils'
import {
  scorePreparedWrapperStageInto,
  type L1WrapperStageSignals,
  type MutableWrapperStageScore
} from './capability-stage-disambiguation'

export const AVAIL_UNAVAILABLE = 0
export const AVAIL_INSTALLABLE = 1
export const AVAIL_ACTIVATABLE = 2
export const AVAIL_CALLABLE = 3
export const AVAIL_PENDING_BIT = 4
export const AVAIL_MASK = 3

export const AVAIL_CODE_TO_STRING: readonly CapabilityAvailability[] = [
  'unavailable',
  'installable',
  'activatable',
  'callable'
]
export const AVAIL_CODE_BONUS = new Int32Array([-1000, 2, 10, 20])

function capabilitySearchAction(entry: CatalogCapabilityEntry): CandidateNextAction {
  const searchableType =
    entry.ref.kind === 'wrapper' ||
    entry.ref.kind === 'skill' ||
    entry.ref.kind === 'mcp' ||
    entry.ref.kind === 'plugin'
      ? entry.ref.kind
      : undefined
  return {
    tool: 'capability_search',
    requiredParameters: ['query'],
    example: searchableType
      ? { query: entry.ref.id, type: searchableType }
      : { query: entry.ref.id }
  }
}

function filterActionByRegisteredTools(
  action: CandidateNextAction | undefined,
  entry: CatalogCapabilityEntry,
  ctx: DiscoveryContext,
  registeredSet?: ReadonlySet<string>
): CandidateNextAction | undefined {
  if (!action || !ctx.registeredTools) return action
  const registered = registeredSet ?? new Set(ctx.registeredTools)
  if (registered.has(action.tool)) return action
  return registered.has('capability_search') ? capabilitySearchAction(entry) : undefined
}

function buildReadOnlyAction(
  entry: CatalogCapabilityEntry,
  availability: CapabilityAvailability
): CandidateNextAction {
  if (entry.ref.kind === 'wrapper' && availability !== 'installable') {
    return {
      tool: 'wrapper_inspect',
      requiredParameters: ['id'],
      example: { id: entry.ref.id }
    }
  }
  if (entry.ref.kind === 'skill' && entry.guidanceOnly && availability !== 'installable') {
    return {
      tool: 'read',
      requiredParameters: ['path'],
      example: { path: `skill://${entry.ref.id}` }
    }
  }
  return capabilitySearchAction(entry)
}

function buildInstallableAction(entry: CatalogCapabilityEntry): CandidateNextAction {
  const installableType =
    entry.ref.kind === 'wrapper' ||
    entry.ref.kind === 'skill' ||
    entry.ref.kind === 'mcp' ||
    entry.ref.kind === 'plugin'
      ? entry.ref.kind
      : undefined
  if (entry.ref.source === 'official_package' && installableType) {
    return {
      tool: 'capability_install',
      requiredParameters: ['candidateId', 'reason'],
      example: {
        candidateId: `official:${installableType}:${entry.ref.packageId ?? entry.ref.id}`,
        reason: `Install official ${installableType} ${entry.ref.id} for this task`
      }
    }
  }
  return capabilitySearchAction(entry)
}

function buildCallableKindAction(
  entry: CatalogCapabilityEntry,
  role: DiscoveryRole
): CandidateNextAction | undefined {
  if (entry.ref.kind === 'wrapper') {
    return role === 'main'
      ? {
          tool: 'Wrapper',
          requiredParameters: ['task'],
          example: { task: `Run wrapper ${entry.ref.id}` }
        }
      : {
          tool: 'wrapper_inspect',
          requiredParameters: ['id'],
          example: { id: entry.ref.id }
        }
  }
  if (entry.ref.kind === 'skill') {
    return entry.guidanceOnly
      ? {
          tool: 'read',
          requiredParameters: ['path'],
          example: { path: `skill://${entry.ref.id}` }
        }
      : {
          tool: 'skill_run',
          requiredParameters: ['skill', 'script'],
          example: { skill: entry.ref.id }
        }
  }
  if (entry.ref.kind === 'specialist') {
    return role === 'main'
      ? {
          tool: entry.ref.id,
          requiredParameters: ['task'],
          example: { task: `Delegate task to ${entry.ref.id}` }
        }
      : undefined
  }
  if (entry.ref.kind === 'mcp') {
    return { tool: entry.ref.id, requiredParameters: [] }
  }
  if (entry.ref.kind === 'plugin') {
    return capabilitySearchAction(entry)
  }
  return undefined
}

export function buildNextActionForRole(
  entry: CatalogCapabilityEntry,
  availability: CapabilityAvailability,
  ctx: DiscoveryContext,
  registeredSet?: ReadonlySet<string>
): CandidateNextAction | undefined {
  const isReadOnly =
    ctx.mode === 'plan_review' ||
    ctx.role === 'PlanInspect' ||
    ctx.role === 'PlanReview' ||
    ctx.role === 'ScientificAudit'
  let action: CandidateNextAction | undefined
  if (isReadOnly) {
    action = buildReadOnlyAction(entry, availability)
  } else if (availability === 'installable') {
    action = buildInstallableAction(entry)
  } else if (availability === 'activatable' && entry.ref.kind === 'mcp') {
    action = {
      tool: 'capability_activate',
      requiredParameters: ['servers'],
      example: { servers: [entry.ref.server ?? entry.ref.id] }
    }
  } else {
    action = buildCallableKindAction(entry, ctx.role)
  }
  return filterActionByRegisteredTools(action, entry, ctx, registeredSet)
}

function appendFastWorkspaceExtensionLabels(
  specs: readonly WorkspaceExtSpec[],
  p: PreparedDiscoveryEntry,
  matchScore: number,
  matchedBy: string[]
): void {
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!
    if (spec.isGenericTabular && matchScore === 0) continue
    if (p.inputExtSet.has(spec.ext) || p.inputExtSet.has(spec.baseExt)) {
      if (!matchedBy.includes(spec.label)) matchedBy.push(spec.label)
      continue
    }
    const signalBonus =
      p.workspaceSignalBonusByExt.get(spec.ext) ??
      p.workspaceSignalBonusByExt.get(spec.baseExt) ??
      0
    if (signalBonus > 0 && !matchedBy.includes(spec.label)) {
      matchedBy.push(spec.label)
    }
  }
}

function buildPreparationMessage(
  availability: CapabilityAvailability,
  nextAction: CandidateNextAction | undefined,
  isReadOnlyRole: boolean
): string {
  if (availability === 'callable') {
    return 'Ready to invoke; verify input contract before compute'
  }
  if (availability === 'activatable') {
    return 'Installed; activate MCP server before calling'
  }
  if (nextAction?.tool === 'capability_install') {
    return 'Not installed; call capability_install directly with the official candidateId (asks user approval) or capability_search for details'
  }
  if (isReadOnlyRole) {
    return 'Not installed; inspect via capability_search and plan installation in an execution step'
  }
  return 'Not installed; call capability_search first to obtain candidateId, then capability_install with user approval'
}

export interface QueryMatchedByContext {
  readonly preparedCatalog: PreparedDiscoveryCatalog
  readonly strippedTaskGoalLower: string
  readonly inlineProhibitedIds: ReadonlySet<string>
  readonly activeCompoundTokens: readonly string[]
  readonly activeDirectTokens: readonly string[]
  readonly activeSynonymGroups: readonly (readonly string[])[]
  readonly compoundSegments: ReadonlyMap<string, readonly string[]>
  readonly workspaceSpecs: readonly WorkspaceExtSpec[]
  readonly rawWorkspaceExts: readonly string[] | undefined
  readonly isChitchat: boolean
  readonly wrapperStageSignals: L1WrapperStageSignals
}

function appendExactMentionsToMatchedBy(
  p: PreparedDiscoveryEntry,
  qctx: QueryMatchedByContext,
  matchedBy: string[]
): { exactIdMatched: boolean; exactAliases: Set<string>; score: number } {
  let score = 0
  const exactIdMatched =
    p.isSpecificExactId &&
    p.idLower.length >= 2 &&
    hasAsciiIdentifierBoundaryMatch(qctx.strippedTaskGoalLower, p.idLower)
  if (exactIdMatched) {
    score += 60
    matchedBy.push(p.entry.ref.id)
  }
  const exactAliases = new Set<string>()
  for (let i = 0; i < p.preparedAliases.length; i += 1) {
    const alias = p.preparedAliases[i]!
    if (qctx.inlineProhibitedIds.has(alias.lower)) continue
    if (alias.lower === p.idLower && exactIdMatched) continue
    const matched = alias.pureAscii
      ? hasAsciiIdentifierBoundaryMatch(qctx.strippedTaskGoalLower, alias.lower)
      : qctx.strippedTaskGoalLower.includes(alias.lower)
    if (matched) {
      exactAliases.add(alias.lower)
      if (!matchedBy.includes(alias.lower)) matchedBy.push(alias.lower)
    }
  }
  if (exactAliases.size > 0) score += 40
  return { exactIdMatched, exactAliases, score }
}

function collectDeliveredMatchedBy(
  docIdx: number,
  p: PreparedDiscoveryEntry,
  qctx: QueryMatchedByContext
): readonly string[] {
  const matchedBy: string[] = []
  const exactRes = appendExactMentionsToMatchedBy(p, qctx, matchedBy)
  let bm25AndExactScore = exactRes.score
  const { bm25Index } = qctx.preparedCatalog

  const scoreToken = (tok: string): number => {
    if (exactRes.exactIdMatched && tok === p.idLower) return 0
    if (exactRes.exactAliases.has(tok)) return 0
    return bm25TermScore(bm25Index, docIdx, tok)
  }

  const coveredSubsegments = new Set<string>()
  for (let i = 0; i < qctx.activeCompoundTokens.length; i += 1) {
    const tok = qctx.activeCompoundTokens[i]!
    const pts = scoreToken(tok)
    if (pts > 0) {
      bm25AndExactScore += pts
      if (!matchedBy.includes(tok)) matchedBy.push(tok)
      for (const seg of qctx.compoundSegments.get(tok) ?? []) coveredSubsegments.add(seg)
    }
  }
  for (let i = 0; i < qctx.activeDirectTokens.length; i += 1) {
    const tok = qctx.activeDirectTokens[i]!
    if (coveredSubsegments.has(tok)) continue
    const pts = scoreToken(tok)
    if (pts > 0) {
      bm25AndExactScore += pts
      if (!matchedBy.includes(tok)) matchedBy.push(tok)
    }
  }
  for (let g = 0; g < qctx.activeSynonymGroups.length; g += 1) {
    const group = qctx.activeSynonymGroups[g]!
    let bestPts = 0
    let bestTok: string | undefined
    for (let t = 0; t < group.length; t += 1) {
      const tok = group[t]!
      const pts = scoreToken(tok)
      if (pts > bestPts) {
        bestPts = pts
        bestTok = tok
      }
    }
    if (bestPts > 0 && bestTok) {
      bm25AndExactScore += bestPts
      if (!matchedBy.includes(bestTok)) matchedBy.push(bestTok)
    }
  }

  if (qctx.workspaceSpecs.length > 0 && !qctx.isChitchat) {
    if (qctx.rawWorkspaceExts) {
      scoreWorkspaceExtensionBonus({
        workspaceExts: qctx.rawWorkspaceExts,
        entryInputs: p.inputExtSet,
        matchScore: bm25AndExactScore,
        inlineProhibitedIds: qctx.inlineProhibitedIds,
        idLower: p.idLower,
        titleLower: p.titleLower,
        aliasText: p.aliasText,
        summaryLower: p.summaryLower,
        tagText: p.tagText,
        matchedBy
      })
    } else {
      appendFastWorkspaceExtensionLabels(qctx.workspaceSpecs, p, bm25AndExactScore, matchedBy)
    }
  }

  const stageScratch: MutableWrapperStageScore = {
    exclude: false,
    delta: 0,
    matchedHint: undefined
  }
  scorePreparedWrapperStageInto(p.wrapperStageMeta, qctx.wrapperStageSignals, stageScratch)
  if (stageScratch.matchedHint && !matchedBy.includes(stageScratch.matchedHint)) {
    matchedBy.push(stageScratch.matchedHint)
  }
  return matchedBy.length > 6 ? matchedBy.slice(0, 6) : matchedBy
}

interface MaterializeCandidateParams {
  readonly docIdx: number
  readonly p: PreparedDiscoveryEntry
  readonly score: number
  readonly availCode: number
  readonly rank: number
  readonly context: DiscoveryContext
  readonly registeredToolsSet: ReadonlySet<string> | undefined
  readonly isReadOnlyRole: boolean
  readonly qctx: QueryMatchedByContext
}

function materializeTaskCandidate(params: MaterializeCandidateParams): TaskCapabilityCandidate {
  const { docIdx, p, score, availCode, rank, context, registeredToolsSet, isReadOnlyRole, qctx } =
    params
  const availability = AVAIL_CODE_TO_STRING[availCode & AVAIL_MASK]!
  const contractVerificationPending = (availCode & AVAIL_PENDING_BIT) !== 0
  const nextAction = buildNextActionForRole(p.entry, availability, context, registeredToolsSet)
  return {
    capability: p.safeCapabilityRef,
    canonicalKey: p.canonicalKey,
    ...(p.compactSummary ? { summary: p.compactSummary } : {}),
    ...(p.derivedWrapperKind ? { wrapperKind: p.derivedWrapperKind } : {}),
    matchedBy: collectDeliveredMatchedBy(docIdx, p, qctx),
    inputs: p.entry.inputs ?? [],
    outputs: p.entry.outputs ?? [],
    availability,
    ...(contractVerificationPending ? { contractVerificationPending: true } : {}),
    executionLocality: p.entry.executionLocality,
    executionHost: context.executionHost,
    ...(nextAction ? { nextAction } : {}),
    preparation: buildPreparationMessage(availability, nextAction, isReadOnlyRole),
    ...(p.safeLimitations ? { limitations: p.safeLimitations } : {}),
    ...(p.safeAcceptance ? { acceptance: p.safeAcceptance } : {}),
    score,
    rank
  }
}

function deriveCandidateDiffNote(
  c: TaskCapabilityCandidate,
  topDocIdxs: Int32Array,
  topLen: number,
  entries: readonly PreparedDiscoveryEntry[],
  distinctKindsCount: number
): string | undefined {
  if (topLen < 2) return undefined
  const parts: string[] = []
  if (distinctKindsCount > 1) {
    if (c.capability.kind === 'wrapper' && c.wrapperKind === 'module') {
      parts.push('单步模块，仅执行单项操作')
    } else if (c.capability.kind === 'wrapper' && c.wrapperKind === 'subworkflow') {
      parts.push('阶段子流程，串联多步产物')
    } else if (c.capability.kind === 'wrapper' && c.wrapperKind === 'workflow') {
      parts.push('端到端完整流程')
    } else {
      parts.push(`${c.capability.kind} 领域能力`)
    }
  }
  if (c.capability.source) {
    for (let j = 0; j < topLen; j += 1) {
      const other = entries[topDocIdxs[j]!]!
      if (other.canonicalKey !== c.canonicalKey && other.entry.ref.id === c.capability.id) {
        parts.push(`来源:${c.capability.source}`)
        break
      }
    }
  }
  return parts.length > 0 ? parts.join('；') : undefined
}

function estimateMinAddedPromptPoints(
  p: PreparedDiscoveryEntry,
  availCode: number,
  context: DiscoveryContext
): number {
  const availability = AVAIL_CODE_TO_STRING[availCode & AVAIL_MASK]!
  const pendingPoints = (availCode & AVAIL_PENDING_BIT) !== 0 ? 28 : 0
  let nextActionMinPoints = 0
  if (!context.registeredTools) {
    const kind = p.entry.ref.kind
    if (kind === 'wrapper' || kind === 'skill' || kind === 'plugin') {
      nextActionMinPoints = 82 + p.safeId.length
    } else if (kind === 'mcp') {
      nextActionMinPoints = Math.min(42 + p.safeId.length, 120)
    } else if (kind === 'specialist' && context.role === 'main') {
      nextActionMinPoints = 82 + p.safeId.length * 2
    }
  }
  return p.baseProjectedMinPoints + availability.length + pendingPoints + nextActionMinPoints
}

function serializeIndentedPromptItem(projected: Record<string, unknown>): {
  indentedJson: string
  points: number
} {
  const indentedJson = JSON.stringify(projected, null, 2).replace(/\n/gu, '\n  ')
  return { indentedJson, points: codePointLength(indentedJson) }
}

function fitFirstItemToBudget(
  projected: Record<string, unknown>,
  envelopePoints: number,
  maxCharsBudget: number
): { indentedJson: string; totalPoints: number } | undefined {
  const full = serializeIndentedPromptItem(projected)
  if (envelopePoints + full.points <= maxCharsBudget) {
    return { indentedJson: full.indentedJson, totalPoints: envelopePoints + full.points }
  }
  const slim: Record<string, unknown> = { ...projected }
  for (const optionalKey of ['limitations', 'outputs', 'inputs', 'diff', 'summary'] as const) {
    delete slim[optionalKey]
    const ser = serializeIndentedPromptItem(slim)
    if (envelopePoints + ser.points <= maxCharsBudget) {
      return { indentedJson: ser.indentedJson, totalPoints: envelopePoints + ser.points }
    }
  }
  return undefined
}

function projectCandidateForPrompt(
  c: TaskCapabilityCandidate,
  p: PreparedDiscoveryEntry,
  diffNote: string | undefined
): Record<string, unknown> {
  const safeNextAction = c.nextAction
    ? sanitizeJsonStrings({
        tool: c.nextAction.tool,
        ...(c.nextAction.example ? { args: c.nextAction.example } : {})
      })
    : undefined
  return {
    id: p.safeId,
    type: c.capability.kind,
    ...(c.wrapperKind ? { wrapperKind: c.wrapperKind } : {}),
    ...(p.compactSummary ? { summary: p.compactSummary } : {}),
    ...(diffNote ? { diff: sanitizeCapabilityMetadataText(diffNote) ?? '' } : {}),
    availability: c.availability,
    ...(c.contractVerificationPending ? { contractStatus: '待核实' } : {}),
    ...(safeNextAction ? { nextAction: safeNextAction } : {}),
    ...(p.safeInputs6.length > 0 ? { inputs: p.safeInputs6 } : {}),
    ...(p.safeOutputs6.length > 0 ? { outputs: p.safeOutputs6 } : {}),
    ...(p.safeLimitations ? { limitations: p.safeLimitations } : {})
  }
}

export function budgetAndFormatCandidates(params: {
  sortedDocIdxs: Int32Array
  scoredCount: number
  finalScoreBuf: Int32Array
  availCodeBuf: Uint8Array
  entries: readonly PreparedDiscoveryEntry[]
  cap: number
  maxCharsBudget: number
  context: DiscoveryContext
  registeredToolsSet: ReadonlySet<string> | undefined
  isReadOnlyRole: boolean
  mode: 'shadow' | 'inject'
  qctx: QueryMatchedByContext
}): {
  delivered: TaskCapabilityCandidate[]
  truncatedByBudget: string[]
  injectedBlock?: string
} {
  const {
    sortedDocIdxs,
    scoredCount,
    finalScoreBuf,
    availCodeBuf,
    entries,
    cap,
    maxCharsBudget,
    context,
    registeredToolsSet,
    isReadOnlyRole,
    mode,
    qctx
  } = params
  if (scoredCount === 0) return { delivered: [], truncatedByBudget: [] }
  if (cap === 0) {
    const allTruncated = new Array<string>(scoredCount)
    for (let i = 0; i < scoredCount; i += 1) {
      allTruncated[i] = entries[sortedDocIdxs[i]!]!.canonicalKey
    }
    return { delivered: [], truncatedByBudget: allTruncated }
  }

  const safeGeneration = (
    sanitizeCapabilityMetadataText(context.catalogGeneration) ?? 'default'
  ).replace(/"/gu, '')
  const blockPrefix = `<phi_task_candidates generation="${safeGeneration}">\n[\n  `
  const blockSuffix = `\n]\n</phi_task_candidates>`
  const envelopePoints = codePointLength(blockPrefix) + codePointLength(blockSuffix)

  const topLen = Math.min(cap, scoredCount)
  const distinctKinds = new Set<string>()
  for (let i = 0; i < topLen; i += 1) {
    const p = entries[sortedDocIdxs[i]!]!
    distinctKinds.add(
      p.entry.ref.kind === 'wrapper'
        ? `wrapper:${p.derivedWrapperKind ?? 'unknown'}`
        : p.entry.ref.kind
    )
  }

  const delivered: TaskCapabilityCandidate[] = []
  const serializedItems: string[] = []
  const skippedBeforeCap: string[] = []
  let currentRenderedLen = 0
  let stopIdx = scoredCount

  for (let i = 0; i < scoredCount; i += 1) {
    if (delivered.length >= cap) {
      stopIdx = i
      break
    }
    const docIdx = sortedDocIdxs[i]!
    const p = entries[docIdx]!
    const availCode = availCodeBuf[docIdx]!
    if (
      delivered.length > 0 &&
      currentRenderedLen + estimateMinAddedPromptPoints(p, availCode, context) > maxCharsBudget
    ) {
      skippedBeforeCap.push(p.canonicalKey)
      continue
    }
    const candidate = materializeTaskCandidate({
      docIdx,
      p,
      score: finalScoreBuf[docIdx]!,
      availCode,
      rank: i + 1,
      context,
      registeredToolsSet,
      isReadOnlyRole,
      qctx
    })
    const diffNote = deriveCandidateDiffNote(
      candidate,
      sortedDocIdxs,
      topLen,
      entries,
      distinctKinds.size
    )
    const projected = projectCandidateForPrompt(candidate, p, diffNote)
    if (delivered.length === 0) {
      const fitted = fitFirstItemToBudget(projected, envelopePoints, maxCharsBudget)
      if (!fitted) {
        skippedBeforeCap.push(p.canonicalKey)
        continue
      }
      delivered.push(candidate)
      serializedItems.push(fitted.indentedJson)
      currentRenderedLen = fitted.totalPoints
      continue
    }
    const ser = serializeIndentedPromptItem(projected)
    if (currentRenderedLen + 4 + ser.points > maxCharsBudget) {
      skippedBeforeCap.push(p.canonicalKey)
      continue
    }
    delivered.push(candidate)
    serializedItems.push(ser.indentedJson)
    currentRenderedLen += 4 + ser.points
  }

  const tailCount = scoredCount - stopIdx
  const truncatedByBudget =
    tailCount === 0 ? skippedBeforeCap : new Array<string>(skippedBeforeCap.length + tailCount)
  if (tailCount > 0) {
    const prefixLen = skippedBeforeCap.length
    for (let j = 0; j < prefixLen; j += 1) truncatedByBudget[j] = skippedBeforeCap[j]!
    for (let j = 0; j < tailCount; j += 1) {
      truncatedByBudget[prefixLen + j] = entries[sortedDocIdxs[stopIdx + j]!]!.canonicalKey
    }
  }

  const injectedBlock =
    mode === 'inject' && serializedItems.length > 0
      ? `${blockPrefix}${serializedItems.join(',\n  ')}${blockSuffix}`
      : undefined
  return {
    delivered,
    truncatedByBudget,
    ...(injectedBlock ? { injectedBlock } : {})
  }
}
