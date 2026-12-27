/**
 * Cached semver constraint evaluation and capability reference matching
 * for `method-constraints.ts` (§3.1, §3.4, §5.1).
 *
 * Pure TypeScript module inside `phi-extension/lib`.
 */

import type { PlanCapabilityRef } from '../../../../../shared/planRunTypes'

type SemverTuple = readonly [number, number, number]
type SemverOperator = '>=' | '>' | '<=' | '<' | '=' | '==' | '^' | '~'

interface CompiledSemverClause {
  readonly raw: string
  readonly op?: SemverOperator
  readonly tuple?: SemverTuple
}

const MAX_SEMVER_CACHE_SIZE = 256
const semverTupleCache = new Map<string, SemverTuple | null>()
const constraintClausesCache = new Map<string, readonly CompiledSemverClause[]>()
const SEMVER_TUPLE_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/u
const SEMVER_OP_RE = /^(>=|<=|>|<|==|=|\^|~)\s*(.+)$/u

function parseSemverTuple(raw: string): SemverTuple | undefined {
  const trimmed = raw.trim()
  const cached = semverTupleCache.get(trimmed)
  if (cached !== undefined) return cached ?? undefined
  const m = SEMVER_TUPLE_RE.exec(trimmed)
  const parsed: SemverTuple | null = m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null
  if (semverTupleCache.size >= MAX_SEMVER_CACHE_SIZE) {
    const oldest = semverTupleCache.keys().next().value
    if (oldest !== undefined) semverTupleCache.delete(oldest)
  }
  semverTupleCache.set(trimmed, parsed)
  return parsed ?? undefined
}

function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a[0] !== b[0]) return a[0] - b[0]
  if (a[1] !== b[1]) return a[1] - b[1]
  return a[2] - b[2]
}

function compileSingleClause(rawClause: string): CompiledSemverClause {
  const trimmed = rawClause.trim()
  const opMatch = SEMVER_OP_RE.exec(trimmed)
  if (!opMatch) {
    return { raw: trimmed, tuple: parseSemverTuple(trimmed) }
  }
  return {
    raw: trimmed,
    op: opMatch[1] as SemverOperator,
    tuple: parseSemverTuple(opMatch[2]!)
  }
}

function getCompiledConstraintClauses(constraintTrimmed: string): readonly CompiledSemverClause[] {
  const cached = constraintClausesCache.get(constraintTrimmed)
  if (cached !== undefined) return cached
  const tokens = constraintTrimmed
    .replace(/(>=|<=|>|<|==|=|\^|~)\s+/gu, '$1')
    .split(/[\s,]+/u)
    .filter(Boolean)
  const compiled = tokens.map(compileSingleClause)
  if (constraintClausesCache.size >= MAX_SEMVER_CACHE_SIZE) {
    const oldest = constraintClausesCache.keys().next().value
    if (oldest !== undefined) constraintClausesCache.delete(oldest)
  }
  constraintClausesCache.set(constraintTrimmed, compiled)
  return compiled
}

function evaluateCaretClause(
  actualTuple: SemverTuple,
  expTuple: SemverTuple,
  cmp: number
): boolean {
  if (cmp < 0) return false
  if (expTuple[0] > 0) return actualTuple[0] === expTuple[0]
  if (expTuple[1] > 0) return actualTuple[0] === 0 && actualTuple[1] === expTuple[1]
  return actualTuple[0] === 0 && actualTuple[1] === 0 && actualTuple[2] === expTuple[2]
}

function evaluateCompiledClause(
  clause: CompiledSemverClause,
  actualTuple: SemverTuple,
  actualRaw: string
): boolean {
  if (!clause.raw || clause.raw === actualRaw) return true
  if (!clause.tuple) return false
  const cmp = compareSemver(actualTuple, clause.tuple)
  if (!clause.op || clause.op === '=' || clause.op === '==') return cmp === 0
  if (clause.op === '>=') return cmp >= 0
  if (clause.op === '>') return cmp > 0
  if (clause.op === '<=') return cmp <= 0
  if (clause.op === '<') return cmp < 0
  if (clause.op === '^') return evaluateCaretClause(actualTuple, clause.tuple, cmp)
  if (clause.op === '~') {
    return cmp >= 0 && actualTuple[0] === clause.tuple[0] && actualTuple[1] === clause.tuple[1]
  }
  return false
}

function versionConstraintMatches(
  expectedConstraint: string,
  actualVersion: string | undefined
): boolean {
  if (!actualVersion) return false
  const v = actualVersion.trim()
  if (!v) return false
  const c = expectedConstraint.trim()
  if (c === v) return true
  const actualTuple = parseSemverTuple(v)
  if (!actualTuple) return false
  const clauses = getCompiledConstraintClauses(c)
  if (clauses.length === 0) return false
  for (let i = 0; i < clauses.length; i += 1) {
    if (!evaluateCompiledClause(clauses[i]!, actualTuple, v)) return false
  }
  return true
}

function strictFieldsMatch(
  expected: PlanCapabilityRef,
  actual: PlanCapabilityRef,
  effectiveActualVersion: string | undefined
): boolean {
  if (expected.source && actual.source !== expected.source) return false
  if (expected.packageId && actual.packageId !== expected.packageId) return false
  if (expected.entryFingerprint && actual.entryFingerprint !== expected.entryFingerprint) {
    return false
  }
  if (
    expected.versionConstraint &&
    !versionConstraintMatches(expected.versionConstraint, effectiveActualVersion)
  ) {
    return false
  }
  return true
}

function broadFieldsMatch(
  expected: PlanCapabilityRef,
  actual: PlanCapabilityRef,
  effectiveActualVersion: string | undefined
): boolean {
  if (expected.source && actual.source && expected.source !== actual.source) return false
  if (expected.packageId && actual.packageId && expected.packageId !== actual.packageId) {
    return false
  }
  if (
    expected.entryFingerprint &&
    actual.entryFingerprint &&
    expected.entryFingerprint !== actual.entryFingerprint
  ) {
    return false
  }
  if (
    expected.versionConstraint &&
    effectiveActualVersion &&
    !versionConstraintMatches(expected.versionConstraint, effectiveActualVersion)
  ) {
    return false
  }
  return true
}

export function capabilityRefsMatch(
  expected: PlanCapabilityRef,
  actual: PlanCapabilityRef | undefined,
  mode: 'strict' | 'broad' = 'strict',
  actualVersion?: string
): boolean {
  if (!actual || expected.kind !== actual.kind) return false
  if (expected.kind === 'mcp') {
    return expected.server === actual.server && expected.tool === actual.tool
  }
  if (expected.id && actual.id !== expected.id) return false
  const effectiveActualVersion = actualVersion ?? actual.versionConstraint
  return mode === 'strict'
    ? strictFieldsMatch(expected, actual, effectiveActualVersion)
    : broadFieldsMatch(expected, actual, effectiveActualVersion)
}
