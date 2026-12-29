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

const cranLowerIndexCache = new WeakMap<
  ReadonlyMap<string, CranPackageEntry>,
  { size: number; byLower: Map<string, CranPackageEntry> }
>()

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
    let pkgName: string | undefined
    let pkgVersion: string | undefined
    let routedPath: string | undefined
    let needsCompilation = false
    let dependsRaw: string | undefined
    let importsRaw: string | undefined
    let linkingToRaw: string | undefined
    let lastKey:
      | 'package'
      | 'version'
      | 'path'
      | 'needscompilation'
      | 'depends'
      | 'imports'
      | 'linkingto'
      | undefined

    while (pos < len) {
      let lineEnd = text.indexOf('\n', pos)
      if (lineEnd === -1) lineEnd = len
      let rawEnd = lineEnd
      if (rawEnd > pos && text.charCodeAt(rawEnd - 1) === 13) rawEnd -= 1
      const line = text.slice(pos, rawEnd)
      pos = lineEnd + 1
      if (line.length === 0 || line.trim().length === 0) break

      const firstChar = line.charCodeAt(0)
      if ((firstChar === 32 || firstChar === 9) && lastKey) {
        const cont = line.trim()
        if (lastKey === 'depends') dependsRaw = dependsRaw ? `${dependsRaw} ${cont}` : cont
        else if (lastKey === 'imports') importsRaw = importsRaw ? `${importsRaw} ${cont}` : cont
        else if (lastKey === 'linkingto') {
          linkingToRaw = linkingToRaw ? `${linkingToRaw} ${cont}` : cont
        } else if (lastKey === 'path') routedPath = routedPath ? `${routedPath} ${cont}` : cont
        continue
      }

      const sep = line.indexOf(':')
      if (sep <= 0) continue
      const key = line.slice(0, sep).trim().toLowerCase()
      const val = line.slice(sep + 1).trim()
      if (key === 'package') {
        pkgName = val
        lastKey = 'package'
      } else if (key === 'version') {
        pkgVersion = val
        lastKey = 'version'
      } else if (key === 'path') {
        routedPath = val
        lastKey = 'path'
      } else if (key === 'needscompilation') {
        needsCompilation = val.length === 3 && val.toLowerCase() === 'yes'
        lastKey = 'needscompilation'
      } else if (key === 'depends') {
        dependsRaw = val
        lastKey = 'depends'
      } else if (key === 'imports') {
        importsRaw = val
        lastKey = 'imports'
      } else if (key === 'linkingto') {
        linkingToRaw = val
        lastKey = 'linkingto'
      } else {
        lastKey = undefined
      }
    }

    if (!pkgName || !pkgVersion) continue
    if (routedPath) continue
    const existing = entries.get(pkgName)
    if (existing && compareRVersion(pkgVersion, existing.version) < 0) continue
    const dependencies: string[] = []
    let seenDeps: Set<string> | undefined
    const pushDeps = (raw: string | undefined): void => {
      if (!raw) return
      let start = 0
      const rLen = raw.length
      while (start <= rLen) {
        const comma = raw.indexOf(',', start)
        const end = comma === -1 ? rLen : comma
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
        if (j > i) {
          const first = raw.charCodeAt(i)
          if ((first >= 65 && first <= 90) || (first >= 97 && first <= 122)) {
            const dep = raw.slice(i, j)
            if (dep !== 'R') {
              let restValid = true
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
                restValid = false
                break
              }
              if (restValid) {
                if (!seenDeps) {
                  if (dependencies.indexOf(dep) === -1) {
                    dependencies.push(dep)
                    if (dependencies.length > 6) seenDeps = new Set(dependencies)
                  }
                } else if (!seenDeps.has(dep)) {
                  seenDeps.add(dep)
                  dependencies.push(dep)
                }
              }
            }
          }
        }
        if (comma === -1) break
        start = comma + 1
      }
    }
    pushDeps(dependsRaw)
    pushDeps(importsRaw)
    pushDeps(linkingToRaw)
    const entry: CranPackageEntry = {
      name: pkgName,
      version: pkgVersion,
      dependencies,
      needsCompilation
    }
    entries.set(pkgName, entry)
    byLower.set(pkgName.toLowerCase(), entry)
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

/** Find a CRAN entry for a conda `r-*` name, case-insensitively, in O(1) amortized time. */
export function findCranEntryForCondaName(
  index: ReadonlyMap<string, CranPackageEntry>,
  condaName: string
): CranPackageEntry | undefined {
  const name = condaSpecName(condaName)
  if (!name.startsWith('r-')) return undefined
  let cached = cranLowerIndexCache.get(index)
  if (!cached || cached.size !== index.size) {
    const byLower = new Map<string, CranPackageEntry>()
    for (const entry of index.values()) {
      const lower = entry.name.toLowerCase()
      if (!byLower.has(lower)) byLower.set(lower, entry)
    }
    cached = { size: index.size, byLower }
    cranLowerIndexCache.set(index, cached)
  }
  return cached.byLower.get(name.slice(2))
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
