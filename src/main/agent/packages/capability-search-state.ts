/**
 * Capability Search Input Parsing, Detail Reference Scoring & Session State.
 *
 * Model serialization & Unicode code-point budgeting live in
 * `./capability-search-formatter.ts` and are re-exported here for API parity.
 */

import { codePointLength } from '../engine/phi-extension/lib/capability-text-utils'
import type { WrapperKind } from './capability-index-store'
import {
  clampCodePoints,
  fitCandidatesToTextBudget,
  formatCanonicalWrapperId,
  formatCapabilitySearchResultForModel,
  formatShortCapabilityName,
  MAX_DETAIL_SUMMARY_CHARS,
  MAX_SEARCH_RESPONSE_CHARS
} from './capability-search-formatter'
import type { CapabilityCandidate, CapabilityDetailSummary } from './capability-service-types'
import type { PackageType } from './manifest'

export {
  codePointLength,
  fitCandidatesToTextBudget,
  formatCanonicalWrapperId,
  formatCapabilitySearchResultForModel,
  formatShortCapabilityName,
  MAX_DETAIL_SUMMARY_CHARS,
  MAX_SEARCH_RESPONSE_CHARS
}

export const WRAPPER_KINDS: readonly WrapperKind[] = ['module', 'subworkflow', 'workflow']
export const DEFAULT_SEARCH_LIMIT = 10
export const MAX_SEARCH_LIMIT = 20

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
  const cap = parseCapDetailRef(rawTarget)
  if (cap) {
    if (cap.source) {
      const candSrc = candidate.source ? sanitizeDetailRefToken(candidate.source).toLowerCase() : ''
      if (!candSrc || candSrc !== cap.source.toLowerCase()) return 0
    }
    q = `${cap.type}:${cap.id}`.toLowerCase()
  }
  const qHyphen = q.indexOf('/') !== -1 ? q.replace(/\//g, '-') : q
  const typeLower = candidate.type.toLowerCase()
  const idLower = candidate.id.trim().toLowerCase()
  const shortName = formatShortCapabilityName(candidate.type, candidate.id).toLowerCase()
  const kind = (candidate.wrapperKind ?? candidate.type).toLowerCase()
  if (
    q === idLower ||
    qHyphen === idLower ||
    q === `${kind}:${shortName}` ||
    qHyphen === `${kind}:${shortName}` ||
    q === `${typeLower}:${shortName}` ||
    qHyphen === `${typeLower}:${shortName}` ||
    q === `${typeLower}:${idLower}` ||
    qHyphen === `${typeLower}:${idLower}`
  ) {
    return 3
  }
  if (candidate.type === 'wrapper') {
    const canonical = formatCanonicalWrapperId(candidate.id)?.toLowerCase()
    if (canonical && (q === canonical || qHyphen === canonical)) return 3
  }
  return q === shortName || qHyphen === shortName ? 2 : 0
}

function isGuidanceReady(candidate: CapabilityCandidate): boolean {
  return (
    candidate.installed &&
    candidate.enabled &&
    candidate.nextAction !== 'install' &&
    candidate.nextAction !== 'enable' &&
    candidate.nextAction !== 'authenticate'
  )
}

function buildWrapperInvokeGuidance(
  candidate: CapabilityCandidate,
  ready: boolean,
  canonicalWrapperId?: string
): string {
  const target = canonicalWrapperId || candidate.id
  if (ready) {
    return `Delegate execution to Wrapper for "${target}" (wrapper_inspect then wrapper_run; Phi provisions Nextflow/containers automatically even if nextflow is absent from interactive bash PATH).`
  }
  if (candidate.installed) {
    return `Enable via capability_install({ candidateId: "${candidate.candidateId}", reason: "..." }), then run via Wrapper ("${target}").`
  }
  const familyHint = candidate.familyId
    ? ` Once ${candidate.familyId} is installed, other ${candidate.familyId} subcommands can be wrapped or run directly in the environment without re-searching.`
    : ''
  return `Install via capability_install({ candidateId: "${candidate.candidateId}", reason: "..." }), then run via Wrapper ("${target}").${familyHint}`
}

