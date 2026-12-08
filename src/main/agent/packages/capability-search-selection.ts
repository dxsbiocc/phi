import semver from 'semver'

import {
  prepareCapabilityQuery,
  scorePreparedCapabilityMatch,
  searchCapabilityIndex,
  type CapabilityMatchEntry,
  type CapabilitySearchIndex
} from './capability-matcher'
import type { LocalInstalledCapability } from './capability-service-types'
import type { LocalRegistry, RegistryPackageEntry } from './installer-types'
import { fnv1aUpdate } from './local-installed-capabilities'
import type { PackageType } from './manifest'

export const OFFICIAL_API_MATCH_BOOST = 35

export interface IndexedRegistryEntry extends CapabilityMatchEntry {
  registry: LocalRegistry
  entry: RegistryPackageEntry
}

export interface UnifiedSelectionItem {
  registry?: LocalRegistry
  entry?: RegistryPackageEntry
  suite?: string
  local?: LocalInstalledCapability
}

/** A source identity is host-owned; it does not assert a cryptographic trust tier. */
export function isOfficialSource(registry: LocalRegistry): boolean {
  return (
    registry.trust === 'official' ||
    (registry.kind === 'official' && registry.id === 'phi-packages')
  )
}

export function sourceRank(registry: LocalRegistry): number {
  return isOfficialSource(registry) ? 0 : registry.trust === 'builtin' ? 1 : 2
}

export function registryGenerationFingerprint(
  registries: readonly LocalRegistry[],
  preferred: ReadonlyMap<string, { registry: LocalRegistry; entry: RegistryPackageEntry }>
): string {
  let hash = 0x811c9dc5
  hash = fnv1aUpdate(hash, `${registries.length}:${preferred.size}`)
  for (const [key, { registry, entry }] of preferred) {
    const meta = entry as CapabilityMatchEntry
    hash = fnv1aUpdate(
      hash,
      `\0${key}\x1f${entry.version}\x1f${entry.title}\x1f${entry.summary}\x1f${entry.category ?? ''}\x1f${sourceRank(registry)}\x1f${meta.domain ?? ''}\x1f${(meta.keywords ?? []).join(',')}\x1f${(meta.aliases ?? []).join(',')}\x1f${(meta.tools ?? []).join(',')}\x1f${(meta.tags ?? []).join(',')}`
    )
  }
  return `${registries.length}:${preferred.size}:${(hash >>> 0).toString(16)}`
}

export function collectPreferredRegistryEntries(
  registries: readonly LocalRegistry[],
  type?: PackageType
): Map<string, { registry: LocalRegistry; entry: RegistryPackageEntry }> {
  const preferred = new Map<string, { registry: LocalRegistry; entry: RegistryPackageEntry }>()
  for (const registry of registries) {
    for (const entry of registry.packages) {
      if (type && type !== entry.type) continue
      const key = `${entry.type}:${entry.id}`
      const prior = preferred.get(key)
      if (
        !prior ||
        sourceRank(registry) < sourceRank(prior.registry) ||
        (sourceRank(registry) === sourceRank(prior.registry) &&
          semver.gt(entry.version, prior.entry.version))
      ) {
        preferred.set(key, { registry, entry })
      }
    }
  }
  return preferred
}

function findOfficialMatch(
  registry: LocalRegistry,
  entry: RegistryPackageEntry,
  officialMatches: readonly { type: PackageType; id: string; suite?: string }[]
): { type: PackageType; id: string; suite?: string } | undefined {
  if (!isOfficialSource(registry)) return undefined
  return officialMatches.find(
    (match) =>
      match.type === entry.type &&
      (match.id === entry.id || (entry.type === 'wrapper' && match.id.startsWith(`${entry.id}-`)))
  )
}

function localMergeKey(
  local: LocalInstalledCapability,
  preferred: ReadonlyMap<string, { registry: LocalRegistry; entry: RegistryPackageEntry }>
): string {
  const directKey = `${local.type}:${local.id}`
  if (preferred.has(directKey)) return directKey
  if (local.packageId) {
    const packageKey = `${local.type}:${local.packageId}`
    if (preferred.has(packageKey)) return packageKey
  }
  return directKey
}

