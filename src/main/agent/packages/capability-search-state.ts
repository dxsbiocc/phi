/**
 * Capability Search Input Parsing, Text Budgeting & Session State.
 *
 * Extracted from `wrapper-typed-search.ts` to keep wrapper ranking and
 * request/session state management cleanly separated under the 1,000-line ceiling.
 */

import { codePointLength } from '../engine/phi-extension/lib/capability-text-utils'
import type { WrapperKind } from './capability-index-store'
export { codePointLength }
import type { CapabilityCandidate, CapabilityDetailSummary } from './capability-service-types'
import type { PackageType } from './manifest'

export const WRAPPER_KINDS: readonly WrapperKind[] = ['module', 'subworkflow', 'workflow']
export const DEFAULT_SEARCH_LIMIT = 10
export const MAX_SEARCH_LIMIT = 20
export const MAX_SEARCH_RESPONSE_CHARS = 4000
export const MAX_DETAIL_SUMMARY_CHARS = 2000

function clampCodePoints(text: string, maxPoints: number): string {
  if (maxPoints <= 0) return ''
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

export function buildDetailRef(
  generation: string,
  type: string,
  id: string,
  source?: string
): string {
  const safeGen = generation.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 24) || 'gen0'
  if (source && source !== 'official_package') {
    const safeSrc = source.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 24)
    return `cap:${safeGen}:${type}:${id}@${safeSrc}`
  }
  return `cap:${safeGen}:${type}:${id}`
}

const CANONICAL_WRAPPER_RE =
  /^[a-z][a-z0-9-]*\/(?:modules|subworkflows|workflows)\/[a-z0-9][a-z0-9/_-]*$/
const PACKAGE_WRAPPER_RE =
  /^(module|subworkflow|workflow)-(nf-core|local|[a-z][a-z0-9]*)-([a-z0-9][a-z0-9_-]*)$/
const KIND_PLURAL: Record<string, string> = {
  module: 'modules',
  subworkflow: 'subworkflows',
  workflow: 'workflows'
}

export function formatCanonicalWrapperId(id: string): string | undefined {
  const trimmed = id.trim()
  if (!trimmed) return undefined
  if (CANONICAL_WRAPPER_RE.test(trimmed)) return trimmed
  const m = PACKAGE_WRAPPER_RE.exec(trimmed)
  if (!m) return undefined
  const plural = KIND_PLURAL[m[1]!]
  return plural ? `${m[2]}/${plural}/${m[3]}` : undefined
}

/** Strips verbose package prefixes (`module-nf-core-`, `subworkflow-nf-core-`, `workflow-nf-core-`, etc.) for compact LLM selection. */
export function formatShortCapabilityName(type: string, id: string): string {
  const trimmed = id.trim()
  if (type !== 'wrapper') return trimmed
  const pkg = PACKAGE_WRAPPER_RE.exec(trimmed)
  if (pkg) return pkg[3]!
  const slash = /^[a-z][a-z0-9-]*\/(?:modules|subworkflows|workflows)\/(.+)$/.exec(trimmed)
  if (slash) return slash[1]!.replace(/\//g, '-')
  return trimmed
}

export function parseCapDetailRef(rawTarget: string): {
  generation: string
  type: string
  id: string
  source?: string
} | null {
  const m = /^cap:([^:]+):([^:]+):(.+?)(?:@([^@]+))?$/.exec(rawTarget.trim())
  if (!m) return null
  return {
    generation: m[1]!,
    type: m[2]!,
    id: m[3]!,
    ...(m[4] ? { source: m[4] } : {})
  }
}

export function sanitizeDetailRefToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 24)
}

export function sanitizeDetailRefGeneration(generation: string): string {
  return generation.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 24) || 'gen0'
}

