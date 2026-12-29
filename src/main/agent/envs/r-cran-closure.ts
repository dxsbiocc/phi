/**
 * Plan a CRAN source fallback for R packages that conda-forge/bioconda do not ship.
 *
 * Division of labour: the conda solver is the source of truth for which `r-*`
 * packages exist. This module only answers "given that these CRAN packages must
 * be built from source, which of their dependencies should conda provide, and in
 * what order must the source packages be installed?" It never guesses
 * availability from naming conventions.
 */

import { compareRVersion } from './spec-satisfaction'

/**
 * Base-priority packages ship inside every R build (including conda-forge `r-base`) and are
 * never requested. Recommended packages (MASS, Matrix, survival, ...) are NOT bundled by
 * conda-forge `r-base`; they are separate `r-mass`, `r-matrix`, ... packages, so they stay
 * regular conda dependencies.
 */
export const R_BUILTIN_PACKAGES: ReadonlySet<string> = new Set([
  'base',
  'compiler',
  'datasets',
  'graphics',
  'grDevices',
  'grid',
  'methods',
  'parallel',
  'splines',
  'stats',
  'stats4',
  'tcltk',
  'tools',
  'utils'
])

/** Upper bound on packages Phi will compile from source without a narrower request. */
export const MAX_CRAN_SOURCE_PACKAGES = 10

const VALID_CRAN_PACKAGE_NAME_RE = /^[A-Za-z](?:[A-Za-z0-9.]*[A-Za-z0-9])?$/

/**
 * True when `name` obeys R's DESCRIPTION `Package:` syntax (ASCII letters, digits,
 * and dots, starting with a letter and not ending with a dot). Rejects hyphenated or
 * underscored non-R names (`umap-learn`, `foo_bar`) before any CRAN lookup or shell query.
 */
export function isValidCranPackageName(name: string): boolean {
  return VALID_CRAN_PACKAGE_NAME_RE.test(name)
}

export interface CranPackageEntry {
  name: string
  version: string
  /** Depends + Imports + LinkingTo, excluding `R` itself; version constraints stripped. */
  dependencies: string[]
  needsCompilation: boolean
}

export interface CranSourcePlan {
  /** Source packages in install order (dependencies first). */
  sourcePackages: CranPackageEntry[]
  /** Conda specs that must be present for the source packages to build and load. */
  condaSpecs: string[]
}

export interface CranPackagesStanzaSliceIndex {
  readonly text: string
  /** Lower-cased package name -> flat `[start0, end0, start1, end1, ...]` stanza offsets. */
  readonly rangesByLower: ReadonlyMap<string, readonly number[]>
}

const cranLowerIndexCache = new WeakMap<
  ReadonlyMap<string, CranPackageEntry>,
  { size: number; byLower: Map<string, CranPackageEntry> }
>()

function isBlankAsciiSpan(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (text.charCodeAt(i) > 32) return false
  }
  return true
}

function trimAsciiBounds(text: string, start: number, end: number): [number, number] {
  let s = start
  let e = end
  while (s < e && text.charCodeAt(s) <= 32) s += 1
  while (e > s && text.charCodeAt(e - 1) <= 32) e -= 1
  return [s, e]
}

function matchPackageHeaderValue(text: string, lineStart: number, lineEnd: number): string | null {
  if (lineEnd - lineStart < 9) return null
  const first = text.charCodeAt(lineStart)
  if (first === 32 || first === 9) return null
  const colon = text.indexOf(':', lineStart)
  if (colon <= lineStart || colon >= lineEnd) return null
  const [keyStart, keyEnd] = trimAsciiBounds(text, lineStart, colon)
  if (keyEnd - keyStart !== 7 || text.slice(keyStart, keyEnd).toLowerCase() !== 'package') {
    return null
  }
  const [valStart, valEnd] = trimAsciiBounds(text, colon + 1, lineEnd)
  return valEnd > valStart ? text.slice(valStart, valEnd) : null
}

