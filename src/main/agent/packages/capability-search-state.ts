/**
 * Capability Search Input Parsing, Text Budgeting & Session State.
 *
 * Extracted from `wrapper-typed-search.ts` to keep wrapper ranking and
 * request/session state management cleanly separated under the 1,000-line ceiling.
 */

import type { WrapperKind } from './capability-index-store'
import type { CapabilityCandidate, CapabilityDetailSummary } from './capability-service-types'
import type { PackageType } from './manifest'

export const WRAPPER_KINDS: readonly WrapperKind[] = ['module', 'subworkflow', 'workflow']
export const MAX_SEARCH_RESPONSE_CHARS = 4000
export const MAX_DETAIL_SUMMARY_CHARS = 2000

export function buildDetailRef(generation: string, type: string, id: string): string {
  const safeGen = generation.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 24) || 'gen0'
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

/** Scores direct 1-step `detail` target matching (3 = exact kind/ID match, 2 = bare shortName match, 0 = none). */
export function scoreDirectDetailTarget(
  rawTarget: string,
  candidate: { type: string; id: string; wrapperKind?: string }
): number {
  let q = rawTarget.trim().toLowerCase()
  if (!q) return 0
  // Support generation-bound `cap:<indexGeneration>:<type>:<id>` refs across cache expiry/compaction.
  const capMatch = /^cap:[^:]+:([^:]+):(.+)$/.exec(q)
  if (capMatch) {
    q = `${capMatch[1]}:${capMatch[2]}`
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

/**
 * Compact model-facing JSON formatter for `capability_search`:
 * - Turn 1 list: up to 10 names ONLY (`"module:samtools-sort"`, `"subworkflow:bam-stats-samtools"`, etc.) — zero summary/UUID/detailRef bloat.
 * - Family browse: `{ family, candidates: ["module:<family>-<op>", ...] }` ONLY — exact detail-ready names, no `nextCursor`.
 * - Turn 2 detail: `{ name, kind, description, invoke, candidateId?, tools? }` ONLY.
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
    const out: Record<string, unknown> = {
      name,
      kind: typeof d.wrapperKind === 'string' ? d.wrapperKind : type,
      description: typeof d.summary === 'string' ? d.summary : '',
      ...(typeof d.invoke === 'string' ? { invoke: d.invoke } : {}),
      ...(typeof d.candidateId === 'string' ? { candidateId: d.candidateId } : {}),
      ...(Array.isArray(d.tools) && d.tools.length > 0 ? { tools: d.tools } : {})
    }
    return JSON.stringify(out)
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
    const out: Record<string, unknown> = {
      family: fam,
      candidates: ov.operations.map((op) => {
        const short = formatShortCapabilityName('wrapper', op)
        return short === fam || short.startsWith(`${fam}-`)
          ? `module:${short}`
          : `module:${fam}-${short}`
      }),
      ...(typeof res.notice === 'string' && res.notice ? { notice: res.notice } : {}),
      ...(Array.isArray(res.errors) && res.errors.length > 0 ? { errors: res.errors } : {})
    }
    return JSON.stringify(out)
  }
  const rawCandidates = Array.isArray(res.candidates) ? res.candidates : []
  const candidates = rawCandidates.map((item) => {
    if (typeof item === 'string') return item
    if (!item || typeof item !== 'object') return String(item)
    const c = item as Record<string, unknown>
    const type = typeof c.type === 'string' ? c.type : 'wrapper'
    const id = typeof c.id === 'string' ? c.id : ''
    const kind = typeof c.wrapperKind === 'string' ? c.wrapperKind : type
    return `${kind}:${formatShortCapabilityName(type, id)}`
  })
  const out: Record<string, unknown> = {
    candidates,
    ...(typeof res.didYouMeanFamily === 'string' ? { didYouMeanFamily: res.didYouMeanFamily } : {}),
    ...(typeof res.nextCursor === 'string' ? { nextCursor: res.nextCursor } : {}),
    ...(typeof res.notice === 'string' && res.notice ? { notice: res.notice } : {}),
    ...(Array.isArray(res.errors) && res.errors.length > 0 ? { errors: res.errors } : {})
  }
  return JSON.stringify(out)
}

/**
 * Enforces the 4,000-character JSON-safe text budget on Turn-1 compact
 * name-only search candidates without prematurely truncating a 10-item page.
 */
export function fitCandidatesToTextBudget(
  candidates: readonly CapabilityCandidate[],
  maxChars: number = MAX_SEARCH_RESPONSE_CHARS
): CapabilityCandidate[] {
  const out: CapabilityCandidate[] = []
  let used = 128 // reserve overhead for envelope fields
  for (const candidate of candidates) {
    const kind = candidate.wrapperKind ?? candidate.type
    const cost = kind.length + formatShortCapabilityName(candidate.type, candidate.id).length + 6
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

  if (hasDetail && (hasCursor || hasQuery || hasFilter)) {
    throw new Error('功能搜索参数冲突：detail 与 query/cursor/过滤参数互斥，请单独传入 detail')
  }
  if (hasCursor && (hasDetail || hasQuery || hasFilter)) {
    throw new Error('功能搜索参数冲突：cursor 与 query/detail/过滤参数互斥，请单独传入 cursor')
  }

  if (hasDetail) {
    if (typeof rec.detail !== 'string' || !rec.detail.trim() || rec.detail.length > 200) {
      throw new Error('功能搜索参数无效：detail 必须是非空工具名称字符串')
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
      limit: 10,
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
    query: normalizedQuery,
    ...(normalizedType !== undefined ? { type: normalizedType } : {}),
    limit: Math.min(20, Number(rec.limit ?? 10)),
    ...(wrapperKind !== undefined ? { wrapperKind } : {}),
    ...(familyId !== undefined ? { familyId } : {}),
    ...(inputs !== undefined ? { inputs } : {}),
    ...(outputs !== undefined ? { outputs } : {})
  }
}

export interface CapabilitySearchSessionState {
  rememberDetail(sessionId: string, candidate: CapabilityCandidate): string
  getDetail(sessionId: string, detailRef: string): CapabilityDetailSummary | undefined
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
    { sessionId: string; createdAt: number; summary: CapabilityDetailSummary }
  >()
  const detailAliases = new Map<string, string>()
  const cursors = new Map<
    string,
    { sessionId: string; createdAt: number; remaining: CapabilityCandidate[]; pageSize: number }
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
        candidate.detailRef || buildDetailRef(generationProvider(), candidate.type, candidate.id)
      const clampedSummary =
        candidate.summary.length > MAX_DETAIL_SUMMARY_CHARS - 300
          ? `${candidate.summary.slice(0, MAX_DETAIL_SUMMARY_CHARS - 301).trimEnd()}…`
          : candidate.summary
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
        ...(canonicalWrapperId ? { canonicalWrapperId } : {}),
        invoke,
        ...(cappedTools ? { tools: cappedTools } : {}),
        ...(candidate.nextAction ? { nextAction: candidate.nextAction } : {})
      }
      if (clampedSummary.length + invoke.length > MAX_DETAIL_SUMMARY_CHARS - 480) {
        const serializedLen = JSON.stringify(summaryObj).length
        if (serializedLen > MAX_DETAIL_SUMMARY_CHARS) {
          const overflow = serializedLen - MAX_DETAIL_SUMMARY_CHARS
          const nextLen = Math.max(40, summaryObj.summary.length - overflow - 4)
          summaryObj = {
            ...summaryObj,
            summary: `${summaryObj.summary.slice(0, nextLen).trimEnd()}…`
          }
        }
      }
      const primaryKey = `${sessionId}\0${ref}`
      details.set(primaryKey, {
        sessionId,
        createdAt: Date.now(),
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
      const trimmed = detailRef.trim()
      const direct = details.get(`${sessionId}\0${trimmed}`)
      if (direct) return direct.summary
      const lower = trimmed.toLowerCase()
      const targetKey =
        detailAliases.get(`${sessionId}\0${lower}`) ??
        detailAliases.get(`${sessionId}\0${lower.replace(/\//g, '-')}`)
      return targetKey ? details.get(targetKey)?.summary : undefined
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
      const key = `${sessionId}\0${cursor}`
      const entry = cursors.get(key)
      if (!entry) return undefined
      cursors.delete(key)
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
