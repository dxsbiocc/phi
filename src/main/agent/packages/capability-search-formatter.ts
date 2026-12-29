/**
 * Model-facing JSON formatter & Unicode code-point budgeter for `capability_search`
 * (§5.5 & §6.1).
 *
 * Extracted from `capability-search-state.ts` to keep model serialization/budgeting
 * and request/session cursor management cleanly modular under the 1,000-line ceiling.
 */

import { codePointLength } from '../engine/phi-extension/lib/capability-text-utils'
import type { CapabilityCandidate } from './capability-service-types'

export const MAX_SEARCH_RESPONSE_CHARS = 4000
export const MAX_DETAIL_SUMMARY_CHARS = 2000

export function clampCodePoints(text: string, maxPoints: number): string {
  if (maxPoints <= 0) return ''
  if (text.length <= maxPoints) return text
  let count = 0
  let end = 0
  let prevEnd = 0
  while (end < text.length && count < maxPoints) {
    prevEnd = end
    const code = text.charCodeAt(end)
    const step =
      code >= 0xd800 &&
      code <= 0xdbff &&
      end + 1 < text.length &&
      text.charCodeAt(end + 1) >= 0xdc00 &&
      text.charCodeAt(end + 1) <= 0xdfff
        ? 2
        : 1
    end += step
    count += 1
  }
  return end < text.length ? `${text.slice(0, prevEnd).trimEnd()}…` : text
}

const CANONICAL_WRAPPER_RE =
  /^[a-z][a-z0-9-]*\/(?:modules|subworkflows|workflows)\/[a-z0-9][a-z0-9/_-]*$/
const PACKAGE_WRAPPER_RE =
  /^(module|subworkflow|workflow)-(nf-core|local|[a-z][a-z0-9]*)-([a-z0-9][a-z0-9_-]*)$/
const SLASH_WRAPPER_SUFFIX_RE = /^[a-z][a-z0-9-]*\/(?:modules|subworkflows|workflows)\/(.+)$/
const KIND_PLURAL: Record<string, string> = {
  module: 'modules',
  subworkflow: 'subworkflows',
  workflow: 'workflows'
}

const MAX_NAME_CACHE_ENTRIES = 1_024
const canonicalWrapperIdCache = new Map<string, string | null>()
const shortWrapperNameCache = new Map<string, string>()

export function formatCanonicalWrapperId(id: string): string | undefined {
  const trimmed = id.trim()
  if (!trimmed) return undefined
  const cached = canonicalWrapperIdCache.get(trimmed)
  if (cached !== undefined) return cached ?? undefined
  let resolved: string | null = null
  if (CANONICAL_WRAPPER_RE.test(trimmed)) {
    resolved = trimmed
  } else {
    const m = PACKAGE_WRAPPER_RE.exec(trimmed)
    const plural = m ? KIND_PLURAL[m[1]!] : undefined
    if (m && plural) resolved = `${m[2]}/${plural}/${m[3]}`
  }
  if (canonicalWrapperIdCache.size >= MAX_NAME_CACHE_ENTRIES) {
    const oldest = canonicalWrapperIdCache.keys().next().value
    if (oldest !== undefined) canonicalWrapperIdCache.delete(oldest)
  }
  canonicalWrapperIdCache.set(trimmed, resolved)
  return resolved ?? undefined
}

