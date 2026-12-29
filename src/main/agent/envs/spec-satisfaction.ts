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
  const constraint = match[2].replace(/\s+/g, '')
  return { ...(channel ? { channel } : {}), name, constraint }
}

function specSatisfiedByPool(
  target: ParsedSpec,
  poolByName: ReadonlyMap<string, readonly ParsedSpec[]>
): boolean {
  const candidates = poolByName.get(target.name)
  if (!candidates) return false
  for (const candidate of candidates) {
    if (target.channel && candidate.channel !== target.channel) continue
    if (!target.constraint) return true
    if (candidate.constraint === target.constraint) return true
  }
  return false
}

/** An unpinned `r-foo` / `bioconductor-foo` spec is met by an installed R package `foo`. */
function specSatisfiedByRPackages(target: ParsedSpec, rPackages: ReadonlySet<string>): boolean {
  if (rPackages.size === 0 || target.channel || target.constraint) return false
  if (rPackages.has(target.name)) return true
  const bare = target.name.replace(/^(?:r-|bioconductor-)/, '')
  if (bare === target.name) return false
  return rPackages.has(bare)
}

export interface SpecSatisfactionOptions {
  /** Compare names with PEP 503 normalization (uv/PyPI environments). */
  normalizePep503?: boolean
  /** Lower-cased R package names installed outside conda (source packages, r.yaml). */
  installedRPackages?: ReadonlySet<string>
}

/**
 * True when every `required` spec is present in `available` without loosening a
 * pinned constraint: an unpinned spec matches any version, a pinned one needs the
 * identical constraint.
 */
export function specsSatisfied(
  required: readonly string[],
  available: readonly string[],
  options: SpecSatisfactionOptions = {}
): boolean {
  const normalizePep503 = options.normalizePep503 ?? false
  const installedRPackages = options.installedRPackages ?? new Set<string>()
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
      !specSatisfiedByRPackages(parsed, installedRPackages)
    ) {
      return false
    }
  }
  return true
}
