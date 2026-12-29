/**
 * Whether an existing environment already provides requested package specs.
 * Shared by local project-environment reuse and remote superset reuse so both
 * sides make the same decision for the same request.
 */

export interface ParsedSpec {
  readonly channel?: string
  readonly name: string
  readonly constraint: string
}

function normalizeSpecConstraint(rawConstraint: string, normalizePep503: boolean): string {
  const trimmed = rawConstraint.trim()
  if (!trimmed) return ''
  // In conda MatchSpec (`python 3.12.*`, `r-base *`), whitespace before a version/glob acts as `=`.
  const withImplicitEq =
    !normalizePep503 && /^[0-9*]/.test(trimmed) && /^\s/.test(rawConstraint)
      ? `=${trimmed}`
      : trimmed
  const compact = withImplicitEq.replace(/\s+/g, '')
  if (!normalizePep503) {
    if (compact === '*' || compact === '=*' || compact === '==*') return ''
    // `pkg=1.2.*` and `pkg=1.2` denote the same conda version prefix (when no build string follows).
    const prefixWildcard = /^(=+)([0-9A-Za-z._-]+)\.\*$/.exec(compact)
    if (prefixWildcard && prefixWildcard[1] === '=') {
      return `=${prefixWildcard[2]}`
    }
  }
  return compact
}

function isSpecDelimiterChar(code: number): boolean {
  return (
    code <= 32 ||
    code === 61 || // =
    code === 60 || // <
    code === 62 || // >
    code === 33 || // !
    code === 126 || // ~
    code === 44 || // ,
    code === 91 // [
  )
}

function isSpecNameChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 46 ||
    code === 95 ||
    code === 45
  )
}

/**
 * Computes the 32-bit FNV-1a hash of the normalized spec name in `raw[start..end)`
 * in place with zero substring/regex allocation. Honors PEP 503 `[-_.]+ -> '-'` folding.
 */
