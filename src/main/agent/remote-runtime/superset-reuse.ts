import { sameRemoteRSpecPlan } from './r-yaml-environment'
import { containsSourcePackages } from './source-packages'
import {
  collectInstalledRPackages,
  parsedRecord,
  recordDigest,
  resolveEnvironmentPrefix,
  safeId,
  type EnvironmentRecord
} from './environment-record'
import { listEnvironmentMarkers } from './environment-transport'
import type { RemoteRuntimeWorkspace } from './types'
import {
  compileSpecRequirement,
  extractNormalizedSpecName,
  indexAvailableSpecs,
  type CompiledSpecRequirement
} from '../envs/spec-satisfaction'

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function hasValidCandidateShape(candidate: EnvironmentRecord, targetEnvId: string): boolean {
  if (!candidate || typeof candidate !== 'object') return false
  if (!safeId(candidate.envId) || candidate.envId === targetEnvId) return false
  return (
    isStringArray(candidate.packages) &&
    isStringArray(candidate.channels) &&
    isStringArray(candidate.added)
  )
}

interface CachedDigestResult {
  readonly envId: string
  readonly pkgLen: number
  readonly addedLen: number
  readonly valid: boolean
}

const verifiedDigestCache = new WeakMap<EnvironmentRecord, CachedDigestResult>()

function hasVerifiedCandidateDigest(candidate: EnvironmentRecord): boolean {
  const cached = verifiedDigestCache.get(candidate)
  if (
    cached &&
    cached.envId === candidate.envId &&
    cached.pkgLen === candidate.packages.length &&
    cached.addedLen === candidate.added.length
  ) {
    return cached.valid
  }
  const valid = recordDigest(candidate) === candidate.envId
  verifiedDigestCache.set(candidate, {
    envId: candidate.envId,
    pkgLen: candidate.packages.length,
    addedLen: candidate.added.length,
    valid
  })
  return valid
}

const normalizedChannelSetCache = new WeakMap<
  readonly string[],
  { readonly length: number; readonly set: ReadonlySet<string> }
>()

function getNormalizedChannelSet(channels: readonly string[]): ReadonlySet<string> {
  const cached = normalizedChannelSetCache.get(channels)
  if (cached && cached.length === channels.length) return cached.set
  const set = new Set<string>()
  for (let i = 0; i < channels.length; i += 1) {
    set.add(channels[i]!.trim().toLowerCase())
  }
  normalizedChannelSetCache.set(channels, { length: channels.length, set })
  return set
}

function channelsCoverNormalized(
  candidateChannels: readonly string[],
  normalizedTargetChannels: readonly string[]
): boolean {
  if (normalizedTargetChannels.length === 0) return true
  if (candidateChannels.length < normalizedTargetChannels.length) return false
  const available = getNormalizedChannelSet(candidateChannels)
  for (let i = 0; i < normalizedTargetChannels.length; i += 1) {
    if (!available.has(normalizedTargetChannels[i]!)) return false
  }
  return true
}

interface CompiledSupersetTarget {
  readonly envId: string
  readonly backend: 'uv' | 'conda'
  readonly baseRef: string
  readonly normalizedChannels: readonly string[]
  readonly sourcePackages: EnvironmentRecord['sourcePackages']
  readonly rSpec: EnvironmentRecord['rSpec']
  readonly uvLockSha256?: string
  readonly pythonVersion?: string
  readonly compiledAddedFastFilter?: CompiledSpecRequirement
  readonly compiledSpecs: CompiledSpecRequirement
}

const compiledTargetCache = new WeakMap<
  EnvironmentRecord,
  { readonly envId: string; readonly pkgLen: number; readonly compiled: CompiledSupersetTarget }
>()

