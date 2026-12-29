import { sameRemoteRSpecPlan } from './r-yaml-environment'
import { containsSourcePackages } from './source-packages'
import {
  collectInstalledRPackages,
  parsedRecord,
  recordDigest,
  safeId,
  type EnvironmentRecord
} from './environment-record'
import { listEnvironmentMarkers } from './environment-transport'
import type { RemoteRuntimeWorkspace } from './types'
import { specsSatisfied } from '../envs/spec-satisfaction'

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

function uvRecordSatisfies(candidate: EnvironmentRecord, target: EnvironmentRecord): boolean {
  if (!candidate.uvLockSha256 || candidate.uvLockSha256 !== target.uvLockSha256) return false
  if (candidate.pythonVersion !== target.pythonVersion) return false
  return specsSatisfied(target.added, [...candidate.packages, ...candidate.added], {
    normalizePep503: true
  })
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
    !containsSourcePackages(candidate.sourcePackages, target.sourcePackages)
  ) {
    return false
  }
  if (target.rSpec && !sameRemoteRSpecPlan(candidate.rSpec, target.rSpec)) return false
  if (!channelsCover(candidate.channels, target.channels)) return false

  if (targetBackend === 'uv') return uvRecordSatisfies(candidate, target)

  const installedR = collectInstalledRPackages(candidate)
  return specsSatisfied(target.packages, candidate.packages, {
    installedRPackages: installedR.names,
    installedRPackageVersions: installedR.versions
  })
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

export async function listParsedEnvironmentMarkers(
  workspace: RemoteRuntimeWorkspace,
  signal: AbortSignal
): Promise<EnvironmentRecord[]> {
  const rawMarkers = await listEnvironmentMarkers(workspace, signal)
  const candidates: EnvironmentRecord[] = []
  for (const raw of rawMarkers) {
    const record = parsedRecord(raw)
    if (record) candidates.push(record)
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
