import type { RemoteProjectFileContextValue } from './remoteProjectFileContext'
import { collectLocalPathTokenPaths } from './localPaths'
import {
  REMOTE_PATH_STAT_BATCH_LIMIT,
  collectBareFileReferencePaths,
  collectRemoteProjectReferencePaths
} from './markdownLocalPathReferences'

export const EMPTY_MARKDOWN_PATH_REFERENCES: string[] = []
const MAX_CACHED_MARKDOWN_BLOCK_PATHS = 512
const markdownBlockLocalPathsCache = new Map<string, readonly string[]>()
const markdownBlockRemotePathsCache = new Map<string, readonly string[]>()

function touchAndCapCache(
  cache: Map<string, readonly string[]>,
  cacheKey: string,
  paths: readonly string[]
): void {
  cache.set(cacheKey, paths)
  if (cache.size > MAX_CACHED_MARKDOWN_BLOCK_PATHS) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) {
      cache.delete(oldestKey)
    }
  }
}

function computeBlockLocalPaths(block: string, cwd: string): readonly string[] {
  const bare = collectBareFileReferencePaths(block, cwd)
  const local = collectLocalPathTokenPaths(block, cwd)
  return bare.length === 0 && local.length === 0
    ? EMPTY_MARKDOWN_PATH_REFERENCES
    : Array.from(new Set([...bare, ...local]))
}

function computeBlockRemotePaths(
  block: string,
  cwd: string,
  remoteProject: RemoteProjectFileContextValue
): readonly string[] {
  const remote = collectRemoteProjectReferencePaths(block, cwd, remoteProject)
  return remote.length === 0 ? EMPTY_MARKDOWN_PATH_REFERENCES : remote
}

export function collectCachedBlockLocalPaths(block: string, cwd: string): readonly string[] {
  const cacheKey = `${cwd}\u0000${block}`
  const cached = markdownBlockLocalPathsCache.get(cacheKey)
  if (cached !== undefined) {
    markdownBlockLocalPathsCache.delete(cacheKey)
    markdownBlockLocalPathsCache.set(cacheKey, cached)
    return cached
  }
  const paths = computeBlockLocalPaths(block, cwd)
  touchAndCapCache(markdownBlockLocalPathsCache, cacheKey, paths)
  return paths
}