function compileSupersetTarget(target: EnvironmentRecord): CompiledSupersetTarget {
  const cached = compiledTargetCache.get(target)
  if (cached && cached.envId === target.envId && cached.pkgLen === target.packages.length) {
    return cached.compiled
  }
  const backend = target.backend === 'uv' ? 'uv' : 'conda'
  const normalizedChannels = target.channels.map((ch) => ch.trim().toLowerCase())
  const compiledSpecs =
    backend === 'uv'
      ? compileSpecRequirement(target.added, { normalizePep503: true })
      : compileSpecRequirement(target.packages)
  const canPreFilterAdded =
    backend === 'conda' &&
    Array.isArray(target.added) &&
    target.added.length > 0 &&
    target.added.length < target.packages.length &&
    !target.sourcePackages?.length &&
    !target.rSpec
  const compiledAddedFastFilter = canPreFilterAdded
    ? compileSpecRequirement(target.added)
    : undefined
  const compiled: CompiledSupersetTarget = {
    envId: target.envId,
    backend,
    baseRef: target.baseRef,
    normalizedChannels,
    sourcePackages: target.sourcePackages,
    rSpec: target.rSpec,
    uvLockSha256: target.uvLockSha256,
    pythonVersion: target.pythonVersion,
    ...(compiledAddedFastFilter?.valid ? { compiledAddedFastFilter } : {}),
    compiledSpecs
  }
  compiledTargetCache.set(target, {
    envId: target.envId,
    pkgLen: target.packages.length,
    compiled
  })
  return compiled
}

const uvMergedPoolCache = new WeakMap<
  EnvironmentRecord,
  { readonly pkgLen: number; readonly addedLen: number; readonly pool: readonly string[] }
>()

function getUvCandidatePool(candidate: EnvironmentRecord): readonly string[] {
  if (candidate.added.length === 0) return candidate.packages
  const cached = uvMergedPoolCache.get(candidate)
  if (
    cached &&
    cached.pkgLen === candidate.packages.length &&
    cached.addedLen === candidate.added.length
  ) {
    return cached.pool
  }
  const pool = [...candidate.packages, ...candidate.added]
  uvMergedPoolCache.set(candidate, {
    pkgLen: candidate.packages.length,
    addedLen: candidate.added.length,
    pool
  })
  return pool
}

function matchesSupersetHeader(
  candidate: EnvironmentRecord,
  target: CompiledSupersetTarget
): boolean {
  if (!hasValidCandidateShape(candidate, target.envId)) return false
  const candidateBackend = candidate.backend === 'uv' ? 'uv' : 'conda'
  if (candidateBackend !== target.backend || candidate.baseRef !== target.baseRef) return false
  if (
    target.sourcePackages?.length &&
    !containsSourcePackages(candidate.sourcePackages, target.sourcePackages)
  ) {
    return false
  }
  if (target.rSpec && !sameRemoteRSpecPlan(candidate.rSpec, target.rSpec)) return false
  return channelsCoverNormalized(candidate.channels, target.normalizedChannels)
}

function matchesCondaSupersetSpecs(
  candidate: EnvironmentRecord,
  target: CompiledSupersetTarget
): boolean {
  const hasExtraR = Boolean(candidate.rSpec || candidate.sourcePackages?.length)
  const installedR = hasExtraR ? collectInstalledRPackages(candidate) : undefined
  const rOpts = installedR
    ? { installedRPackages: installedR.names, installedRPackageVersions: installedR.versions }
    : undefined
  if (
    target.compiledAddedFastFilter &&
    !target.compiledAddedFastFilter.satisfiedBy(candidate.packages, rOpts)
  ) {
    return false
  }
  return target.compiledSpecs.satisfiedBy(candidate.packages, rOpts)
}

function matchesCompiledSupersetMetadata(
  candidate: EnvironmentRecord,
  target: CompiledSupersetTarget
): boolean {
  if (!matchesSupersetHeader(candidate, target)) return false
  if (target.backend === 'uv') {
    return (
      Boolean(candidate.uvLockSha256) &&
      candidate.uvLockSha256 === target.uvLockSha256 &&
      candidate.pythonVersion === target.pythonVersion &&
      target.compiledSpecs.satisfiedBy(getUvCandidatePool(candidate))
    )
  }
  return matchesCondaSupersetSpecs(candidate, target)
}

/**
 * Returns true when `candidate` is an already-materialized remote environment on the
 * same host that safely satisfies every package, channel, and base-stack requirement
 * of `target` without downgrading or altering pinned version constraints.
 */
export function isCompatibleSupersetRecord(
  candidate: EnvironmentRecord,
  target: EnvironmentRecord
): boolean {
  const compiled = compileSupersetTarget(target)
  return (
    matchesCompiledSupersetMetadata(candidate, compiled) && hasVerifiedCandidateDigest(candidate)
  )
}

