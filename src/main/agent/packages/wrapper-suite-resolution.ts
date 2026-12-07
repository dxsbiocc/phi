import semver from 'semver'

import type { LocalRegistry, RegistryPackageEntry } from './installer-types'

const MODULE_PACKAGE_ID = /^module-(nf-core|local)-(.+)$/

function normalizeSlugToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/_/g, '-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

function titleToolToken(title: string): string | undefined {
  const first = title.trim().split(/\s+/)[0]
  if (!first) return undefined
  const normalized = normalizeSlugToken(first)
  return normalized.length >= 2 ? normalized : undefined
}

function latestWrapperById(
  registry: LocalRegistry,
  preferred: RegistryPackageEntry
): Map<string, RegistryPackageEntry> {
  const byId = new Map<string, RegistryPackageEntry>()
  for (const item of registry.packages) {
    if (item.type !== 'wrapper') continue
    const prior = byId.get(item.id)
    if (!prior || semver.gt(item.version, prior.version)) {
      byId.set(item.id, item)
    }
  }
  byId.set(preferred.id, preferred)
  return byId
}

/**
 * Expands a single subcommand wrapper module package into the full tool suite so installing
 * a tool installs every subcommand of that tool instead of only one subcommand.
 *
 * Uses authoritative suite package IDs when available (e.g. from the official website catalog),
 * and falls back to unambiguous registry-level tool-family matching for offline/local registries.
 */
export function resolveWrapperSuiteEntries(
  registry: LocalRegistry,
  entry: RegistryPackageEntry,
  authoritativeSuiteIds?: readonly string[]
): RegistryPackageEntry[] {
  if (entry.type !== 'wrapper') return [entry]
  const match = MODULE_PACKAGE_ID.exec(entry.id)
  if (!match) return [entry]

  const byId = latestWrapperById(registry, entry)

  if (authoritativeSuiteIds && authoritativeSuiteIds.length > 0) {
    const resolved: RegistryPackageEntry[] = [entry]
    const seen = new Set<string>([entry.id])
    const extras: RegistryPackageEntry[] = []
    for (const id of authoritativeSuiteIds) {
      if (seen.has(id)) continue
      const candidate = byId.get(id)
      if (!candidate) continue
      seen.add(id)
      extras.push(candidate)
    }
    extras.sort((left, right) => left.id.localeCompare(right.id))
    return [...resolved, ...extras]
  }

  const provider = match[1]
  const slug = match[2]
  const providerPrefix = `module-${provider}-`

  // Explicit registry group metadata is authoritative when present on module wrappers.
  if (entry.group) {
    const siblings = [...byId.values()]
      .filter(
        (candidate) =>
          candidate.id !== entry.id &&
          candidate.id.startsWith(providerPrefix) &&
          candidate.group === entry.group
      )
      .sort((left, right) => left.id.localeCompare(right.id))
    if (siblings.length > 0) return [entry, ...siblings]
  }

  // Fallback for registries without group metadata (e.g. offline cache or nf-core module suites):
  // require both the package id (`module-<provider>-<tool>-<subcommand>`) and the title's leading
  // tool token (`<tool> <subcommand>`) to agree so unrelated tools never merge.
  if (provider !== 'nf-core') return [entry]
  const tool = titleToolToken(entry.title)
  if (!tool) return [entry]
  if (slug !== tool && !slug.startsWith(`${tool}-`)) return [entry]

  const siblings = [...byId.values()]
    .filter((candidate) => {
      if (candidate.id === entry.id || !candidate.id.startsWith(providerPrefix)) return false
      const candidateSlug = candidate.id.slice(providerPrefix.length)
      if (candidateSlug !== tool && !candidateSlug.startsWith(`${tool}-`)) return false
      return titleToolToken(candidate.title) === tool
    })
    .sort((left, right) => left.id.localeCompare(right.id))

  return siblings.length > 0 ? [entry, ...siblings] : [entry]
}
