import {
  buildBigramPostingCorpus,
  computeAsciiSearchMask,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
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

interface PreparedRemoteEnvironmentEntry {
  readonly haystack: string
  readonly asciiMask: number
  readonly barePackages: ReadonlySet<string>
}

const preparedEntryCache = new WeakMap<
  RemoteManagedEnvironmentEntry,
  PreparedRemoteEnvironmentEntry
>()

function getPreparedRemoteEnvironmentEntry(
  entry: RemoteManagedEnvironmentEntry
): PreparedRemoteEnvironmentEntry {
  const hit = preparedEntryCache.get(entry)
  if (hit) return hit

  const parts: string[] = [entry.ref, entry.baseRef, entry.name, entry.envId, ...entry.aliases]
  const barePackages = new Set<string>()
  const packageLists = [entry.added, entry.packages, entry.rPackages]
  for (let l = 0; l < packageLists.length; l += 1) {
    const list = packageLists[l]!
    for (let i = 0; i < list.length; i += 1) {
      const spec = list[i]!
      parts.push(spec)
      const bare = stripPackagePrefix(spec)
      if (bare.length > 0) barePackages.add(bare)
    }
  }
  const haystack = parts.join('\n').toLowerCase()
  const prepared: PreparedRemoteEnvironmentEntry = {
    haystack,
    asciiMask: computeAsciiSearchMask(haystack),
    barePackages
  }
  preparedEntryCache.set(entry, prepared)
  return prepared
}

interface PreparedRemoteEnvironmentCorpus {
  readonly snapshot: readonly RemoteManagedEnvironmentEntry[]
  readonly corpus: BigramPostingCorpus<RemoteManagedEnvironmentEntry>
  readonly indexByEntry: ReadonlyMap<RemoteManagedEnvironmentEntry, number>
  readonly byBarePackage: ReadonlyMap<string, readonly number[]>
}

const preparedCorpusCache = new WeakMap<
  readonly RemoteManagedEnvironmentEntry[],
  PreparedRemoteEnvironmentCorpus
>()

function sameEnvRefs(
  left: readonly RemoteManagedEnvironmentEntry[],
  right: readonly RemoteManagedEnvironmentEntry[]
): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function getPreparedRemoteEnvironmentCorpus(
  entries: readonly RemoteManagedEnvironmentEntry[]
): PreparedRemoteEnvironmentCorpus {
  const hit = preparedCorpusCache.get(entries)
  if (hit && sameEnvRefs(hit.snapshot, entries)) return hit

  const indexByEntry = new Map<RemoteManagedEnvironmentEntry, number>()
  const byBarePackage = new Map<string, number[]>()
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    indexByEntry.set(entry, i)
    const prep = getPreparedRemoteEnvironmentEntry(entry)
    for (const bare of prep.barePackages) {
      let posting = byBarePackage.get(bare)
      if (!posting) {
        posting = []
        byBarePackage.set(bare, posting)
      }
      posting.push(i)
    }
  }

  const corpus = buildBigramPostingCorpus(
    entries,
    (entry) => getPreparedRemoteEnvironmentEntry(entry).haystack
  )
  const prepared: PreparedRemoteEnvironmentCorpus = {
    snapshot: entries.slice(),
    corpus,
    indexByEntry,
    byBarePackage
  }
  preparedCorpusCache.set(entries, prepared)
  return prepared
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
  const prep = getPreparedRemoteEnvironmentEntry(entry)
  const queryMask = computeAsciiSearchMask(query)
  if ((prep.asciiMask & queryMask) === queryMask && prep.haystack.includes(query)) {
    return true
  }
  const bareQuery = stripPackagePrefix(query)
  return bareQuery.length > 0 && prep.barePackages.has(bareQuery)
}

/**
 * Bigram-indexed + bare-package inverted lookup over all remote managed
 * environments on an SSH/HPC host. Preserves exact `matchesRemoteEnvironmentQuery`
 * semantics and input ordering without per-keystroke regex or package scans.
 */
export function filterRemoteManagedEnvironments(
  entries: readonly RemoteManagedEnvironmentEntry[],
  rawQuery: string
): RemoteManagedEnvironmentEntry[] {
  if (entries.length === 0) return []
  const query = rawQuery.trim().toLowerCase()
  if (!query) return entries.slice()

  const prepared = getPreparedRemoteEnvironmentCorpus(entries)
  const substringHits = queryBigramPostingCorpus(prepared.corpus, query)
  const bareQuery = stripPackagePrefix(query)
  const bareIndices = bareQuery ? prepared.byBarePackage.get(bareQuery) : undefined
  if (!bareIndices || bareIndices.length === 0) {
    return substringHits
  }
  if (substringHits.length === 0) {
    const out: RemoteManagedEnvironmentEntry[] = new Array(bareIndices.length)
    for (let i = 0; i < bareIndices.length; i += 1) {
      out[i] = entries[bareIndices[i]!]!
    }
    return out
  }

  // Merge two ascending index streams in O(|hits|).
  const matchedIndices = new Uint8Array(entries.length)
  for (let i = 0; i < substringHits.length; i += 1) {
    const idx = prepared.indexByEntry.get(substringHits[i]!)
    if (idx !== undefined) matchedIndices[idx] = 1
  }
  let addedExtra = false
  for (let i = 0; i < bareIndices.length; i += 1) {
    const idx = bareIndices[i]!
    if (!matchedIndices[idx]) {
      matchedIndices[idx] = 1
      addedExtra = true
    }
  }
  if (!addedExtra) return substringHits

  const merged: RemoteManagedEnvironmentEntry[] = []
  for (let i = 0; i < entries.length; i += 1) {
    if (matchedIndices[i]) merged.push(entries[i]!)
  }
  return merged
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