function totalPackageCount(record: EnvironmentRecord): number {
  const rSpecCount = record.rSpec
    ? record.rSpec.packages.length + record.rSpec.archived.length + record.rSpec.github.length
    : 0
  const sourceCount = record.sourcePackages?.length ?? 0
  return record.packages.length + rSpecCount + sourceCount
}

interface SupersetCandidateCatalog {
  readonly snapshot: readonly EnvironmentRecord[]
  readonly condaPostings: ReadonlyMap<string, readonly number[]>
  readonly uvPostings: ReadonlyMap<string, readonly number[]>
}

const seenCandidateArrays = new WeakSet<readonly EnvironmentRecord[]>()
const supersetCatalogCache = new WeakMap<readonly EnvironmentRecord[], SupersetCandidateCatalog>()

function addPostingTerm(
  postings: Map<string, number[]>,
  seenInDoc: Set<string>,
  term: string,
  docIdx: number
): void {
  if (seenInDoc.has(term)) return
  seenInDoc.add(term)
  let list = postings.get(term)
  if (!list) {
    list = []
    postings.set(term, list)
  }
  list.push(docIdx)
}

function addSpecListPostings(
  specs: readonly string[],
  normalizePep503: boolean,
  postings: Map<string, number[]>,
  seenInDoc: Set<string>,
  docIdx: number
): void {
  for (let i = 0; i < specs.length; i += 1) {
    const name = extractNormalizedSpecName(specs[i]!, normalizePep503)
    if (name) addPostingTerm(postings, seenInDoc, name, docIdx)
  }
}

function addInstalledRPostings(
  cand: EnvironmentRecord,
  condaPostings: Map<string, number[]>,
  seenInDoc: Set<string>,
  docIdx: number
): void {
  const installedR = collectInstalledRPackages(cand)
  for (const rName of installedR.names) {
    addPostingTerm(condaPostings, seenInDoc, rName, docIdx)
    if (!rName.startsWith('r-')) addPostingTerm(condaPostings, seenInDoc, `r-${rName}`, docIdx)
    if (!rName.startsWith('bioconductor-')) {
      addPostingTerm(condaPostings, seenInDoc, `bioconductor-${rName}`, docIdx)
    }
  }
}

function buildSupersetCandidateCatalog(
  candidates: readonly EnvironmentRecord[]
): SupersetCandidateCatalog {
  const condaPostings = new Map<string, number[]>()
  const uvPostings = new Map<string, number[]>()
  const seenInDoc = new Set<string>()

  for (let idx = 0; idx < candidates.length; idx += 1) {
    const cand = candidates[idx]!
    if (!cand || typeof cand !== 'object' || !isStringArray(cand.packages)) continue
    seenInDoc.clear()
    if (cand.backend === 'uv') {
      const pool = isStringArray(cand.added) ? getUvCandidatePool(cand) : cand.packages
      addSpecListPostings(pool, true, uvPostings, seenInDoc, idx)
      continue
    }
    addSpecListPostings(cand.packages, false, condaPostings, seenInDoc, idx)
    if (cand.rSpec || cand.sourcePackages?.length) {
      addInstalledRPostings(cand, condaPostings, seenInDoc, idx)
    }
  }

  const catalog: SupersetCandidateCatalog = {
    snapshot: candidates.slice(),
    condaPostings,
    uvPostings
  }
  supersetCatalogCache.set(candidates, catalog)
  return catalog
}

function getWarmSupersetCatalog(
  candidates: readonly EnvironmentRecord[]
): SupersetCandidateCatalog | undefined {
  const existing = supersetCatalogCache.get(candidates)
  if (existing && existing.snapshot.length === candidates.length) {
    let unchanged = true
    for (let i = 0; i < candidates.length; i += 1) {
      if (existing.snapshot[i] !== candidates[i]) {
        unchanged = false
        break
      }
    }
    if (unchanged) return existing
  }
  if (seenCandidateArrays.has(candidates)) {
    return buildSupersetCandidateCatalog(candidates)
  }
  seenCandidateArrays.add(candidates)
  return undefined
}