/** Strips verbose package prefixes (`module-nf-core-`, `subworkflow-nf-core-`, `workflow-nf-core-`, etc.) for compact LLM selection. */
export function formatShortCapabilityName(type: string, id: string): string {
  const trimmed = id.trim()
  if (type !== 'wrapper' || !trimmed) return trimmed
  const cached = shortWrapperNameCache.get(trimmed)
  if (cached !== undefined) return cached
  const pkg = PACKAGE_WRAPPER_RE.exec(trimmed)
  let resolved = trimmed
  if (pkg) {
    resolved = pkg[3]!
  } else if (trimmed.indexOf('/') !== -1) {
    const slash = SLASH_WRAPPER_SUFFIX_RE.exec(trimmed)
    if (slash) resolved = slash[1]!.replace(/\//g, '-')
  }
  if (shortWrapperNameCache.size >= MAX_NAME_CACHE_ENTRIES) {
    const oldest = shortWrapperNameCache.keys().next().value
    if (oldest !== undefined) shortWrapperNameCache.delete(oldest)
  }
  shortWrapperNameCache.set(trimmed, resolved)
  return resolved
}

function stringArraySlice(value: unknown, max: number): string[] {
  return Array.isArray(value)
    ? value.filter((s): s is string => typeof s === 'string').slice(0, max)
    : []
}

function formatSubworkflowDiffDetail(item: Record<string, unknown>): string {
  const steps = stringArraySlice(item.requiredSteps, 4)
  if (steps.length > 0) return `；必经步骤: ${steps.join(' -> ')}`
  const outputs = stringArraySlice(item.outputs, 4)
  return outputs.length > 0 ? `；产物: ${outputs.join(', ')}` : ''
}

function buildItemScopeDiffNote(
  item: Record<string, unknown>,
  shortLower: string,
  shortCounts: ReadonlyMap<string, number>,
  flags: { hasMixedWrapperKinds: boolean; hasSubworkflows: boolean }
): string | undefined {
  if (typeof item.diff === 'string' && item.diff.trim()) return item.diff.trim()
  const type = typeof item.type === 'string' ? item.type : 'wrapper'
  const kind = typeof item.wrapperKind === 'string' ? item.wrapperKind : type
  const isCollision = (shortCounts.get(shortLower) ?? 0) > 1
  if (!isCollision && !flags.hasMixedWrapperKinds && !flags.hasSubworkflows) return undefined
  if (kind === 'module') return '单项 module（仅执行单步操作，不附带额外前置或后置步骤）'
  if (kind === 'workflow') return '完整端到端 workflow（覆盖全流程，仅在需要完整流程时选用）'
  if (kind !== 'subworkflow') return isCollision ? `类型: ${kind}` : undefined
  return `阶段 subworkflow${formatSubworkflowDiffDetail(item)}`
}

const scopeDiffNotesCache = new WeakMap<readonly unknown[], ReadonlyArray<string | undefined>>()

function deriveScopeDiffNotesForMixedList(
  rawItems: readonly unknown[]
): ReadonlyArray<string | undefined> {
  const cached = scopeDiffNotesCache.get(rawItems)
  if (cached) return cached

  const objectIndices: number[] = []
  const objectItems: Record<string, unknown>[] = []
  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i]
    if (Boolean(item) && typeof item === 'object' && !Array.isArray(item)) {
      objectIndices.push(i)
      objectItems.push(item as Record<string, unknown>)
    }
  }
  const result = new Array<string | undefined>(rawItems.length)
  if (objectItems.length < 2) {
    for (let k = 0; k < objectItems.length; k += 1) {
      const diff = objectItems[k]!.diff
      result[objectIndices[k]!] = typeof diff === 'string' ? diff : undefined
    }
    scopeDiffNotesCache.set(rawItems, result)
    return result
  }

  let kindMask = 0
  let subworkflowCount = 0
  const shortCounts = new Map<string, number>()
  const itemShorts = new Array<string>(objectItems.length)
  for (let k = 0; k < objectItems.length; k += 1) {
    const item = objectItems[k]!
    const type = typeof item.type === 'string' ? item.type : 'wrapper'
    const id = typeof item.id === 'string' ? item.id : ''
    const kind = typeof item.wrapperKind === 'string' ? item.wrapperKind : type
    if (kind === 'module') kindMask |= 1
    else if (kind === 'subworkflow') {
      kindMask |= 2
      subworkflowCount += 1
    } else if (kind === 'workflow') kindMask |= 4
    const shortLower = formatShortCapabilityName(type, id).toLowerCase()
    itemShorts[k] = shortLower
    shortCounts.set(shortLower, (shortCounts.get(shortLower) ?? 0) + 1)
  }
  const hasMixedWrapperKinds = kindMask === 3 || kindMask === 5 || kindMask === 6 || kindMask === 7
  const flags = { hasMixedWrapperKinds, hasSubworkflows: subworkflowCount >= 2 }
  for (let k = 0; k < objectItems.length; k += 1) {
    result[objectIndices[k]!] = buildItemScopeDiffNote(
      objectItems[k]!,
      itemShorts[k]!,
      shortCounts,
      flags
    )
  }
  scopeDiffNotesCache.set(rawItems, result)
  return result
}

