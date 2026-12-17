import { remotePathWithinProjectUri } from '../../../shared/remoteWorkspacePath'
import type { DirectoryListing } from '../types'

function trimTrailingSlashes(path: string): string {
  return path === '/' ? '/' : path.replace(/\/+$/, '')
}

/**
 * Translates a composer-resolved path (derived from `displayCwd`, which may be a
 * symlinked `remoteRoot`) into a path anchored under `canonicalRoot` for
 * `listRemoteWorkspaceDirectory`.
 */
export function resolveRemoteInputDirectoryPath(
  requestedPath: string,
  displayCwd: string,
  canonicalRoot: string
): string {
  const normalizedRequested = trimTrailingSlashes(requestedPath.trim())
  const normalizedDisplay = trimTrailingSlashes(displayCwd.trim())
  const normalizedCanonical = trimTrailingSlashes(canonicalRoot.trim())
  if (!normalizedCanonical) return normalizedRequested
  if (!normalizedRequested) return normalizedCanonical
  if (normalizedDisplay && normalizedDisplay !== normalizedCanonical) {
    if (normalizedRequested === normalizedDisplay) return normalizedCanonical
    if (normalizedRequested.startsWith(`${normalizedDisplay}/`)) {
      return `${normalizedCanonical}${normalizedRequested.slice(normalizedDisplay.length)}`
    }
  }
  return normalizedRequested
}

/**
 * Converts remote `listRemoteWorkspaceDirectory` entries (whose `displayPath`
 * includes `<hostAlias><absolutePath>`) into project-relative `displayPath`
 * values so `@` file completion matches local projects and formats clean
 * `./relative/path` references.
 */
export function normalizeRemoteInputDirectoryListing(
  listing: DirectoryListing,
  hostAlias: string,
  canonicalRoot: string
): DirectoryListing {
  const normalizedRoot = trimTrailingSlashes(canonicalRoot)
  const rootPrefix = normalizedRoot === '/' ? '/' : `${normalizedRoot}/`
  return {
    ...listing,
    entries: listing.entries.map((entry) => {
      const remotePath = remotePathWithinProjectUri(entry.path, hostAlias, normalizedRoot)
      const relativePath =
        remotePath && remotePath.startsWith(rootPrefix)
          ? remotePath.slice(rootPrefix.length)
          : entry.name
      return {
        ...entry,
        displayPath: relativePath || entry.name
      }
    })
  }
}
