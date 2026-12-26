import { filePreviewCopy } from '../lib/filePreviewUiCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { Box, InputAdornment, TextField } from '@mui/material'
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { PhiIcons } from '../../../icons'
import type { DirectoryListing } from '../../../types'
import {
  createFileTreeMeasuredVirtualWindowIndex,
  createFileTreeVirtualRowOrder,
  fileTreeVirtualEstimatedRowHeight,
  normalizedFileTreeVirtualRowHeight,
  type FileTreeVirtualItem,
  type FileTreeVirtualViewport
} from '../../../lib/fileTreeVirtualization'
import { queryVirtualWindowGeometry, virtualListScrollTop } from '../../../lib/virtualWindow'
import {
  fileTreeRevealScrollCorrection,
  fileTreeRevealPaths,
  fileTreeRevealGeometry,
  shouldAutoRevealTreePath,
  shouldRestoreRememberedTreeScroll
} from '../lib/fileTreeReveal'
import {
  fileNameFromPath,
  flattenRootDirectoryRows,
  formatFileTreeErrorMessage,
  type DirectoryLoadState,
  type FileTreeRowDescriptor
} from '../lib/fileTreeRows'
import { useFileTreeActions } from '../hooks/useFileTreeActions'
import {
  fileTreeParentPath,
  fileTreePathInSubtree,
  type FileTreeActions
} from '../lib/fileTreeActions'
import {
  DIRECTORY_CACHE_REVALIDATE_MS,
  forgetRememberedDirectoryListing,
  getRememberedDirectoryListing,
  invalidateDirectoryCacheForSubtree,
  rememberDirectoryListing
} from '../lib/fileTreeDirectoryCache'
import { resolveFileTreeRowVisualState } from '../lib/fileTreeSelection'
import { FileTreeActionMenu } from './FileTreeActionMenu'
import { FileTreeRootRow } from './FileTreeRootRow'
import { FileTreeRow } from './FileTreeRow'
import { FileTreeEmptyRow, FileTreeErrorRow, FileTreeTruncatedRow } from './FileTreeStatusRows'
import {
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  useAnimatedList
} from '../../../lib/useAnimatedList'

const SearchIcon = PhiIcons.action.search

type RememberedTreeState = {
  expandedPaths: Set<string>
  query: string
  scrollTop: number
  cacheRevision?: number
}
const rememberedTreeStates = new Map<string, RememberedTreeState>()
const MAX_REMEMBERED_TREES = 50

function rememberTreeState(key: string, state: RememberedTreeState): void {
  rememberedTreeStates.delete(key)
  rememberedTreeStates.set(key, state)
  if (rememberedTreeStates.size > MAX_REMEMBERED_TREES) {
    rememberedTreeStates.delete(rememberedTreeStates.keys().next().value!)
  }
}

type FileTreeVirtualRowItem = FileTreeVirtualItem & { row: FileTreeRowDescriptor }

type ProjectFileTreeProps = {
  rootPath: string
  activePath: string
  onOpenFile: (path: string) => void
  fileActions?: FileTreeActions
  onSelectDirectory?: (path: string) => void
  onDropLocalPaths?: (paths: string[], destinationPath: string) => void
  onListDirectory: (path: string) => Promise<DirectoryListing>
  initialListing?: DirectoryListing
  cacheRevision?: number
  genericDirectoryIcons?: boolean
  remoteConnectionUnavailable?: boolean
  revealPath?: string
  reloadRequest?: { path: string; token: number } | null
  searchPlaceholder?: string
  stateKey?: string
  subHeader?: ReactNode
  toolbarAction?: ReactNode
  variant?: 'sidebar' | 'standalone'
}

