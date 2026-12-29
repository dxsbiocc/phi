/**
 * Plan a CRAN source fallback for R packages that conda-forge/bioconda do not ship.
 *
 * Division of labour: the conda solver is the source of truth for which `r-*`
 * packages exist. This module only answers "given that these CRAN packages must
 * be built from source, which of their dependencies should conda provide, and in
 * what order must the source packages be installed?" It never guesses
 * availability from naming conventions.
 */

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

import { compareRVersion } from './spec-satisfaction'

/** Parse a Debian-control-format CRAN `PACKAGES` index (or a subset of its stanzas). */
export function parseCranPackagesIndex(text: string): Map<string, CranPackageEntry> {
  const entries = new Map<string, CranPackageEntry>()
  for (const stanza of text.replace(/\r\n?/g, '\n').split(/\n\s*\n/)) {
    const fields = parseDcfStanza(stanza)
    const name = fields.get('package')
    const version = fields.get('version')
    if (!name || !version) continue
    // Skip subdirectory-routed stanzas (`Path: ...`) because sourceArchiveUrls resolves
    // standard root/Archive tarballs (`src/contrib/<Name>_<Version>.tar.gz`).
    const routedPath = fields.get('path')?.trim()
    if (routedPath) continue
    const existing = entries.get(name)
    if (existing && compareRVersion(version, existing.version) < 0) continue
    entries.set(name, {
      name,
      version,
      dependencies: uniqueOrdered(
        ['depends', 'imports', 'linkingto'].flatMap((key) => parseDependencyField(fields.get(key)))
      ),
      needsCompilation: /^yes$/i.test(fields.get('needscompilation') ?? '')
    })
  }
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
  const withoutChannel = spec.includes('::') ? spec.slice(spec.lastIndexOf('::') + 2) : spec
  return (withoutChannel.trim().split(/[\s=<>!~,[]/u)[0] ?? '').toLowerCase()
}

/** Version constraint portion of a conda match spec (`conda-forge::r-foo>=1.2` -> `>=1.2`). */
export function condaSpecConstraint(spec: string): string {
  const withoutChannel = (
    spec.includes('::') ? spec.slice(spec.lastIndexOf('::') + 2) : spec
  ).trim()
  const name = withoutChannel.split(/[\s=<>!~,[]/u)[0] ?? ''
  return withoutChannel.slice(name.length).trim()
}

/** Find a CRAN entry for a conda `r-*` name, case-insensitively. */
export function findCranEntryForCondaName(
  index: ReadonlyMap<string, CranPackageEntry>,
  condaName: string
): CranPackageEntry | undefined {
  const name = condaSpecName(condaName)
  if (!name.startsWith('r-')) return undefined
  const bare = name.slice(2)
  for (const entry of index.values()) {
    if (entry.name.toLowerCase() === bare) return entry
  }
  return undefined
}

export interface PlanCranSourceInstallOptions {
  /** Lower-cased R package names already installed as source packages in the base environment. */
  satisfiedSourceLower?: ReadonlySet<string>
  /** Lower-cased R package names known to live on bioconda (`bioconductor-<lower>`). */
  bioconductorLower?: ReadonlySet<string>
}

/**
 * Build the source plan for `sourceNames` (exact CRAN names, all present in `index`).
 * Dependencies that are not themselves source packages and not built into R become
 * conda specs; a later solver failure on one of those promotes it to a source package
 * (or rewrites it to `bioconductor-<lower>` if absent from CRAN).
 */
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

  const excludedLower = new Set([
    ...[...sourceSet].map((name) => name.toLowerCase()),
    ...(options.satisfiedSourceLower ?? [])
  ])
  const bioconductorLower = options.bioconductorLower ?? new Set<string>()
  const condaSpecs: string[] = []
  let needsCompilation = false
  for (const entry of entries) {
    needsCompilation ||= entry.needsCompilation
    for (const dep of entry.dependencies) {
      const spec = resolveDependencyCondaSpec(dep, excludedLower, bioconductorLower)
      if (spec && !condaSpecs.includes(spec)) condaSpecs.push(spec)
    }
  }
  if (needsCompilation) {
    for (const spec of ['compilers', 'make']) {
      if (!condaSpecs.includes(spec)) condaSpecs.push(spec)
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
  const visit = (entry: CranPackageEntry, path: readonly string[]): void => {
    const current = state.get(entry.name)
    if (current === 'done') return
    if (current === 'visiting') {
      throw new Error(
        `CRAN source fallback: dependency cycle ${[...path, entry.name].join(' -> ')}`
      )
    }
    state.set(entry.name, 'visiting')
    for (const dep of entry.dependencies) {
      const next = sourceSet.has(dep) ? byName.get(dep) : undefined
      if (next) visit(next, [...path, entry.name])
    }
    state.set(entry.name, 'done')
    ordered.push(entry)
  }
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    visit(entry, [])
  }
  return ordered
}

function parseDcfStanza(stanza: string): Map<string, string> {
  const fields = new Map<string, string>()
  let key: string | undefined
  for (const line of stanza.split('\n')) {
    if (/^\s/.test(line) && key) {
      fields.set(key, `${fields.get(key) ?? ''} ${line.trim()}`)
      continue
    }
    const separator = line.indexOf(':')
    if (separator <= 0) continue
    key = line.slice(0, separator).trim().toLowerCase()
    fields.set(key, line.slice(separator + 1).trim())
  }
  return fields
}

function parseDependencyField(value: string | undefined): string[] {
  if (!value) return []
  return value
    .split(',')
    .map((item) => item.replace(/\(.*?\)/g, '').trim())
    .filter((name) => /^[A-Za-z][A-Za-z0-9.]*$/.test(name) && name !== 'R')
}

function uniqueOrdered(values: readonly string[]): string[] {
  return [...new Set(values)]
}
