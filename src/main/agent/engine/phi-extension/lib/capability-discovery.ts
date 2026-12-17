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
  ASCII_STOPWORDS,
  GENERIC_TABULAR_EXTENSIONS,
  WORKSPACE_EXTENSION_SIGNALS,
  sanitizeCapabilityMetadataText,
  sanitizeJsonStrings,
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
  escapeRegExp,
  expandQueryTokens,
  extractProhibitedTargets,
  extractQuerySignals,
  isPureAsciiTerm,
  isPureDiscussionPrompt,
  textMatchesToken
} from './capability-discovery-query'
import {
  bm25TermScore,
  buildCatalogBm25Index,
  getPreparedCatalog,
  selectBm25CandidateDocIdxs
} from './capability-bm25'
import { codePointLength } from './capability-text-utils'
import {
  analyzeL1WrapperStageSignals,
  collectKnownL1WrapperFamilies,
  deriveEntryWrapperMeta,
  scoreL1WrapperStageDisambiguation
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

function escapeKeySegment(value: string): string {
  return value.replace(/%/gu, '%25').replace(/:/gu, '%3A').replace(/\|/gu, '%7C')
}

export function canonicalCapabilityKey(ref: CanonicalCapabilityRef): string {
  if (ref.kind === 'mcp') {
    return `mcp:${escapeKeySegment(ref.server ?? '')}:${escapeKeySegment(ref.tool ?? ref.id)}`
  }
  return `${ref.kind}:${escapeKeySegment(ref.source ?? 'unknown')}:${escapeKeySegment(ref.packageId ?? '')}:${escapeKeySegment(ref.id)}`
}

/**
 * Composite delivery deduplication key (§6.2):
 * canonical candidate + delivery stage (role/mode) + evidence verification state.
 */
export function buildDiscoveryDeliveryDedupKey(
  canonicalKey: string,
  context: Pick<DiscoveryContext, 'role' | 'mode'>,
  evidenceState: 'verified' | 'pending' = 'verified'
): string {
  return `${canonicalKey}|stage:${context.role}:${context.mode}|ev:${evidenceState}`
}

export function buildDiscoveryContextKey(ctx: DiscoveryContext): string {
  const forbidden = [...(ctx.forbiddenIds ?? [])]
    .map((id) => id.toLowerCase())
    .sort()
    .join(',')
  const preferred = [...(ctx.preferredIds ?? [])]
    .map((id) => id.toLowerCase())
    .sort()
    .join(',')
  const required = [...(ctx.requiredRefs ?? [])]
    .map((ref) => canonicalCapabilityKey(ref))
    .sort()
    .join(',')
  const registered = ctx.registeredTools
    ? [...ctx.registeredTools]
        .map((t) => t.trim())
        .sort()
        .join(',')
    : '*'
  const inputExts = [...(ctx.inputExtensions ?? [])]
    .map((ext) => ext.toLowerCase().replace(/^\./, ''))
    .sort()
    .join(',')
  const workspaceExts = [...(ctx.workspaceFileExtensions ?? [])]
    .map((ext) => ext.toLowerCase().replace(/^\./, ''))
    .sort()
    .join(',')
  const normalizedGoal = ctx.taskGoal.trim().replace(/\s+/gu, ' ').toLowerCase()
  return [
    escapeKeySegment(ctx.projectId),
    ctx.role,
    ctx.mode,
    ctx.executionHost,
    ctx.platform === 'win32' && ctx.wslAvailable ? 'win32+wsl2' : ctx.platform,
    ctx.egressAuthorized ? 'egress1' : 'egress0',
    escapeKeySegment(ctx.catalogGeneration),
    String(ctx.permissionVersion),
    escapeKeySegment(ctx.envFingerprint),
    escapeKeySegment(ctx.inputContractDigest ?? ''),
    escapeKeySegment(forbidden),
    escapeKeySegment(preferred),
    escapeKeySegment(required),
    escapeKeySegment(registered),
    escapeKeySegment(inputExts),
    escapeKeySegment(workspaceExts),
    escapeKeySegment(normalizedGoal)
  ].join('|')
}

function entryMatchesForbiddenSet(
  entry: CatalogCapabilityEntry,
  forbidden: ReadonlySet<string>
): boolean {
  if (forbidden.size === 0) return false
  const idLower = entry.ref.id.toLowerCase()
  if (forbidden.has(idLower)) return true
  if (forbidden.has(canonicalCapabilityKey(entry.ref).toLowerCase())) return true
  const leaf = idLower.split('/').pop()
  if (leaf && leaf.length >= 2 && forbidden.has(leaf)) return true
  if (entry.ref.packageId && forbidden.has(entry.ref.packageId.toLowerCase())) return true
  if (entry.ref.server && forbidden.has(entry.ref.server.toLowerCase())) return true
  if (entry.ref.tool && forbidden.has(entry.ref.tool.toLowerCase())) return true
  if (entry.ref.server && entry.ref.tool) {
    const pair = `${entry.ref.server}/${entry.ref.tool}`.toLowerCase()
    const wire = `mcp__${entry.ref.server}__${entry.ref.tool}`.toLowerCase()
    if (forbidden.has(pair) || forbidden.has(wire)) return true
  }
  return false
}

export function resolveCapabilityAvailability(
  entry: CatalogCapabilityEntry,
  ctx: DiscoveryContext
): {
  availability: CapabilityAvailability
  reason?: string
  contractVerificationPending?: boolean
} {
  const forbidden = new Set((ctx.forbiddenIds ?? []).map((id) => id.toLowerCase()))
  if (entryMatchesForbiddenSet(entry, forbidden)) {
    return { availability: 'unavailable', reason: 'forbidden_by_constraint' }
  }

  if (entry.allowedRoles && !entry.allowedRoles.includes(ctx.role)) {
    return { availability: 'unavailable', reason: 'role_not_authorized' }
  }

  // Read-only inspect / scientific audit roles never receive MCP, specialists,
  // executable skills, or installable capabilities (§2.1)
  if (ctx.role === 'PlanInspect' || ctx.role === 'ScientificAudit') {
    const readOnlyAllowedKind =
      entry.ref.kind === 'wrapper' ||
      entry.ref.kind === 'inspect' ||
      (entry.ref.kind === 'skill' && entry.guidanceOnly === true)
    if (!entry.installed || !readOnlyAllowedKind) {
      return { availability: 'unavailable', reason: 'role_not_authorized' }
    }
    if (!buildNextActionForRole(entry, 'callable', ctx)) {
      return { availability: 'unavailable', reason: 'role_not_authorized' }
    }
  }

  // Native Windows without WSL2 does not support Nextflow-based Wrappers/Workflows.
  const winWslReady = ctx.platform === 'win32' && ctx.wslAvailable === true
  if (
    (entry.ref.kind === 'wrapper' ||
      (entry.ref.kind === 'specialist' && entry.ref.id === 'Wrapper')) &&
    ctx.platform === 'win32' &&
    ctx.executionHost === 'local' &&
    !winWslReady
  ) {
    return { availability: 'unavailable', reason: 'platform_incompatible' }
  }

  if (entry.platforms && entry.platforms.length > 0) {
    const effectivePlatform = ctx.executionHost === 'ssh' || winWslReady ? 'linux' : ctx.platform
    const matchesPlatform = entry.platforms.some(
      (p) => p === effectivePlatform || p.startsWith(`${effectivePlatform}-`)
    )
    if (!matchesPlatform) {
      return { availability: 'unavailable', reason: 'platform_incompatible' }
    }
  }

  if (ctx.executionHost === 'ssh') {
    if (entry.executionLocality === 'desktop_host_bound') {
      return { availability: 'unavailable', reason: 'host_incompatible' }
    }
    if (entry.executionLocality === 'desktop_remote_safe') {
      if (ctx.egressAuthorized !== true) {
        return { availability: 'unavailable', reason: 'egress_not_authorized' }
      }
    } else if (
      entry.executionLocality !== 'worker_local' &&
      entry.executionLocality !== 'target_bound' &&
      entry.executionLocality !== 'remote_worker_supported'
    ) {
      // Fail closed on unknown execution locality on SSH.
      return { availability: 'unavailable', reason: 'host_incompatible' }
    }
  }

  // Contract check in read-only proposal / pre-call discovery
  let contractVerificationPending = entry.contractStale === true
  if (
    ctx.inputExtensions &&
    ctx.inputExtensions.length > 0 &&
    entry.inputs &&
    entry.inputs.length > 0
  ) {
    const entryInputs = new Set(entry.inputs.map((i) => i.toLowerCase().replace(/^\./, '')))
    const hasMatch = ctx.inputExtensions.some((ext) =>
      entryInputs.has(ext.toLowerCase().replace(/^\./, ''))
    )
    if (!hasMatch) {
      return { availability: 'unavailable', reason: 'contract_incompatible' }
    }
  } else if (!entry.inputs || entry.inputs.length === 0) {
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
  ctx: DiscoveryContext
): CandidateNextAction | undefined {
  if (!action) return undefined
  if (!ctx.registeredTools) return action
  const registered = new Set(ctx.registeredTools)
  if (registered.has(action.tool)) return action
  if (registered.has('capability_search')) {
    return capabilitySearchAction(entry)
  }
  return undefined
}

function buildNextActionForRole(
  entry: CatalogCapabilityEntry,
  availability: CapabilityAvailability,
  ctx: DiscoveryContext
): CandidateNextAction | undefined {
  let action: CandidateNextAction | undefined

  // Read-only proposal / inspection / scientific audit never activates, installs, or submits compute (§4.3)
  if (
    ctx.mode === 'plan_review' ||
    ctx.role === 'PlanInspect' ||
    ctx.role === 'PlanReview' ||
    ctx.role === 'ScientificAudit'
  ) {
    if (entry.ref.kind === 'wrapper' && availability !== 'installable') {
      action = {
        tool: 'wrapper_inspect',
        requiredParameters: ['id'],
        example: { id: entry.ref.id }
      }
    } else if (entry.ref.kind === 'skill' && entry.guidanceOnly && availability !== 'installable') {
      action = {
        tool: 'read',
        requiredParameters: ['path'],
        example: { path: `skill://${entry.ref.id}` }
      }
    } else {
      action = capabilitySearchAction(entry)
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (availability === 'installable') {
    const installableType =
      entry.ref.kind === 'wrapper' ||
      entry.ref.kind === 'skill' ||
      entry.ref.kind === 'mcp' ||
      entry.ref.kind === 'plugin'
        ? entry.ref.kind
        : undefined
    if (entry.ref.source === 'official_package' && installableType) {
      action = {
        tool: 'capability_install',
        requiredParameters: ['candidateId', 'reason'],
        example: {
          candidateId: `official:${installableType}:${entry.ref.packageId ?? entry.ref.id}`,
          reason: `Install official ${installableType} ${entry.ref.id} for this task`
        }
      }
    } else {
      action = capabilitySearchAction(entry)
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (availability === 'activatable' && entry.ref.kind === 'mcp') {
    action = {
      tool: 'capability_activate',
      requiredParameters: ['servers'],
      example: { servers: [entry.ref.server ?? entry.ref.id] }
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (entry.ref.kind === 'wrapper') {
    if (ctx.role === 'main') {
      action = {
        tool: 'Wrapper',
        requiredParameters: ['task'],
        example: { task: `Run wrapper ${entry.ref.id}` }
      }
    } else {
      action = {
        tool: 'wrapper_inspect',
        requiredParameters: ['id'],
        example: { id: entry.ref.id }
      }
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (entry.ref.kind === 'skill') {
    if (entry.guidanceOnly) {
      action = {
        tool: 'read',
        requiredParameters: ['path'],
        example: { path: `skill://${entry.ref.id}` }
      }
    } else {
      action = {
        tool: 'skill_run',
        requiredParameters: ['skill', 'script'],
        example: { skill: entry.ref.id }
      }
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (entry.ref.kind === 'specialist') {
    if (ctx.role === 'main') {
      action = {
        tool: entry.ref.id,
        requiredParameters: ['task'],
        example: { task: `Delegate task to ${entry.ref.id}` }
      }
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (entry.ref.kind === 'mcp') {
    action = {
      tool: entry.ref.id,
      requiredParameters: []
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (entry.ref.kind === 'plugin') {
    action = capabilitySearchAction(entry)
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  return undefined
}

const AVAILABILITY_RANK_BONUS: Readonly<Record<CapabilityAvailability, number>> = {
  callable: 20,
  activatable: 10,
  installable: 2,
  unavailable: -1000
}

const PREP_COST_PENALTY: Readonly<Record<'none' | 'low' | 'medium' | 'high', number>> = {
  none: 0,
  low: -2,
  medium: -6,
  high: -12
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
  /** Canonical keys already recommended in this step/run (at-most-once guard). */
  readonly alreadyRecommendedKeys?: ReadonlySet<string>
}): DiscoveryDeliveryRecord {
  const { catalog, context, mode = 'inject', maxCandidates = 3, maxCharsBudget = 1200 } = options
  const contextKey = buildDiscoveryContextKey(context)
  // Deduplicate strictly by full canonical key (NEVER merge same-name different-source!)
  // Done before requiredDiagnostics so identical duplicate catalog entries never trigger
  // spurious `ambiguous_capability_ref`.
  const { deduped, uniqueCatalog, canonicalKeys } = getPreparedCatalog(
    catalog,
    canonicalCapabilityKey
  )

  // Always compute required diagnostics independently of recommendation quota (§4.2)
  const requiredDiagnostics: Array<{
    ref: CanonicalCapabilityRef
    availability: CapabilityAvailability
    reason?: string
  }> = []
  for (const req of context.requiredRefs ?? []) {
    const reqKey = canonicalCapabilityKey(req)
    const exactMatch = deduped.get(reqKey)
    if (exactMatch) {
      const avail = resolveCapabilityAvailability(exactMatch, context)
      requiredDiagnostics.push({
        ref: exactMatch.ref,
        availability: avail.availability,
        ...(avail.reason ? { reason: avail.reason } : {})
      })
      continue
    }
    const partialMatches = uniqueCatalog.filter(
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
      const avail = resolveCapabilityAvailability(match, context)
      requiredDiagnostics.push({
        ref: match.ref,
        availability: avail.availability,
        ...(avail.reason ? { reason: avail.reason } : {})
      })
    }
  }

  if (isPureDiscussionPrompt(context.taskGoal)) {
    return {
      contextKey,
      catalogGeneration: context.catalogGeneration,
      mode,
      retrieved: [],
      delivered: [],
      truncatedByBudget: [],
      requiredDiagnostics
    }
  }

  const { directTokens, compoundSegments, matchedSynonymGroups } = extractQuerySignals(
    context.taskGoal
  )
  const workspaceExts = (context.workspaceFileExtensions ?? [])
    .map((ext) => ext.toLowerCase().replace(/^\./, ''))
    .filter(Boolean)
  if (
    directTokens.length === 0 &&
    matchedSynonymGroups.length === 0 &&
    workspaceExts.length === 0
  ) {
    return {
      contextKey,
      catalogGeneration: context.catalogGeneration,
      mode,
      retrieved: [],
      delivered: [],
      truncatedByBudget: [],
      requiredDiagnostics
    }
  }

  const { prohibitedIds: inlineProhibitedIds, strippedPrompt } = extractProhibitedTargets(
    context.taskGoal
  )
  const strippedTaskGoalLower = strippedPrompt.toLowerCase()
  const filteredDirectTokens = directTokens.filter(
    (tok) => !inlineProhibitedIds.has(tok.toLowerCase())
  )
  const directTokenSet = new Set(filteredDirectTokens)
  const preferredSet = new Set((context.preferredIds ?? []).map((id) => id.toLowerCase()))
  const bm25Index = buildCatalogBm25Index(uniqueCatalog, catalog)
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
  const scored: Array<Omit<TaskCapabilityCandidate, 'rank'>> = []
  const hasNonTabularWorkspaceExt = workspaceExts.some(
    (ext) =>
      !GENERIC_TABULAR_EXTENSIONS.has(ext) &&
      !GENERIC_TABULAR_EXTENSIONS.has(ext.endsWith('.gz') ? ext.slice(0, -3) : ext)
  )
  const typedWrapperStageEnabled =
    typeof process === 'undefined' || process.env?.PHI_TYPED_WRAPPER_SEARCH !== '0'
  const knownWrapperFamilies = typedWrapperStageEnabled
    ? collectKnownL1WrapperFamilies(uniqueCatalog)
    : new Set<string>()
  const wrapperStageSignals = typedWrapperStageEnabled
    ? analyzeL1WrapperStageSignals(context.taskGoal, knownWrapperFamilies, strippedPrompt)
    : analyzeL1WrapperStageSignals('', knownWrapperFamilies)
  const effectiveBm25Tokens = wrapperStageSignals.typoFamily
    ? [...filteredDirectTokens, wrapperStageSignals.typoFamily]
    : filteredDirectTokens
  const baseDocIdxs: Iterable<number> =
    hasNonTabularWorkspaceExt || preferredSet.size > 0 || uniqueCatalog.length <= 64
      ? uniqueCatalog.keys()
      : selectBm25CandidateDocIdxs(bm25Index, effectiveBm25Tokens, matchedSynonymGroups)
  const candidateDocIdxSet = new Set<number>(baseDocIdxs)
  if (
    wrapperStageSignals.wantsBamStatsBundle ||
    (wrapperStageSignals.wantsTrim && wrapperStageSignals.wantsFastqc) ||
    wrapperStageSignals.asksSingleCellUpstream
  ) {
    for (let idx = 0; idx < uniqueCatalog.length; idx += 1) {
      const e = uniqueCatalog[idx]!
      if (e.ref.kind !== 'wrapper') continue
      const k = deriveEntryWrapperMeta(e).wrapperKind
      if (k === 'subworkflow' || k === 'workflow') candidateDocIdxSet.add(idx)
    }
  }

  for (const docIdx of candidateDocIdxSet) {
    const entry = uniqueCatalog[docIdx]!
    if (
      entry.ref.kind === 'wrapper' &&
      !entry.wrapperKind &&
      !deriveEntryWrapperMeta(entry).wrapperKind
    ) {
      continue
    }
    const canonicalKey = canonicalKeys[docIdx]!
    if (options.alreadyRecommendedKeys?.has(canonicalKey)) continue
    if (entryMatchesForbiddenSet(entry, inlineProhibitedIds)) continue
    const stageCheck = scoreL1WrapperStageDisambiguation(entry, wrapperStageSignals)
    if (stageCheck.exclude) continue
    const avail = resolveCapabilityAvailability(entry, context)
    if (avail.availability === 'unavailable') continue
    const evidenceState = avail.contractVerificationPending ? 'pending' : 'verified'
    const deliveryDedupKey = buildDiscoveryDeliveryDedupKey(canonicalKey, context, evidenceState)
    if (options.alreadyRecommendedKeys?.has(deliveryDedupKey)) continue

    const matchedBy: string[] = []
    let matchScore = 0
    const idLower = entry.ref.id.toLowerCase()
    const titleLower = (entry.title ?? '').toLowerCase()
    const summaryLower = (entry.summary ?? '').toLowerCase()
    const aliasText = (entry.aliases ?? []).join(' ').toLowerCase()
    const tagText = (entry.tags ?? []).join(' ').toLowerCase()

    // 1. Deterministic structured exact matches (exact capability ID or declared tool/alias).
    // Broad single-word plugin IDs (e.g. `genomics` matching "10x Genomics") are scored by
    // BM25F's 3x ID field weight instead of receiving an unconditional +60 override.
    const isSpecificExactId = entry.ref.kind !== 'plugin' || /[/._-]/u.test(idLower)
    let exactIdMatched = false
    if (
      isSpecificExactId &&
      idLower.length >= 2 &&
      strippedTaskGoalLower.includes(idLower) &&
      new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(idLower)}(?:$|[^a-z0-9_-])`, 'u').test(
        strippedTaskGoalLower
      )
    ) {
      matchScore += 60
      exactIdMatched = true
      matchedBy.push(entry.ref.id)
    }

    const exactMatchedAliases = new Set<string>()
    for (const rawAlias of entry.aliases ?? []) {
      const aliasLower = rawAlias.trim().toLowerCase()
      if (aliasLower.length < 2 || inlineProhibitedIds.has(aliasLower)) continue
      if (aliasLower === idLower && exactIdMatched) continue
      const pureAscii = isPureAsciiTerm(aliasLower)
      if (pureAscii && (aliasLower.length < 3 || ASCII_STOPWORDS.has(aliasLower))) continue
      if (!strippedTaskGoalLower.includes(aliasLower)) continue
      const matchedExact = pureAscii
        ? strippedTaskGoalLower.includes(aliasLower) &&
          new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(aliasLower)}(?:$|[^a-z0-9_-])`, 'u').test(
            strippedTaskGoalLower
          )
        : true
      if (matchedExact) {
        exactMatchedAliases.add(aliasLower)
        if (!matchedBy.includes(aliasLower)) matchedBy.push(aliasLower)
      }
    }
    if (exactMatchedAliases.size > 0) {
      matchScore += 40
    }

    // 2. Corpus-adaptive BM25F scoring (IDF + field-weighted length normalization).
    const scoreToken = (tok: string): number => {
      if (tok.length < 2) return 0
      if (exactIdMatched && tok === idLower) return 0
      if (exactMatchedAliases.has(tok)) return 0
      return bm25TermScore(bm25Index, docIdx, tok)
    }

    const coveredSubsegments = new Set<string>()
    for (const tok of activeCompoundTokens) {
      const pts = scoreToken(tok)
      if (pts > 0) {
        matchScore += pts
        if (!matchedBy.includes(tok)) matchedBy.push(tok)
        for (const seg of compoundSegments.get(tok) ?? []) coveredSubsegments.add(seg)
      }
    }

    for (const tok of activeDirectTokens) {
      if (coveredSubsegments.has(tok)) continue
      const pts = scoreToken(tok)
      if (pts > 0) {
        matchScore += pts
        if (!matchedBy.includes(tok)) matchedBy.push(tok)
      }
    }

    // Score each matched synonym concept at most once (best BM25 term in the group).
    for (const group of activeSynonymGroups) {
      let bestPts = 0
      let bestTok: string | undefined
      for (const tok of group) {
        const pts = scoreToken(tok)
        if (pts > bestPts) {
          bestPts = pts
          bestTok = tok
        }
      }
      if (bestPts > 0 && bestTok) {
        matchScore += bestPts
        if (!matchedBy.includes(bestTok)) matchedBy.push(bestTok)
      }
    }

    // Weak workspace data-fingerprint recall (capped at +16 so explicit prompt tokens always dominate).
    // Generic tabular extensions (.csv/.tsv/etc.) only act as a tie-breaker (+6) when the prompt
    // already matched a capability token, preventing unrelated prompts from spamming tabular tools.
    if (workspaceExts.length > 0 && !PURE_CHITCHAT_RE.test(context.taskGoal)) {
      const entryInputs = new Set(
        (entry.inputs ?? []).map((inputExt) => inputExt.toLowerCase().replace(/^\./, ''))
      )
      let workspaceBonus = 0
      for (const ext of workspaceExts) {
        const baseExt = ext.endsWith('.gz') ? ext.slice(0, -3) : ext
        const isGenericTabular =
          GENERIC_TABULAR_EXTENSIONS.has(ext) || GENERIC_TABULAR_EXTENSIONS.has(baseExt)
        if (isGenericTabular && matchScore === 0) continue
        const label = `workspace:.${ext}`
        if (entryInputs.has(ext) || entryInputs.has(baseExt)) {
          workspaceBonus = Math.max(workspaceBonus, isGenericTabular ? 6 : 16)
          if (!matchedBy.includes(label)) matchedBy.push(label)
          continue
        }
        const derivedSignals =
          WORKSPACE_EXTENSION_SIGNALS[ext] ?? WORKSPACE_EXTENSION_SIGNALS[baseExt]
        if (!derivedSignals) continue
        let matchedSignal = false
        for (const sig of derivedSignals) {
          if (inlineProhibitedIds.has(sig)) continue
          if (
            textMatchesToken(idLower, sig) ||
            textMatchesToken(titleLower, sig) ||
            textMatchesToken(aliasText, sig)
          ) {
            workspaceBonus = Math.max(workspaceBonus, 14)
            matchedSignal = true
            break
          }
          if (textMatchesToken(summaryLower, sig) || textMatchesToken(tagText, sig)) {
            workspaceBonus = Math.max(workspaceBonus, 10)
            matchedSignal = true
          }
        }
        if (matchedSignal && !matchedBy.includes(label)) matchedBy.push(label)
      }
      matchScore += workspaceBonus
    }

    if (stageCheck.matchedHint && !matchedBy.includes(stageCheck.matchedHint)) {
      matchedBy.push(stageCheck.matchedHint)
    }
    matchScore += stageCheck.delta

    // Low-confidence filter: zero candidates is a valid result (§4.2)
    if (matchScore < 6) continue

    const prefBonus = preferredSet.has(idLower) ? 15 : 0
    const availBonus = AVAILABILITY_RANK_BONUS[avail.availability]
    const prepPenalty = PREP_COST_PENALTY[entry.preparationCost ?? 'none']
    const transferPenalty = entry.requiresRemoteDataTransfer ? -5 : 0
    const totalScore = Math.round(
      matchScore + prefBonus + availBonus + prepPenalty + transferPenalty
    )

    const nextAction = buildNextActionForRole(entry, avail.availability, context)
    const isReadOnlyRole =
      context.mode === 'plan_review' ||
      context.role === 'PlanInspect' ||
      context.role === 'PlanReview' ||
      context.role === 'ScientificAudit'
    const preparation =
      avail.availability === 'callable'
        ? 'Ready to invoke; verify input contract before compute'
        : avail.availability === 'activatable'
          ? 'Installed; activate MCP server before calling'
          : nextAction?.tool === 'capability_install'
            ? 'Not installed; call capability_install directly with the official candidateId (asks user approval) or capability_search for details'
            : isReadOnlyRole
              ? 'Not installed; inspect via capability_search and plan installation in an execution step'
              : 'Not installed; call capability_search first to obtain candidateId, then capability_install with user approval'

    const safeCapabilityRef: CanonicalCapabilityRef = {
      kind: entry.ref.kind,
      id: entry.ref.id,
      ...(entry.ref.source ? { source: entry.ref.source } : {}),
      ...(entry.ref.packageId ? { packageId: entry.ref.packageId } : {}),
      ...(entry.ref.versionConstraint ? { versionConstraint: entry.ref.versionConstraint } : {}),
      ...(entry.ref.server ? { server: entry.ref.server } : {}),
      ...(entry.ref.tool ? { tool: entry.ref.tool } : {})
    }

    const rawSummary = sanitizeCapabilityMetadataText(entry.summary || entry.title)
    const compactSummary =
      rawSummary && rawSummary.length > 120 ? `${rawSummary.slice(0, 119).trimEnd()}…` : rawSummary

    scored.push({
      capability: safeCapabilityRef,
      canonicalKey,
      ...(compactSummary ? { summary: compactSummary } : {}),
      ...((entry.wrapperKind ?? deriveEntryWrapperMeta(entry).wrapperKind)
        ? { wrapperKind: entry.wrapperKind ?? deriveEntryWrapperMeta(entry).wrapperKind }
        : {}),
      matchedBy: matchedBy.slice(0, 6),
      inputs: entry.inputs ?? [],
      outputs: entry.outputs ?? [],
      availability: avail.availability,
      ...(avail.contractVerificationPending ? { contractVerificationPending: true } : {}),
      executionLocality: entry.executionLocality,
      executionHost: context.executionHost,
      ...(nextAction ? { nextAction } : {}),
      preparation,
      ...(entry.limitations
        ? { limitations: sanitizeCapabilityMetadataText(entry.limitations) }
        : {}),
      ...(entry.acceptance ? { acceptance: sanitizeCapabilityMetadataText(entry.acceptance) } : {}),
      score: totalScore
    })
  }

  // Deterministic sort: score DESC, canonicalKey ASC
  scored.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.canonicalKey.localeCompare(b.canonicalKey, 'en')
  )

  const cap = Math.max(0, Math.min(5, maxCandidates))
  const retrieved = scored.map((item, idx) => ({
    canonicalKey: item.canonicalKey,
    rank: idx + 1,
    score: item.score
  }))

  const safeGeneration = (
    sanitizeCapabilityMetadataText(context.catalogGeneration) ?? 'default'
  ).replace(/"/gu, '')

  // Derive concise scope diff notes when 2+ competing candidates are surfaced (§5.5).
  const topWindow = scored.slice(0, cap)
  const distinctKinds = new Set(
    topWindow.map((item) =>
      item.capability.kind === 'wrapper'
        ? `wrapper:${item.wrapperKind ?? 'unknown'}`
        : item.capability.kind
    )
  )
  const deriveDiffNote = (c: TaskCapabilityCandidate): string | undefined => {
    if (topWindow.length < 2) return undefined
    const parts: string[] = []
    if (distinctKinds.size > 1) {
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
      const sameIdOthers = topWindow.some(
        (other) => other.canonicalKey !== c.canonicalKey && other.capability.id === c.capability.id
      )
      if (sameIdOthers) parts.push(`来源:${c.capability.source}`)
    }
    return parts.length > 0 ? parts.join('；') : undefined
  }

  const projectForPrompt = (c: TaskCapabilityCandidate): Record<string, unknown> => {
    const diffNote = deriveDiffNote(c)
    return sanitizeJsonStrings({
      id: c.capability.id,
      type: c.capability.kind,
      ...(c.wrapperKind ? { wrapperKind: c.wrapperKind } : {}),
      ...(c.summary ? { summary: c.summary } : {}),
      ...(diffNote ? { diff: diffNote } : {}),
      availability: c.availability,
      ...(c.contractVerificationPending ? { contractStatus: '待核实' } : {}),
      ...(c.nextAction
        ? {
            nextAction: {
              tool: c.nextAction.tool,
              ...(c.nextAction.example ? { args: c.nextAction.example } : {})
            }
          }
        : {}),
      ...(c.inputs.length > 0 ? { inputs: c.inputs.slice(0, 6) } : {}),
      ...(c.outputs.length > 0 ? { outputs: c.outputs.slice(0, 6) } : {}),
      ...(c.limitations ? { limitations: c.limitations } : {})
    })
  }

  const renderCandidatesBlock = (items: readonly Record<string, unknown>[]): string =>
    `<phi_task_candidates generation="${safeGeneration}">\n${JSON.stringify(items, null, 2)}\n</phi_task_candidates>`

  const fitSingleItemToBudget = (
    projected: Record<string, unknown>
  ): Record<string, unknown> | undefined => {
    if (codePointLength(renderCandidatesBlock([projected])) <= maxCharsBudget) return projected
    const slim: Record<string, unknown> = { ...projected }
    for (const optionalKey of ['limitations', 'outputs', 'inputs', 'diff', 'summary'] as const) {
      delete slim[optionalKey]
      if (codePointLength(renderCandidatesBlock([slim])) <= maxCharsBudget) return slim
    }
    return undefined
  }

  const delivered: TaskCapabilityCandidate[] = []
  const projectedItems: Record<string, unknown>[] = []
  const truncatedByBudget: string[] = []

  for (let i = 0; i < scored.length; i += 1) {
    const candidate: TaskCapabilityCandidate = { ...scored[i]!, rank: i + 1 }
    if (delivered.length >= cap) {
      truncatedByBudget.push(candidate.canonicalKey)
      continue
    }
    const projected = projectForPrompt(candidate)
    if (delivered.length === 0) {
      const fitted = fitSingleItemToBudget(projected)
      if (!fitted) {
        truncatedByBudget.push(candidate.canonicalKey)
        continue
      }
      delivered.push(candidate)
      projectedItems.push(fitted)
      continue
    }
    if (codePointLength(renderCandidatesBlock([...projectedItems, projected])) > maxCharsBudget) {
      truncatedByBudget.push(candidate.canonicalKey)
      continue
    }
    delivered.push(candidate)
    projectedItems.push(projected)
  }

  const injectedBlock =
    mode === 'inject' && projectedItems.length > 0
      ? renderCandidatesBlock(projectedItems)
      : undefined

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