/** Scores direct 1-step `detail` target matching (3 = exact kind/ID match, 2 = bare shortName match, 0 = none). */
export function scoreDirectDetailTarget(
  rawTarget: string,
  candidate: { type: string; id: string; wrapperKind?: string; source?: string }
): number {
  let q = rawTarget.trim().toLowerCase()
  if (!q) return 0
  // Support generation-bound `cap:<indexGeneration>:<type>:<id>[@<source>]` refs and enforce `@<source>` binding.
  const cap = parseCapDetailRef(rawTarget)
  if (cap) {
    if (cap.source) {
      const candSrc = candidate.source ? sanitizeDetailRefToken(candidate.source).toLowerCase() : ''
      if (!candSrc || candSrc !== cap.source.toLowerCase()) return 0
    }
    q = `${cap.type}:${cap.id}`.toLowerCase()
  }
  const qHyphen = q.replace(/\//g, '-')
  const typeLower = candidate.type.toLowerCase()
  const idLower = candidate.id.trim().toLowerCase()
  const shortName = formatShortCapabilityName(candidate.type, candidate.id).toLowerCase()
  const kind = (candidate.wrapperKind ?? candidate.type).toLowerCase()
  const canonical =
    candidate.type === 'wrapper' ? formatCanonicalWrapperId(candidate.id)?.toLowerCase() : undefined
  if (
    q === idLower ||
    (canonical !== undefined && q === canonical) ||
    q === `${kind}:${shortName}` ||
    qHyphen === `${kind}:${shortName}` ||
    q === `${typeLower}:${shortName}` ||
    qHyphen === `${typeLower}:${shortName}` ||
    q === `${typeLower}:${idLower}`
  ) {
    return 3
  }
  if (q === shortName || qHyphen === shortName) {
    return 2
  }
  return 0
}

function buildInvokeGuidance(candidate: CapabilityCandidate, canonicalWrapperId?: string): string {
  if (candidate.type === 'wrapper') {
    const target = canonicalWrapperId || candidate.id
    if (candidate.installed) {
      return `Call Wrapper for "${target}" (wrapper_inspect then wrapper_run).`
    }
    const familyHint = candidate.familyId
      ? ` Once ${candidate.familyId} is installed, other ${candidate.familyId} subcommands can be wrapped or run directly in the environment without re-searching.`
      : ''
    return `Install via capability_install({ candidateId: "${candidate.candidateId}", reason: "..." }), then run via Wrapper ("${target}").${familyHint}`
  }
  if (candidate.type === 'skill') {
    return candidate.installed
      ? `Read skill://${candidate.id} and follow its instructions.`
      : `Install via capability_install({ candidateId: "${candidate.candidateId}", reason: "..." }), then read skill://${candidate.id}.`
  }
  if (candidate.type === 'mcp') {
    if (candidate.installed && candidate.enabled) {
      return `Activate via capability_activate({ servers: ["${candidate.id}"] }) to expose its tools, then call them directly.`
    }
    return `Install/enable via capability_install({ candidateId: "${candidate.candidateId}", reason: "..." }), then call capability_activate({ servers: ["${candidate.id}"] }).`
  }
  return candidate.installed
    ? `Delegate to the installed ${candidate.title || candidate.id} specialist directly.`
    : `Install via capability_install({ candidateId: "${candidate.candidateId}", reason: "..." }) to enable this plugin.`
}

function deriveScopeDiffNotes(
  items: readonly Record<string, unknown>[]
): ReadonlyArray<string | undefined> {
  if (items.length < 2) return items.map((c) => (typeof c.diff === 'string' ? c.diff : undefined))
  const kinds = new Set<string>()
  const shortCounts = new Map<string, number>()
  for (const item of items) {
    const type = typeof item.type === 'string' ? item.type : 'wrapper'
    const id = typeof item.id === 'string' ? item.id : ''
    const kind = typeof item.wrapperKind === 'string' ? item.wrapperKind : type
    kinds.add(kind)
    const short = formatShortCapabilityName(type, id).toLowerCase()
    shortCounts.set(short, (shortCounts.get(short) ?? 0) + 1)
  }
  const hasMixedWrapperKinds =
    Number(kinds.has('module')) +
      Number(kinds.has('subworkflow')) +
      Number(kinds.has('workflow')) >=
    2
  const hasSubworkflows = items.filter((i) => i.wrapperKind === 'subworkflow').length >= 2

  return items.map((item) => {
    if (typeof item.diff === 'string' && item.diff.trim()) return item.diff.trim()
    const type = typeof item.type === 'string' ? item.type : 'wrapper'
    const id = typeof item.id === 'string' ? item.id : ''
    const kind = typeof item.wrapperKind === 'string' ? item.wrapperKind : type
    const short = formatShortCapabilityName(type, id).toLowerCase()
    const isCollision = (shortCounts.get(short) ?? 0) > 1
    if (!isCollision && !hasMixedWrapperKinds && !hasSubworkflows) return undefined

    const steps = Array.isArray(item.requiredSteps)
      ? item.requiredSteps.filter((s): s is string => typeof s === 'string').slice(0, 4)
      : []
    const outputs = Array.isArray(item.outputs)
      ? item.outputs.filter((s): s is string => typeof s === 'string').slice(0, 4)
      : []
    if (kind === 'module') {
      return '单项 module（仅执行单步操作，不附带额外前置或后置步骤）'
    }
    if (kind === 'subworkflow') {
      const parts: string[] = ['阶段 subworkflow']
      if (steps.length > 0) parts.push(`必经步骤: ${steps.join(' -> ')}`)
      else if (outputs.length > 0) parts.push(`产物: ${outputs.join(', ')}`)
      return parts.join('；')
    }
    if (kind === 'workflow') {
      return '完整端到端 workflow（覆盖全流程，仅在需要完整流程时选用）'
    }
    return isCollision ? `类型: ${kind}` : undefined
  })
}

function projectCandidateForModel(
  c: Record<string, unknown>,
  diffNote?: string
): Record<string, unknown> {
  const type = typeof c.type === 'string' ? c.type : 'wrapper'
  const id = typeof c.id === 'string' ? c.id : ''
  const kind = typeof c.wrapperKind === 'string' ? c.wrapperKind : type
  const shortName = formatShortCapabilityName(type, id)
  const rawSummary = typeof c.summary === 'string' ? c.summary.trim() : ''
  const isLocalCustomWrapper =
    type === 'wrapper' &&
    (id.startsWith('local/') ||
      id.startsWith('module-local-') ||
      c.source === 'local_custom' ||
      c.source === 'local')
  // Progressive Turn-1 disclosure:
  // - Standard official wrapper modules: names-only (LLM knows standard bioinfo tools; diff shown on scope collision).
  // - Subworkflows, workflows, custom/local wrappers, plugins, skills, MCP: include brief summary so LLM can disambiguate.
  const includeSummary =
    type !== 'wrapper' || kind !== 'module' || isLocalCustomWrapper
  const summary = includeSummary ? clampCodePoints(rawSummary, 120) : ''
  const installed = c.installed === true
  const enabled = c.enabled === true
  const nextAction = typeof c.nextAction === 'string' ? c.nextAction : undefined
  const detailRef = typeof c.detailRef === 'string' ? c.detailRef : undefined
  const runtimeStatus = typeof c.runtimeStatus === 'string' ? c.runtimeStatus : undefined
  const invokeHintNextStep =
    c.invokeHint &&
    typeof c.invokeHint === 'object' &&
    !Array.isArray(c.invokeHint) &&
    typeof (c.invokeHint as Record<string, unknown>).nextStep === 'string'
      ? clampCodePoints((c.invokeHint as Record<string, unknown>).nextStep as string, 140)
      : undefined
  const canInstallOrEnable =
    nextAction === 'install' ||
    nextAction === 'enable' ||
    nextAction === 'authenticate' ||
    !installed ||
    !enabled
  const candidateId =
    canInstallOrEnable && typeof c.candidateId === 'string' && c.candidateId
      ? c.candidateId
      : undefined

  return {
    name: `${kind}:${shortName}`,
    kind,
    ...(summary ? { summary } : {}),
    ...(diffNote ? { diff: clampCodePoints(diffNote, 90) } : {}),
    installed,
    enabled,
    ...(runtimeStatus ? { runtimeStatus } : {}),
    ...(nextAction ? { nextAction } : {}),
    ...(invokeHintNextStep ? { invokeHint: invokeHintNextStep } : {}),
    ...(detailRef ? { detailRef } : {}),
    ...(candidateId ? { candidateId } : {})
  }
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
    if (typeof copy[textKey] === 'string' && codePointLength(serialized) > MAX_DETAIL_SUMMARY_CHARS) {
      const overflow = codePointLength(serialized) - MAX_DETAIL_SUMMARY_CHARS
      const targetLen = Math.max(24, codePointLength(copy[textKey] as string) - overflow - 4)
      copy[textKey] = clampCodePoints(copy[textKey] as string, targetLen)
      serialized = JSON.stringify(copy)
    }
  }
  return serialized
}

