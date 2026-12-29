/**
 * Whether an existing environment already provides requested package specs.
 * Shared by local project-environment reuse and remote superset reuse so both
 * sides make the same decision for the same request.
 */

interface ParsedSpec {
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
  const match = /^([A-Za-z0-9._-]+)(.*)$/.exec(body)
  if (!match) return undefined
  const rawName = match[1].toLowerCase()
  const name = normalizePep503 ? rawName.replace(/[-_.]+/g, '-') : rawName
  const constraint = normalizeSpecConstraint(match[2], normalizePep503)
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

/** Compare two CRAN / R package versions (`0.8-1` === `0.8.1`). Returns NaN if non-numeric. */
export function compareRVersion(left: string, right: string): number {
  if (left === right) return 0
  const lLen = left.length
  const rLen = right.length
  let i = 0
  let j = 0
  while (i < lLen && left.charCodeAt(i) <= 32) i += 1
  while (j < rLen && right.charCodeAt(j) <= 32) j += 1
  let lEnd = lLen
  let rEnd = rLen
  while (lEnd > i && left.charCodeAt(lEnd - 1) <= 32) lEnd -= 1
  while (rEnd > j && right.charCodeAt(rEnd - 1) <= 32) rEnd -= 1
  if (i === lEnd || j === rEnd) {
    return i === lEnd && j === rEnd ? 0 : Number.NaN
  }

  let res = 0
  while (i < lEnd || j < rEnd) {
    let a = 0
    let aHasDigit = false
    if (i < lEnd) {
      while (i < lEnd) {
        const c = left.charCodeAt(i)
        if (c >= 48 && c <= 57) {
          a = a * 10 + (c - 48)
          aHasDigit = true
          i += 1
        } else if (c === 46 || c === 45) {
          if (!aHasDigit) return compareRVersionFallback(left, right)
          i += 1
          if (i === lEnd) return compareRVersionFallback(left, right)
          break
        } else {
          return compareRVersionFallback(left, right)
        }
      }
      if (!aHasDigit) return compareRVersionFallback(left, right)
    }

    let b = 0
    let bHasDigit = false
    if (j < rEnd) {
      while (j < rEnd) {
        const c = right.charCodeAt(j)
        if (c >= 48 && c <= 57) {
          b = b * 10 + (c - 48)
          bHasDigit = true
          j += 1
        } else if (c === 46 || c === 45) {
          if (!bHasDigit) return compareRVersionFallback(left, right)
          j += 1
          if (j === rEnd) return compareRVersionFallback(left, right)
          break
        } else {
          return compareRVersionFallback(left, right)
        }
      }
      if (!bHasDigit) return compareRVersionFallback(left, right)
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

function specSatisfiedByPool(
  target: ParsedSpec,
  poolByName: ReadonlyMap<string, readonly ParsedSpec[]>
): boolean {
  const candidates = poolByName.get(target.name)
  if (!candidates) return false
  for (const candidate of candidates) {
    if (target.channel && candidate.channel !== target.channel) continue
    if (!target.constraint || candidate.constraint === target.constraint) return true
  }
  return false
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

export interface SpecSatisfactionOptions {
  /** Compare names with PEP 503 normalization (uv/PyPI environments). */
  normalizePep503?: boolean
  /** Lower-cased R package names installed outside conda (source packages, r.yaml). */
  installedRPackages?: ReadonlySet<string>
  /** Optional lower-cased R package -> version map for constrained `r-*` specs. */
  installedRPackageVersions?: ReadonlyMap<string, string>
}

/**
 * True when every `required` spec is present in `available` without loosening a
 * pinned constraint: an unpinned spec matches any version, a pinned one needs the
 * identical constraint (or a version-verified installed R source package).
 */
export function specsSatisfied(
  required: readonly string[],
  available: readonly string[],
  options: SpecSatisfactionOptions = {}
): boolean {
  const normalizePep503 = options.normalizePep503 ?? false
  const installedRPackages = options.installedRPackages ?? EMPTY_STRING_SET
  const installedRPackageVersions = options.installedRPackageVersions
  const poolByName = new Map<string, ParsedSpec[]>()
  for (const spec of available) {
    const parsed = parsePackageSpec(spec, normalizePep503)
    if (!parsed) continue
    let bucket = poolByName.get(parsed.name)
    if (!bucket) {
      bucket = []
      poolByName.set(parsed.name, bucket)
    }
    bucket.push(parsed)
  }
  for (const spec of required) {
    const parsed = parsePackageSpec(spec, normalizePep503)
    if (!parsed) return false
    if (
      !specSatisfiedByPool(parsed, poolByName) &&
      !specSatisfiedByRPackages(parsed, installedRPackages, installedRPackageVersions)
    ) {
      return false
    }
  }
  return true
}