function scanSingleCranStanza(
  text: string,
  stanzaStart: number
): { pkgLower: string | null; stanzaEnd: number; nextPos: number } {
  const len = text.length
  let pos = stanzaStart
  let pkgLower: string | null = null
  let stanzaEnd = len

  while (pos < len) {
    const nl = text.indexOf('\n', pos)
    const lineEnd = nl === -1 ? len : nl
    const rawEnd = lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd
    const currentLineStart = pos
    pos = lineEnd + 1

    if (isBlankAsciiSpan(text, currentLineStart, rawEnd)) {
      stanzaEnd = currentLineStart
      break
    }
    if (pkgLower === null) {
      const pkgName = matchPackageHeaderValue(text, currentLineStart, rawEnd)
      if (pkgName !== null) pkgLower = pkgName.toLowerCase()
    }
  }
  return { pkgLower, stanzaEnd, nextPos: pos }
}

/**
 * Indexes stanza byte/character offsets by lower-cased `Package:` name in a single
 * pass without parsing dependency fields for the ~21,000 unrequested CRAN packages.
 */
export function buildCranPackagesStanzaIndex(text: string): CranPackagesStanzaSliceIndex {
  const rangesByLower = new Map<string, number[]>()
  const len = text.length
  let pos = 0

  while (pos < len) {
    while (pos < len && text.charCodeAt(pos) <= 32) pos += 1
    if (pos >= len) break
    const stanzaStart = pos
    const scanned = scanSingleCranStanza(text, stanzaStart)
    pos = scanned.nextPos
    if (scanned.pkgLower !== null) {
      let bucket = rangesByLower.get(scanned.pkgLower)
      if (!bucket) {
        bucket = []
        rangesByLower.set(scanned.pkgLower, bucket)
      }
      bucket.push(stanzaStart, scanned.stanzaEnd)
    }
  }

  return { text, rangesByLower }
}

/** Extract only the DCF stanzas matching `lowerNames` in O(k) time (`k = lowerNames.length`). */
export function extractCranPackagesStanzas(
  stanzaIndex: CranPackagesStanzaSliceIndex,
  lowerNames: readonly string[]
): string {
  if (lowerNames.length === 0 || stanzaIndex.rangesByLower.size === 0) return ''
  const chunks: string[] = []
  const seen = lowerNames.length > 1 ? new Set<string>() : undefined
  for (let i = 0; i < lowerNames.length; i += 1) {
    const key = lowerNames[i]!.toLowerCase()
    if (seen) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    const ranges = stanzaIndex.rangesByLower.get(key)
    if (!ranges) continue
    for (let r = 0; r < ranges.length; r += 2) {
      chunks.push(stanzaIndex.text.slice(ranges[r]!, ranges[r + 1]!))
    }
  }
  return chunks.length > 0 ? `${chunks.join('\n\n')}\n` : ''
}

function appendUniqueDep(dep: string, dependencies: string[], seenDeps?: Set<string>): void {
  if (seenDeps) {
    if (seenDeps.has(dep)) return
    seenDeps.add(dep)
    dependencies.push(dep)
    return
  }
  if (!dependencies.includes(dep)) dependencies.push(dep)
}

function appendParsedCranDeps(raw: string | undefined, dependencies: string[]): void {
  if (!raw) return
  let seenDeps = dependencies.length > 6 ? new Set(dependencies) : undefined
  let start = 0
  const rLen = raw.length
  while (start <= rLen) {
    const comma = raw.indexOf(',', start)
    const end = comma === -1 ? rLen : comma
    const dep = parseSingleCranDepToken(raw, start, end)
    if (dep !== null) {
      appendUniqueDep(dep, dependencies, seenDeps)
      if (!seenDeps && dependencies.length > 6) seenDeps = new Set(dependencies)
    }
    if (comma === -1) break
    start = comma + 1
  }
}