const FileTreeVirtualRowShell = memo(function FileTreeVirtualRowShell({
  rowId,
  onMeasure,
  children
}: {
  rowId: string
  onMeasure: (rowId: string, element: HTMLDivElement | null) => void
  children: ReactNode
}): ReactNode {
  const onRowRef = useCallback(
    (element: HTMLDivElement | null) => onMeasure(rowId, element),
    [rowId, onMeasure]
  )

  return (
    <Box ref={onRowRef} data-phi-animated-row="true" sx={{ minWidth: 0, maxWidth: '100%' }}>
      {children}
    </Box>
  )
})

function useDirectoryReloadEffect(
  reloadRequest: { path: string; token: number } | null | undefined,
  loadDirectory: (path: string) => void,
  setExpandedPaths: React.Dispatch<React.SetStateAction<Set<string>>>,
  setDirectories: React.Dispatch<React.SetStateAction<Record<string, DirectoryLoadState>>>
): void {
  useEffect(() => {
    if (!reloadRequest?.path || !reloadRequest.token) return
    const target = reloadRequest.path
    invalidateDirectoryCacheForSubtree(target)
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
  }, [loadDirectory, reloadRequest, setDirectories, setExpandedPaths])
}

export const ProjectFileTree = memo(function ProjectFileTree({
  rootPath,
  activePath,
  onOpenFile,
  fileActions,
  onSelectDirectory,
  onDropLocalPaths,
  onListDirectory,
  initialListing,
  cacheRevision,
  genericDirectoryIcons = false,
  remoteConnectionUnavailable = false,
  revealPath,
  reloadRequest,
  searchPlaceholder = filePreviewCopy.filterFiles,
  stateKey,
  subHeader,
  toolbarAction,
  variant = 'sidebar'
}: ProjectFileTreeProps): React.JSX.Element {
  useUiLanguage()
  const treeStateKey = stateKey ?? `${variant}:${rootPath}`
  const [query, setQuery] = useState(() => rememberedTreeStates.get(treeStateKey)?.query ?? '')
  const deferredQuery = useDeferredValue(query)
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(
    () => new Set(rememberedTreeStates.get(treeStateKey)?.expandedPaths ?? [rootPath])
  )
  const [savedScrollTop] = useState(() => rememberedTreeStates.get(treeStateKey)?.scrollTop ?? 0)
  const savedScrollTopRef = useRef(savedScrollTop)
  const restoredScrollRef = useRef(savedScrollTop === 0)
  const [directories, setDirectories] = useState<Record<string, DirectoryLoadState>>(() => {
    const rememberedTree = rememberedTreeStates.get(treeStateKey)
    if (
      cacheRevision !== undefined &&
      rememberedTree?.cacheRevision !== undefined &&
      rememberedTree.cacheRevision !== cacheRevision
    ) {
      invalidateDirectoryCacheForSubtree(rootPath)
    }
    const seeded: Record<string, DirectoryLoadState> = {}
    if (initialListing && initialListing.path === rootPath) {
      rememberDirectoryListing(rootPath, initialListing)
      seeded[rootPath] = { status: 'ready', listing: initialListing }
    } else {
      const cachedRoot = getRememberedDirectoryListing(rootPath)
      seeded[rootPath] = cachedRoot
        ? { status: 'ready', listing: cachedRoot.listing }
        : { status: 'loading' }
    }
    const rememberedExpanded = rememberedTree?.expandedPaths
    if (rememberedExpanded) {
      for (const path of rememberedExpanded) {
        if (path === rootPath) continue
        const cachedSub = getRememberedDirectoryListing(path)
        if (cachedSub) {
          seeded[path] = { status: 'ready', listing: cachedSub.listing }
        }
      }
    }
    return seeded
  })
  const normalizedQuery = deferredQuery.trim().toLowerCase()
  const directoryVersions = useRef(new Map<string, number>())
  const treeScope = `${treeStateKey}\0${rootPath}`
  const currentTreeScope = useRef(treeScope)
  useEffect(() => {
    currentTreeScope.current = treeScope
  }, [treeScope])
  const isStandalone = variant === 'standalone'
  const revealPaths = useMemo(
    () => (revealPath ? fileTreeRevealPaths(rootPath, revealPath) : []),
    [revealPath, rootPath]
  )
  const revealTarget = revealPaths.at(-1) ?? ''

  useEffect(() => {
    if (!onDropLocalPaths || typeof window.api.onInputFilesDropped !== 'function') return undefined
    return window.api.onInputFilesDropped((paths, target) => {
      if (target.kind !== 'remote-file-tree' || !target.path || paths.length === 0) return
      onDropLocalPaths(paths, target.path)
    })
  }, [onDropLocalPaths])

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

  const loadDirectory = useCallback(
    (path: string): void => {
      const version = (directoryVersions.current.get(path) ?? 0) + 1
      directoryVersions.current.set(path, version)
      const scope = treeScope
      void onListDirectory(path)
        .then((listing) => {
          rememberDirectoryListing(path, listing)
          if (currentTreeScope.current !== scope || directoryVersions.current.get(path) !== version)
            return
          setDirectories((prev) => ({ ...prev, [path]: { status: 'ready', listing } }))
        })
        .catch((error) => {
          if (currentTreeScope.current !== scope || directoryVersions.current.get(path) !== version)
            return
          setDirectories((prev) => ({
            ...prev,
            [path]: {
              status: 'error',
              message: formatFileTreeErrorMessage(error)
            }
          }))
        })
    },
    [onListDirectory, treeScope]
  )

  const retryDirectory = useCallback(
    (path: string): void => {
      invalidateDirectoryCacheForSubtree(path)
      setDirectories((prev) => ({ ...prev, [path]: { status: 'loading' } }))
      if (path !== rootPath) loadDirectory(path)
    },
    [loadDirectory, rootPath]
  )

  const ensureDirectoryLoaded = useCallback(
    (path: string): void => {
      if (directories[path]) return
      retryDirectory(path)
    },
    [directories, retryDirectory]
  )

  const rootStatus = directories[rootPath]?.status
  const wasRemoteUnavailableRef = useRef(remoteConnectionUnavailable)
  const backgroundRevalidatedScopeRef = useRef<string | null>(null)
  useEffect(() => {
    const wasUnavailable = wasRemoteUnavailableRef.current
    wasRemoteUnavailableRef.current = remoteConnectionUnavailable
    if (remoteConnectionUnavailable) return
    if (wasUnavailable && rootStatus === 'error') {
      let cancelled = false
      queueMicrotask(() => {
        if (cancelled) return
        setDirectories((prev) => ({ ...prev, [rootPath]: { status: 'loading' } }))
      })
      return () => {
        cancelled = true
      }
    }
    if (rootStatus && rootStatus !== 'loading') {
      if (
        rootStatus === 'ready' &&
        !initialListing &&
        backgroundRevalidatedScopeRef.current !== treeScope
      ) {
        backgroundRevalidatedScopeRef.current = treeScope
        const cached = getRememberedDirectoryListing(rootPath)
        if (!cached || Date.now() - cached.updatedAt >= DIRECTORY_CACHE_REVALIDATE_MS) {
          loadDirectory(rootPath)
        }
      }
      return
    }
    backgroundRevalidatedScopeRef.current = treeScope
    loadDirectory(rootPath)
    return undefined
  }, [initialListing, loadDirectory, remoteConnectionUnavailable, rootPath, rootStatus, treeScope])

  useDirectoryReloadEffect(reloadRequest, loadDirectory, setExpandedPaths, setDirectories)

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
        if (isExpanded) {
          next.delete(path)
        } else {
          next.add(path)
        }
        return next
      })
      if (!isExpanded) {
        if (directories[path]?.status === 'error') retryDirectory(path)
        else ensureDirectoryLoaded(path)
      }
    },
    [directories, ensureDirectoryLoaded, expandedPaths, retryDirectory]
  )

  const actions = useFileTreeActions({
    scope: treeStateKey,
    rootPath,
    fileActions,
    onOpenEntry: (entry) => {
      if (entry.kind === 'file') onOpenFile(entry.path)
      else {
        onSelectDirectory?.(entry.path)
        if (!expandedPaths.has(entry.path)) toggleDirectory(entry.path)
      }
    },
    onMutation: (entry) => {
      const parent = fileTreeParentPath(entry.path)
      invalidateDirectoryCacheForSubtree(entry.path)
      forgetRememberedDirectoryListing(parent)
      for (const [path, version] of directoryVersions.current) {
        if (path === parent || fileTreePathInSubtree(path, entry.path))
          directoryVersions.current.set(path, version + 1)
      }
      setExpandedPaths(
        (current) =>
          new Set([...current].filter((path) => !fileTreePathInSubtree(path, entry.path)))
      )
      setDirectories((current) => ({
        ...Object.fromEntries(
          Object.entries(current).filter(([path]) => !fileTreePathInSubtree(path, entry.path))
        ),
        [parent]: { status: 'loading' }
      }))
      if (parent !== rootPath) loadDirectory(parent)
    }
  })

  const rootExpanded = expandedPaths.has(rootPath)
  const flatRows = useMemo(
    () =>
      rootExpanded
        ? flattenRootDirectoryRows(
            rootPath,
            directories,
            expandedPaths,
            normalizedQuery,
            remoteConnectionUnavailable
          )
        : [],
    [
      directories,
      expandedPaths,
      normalizedQuery,
      remoteConnectionUnavailable,
      rootExpanded,
      rootPath
    ]
  )
  const virtualItems = useMemo<FileTreeVirtualRowItem[]>(
    () => flatRows.map((row) => ({ id: row.id, row })),
    [flatRows]
  )

  const [scrollContainer, setScrollContainer] = useState<HTMLDivElement | null>(null)
  const scrollViewportRef = useRef<HTMLDivElement | null>(null)
  const listTrackRef = useRef<HTMLDivElement | null>(null)
  const virtualListRef = useRef<HTMLDivElement | null>(null)
  const sharedRowObserverRef = useRef<ResizeObserver | null>(null)
  const observedRowElementsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const elementToRowIdRef = useRef<WeakMap<Element, string>>(new WeakMap())
  const pendingRowHeightsRef = useRef<Record<string, number>>({})
  const rowHeightFrameRef = useRef<number | null>(null)
  const scrollFrameRef = useRef<number | null>(null)
  const [virtualViewport, setVirtualViewport] = useState<FileTreeVirtualViewport>({
    scrollTop: savedScrollTop,
    viewportHeight: 0
  })
  const [virtualRowHeights, setVirtualRowHeights] = useState<Record<string, number>>({})

  const virtualRowOrder = useMemo(() => createFileTreeVirtualRowOrder(virtualItems), [virtualItems])
  const virtualWindowIndex = useMemo(
    () => createFileTreeMeasuredVirtualWindowIndex(virtualRowOrder, virtualRowHeights),
    [virtualRowOrder, virtualRowHeights]
  )
  const virtualCells = useMemo(
    () =>
      queryVirtualWindowGeometry(virtualWindowIndex, virtualViewport, virtualWindowIndex.offsetAt),
    [virtualWindowIndex, virtualViewport]
  )

  const flushRowHeights = useCallback((): void => {
    rowHeightFrameRef.current = null
    const pending = pendingRowHeightsRef.current
    const pendingKeys = Object.keys(pending)
    if (pendingKeys.length === 0) return
    pendingRowHeightsRef.current = {}
    const estimate = normalizedFileTreeVirtualRowHeight(fileTreeVirtualEstimatedRowHeight)
    setVirtualRowHeights((current) => {
      let next: Record<string, number> | null = null
      for (const rowId of pendingKeys) {
        const height = pending[rowId]
        if (height === estimate) {
          if (Object.hasOwn(next ?? current, rowId)) {
            next ??= { ...current }
            delete next[rowId]
          }
        } else if ((next ?? current)[rowId] !== height) {
          next ??= { ...current }
          next[rowId] = height
        }
      }
      return next ?? current
    })
  }, [])

  const queueRowHeight = useCallback(
    (rowId: string, element: Element, measuredHeight?: number): void => {
      if (!element.isConnected) return
      const estimate = normalizedFileTreeVirtualRowHeight(fileTreeVirtualEstimatedRowHeight)
      const layoutHeight = element instanceof HTMLElement ? element.offsetHeight : 0
      const rawHeight =
        measuredHeight !== undefined && measuredHeight > 0
          ? measuredHeight
          : layoutHeight > 0
            ? layoutHeight
            : element.getBoundingClientRect().height
      const height = Math.max(estimate, normalizedFileTreeVirtualRowHeight(rawHeight))
      if (pendingRowHeightsRef.current[rowId] === height) return
      pendingRowHeightsRef.current[rowId] = height
      if (rowHeightFrameRef.current !== null) return
      rowHeightFrameRef.current = window.requestAnimationFrame(flushRowHeights)
    },
    [flushRowHeights]
  )

  const measureVirtualRow = useCallback(
    (rowId: string, element: HTMLDivElement | null): void => {
      const previousElement = observedRowElementsRef.current.get(rowId)
      if (previousElement === element) return
      if (previousElement) {
        sharedRowObserverRef.current?.unobserve(previousElement)
        elementToRowIdRef.current.delete(previousElement)
        observedRowElementsRef.current.delete(rowId)
      }
      if (!element) {
        delete pendingRowHeightsRef.current[rowId]
        return
      }

      elementToRowIdRef.current.set(element, rowId)
      observedRowElementsRef.current.set(rowId, element)
      if (typeof ResizeObserver !== 'undefined') {
        if (!sharedRowObserverRef.current) {
          sharedRowObserverRef.current = new ResizeObserver((entries) => {
            for (const entry of entries) {
              const entryRowId = elementToRowIdRef.current.get(entry.target)
              if (entryRowId !== undefined) {
                const observedHeight =
                  entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
                queueRowHeight(entryRowId, entry.target, observedHeight)
              }
            }
          })
        }
        sharedRowObserverRef.current.observe(element)
      } else {
        queueRowHeight(rowId, element)
      }
    },
    [queueRowHeight]
  )

  useEffect(() => {
    const observedElements = observedRowElementsRef.current
    return () => {
      sharedRowObserverRef.current?.disconnect()
      sharedRowObserverRef.current = null
      observedElements.clear()
      elementToRowIdRef.current = new WeakMap()
      if (rowHeightFrameRef.current !== null) {
        window.cancelAnimationFrame(rowHeightFrameRef.current)
        rowHeightFrameRef.current = null
      }
      if (scrollFrameRef.current !== null) {
        window.cancelAnimationFrame(scrollFrameRef.current)
        scrollFrameRef.current = null
      }
    }
  }, [])

  // Collapsed/deleted/filtered rows can be remeasured on remount. Retain only
  // actual corrections to the shared estimate for the current flattened tree.
  useEffect(() => {
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setVirtualRowHeights((current) => {
        if (cancelled) return current
        const keys = Object.keys(current)
        if (keys.every((id) => virtualRowOrder.rowIndexById.has(id))) return current
        return Object.fromEntries(
          keys.filter((id) => virtualRowOrder.rowIndexById.has(id)).map((id) => [id, current[id]])
        )
      })
    })
    return () => {
      cancelled = true
    }
  }, [virtualRowOrder])

  const handleFileTreeContainerRef = useCallback((node: HTMLDivElement | null): void => {
    scrollViewportRef.current = node
    setScrollContainer(node)
  }, [])
  const fileTreeAnimationEnabled = !virtualWindowIndex.enabled
  useAnimatedList(scrollViewportRef, {
    contentRef: listTrackRef,
    resetKey: treeScope,
    animateOnce: true,
    stagger: 0.016,
    maxStaggerIndex: 8,
    enabled: fileTreeAnimationEnabled
  })

  const updateVirtualViewport = useCallback(
    (node = scrollContainer): void => {
      if (!node) return
      const listTop = virtualListScrollTop(node, virtualListRef.current)
      const nextViewport = {
        scrollTop: Math.max(0, node.scrollTop - listTop),
        viewportHeight: node.clientHeight
      }
      setVirtualViewport((current) =>
        current.scrollTop === nextViewport.scrollTop &&
        current.viewportHeight === nextViewport.viewportHeight
          ? current
          : nextViewport
      )
    },
    [scrollContainer]
  )

  const handleFileTreeScroll = useCallback((): void => {
    if (scrollContainer) {
      const state = rememberedTreeStates.get(treeStateKey)
      if (state) state.scrollTop = scrollContainer.scrollTop
    }
    if (scrollFrameRef.current !== null) return
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = null
      updateVirtualViewport()
    })
  }, [scrollContainer, treeStateKey, updateVirtualViewport])

  const revealGeometry =
    revealTarget && revealTarget !== rootPath
      ? fileTreeRevealGeometry(virtualWindowIndex, revealTarget)
      : null
  const revealOffset = revealGeometry?.offset
  const revealHeight = revealGeometry?.height
  // Target geometry and total scroll range determine its reveal alignment. Avoid
  // concatenating every row id and height for each ResizeObserver update.
  const revealLayoutKey =
    revealTarget === rootPath
      ? `root:${virtualWindowIndex.totalHeight}`
      : revealOffset === undefined
        ? ''
        : `${revealOffset}:${revealHeight}:${virtualWindowIndex.enabled}:${virtualWindowIndex.totalHeight}`
  const lastAutoRevealRef = useRef({ target: '', layoutKey: '' })
  useLayoutEffect(() => {
    if (!revealTarget || (revealTarget !== rootPath && revealOffset === undefined)) {
      lastAutoRevealRef.current = { target: '', layoutKey: '' }
      return
    }
    if (
      !scrollContainer ||
      !shouldAutoRevealTreePath(
        revealTarget,
        lastAutoRevealRef.current.target,
        revealLayoutKey,
        lastAutoRevealRef.current.layoutKey
      )
    ) {
      return
    }
    let nextScrollTop: number
    if (revealTarget === rootPath) {
      nextScrollTop = 0
    } else {
      if (revealOffset === undefined || revealHeight === undefined) return
      const listTop = virtualListScrollTop(scrollContainer, virtualListRef.current)
      nextScrollTop = Math.max(
        0,
        listTop + revealOffset - Math.max(0, (scrollContainer.clientHeight - revealHeight) / 2)
      )
    }
    let correctionFrame: number | undefined
    const frame = window.requestAnimationFrame(() => {
      scrollContainer.scrollTop = nextScrollTop
      updateVirtualViewport(scrollContainer)
      let attempts = 0
      const correctFromRenderedRow = (): void => {
        const target = [
          ...scrollContainer.querySelectorAll<HTMLElement>('[data-phi-file-path]')
        ].find((element) => element.dataset.phiFilePath === revealTarget)
        if (!target && attempts < 2) {
          attempts += 1
          correctionFrame = window.requestAnimationFrame(correctFromRenderedRow)
          return
        }
        if (target) {
          const containerRect = scrollContainer.getBoundingClientRect()
          const targetRect = target.getBoundingClientRect()
          const correction = fileTreeRevealScrollCorrection({
            containerTop: containerRect.top,
            containerHeight: containerRect.height,
            targetTop: targetRect.top,
            targetHeight: targetRect.height
          })
          if (Math.abs(correction) > 1) scrollContainer.scrollTop += correction
          updateVirtualViewport(scrollContainer)
        }
        restoredScrollRef.current = true
        lastAutoRevealRef.current = { target: revealTarget, layoutKey: revealLayoutKey }
      }
      correctionFrame = window.requestAnimationFrame(correctFromRenderedRow)
    })
    return () => {
      window.cancelAnimationFrame(frame)
      if (correctionFrame !== undefined) window.cancelAnimationFrame(correctionFrame)
    }
  }, [
    revealLayoutKey,
    revealTarget,
    revealOffset,
    revealHeight,
    rootPath,
    scrollContainer,
    updateVirtualViewport
  ])

  useEffect(() => {
    if (
      !scrollContainer ||
      !shouldRestoreRememberedTreeScroll(revealTarget, restoredScrollRef.current)
    ) {
      return undefined
    }
    if (
      [...expandedPaths].some(
        (path) => !directories[path] || directories[path].status === 'loading'
      )
    ) {
      return undefined
    }
    const frame = window.requestAnimationFrame(() => {
      scrollContainer.scrollTop = savedScrollTopRef.current
      updateVirtualViewport(scrollContainer)
      restoredScrollRef.current = true
    })
    return () => window.cancelAnimationFrame(frame)
  }, [directories, expandedPaths, revealTarget, scrollContainer, updateVirtualViewport])

  useEffect(() => {
    if (!scrollContainer || typeof ResizeObserver === 'undefined') return undefined
    updateVirtualViewport(scrollContainer)
    const observer = new ResizeObserver(() => updateVirtualViewport(scrollContainer))
    observer.observe(scrollContainer)
    return () => observer.disconnect()
  }, [scrollContainer, updateVirtualViewport])

  const renderFileTreeRow = useCallback(
    (row: FileTreeRowDescriptor): ReactNode => {
      switch (row.kind) {
        case 'error':
          return (
            <FileTreeErrorRow
              path={row.path}
              message={row.message}
              onRetry={() => retryDirectory(row.path)}
            />
          )
        case 'empty':
          return <FileTreeEmptyRow path={row.path} depth={row.depth} isEmpty={row.isEmpty} />
        case 'truncated':
          return <FileTreeTruncatedRow path={row.path} />
        case 'entry': {
          const { entry, depth } = row
          const isDirectory = entry.kind === 'directory'
          const isExpanded = expandedPaths.has(entry.path)
          const selection = resolveFileTreeRowVisualState({
            rowPath: entry.path,
            rootPath,
            activePath,
            contextTargetPath: actions.targetPath
          })
          return (
            <FileTreeRow
              entry={entry}
              depth={depth}
              isExpanded={isExpanded}
              isActive={selection.isActiveLocation}
              visualState={selection.visualState}
              isLoading={
                isDirectory &&
                isExpanded &&
                (!directories[entry.path] || directories[entry.path].status === 'loading')
              }
              genericDirectoryIcons={genericDirectoryIcons}
              localDropTargetPath={onDropLocalPaths && isDirectory ? entry.path : undefined}
              onContextMenu={(event) => actions.onContextMenu(entry, event)}
              onKeyDown={(event) => actions.onKeyDown(entry, event)}
              onDownload={
                !isDirectory && entry.path.startsWith('ssh://') && fileActions?.onDownloadFile
                  ? () => actions.onDownload(entry)
                  : undefined
              }
              onClick={() => {
                if (isDirectory) {
                  onSelectDirectory?.(entry.path)
                  toggleDirectory(entry.path)
                } else {
                  onOpenFile(entry.path)
                }
              }}
            />
          )
        }
      }
    },
    [
      activePath,
      actions,
      directories,
      expandedPaths,
      genericDirectoryIcons,
      fileActions,
      onOpenFile,
      onDropLocalPaths,
      onSelectDirectory,
      retryDirectory,
      rootPath,
      toggleDirectory
    ]
  )

  const rootState = directories[rootPath]
  const rootName = useMemo(() => {
    if (rootState?.status === 'ready') return rootState.listing.name
    return fileNameFromPath(rootPath)
  }, [rootPath, rootState])
  const rootDisplayPath = rootState?.status === 'ready' ? rootState.listing.displayPath : rootPath
  const rootSelection = resolveFileTreeRowVisualState({
    rowPath: rootPath,
    rootPath,
    activePath,
    contextTargetPath: actions.targetPath
  })
  const rootEntry = {
    path: rootPath,
    name: rootName,
    displayPath: rootDisplayPath,
    kind: 'directory' as const
  }

  return (
    <Box
      className={isStandalone ? 'app-sidebar-surface' : undefined}
      aria-label={filePreviewCopy.projectFileTree}
      sx={{
        height: '100%',
        width: '100%',
        minHeight: 0,
        minWidth: 0,
        maxWidth: isStandalone ? '100%' : '42%',
        flex: isStandalone ? '1 1 auto' : '0 0 clamp(240px, 30%, 320px)',
        overflow: 'hidden',
        borderLeft: isStandalone ? 0 : 1,
        borderColor: 'divider',
        bgcolor: 'background.paper',
        display: 'flex',
        flexDirection: 'column',
        flexShrink: isStandalone ? 1 : 0
      }}
    >
      <Box
        sx={{
          px: 1.25,
          py: 1,
          display: 'flex',
          gap: 1,
          alignItems: 'center',
          borderBottom: isStandalone ? 1 : 0,
          borderColor: 'divider'
        }}
      >
        <TextField
          size="small"
          fullWidth
          placeholder={searchPlaceholder}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          sx={{ '& .MuiOutlinedInput-root': { height: 36 } }}
          slotProps={{
            input: {
              startAdornment: (
                <InputAdornment position="start">
                  <SearchIcon fontSize="small" color="action" />
                </InputAdornment>
              )
            }
          }}
        />
        {toolbarAction}
      </Box>
      {subHeader}
      <Box
        ref={handleFileTreeContainerRef}
        data-phi-animated-list={fileTreeAnimationEnabled ? 'true' : undefined}
        style={fileTreeAnimationEnabled ? ANIMATED_LIST_VIEWPORT_STYLE : undefined}
        onScroll={handleFileTreeScroll}
        sx={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          overflow: 'auto',
          ...(fileTreeAnimationEnabled ? ANIMATED_LIST_VIEWPORT_SX : undefined),
          px: 0.75,
          pt: isStandalone ? 0.75 : 0.25,
          pb: 0.75
        }}
      >
        <Box ref={listTrackRef}>
          <Box
            data-phi-animated-row="true"
            onContextMenu={(event) => actions.onContextMenu(rootEntry, event)}
            onKeyDown={(event) => actions.onKeyDown(rootEntry, event)}
          >
            <FileTreeRootRow
              rootPath={rootPath}
              rootName={rootName}
              rootDisplayPath={rootDisplayPath}
              isExpanded={rootExpanded}
              isActive={rootSelection.isActiveLocation}
              visualState={rootSelection.visualState}
              isLoading={
                !remoteConnectionUnavailable &&
                rootExpanded &&
                (!rootState || rootState.status === 'loading')
              }
              localDropTargetPath={onDropLocalPaths ? rootPath : undefined}
              onToggle={() => {
                onSelectDirectory?.(rootPath)
                toggleDirectory(rootPath)
              }}
            />
          </Box>
          <Box ref={virtualListRef}>
            {virtualCells.beforeHeight > 0 ? (
              <Box aria-hidden="true" sx={{ height: virtualCells.beforeHeight }} />
            ) : null}
            {virtualCells.items.map(({ item }) => (
              <FileTreeVirtualRowShell
                key={item.row.id}
                rowId={item.row.id}
                onMeasure={measureVirtualRow}
              >
                {renderFileTreeRow(item.row)}
              </FileTreeVirtualRowShell>
            ))}
            {virtualCells.afterHeight > 0 ? (
              <Box aria-hidden="true" sx={{ height: virtualCells.afterHeight }} />
            ) : null}
          </Box>
        </Box>
      </Box>
      <FileTreeActionMenu {...actions.menuProps} />
    </Box>
  )
})