function hashSpecNameSpan(
  raw: string,
  start: number,
  end: number,
  normalizePep503: boolean
): number {
  let h = 0x811c9dc5
  if (!normalizePep503) {
    for (let i = start; i < end; i += 1) {
      let c = raw.charCodeAt(i)
      if (c >= 65 && c <= 90) c += 32
      h ^= c
      h = Math.imul(h, 0x01000193)
    }
    return h >>> 0
  }
  let prevSep = false
  for (let i = start; i < end; i += 1) {
    let c = raw.charCodeAt(i)
    if (c === 45 || c === 95 || c === 46) {
      if (prevSep) continue
      prevSep = true
      c = 45
    } else {
      prevSep = false
      if (c >= 65 && c <= 90) c += 32
    }
    h ^= c
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

function bloomAddHash(bloom: Uint8Array, h: number): void {
  const b1 = h & 2047
  const b2 = (h >>> 11) & 2047
  bloom[b1 >>> 3]! |= 1 << (b1 & 7)
  bloom[b2 >>> 3]! |= 1 << (b2 & 7)
}

function bloomMayContainHash(bloom: Uint8Array, h: number): boolean {
  const b1 = h & 2047
  if ((bloom[b1 >>> 3]! & (1 << (b1 & 7))) === 0) return false
  const b2 = (h >>> 11) & 2047
  return (bloom[b2 >>> 3]! & (1 << (b2 & 7))) !== 0
}

function locateSpecNameBounds(raw: string): { start: number; end: number } | undefined {
  const len = raw.length
  let start = 0
  while (start < len && raw.charCodeAt(start) <= 32) start += 1
  if (start >= len) return undefined

  let end = start
  while (end < len && isSpecNameChar(raw.charCodeAt(end))) end += 1
  if (
    end > start &&
    end + 1 < len &&
    raw.charCodeAt(end) === 58 &&
    raw.charCodeAt(end + 1) === 58
  ) {
    start = end + 2
    while (start < len && raw.charCodeAt(start) <= 32) start += 1
    end = start
    while (end < len && isSpecNameChar(raw.charCodeAt(end))) end += 1
  }
  if (end === start) return undefined
  if (end < len && !isSpecDelimiterChar(raw.charCodeAt(end))) return undefined
  return { start, end }
}

/** Extracts normalized spec package name without regex allocation. */
export function extractNormalizedSpecName(
  raw: string,
  normalizePep503 = false
): string | undefined {
  const bounds = locateSpecNameBounds(raw)
  if (!bounds) return undefined
  const sliced =
    bounds.start === 0 && bounds.end === raw.length ? raw : raw.slice(bounds.start, bounds.end)
  const lower = sliced.toLowerCase()
  return normalizePep503 ? lower.replace(/[-_.]+/g, '-') : lower
}

/**
 * Single-pass zero-allocation name-span + Bloom probe. Slices and lowercases the
 * package name ONLY when both Bloom bits match a compiled required target.
 */
function probeAndSliceMatchingSpecName(
  raw: string,
  normalizePep503: boolean,
  bloom: Uint8Array
): string | undefined {
  const bounds = locateSpecNameBounds(raw)
  if (!bounds) return undefined
  const h = hashSpecNameSpan(raw, bounds.start, bounds.end, normalizePep503)
  if (!bloomMayContainHash(bloom, h)) return undefined
  const sliced =
    bounds.start === 0 && bounds.end === raw.length ? raw : raw.slice(bounds.start, bounds.end)
  const lower = sliced.toLowerCase()
  return normalizePep503 ? lower.replace(/[-_.]+/g, '-') : lower
}

function parsePackageSpec(raw: string, normalizePep503: boolean): ParsedSpec | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  let channel: string | undefined
  let body = trimmed
  const channelSep = body.indexOf('::')
  if (channelSep > 0) {
    channel = body.slice(0, channelSep).trim().toLowerCase()
    body = body.slice(channelSep + 2).trim()
  }
  let nameEnd = 0
  while (nameEnd < body.length && isSpecNameChar(body.charCodeAt(nameEnd))) nameEnd += 1
  if (nameEnd === 0) return undefined
  const rawName = (nameEnd === body.length ? body : body.slice(0, nameEnd)).toLowerCase()
  const name = normalizePep503 ? rawName.replace(/[-_.]+/g, '-') : rawName
  const constraint =
    nameEnd === body.length ? '' : normalizeSpecConstraint(body.slice(nameEnd), normalizePep503)
  return { ...(channel ? { channel } : {}), name, constraint }
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

const R_VERSION_SEGMENTS_CACHE_MAX = 4096
const rVersionSegmentsCache = new Map<string, number[] | null>()

const R_CONSTRAINT_CACHE_MAX = 2048
type ParsedRClause =
  | { readonly kind: 'any' }
  | { readonly kind: 'invalid' }
  | {
      readonly kind: 'eq' | 'eqeq' | 'neq'
      readonly rhs: string
      readonly isPrefix: boolean
      readonly cleanRhs: string
    }
  | {
      readonly kind: 'ord'
      readonly op: '>=' | '<=' | '>' | '<' | '~='
      readonly rhs: string
      readonly upper?: string
    }

type ParsedRConstraint = {
  readonly alwaysTrue: boolean
  readonly branches: readonly (readonly ParsedRClause[])[]
}
const rConstraintCache = new Map<string, ParsedRConstraint>()

export const R_OR_BIOC_SPEC_RE = /^(?:[^:\s]+::)?(?:r-base\b|r-|bioconductor-)/i

/** True when a conda match spec targets R (`r-base`, `r-*`) or Bioconductor (`bioconductor-*`). */
export function isROrBiocPackageSpec(spec: string): boolean {
  return R_OR_BIOC_SPEC_RE.test(spec.trim())
}

/** True when `packages` is a non-empty string array where every spec is an R/Bioconductor spec. */
export function isPureRPackageBatch(packages: unknown): packages is string[] {
  if (!Array.isArray(packages) || packages.length === 0) return false
  for (let i = 0; i < packages.length; i += 1) {
    const pkg = packages[i]
    if (typeof pkg !== 'string' || !R_OR_BIOC_SPEC_RE.test(pkg.trim())) return false
  }
  return true
}

function parseRVersionSegmentsUncached(version: string): number[] | null {
  const len = version.length
  let start = 0
  let end = len
  while (start < end && version.charCodeAt(start) <= 32) start += 1
  while (end > start && version.charCodeAt(end - 1) <= 32) end -= 1
  if (start === end) return null

  const segments: number[] = []
  let num = 0
  let hasDigit = false
  for (let i = start; i < end; i += 1) {
    const code = version.charCodeAt(i)
    if (code >= 48 && code <= 57) {
      num = num * 10 + (code - 48)
      hasDigit = true
    } else if (code === 46 || code === 45) {
      if (!hasDigit) return null
      segments.push(num)
      num = 0
      hasDigit = false
    } else {
      return null
    }
  }
  if (!hasDigit) return null
  segments.push(num)
  return segments
}

function parseRVersionSegments(version: string): number[] | undefined {
  const cached = rVersionSegmentsCache.get(version)
  if (cached !== undefined) return cached ?? undefined
  const parsed = parseRVersionSegmentsUncached(version)
  if (rVersionSegmentsCache.size >= R_VERSION_SEGMENTS_CACHE_MAX) {
    rVersionSegmentsCache.clear()
  }
  rVersionSegmentsCache.set(version, parsed)
  return parsed ?? undefined
}

function scanNextVersionSegment(
  str: string,
  pos: number,
  end: number
): { value: number; nextPos: number } | null {
  let val = 0
  let hasDigit = false
  let i = pos
  while (i < end) {
    const c = str.charCodeAt(i)
    if (c >= 48 && c <= 57) {
      val = val * 10 + (c - 48)
      hasDigit = true
      i += 1
    } else if (c === 46 || c === 45) {
      if (!hasDigit) return null
      i += 1
      if (i === end) return null
      break
    } else {
      return null
    }
  }
  return hasDigit ? { value: val, nextPos: i } : null
}

/** Compare two CRAN / R package versions (`0.8-1` === `0.8.1`). Returns NaN if non-numeric. */
export function compareRVersion(left: string, right: string): number {
  if (left === right) return 0
  let i = 0
  let j = 0
  let lEnd = left.length
  let rEnd = right.length
  while (i < lEnd && left.charCodeAt(i) <= 32) i += 1
  while (j < rEnd && right.charCodeAt(j) <= 32) j += 1
  while (lEnd > i && left.charCodeAt(lEnd - 1) <= 32) lEnd -= 1
  while (rEnd > j && right.charCodeAt(rEnd - 1) <= 32) rEnd -= 1
  if (i === lEnd || j === rEnd) {
    return i === lEnd && j === rEnd ? 0 : Number.NaN
  }

  let res = 0
  while (i < lEnd || j < rEnd) {
    let a = 0
    if (i < lEnd) {
      const segA = scanNextVersionSegment(left, i, lEnd)
      if (!segA) return compareRVersionFallback(left, right)
      a = segA.value
      i = segA.nextPos
    }
    let b = 0
    if (j < rEnd) {
      const segB = scanNextVersionSegment(right, j, rEnd)
      if (!segB) return compareRVersionFallback(left, right)
      b = segB.value
      j = segB.nextPos
    }
    if (res === 0 && a !== b) {
      res = a < b ? -1 : 1
    }
  }
  return res
}

function compareRVersionFallback(left: string, right: string): number {
  const normA = left.trim().replace(/-/g, '.')
  const normB = right.trim().replace(/-/g, '.')
  return normA === normB ? 0 : Number.NaN
}

function hasRVersionPrefix(actual: string, prefix: string): boolean {
  const a = parseRVersionSegments(actual)
  const p = parseRVersionSegments(prefix)
  if (!a || !p) {
    const normA = actual.trim().replace(/-/g, '.')
    const normP = prefix.trim().replace(/-/g, '.')
    return normA === normP || normA.startsWith(`${normP}.`)
  }
  const pLen = p.length
  const aLen = a.length
  for (let i = 0; i < pLen; i += 1) {
    if ((i < aLen ? a[i]! : 0) !== p[i]!) return false
  }
  return true
}

function stripWildcardBuildSelector(rawRhs: string): string | undefined {
  const eqIdx = rawRhs.indexOf('=')
  if (eqIdx < 0) return rawRhs
  return rawRhs.slice(eqIdx + 1) === '*' ? rawRhs.slice(0, eqIdx) : undefined
}

function parseSingleRClause(clause: string): ParsedRClause {
  const match = /^(==|!=|>=|<=|~=|=|>|<)?(.+)$/.exec(clause)
  if (!match) return { kind: 'invalid' }
  const op = match[1] ?? '='
  const rhs = stripWildcardBuildSelector(match[2]!.trim())
  if (rhs === undefined) return { kind: 'invalid' }
  if (rhs === '*') return { kind: 'any' }
  if (op === '=' || op === '==' || op === '!=') {
    const isPrefix = rhs.endsWith('.*')
    const cleanRhs = isPrefix ? rhs.slice(0, -2) : rhs
    return {
      kind: op === '=' ? 'eq' : op === '==' ? 'eqeq' : 'neq',
      rhs,
      isPrefix,
      cleanRhs
    }
  }
  if (rhs.endsWith('.*')) return { kind: 'invalid' }
  if (op === '~=') {
    const segs = parseRVersionSegments(rhs)
    if (!segs || segs.length < 2) return { kind: 'invalid' }
    const upper = segs.slice(0, -1)
    upper[upper.length - 1]! += 1
    return { kind: 'ord', op, rhs, upper: upper.join('.') }
  }
  if (op === '>=' || op === '<=' || op === '>' || op === '<') {
    return { kind: 'ord', op, rhs }
  }
  return { kind: 'invalid' }
}

function getParsedRConstraint(rawConstraint: string): ParsedRConstraint {
  const cached = rConstraintCache.get(rawConstraint)
  if (cached) return cached
  const normalized = normalizeSpecConstraint(rawConstraint, false)
  let parsed: ParsedRConstraint
  if (!normalized) {
    parsed = { alwaysTrue: true, branches: [] }
  } else {
    const rawBranches = normalized.includes('|') ? normalized.split('|') : [normalized]
    const branches: ParsedRClause[][] = []
    for (const rawBranch of rawBranches) {
      const trimmed = rawBranch.trim()
      if (!trimmed) continue
      const clauses = trimmed
        .split(',')
        .filter((c) => c.length > 0)
        .map(parseSingleRClause)
      if (clauses.length > 0) branches.push(clauses)
    }
    parsed = { alwaysTrue: false, branches }
  }
  if (rConstraintCache.size >= R_CONSTRAINT_CACHE_MAX) {
    rConstraintCache.clear()
  }
  rConstraintCache.set(rawConstraint, parsed)
  return parsed
}

function evalParsedRClause(version: string, clause: ParsedRClause): boolean {
  switch (clause.kind) {
    case 'any':
      return true
    case 'invalid':
      return false
    case 'eq':
      return hasRVersionPrefix(version, clause.cleanRhs)
    case 'eqeq':
      return clause.isPrefix
        ? hasRVersionPrefix(version, clause.cleanRhs)
        : compareRVersion(version, clause.cleanRhs) === 0
    case 'neq':
      return !(clause.isPrefix
        ? hasRVersionPrefix(version, clause.cleanRhs)
        : compareRVersion(version, clause.cleanRhs) === 0)
    case 'ord': {
      const cmp = compareRVersion(version, clause.rhs)
      if (Number.isNaN(cmp)) return false
      switch (clause.op) {
        case '>=':
          return cmp >= 0
        case '<=':
          return cmp <= 0
        case '>':
          return cmp > 0
        case '<':
          return cmp < 0
        case '~=': {
          if (cmp < 0 || !clause.upper) return false
          const upperCmp = compareRVersion(version, clause.upper)
          return !Number.isNaN(upperCmp) && upperCmp < 0
        }
      }
    }
  }
}

/**
 * Evaluate a conda-style version constraint (`>=1.2,<2`, `=0.8.0`, `==0.8.*`, `!=0.7.0`)
 * against a concrete CRAN / R package version (`0.8.0`, `4.1-8`).
 */
export function satisfiesRVersionConstraint(version: string, rawConstraint: string): boolean {
  const parsed = getParsedRConstraint(rawConstraint)
  if (parsed.alwaysTrue) return true
  const branches = parsed.branches
  for (let i = 0; i < branches.length; i += 1) {
    const clauses = branches[i]!
    let allMatch = true
    for (let j = 0; j < clauses.length; j += 1) {
      if (!evalParsedRClause(version, clauses[j]!)) {
        allMatch = false
        break
      }
    }
    if (allMatch) return true
  }
  return false
}

function prefixImpliesEqClause(
  prefixSegs: readonly number[],
  clause: Extract<ParsedRClause, { readonly isPrefix: boolean }>
): boolean {
  if (clause.kind === 'eqeq' && !clause.isPrefix) return false
  const targetSegs = parseRVersionSegments(clause.cleanRhs)
  if (!targetSegs || targetSegs.length > prefixSegs.length) return false
  return targetSegs.every((seg, idx) => prefixSegs[idx] === seg)
}

function prefixImpliesNeqClause(
  prefixVer: string,
  prefixSegs: readonly number[],
  upperVer: string,
  clause: Extract<ParsedRClause, { readonly isPrefix: boolean }>
): boolean {
  if (clause.isPrefix) {
    const targetSegs = parseRVersionSegments(clause.cleanRhs)
    if (!targetSegs) return false
    const minLen = Math.min(prefixSegs.length, targetSegs.length)
    for (let i = 0; i < minLen; i += 1) {
      if (prefixSegs[i] !== targetSegs[i]) return true
    }
    return false
  }
  const loCmp = compareRVersion(clause.cleanRhs, prefixVer)
  const hiCmp = compareRVersion(clause.cleanRhs, upperVer)
  return !Number.isNaN(loCmp) && !Number.isNaN(hiCmp) && (loCmp < 0 || hiCmp >= 0)
}

function prefixImpliesOrdClause(
  prefixVer: string,
  upperVer: string,
  clause: Extract<ParsedRClause, { kind: 'ord' }>
): boolean {
  if (clause.op === '>=' || clause.op === '>') {
    const cmp = compareRVersion(prefixVer, clause.rhs)
    return !Number.isNaN(cmp) && (clause.op === '>=' ? cmp >= 0 : cmp > 0)
  }
  if (clause.op === '<' || clause.op === '<=') {
    const cmp = compareRVersion(upperVer, clause.rhs)
    return !Number.isNaN(cmp) && cmp <= 0
  }
  if (!clause.upper) return false
  const lo = compareRVersion(prefixVer, clause.rhs)
  const hi = compareRVersion(upperVer, clause.upper)
  return !Number.isNaN(lo) && !Number.isNaN(hi) && lo >= 0 && hi <= 0
}

function prefixIntervalImpliesClause(
  prefixVer: string,
  prefixSegs: readonly number[],
  upperVer: string,
  clause: ParsedRClause
): boolean {
  switch (clause.kind) {
    case 'any':
      return true
    case 'invalid':
      return false
    case 'eq':
    case 'eqeq':
      return prefixImpliesEqClause(prefixSegs, clause)
    case 'neq':
      return prefixImpliesNeqClause(prefixVer, prefixSegs, upperVer, clause)
    case 'ord':
      return prefixImpliesOrdClause(prefixVer, upperVer, clause)
  }
}

function extractCandidatePrefixRaw(constraint: string): string | undefined {
  const raw =
    constraint.startsWith('=') && !constraint.startsWith('==')
      ? stripWildcardBuildSelector(constraint.slice(1))
      : constraint.startsWith('==') && constraint.endsWith('.*')
        ? stripWildcardBuildSelector(constraint.slice(2, -2))
        : undefined
  if (!raw || raw.includes('*') || raw.includes(',') || raw.includes('|')) return undefined
  return raw
}

/**
 * Sound constraint implication check: returns true when `candidateConstraint`
 * mathematically entails `targetConstraint` for every matching version.
 */
function candidateConstraintImpliesTarget(
  candidateConstraint: string,
  targetConstraint: string
): boolean {
  if (!targetConstraint || candidateConstraint === targetConstraint) return true
  if (!candidateConstraint) return false
  if (candidateConstraint.startsWith('==') && !candidateConstraint.includes('*')) {
    const rawVer = stripWildcardBuildSelector(candidateConstraint.slice(2))
    return Boolean(
      rawVer &&
      parseRVersionSegments(rawVer) &&
      satisfiesRVersionConstraint(rawVer, targetConstraint)
    )
  }
  const prefixRaw = extractCandidatePrefixRaw(candidateConstraint)
  const segs = prefixRaw ? parseRVersionSegments(prefixRaw) : undefined
  if (!prefixRaw || !segs || segs.length === 0) return false
  const nextSegs = segs.slice()
  nextSegs[nextSegs.length - 1]! += 1
  const upperVer = nextSegs.join('.')
  const parsedTarget = getParsedRConstraint(targetConstraint)
  return (
    parsedTarget.alwaysTrue ||
    parsedTarget.branches.some((clauses) =>
      clauses.every((clause) => prefixIntervalImpliesClause(prefixRaw, segs, upperVer, clause))
    )
  )
}

function candidateSatisfiesTarget(candidate: ParsedSpec, target: ParsedSpec): boolean {
  if (target.channel && candidate.channel !== target.channel) return false
  return candidateConstraintImpliesTarget(candidate.constraint, target.constraint)
}

function lookupInstalledRPackage(
  name: string,
  rPackages: ReadonlySet<string>,
  rPackageVersions?: ReadonlyMap<string, string>
): { present: boolean; version?: string } {
  const bare = name.startsWith('r-')
    ? name.slice(2)
    : name.startsWith('bioconductor-')
      ? name.slice(13)
      : name
  const candidates = bare === name ? [name] : [name, bare]
  for (const key of candidates) {
    const version = rPackageVersions?.get(key)
    if (version !== undefined || rPackages.has(key)) {
      return { present: true, version }
    }
  }
  return { present: false }
}

/** An `r-foo` / `bioconductor-foo` spec is met by an installed R package `foo` (checking version when constrained). */
function specSatisfiedByRPackages(
  target: ParsedSpec,
  rPackages: ReadonlySet<string>,
  rPackageVersions?: ReadonlyMap<string, string>
): boolean {
  if (target.channel) return false
  const found = lookupInstalledRPackage(target.name, rPackages, rPackageVersions)
  if (!found.present) return false
  if (!target.constraint) return true
  return Boolean(found.version && satisfiesRVersionConstraint(found.version, target.constraint))
}

interface IndexedSpecPoolEntry {
  readonly length: number
  readonly head: string | undefined
  readonly tail: string | undefined
  readonly byName: ReadonlyMap<string, readonly ParsedSpec[]>
}

const condaSeenOnce = new WeakSet<readonly string[]>()
const pep503SeenOnce = new WeakSet<readonly string[]>()
const condaPoolCache = new WeakMap<readonly string[], IndexedSpecPoolEntry>()
const pep503PoolCache = new WeakMap<readonly string[], IndexedSpecPoolEntry>()

/**
 * Indexes `available` package specs into a `WeakMap`-memoized `Map<name, ParsedSpec[]>`
 * so repeated satisfaction checks execute in `O(K)` hash lookups (`K = required.length`)
 * instead of rescanning `O(|available|)` spec strings.
 */
export function indexAvailableSpecs(
  available: readonly string[],
  normalizePep503 = false
): ReadonlyMap<string, readonly ParsedSpec[]> {
  const cache = normalizePep503 ? pep503PoolCache : condaPoolCache
  const len = available.length
  const head = len > 0 ? available[0] : undefined
  const tail = len > 0 ? available[len - 1] : undefined
  const existing = cache.get(available)
  if (existing && existing.length === len && existing.head === head && existing.tail === tail) {
    return existing.byName
  }
  const byName = new Map<string, ParsedSpec[]>()
  for (let i = 0; i < len; i += 1) {
    const parsed = parsePackageSpec(available[i]!, normalizePep503)
    if (!parsed) continue
    let bucket = byName.get(parsed.name)
    if (!bucket) {
      bucket = []
      byName.set(parsed.name, bucket)
    }
    bucket.push(parsed)
  }
  cache.set(available, { length: len, head, tail, byName })
  return byName
}

function getWarmOrPromotedPool(
  available: readonly string[],
  normalizePep503: boolean
): ReadonlyMap<string, readonly ParsedSpec[]> | undefined {
  const cache = normalizePep503 ? pep503PoolCache : condaPoolCache
  const len = available.length
  const existing = cache.get(available)
  if (
    existing &&
    existing.length === len &&
    existing.head === (len > 0 ? available[0] : undefined) &&
    existing.tail === (len > 0 ? available[len - 1] : undefined)
  ) {
    return existing.byName
  }
  const seen = normalizePep503 ? pep503SeenOnce : condaSeenOnce
  if (seen.has(available)) {
    return indexAvailableSpecs(available, normalizePep503)
  }
  seen.add(available)
  return undefined
}

interface CompiledTargetGroup {
  readonly name: string
  readonly specs: readonly ParsedSpec[]
}

function clauseSatisfiedInPool(
  target: ParsedSpec,
  candidates: readonly ParsedSpec[] | undefined,
  hasExtraR: boolean,
  rPackages: ReadonlySet<string>,
  rVersions?: ReadonlyMap<string, string>
): boolean {
  if (candidates) {
    for (let i = 0; i < candidates.length; i += 1) {
      if (candidateSatisfiesTarget(candidates[i]!, target)) return true
    }
  }
  return hasExtraR && specSatisfiedByRPackages(target, rPackages, rVersions)
}

function satisfiedByIndexedPool(
  groups: readonly CompiledTargetGroup[],
  pool: ReadonlyMap<string, readonly ParsedSpec[]>,
  rPackages: ReadonlySet<string>,
  rVersions?: ReadonlyMap<string, string>
): boolean {
  const hasExtraR = rPackages.size > 0 || (rVersions?.size ?? 0) > 0
  for (let g = 0; g < groups.length; g += 1) {
    const group = groups[g]!
    const candidates = pool.get(group.name)
    if (!candidates && !hasExtraR) return false
    const specs = group.specs
    for (let s = 0; s < specs.length; s += 1) {
      if (!clauseSatisfiedInPool(specs[s]!, candidates, hasExtraR, rPackages, rVersions)) {
        return false
      }
    }
  }
  return true
}

export interface SpecSatisfactionOptions {
  /** Compare names with PEP 503 normalization (uv/PyPI environments). */
  normalizePep503?: boolean
  /** Lower-cased R package names installed outside conda (source packages, r.yaml). */
  installedRPackages?: ReadonlySet<string>
  /** Optional lower-cased R package -> version map for constrained `r-*` specs. */
  installedRPackageVersions?: ReadonlyMap<string, string>
}

export interface CompiledSpecRequirement {
  /** Minimum number of distinct package names required across `available` + `installedRPackages`. */
  readonly uniquePackageCount: number
  /** Unique required normalized package names ordered tail-first (most discriminating first). */
  readonly requiredNames: readonly string[]
  readonly valid: boolean
  satisfiedBy(
    available: readonly string[],
    options?: Pick<SpecSatisfactionOptions, 'installedRPackages' | 'installedRPackageVersions'>
  ): boolean
}

interface CachedCompiledReq {
  readonly length: number
  readonly head: string | undefined
  readonly tail: string | undefined
  readonly compiled: CompiledSpecRequirement
}

const condaCompiledReqCache = new WeakMap<readonly string[], CachedCompiledReq>()
const pep503CompiledReqCache = new WeakMap<readonly string[], CachedCompiledReq>()

interface ColdBloomState {
  readonly normalizePep503: boolean
  readonly targets: readonly ParsedSpec[]
  readonly rawByIdx: readonly string[]
  readonly indicesByName: ReadonlyMap<string, readonly number[]>
  readonly bloom: Uint8Array
  readonly matchedFlags: Uint8Array
}

function applyColdSpecMatch(state: ColdBloomState, raw: string, remaining: number): number {
  const fastName = probeAndSliceMatchingSpecName(raw, state.normalizePep503, state.bloom)
  const targetIndices = fastName ? state.indicesByName.get(fastName) : undefined
  if (!targetIndices) return remaining

  let rem = remaining
  let needParse = false
  for (let k = 0; k < targetIndices.length; k += 1) {
    const tIdx = targetIndices[k]!
    if (state.matchedFlags[tIdx] !== 0) continue
    const target = state.targets[tIdx]!
    if (raw === state.rawByIdx[tIdx] || (!target.constraint && !target.channel)) {
      state.matchedFlags[tIdx] = 1
      rem -= 1
    } else {
      needParse = true
    }
  }
  if (!needParse || rem === 0) return rem

  const candidate = parsePackageSpec(raw, state.normalizePep503)
  if (!candidate) return rem
  for (let k = 0; k < targetIndices.length; k += 1) {
    const tIdx = targetIndices[k]!
    if (
      state.matchedFlags[tIdx] === 0 &&
      candidateSatisfiesTarget(candidate, state.targets[tIdx]!)
    ) {
      state.matchedFlags[tIdx] = 1
      rem -= 1
    }
  }
  return rem
}

function evaluateColdBloomScan(
  state: ColdBloomState,
  available: readonly string[],
  rPackages: ReadonlySet<string>,
  rVersions?: ReadonlyMap<string, string>
): boolean {
  state.matchedFlags.fill(0)
  let remaining = state.targets.length
  if (rPackages.size > 0 || (rVersions?.size ?? 0) > 0) {
    for (let t = 0; t < state.targets.length; t += 1) {
      if (specSatisfiedByRPackages(state.targets[t]!, rPackages, rVersions)) {
        state.matchedFlags[t] = 1
        remaining -= 1
      }
    }
    if (remaining === 0) return true
  }
  for (let i = available.length - 1; i >= 0; i -= 1) {
    remaining = applyColdSpecMatch(state, available[i]!, remaining)
    if (remaining === 0) return true
  }
  return remaining === 0
}

function buildCompiledSpecRequirement(
  required: readonly string[],
  normalizePep503: boolean
): CompiledSpecRequirement {
  const targets: ParsedSpec[] = []
  const rawByIdx: string[] = []
  const indicesByName = new Map<string, number[]>()
  const specsByName = new Map<string, ParsedSpec[]>()
  const bloom = new Uint8Array(256)

  for (let i = 0; i < required.length; i += 1) {
    const rawReq = required[i]!
    const parsed = parsePackageSpec(rawReq, normalizePep503)
    if (!parsed) {
      return { uniquePackageCount: 0, requiredNames: [], valid: false, satisfiedBy: () => false }
    }
    const idx = targets.length
    targets.push(parsed)
    rawByIdx.push(rawReq)
    let list = indicesByName.get(parsed.name)
    if (!list) {
      list = []
      indicesByName.set(parsed.name, list)
      specsByName.set(parsed.name, [])
      bloomAddHash(bloom, hashSpecNameSpan(parsed.name, 0, parsed.name.length, false))
    }
    list.push(idx)
    specsByName.get(parsed.name)!.push(parsed)
  }

  const uniquePackageCount = indicesByName.size
  if (targets.length === 0) {
    return { uniquePackageCount: 0, requiredNames: [], valid: true, satisfiedBy: () => true }
  }

  const requiredNames: string[] = []
  const seenGroup = new Set<string>()
  for (let i = targets.length - 1; i >= 0; i -= 1) {
    const name = targets[i]!.name
    if (!seenGroup.has(name)) {
      seenGroup.add(name)
      requiredNames.push(name)
    }
  }
  const groups: CompiledTargetGroup[] = requiredNames.map((name) => ({
    name,
    specs: specsByName.get(name)!
  }))
  const coldState: ColdBloomState = {
    normalizePep503,
    targets,
    rawByIdx,
    indicesByName,
    bloom,
    matchedFlags: new Uint8Array(targets.length)
  }

  return {
    uniquePackageCount,
    requiredNames,
    valid: true,
    satisfiedBy(available, rOptions) {
      const rPackages = rOptions?.installedRPackages ?? EMPTY_STRING_SET
      const rVersions = rOptions?.installedRPackageVersions
      const rCount = Math.max(rPackages.size, rVersions?.size ?? 0)
      if (available.length + rCount < uniquePackageCount) return false
      const pool = getWarmOrPromotedPool(available, normalizePep503)
      return pool
        ? satisfiedByIndexedPool(groups, pool, rPackages, rVersions)
        : evaluateColdBloomScan(coldState, available, rPackages, rVersions)
    }
  }
}

/**
 * Precompiles `required` specs once (memoized per immutable `required` array) with both
 * a tail-first 2,048-bit Bloom filter for single-shot scans and `O(K)` `WeakMap`-indexed
 * pool evaluation for repeated environment/superset queries.
 */
export function compileSpecRequirement(
  required: readonly string[],
  options: Pick<SpecSatisfactionOptions, 'normalizePep503'> = {}
): CompiledSpecRequirement {
  const normalizePep503 = options.normalizePep503 ?? false
  const cache = normalizePep503 ? pep503CompiledReqCache : condaCompiledReqCache
  const len = required.length
  const head = len > 0 ? required[0] : undefined
  const tail = len > 0 ? required[len - 1] : undefined
  const existing = cache.get(required)
  if (existing && existing.length === len && existing.head === head && existing.tail === tail) {
    return existing.compiled
  }
  const compiled = buildCompiledSpecRequirement(required, normalizePep503)
  cache.set(required, { length: len, head, tail, compiled })
  return compiled
}

/**
 * True when every `required` spec is present in `available` without loosening a
 * pinned constraint: an unpinned spec matches any version, a pinned one needs an
 * identical or strictly narrower pinned constraint (or a version-verified installed R source package).
 */
export function specsSatisfied(
  required: readonly string[],
  available: readonly string[],
  options: SpecSatisfactionOptions = {}
): boolean {
  return compileSpecRequirement(required, options).satisfiedBy(available, options)
}
