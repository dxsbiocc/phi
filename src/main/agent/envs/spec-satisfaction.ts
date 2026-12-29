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

function parseRVersionSegments(version: string): number[] | undefined {
  const cleaned = version.trim().replace(/-/g, '.')
  if (!/^[0-9]+(?:\.[0-9]+)*$/.test(cleaned)) return undefined
  return cleaned.split('.').map((part) => Number(part))
}

/** Compare two CRAN / R package versions (`0.8-1` === `0.8.1`). Returns NaN if non-numeric. */
export function compareRVersion(left: string, right: string): number {
  const a = parseRVersionSegments(left)
  const b = parseRVersionSegments(right)
  if (!a || !b) {
    const normA = left.trim().replace(/-/g, '.')
    const normB = right.trim().replace(/-/g, '.')
    return normA === normB ? 0 : Number.NaN
  }
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0
    const bv = b[i] ?? 0
    if (av !== bv) return av < bv ? -1 : 1
  }
  return 0
}

function hasRVersionPrefix(actual: string, prefix: string): boolean {
  const a = parseRVersionSegments(actual)
  const p = parseRVersionSegments(prefix)
  if (!a || !p) {
    const normA = actual.trim().replace(/-/g, '.')
    const normP = prefix.trim().replace(/-/g, '.')
    return normA === normP || normA.startsWith(`${normP}.`)
  }
  if (a.length < p.length) {
    for (let i = 0; i < p.length; i += 1) {
      if ((a[i] ?? 0) !== p[i]) return false
    }
    return true
  }
  for (let i = 0; i < p.length; i += 1) {
    if (a[i] !== p[i]) return false
  }
  return true
}

function satisfiesTildeClause(version: string, cmp: number, cleanRhs: string): boolean {
  if (cmp < 0) return false
  const segs = parseRVersionSegments(cleanRhs)
  if (!segs || segs.length < 2) return false
  const upper = [...segs.slice(0, -1)]
  upper[upper.length - 1]! += 1
  const upperCmp = compareRVersion(version, upper.join('.'))
  return !Number.isNaN(upperCmp) && upperCmp < 0
}

function satisfiesOrderedClause(version: string, op: string, cleanRhs: string): boolean {
  const cmp = compareRVersion(version, cleanRhs)
  if (Number.isNaN(cmp)) return false
  switch (op) {
    case '>=':
      return cmp >= 0
    case '<=':
      return cmp <= 0
    case '>':
      return cmp > 0
    case '<':
      return cmp < 0
    case '~=':
      return satisfiesTildeClause(version, cmp, cleanRhs)
    default:
      return false
  }
}

function stripWildcardBuildSelector(rawRhs: string): string | undefined {
  const eqIdx = rawRhs.indexOf('=')
  if (eqIdx < 0) return rawRhs
  return rawRhs.slice(eqIdx + 1) === '*' ? rawRhs.slice(0, eqIdx) : undefined
}

function satisfiesEqualityClause(version: string, op: '=' | '==' | '!=', rhs: string): boolean {
  const isPrefix = rhs.endsWith('.*')
  const cleanRhs = isPrefix ? rhs.slice(0, -2) : rhs
  if (op === '=') return hasRVersionPrefix(version, cleanRhs)
  const matches = isPrefix
    ? hasRVersionPrefix(version, cleanRhs)
    : compareRVersion(version, cleanRhs) === 0
  return op === '==' ? matches : !matches
}

function satisfiesSingleRClause(version: string, clause: string): boolean {
  const match = /^(==|!=|>=|<=|~=|=|>|<)?(.+)$/.exec(clause)
  if (!match) return false
  const op = match[1] ?? '='
  const rhs = stripWildcardBuildSelector(match[2]!.trim())
  if (rhs === undefined) return false
  if (rhs === '*') return true
  if (op === '=' || op === '==' || op === '!=') {
    return satisfiesEqualityClause(version, op, rhs)
  }
  return !rhs.endsWith('.*') && satisfiesOrderedClause(version, op, rhs)
}

/**
 * Evaluate a conda-style version constraint (`>=1.2,<2`, `=0.8.0`, `==0.8.*`, `!=0.7.0`)
 * against a concrete CRAN / R package version (`0.8.0`, `4.1-8`).
 */
export function satisfiesRVersionConstraint(version: string, rawConstraint: string): boolean {
  const normalized = normalizeSpecConstraint(rawConstraint, false)
  if (!normalized) return true
  if (normalized.includes('|')) {
    return normalized
      .split('|')
      .some((branch) => branch.trim().length > 0 && satisfiesRVersionConstraint(version, branch))
  }
  const clauses = normalized.split(',').filter((clause) => clause.length > 0)
  return clauses.length > 0 && clauses.every((clause) => satisfiesSingleRClause(version, clause))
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
  const bare = name.replace(/^(?:r-|bioconductor-)/, '')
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
  const installedRPackages = options.installedRPackages ?? new Set<string>()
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