function parseSingleCranDepToken(raw: string, start: number, end: number): string | null {
  let i = start
  while (i < end && raw.charCodeAt(i) <= 32) i += 1
  let j = i
  while (j < end) {
    const c = raw.charCodeAt(j)
    if (
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (j > i && ((c >= 48 && c <= 57) || c === 46))
    ) {
      j += 1
    } else {
      break
    }
  }
  if (j <= i) return null
  const first = raw.charCodeAt(i)
  if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) return null
  const dep = raw.slice(i, j)
  if (dep === 'R') return null
  let k = j
  while (k < end) {
    const rc = raw.charCodeAt(k)
    if (rc <= 32) {
      k += 1
      continue
    }
    if (rc === 40) {
      const close = raw.indexOf(')', k + 1)
      k = close === -1 || close >= end ? end : close + 1
      continue
    }
    return null
  }
  return dep
}

type CranStanzaFieldKey =
  'package' | 'version' | 'path' | 'needscompilation' | 'depends' | 'imports' | 'linkingto'

interface RawCranStanzaFields {
  pkgName?: string
  pkgVersion?: string
  routedPath?: string
  needsCompilation: boolean
  dependsRaw?: string
  importsRaw?: string
  linkingToRaw?: string
  lastKey?: CranStanzaFieldKey
}

function applyCranContinuation(fields: RawCranStanzaFields, cont: string): void {
  if (fields.lastKey === 'depends') {
    fields.dependsRaw = fields.dependsRaw ? `${fields.dependsRaw} ${cont}` : cont
  } else if (fields.lastKey === 'imports') {
    fields.importsRaw = fields.importsRaw ? `${fields.importsRaw} ${cont}` : cont
  } else if (fields.lastKey === 'linkingto') {
    fields.linkingToRaw = fields.linkingToRaw ? `${fields.linkingToRaw} ${cont}` : cont
  } else if (fields.lastKey === 'path') {
    fields.routedPath = fields.routedPath ? `${fields.routedPath} ${cont}` : cont
  }
}

function applyCranHeaderLine(fields: RawCranStanzaFields, key: string, val: string): void {
  switch (key) {
    case 'package':
      fields.pkgName = val
      fields.lastKey = 'package'
      break
    case 'version':
      fields.pkgVersion = val
      fields.lastKey = 'version'
      break
    case 'path':
      fields.routedPath = val
      fields.lastKey = 'path'
      break
    case 'needscompilation':
      fields.needsCompilation = val.length === 3 && val.toLowerCase() === 'yes'
      fields.lastKey = 'needscompilation'
      break
    case 'depends':
      fields.dependsRaw = val
      fields.lastKey = 'depends'
      break
    case 'imports':
      fields.importsRaw = val
      fields.lastKey = 'imports'
      break
    case 'linkingto':
      fields.linkingToRaw = val
      fields.lastKey = 'linkingto'
      break
    default:
      fields.lastKey = undefined
  }
}