/**
 * Model-facing JSON formatter for `capability_search` (§5.5 & §6.1):
 * - Search list: up to 8 default / 20 max structured candidates within <= 4,000 Unicode code points,
 *   each carrying `name`, `kind`, concise `summary`, competing scope `diff` (when applicable),
 *   status (`installed`/`enabled`/`nextAction`), generation-bound `detailRef`, and `candidateId`
 *   when installable/enableable.
 * - Family browse: `{ family, totalVisible, operations, candidates, nextCursor? }` within <= 4,000 code points.
 * - Detail: full §5.5 metadata (`version`, `source`, `installed`, `enabled`, `useWhen`/`avoidWhen`,
 *   `inputs`/`outputs`, `requiredSteps`/`optionalSteps`, `platforms`, `executionLocality`, `invoke`,
 *   `candidateId?`, `tools?`) strictly within <= 2,000 Unicode code points.
 */
export function formatCapabilitySearchResultForModel(raw: unknown): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return JSON.stringify(raw)
  const res = raw as Record<string, unknown>
  if (res.detail && typeof res.detail === 'object' && !Array.isArray(res.detail)) {
    const d = res.detail as Record<string, unknown>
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
      ...(typeof d.executionLocality === 'string'
        ? { executionLocality: d.executionLocality }
        : {}),
      ...(typeof d.invoke === 'string' ? { invoke: d.invoke } : {}),
      ...(includeCandidateId ? { candidateId: d.candidateId } : {}),
      ...(Array.isArray(d.tools) && d.tools.length > 0 ? { tools: d.tools } : {})
    }
    return serializeWithinDetailBudget(out)
  }

  const ov = res.familyOverview as
    { familyId?: string; totalVisible?: number; operations?: string[] } | undefined
  if (
    ov &&
    typeof ov.familyId === 'string' &&
    Array.isArray(ov.operations) &&
    ov.operations.length > 0
  ) {
    const fam = ov.familyId
    const rawCandidates = Array.isArray(res.candidates) ? res.candidates : []
    const objectItems = rawCandidates.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item)
    )
    const diffs = deriveScopeDiffNotes(objectItems)
    let objIdx = 0
    const projectedCandidates =
      rawCandidates.length > 0
        ? rawCandidates.map((item) => {
            if (typeof item === 'string') return item
            if (!item || typeof item !== 'object' || Array.isArray(item)) return String(item)
            const note = diffs[objIdx]
            objIdx += 1
            return projectCandidateForModel(item as Record<string, unknown>, note)
          })
        : ov.operations.map((op) => {
            const short = formatShortCapabilityName('wrapper', op)
            return short === fam || short.startsWith(`${fam}-`)
              ? `module:${short}`
              : `module:${fam}-${short}`
          })
    const out: Record<string, unknown> = {
      family: fam,
      totalVisible: typeof ov.totalVisible === 'number' ? ov.totalVisible : ov.operations.length,
      operations: [...ov.operations],
      candidates: projectedCandidates,
      ...(typeof res.nextCursor === 'string' ? { nextCursor: res.nextCursor } : {}),
      ...(typeof res.notice === 'string' && res.notice ? { notice: res.notice } : {}),
      ...(Array.isArray(res.errors) && res.errors.length > 0 ? { errors: res.errors } : {})
    }
    let serialized = JSON.stringify(out)
    while (
      codePointLength(serialized) > MAX_SEARCH_RESPONSE_CHARS &&
      (out.candidates as unknown[]).length > 1
    ) {
      ;(out.candidates as unknown[]).pop()
      serialized = JSON.stringify(out)
    }
    while (
      codePointLength(serialized) > MAX_SEARCH_RESPONSE_CHARS &&
      (out.operations as string[]).length > 1
    ) {
      ;(out.operations as string[]).pop()
      serialized = JSON.stringify(out)
    }
    return serialized
  }

  const rawCandidates = Array.isArray(res.candidates) ? res.candidates : []
  const objectItems = rawCandidates.filter(
    (item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === 'object' && !Array.isArray(item)
  )
  const diffs = deriveScopeDiffNotes(objectItems)
  let objIdx = 0
  const projected = rawCandidates.map((item) => {
    if (typeof item === 'string') return item
    if (!item || typeof item !== 'object' || Array.isArray(item)) return String(item)
    const note = diffs[objIdx]
    objIdx += 1
    return projectCandidateForModel(item as Record<string, unknown>, note)
  })

  const envelopeBase: Record<string, unknown> = {
    candidates: [],
    ...(typeof res.didYouMeanFamily === 'string' ? { didYouMeanFamily: res.didYouMeanFamily } : {}),
    ...(typeof res.nextCursor === 'string' ? { nextCursor: res.nextCursor } : {}),
    ...(typeof res.notice === 'string' && res.notice ? { notice: res.notice } : {}),
    ...(Array.isArray(res.errors) && res.errors.length > 0 ? { errors: res.errors } : {})
  }
  const baseLen = codePointLength(JSON.stringify(envelopeBase))
  let usedLen = baseLen
  const kept: unknown[] = []
  for (const item of projected) {
    const itemLen = codePointLength(JSON.stringify(item)) + (kept.length > 0 ? 1 : 0)
    if (kept.length > 0 && usedLen + itemLen > MAX_SEARCH_RESPONSE_CHARS) break
    kept.push(item)
    usedLen += itemLen
  }
  return JSON.stringify({ ...envelopeBase, candidates: kept })
}

