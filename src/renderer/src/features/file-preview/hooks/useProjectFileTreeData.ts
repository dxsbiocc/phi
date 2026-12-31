import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction
} from 'react'
import type { DirectoryListing } from '../../../types'
import { fileTreeRevealPaths } from '../lib/fileTreeReveal'
import { formatFileTreeErrorMessage, type DirectoryLoadState } from '../lib/fileTreeRows'
import { fileTreeParentPath, fileTreePathInSubtree } from '../lib/fileTreeActions'
import {
  DIRECTORY_CACHE_REVALIDATE_MS,
  forgetRememberedDirectoryListing,
  getRememberedDirectoryListing,
  invalidateDirectoryCacheForSubtree,
  rememberDirectoryListing
} from '../lib/fileTreeDirectoryCache'

export type RememberedTreeState = {
  expandedPaths: Set<string>
  query: string
  scrollTop: number
  cacheRevision?: number
}

const rememberedTreeStates = new Map<string, RememberedTreeState>()
const MAX_REMEMBERED_TREES = 50

export function rememberTreeState(key: string, state: RememberedTreeState): void {
  rememberedTreeStates.delete(key)
  rememberedTreeStates.set(key, state)
  if (rememberedTreeStates.size > MAX_REMEMBERED_TREES) {
    rememberedTreeStates.delete(rememberedTreeStates.keys().next().value!)
  }
}

export function updateRememberedTreeScrollTop(key: string, scrollTop: number): void {
  const state = rememberedTreeStates.get(key)
  if (state) state.scrollTop = scrollTop
}

function seedDirectories(
  treeStateKey: string,
  rootPath: string,
  initialListing?: DirectoryListing,
  cacheRevision?: number
): Record<string, DirectoryLoadState> {
  const rememberedTree = rememberedTreeStates.get(treeStateKey)
  if (
    cacheRevision !== undefined &&
    rememberedTree?.cacheRevision !== undefined &&
    rememberedTree.cacheRevision !== cacheRevision
  ) {
    invalidateDirectoryCacheForSubtree(rootPath, treeStateKey)
  }
  const seeded: Record<string, DirectoryLoadState> = {}
  if (initialListing && initialListing.path === rootPath) {
    rememberDirectoryListing(rootPath, initialListing, treeStateKey)
    seeded[rootPath] = { status: 'ready', listing: initialListing }
  } else {
    const cachedRoot = getRememberedDirectoryListing(rootPath, treeStateKey)
    seeded[rootPath] = cachedRoot
      ? { status: 'ready', listing: cachedRoot.listing }
      : { status: 'loading' }
  }
  const rememberedExpanded = rememberedTree?.expandedPaths
  if (rememberedExpanded) {
    for (const path of rememberedExpanded) {
      if (path === rootPath) continue
      const cachedSub = getRememberedDirectoryListing(path, treeStateKey)
      if (cachedSub) {
        seeded[path] = { status: 'ready', listing: cachedSub.listing }
      }
    }
  }
  return seeded
}

function useDirectoryReloadEffect(
  treeStateKey: string,
  reloadRequest: { path: string; token: number } | null | undefined,
  loadDirectory: (path: string) => void,
  setExpandedPaths: Dispatch<SetStateAction<Set<string>>>,
  setDirectories: Dispatch<SetStateAction<Record<string, DirectoryLoadState>>>
): void {
  useEffect(() => {
    if (!reloadRequest?.path || !reloadRequest.token) return
    const target = reloadRequest.path
    invalidateDirectoryCacheForSubtree(target, treeStateKey)
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setExpandedPaths((current) => (current.has(target) ? current : new Set([...current, target])))
      setDirectories((current) => ({ ...current, [target]: { status: 'loading' } }))
      loadDirectory(target)
    })
    return () => {
      cancelled = true
    }
  }, [loadDirectory, reloadRequest, setDirectories, setExpandedPaths, treeStateKey])
}

export type ProjectFileTreeDataResult = {
  query: string
  setQuery: Dispatch<SetStateAction<string>>
  normalizedQuery: string
  expandedPaths: Set<string>
  directories: Record<string, DirectoryLoadState>
  savedScrollTop: number
  savedScrollTopRef: RefObject<number>
  treeScope: string
  revealTarget: string
  retryDirectory: (path: string) => void
  toggleDirectory: (path: string) => void
  handleMutation: (entryPath: string) => void
}

