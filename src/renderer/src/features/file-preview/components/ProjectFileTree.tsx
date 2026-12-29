import { filePreviewCopy } from '../lib/filePreviewUiCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { Box, InputAdornment, TextField } from '@mui/material'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode
} from 'react'
import { PhiIcons } from '../../../icons'
import type { DirectoryListing } from '../../../types'
import type { FileTreeVirtualItem } from '../../../lib/fileTreeVirtualization'
import { virtualListScrollTop } from '../../../lib/virtualWindow'
import { useFileTreeVirtualization } from '../hooks/useFileTreeVirtualization'
import {
  updateRememberedTreeScrollTop,
  useProjectFileTreeData
} from '../hooks/useProjectFileTreeData'
import {
  fileTreeRevealScrollCorrection,
  fileTreeRevealGeometry,
  shouldAutoRevealTreePath,
  shouldRestoreRememberedTreeScroll
} from '../lib/fileTreeReveal'
import {
  fileNameFromPath,
  flattenRootDirectoryRows,
  type FileTreeRowDescriptor
} from '../lib/fileTreeRows'
import { useFileTreeActions } from '../hooks/useFileTreeActions'
import type { FileTreeActions } from '../lib/fileTreeActions'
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
  const isStandalone = variant === 'standalone'

  const {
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
  } = useProjectFileTreeData({
    treeStateKey,
    rootPath,
    onListDirectory,
    initialListing,
    cacheRevision,
    remoteConnectionUnavailable,
    revealPath,
    reloadRequest
  })

  const restoredScrollRef = useRef(savedScrollTop === 0)

  useEffect(() => {
    if (!onDropLocalPaths || typeof window.api.onInputFilesDropped !== 'function') return undefined
    return window.api.onInputFilesDropped((paths, target) => {
      if (target.kind !== 'remote-file-tree' || !target.path || paths.length === 0) return
      onDropLocalPaths(paths, target.path)
    })
  }, [onDropLocalPaths])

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
    onMutation: (entry) => handleMutation(entry.path)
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

  const listTrackRef = useRef<HTMLDivElement | null>(null)
  const handleScrollPositionChange = useCallback(
    (scrollTop: number): void => updateRememberedTreeScrollTop(treeStateKey, scrollTop),
    [treeStateKey]
  )
  const {
    scrollContainer,
    scrollViewportRef,
    virtualListRef,
    virtualWindowIndex,
    virtualCells,
    measureVirtualRow,
    handleContainerRef: handleFileTreeContainerRef,
    handleScroll: handleFileTreeScroll,
    updateVirtualViewport
  } = useFileTreeVirtualization({
    virtualItems,
    initialScrollTop: savedScrollTop,
    onScrollPositionChange: handleScrollPositionChange
  })
  const fileTreeAnimationEnabled = !virtualWindowIndex.enabled
  useAnimatedList(scrollViewportRef, {
    contentRef: listTrackRef,
    resetKey: treeScope,
    animateOnce: true,
    stagger: 0.016,
    maxStaggerIndex: 8,
    enabled: fileTreeAnimationEnabled
  })

  const revealGeometry =
    revealTarget && revealTarget !== rootPath
      ? fileTreeRevealGeometry(virtualWindowIndex, revealTarget)
      : null
  const revealOffset = revealGeometry?.offset
  const revealHeight = revealGeometry?.height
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
        const escapedTarget =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(revealTarget)
            : null
        const target = escapedTarget
          ? scrollContainer.querySelector<HTMLElement>(`[data-phi-file-path="${escapedTarget}"]`)
          : [...scrollContainer.querySelectorAll<HTMLElement>('[data-phi-file-path]')].find(
              (element) => element.dataset.phiFilePath === revealTarget
            )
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
    updateVirtualViewport,
    virtualListRef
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
  }, [
    directories,
    expandedPaths,
    revealTarget,
    savedScrollTopRef,
    scrollContainer,
    updateVirtualViewport
  ])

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
        bgcolor: 'transparent',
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