/**
 * Maximum extra Unicode code points that session-level `enrichMcpSearchCandidates`
 * can add to a ready MCP candidate (`runtimeStatus` + clamped 140-cp `invokeHint`
 * + JSON keys/escapes). Reserved during pagination budgeting so Turn-1 pages stay
 * 1:1 aligned with `formatCapabilitySearchResultForModel` without dropping items.
 */
const READY_MCP_ENRICHMENT_RESERVE_CHARS = 220

function needsReadyMcpEnrichmentReserve(candidate: CapabilityCandidate): boolean {
  if (candidate.type !== 'mcp' || !candidate.installed || !candidate.enabled) return false
  if (candidate.nextAction !== undefined && candidate.nextAction !== 'ready') return false
  const record = candidate as unknown as Record<string, unknown>
  return record.invokeHint === undefined
}

/**
 * Enforces the 4,000 Unicode code-point budget (§6.1) on model-visible
 * search candidates so pagination aligns 1:1 with `formatCapabilitySearchResultForModel`.
 */
export function fitCandidatesToTextBudget(
  candidates: readonly CapabilityCandidate[],
  maxChars: number = MAX_SEARCH_RESPONSE_CHARS,
  envelopeReserveChars = 256
): CapabilityCandidate[] {
  const out: CapabilityCandidate[] = []
  const diffs = deriveScopeDiffNotes(candidates as unknown as readonly Record<string, unknown>[])
  let usedChars = Math.max(128, envelopeReserveChars)
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!
    const item = projectCandidateForModel(candidate as unknown as Record<string, unknown>, diffs[i])
    const enrichmentReserve = needsReadyMcpEnrichmentReserve(candidate)
      ? READY_MCP_ENRICHMENT_RESERVE_CHARS
      : 0
    const itemLen =
      codePointLength(JSON.stringify(item)) + enrichmentReserve + (out.length > 0 ? 1 : 0)
    if (out.length > 0 && usedChars + itemLen > maxChars) break
    out.push(candidate)
    usedChars += itemLen
  }
  return out
}