/** Parse a Debian-control-format CRAN `PACKAGES` index (or a subset of its stanzas). */
export function parseCranPackagesIndex(text: string): Map<string, CranPackageEntry> {
  const entries = new Map<string, CranPackageEntry>()
  const byLower = new Map<string, CranPackageEntry>()
  const len = text.length
  let pos = 0

  while (pos < len) {
    while (pos < len) {
      const ch = text.charCodeAt(pos)
      if (ch === 10 || ch === 13 || ch === 32 || ch === 9) pos += 1
      else break
    }
    if (pos >= len) break

    const fields: RawCranStanzaFields = { needsCompilation: false }
    while (pos < len) {
      let lineEnd = text.indexOf('\n', pos)
      if (lineEnd === -1) lineEnd = len
      let rawEnd = lineEnd
      if (rawEnd > pos && text.charCodeAt(rawEnd - 1) === 13) rawEnd -= 1
      const line = text.slice(pos, rawEnd)
      pos = lineEnd + 1
      if (line.length === 0 || line.trim().length === 0) break

      const firstChar = line.charCodeAt(0)
      if ((firstChar === 32 || firstChar === 9) && fields.lastKey) {
        applyCranContinuation(fields, line.trim())
        continue
      }
      const sep = line.indexOf(':')
      if (sep <= 0) continue
      applyCranHeaderLine(
        fields,
        line.slice(0, sep).trim().toLowerCase(),
        line.slice(sep + 1).trim()
      )
    }

    if (!fields.pkgName || !fields.pkgVersion || fields.routedPath) continue
    const existing = entries.get(fields.pkgName)
    if (existing && compareRVersion(fields.pkgVersion, existing.version) < 0) continue

    const dependencies: string[] = []
    appendParsedCranDeps(fields.dependsRaw, dependencies)
    appendParsedCranDeps(fields.importsRaw, dependencies)
    appendParsedCranDeps(fields.linkingToRaw, dependencies)

    const entry: CranPackageEntry = {
      name: fields.pkgName,
      version: fields.pkgVersion,
      dependencies,
      needsCompilation: fields.needsCompilation
    }
    entries.set(fields.pkgName, entry)
    byLower.set(fields.pkgName.toLowerCase(), entry)
  }

  cranLowerIndexCache.set(entries, { size: entries.size, byLower })
  return entries
}

/** Conda name for a CRAN package (`data.table` -> `r-data.table`). */
export function condaNameForCranPackage(name: string): string {
  return `r-${name.toLowerCase()}`
}

/** Bioconda name for a Bioconductor package (`Biobase` -> `bioconductor-biobase`). */
export function bioconductorNameForPackage(name: string): string {
  return `bioconductor-${name.toLowerCase()}`
}

/** Bare package name of a conda match spec (`conda-forge::r-foo>=1` -> `r-foo`). */
export function condaSpecName(spec: string): string {
  const sep = spec.lastIndexOf('::')
  const rawStart = sep >= 0 ? sep + 2 : 0
  const len = spec.length
  let start = rawStart
  while (start < len && spec.charCodeAt(start) <= 32) start += 1
  let end = start
  let hasUpper = false
  while (end < len) {
    const c = spec.charCodeAt(end)
    if (
      c <= 32 ||
      c === 61 || // =
      c === 60 || // <
      c === 62 || // >
      c === 33 || // !
      c === 126 || // ~
      c === 44 || // ,
      c === 91 // [
    ) {
      break
    }
    if (c >= 65 && c <= 90) hasUpper = true
    end += 1
  }
  const sliced = start === 0 && end === len ? spec : spec.slice(start, end)
  return hasUpper ? sliced.toLowerCase() : sliced
}

/** Version constraint portion of a conda match spec (`conda-forge::r-foo>=1.2` -> `>=1.2`). */
export function condaSpecConstraint(spec: string): string {
  const sep = spec.lastIndexOf('::')
  const withoutChannel = (sep >= 0 ? spec.slice(sep + 2) : spec).trim()
  const nameLen = condaSpecName(withoutChannel).length
  return withoutChannel.slice(nameLen).trim()
}

function rebuildCranLowerIndex(index: ReadonlyMap<string, CranPackageEntry>): {
  size: number
  byLower: Map<string, CranPackageEntry>
} {
  const byLower = new Map<string, CranPackageEntry>()
  for (const entry of index.values()) {
    const lower = entry.name.toLowerCase()
    if (!byLower.has(lower)) byLower.set(lower, entry)
  }
  const built = { size: index.size, byLower }
  cranLowerIndexCache.set(index, built)
  return built
}