function readInvokeHintNextStep(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const nextStep = (value as Record<string, unknown>).nextStep
  return typeof nextStep === 'string' ? clampCodePoints(nextStep, 165) : undefined
}

function isLocalCustomWrapperCandidate(type: string, id: string, source: unknown): boolean {
  if (type !== 'wrapper') return false
  return (
    id.startsWith('local/') ||
    id.startsWith('module-local-') ||
    source === 'local_custom' ||
    source === 'local'
  )
}

interface SerializedCandidateCacheEntry {
  readonly id: unknown
  readonly installed: unknown
  readonly enabled: unknown
  readonly nextAction: unknown
  readonly runtimeStatus: unknown
  readonly detailRef: unknown
  readonly invokeHint: unknown
  readonly summary: unknown
  readonly diffNote: string | undefined
  readonly projected: Record<string, unknown>
  readonly json: string
  readonly cpLen: number
}

const serializedCandidateCache = new WeakMap<object, SerializedCandidateCacheEntry>()

function projectCandidateForModel(
  c: Record<string, unknown>,
  diffNote?: string
): Record<string, unknown> {
  const type = typeof c.type === 'string' ? c.type : 'wrapper'
  const id = typeof c.id === 'string' ? c.id : ''
  const kind = typeof c.wrapperKind === 'string' ? c.wrapperKind : type
  const shortName = formatShortCapabilityName(type, id)
  const rawSummary = typeof c.summary === 'string' ? c.summary.trim() : ''
  const includeSummary =
    type !== 'wrapper' || kind !== 'module' || isLocalCustomWrapperCandidate(type, id, c.source)
  const summary = includeSummary ? clampCodePoints(rawSummary, 220) : ''
  const installed = c.installed === true
  const enabled = c.enabled === true
  const nextAction = typeof c.nextAction === 'string' ? c.nextAction : undefined
  const canInstallOrEnable =
    !installed ||
    !enabled ||
    nextAction === 'install' ||
    nextAction === 'enable' ||
    nextAction === 'authenticate'
  const out: Record<string, unknown> = {
    name: `${kind}:${shortName}`,
    kind,
    installed,
    enabled
  }
  if (summary) out.summary = summary
  if (diffNote) out.diff = clampCodePoints(diffNote, 90)
  if (typeof c.runtimeStatus === 'string') out.runtimeStatus = c.runtimeStatus
  if (nextAction) out.nextAction = nextAction
  const invokeHintNextStep = readInvokeHintNextStep(c.invokeHint)
  if (invokeHintNextStep) out.invokeHint = invokeHintNextStep
  if (typeof c.detailRef === 'string') out.detailRef = c.detailRef
  if (canInstallOrEnable && typeof c.candidateId === 'string' && c.candidateId) {
    out.candidateId = c.candidateId
  }
  return out
}

function matchesCachedCandidateState(
  cached: SerializedCandidateCacheEntry,
  c: Record<string, unknown>,
  diffNote: string | undefined
): boolean {
  return (
    cached.diffNote === diffNote &&
    cached.id === c.id &&
    cached.installed === c.installed &&
    cached.enabled === c.enabled &&
    cached.nextAction === c.nextAction &&
    cached.runtimeStatus === c.runtimeStatus &&
    cached.detailRef === c.detailRef &&
    cached.invokeHint === c.invokeHint &&
    cached.summary === c.summary
  )
}

