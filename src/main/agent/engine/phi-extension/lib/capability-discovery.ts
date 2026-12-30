/**
 * Unified capability discovery, availability classification, execution-locality
 * gating, task-scoped dynamic candidate ranking/delivery, and pre-call binding
 * verification (§2.3, §4.2, §4.3, §5.1 of
 * docs/design/capability-routing-and-env-parity.zh-CN.md).
 *
 * Pure TypeScript module inside `phi-extension/lib`: zero disk/network I/O on
 * the hot path, deterministic ranking, strict prompt-injection sanitization.
 */

import {
  sanitizeCapabilityMetadataText,
  type CanonicalCapabilityRef,
  type CandidateNextAction,
  type CapabilityAvailability,
  type CapabilityKind,
  type CapabilitySource,
  type CatalogCapabilityEntry,
  type DiscoveryContext,
  type DiscoveryDeliveryRecord,
  type DiscoveryRole,
  type ExecutionLocality,
  type PreCallBindingCheckInput,
  type PreCallBindingCheckResult,
  type TaskCapabilityCandidate
} from './capability-discovery-types'
import { validatePreCallExecutionBinding } from './capability-discovery-prelude'
import {
  PURE_CHITCHAT_RE,
  expandQueryTokens,
  extractQuerySignals,
  hasAsciiAlnumBoundaryMatch,
  isPureAsciiTerm,
  isPureDiscussionPrompt,
  scoreWorkspaceExtensionBonus
} from './capability-discovery-query'
import {
  getPreparedDiscoveryCatalog,
  type PreparedDiscoveryCatalog,
  type PreparedDiscoveryEntry
} from './capability-discovery-index'
import {
  acquireScratch,
  accumulateBm25Postings,
  accumulateExactMentions,
  accumulateWorkspaceExtensionPostings,
  buildWorkspaceExtSpecs,
  hasProhibitedWorkspaceSignal,
  seedStageCandidateDocs,
  sortScoredDocIdxs,
  type ReusableTaatScratch,
  type WorkspaceExtSpec
} from './capability-discovery-taat'
import {
  AVAIL_ACTIVATABLE,
  AVAIL_CALLABLE,
  AVAIL_CODE_BONUS,
  AVAIL_INSTALLABLE,
  AVAIL_MASK,
  AVAIL_PENDING_BIT,
  AVAIL_UNAVAILABLE,
  budgetAndFormatCandidates,
  buildNextActionForRole
} from './capability-discovery-budget'
import {
  analyzeL1WrapperStageSignals,
  scorePreparedWrapperStageInto,
  type L1WrapperStageSignals,
  type MutableWrapperStageScore
} from './capability-stage-disambiguation'