function selectRarestPostingIndices(
  catalog: SupersetCandidateCatalog,
  target: CompiledSupersetTarget
): readonly number[] | undefined {
  const requiredNames = target.compiledSpecs.requiredNames
  if (requiredNames.length === 0) return undefined
  const postingsMap = target.backend === 'uv' ? catalog.uvPostings : catalog.condaPostings
  const probeLimit = Math.min(requiredNames.length, 6)
  let shortest: readonly number[] | undefined
  for (let i = 0; i < probeLimit; i += 1) {
    const posting = postingsMap.get(requiredNames[i]!)
    if (!posting || posting.length === 0) return []
    if (!shortest || posting.length < shortest.length) {
      shortest = posting
      if (shortest.length === 1) break
    }
  }
  return shortest
}

function collectNarrowedSupersets(
  candidates: readonly EnvironmentRecord[],
  narrowedIndices: readonly number[],
  compiledTarget: CompiledSupersetTarget
): EnvironmentRecord[] {
  const matched: EnvironmentRecord[] = []
  const normalizePep503 = compiledTarget.backend === 'uv'
  for (let k = 0; k < narrowedIndices.length; k += 1) {
    const candidate = candidates[narrowedIndices[k]!]!
    const poolSource =
      normalizePep503 && isStringArray(candidate.added)
        ? getUvCandidatePool(candidate)
        : candidate.packages
    if (isStringArray(poolSource)) indexAvailableSpecs(poolSource, normalizePep503)
    if (matchesCompiledSupersetMetadata(candidate, compiledTarget)) {
      matched.push(candidate)
    }
  }
  return matched
}

/**
 * Picks the smallest compatible superset environment (fewest extra packages),
 * tie-broken deterministically by `envId`. Uses an inverted rarest-package posting
 * catalog + `O(K)` indexed spec pools on warm candidate sets and defers SHA-256
 * `recordDigest` integrity checks to winning candidates.
 */
export function selectBestSupersetRecord(
  candidates: readonly EnvironmentRecord[],
  target: EnvironmentRecord
): EnvironmentRecord | undefined {
  if (candidates.length === 0) return undefined
  const compiledTarget = compileSupersetTarget(target)
  if (!compiledTarget.compiledSpecs.valid) return undefined

  const catalog = getWarmSupersetCatalog(candidates)
  const narrowedIndices = catalog ? selectRarestPostingIndices(catalog, compiledTarget) : undefined
  if (narrowedIndices && narrowedIndices.length === 0) return undefined

  const matched = narrowedIndices
    ? collectNarrowedSupersets(candidates, narrowedIndices, compiledTarget)
    : candidates.filter((candidate) => matchesCompiledSupersetMetadata(candidate, compiledTarget))
  if (matched.length === 0) return undefined

  matched.sort((left, right) => {
    const pkgDiff = totalPackageCount(left) - totalPackageCount(right)
    if (pkgDiff !== 0) return pkgDiff
    const addedDiff = left.added.length - right.added.length
    if (addedDiff !== 0) return addedDiff
    return left.envId.localeCompare(right.envId)
  })

  return matched.find((candidate) => hasVerifiedCandidateDigest(candidate))
}

export function formatSupersetReuseNotice(envId: string): string {
  return `Reused existing compatible remote environment (${envId.slice(0, 12)})`
}

export async function listParsedEnvironmentMarkers(
  workspace: RemoteRuntimeWorkspace,
  signal: AbortSignal
): Promise<EnvironmentRecord[]> {
  const rawMarkers = await listEnvironmentMarkers(workspace, signal)
  const candidates: EnvironmentRecord[] = []
  const seenEnvIds = new Set<string>()
  for (const raw of rawMarkers) {
    const record = parsedRecord(raw)
    if (!record || !safeId(record.envId) || seenEnvIds.has(record.envId)) continue
    seenEnvIds.add(record.envId)
    candidates.push({
      ...record,
      prefix: resolveEnvironmentPrefix(workspace, record)
    })
  }
  return candidates
}

export async function findReusableRemoteSuperset(
  workspace: RemoteRuntimeWorkspace,
  target: EnvironmentRecord,
  signal: AbortSignal
): Promise<EnvironmentRecord | undefined> {
  const candidates = await listParsedEnvironmentMarkers(workspace, signal)
  if (candidates.length === 0) return undefined
  return selectBestSupersetRecord(candidates, target)
}
