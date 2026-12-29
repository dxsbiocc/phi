import type { DirectoryListing } from '../../../types'
import { fileTreePathInSubtree } from './fileTreeActions'

export interface CachedDirectoryEntry {
  listing: DirectoryListing
  updatedAt: number
}

const rememberedDirectoryListings = new Map<string, CachedDirectoryEntry>()
const warmDirectoryInFlight = new Set<string>()
const MAX_CACHED_DIRECTORIES = 80
export const DIRECTORY_CACHE_REVALIDATE_MS = 4_000
const DEFAULT_SCOPE_KEY = 'local'

function cacheKey(scopeKey: string, path: string): string {
  return `${scopeKey}\0${path}`
}

export function getRememberedDirectoryListing(
  path: string,
  scopeKey: string = DEFAULT_SCOPE_KEY
): CachedDirectoryEntry | undefined {
  return rememberedDirectoryListings.get(cacheKey(scopeKey, path))
}

export function rememberDirectoryListing(
  path: string,
  listing: DirectoryListing,
  scopeKey: string = DEFAULT_SCOPE_KEY
): void {
  const key = cacheKey(scopeKey, path)
  rememberedDirectoryListings.delete(key)
  rememberedDirectoryListings.set(key, { listing, updatedAt: Date.now() })
  if (rememberedDirectoryListings.size > MAX_CACHED_DIRECTORIES) {
    rememberedDirectoryListings.delete(rememberedDirectoryListings.keys().next().value!)
  }
}

export function forgetRememberedDirectoryListing(
  path: string,
  scopeKey: string = DEFAULT_SCOPE_KEY
): void {
  rememberedDirectoryListings.delete(cacheKey(scopeKey, path))
}

export function invalidateDirectoryCacheForSubtree(
  targetPath: string,
  scopeKey?: string
): void {
  if (!targetPath) return
  const prefix = scopeKey !== undefined ? `${scopeKey}\0` : undefined
  for (const key of [...rememberedDirectoryListings.keys()]) {
    if (prefix !== undefined && !key.startsWith(prefix)) continue
    const sep = key.indexOf('\0')
    const cachedPath = sep >= 0 ? key.slice(sep + 1) : key
    if (cachedPath === targetPath || fileTreePathInSubtree(cachedPath, targetPath)) {
      rememberedDirectoryListings.delete(key)
    }
  }
}

/**
 * Pre-warms a workspace root directory listing on hover or idle so opening the
 * Files sidebar renders the tree synchronously on Frame 0 without a loading flash.
 */
export function warmProjectFileTreeRoot(
  rootPath: string,
  listDirectory: (path: string) => Promise<DirectoryListing>,
  scopeKey: string = rootPath || DEFAULT_SCOPE_KEY
): void {
  if (!rootPath) return
  const key = cacheKey(scopeKey, rootPath)
  if (warmDirectoryInFlight.has(key)) return
  const cached = rememberedDirectoryListings.get(key)
  if (cached && Date.now() - cached.updatedAt < DIRECTORY_CACHE_REVALIDATE_MS) return
  warmDirectoryInFlight.add(key)
  void listDirectory(rootPath)
    .then((listing) => {
      rememberDirectoryListing(rootPath, listing, scopeKey)
    })
    .catch(() => {
      // Best-effort warmup; live mount will surface errors cleanly.
    })
    .finally(() => {
      warmDirectoryInFlight.delete(key)
    })
}