export function collectCachedBlockRemotePaths(
  block: string,
  cwd: string,
  remoteProject: RemoteProjectFileContextValue
): readonly string[] {
  const cacheKey = `${remoteProject.hostAlias}\u0000${remoteProject.canonicalRoot}\u0000${cwd}\u0000${block}`
  const cached = markdownBlockRemotePathsCache.get(cacheKey)
  if (cached !== undefined) {
    markdownBlockRemotePathsCache.delete(cacheKey)
    markdownBlockRemotePathsCache.set(cacheKey, cached)
    return cached
  }
  const paths = computeBlockRemotePaths(block, cwd, remoteProject)
  touchAndCapCache(markdownBlockRemotePathsCache, cacheKey, paths)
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

export interface StreamingMarkdownPathCacheState {
  readonly scopeKey: string
  readonly frozenBlocksRef: readonly string[]
  readonly frozenCount: number
  readonly frozenSet: ReadonlySet<string>
  readonly frozenPaths: string[]
  readonly paths: string[]
}

function collectSingleBlockPaths(
  block: string,
  cwd: string,
  remoteProject: RemoteProjectFileContextValue | null | undefined,
  cacheable = true
): readonly string[] {
  if (!cacheable) {
    return remoteProject
      ? computeBlockRemotePaths(block, cwd, remoteProject)
      : computeBlockLocalPaths(block, cwd)
  }
  return remoteProject
    ? collectCachedBlockRemotePaths(block, cwd, remoteProject)
    : collectCachedBlockLocalPaths(block, cwd)
}

/**
 * Incrementally resolves Markdown path references in O(active_tail_block) time per streaming
 * frame by accumulating path sets across newly frozen prefix blocks once and only inspecting
 * the active trailing block on each frame (without polluting the 512-entry LRU block cache
 * with transient half-typed streaming tail snapshots).
 */
export function resolveStreamingMarkdownPathReferences(input: {
  blocks: readonly string[]
  frozenBlocks: readonly string[]
  cwd: string
  remoteProject: RemoteProjectFileContextValue | null | undefined
  previousState: StreamingMarkdownPathCacheState | null
  isStreaming?: boolean
}): StreamingMarkdownPathCacheState {
  const { blocks, frozenBlocks, cwd, remoteProject, previousState, isStreaming = false } = input
  const scopeKey = remoteProject
    ? `r\u0000${remoteProject.hostAlias}\u0000${remoteProject.canonicalRoot}\u0000${cwd}`
    : `l\u0000${cwd}`
  const prevPaths = previousState?.paths ?? EMPTY_MARKDOWN_PATH_REFERENCES

  if (blocks.length === 0) {
    return {
      scopeKey,
      frozenBlocksRef: frozenBlocks,
      frozenCount: 0,
      frozenSet: new Set(),
      frozenPaths: EMPTY_MARKDOWN_PATH_REFERENCES,
      paths: EMPTY_MARKDOWN_PATH_REFERENCES
    }
  }
  if (blocks.length === 1 || frozenBlocks.length === 0) {
    const nextPaths = isStreaming
      ? (() => {
          const maxPaths = remoteProject ? REMOTE_PATH_STAT_BATCH_LIMIT : Number.POSITIVE_INFINITY
          const seen = new Set<string>()
          for (const block of blocks) {
            for (const candidate of collectSingleBlockPaths(block, cwd, remoteProject, false)) {
              if (seen.size >= maxPaths) break
              seen.add(candidate)
            }
            if (seen.size >= maxPaths) break
          }
          const resolved = seen.size === 0 ? EMPTY_MARKDOWN_PATH_REFERENCES : Array.from(seen)
          return sameStringArray(prevPaths, resolved) ? prevPaths : resolved
        })()
      : resolveMarkdownPathReferences({
          text: '',
          blocks,
          cwd,
          remoteProject,
          previous: prevPaths
        })
    return {
      scopeKey,
      frozenBlocksRef: frozenBlocks,
      frozenCount: 0,
      frozenSet: new Set(),
      frozenPaths: EMPTY_MARKDOWN_PATH_REFERENCES,
      paths: nextPaths
    }
  }

  let frozenSet: Set<string>
  let frozenPaths: string[] | undefined
  let startIdx = 0
  if (
    previousState &&
    previousState.scopeKey === scopeKey &&
    previousState.frozenCount <= frozenBlocks.length &&
    (previousState.frozenBlocksRef === frozenBlocks ||
      (previousState.frozenCount > 0 &&
        previousState.frozenBlocksRef[0] === frozenBlocks[0] &&
        previousState.frozenBlocksRef[previousState.frozenCount - 1] ===
          frozenBlocks[previousState.frozenCount - 1]))
  ) {
    if (previousState.frozenCount === frozenBlocks.length) {
      frozenSet = previousState.frozenSet as Set<string>
      frozenPaths = previousState.frozenPaths
      startIdx = frozenBlocks.length
    } else {
      frozenSet = new Set(previousState.frozenSet)
      startIdx = previousState.frozenCount
    }
  } else {
    frozenSet = new Set()
  }

  const maxPaths = remoteProject ? REMOTE_PATH_STAT_BATCH_LIMIT : Number.POSITIVE_INFINITY
  for (let i = startIdx; i < frozenBlocks.length && frozenSet.size < maxPaths; i += 1) {
    for (const candidate of collectSingleBlockPaths(frozenBlocks[i], cwd, remoteProject)) {
      if (frozenSet.size >= maxPaths) break
      frozenSet.add(candidate)
    }
  }
  frozenPaths ??= frozenSet.size === 0 ? EMPTY_MARKDOWN_PATH_REFERENCES : Array.from(frozenSet)

  if (frozenSet.size >= maxPaths) {
    const stablePaths = sameStringArray(prevPaths, frozenPaths) ? prevPaths : frozenPaths
    return {
      scopeKey,
      frozenBlocksRef: frozenBlocks,
      frozenCount: frozenBlocks.length,
      frozenSet,
      frozenPaths,
      paths: stablePaths
    }
  }

  const tailBlock = blocks[blocks.length - 1]
  const tailCandidates = collectSingleBlockPaths(tailBlock, cwd, remoteProject, !isStreaming)
  if (tailCandidates.length === 0) {
    const stablePaths = sameStringArray(prevPaths, frozenPaths) ? prevPaths : frozenPaths
    return {
      scopeKey,
      frozenBlocksRef: frozenBlocks,
      frozenCount: frozenBlocks.length,
      frozenSet,
      frozenPaths,
      paths: stablePaths
    }
  }

  let hasNewTailPath = false
  for (let i = 0; i < tailCandidates.length; i += 1) {
    if (!frozenSet.has(tailCandidates[i])) {
      hasNewTailPath = true
      break
    }
  }
  let nextPaths: string[]
  if (!hasNewTailPath) {
    nextPaths = frozenPaths
  } else {
    const combined = new Set(frozenSet)
    for (let i = 0; i < tailCandidates.length && combined.size < maxPaths; i += 1) {
      combined.add(tailCandidates[i])
    }
    nextPaths = Array.from(combined)
  }

  const stablePaths = sameStringArray(prevPaths, nextPaths) ? prevPaths : nextPaths
  return {
    scopeKey,
    frozenBlocksRef: frozenBlocks,
    frozenCount: frozenBlocks.length,
    frozenSet,
    frozenPaths,
    paths: stablePaths
  }
}

export function resolveMarkdownPathReferences(input: {
  text: string
  blocks: readonly string[]
  cwd: string
  remoteProject: RemoteProjectFileContextValue | null | undefined
  previous?: string[]
}): string[] {
  const { text, blocks, cwd, remoteProject, previous } = input
  void text
  let nextPaths: string[]
  if (blocks.length === 0) {
    nextPaths = EMPTY_MARKDOWN_PATH_REFERENCES
  } else if (blocks.length === 1) {
    const single = remoteProject
      ? collectCachedBlockRemotePaths(blocks[0], cwd, remoteProject)
      : collectCachedBlockLocalPaths(blocks[0], cwd)
    nextPaths = single.length === 0 ? EMPTY_MARKDOWN_PATH_REFERENCES : (single as string[])
  } else {
    const maxPaths = remoteProject ? REMOTE_PATH_STAT_BATCH_LIMIT : Number.POSITIVE_INFINITY
    const seen = new Set<string>()
    for (const block of blocks) {
      if (seen.size >= maxPaths) break
      const candidates = remoteProject
        ? collectCachedBlockRemotePaths(block, cwd, remoteProject)
        : collectCachedBlockLocalPaths(block, cwd)
      for (const candidate of candidates) {
        if (seen.size >= maxPaths) break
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