function getSerializedCandidateEntry(
  c: Record<string, unknown>,
  diffNote?: string
): SerializedCandidateCacheEntry {
  const cached = serializedCandidateCache.get(c)
  if (cached && matchesCachedCandidateState(cached, c, diffNote)) return cached
  const projected = projectCandidateForModel(c, diffNote)
  const json = JSON.stringify(projected)
  const entry: SerializedCandidateCacheEntry = {
    id: c.id,
    installed: c.installed,
    enabled: c.enabled,
    nextAction: c.nextAction,
    runtimeStatus: c.runtimeStatus,
    detailRef: c.detailRef,
    invokeHint: c.invokeHint,
    summary: c.summary,
    diffNote,
    projected,
    json,
    cpLen: codePointLength(json)
  }
  serializedCandidateCache.set(c, entry)
  return entry
}

function serializeWithinDetailBudget(obj: Record<string, unknown>): string {
  const copy: Record<string, unknown> = { ...obj }
  let serialized = JSON.stringify(copy)
  if (codePointLength(serialized) <= MAX_DETAIL_SUMMARY_CHARS) return serialized

  for (const listKey of [
    'optionalSteps',
    'tools',
    'outputs',
    'inputs',
    'requiredSteps',
    'avoidWhen',
    'useWhen'
  ] as const) {
    if (Array.isArray(copy[listKey])) {
      copy[listKey] = (copy[listKey] as unknown[]).slice(0, 4)
      serialized = JSON.stringify(copy)
      if (codePointLength(serialized) <= MAX_DETAIL_SUMMARY_CHARS) return serialized
    }
  }
  if (typeof copy.description === 'string') {
    const overflow = codePointLength(serialized) - MAX_DETAIL_SUMMARY_CHARS
    const targetLen = Math.max(40, codePointLength(copy.description) - overflow - 4)
    copy.description = clampCodePoints(copy.description, targetLen)
    serialized = JSON.stringify(copy)
    if (codePointLength(serialized) <= MAX_DETAIL_SUMMARY_CHARS) return serialized
  }
  for (const dropKey of [
    'optionalSteps',
    'platforms',
    'tools',
    'outputs',
    'inputs',
    'requiredSteps',
    'avoidWhen',
    'useWhen'
  ] as const) {
    if (dropKey in copy) {
      delete copy[dropKey]
      serialized = JSON.stringify(copy)
      if (codePointLength(serialized) <= MAX_DETAIL_SUMMARY_CHARS) return serialized
    }
  }
  for (const textKey of ['description', 'invoke'] as const) {
    if (
      typeof copy[textKey] === 'string' &&
      codePointLength(serialized) > MAX_DETAIL_SUMMARY_CHARS
    ) {
      const overflow = codePointLength(serialized) - MAX_DETAIL_SUMMARY_CHARS
      const targetLen = Math.max(24, codePointLength(copy[textKey] as string) - overflow - 4)
      copy[textKey] = clampCodePoints(copy[textKey] as string, targetLen)
      serialized = JSON.stringify(copy)
    }
  }
  return serialized
}