/** Find a CRAN entry for a conda `r-*` name, case-insensitively, in O(1) amortized time. */
export function findCranEntryForCondaName(
  index: ReadonlyMap<string, CranPackageEntry>,
  condaName: string
): CranPackageEntry | undefined {
  const name = condaSpecName(condaName)
  if (!name.startsWith('r-')) return undefined
  const bareLower = name.slice(2)
  let cached = cranLowerIndexCache.get(index)
  if (!cached || cached.size !== index.size) {
    cached = rebuildCranLowerIndex(index)
  }
  const hit = cached.byLower.get(bareLower)
  if (hit && index.get(hit.name) !== hit) {
    cached = rebuildCranLowerIndex(index)
    return cached.byLower.get(bareLower)
  }
  return hit
}

export interface PlanCranSourceInstallOptions {
  /** Lower-cased R package names already installed as source packages in the base environment. */
  satisfiedSourceLower?: ReadonlySet<string>
  /** Lower-cased R package names known to live on bioconda (`bioconductor-<lower>`). */
  bioconductorLower?: ReadonlySet<string>
}

function resolveDependencyCondaSpec(
  dep: string,
  excludedLower: ReadonlySet<string>,
  bioconductorLower: ReadonlySet<string>
): string | undefined {
  if (R_BUILTIN_PACKAGES.has(dep)) return undefined
  const depLower = dep.toLowerCase()
  if (excludedLower.has(depLower)) return undefined
  return bioconductorLower.has(depLower)
    ? bioconductorNameForPackage(dep)
    : condaNameForCranPackage(dep)
}

export function planCranSourceInstall(
  index: ReadonlyMap<string, CranPackageEntry>,
  sourceNames: readonly string[],
  options: PlanCranSourceInstallOptions = {}
): CranSourcePlan {
  const sourceSet = new Set(sourceNames)
  if (sourceSet.size > MAX_CRAN_SOURCE_PACKAGES) {
    throw new Error(
      `CRAN source fallback would compile ${sourceSet.size} packages (limit ${MAX_CRAN_SOURCE_PACKAGES}): ${[...sourceSet].join(', ')}. Request fewer CRAN-only packages or provide a project environment that already contains them.`
    )
  }
  const entries = [...sourceSet].map((name) => {
    const entry = index.get(name)
    if (!entry) throw new Error(`CRAN source fallback: ${name} is not in the current CRAN index`)
    return entry
  })

  const excludedLower = new Set<string>(options.satisfiedSourceLower)
  for (const name of sourceSet) excludedLower.add(name.toLowerCase())
  const bioconductorLower = options.bioconductorLower ?? new Set<string>()
  const condaSpecs: string[] = []
  const condaSpecSet = new Set<string>()
  let needsCompilation = false
  for (const entry of entries) {
    needsCompilation ||= entry.needsCompilation
    for (const dep of entry.dependencies) {
      const spec = resolveDependencyCondaSpec(dep, excludedLower, bioconductorLower)
      if (spec && !condaSpecSet.has(spec)) {
        condaSpecSet.add(spec)
        condaSpecs.push(spec)
      }
    }
  }
  if (needsCompilation) {
    for (const spec of ['compilers', 'make']) {
      if (!condaSpecSet.has(spec)) {
        condaSpecSet.add(spec)
        condaSpecs.push(spec)
      }
    }
  }
  return { sourcePackages: topologicalOrder(entries, sourceSet), condaSpecs }
}

function topologicalOrder(
  entries: readonly CranPackageEntry[],
  sourceSet: ReadonlySet<string>
): CranPackageEntry[] {
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  const ordered: CranPackageEntry[] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []
  const visit = (entry: CranPackageEntry): void => {
    const current = state.get(entry.name)
    if (current === 'done') return
    if (current === 'visiting') {
      throw new Error(
        `CRAN source fallback: dependency cycle ${[...stack, entry.name].join(' -> ')}`
      )
    }
    state.set(entry.name, 'visiting')
    stack.push(entry.name)
    for (const dep of entry.dependencies) {
      const next = sourceSet.has(dep) ? byName.get(dep) : undefined
      if (next) visit(next)
    }
    stack.pop()
    state.set(entry.name, 'done')
    ordered.push(entry)
  }
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    visit(entry)
  }
  return ordered
}