export interface ParsedCapabilitySearchInput {
  readonly runtimeSessionId: string
  readonly mode: 'query' | 'detail' | 'cursor'
  readonly query: string
  readonly type?: PackageType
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

  if (hasDetail && (hasCursor || hasQuery)) {
    throw new Error('功能搜索参数冲突：detail 与 query/cursor 互斥，请单独传入 detail')
  }
  if (hasCursor && (hasDetail || hasQuery || hasFilter)) {
    throw new Error('功能搜索参数冲突：cursor 与 query/detail/过滤参数互斥，请单独传入 cursor')
  }

  if (hasDetail) {
    if (typeof rec.detail !== 'string' || !rec.detail.trim() || rec.detail.length > 200) {
      throw new Error('功能搜索参数无效：detail 必须是非空工具名称字符串')
    }
    const detailRef = rec.detail.trim()
    // Tolerate redundant compatible type hints (e.g. { detail: "module:fastqc", type: "wrapper" }),
    // but reject contradictory type hints (e.g. { detail: "module:fastqc", type: "plugin" }).
    if (rec.type !== undefined) {
      const normalizedType = rec.type === 'connector' ? 'mcp' : rec.type
      if (typeof normalizedType !== 'string' || !VALID_PACKAGE_TYPES.has(normalizedType)) {
        throw new Error('功能搜索参数无效：type 必须是 plugin / skill / mcp / wrapper')
      }
      const cap = parseCapDetailRef(detailRef)
      const impliedType = cap
        ? cap.type.toLowerCase()
        : /^(module|subworkflow|workflow):/i.test(detailRef)
          ? 'wrapper'
          : /^(plugin|skill|mcp|wrapper):/i.exec(detailRef)?.[1]?.toLowerCase()
      if (impliedType && impliedType !== normalizedType) {
        throw new Error(
          `功能搜索参数冲突：detail (${detailRef}) 与 type=${normalizedType} 不一致，请单独传入 detail`
        )
      }
    }
    return {
      runtimeSessionId: sessionId,
      mode: 'detail',
      query: '',
      limit: 1,
      detailRef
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
      limit: DEFAULT_SEARCH_LIMIT,
      cursor: rec.cursor.trim()
    }
  }