function formatDetailResultForModel(d: Record<string, unknown>): string {
  const type = typeof d.type === 'string' ? d.type : 'wrapper'
  const id = typeof d.id === 'string' ? d.id : ''
  const name =
    typeof d.shortName === 'string' && d.shortName
      ? d.shortName
      : formatShortCapabilityName(type, id)
  const installed = d.installed === true
  const enabled = d.enabled === true
  const nextAction = typeof d.nextAction === 'string' ? d.nextAction : undefined
  const includeCandidateId =
    typeof d.candidateId === 'string' &&
    d.candidateId.length > 0 &&
    (nextAction === 'install' ||
      nextAction === 'enable' ||
      nextAction === 'authenticate' ||
      !installed ||
      !enabled)
  const out: Record<string, unknown> = {
    name,
    kind: typeof d.wrapperKind === 'string' ? d.wrapperKind : type,
    ...(typeof d.detailRef === 'string' ? { detailRef: d.detailRef } : {}),
    ...(typeof d.version === 'string' ? { version: d.version } : {}),
    ...(typeof d.source === 'string' ? { source: d.source } : {}),
    installed,
    enabled,
    description: typeof d.summary === 'string' ? d.summary : '',
    ...(Array.isArray(d.useWhen) && d.useWhen.length > 0 ? { useWhen: d.useWhen } : {}),
    ...(Array.isArray(d.avoidWhen) && d.avoidWhen.length > 0 ? { avoidWhen: d.avoidWhen } : {}),
    ...(Array.isArray(d.inputs) && d.inputs.length > 0 ? { inputs: d.inputs } : {}),
    ...(Array.isArray(d.outputs) && d.outputs.length > 0 ? { outputs: d.outputs } : {}),
    ...(Array.isArray(d.requiredSteps) && d.requiredSteps.length > 0
      ? { requiredSteps: d.requiredSteps }
      : {}),
    ...(Array.isArray(d.optionalSteps) && d.optionalSteps.length > 0
      ? { optionalSteps: d.optionalSteps }
      : {}),
    ...(Array.isArray(d.platforms) && d.platforms.length > 0 ? { platforms: d.platforms } : {}),
    ...(typeof d.executionLocality === 'string' ? { executionLocality: d.executionLocality } : {}),
    ...(typeof d.invoke === 'string' ? { invoke: d.invoke } : {}),
    ...(includeCandidateId ? { candidateId: d.candidateId } : {}),
    ...(Array.isArray(d.tools) && d.tools.length > 0 ? { tools: d.tools } : {})
  }
  return serializeWithinDetailBudget(out)
}

function serializeRawOrObjectCandidate(
  item: unknown,
  diffNote: string | undefined
): { projected: unknown; json: string; cpLen: number } {
  if (typeof item === 'string') {
    const json = JSON.stringify(item)
    return { projected: item, json, cpLen: codePointLength(json) }
  }
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    const text = String(item)
    const json = JSON.stringify(text)
    return { projected: text, json, cpLen: codePointLength(json) }
  }
  return getSerializedCandidateEntry(item as Record<string, unknown>, diffNote)
}

interface CachedOperationsJson {
  readonly opJsons: readonly string[]
  readonly opPrefixCps: readonly number[]
  readonly fullJoinedJson: string
  readonly allOpsCp: number
}

const operationsJsonCache = new WeakMap<readonly string[], CachedOperationsJson>()

function getCachedOperationsJson(operations: readonly string[]): CachedOperationsJson {
  const cached = operationsJsonCache.get(operations)
  if (cached && cached.opJsons.length === operations.length) return cached
  const opJsons = new Array<string>(operations.length)
  const opPrefixCps = new Array<number>(operations.length + 1)
  opPrefixCps[0] = 0
  for (let i = 0; i < operations.length; i += 1) {
    const json = JSON.stringify(operations[i])
    opJsons[i] = json
    opPrefixCps[i + 1] = opPrefixCps[i]! + codePointLength(json) + (i > 0 ? 1 : 0)
  }
  const built: CachedOperationsJson = {
    opJsons,
    opPrefixCps,
    fullJoinedJson: opJsons.join(','),
    allOpsCp: opPrefixCps[operations.length]!
  }
  operationsJsonCache.set(operations, built)
  return built
}