function buildInvokeGuidance(candidate: CapabilityCandidate, canonicalWrapperId?: string): string {
  const ready = isGuidanceReady(candidate)
  if (candidate.type === 'wrapper') {
    return buildWrapperInvokeGuidance(candidate, ready, canonicalWrapperId)
  }
  if (candidate.type === 'skill') {
    if (ready) return `Read skill://${candidate.id} and follow its instructions.`
    const verb = candidate.installed ? 'Enable' : 'Install'
    return `${verb} via capability_install({ candidateId: "${candidate.candidateId}", reason: "..." }), then read skill://${candidate.id}.`
  }
  if (candidate.type === 'mcp') {
    if (ready) {
      return `Activate via capability_activate({ servers: ["${candidate.id}"] }) to expose its tools, then call them directly.`
    }
    const action = candidate.nextAction === 'authenticate' ? 'Authenticate' : 'Install/enable'
    return `${action} via capability_install({ candidateId: "${candidate.candidateId}", reason: "..." }), then call capability_activate({ servers: ["${candidate.id}"] }).`
  }
  if (ready) {
    return `Delegate to the installed ${candidate.title || candidate.id} specialist directly.`
  }
  const verb = candidate.installed ? 'Enable' : 'Install'
  return `${verb} via capability_install({ candidateId: "${candidate.candidateId}", reason: "..." }) to enable this plugin.`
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

function parseDetailModeInput(
  sessionId: string,
  rec: Record<string, unknown>
): ParsedCapabilitySearchInput {
  if (typeof rec.detail !== 'string' || !rec.detail.trim() || rec.detail.length > 200) {
    throw new Error('功能搜索参数无效：detail 必须是非空工具名称字符串')
  }
  const detailRef = rec.detail.trim()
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
    return parseDetailModeInput(sessionId, rec)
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

function buildDetailSummaryObject(
  ref: string,
  candidate: CapabilityCandidate,
  canonicalWrapperId: string | undefined,
  shortName: string
): CapabilityDetailSummary {
  const clampedSummary = clampCodePoints(candidate.summary, MAX_DETAIL_SUMMARY_CHARS - 350)
  const sliceIf = <T>(arr: readonly T[] | undefined, max: number): T[] | undefined =>
    arr && arr.length > 0 ? arr.slice(0, max) : undefined
  const out: Record<string, unknown> = {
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
    invoke: buildInvokeGuidance(candidate, canonicalWrapperId)
  }
  const optionalScalars: Array<[string, unknown]> = [
    ['wrapperKind', candidate.wrapperKind],
    ['familyId', candidate.familyId],
    ['stage', candidate.stage],
    ['canonicalWrapperId', canonicalWrapperId],
    ['executionLocality', candidate.executionLocality],
    ['nextAction', candidate.nextAction]
  ]
  for (const [k, v] of optionalScalars) if (v) out[k] = v
  const optionalLists: Array<[string, readonly unknown[] | undefined, number]> = [
    ['useWhen', candidate.useWhen, 3],
    ['avoidWhen', candidate.avoidWhen, 3],
    ['inputs', candidate.inputs, 8],
    ['outputs', candidate.outputs, 8],
    ['requiredSteps', candidate.requiredSteps, 12],
    ['optionalSteps', candidate.optionalSteps, 8],
    ['platforms', candidate.platforms, 6],
    ['tools', candidate.tools, 16]
  ]
  for (const [k, v, max] of optionalLists) {
    const sliced = sliceIf(v, max)
    if (sliced) out[k] = sliced
  }
  const summaryObj = out as unknown as CapabilityDetailSummary
  const serializedLen = codePointLength(JSON.stringify(summaryObj))
  if (serializedLen <= MAX_DETAIL_SUMMARY_CHARS) return summaryObj
  const overflow = serializedLen - MAX_DETAIL_SUMMARY_CHARS
  const nextLen = Math.max(40, codePointLength(summaryObj.summary) - overflow - 4)
  return { ...summaryObj, summary: clampCodePoints(summaryObj.summary, nextLen) }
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
      const canonicalWrapperId =
        candidate.type === 'wrapper' ? formatCanonicalWrapperId(candidate.id) : undefined
      const shortName = formatShortCapabilityName(candidate.type, candidate.id)
      const summaryObj = buildDetailSummaryObject(ref, candidate, canonicalWrapperId, shortName)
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
      let targetKey = detailAliases.get(`${sessionId}\0${lower}`)
      if (!targetKey && lower.indexOf('/') !== -1) {
        targetKey = detailAliases.get(`${sessionId}\0${lower.replace(/\//g, '-')}`)
      }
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
      for (const k of details.keys()) if (k.startsWith(prefix)) details.delete(k)
      for (const k of detailAliases.keys()) if (k.startsWith(prefix)) detailAliases.delete(k)
      for (const [k, v] of cursors.entries()) {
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
