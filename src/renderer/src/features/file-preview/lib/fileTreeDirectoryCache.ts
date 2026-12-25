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

export function getRememberedDirectoryListing(path: string): CachedDirectoryEntry | undefined {
  return rememberedDirectoryListings.get(path)
}

export function rememberDirectoryListing(path: string, listing: DirectoryListing): void {
  rememberedDirectoryListings.delete(path)
  rememberedDirectoryListings.set(path, { listing, updatedAt: Date.now() })
  if (rememberedDirectoryListings.size > MAX_CACHED_DIRECTORIES) {
    rememberedDirectoryListings.delete(rememberedDirectoryListings.keys().next().value!)
  }
}

export function forgetRememberedDirectoryListing(path: string): void {
  rememberedDirectoryListings.delete(path)
}

export function invalidateDirectoryCacheForSubtree(targetPath: string): void {
  if (!targetPath) return
  for (const cachedPath of [...rememberedDirectoryListings.keys()]) {
    if (cachedPath === targetPath || fileTreePathInSubtree(cachedPath, targetPath)) {
      rememberedDirectoryListings.delete(cachedPath)
    }
  }
}

/**
 * Pre-warms a workspace root directory listing on hover or idle so opening the
 * Files sidebar renders the tree synchronously on Frame 0 without a loading flash.
 */
export function warmProjectFileTreeRoot(
  rootPath: string,
  listDirectory: (path: string) => Promise<DirectoryListing>
): void {
  if (!rootPath || warmDirectoryInFlight.has(rootPath)) return
  const cached = rememberedDirectoryListings.get(rootPath)
  if (cached && Date.now() - cached.updatedAt < DIRECTORY_CACHE_REVALIDATE_MS) return
  warmDirectoryInFlight.add(rootPath)
  void listDirectory(rootPath)
    .then((listing) => {
      rememberDirectoryListing(rootPath, listing)
    })
    .catch(() => {
      // Best-effort warmup; live mount will surface errors cleanly.
    })
    .finally(() => {
      warmDirectoryInFlight.delete(rootPath)
    })
}