function formatFamilyOverviewForModel(
  res: Record<string, unknown>,
  ov: { familyId: string; totalVisible?: number; operations: string[] }
): string {
  const fam = ov.familyId
  const rawCandidates = Array.isArray(res.candidates) ? res.candidates : []
  const diffs = rawCandidates.length > 0 ? deriveScopeDiffNotesForMixedList(rawCandidates) : []
  const candidateSources: readonly unknown[] =
    rawCandidates.length > 0
      ? rawCandidates
      : ov.operations.map((op) => {
          const short = formatShortCapabilityName('wrapper', op)
          return short === fam || short.startsWith(`${fam}-`)
            ? `module:${short}`
            : `module:${fam}-${short}`
        })

  const shell: Record<string, unknown> = {
    family: fam,
    totalVisible: typeof ov.totalVisible === 'number' ? ov.totalVisible : ov.operations.length,
    operations: [],
    candidates: [],
    ...(typeof res.nextCursor === 'string' ? { nextCursor: res.nextCursor } : {}),
    ...(typeof res.notice === 'string' && res.notice ? { notice: res.notice } : {}),
    ...(Array.isArray(res.errors) && res.errors.length > 0 ? { errors: res.errors } : {})
  }
  const shellJson = JSON.stringify(shell)
  const shellBaseCp = codePointLength(shellJson)
  const opsInfo = getCachedOperationsJson(ov.operations)

  const candJsons: string[] = []
  let candsInnerCp = 0
  for (let i = 0; i < candidateSources.length; i += 1) {
    const serializedItem = serializeRawOrObjectCandidate(candidateSources[i], diffs[i])
    const addedCp = serializedItem.cpLen + (candJsons.length > 0 ? 1 : 0)
    if (
      candJsons.length > 0 &&
      shellBaseCp + opsInfo.allOpsCp + candsInnerCp + addedCp > MAX_SEARCH_RESPONSE_CHARS
    ) {
      break
    }
    candJsons.push(serializedItem.json)
    candsInnerCp += addedCp
  }

  let keptOpsCount = ov.operations.length
  while (
    keptOpsCount > 1 &&
    shellBaseCp + opsInfo.opPrefixCps[keptOpsCount]! + candsInnerCp > MAX_SEARCH_RESPONSE_CHARS
  ) {
    keptOpsCount -= 1
  }

  const opsInner =
    keptOpsCount === ov.operations.length
      ? opsInfo.fullJoinedJson
      : opsInfo.opJsons.slice(0, keptOpsCount).join(',')
  const marker = '"operations":[],"candidates":[]'
  const markerPos = shellJson.indexOf(marker)
  const replacement = `"operations":[${opsInner}],"candidates":[${candJsons.join(',')}]`
  return `${shellJson.slice(0, markerPos)}${replacement}${shellJson.slice(markerPos + marker.length)}`
}

function isInstallableOfficialDomainItem(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false
  const rec = item as Record<string, unknown>
  const kind = typeof rec.kind === 'string' ? rec.kind : ''
  const candidateId = typeof rec.candidateId === 'string' ? rec.candidateId : ''
  return (
    rec.installed !== true &&
    candidateId.length > 0 &&
    !candidateId.startsWith('external:') &&
    (kind === 'plugin' || kind === 'skill' || kind === 'workflow')
  )
}

const INSTALL_NEXT_STEP_HINT =
  'For domain-specific or multi-step analysis, call capability_install(candidateId, reason) FIRST (hot-loads immediately on user approval) rather than writing ad-hoc scripts or calling env_request; skip only for trivial data inspection/formatting or if none match.'