export function selectUnifiedEntries(params: {
  preferred: ReadonlyMap<string, { registry: LocalRegistry; entry: RegistryPackageEntry }>
  localByKey: ReadonlyMap<string, LocalInstalledCapability>
  regIndex: CapabilitySearchIndex<IndexedRegistryEntry>
  localIndex: CapabilitySearchIndex<LocalInstalledCapability> | undefined
  query: string
  limit: number
  officialMatches: readonly { type: PackageType; id: string; suite?: string }[]
}): UnifiedSelectionItem[] {
  const { preferred, localByKey, regIndex, localIndex, query, limit, officialMatches } = params

  const localByMergedKey = new Map<string, LocalInstalledCapability>()
  for (const local of localByKey.values()) {
    const mergeKey = localMergeKey(local, preferred)
    const prior = localByMergedKey.get(mergeKey)
    if (!prior || (local.precedence ?? 0) > (prior.precedence ?? 0)) {
      localByMergedKey.set(mergeKey, local)
    }
  }

  const regHits = new Map<
    string,
    {
      registry: LocalRegistry
      entry: RegistryPackageEntry
      suite?: string
      matchedApi: boolean
      score: number
    }
  >()

  if (regIndex.docCount > 0) {
    for (const hit of searchCapabilityIndex(regIndex, query, regIndex.docCount)) {
      const key = `${hit.entry.entry.type}:${hit.entry.entry.id}`
      regHits.set(key, {
        registry: hit.entry.registry,
        entry: hit.entry.entry,
        matchedApi: false,
        score: hit.score
      })
    }
  }

  if (officialMatches.length > 0) {
    for (const [key, { registry, entry }] of preferred) {
      const apiHit = findOfficialMatch(registry, entry, officialMatches)
      if (!apiHit) continue
      const existing = regHits.get(key)
      regHits.set(key, {
        registry,
        entry,
        ...(apiHit.suite ? { suite: apiHit.suite } : {}),
        matchedApi: true,
        score: (existing?.score ?? 0) + OFFICIAL_API_MATCH_BOOST
      })
    }
  }

  const localHits = new Map<string, { entry: LocalInstalledCapability; score: number }>()
  if (localIndex && localIndex.docCount > 0) {
    for (const hit of searchCapabilityIndex(localIndex, query, localIndex.docCount)) {
      const mergeKey = localMergeKey(hit.entry, preferred)
      const prior = localHits.get(mergeKey)
      if (!prior || hit.score > prior.score) {
        localHits.set(mergeKey, { entry: hit.entry, score: hit.score })
      }
    }
  }

  const matchedKeys = new Set<string>([...regHits.keys(), ...localHits.keys()])
  const merged = [...matchedKeys].map((key) => {
    const regHit = regHits.get(key)
    const regFallback = regHit ? undefined : preferred.get(key)
    const registry = regHit?.registry ?? regFallback?.registry
    const entry = regHit?.entry ?? regFallback?.entry
    const local = localHits.get(key)?.entry ?? localByMergedKey.get(key)
    return {
      ...(registry && entry ? { registry, entry } : {}),
      ...(regHit?.suite ? { suite: regHit.suite } : {}),
      ...(local ? { local } : {}),
      id: entry?.id ?? local!.id,
      score: Math.max(regHit?.score ?? 0, localHits.get(key)?.score ?? 0),
      rank: registry ? sourceRank(registry) : 1,
      matchedApi: Boolean(regHit?.matchedApi)
    }
  })

  return merged
    .sort(
      (left, right) =>
        right.score - left.score ||
        left.rank - right.rank ||
        Number(right.matchedApi) - Number(left.matchedApi) ||
        left.id.localeCompare(right.id)
    )
    .slice(0, limit)
    .map(({ registry, entry, suite, local }) => ({
      ...(registry && entry ? { registry, entry } : {}),
      ...(suite ? { suite } : {}),
      ...(local ? { local } : {})
    }))
}

export function selectExternalEntries(
  registries: LocalRegistry[],
  query: string,
  limit: number,
  type?: PackageType
): Array<{ registry: LocalRegistry; entry: RegistryPackageEntry }> {
  const preparedQuery = prepareCapabilityQuery(query)
  return [...collectPreferredRegistryEntries(registries, type).values()]
    .map((candidate) => ({
      ...candidate,
      score: scorePreparedCapabilityMatch(preparedQuery, candidate.entry)
    }))
    .sort(
      (left, right) =>
        right.score - left.score ||
        sourceRank(left.registry) - sourceRank(right.registry) ||
        left.entry.id.localeCompare(right.entry.id)
    )
    .slice(0, limit)
    .map(({ registry, entry }) => ({ registry, entry }))
}