  let familyId: string | undefined
  if (rec.familyId !== undefined) {
    if (typeof rec.familyId !== 'string' || !rec.familyId.trim() || rec.familyId.length > 80) {
      throw new Error('功能搜索参数无效：familyId 必须是非空字符串')
    }
    familyId = rec.familyId.trim()
  }

  let normalizedQuery: string
  if (rec.query === undefined || (typeof rec.query === 'string' && !rec.query.trim())) {
    if (!familyId) {
      throw new Error('功能搜索参数无效')
    }
    normalizedQuery = familyId
  } else if (typeof rec.query !== 'string' || rec.query.length > 500) {
    throw new Error('功能搜索参数无效')
  } else {
    normalizedQuery = rec.query.trim()
  }

  let normalizedType: PackageType | undefined
  if (rec.type !== undefined) {
    const rawType = rec.type === 'connector' ? 'mcp' : rec.type
    if (typeof rawType !== 'string' || !VALID_PACKAGE_TYPES.has(rawType)) {
      throw new Error('功能搜索参数无效')
    }
    normalizedType = rawType as PackageType
  }

  let wrapperKind: WrapperKind | undefined
  if (rec.wrapperKind !== undefined) {
    if (
      typeof rec.wrapperKind !== 'string' ||
      !WRAPPER_KINDS.includes(rec.wrapperKind as WrapperKind)
    ) {
      throw new Error('功能搜索参数无效：wrapperKind 仅支持 module、subworkflow 或 workflow')
    }
    wrapperKind = rec.wrapperKind as WrapperKind
  }

  const inputs = parseStringArray(rec.inputs, 'inputs')
  const outputs = parseStringArray(rec.outputs, 'outputs')