export function useProjectFileTreeData({
  treeStateKey,
  rootPath,
  onListDirectory,
  initialListing,
  cacheRevision,
  remoteConnectionUnavailable,
  revealPath,
  reloadRequest
}: {
  treeStateKey: string
  rootPath: string
  onListDirectory: (path: string) => Promise<DirectoryListing>
  initialListing?: DirectoryListing
  cacheRevision?: number
  remoteConnectionUnavailable: boolean
  revealPath?: string
  reloadRequest?: { path: string; token: number } | null
}): ProjectFileTreeDataResult {
  const [query, setQuery] = useState(() => rememberedTreeStates.get(treeStateKey)?.query ?? '')
  const deferredQuery = useDeferredValue(query)
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(
    () => new Set(rememberedTreeStates.get(treeStateKey)?.expandedPaths ?? [rootPath])
  )
  const [savedScrollTop] = useState(() => rememberedTreeStates.get(treeStateKey)?.scrollTop ?? 0)
  const savedScrollTopRef = useRef(savedScrollTop)
  const [directories, setDirectories] = useState<Record<string, DirectoryLoadState>>(() =>
    seedDirectories(treeStateKey, rootPath, initialListing, cacheRevision)
  )
  const normalizedQuery = deferredQuery.trim().toLowerCase()
  const directoryVersions = useRef(new Map<string, number>())
  const treeScope = `${treeStateKey}\0${rootPath}`
  const currentTreeScope = useRef(treeScope)
  useEffect(() => {
    currentTreeScope.current = treeScope
  }, [treeScope])

  const revealPaths = useMemo(
    () => (revealPath ? fileTreeRevealPaths(rootPath, revealPath) : []),
    [revealPath, rootPath]
  )
  const revealTarget = revealPaths.at(-1) ?? ''

  useEffect(() => {
    if (revealPaths.length === 0) return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setQuery('')
      setExpandedPaths((current) => {
        if (revealPaths.every((path) => current.has(path))) return current
        return new Set([...current, ...revealPaths])
      })
    })
    return () => {
      cancelled = true
    }
  }, [revealPaths])

  useEffect(() => {
    rememberTreeState(treeStateKey, {
      expandedPaths: new Set(expandedPaths),
      query,
      scrollTop: rememberedTreeStates.get(treeStateKey)?.scrollTop ?? savedScrollTopRef.current,
      cacheRevision
    })
  }, [cacheRevision, expandedPaths, query, treeStateKey])

  const inFlightRootScopeRef = useRef<string | null>(null)

  const loadDirectory = useCallback(
    (path: string): void => {
      const version = (directoryVersions.current.get(path) ?? 0) + 1
      directoryVersions.current.set(path, version)
      const scope = treeScope
      if (path === rootPath) inFlightRootScopeRef.current = scope
      void onListDirectory(path)
        .then((listing) => {
          if (currentTreeScope.current !== scope || directoryVersions.current.get(path) !== version)
            return
          rememberDirectoryListing(path, listing, treeStateKey)
          setDirectories((prev) => ({ ...prev, [path]: { status: 'ready', listing } }))
        })
        .catch((error) => {
          if (currentTreeScope.current !== scope || directoryVersions.current.get(path) !== version)
            return
          setDirectories((prev) => ({
            ...prev,
            [path]: { status: 'error', message: formatFileTreeErrorMessage(error) }
          }))
        })
        .finally(() => {
          if (
            path === rootPath &&
            inFlightRootScopeRef.current === scope &&
            directoryVersions.current.get(path) === version
          ) {
            inFlightRootScopeRef.current = null
          }
        })
    },
    [onListDirectory, rootPath, treeScope, treeStateKey]
  )

  const retryDirectory = useCallback(
    (path: string): void => {
      invalidateDirectoryCacheForSubtree(path, treeStateKey)
      setDirectories((prev) => ({ ...prev, [path]: { status: 'loading' } }))
      loadDirectory(path)
    },
    [loadDirectory, treeStateKey]
  )

  const ensureDirectoryLoaded = useCallback(
    (path: string): void => {
      const existing = directories[path]
      if (!existing) {
        retryDirectory(path)
        return
      }
      if (existing.status === 'ready') {
        const cached = getRememberedDirectoryListing(path, treeStateKey)
        if (!cached || Date.now() - cached.updatedAt >= DIRECTORY_CACHE_REVALIDATE_MS) {
          loadDirectory(path)
        }
      }
    },
    [directories, loadDirectory, retryDirectory, treeStateKey]
  )

  const rootStatus = directories[rootPath]?.status
  const wasRemoteUnavailableRef = useRef(remoteConnectionUnavailable)
  const backgroundRevalidatedScopeRef = useRef<string | null>(null)
  useEffect(() => {
    const wasUnavailable = wasRemoteUnavailableRef.current
    if (remoteConnectionUnavailable) {
      wasRemoteUnavailableRef.current = true
      return
    }
    if (wasUnavailable && rootStatus === 'error') {
      let cancelled = false
      queueMicrotask(() => {
        if (cancelled) return
        wasRemoteUnavailableRef.current = false
        setDirectories((prev) => ({ ...prev, [rootPath]: { status: 'loading' } }))
        loadDirectory(rootPath)
      })
      return () => {
        cancelled = true
      }
    }
    wasRemoteUnavailableRef.current = false
    if (rootStatus && rootStatus !== 'loading') {
      if (
        rootStatus === 'ready' &&
        !initialListing &&
        backgroundRevalidatedScopeRef.current !== treeScope
      ) {
        backgroundRevalidatedScopeRef.current = treeScope
        const now = Date.now()
        const cachedRoot = getRememberedDirectoryListing(rootPath, treeStateKey)
        if (!cachedRoot || now - cachedRoot.updatedAt >= DIRECTORY_CACHE_REVALIDATE_MS) {
          loadDirectory(rootPath)
        }
        for (const path of expandedPaths) {
          if (path === rootPath) continue
          const cachedSub = getRememberedDirectoryListing(path, treeStateKey)
          if (!cachedSub || now - cachedSub.updatedAt >= DIRECTORY_CACHE_REVALIDATE_MS) {
            loadDirectory(path)
          }
        }
      }
      return
    }
    backgroundRevalidatedScopeRef.current = treeScope
    if (inFlightRootScopeRef.current !== treeScope) {
      loadDirectory(rootPath)
    }
    return undefined
  }, [
    expandedPaths,
    initialListing,
    loadDirectory,
    remoteConnectionUnavailable,
    rootPath,
    rootStatus,
    treeScope,
    treeStateKey
  ])

  useDirectoryReloadEffect(
    treeStateKey,
    reloadRequest,
    loadDirectory,
    setExpandedPaths,
    setDirectories
  )

  const lastCacheRevisionRef = useRef(cacheRevision)
  useEffect(() => {
    if (cacheRevision === lastCacheRevisionRef.current || remoteConnectionUnavailable) return
    lastCacheRevisionRef.current = cacheRevision
    invalidateDirectoryCacheForSubtree(rootPath, treeStateKey)
    for (const [path, version] of directoryVersions.current) {
      if (path !== rootPath && !expandedPaths.has(path)) {
        directoryVersions.current.set(path, version + 1)
      }
    }
    setDirectories((current) => {
      let changed = false
      const next: Record<string, DirectoryLoadState> = {}
      for (const [path, state] of Object.entries(current)) {
        if (path === rootPath || expandedPaths.has(path)) {
          next[path] = state
        } else {
          changed = true
        }
      }
      return changed ? next : current
    })
    loadDirectory(rootPath)
    for (const path of expandedPaths) {
      if (path !== rootPath) loadDirectory(path)
    }
  }, [
    cacheRevision,
    expandedPaths,
    loadDirectory,
    remoteConnectionUnavailable,
    rootPath,
    treeStateKey
  ])

  useEffect(() => {
    if (remoteConnectionUnavailable) return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      for (const path of expandedPaths) {
        if (path !== rootPath) ensureDirectoryLoaded(path)
      }
    })
    return () => {
      cancelled = true
    }
  }, [ensureDirectoryLoaded, expandedPaths, remoteConnectionUnavailable, rootPath])

  const toggleDirectory = useCallback(
    (path: string): void => {
      const isExpanded = expandedPaths.has(path)
      setExpandedPaths((prev) => {
        const next = new Set(prev)
        if (isExpanded) next.delete(path)
        else next.add(path)
        return next
      })
      if (!isExpanded) {
        if (directories[path]?.status === 'error') retryDirectory(path)
        else ensureDirectoryLoaded(path)
      }
    },
    [directories, ensureDirectoryLoaded, expandedPaths, retryDirectory]
  )

  const handleMutation = useCallback(
    (entryPath: string): void => {
      const parent = fileTreeParentPath(entryPath)
      invalidateDirectoryCacheForSubtree(entryPath, treeStateKey)
      forgetRememberedDirectoryListing(parent, treeStateKey)
      for (const [path, version] of directoryVersions.current) {
        if (path === parent || fileTreePathInSubtree(path, entryPath)) {
          directoryVersions.current.set(path, version + 1)
        }
      }
      setExpandedPaths(
        (current) => new Set([...current].filter((path) => !fileTreePathInSubtree(path, entryPath)))
      )
      setDirectories((current) => ({
        ...Object.fromEntries(
          Object.entries(current).filter(([path]) => !fileTreePathInSubtree(path, entryPath))
        ),
        [parent]: { status: 'loading' }
      }))
      loadDirectory(parent)
    },
    [loadDirectory, treeStateKey]
  )

  return {
    query,
    setQuery,
    normalizedQuery,
    expandedPaths,
    directories,
    savedScrollTop,
    savedScrollTopRef,
    treeScope,
    revealTarget,
    retryDirectory,
    toggleDirectory,
    handleMutation
  }
}
