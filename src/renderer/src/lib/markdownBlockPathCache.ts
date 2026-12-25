import type { RemoteProjectFileContextValue } from './remoteProjectFileContext'
import { collectLocalPathTokenPaths } from './localPaths'
import {
  collectBareFileReferencePaths,
  collectRemoteProjectReferencePaths
} from './markdownLocalPathReferences'

export const EMPTY_MARKDOWN_PATH_REFERENCES: string[] = []
const MAX_CACHED_MARKDOWN_BLOCK_PATHS = 512
const markdownBlockLocalPathsCache = new Map<string, readonly string[]>()

export function collectCachedBlockLocalPaths(block: string, cwd: string): readonly string[] {
  const cacheKey = `${cwd}\u0000${block}`
  const cached = markdownBlockLocalPathsCache.get(cacheKey)
  if (cached !== undefined) {
    markdownBlockLocalPathsCache.delete(cacheKey)
    markdownBlockLocalPathsCache.set(cacheKey, cached)
    return cached
  }
  const bare = collectBareFileReferencePaths(block, cwd)
  const local = collectLocalPathTokenPaths(block, cwd)
  const paths =
    bare.length === 0 && local.length === 0
      ? EMPTY_MARKDOWN_PATH_REFERENCES
      : Array.from(new Set([...bare, ...local]))
  markdownBlockLocalPathsCache.set(cacheKey, paths)
  if (markdownBlockLocalPathsCache.size > MAX_CACHED_MARKDOWN_BLOCK_PATHS) {
    const oldestKey = markdownBlockLocalPathsCache.keys().next().value
    if (oldestKey !== undefined) {
      markdownBlockLocalPathsCache.delete(oldestKey)
    }
  }
  return paths
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

export function resolveMarkdownPathReferences(input: {
  text: string
  blocks: readonly string[]
  cwd: string
  remoteProject: RemoteProjectFileContextValue | null | undefined
  previous?: string[]
}): string[] {
  const { text, blocks, cwd, remoteProject, previous } = input
  let nextPaths: string[]
  if (remoteProject) {
    nextPaths = collectRemoteProjectReferencePaths(text, cwd, remoteProject)
  } else if (blocks.length === 0) {
    nextPaths = EMPTY_MARKDOWN_PATH_REFERENCES
  } else if (blocks.length === 1) {
    const single = collectCachedBlockLocalPaths(blocks[0], cwd)
    nextPaths = single.length === 0 ? EMPTY_MARKDOWN_PATH_REFERENCES : (single as string[])
  } else {
    const seen = new Set<string>()
    for (const block of blocks) {
      for (const candidate of collectCachedBlockLocalPaths(block, cwd)) {
        seen.add(candidate)
      }
    }
    nextPaths = seen.size === 0 ? EMPTY_MARKDOWN_PATH_REFERENCES : Array.from(seen)
  }
  if (previous && sameStringArray(previous, nextPaths)) return previous
  if (nextPaths.length === 0) return EMPTY_MARKDOWN_PATH_REFERENCES
  const tupleKey = nextPaths.join('\u0000')
  const interned = canonicalPathTupleCache.get(tupleKey)
  if (interned && sameStringArray(interned, nextPaths)) {
    canonicalPathTupleCache.delete(tupleKey)
    canonicalPathTupleCache.set(tupleKey, interned)
    return interned
  }
  canonicalPathTupleCache.set(tupleKey, nextPaths)
  if (canonicalPathTupleCache.size > 256) {
    const oldest = canonicalPathTupleCache.keys().next().value
    if (oldest !== undefined) canonicalPathTupleCache.delete(oldest)
  }
  return nextPaths
}

const canonicalPathTupleCache = new Map<string, string[]>()