  const hasWrapperOnlyParams =
    wrapperKind !== undefined ||
    familyId !== undefined ||
    inputs !== undefined ||
    outputs !== undefined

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
    query: normalizedQuery,
    ...(normalizedType !== undefined ? { type: normalizedType } : {}),
    limit: Math.min(MAX_SEARCH_LIMIT, Number(rec.limit ?? DEFAULT_SEARCH_LIMIT)),
    ...(wrapperKind !== undefined ? { wrapperKind } : {}),
    ...(familyId !== undefined ? { familyId } : {}),
    ...(inputs !== undefined ? { inputs } : {}),
    ...(outputs !== undefined ? { outputs } : {})
  }
}

export interface CapabilitySearchSessionState {
  rememberDetail(sessionId: string, candidate: CapabilityCandidate): string
  getDetail(sessionId: string, detailRef: string): CapabilityDetailSummary | undefined
  invalidate(sessionId?: string): void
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

export function createCapabilitySearchSessionState(
  generationProvider: () => string
): CapabilitySearchSessionState {
  const details = new Map<
    string,
    { sessionId: string; createdAt: number; generation: string; summary: CapabilityDetailSummary }
  >()
  const detailAliases = new Map<string, string>()
  const cursors = new Map<
    string,
    {
      sessionId: string
      createdAt: number
      generation: string
      remaining: CapabilityCandidate[]
      pageSize: number
    }
  >()
  let cursorSeq = 0
  let writeOpsSincePrune = 0

  function prune(force = false): void {
    writeOpsSincePrune += 1
    if (!force && writeOpsSincePrune < 64 && details.size <= 512 && cursors.size <= 128) {
      return
    }
    writeOpsSincePrune = 0
    const now = Date.now()
    const ttl = 10 * 60 * 1000
    for (const [k, v] of details) if (now - v.createdAt > ttl) details.delete(k)
    for (const [k, v] of cursors) if (now - v.createdAt > ttl) cursors.delete(k)
    while (details.size > 512) details.delete(details.keys().next().value!)
    while (cursors.size > 128) cursors.delete(cursors.keys().next().value!)
    for (const [aliasKey, targetKey] of detailAliases) {
      if (!details.has(targetKey)) detailAliases.delete(aliasKey)
    }
  }

  return {
    rememberDetail(sessionId, candidate) {
      prune(false)
      const ref =
        candidate.detailRef ||
        buildDetailRef(generationProvider(), candidate.type, candidate.id, candidate.source)
      const clampedSummary = clampCodePoints(candidate.summary, MAX_DETAIL_SUMMARY_CHARS - 350)
      const cappedTools =
        candidate.tools && candidate.tools.length > 0 ? candidate.tools.slice(0, 16) : undefined
      const canonicalWrapperId =
        candidate.type === 'wrapper' ? formatCanonicalWrapperId(candidate.id) : undefined
      const shortName = formatShortCapabilityName(candidate.type, candidate.id)
      const invoke = buildInvokeGuidance(candidate, canonicalWrapperId)
      let summaryObj: CapabilityDetailSummary = {
        detailRef: ref,
        candidateId: candidate.candidateId,
        type: candidate.type,
        id: candidate.id,
        shortName,
        title: candidate.title,
        summary: clampedSummary,
        version: candidate.version,
        source: candidate.source,
        installed: candidate.installed,
        enabled: candidate.enabled,
        ...(candidate.wrapperKind ? { wrapperKind: candidate.wrapperKind } : {}),
        ...(candidate.familyId ? { familyId: candidate.familyId } : {}),
        ...(candidate.stage ? { stage: candidate.stage } : {}),
        ...(canonicalWrapperId ? { canonicalWrapperId } : {}),
        ...(candidate.useWhen && candidate.useWhen.length > 0
          ? { useWhen: candidate.useWhen.slice(0, 3) }
          : {}),
        ...(candidate.avoidWhen && candidate.avoidWhen.length > 0
          ? { avoidWhen: candidate.avoidWhen.slice(0, 3) }
          : {}),
        ...(candidate.inputs && candidate.inputs.length > 0
          ? { inputs: candidate.inputs.slice(0, 8) }
          : {}),
        ...(candidate.outputs && candidate.outputs.length > 0
          ? { outputs: candidate.outputs.slice(0, 8) }
          : {}),
        ...(candidate.requiredSteps && candidate.requiredSteps.length > 0
          ? { requiredSteps: candidate.requiredSteps.slice(0, 12) }
          : {}),
        ...(candidate.optionalSteps && candidate.optionalSteps.length > 0
          ? { optionalSteps: candidate.optionalSteps.slice(0, 8) }
          : {}),
        ...(candidate.platforms && candidate.platforms.length > 0
          ? { platforms: candidate.platforms.slice(0, 6) }
          : {}),
        ...(candidate.executionLocality ? { executionLocality: candidate.executionLocality } : {}),
        invoke,
        ...(cappedTools ? { tools: cappedTools } : {}),
        ...(candidate.nextAction ? { nextAction: candidate.nextAction } : {})
      }
      const serializedLen = codePointLength(JSON.stringify(summaryObj))
      if (serializedLen > MAX_DETAIL_SUMMARY_CHARS) {
        const overflow = serializedLen - MAX_DETAIL_SUMMARY_CHARS
        const nextLen = Math.max(40, codePointLength(summaryObj.summary) - overflow - 4)
        summaryObj = {
          ...summaryObj,
          summary: clampCodePoints(summaryObj.summary, nextLen)
        }
      }
      const primaryKey = `${sessionId}\0${ref}`
      details.set(primaryKey, {
        sessionId,
        createdAt: Date.now(),
        generation: sanitizeDetailRefGeneration(generationProvider()),
        summary: summaryObj
      })
      const kind = candidate.wrapperKind ?? candidate.type
      const putAlias = (alias: string, overwrite = true): void => {
        const key = `${sessionId}\0${alias.toLowerCase()}`
        if (overwrite || !detailAliases.has(key)) detailAliases.set(key, primaryKey)
      }
      putAlias(`${kind}:${shortName}`)
      putAlias(`${candidate.type}:${shortName}`)
      putAlias(candidate.id)
      if (canonicalWrapperId) putAlias(canonicalWrapperId)
      putAlias(shortName, false)
      return ref
    },
    getDetail(sessionId, detailRef) {
      prune()
      const currentGen = sanitizeDetailRefGeneration(generationProvider())
      const trimmed = detailRef.trim()
      const cap = parseCapDetailRef(trimmed)
      if (cap && cap.generation !== currentGen) {
        return undefined
      }
      const direct = details.get(`${sessionId}\0${trimmed}`)
      if (direct && direct.generation === currentGen) return direct.summary
      const lower = trimmed.toLowerCase()
      const targetKey =
        detailAliases.get(`${sessionId}\0${lower}`) ??
        detailAliases.get(`${sessionId}\0${lower.replace(/\//g, '-')}`)
      const aliased = targetKey ? details.get(targetKey) : undefined
      return aliased && aliased.generation === currentGen ? aliased.summary : undefined
    },
    invalidate(sessionId) {
      if (!sessionId) {
        details.clear()
        detailAliases.clear()
        cursors.clear()
        return
      }
      const prefix = `${sessionId}\0`
      for (const k of [...details.keys()]) if (k.startsWith(prefix)) details.delete(k)
      for (const k of [...detailAliases.keys()]) if (k.startsWith(prefix)) detailAliases.delete(k)
      for (const [k, v] of [...cursors.entries()]) {
        if (v.sessionId === sessionId) cursors.delete(k)
      }
    },
    createCursor(sessionId, remaining, pageSize) {
      prune()
      cursorSeq += 1
      const token = `cur_${Date.now().toString(36)}_${cursorSeq.toString(36)}`
      cursors.set(`${sessionId}\0${token}`, {
        sessionId,
        createdAt: Date.now(),
        generation: sanitizeDetailRefGeneration(generationProvider()),
        remaining: [...remaining],
        pageSize
      })
      return token
    },
    consumeCursor(sessionId, cursor) {
      prune()
      const key = `${sessionId}\0${cursor}`
      const entry = cursors.get(key)
      if (!entry) return undefined
      cursors.delete(key)
      if (entry.generation !== sanitizeDetailRefGeneration(generationProvider())) {
        return undefined
      }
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