export {
  expandQueryTokens,
  isPureDiscussionPrompt,
  sanitizeCapabilityMetadataText,
  validatePreCallExecutionBinding,
  type CanonicalCapabilityRef,
  type CandidateNextAction,
  type CapabilityAvailability,
  type CapabilityKind,
  type CapabilitySource,
  type CatalogCapabilityEntry,
  type DiscoveryContext,
  type DiscoveryDeliveryRecord,
  type DiscoveryRole,
  type ExecutionLocality,
  type PreCallBindingCheckInput,
  type PreCallBindingCheckResult,
  type TaskCapabilityCandidate
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

function escapeKeySegment(value: string): string {
  if (!value.includes('%') && !value.includes(':') && !value.includes('|')) return value
  return value.replace(/%/gu, '%25').replace(/:/gu, '%3A').replace(/\|/gu, '%7C')
}

export function canonicalCapabilityKey(ref: CanonicalCapabilityRef): string {
  if (ref.kind === 'mcp') {
    return `mcp:${escapeKeySegment(ref.server ?? '')}:${escapeKeySegment(ref.tool ?? ref.id)}`
  }
  return `${ref.kind}:${escapeKeySegment(ref.source ?? 'unknown')}:${escapeKeySegment(ref.packageId ?? '')}:${escapeKeySegment(ref.id)}`
}

export function buildDiscoveryDeliveryDedupKey(
  canonicalKey: string,
  context: Pick<DiscoveryContext, 'role' | 'mode'>,
  evidenceState: 'verified' | 'pending' = 'verified'
): string {
  return `${canonicalKey}|stage:${context.role}:${context.mode}|ev:${evidenceState}`
}

function joinSortedLower(items: readonly string[] | undefined, stripDot = false): string {
  if (!items || items.length === 0) return ''
  if (items.length === 1) {
    const one = items[0]!.toLowerCase()
    return stripDot ? one.replace(/^\./, '') : one
  }
  return [...items]
    .map((item) => {
      const lower = item.toLowerCase()
      return stripDot ? lower.replace(/^\./, '') : lower
    })
    .sort()
    .join(',')
}

export function buildDiscoveryContextKey(ctx: DiscoveryContext): string {
  const forbidden = joinSortedLower(ctx.forbiddenIds)
  const preferred = joinSortedLower(ctx.preferredIds)
  const required = ctx.requiredRefs?.length
    ? [...ctx.requiredRefs]
        .map((ref) => canonicalCapabilityKey(ref))
        .sort()
        .join(',')
    : ''
  const registered = ctx.registeredTools
    ? [...ctx.registeredTools]
        .map((t) => t.trim())
        .sort()
        .join(',')
    : '*'
  const inputExts = joinSortedLower(ctx.inputExtensions, true)
  const workspaceExts = joinSortedLower(ctx.workspaceFileExtensions, true)
  const normalizedGoal = ctx.taskGoal.trim().replace(/\s+/gu, ' ').toLowerCase()
  const platformPart = ctx.platform === 'win32' && ctx.wslAvailable ? 'win32+wsl2' : ctx.platform
  const egressPart = ctx.egressAuthorized ? 'egress1' : 'egress0'
  return `${escapeKeySegment(ctx.projectId)}|${ctx.role}|${ctx.mode}|${ctx.executionHost}|${platformPart}|${egressPart}|${escapeKeySegment(ctx.catalogGeneration)}|${ctx.permissionVersion}|${escapeKeySegment(ctx.envFingerprint)}|${escapeKeySegment(ctx.inputContractDigest ?? '')}|${escapeKeySegment(forbidden)}|${escapeKeySegment(preferred)}|${escapeKeySegment(required)}|${escapeKeySegment(registered)}|${escapeKeySegment(inputExts)}|${escapeKeySegment(workspaceExts)}|${escapeKeySegment(normalizedGoal)}`
}

function preparedMatchesForbiddenSet(
  forbiddenCandidates: readonly string[],
  forbidden: ReadonlySet<string>
): boolean {
  if (forbidden.size === 0) return false
  for (let i = 0; i < forbiddenCandidates.length; i += 1) {
    if (forbidden.has(forbiddenCandidates[i]!)) return true
  }
  return false
}

function entryMatchesForbiddenSet(
  entry: CatalogCapabilityEntry,
  forbidden: ReadonlySet<string>,
  prepared?: PreparedDiscoveryEntry
): boolean {
  if (forbidden.size === 0) return false
  if (prepared) return preparedMatchesForbiddenSet(prepared.forbiddenCandidates, forbidden)
  const idLower = entry.ref.id.toLowerCase()
  const leaf = idLower.split('/').pop()
  if (forbidden.has(idLower) || forbidden.has(canonicalCapabilityKey(entry.ref).toLowerCase())) {
    return true
  }
  if (leaf && leaf.length >= 2 && forbidden.has(leaf)) return true
  for (const field of [entry.ref.packageId, entry.ref.server, entry.ref.tool]) {
    if (field && forbidden.has(field.toLowerCase())) return true
  }
  if (entry.ref.server && entry.ref.tool) {
    if (forbidden.has(`${entry.ref.server}/${entry.ref.tool}`.toLowerCase())) return true
    if (forbidden.has(`mcp__${entry.ref.server}__${entry.ref.tool}`.toLowerCase())) return true
  }
  return false
}

interface PreparedContextSets {
  readonly forbiddenSet: ReadonlySet<string>
  readonly normalizedInputExts: readonly string[]
  readonly registeredToolsSet: ReadonlySet<string> | undefined
  readonly isStrictReadOnlyRole: boolean
  readonly blockWin32LocalWrappers: boolean
  readonly effectivePlatform: NodeJS.Platform
  readonly isSshHost: boolean
  readonly egressAuthorized: boolean
  readonly canUseFastAvail: boolean
}

function buildPreparedContextSets(ctx: DiscoveryContext): PreparedContextSets {
  const winWslReady = ctx.platform === 'win32' && ctx.wslAvailable === true
  const forbiddenSet = ctx.forbiddenIds?.length
    ? new Set(ctx.forbiddenIds.map((id) => id.toLowerCase()))
    : EMPTY_STRING_SET
  const normalizedInputExts = ctx.inputExtensions?.length
    ? ctx.inputExtensions.map((ext) => ext.toLowerCase().replace(/^\./, '')).filter(Boolean)
    : []
  const isStrictReadOnlyRole = ctx.role === 'PlanInspect' || ctx.role === 'ScientificAudit'
  const blockWin32LocalWrappers =
    ctx.platform === 'win32' && ctx.executionHost === 'local' && !winWslReady
  const isSshHost = ctx.executionHost === 'ssh'
  return {
    forbiddenSet,
    normalizedInputExts,
    registeredToolsSet: ctx.registeredTools ? new Set(ctx.registeredTools) : undefined,
    isStrictReadOnlyRole,
    blockWin32LocalWrappers,
    effectivePlatform: isSshHost || winWslReady ? 'linux' : ctx.platform,
    isSshHost,
    egressAuthorized: ctx.egressAuthorized === true,
    canUseFastAvail:
      forbiddenSet.size === 0 &&
      normalizedInputExts.length === 0 &&
      !isStrictReadOnlyRole &&
      !blockWin32LocalWrappers &&
      !isSshHost
  }
}

function checkSshLocality(
  locality: ExecutionLocality,
  egressAuthorized: boolean
): string | undefined {
  if (locality === 'desktop_host_bound') return 'host_incompatible'
  if (locality === 'desktop_remote_safe') {
    return egressAuthorized ? undefined : 'egress_not_authorized'
  }
  if (
    locality !== 'worker_local' &&
    locality !== 'target_bound' &&
    locality !== 'remote_worker_supported'
  ) {
    return 'host_incompatible'
  }
  return undefined
}

function matchesEffectivePlatform(
  platforms: readonly NodeJS.Platform[],
  effectivePlatform: NodeJS.Platform
): boolean {
  for (let i = 0; i < platforms.length; i += 1) {
    const p = platforms[i]!
    if (p === effectivePlatform || p.startsWith(`${effectivePlatform}-`)) return true
  }
  return false
}

function hasAnyInputExtensionMatch(
  normalizedInputExts: readonly string[],
  entryInputs: ReadonlySet<string>
): boolean {
  for (let i = 0; i < normalizedInputExts.length; i += 1) {
    if (entryInputs.has(normalizedInputExts[i]!)) return true
  }
  return false
}

function checkRoleAndHostGate(
  entry: CatalogCapabilityEntry,
  ctx: DiscoveryContext,
  ctxSets: PreparedContextSets
): string | undefined {
  if (entry.allowedRoles && !entry.allowedRoles.includes(ctx.role)) return 'role_not_authorized'
  if (ctxSets.isStrictReadOnlyRole) {
    const readOnlyAllowed =
      entry.ref.kind === 'wrapper' ||
      entry.ref.kind === 'inspect' ||
      (entry.ref.kind === 'skill' && entry.guidanceOnly === true)
    if (
      !entry.installed ||
      !readOnlyAllowed ||
      !buildNextActionForRole(entry, 'callable', ctx, ctxSets.registeredToolsSet)
    ) {
      return 'role_not_authorized'
    }
  }
  if (
    ctxSets.blockWin32LocalWrappers &&
    (entry.ref.kind === 'wrapper' ||
      (entry.ref.kind === 'specialist' && entry.ref.id === 'Wrapper'))
  ) {
    return 'platform_incompatible'
  }
  if (
    entry.platforms &&
    entry.platforms.length > 0 &&
    !matchesEffectivePlatform(entry.platforms, ctxSets.effectivePlatform)
  ) {
    return 'platform_incompatible'
  }
  if (ctxSets.isSshHost) {
    return checkSshLocality(entry.executionLocality, ctxSets.egressAuthorized)
  }
  return undefined
}

function resolvePreparedAvailabilityCode(
  p: PreparedDiscoveryEntry,
  ctx: DiscoveryContext,
  ctxSets: PreparedContextSets
): number {
  if (ctxSets.canUseFastAvail && p.fastUnconstrainedAvailCode >= 0) {
    return p.fastUnconstrainedAvailCode
  }
  const { entry } = p
  if (preparedMatchesForbiddenSet(p.forbiddenCandidates, ctxSets.forbiddenSet)) {
    return AVAIL_UNAVAILABLE
  }
  if (checkRoleAndHostGate(entry, ctx, ctxSets)) return AVAIL_UNAVAILABLE

  let pendingBit = entry.contractStale === true ? AVAIL_PENDING_BIT : 0
  if (ctxSets.normalizedInputExts.length > 0 && p.inputExtSet.size > 0) {
    if (!hasAnyInputExtensionMatch(ctxSets.normalizedInputExts, p.inputExtSet)) {
      return AVAIL_UNAVAILABLE
    }
  } else if (p.inputExtSet.size === 0) {
    pendingBit = AVAIL_PENDING_BIT
  }

  if (!entry.installed) return AVAIL_INSTALLABLE | pendingBit
  if (entry.ref.kind === 'mcp') {
    if (entry.connected === false) return AVAIL_UNAVAILABLE
    if (entry.active === false) return AVAIL_ACTIVATABLE | pendingBit
  }
  return AVAIL_CALLABLE | pendingBit
}

function resolveCapabilityAvailabilityInternal(
  entry: CatalogCapabilityEntry,
  ctx: DiscoveryContext,
  ctxSets: PreparedContextSets,
  prepared?: PreparedDiscoveryEntry
): {
  availability: CapabilityAvailability
  reason?: string
  contractVerificationPending?: boolean
} {
  if (entryMatchesForbiddenSet(entry, ctxSets.forbiddenSet, prepared)) {
    return { availability: 'unavailable', reason: 'forbidden_by_constraint' }
  }
  const gateReason = checkRoleAndHostGate(entry, ctx, ctxSets)
  if (gateReason) return { availability: 'unavailable', reason: gateReason }

  let contractVerificationPending = entry.contractStale === true
  const entryInputs = prepared
    ? prepared.inputExtSet
    : new Set((entry.inputs ?? []).map((i) => i.toLowerCase().replace(/^\./, '')))
  if (ctxSets.normalizedInputExts.length > 0 && entryInputs.size > 0) {
    if (!hasAnyInputExtensionMatch(ctxSets.normalizedInputExts, entryInputs)) {
      return { availability: 'unavailable', reason: 'contract_incompatible' }
    }
  } else if (entryInputs.size === 0) {
    contractVerificationPending = true
  }

  if (!entry.installed) {
    return {
      availability: 'installable',
      ...(contractVerificationPending ? { contractVerificationPending } : {})
    }
  }
  if (entry.ref.kind === 'mcp') {
    if (entry.connected === false) {
      return { availability: 'unavailable', reason: 'mcp_disconnected' }
    }
    if (entry.active === false) {
      return {
        availability: 'activatable',
        ...(contractVerificationPending ? { contractVerificationPending } : {})
      }
    }
  }
  return {
    availability: 'callable',
    ...(contractVerificationPending ? { contractVerificationPending } : {})
  }
}

export function resolveCapabilityAvailability(
  entry: CatalogCapabilityEntry,
  ctx: DiscoveryContext
): {
  availability: CapabilityAvailability
  reason?: string
  contractVerificationPending?: boolean
} {
  return resolveCapabilityAvailabilityInternal(entry, ctx, buildPreparedContextSets(ctx))
}

function matchesStructuredFieldForTerm(p: PreparedDiscoveryEntry, lowerTerm: string): boolean {
  if (isPureAsciiTerm(lowerTerm)) {
    return (
      hasAsciiAlnumBoundaryMatch(p.idLower, lowerTerm) ||
      hasAsciiAlnumBoundaryMatch(p.titleLower, lowerTerm) ||
      hasAsciiAlnumBoundaryMatch(p.aliasText, lowerTerm) ||
      hasAsciiAlnumBoundaryMatch(p.tagText, lowerTerm)
    )
  }
  return (
    p.idLower.includes(lowerTerm) ||
    p.titleLower.includes(lowerTerm) ||
    p.aliasText.includes(lowerTerm) ||
    p.tagText.includes(lowerTerm)
  )
}

function computeRequiredDiagnostics(
  preparedCatalog: PreparedDiscoveryCatalog,
  context: DiscoveryContext,
  ctxSets: PreparedContextSets
): Array<{
  ref: CanonicalCapabilityRef
  availability: CapabilityAvailability
  reason?: string
}> {
  if (!context.requiredRefs || context.requiredRefs.length === 0) return []
  const requiredDiagnostics: Array<{
    ref: CanonicalCapabilityRef
    availability: CapabilityAvailability
    reason?: string
  }> = []
  for (const req of context.requiredRefs) {
    const reqKey = canonicalCapabilityKey(req)
    const exactMatch = preparedCatalog.deduped.get(reqKey)
    if (exactMatch) {
      const avail = resolveCapabilityAvailabilityInternal(exactMatch, context, ctxSets)
      requiredDiagnostics.push({
        ref: exactMatch.ref,
        availability: avail.availability,
        ...(avail.reason ? { reason: avail.reason } : {})
      })
      continue
    }
    const partialMatches = preparedCatalog.uniqueCatalog.filter(
      (e) =>
        e.ref.kind === req.kind &&
        e.ref.id === req.id &&
        (!req.source || e.ref.source === req.source) &&
        (!req.packageId || e.ref.packageId === req.packageId) &&
        (!req.server || e.ref.server === req.server) &&
        (!req.tool || e.ref.tool === req.tool)
    )
    if (partialMatches.length === 0) {
      requiredDiagnostics.push({ ref: req, availability: 'unavailable', reason: 'not_in_catalog' })
    } else if (partialMatches.length > 1) {
      requiredDiagnostics.push({
        ref: req,
        availability: 'unavailable',
        reason: 'ambiguous_capability_ref'
      })
    } else {
      const match = partialMatches[0]!
      const avail = resolveCapabilityAvailabilityInternal(match, context, ctxSets)
      requiredDiagnostics.push({
        ref: match.ref,
        availability: avail.availability,
        ...(avail.reason ? { reason: avail.reason } : {})
      })
    }
  }
  return requiredDiagnostics
}

function scoreTouchedCandidates(params: {
  acc: ReusableTaatScratch
  entries: readonly PreparedDiscoveryEntry[]
  context: DiscoveryContext
  ctxSets: PreparedContextSets
  inlineProhibitedIds: ReadonlySet<string>
  wrapperStageSignals: L1WrapperStageSignals
  hasWorkspaceBonus: boolean
  rawWorkspaceExts: readonly string[] | undefined
  queryUnitCount: number
  preferredSet: ReadonlySet<string>
  alreadyRecommendedKeys: ReadonlySet<string> | undefined
}): number {
  const {
    acc,
    entries,
    context,
    ctxSets,
    inlineProhibitedIds,
    wrapperStageSignals,
    hasWorkspaceBonus,
    rawWorkspaceExts,
    queryUnitCount,
    preferredSet,
    alreadyRecommendedKeys
  } = params
  const stageScratch: MutableWrapperStageScore = {
    exclude: false,
    delta: 0,
    matchedHint: undefined
  }
  const workspaceFallbackMatchedBy: string[] = []
  let scoredCount = 0

  for (let t = 0; t < acc.touchedDocs.length; t += 1) {
    const docIdx = acc.touchedDocs[t]!
    const p = entries[docIdx]!
    if (!p.hasValidWrapperKind) continue
    if (alreadyRecommendedKeys?.has(p.canonicalKey)) continue
    if (preparedMatchesForbiddenSet(p.forbiddenCandidates, inlineProhibitedIds)) continue

    scorePreparedWrapperStageInto(p.wrapperStageMeta, wrapperStageSignals, stageScratch)
    if (stageScratch.exclude) continue

    let matchScore = acc.scoreBuf[docIdx]!
    let workspaceExtBonus = 0
    if (hasWorkspaceBonus) {
      if (rawWorkspaceExts) {
        workspaceFallbackMatchedBy.length = 0
        workspaceExtBonus = scoreWorkspaceExtensionBonus({
          workspaceExts: rawWorkspaceExts,
          entryInputs: p.inputExtSet,
          matchScore,
          inlineProhibitedIds,
          idLower: p.idLower,
          titleLower: p.titleLower,
          aliasText: p.aliasText,
          summaryLower: p.summaryLower,
          tagText: p.tagText,
          matchedBy: workspaceFallbackMatchedBy
        })
      } else {
        const nonGen = acc.wsNonGenericBonusBuf[docIdx]!
        const gen = matchScore > 0 ? acc.wsGenericBonusBuf[docIdx]! : 0
        workspaceExtBonus = nonGen >= gen ? nonGen : gen
      }
      matchScore += workspaceExtBonus
    }

    matchScore += stageScratch.delta
    if (matchScore < 6) continue

    if (
      queryUnitCount >= 3 &&
      acc.bm25HitCountBuf[docIdx] === 1 &&
      acc.exactIdMatchedBuf[docIdx] === 0 &&
      acc.exactAliasesBuf[docIdx] === undefined &&
      !stageScratch.matchedHint &&
      workspaceExtBonus === 0 &&
      !matchesStructuredFieldForTerm(p, acc.firstBm25TermBuf[docIdx]!.toLowerCase())
    ) {
      continue
    }

    const availCode = resolvePreparedAvailabilityCode(p, context, ctxSets)
    if (availCode === AVAIL_UNAVAILABLE) continue

    if (alreadyRecommendedKeys) {
      const evidenceState = (availCode & AVAIL_PENDING_BIT) !== 0 ? 'pending' : 'verified'
      if (
        alreadyRecommendedKeys.has(
          buildDiscoveryDeliveryDedupKey(p.canonicalKey, context, evidenceState)
        )
      ) {
        continue
      }
    }

    const prefBonus = preferredSet.size > 0 && preferredSet.has(p.idLower) ? 15 : 0
    const availBonus = AVAIL_CODE_BONUS[availCode & AVAIL_MASK]!
    acc.finalScoreBuf[docIdx] = Math.round(
      matchScore + prefBonus + availBonus + p.staticPrepPenalty
    )
    acc.availCodeBuf[docIdx] = availCode
    acc.sortedDocIdxsBuf[scoredCount] = docIdx
    scoredCount += 1
  }
  return scoredCount
}

function prepareActiveQueryTerms(params: {
  directTokens: readonly string[]
  compoundSegments: ReadonlyMap<string, readonly string[]>
  matchedSynonymGroups: readonly (readonly string[])[]
  inlineProhibitedIds: ReadonlySet<string>
  preparedCatalog: PreparedDiscoveryCatalog
}): {
  queryUnitCount: number
  activeCompoundTokens: readonly string[]
  activeDirectTokens: readonly string[]
  activeSynonymGroups: readonly (readonly string[])[]
} {
  const {
    directTokens,
    compoundSegments,
    matchedSynonymGroups,
    inlineProhibitedIds,
    preparedCatalog
  } = params
  const filteredDirectTokens =
    inlineProhibitedIds.size === 0
      ? directTokens
      : directTokens.filter((tok) => !inlineProhibitedIds.has(tok.toLowerCase()))
  const directTokenSet = new Set(filteredDirectTokens)
  const compoundSubsegmentSet = new Set<string>()
  for (const segs of compoundSegments.values()) {
    for (const seg of segs) compoundSubsegmentSet.add(seg)
  }
  const queryUnitCount =
    filteredDirectTokens.filter((tok) => !compoundSubsegmentSet.has(tok)).length +
    matchedSynonymGroups.length
  const { bm25Index } = preparedCatalog
  const activeCompoundTokens = filteredDirectTokens.filter(
    (tok) => compoundSegments.has(tok) && bm25Index.postings.has(tok)
  )
  const activeDirectTokens = filteredDirectTokens.filter(
    (tok) => !compoundSegments.has(tok) && bm25Index.postings.has(tok)
  )
  const activeSynonymGroups = matchedSynonymGroups
    .map((group) =>
      group.filter(
        (tok) =>
          tok.length >= 2 &&
          !directTokenSet.has(tok) &&
          !inlineProhibitedIds.has(tok.toLowerCase()) &&
          bm25Index.postings.has(tok)
      )
    )
    .filter((group) => group.length > 0)
  return { queryUnitCount, activeCompoundTokens, activeDirectTokens, activeSynonymGroups }
}

/**
 * Discovers, filters, ranks, and budgets task-scoped capability candidates from
 * the complete authorized catalog snapshot (§4.2 & §4.3).
 */
export function discoverTaskCapabilities(options: {
  readonly catalog: readonly CatalogCapabilityEntry[]
  readonly context: DiscoveryContext
  readonly mode?: 'shadow' | 'inject'
  readonly maxCandidates?: number
  readonly maxCharsBudget?: number
  readonly alreadyRecommendedKeys?: ReadonlySet<string>
  /** Skip the conceptual-chat discussion filter (for passive tool signals like read docs / env requests). */
  readonly skipDiscussionFilter?: boolean
}): DiscoveryDeliveryRecord {
  const {
    catalog,
    context,
    mode = 'inject',
    maxCandidates = 3,
    maxCharsBudget = 1200,
    skipDiscussionFilter = false
  } = options
  const contextKey = buildDiscoveryContextKey(context)
  const preparedCatalog = getPreparedDiscoveryCatalog(catalog, canonicalCapabilityKey)
  const ctxSets = buildPreparedContextSets(context)
  const requiredDiagnostics = computeRequiredDiagnostics(preparedCatalog, context, ctxSets)
  const emptyRecord = (): DiscoveryDeliveryRecord => ({
    contextKey,
    catalogGeneration: context.catalogGeneration,
    mode,
    retrieved: [],
    delivered: [],
    truncatedByBudget: [],
    requiredDiagnostics
  })

  if (!skipDiscussionFilter && isPureDiscussionPrompt(context.taskGoal)) return emptyRecord()

  const {
    directTokens,
    compoundSegments,
    matchedSynonymGroups,
    prohibitedIds: inlineProhibitedIds,
    strippedPrompt
  } = extractQuerySignals(context.taskGoal)
  const workspaceSpecs: readonly WorkspaceExtSpec[] = buildWorkspaceExtSpecs(
    context.workspaceFileExtensions
  )
  if (
    directTokens.length === 0 &&
    matchedSynonymGroups.length === 0 &&
    workspaceSpecs.length === 0
  ) {
    return emptyRecord()
  }

  const strippedTaskGoalLower = strippedPrompt.toLowerCase()
  const preferredSet = context.preferredIds?.length
    ? new Set(context.preferredIds.map((id) => id.toLowerCase()))
    : EMPTY_STRING_SET
  const { queryUnitCount, activeCompoundTokens, activeDirectTokens, activeSynonymGroups } =
    prepareActiveQueryTerms({
      directTokens,
      compoundSegments,
      matchedSynonymGroups,
      inlineProhibitedIds,
      preparedCatalog
    })

  const typedWrapperStageEnabled =
    typeof process === 'undefined' || process.env?.PHI_TYPED_WRAPPER_SEARCH !== '0'
  const wrapperStageSignals = typedWrapperStageEnabled
    ? analyzeL1WrapperStageSignals(
        context.taskGoal,
        preparedCatalog.knownWrapperFamilies,
        strippedPrompt
      )
    : analyzeL1WrapperStageSignals('', EMPTY_STRING_SET)

  const isChitchat = PURE_CHITCHAT_RE.test(context.taskGoal)
  const rawWorkspaceExts =
    workspaceSpecs.length > 0 && hasProhibitedWorkspaceSignal(inlineProhibitedIds)
      ? workspaceSpecs.map((s) => s.ext)
      : undefined
  const { entries } = preparedCatalog
  const acc = acquireScratch(entries.length)

  accumulateExactMentions(
    acc,
    preparedCatalog,
    directTokens,
    strippedTaskGoalLower,
    inlineProhibitedIds
  )
  accumulateBm25Postings({
    acc,
    preparedCatalog,
    activeCompoundTokens,
    activeDirectTokens,
    activeSynonymGroups,
    compoundSegments
  })
  seedStageCandidateDocs(acc, preparedCatalog, wrapperStageSignals)
  if (workspaceSpecs.length > 0 && !isChitchat) {
    accumulateWorkspaceExtensionPostings(
      acc,
      preparedCatalog,
      workspaceSpecs,
      rawWorkspaceExts === undefined
    )
  }

  const scoredCount = scoreTouchedCandidates({
    acc,
    entries,
    context,
    ctxSets,
    inlineProhibitedIds,
    wrapperStageSignals,
    hasWorkspaceBonus: workspaceSpecs.length > 0 && !isChitchat,
    rawWorkspaceExts,
    queryUnitCount,
    preferredSet,
    alreadyRecommendedKeys: options.alreadyRecommendedKeys
  })

  sortScoredDocIdxs(acc, entries, scoredCount)

  const retrieved = new Array<{ canonicalKey: string; rank: number; score: number }>(scoredCount)
  for (let idx = 0; idx < scoredCount; idx += 1) {
    const docIdx = acc.sortedDocIdxsBuf[idx]!
    retrieved[idx] = {
      canonicalKey: entries[docIdx]!.canonicalKey,
      rank: idx + 1,
      score: acc.finalScoreBuf[docIdx]!
    }
  }

  const isReadOnlyRole =
    context.mode === 'plan_review' ||
    context.role === 'PlanInspect' ||
    context.role === 'PlanReview' ||
    context.role === 'ScientificAudit'

  const { delivered, truncatedByBudget, injectedBlock } = budgetAndFormatCandidates({
    sortedDocIdxs: acc.sortedDocIdxsBuf,
    scoredCount,
    finalScoreBuf: acc.finalScoreBuf,
    availCodeBuf: acc.availCodeBuf,
    entries,
    cap: Math.max(0, Math.min(5, maxCandidates)),
    maxCharsBudget,
    context,
    registeredToolsSet: ctxSets.registeredToolsSet,
    isReadOnlyRole,
    mode,
    qctx: {
      preparedCatalog,
      strippedTaskGoalLower,
      inlineProhibitedIds,
      activeCompoundTokens,
      activeDirectTokens,
      activeSynonymGroups,
      compoundSegments,
      workspaceSpecs,
      rawWorkspaceExts,
      isChitchat,
      wrapperStageSignals
    }
  })

  return {
    contextKey,
    catalogGeneration: context.catalogGeneration,
    mode,
    retrieved,
    delivered,
    truncatedByBudget,
    requiredDiagnostics,
    ...(injectedBlock ? { injectedBlock } : {})
  }
}