export function formatCapabilitySearchResultForModel(raw: unknown): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return JSON.stringify(raw)
  const res = raw as Record<string, unknown>
  if (res.detail && typeof res.detail === 'object' && !Array.isArray(res.detail)) {
    return formatDetailResultForModel(res.detail as Record<string, unknown>)
  }

  const ov = res.familyOverview as
    { familyId?: string; totalVisible?: number; operations?: string[] } | undefined
  if (
    ov &&
    typeof ov.familyId === 'string' &&
    Array.isArray(ov.operations) &&
    ov.operations.length > 0
  ) {
    return formatFamilyOverviewForModel(
      res,
      ov as { familyId: string; totalVisible?: number; operations: string[] }
    )
  }

  const rawCandidates = Array.isArray(res.candidates) ? res.candidates : []
  const diffs = rawCandidates.length > 0 ? deriveScopeDiffNotesForMixedList(rawCandidates) : []

  const envelopeBase: Record<string, unknown> = {
    candidates: [],
    ...(typeof res.didYouMeanFamily === 'string' ? { didYouMeanFamily: res.didYouMeanFamily } : {}),
    ...(typeof res.nextCursor === 'string' ? { nextCursor: res.nextCursor } : {}),
    ...(typeof res.notice === 'string' && res.notice ? { notice: res.notice } : {}),
    ...(Array.isArray(res.errors) && res.errors.length > 0 ? { errors: res.errors } : {})
  }
  const baseJson = JSON.stringify(envelopeBase)
  let usedLen = codePointLength(baseJson)
  const keptJsons: string[] = []
  let hasInstallableDomain = false

  for (let i = 0; i < rawCandidates.length; i += 1) {
    const serialized = serializeRawOrObjectCandidate(rawCandidates[i], diffs[i])
    const itemLen = serialized.cpLen + (keptJsons.length > 0 ? 1 : 0)
    if (keptJsons.length > 0 && usedLen + itemLen > MAX_SEARCH_RESPONSE_CHARS) break
    keptJsons.push(serialized.json)
    usedLen += itemLen
    if (!hasInstallableDomain && isInstallableOfficialDomainItem(serialized.projected)) {
      hasInstallableDomain = true
    }
  }

  const marker = '"candidates":[]'
  const markerPos = baseJson.indexOf(marker)
  const filledPrefix = `${baseJson.slice(0, markerPos)}"candidates":[${keptJsons.join(',')}]${baseJson.slice(markerPos + marker.length)}`

  if (hasInstallableDomain) {
    const nextStepSuffix = `,"nextStep":${JSON.stringify(INSTALL_NEXT_STEP_HINT)}}`
    const withHint = `${filledPrefix.slice(0, -1)}${nextStepSuffix}`
    if (usedLen + codePointLength(nextStepSuffix) - 1 <= MAX_SEARCH_RESPONSE_CHARS) {
      return withHint
    }
  }
  return filledPrefix
}

const READY_MCP_ENRICHMENT_RESERVE_CHARS = 220
const READY_WRAPPER_ENRICHMENT_RESERVE_CHARS = 180

function computePostBudgetEnrichmentReserve(candidate: CapabilityCandidate): number {
  if (!candidate.installed || !candidate.enabled) return 0
  if (candidate.nextAction !== undefined && candidate.nextAction !== 'ready') return 0
  const record = candidate as unknown as Record<string, unknown>
  if (record.invokeHint !== undefined) return 0
  if (candidate.type === 'mcp') return READY_MCP_ENRICHMENT_RESERVE_CHARS
  if (candidate.type === 'wrapper') return READY_WRAPPER_ENRICHMENT_RESERVE_CHARS
  return 0
}

export function fitCandidatesToTextBudget(
  candidates: readonly CapabilityCandidate[],
  maxChars: number = MAX_SEARCH_RESPONSE_CHARS,
  envelopeReserveChars = 256
): CapabilityCandidate[] {
  const out: CapabilityCandidate[] = []
  const diffs = deriveScopeDiffNotesForMixedList(candidates)
  let usedChars = Math.max(128, envelopeReserveChars)
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!
    const entry = getSerializedCandidateEntry(
      candidate as unknown as Record<string, unknown>,
      diffs[i]
    )
    const enrichmentReserve = computePostBudgetEnrichmentReserve(candidate)
    const itemLen = entry.cpLen + enrichmentReserve + (out.length > 0 ? 1 : 0)
    if (out.length > 0 && usedChars + itemLen > maxChars) break
    out.push(candidate)
    usedChars += itemLen
  }
  return out
}
