/**
 * Shared CRAN source fallback loop for `env_request` (remote SSH and local builds).
 *
 * When the conda solver reports that only requested `r-*` specs do not exist, resolve
 * those packages from the CRAN index, install them from source (their dependencies via
 * conda), and retry. Availability always comes from the solver; see r-cran-closure.ts.
 */
import type { SourcePackage } from './contract'
import {
  condaNameForCranPackage,
  condaSpecName,
  findCranEntryForCondaName,
  parseCranPackagesIndex,
  planCranSourceInstall,
  type CranPackageEntry
} from './r-cran-closure'
import { sourceArchiveUrls } from './source-packages'

/** Solver rounds after the first failure; each round may promote more `r-*` specs to source. */
export const MAX_CRAN_FALLBACK_ROUNDS = 3

/** What the fallback needs from the build host. Injected so tests can fake the network. */
export interface CranFallbackTransport {
  /** Return CRAN `PACKAGES` stanzas covering the given lower-cased package names. */
  queryIndex(lowerNames: readonly string[], signal: AbortSignal): Promise<string>
  /** Download the source archive into the host's `sources/<sha256>` cache; return the sha256. */
  fetchArchiveSha256(urls: readonly string[], signal: AbortSignal): Promise<string>
}

export interface CranFallbackAttempt {
  packages: string[]
  sourcePackages: SourcePackage[]
}

export interface CranFallbackSummary {
  sourcePackages: SourcePackage[]
  condaSpecs: string[]
}

export interface CranFallbackOptions<T> {
  /** Packages exactly as the user approved them. */
  requestedPackages: readonly string[]
  /** Source packages already declared by the base environment. */
  baseSourcePackages?: readonly SourcePackage[]
  transport: CranFallbackTransport
  signal: AbortSignal
  /** Missing conda specs reported by a failed build, or undefined if not a missing-package failure. */
  missingSpecsOf: (error: unknown) => readonly string[] | undefined
  build: (attempt: CranFallbackAttempt) => Promise<T>
  /** Ask the user before compiling source packages they did not request. False aborts. */
  confirmExtraSource: (extra: readonly CranPackageEntry[]) => Promise<boolean>
  onProgress?: (message: string) => void
}

export type CranFallbackOutcome<T> =
  { kind: 'built'; result: T; fallback?: CranFallbackSummary } | { kind: 'declined' }

