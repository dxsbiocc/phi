import type { RemoteManagedEnvironmentEntry } from '../../../../../shared/remoteEnvironmentTypes'

function stripPackagePrefix(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^[^:\s]+::/, '')
    .replace(/[=<>!~\s].*$/, '')
    .replace(/^(?:r-|bioconductor-|py-)/, '')
}

/**
 * Identifies remote managed environments that can be safely pruned in bulk:
 * incomplete/broken prefixes, or unreferenced project/ad-hoc hash environments
 * (`project:*` / `env:*`) with zero active aliases. Official `phi:*` and
 * `plugin:*` base environments are never treated as orphaned.
 */
export function isOrphanedRemoteEnvironment(entry: RemoteManagedEnvironmentEntry): boolean {
  if (entry.state === 'incomplete') return true
  if (entry.aliases.length > 0) return false
  return entry.ref.startsWith('project:') || entry.ref.startsWith('env:')
}

/**
 * Matches a remote managed environment against a free-text query across its
 * identity, aliases, and installed packages (including R/Bioconductor bare
 * names such as `WGCNA` -> `r-wgcna`).
 */
export function matchesRemoteEnvironmentQuery(
  entry: RemoteManagedEnvironmentEntry,
  rawQuery: string
): boolean {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return true
  const bareQuery = stripPackagePrefix(query)

  const directFields = [entry.ref, entry.baseRef, entry.name, entry.envId, ...entry.aliases]
  for (const field of directFields) {
    if (field.toLowerCase().includes(query)) return true
  }

  const packageLists = [entry.added, entry.packages, entry.rPackages]
  for (const list of packageLists) {
    for (const spec of list) {
      const lower = spec.toLowerCase()
      if (lower.includes(query)) return true
      if (bareQuery && stripPackagePrefix(lower) === bareQuery) return true
    }
  }
  return false
}

/**
 * Produces a concise one-line summary (`baseRef` + key added/installed packages)
 * so opaque `project:remote-<hash>` rows are immediately legible without expanding.
 */
export function formatInlineRemoteEnvSummary(entry: RemoteManagedEnvironmentEntry): string | null {
  const parts: string[] = []
  if (entry.baseRef && entry.baseRef !== entry.ref) {
    parts.push(entry.baseRef)
  }
  const primaryPkgs =
    entry.added.length > 0
      ? entry.added
      : entry.rPackages.length > 0
        ? entry.rPackages
        : entry.packages
  if (primaryPkgs.length > 0) {
    const shown = primaryPkgs.slice(0, 5)
    const extra = primaryPkgs.length > shown.length ? ` +${primaryPkgs.length - shown.length}` : ''
    parts.push(`${shown.join(', ')}${extra}`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}
