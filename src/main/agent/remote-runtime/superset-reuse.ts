import { sameRemoteRSpecPlan } from './r-yaml-environment'
import { sameSourcePackages } from './source-packages'
import { parsedRecord, recordDigest, safeId, type EnvironmentRecord } from './environment-record'
import { listEnvironmentMarkers } from './environment-transport'
import type { RemoteRuntimeWorkspace } from './types'

interface ParsedSpec {
  readonly channel?: string
  readonly name: string
  readonly constraint: string
  readonly normalized: string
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
  return {
    ...(channel ? { channel } : {}),
    name,
    constraint,
    normalized: `${channel ? `${channel}::` : ''}${name}${constraint}`
  }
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

function collectInstalledRPackageNames(record: EnvironmentRecord): Set<string> {
  const names = new Set<string>()
  const addName = (raw: string): void => {
    const cleaned = raw.trim().toLowerCase()
    if (cleaned) names.add(cleaned)
  }
  if (record.rSpec) {
    for (const pkg of record.rSpec.packages) addName(pkg)
    for (const pkg of record.rSpec.archived) addName(pkg.name)
    for (const pkg of record.rSpec.github) addName(pkg.name)
  }
  if (record.sourcePackages) {
    for (const pkg of record.sourcePackages) {
      if (pkg.language === 'r') addName(pkg.name)
    }
  }
  return names
}

function specSatisfiedByRPackages(target: ParsedSpec, rPackages: ReadonlySet<string>): boolean {
  if (rPackages.size === 0 || target.channel || target.constraint) return false
  if (rPackages.has(target.name)) return true
  const bare = target.name.replace(/^(?:r-|bioconductor-)/, '')
  if (bare === target.name) return false
  return rPackages.has(bare)
}

function allSpecsSatisfied(
  required: readonly string[],
  available: readonly string[],
  normalizePep503: boolean,
  installedRPackages: ReadonlySet<string> = new Set()
): boolean {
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

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isValidCandidateRecord(candidate: EnvironmentRecord, targetEnvId: string): boolean {
  if (!candidate || typeof candidate !== 'object') return false
  if (!safeId(candidate.envId) || candidate.envId === targetEnvId) return false
  if (
    !isStringArray(candidate.packages) ||
    !isStringArray(candidate.channels) ||
    !isStringArray(candidate.added)
  ) {
    return false
  }
  return recordDigest(candidate) === candidate.envId
}

function channelsCover(
  candidateChannels: readonly string[],
  targetChannels: readonly string[]
): boolean {
  const available = new Set(candidateChannels.map((ch) => ch.trim().toLowerCase()))
  return targetChannels.every((ch) => available.has(ch.trim().toLowerCase()))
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
  if (!isValidCandidateRecord(candidate, target.envId)) return false
  const candidateBackend = candidate.backend === 'uv' ? 'uv' : 'conda'
  const targetBackend = target.backend === 'uv' ? 'uv' : 'conda'
  if (candidateBackend !== targetBackend || candidate.baseRef !== target.baseRef) return false
  if (
    target.sourcePackages?.length &&
    !sameSourcePackages(candidate.sourcePackages, target.sourcePackages)
  ) {
    return false
  }
  if (target.rSpec && !sameRemoteRSpecPlan(candidate.rSpec, target.rSpec)) return false
  if (!channelsCover(candidate.channels, target.channels)) return false

  if (targetBackend === 'uv') {
    if (!candidate.uvLockSha256 || candidate.uvLockSha256 !== target.uvLockSha256) return false
    if (candidate.pythonVersion !== target.pythonVersion) return false
    return allSpecsSatisfied(target.added, [...candidate.packages, ...candidate.added], true)
  }

  return allSpecsSatisfied(
    target.packages,
    candidate.packages,
    false,
    collectInstalledRPackageNames(candidate)
  )
}

function totalPackageCount(record: EnvironmentRecord): number {
  const rSpecCount = record.rSpec
    ? record.rSpec.packages.length + record.rSpec.archived.length + record.rSpec.github.length
    : 0
  const sourceCount = record.sourcePackages?.length ?? 0
  return record.packages.length + rSpecCount + sourceCount
}

/**
 * Picks the smallest compatible superset environment (fewest extra packages),
 * tie-broken deterministically by `envId`.
 */
export function selectBestSupersetRecord(
  candidates: readonly EnvironmentRecord[],
  target: EnvironmentRecord
): EnvironmentRecord | undefined {
  const compatible = candidates.filter((candidate) => isCompatibleSupersetRecord(candidate, target))
  if (compatible.length === 0) return undefined
  compatible.sort((left, right) => {
    const pkgDiff = totalPackageCount(left) - totalPackageCount(right)
    if (pkgDiff !== 0) return pkgDiff
    const addedDiff = left.added.length - right.added.length
    if (addedDiff !== 0) return addedDiff
    return left.envId.localeCompare(right.envId)
  })
  return compatible[0]
}

export function formatSupersetReuseNotice(envId: string): string {
  return `Reused existing compatible remote environment (${envId.slice(0, 12)})`
}

export async function findReusableRemoteSuperset(
  workspace: RemoteRuntimeWorkspace,
  target: EnvironmentRecord,
  signal: AbortSignal
): Promise<EnvironmentRecord | undefined> {
  const rawMarkers = await listEnvironmentMarkers(workspace, signal)
  if (rawMarkers.length === 0) return undefined
  const candidates: EnvironmentRecord[] = []
  for (const raw of rawMarkers) {
    const record = parsedRecord(raw)
    if (record) candidates.push(record)
  }
  return selectBestSupersetRecord(candidates, target)
}