export async function buildWithCranFallback<T>(
  options: CranFallbackOptions<T>
): Promise<CranFallbackOutcome<T>> {
  const approved = new Set(options.requestedPackages.map(condaSpecName))
  const index = new Map<string, CranPackageEntry>()
  const shaByKey = new Map<string, string>()
  const sourceNames: string[] = []
  let packages = [...options.requestedPackages]
  let condaSpecs: string[] = []
  let sourcePackages: SourcePackage[] = []

  for (let round = 0; ; round += 1) {
    options.signal.throwIfAborted()
    try {
      const result = await options.build({ packages, sourcePackages: mergedSource() })
      return {
        kind: 'built',
        result,
        ...(sourcePackages.length > 0 ? { fallback: { sourcePackages, condaSpecs } } : {})
      }
    } catch (error) {
      const missing = cranFallbackCandidates(options.missingSpecsOf(error), packages)
      if (!missing || round >= MAX_CRAN_FALLBACK_ROUNDS) throw error
      if (!(await promote(missing, error))) return { kind: 'declined' }
    }
  }

  /** Move `missing` to source installs and recompute specs; false if the user declines. */
  async function promote(missing: readonly string[], error: unknown): Promise<boolean> {
    options.onProgress?.(`Resolving ${missing.join(', ')} from CRAN source...`)
    await loadIndex(missing, error)
    for (const spec of missing) {
      const entry = findCranEntryForCondaName(index, spec)!
      if (!sourceNames.includes(entry.name)) sourceNames.push(entry.name)
    }
    const plan = planCranSourceInstall(index, sourceNames)
    const extra = plan.sourcePackages.filter(
      (entry) =>
        !approved.has(condaNameForCranPackage(entry.name)) &&
        !sourcePackages.some((pkg) => pkg.name === entry.name)
    )
    if (extra.length > 0 && !(await options.confirmExtraSource(extra))) return false

    const resolved: SourcePackage[] = []
    for (const entry of plan.sourcePackages) resolved.push(await resolvedSourcePackage(entry))
    sourcePackages = resolved
    condaSpecs = plan.condaSpecs
    const sourceConda = new Set(sourceNames.map(condaNameForCranPackage))
    packages = uniqueSpecs([
      ...packages.filter((spec) => !sourceConda.has(condaSpecName(spec))),
      ...plan.condaSpecs
    ])
    return true
  }

  function mergedSource(): SourcePackage[] {
    const own = new Set(sourcePackages.map((pkg) => pkg.name))
    return [
      ...(options.baseSourcePackages ?? []).filter((pkg) => !own.has(pkg.name)),
      ...sourcePackages
    ]
  }

  async function loadIndex(missingSpecs: readonly string[], original: unknown): Promise<void> {
    const wanted = missingSpecs.filter((spec) => !findCranEntryForCondaName(index, spec))
    if (wanted.length > 0) {
      const text = await options.transport.queryIndex(
        wanted.map((spec) => condaSpecName(spec).slice(2)),
        options.signal
      )
      for (const [name, entry] of parseCranPackagesIndex(text)) index.set(name, entry)
    }
    const unresolved = missingSpecs.filter((spec) => !findCranEntryForCondaName(index, spec))
    if (unresolved.length > 0) {
      const detail = original instanceof Error ? `${original.message}\n` : ''
      throw new Error(
        `${detail}CRAN source fallback: ${unresolved.join(', ')} is not on conda-forge/bioconda and not in the current CRAN index. Bioconductor packages use bioconductor-<lowercase>; GitHub-only or archived CRAN packages are not installed automatically.`
      )
    }
  }

  async function resolvedSourcePackage(entry: CranPackageEntry): Promise<SourcePackage> {
    const key = `${entry.name}@${entry.version}`
    let sha256 = shaByKey.get(key)
    if (!sha256) {
      options.onProgress?.(`Downloading CRAN source ${entry.name} ${entry.version}...`)
      const urls = sourceArchiveUrls({
        language: 'r',
        name: entry.name,
        source: 'cran',
        ref: entry.version,
        sha256: '0'.repeat(64)
      })
      sha256 = await options.transport.fetchArchiveSha256(urls, options.signal)
      shaByKey.set(key, sha256)
    }
    return { language: 'r', name: entry.name, source: 'cran', ref: entry.version, sha256 }
  }
}

/** Missing specs eligible for fallback: every one is a requested `r-*` spec. */
export function cranFallbackCandidates(
  missingSpecs: readonly string[] | undefined,
  packages: readonly string[]
): string[] | undefined {
  const missing = (missingSpecs ?? []).map(condaSpecName)
  if (missing.length === 0) return undefined
  const requested = new Set(packages.map(condaSpecName))
  if (!missing.every((name) => name.startsWith('r-') && requested.has(name))) return undefined
  return [...new Set(missing)]
}

/** One-line notice for the tool result so the agent and user can audit what was compiled. */
export function formatCranFallbackNotice(summary: CranFallbackSummary): string {
  const source = summary.sourcePackages.map((pkg) => `${pkg.name} ${pkg.ref}`).join(', ')
  const conda = summary.condaSpecs.length > 0 ? summary.condaSpecs.join(', ') : 'none'
  return `Not on conda-forge/bioconda; built from CRAN source: ${source}. Dependencies from conda: ${conda}`
}

export function cranExtraSourceQuestion(extra: readonly CranPackageEntry[]): string {
  return `以下 R 依赖包在 conda-forge/bioconda 上不存在，将从 CRAN 下载源码并在隔离环境中编译安装：${extra
    .map((entry) => `${entry.name} ${entry.version}`)
    .join('、')}。`
}

function uniqueSpecs(specs: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const spec of specs) {
    const name = condaSpecName(spec)
    if (seen.has(name)) continue
    seen.add(name)
    result.push(spec)
  }
  return result
}
