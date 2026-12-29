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
  condaSpecConstraint,
  condaSpecName,
  findCranEntryForCondaName,
  isValidCranPackageName,
  parseCranPackagesIndex,
  planCranSourceInstall,
  type CranPackageEntry
} from './r-cran-closure'
import { sourceArchiveUrls } from './source-packages'
import { satisfiesRVersionConstraint, specsSatisfied } from './spec-satisfaction'

/** Solver rounds after the first failure; each round may promote more `r-*` specs to source. */
export const MAX_CRAN_FALLBACK_ROUNDS = 3

/** What the fallback needs from the build host. Injected so tests can fake the network. */
export interface CranFallbackTransport {
  /** Return CRAN `PACKAGES` stanzas covering the given lower-cased package names. */
  queryIndex(
    lowerNames: readonly string[],
    signal: AbortSignal,
    options?: { refresh?: boolean }
  ): Promise<string>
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
  /** Conda specs already declared by the base environment. */
  basePackages?: readonly string[]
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

interface CranIndexResolutionContext {
  index: Map<string, CranPackageEntry>
  readonly approved: ReadonlySet<string>
  readonly bioconductorLower: Set<string>
  readonly retriedBioconductorLower: Set<string>
  readonly transport: CranFallbackTransport
  readonly signal: AbortSignal
  refreshedIndex: boolean
}

function stripRPrefix(spec: string): string {
  const name = condaSpecName(spec)
  return name.startsWith('r-') ? name.slice(2) : name
}

function mergeParsedCranEntries(
  current: Map<string, CranPackageEntry>,
  text: string
): Map<string, CranPackageEntry> {
  const parsed = parseCranPackagesIndex(text)
  if (parsed.size === 0) return current
  const next = new Map(current)
  for (const [name, entry] of parsed) next.set(name, entry)
  return next
}

async function queryValidMissingSpecs(
  ctx: CranIndexResolutionContext,
  missingSpecs: readonly string[]
): Promise<void> {
  const queryableSpecs = missingSpecs.filter((spec) => isValidCranPackageName(stripRPrefix(spec)))
  const wanted = queryableSpecs.filter((spec) => !findCranEntryForCondaName(ctx.index, spec))
  if (wanted.length > 0) {
    const text = await ctx.transport.queryIndex(wanted.map(stripRPrefix), ctx.signal)
    ctx.index = mergeParsedCranEntries(ctx.index, text)
  }
  const unresolved = queryableSpecs.filter((spec) => !findCranEntryForCondaName(ctx.index, spec))
  if (unresolved.length > 0 && !ctx.refreshedIndex) {
    ctx.refreshedIndex = true
    const refreshedText = await ctx.transport.queryIndex(unresolved.map(stripRPrefix), ctx.signal, {
      refresh: true
    })
    ctx.index = mergeParsedCranEntries(ctx.index, refreshedText)
  }
}

async function loadCranIndexForMissing(
  ctx: CranIndexResolutionContext,
  missingSpecs: readonly string[],
  original: unknown
): Promise<CranPackageEntry[]> {
  await queryValidMissingSpecs(ctx, missingSpecs)

  const resolvedEntries: CranPackageEntry[] = []
  const hardUnresolved: string[] = []
  for (const spec of missingSpecs) {
    const bare = stripRPrefix(spec)
    if (!isValidCranPackageName(bare)) {
      hardUnresolved.push(spec)
      continue
    }
    const entry = findCranEntryForCondaName(ctx.index, spec)
    if (entry) {
      resolvedEntries.push(entry)
      continue
    }
    const normalized = condaSpecName(spec)
    if (
      !ctx.approved.has(normalized) &&
      bare.length > 0 &&
      !ctx.retriedBioconductorLower.has(bare)
    ) {
      ctx.retriedBioconductorLower.add(bare)
      ctx.bioconductorLower.add(bare)
    } else {
      hardUnresolved.push(spec)
    }
  }
  if (hardUnresolved.length > 0) {
    const detail = original instanceof Error ? `${original.message}\n` : ''
    throw new Error(
      `${detail}CRAN source fallback: ${hardUnresolved.join(', ')} is not on conda-forge/bioconda and not in the current CRAN index. Bioconductor packages use bioconductor-<lowercase>; GitHub-only or archived CRAN packages are not installed automatically.`
    )
  }
  return resolvedEntries
}

async function resolveCranSourceArchive(
  entry: CranPackageEntry,
  shaByKey: Map<string, string>,
  transport: CranFallbackTransport,
  signal: AbortSignal,
  onProgress?: (message: string) => void
): Promise<SourcePackage> {
  const key = `${entry.name}@${entry.version}`
  let sha256 = shaByKey.get(key)
  if (!sha256) {
    onProgress?.(`Downloading CRAN source ${entry.name} ${entry.version}...`)
    const urls = sourceArchiveUrls({
      language: 'r',
      name: entry.name,
      source: 'cran',
      ref: entry.version,
      sha256: '0'.repeat(64)
    })
    sha256 = await transport.fetchArchiveSha256(urls, signal)
    shaByKey.set(key, sha256)
  }
  return { language: 'r', name: entry.name, source: 'cran', ref: entry.version, sha256 }
}

function mergeBaseSourcePackages(
  baseSourcePackages: readonly SourcePackage[] | undefined,
  sourcePackages: readonly SourcePackage[]
): SourcePackage[] {
  const own = new Set(sourcePackages.map((pkg) => pkg.name.toLowerCase()))
  return [
    ...(baseSourcePackages ?? []).filter((pkg) => !own.has(pkg.name.toLowerCase())),
    ...sourcePackages
  ]
}

export async function buildWithCranFallback<T>(
  options: CranFallbackOptions<T>
): Promise<CranFallbackOutcome<T>> {
  const approved = new Set(options.requestedPackages.map(condaSpecName))
  const requestedConstraints = collectRequestedRConstraints(options.requestedPackages)
  const rBaseSources = (options.baseSourcePackages ?? []).filter((pkg) => pkg.language === 'r')
  const satisfiedSourceLower = new Set(rBaseSources.map((pkg) => pkg.name.toLowerCase()))
  const satisfiedSourceVersions = new Map<string, string>()
  for (const pkg of rBaseSources) {
    if (pkg.source === 'cran' || /^\d+(?:[.-]\d+)*$/u.test(pkg.ref)) {
      satisfiedSourceVersions.set(pkg.name.toLowerCase(), pkg.ref)
    }
  }
  const isSatisfiedByBaseSource = (spec: string): boolean =>
    satisfiedSourceLower.size > 0 &&
    specsSatisfied([spec], [], {
      installedRPackages: satisfiedSourceLower,
      installedRPackageVersions: satisfiedSourceVersions
    })
  const indexCtx: CranIndexResolutionContext = {
    index: new Map<string, CranPackageEntry>(),
    approved,
    bioconductorLower: collectBioconductorPackageNames([
      ...(options.basePackages ?? []),
      ...options.requestedPackages
    ]),
    retriedBioconductorLower: new Set<string>(),
    transport: options.transport,
    signal: options.signal,
    refreshedIndex: false
  }
  const shaByKey = new Map<string, string>()
  const sourceNames: string[] = []
  const sourceNameSet = new Set<string>()
  // Skip requested `r-*` specs already satisfied by `baseSourcePackages` across Round 0 and retries.
  let packages = options.requestedPackages.filter((spec) => !isSatisfiedByBaseSource(spec))
  let condaSpecs: string[] = []
  let sourcePackages: SourcePackage[] = []
  let builtSourceNameSet = new Set<string>()

  const promote = async (missing: readonly string[], error: unknown): Promise<boolean> => {
    options.onProgress?.(`Resolving ${missing.join(', ')} from CRAN source...`)
    const resolvedEntries = await loadCranIndexForMissing(indexCtx, missing, error)
    for (const entry of resolvedEntries) {
      validateRequestedConstraints(condaNameForCranPackage(entry.name), entry, requestedConstraints)
      if (!sourceNameSet.has(entry.name)) {
        sourceNameSet.add(entry.name)
        sourceNames.push(entry.name)
      }
    }
    const plan = planCranSourceInstall(indexCtx.index, sourceNames, {
      satisfiedSourceLower,
      bioconductorLower: indexCtx.bioconductorLower
    })
    const extra = plan.sourcePackages.filter(
      (entry) =>
        !approved.has(condaNameForCranPackage(entry.name)) &&
        !satisfiedSourceLower.has(entry.name.toLowerCase()) &&
        !builtSourceNameSet.has(entry.name)
    )
    if (extra.length > 0 && !(await options.confirmExtraSource(extra))) return false

    const resolved: SourcePackage[] = []
    for (const entry of plan.sourcePackages) {
      resolved.push(
        await resolveCranSourceArchive(
          entry,
          shaByKey,
          options.transport,
          options.signal,
          options.onProgress
        )
      )
    }
    sourcePackages = resolved
    builtSourceNameSet = new Set(resolved.map((pkg) => pkg.name))
    condaSpecs = plan.condaSpecs
    const sourceConda = new Set(sourceNames.map(condaNameForCranPackage))
    packages = mergeRequestedAndPlanCondaSpecs(
      options.requestedPackages.filter(
        (spec) => !sourceConda.has(condaSpecName(spec)) && !isSatisfiedByBaseSource(spec)
      ),
      plan.condaSpecs
    )
    return true
  }

  for (let round = 0; ; round += 1) {
    options.signal.throwIfAborted()
    try {
      const merged = mergeBaseSourcePackages(options.baseSourcePackages, sourcePackages)
      const result = await options.build({ packages, sourcePackages: merged })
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
}

function collectBioconductorPackageNames(specs: readonly string[]): Set<string> {
  const result = new Set<string>()
  for (const spec of specs) {
    const name = condaSpecName(spec)
    if (name.startsWith('bioconductor-') && name.length > 'bioconductor-'.length) {
      result.add(name.slice('bioconductor-'.length))
    }
  }
  return result
}

function collectRequestedRConstraints(
  requestedPackages: readonly string[]
): Map<string, Array<{ rawSpec: string; constraint: string }>> {
  const map = new Map<string, Array<{ rawSpec: string; constraint: string }>>()
  for (const rawSpec of requestedPackages) {
    const name = condaSpecName(rawSpec)
    if (!name.startsWith('r-')) continue
    const constraint = condaSpecConstraint(rawSpec)
    if (!constraint) continue
    const list = map.get(name) ?? []
    list.push({ rawSpec, constraint })
    map.set(name, list)
  }
  return map
}

function validateRequestedConstraints(
  spec: string,
  entry: CranPackageEntry,
  requestedConstraints: ReadonlyMap<string, ReadonlyArray<{ rawSpec: string; constraint: string }>>
): void {
  const checks = requestedConstraints.get(condaSpecName(spec))
  if (!checks) return
  for (const check of checks) {
    if (!satisfiesRVersionConstraint(entry.version, check.constraint)) {
      throw new Error(
        `CRAN source fallback: requested "${check.rawSpec}" is not satisfied by CRAN ${entry.name} ${entry.version} (archived CRAN versions are not installed automatically).`
      )
    }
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

/**
 * Preserves distinct version constraints on the same requested package (e.g.
 * `["r-rcpp>=1.0", "r-rcpp<2.0"]`) while omitting redundant unconstrained `planSpecs`
 * whose package name is already present in `retainedRequested`.
 */
function mergeRequestedAndPlanCondaSpecs(
  retainedRequested: readonly string[],
  planSpecs: readonly string[]
): string[] {
  const seenExact = new Set<string>()
  const coveredNames = new Set<string>()
  const result: string[] = []
  for (const spec of retainedRequested) {
    const trimmed = spec.trim()
    if (seenExact.has(trimmed)) continue
    seenExact.add(trimmed)
    coveredNames.add(condaSpecName(trimmed))
    result.push(spec)
  }
  for (const planSpec of planSpecs) {
    const name = condaSpecName(planSpec)
    if (coveredNames.has(name)) continue
    coveredNames.add(name)
    result.push(planSpec)
  }
  return result
}
