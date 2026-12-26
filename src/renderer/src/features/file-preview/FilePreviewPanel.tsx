import { filePreviewCopy } from './lib/filePreviewUiCopy'
import { useUiLanguage } from '../../lib/i18n'
import {
  contentFadeInKeyframes,
  MOTION_CONTENT_SETTLE_MS,
  MOTION_EASE_OUT,
  MOTION_SURFACE_ENTER_MS,
  surfaceFadeLiftKeyframes,
  surfaceSlideInRightKeyframes
} from '../../lib/motionTokens'
import type { FileTreeActions } from './lib/fileTreeActions'
import { Box, IconButton, Tooltip, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { memo, useEffect, useMemo, useState } from 'react'
import { PhiIcons } from '../../icons'
import type { DirectoryListing } from '../../types'
import { FilePreviewBody } from './components/FilePreviewBody'
import { ResultDownloadStatus } from './components/ResultDownloadStatus'
import {
  previewDisplayPath,
  previewFullPath,
  previewIconForState,
  previewRootLabel,
  previewTitle,
  type FilePreviewPanelState
} from './lib/filePreviewState'
import type { FileDownloadState } from './lib/filePreviewState'
import { FilePreviewActionsContext } from './lib/filePreviewActionsContext'

export type { FilePreviewPanelState } from './lib/filePreviewState'
export { ProjectFileTree } from './components/ProjectFileTree'

const CloseIcon = PhiIcons.action.close
const BreadcrumbSeparatorIcon = PhiIcons.action.back
const DefaultOpenIcon = PhiIcons.action.openDefault
const FolderIcon = PhiIcons.entity.folder
const filePreviewPaneLayoutSx = {
  width: '66.666%',
  flexBasis: '66.666%',
  maxWidth: 'calc(100% - 320px)',
  minWidth: 320,
  flexShrink: 0
} as const
const pathTooltipSlotProps = {
  tooltip: {
    sx: {
      bgcolor: 'background.paper',
      border: 1,
      borderColor: 'divider',
      boxShadow: 3,
      color: 'text.primary',
      fontFamily: 'var(--font-mono)',
      fontSize: '0.75rem',
      lineHeight: 1.45,
      maxWidth: 420,
      overflowWrap: 'anywhere'
    }
  },
  arrow: {
    sx: {
      color: 'background.paper',
      '&::before': {
        border: '1px solid',
        borderColor: 'divider',
        boxSizing: 'border-box'
      }
    }
  }
} as const

type FilePreviewPanelProps = {
  state: FilePreviewPanelState
  layout?: 'sidecar' | 'workspace'
  onOpenFile: (path: string) => void
  onOpenDefaultPath: (path: string, kind?: 'file' | 'directory') => void
  onRevealPath: (path: string, kind?: 'file' | 'directory') => void
  onListDirectory: (path: string) => Promise<DirectoryListing>
  fileActions?: FileTreeActions
  treeRevision?: number
  onDownloadFile?: (path: string) => void
  downloadState?: FileDownloadState | null
  onCancelDownload?: () => void
}

function fileManagerLabel(): string {
  if (typeof window !== 'undefined' && window.platform === 'darwin')
    return filePreviewCopy.showFinder
  if (typeof window !== 'undefined' && window.platform === 'win32')
    return filePreviewCopy.showExplorer
  return filePreviewCopy.showFileManager
}

export function FilePreviewTitleTab({
  state,
  onClose,
  titlebarInsetStart = 1.25,
  titlebarInsetEnd = 1.25
}: {
  state: FilePreviewPanelState
  onClose: () => void
  titlebarInsetStart?: number | string
  titlebarInsetEnd?: number | string
}): React.JSX.Element {
  useUiLanguage()
  const title = previewTitle(state)
  const path = previewFullPath(state)
  const previewIcon = previewIconForState(state)
  const PreviewFileIcon = previewIcon.Icon
  const ariaLabel =
    previewIcon.kind === 'directory' ? filePreviewCopy.currentFolder : filePreviewCopy.currentFile

  return (
    <Box
      sx={{
        ...filePreviewPaneLayoutSx,
        height: '100%',
        borderLeft: 1,
        borderColor: 'divider',
        display: 'flex',
        alignItems: 'center',
        pl: titlebarInsetStart,
        pr: titlebarInsetEnd,
        WebkitAppRegion: 'drag'
      }}
    >
      <Box
        role="tab"
        aria-selected="true"
        aria-label={`${ariaLabel}: ${title}`}
        data-phi-file-kind={previewIcon.kind}
        sx={{
          height: 32,
          maxWidth: 'min(360px, 100%)',
          minWidth: 0,
          px: 1.15,
          borderRadius: 2,
          bgcolor: (theme) => alpha(theme.palette.text.primary, 0.055),
          color: 'text.primary',
          display: 'flex',
          alignItems: 'center',
          gap: 0.9,
          WebkitAppRegion: 'no-drag'
        }}
      >
        <PreviewFileIcon fontSize="small" sx={{ color: previewIcon.color, flexShrink: 0 }} />
        <Tooltip title={path} placement="top-start" arrow slotProps={pathTooltipSlotProps}>
          <Typography
            variant="subtitle2"
            sx={{
              minWidth: 0,
              maxWidth: 'calc(100% - 48px)',
              display: 'inline-block',
              fontWeight: 700,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}
          >
            {title}
          </Typography>
        </Tooltip>
        <IconButton
          size="small"
          aria-label={filePreviewCopy.closeFilePreview}
          onClick={onClose}
          sx={{ ml: 0.25, p: 0.35, flexShrink: 0 }}
        >
          <CloseIcon sx={{ fontSize: 16 }} />
        </IconButton>
      </Box>
    </Box>
  )
}

const MAX_FILE_ICON_CACHE = 128
const FILE_ICON_CACHE = new Map<string, string | null>()

function cacheFileIcon(path: string, src: string | null): void {
  if (FILE_ICON_CACHE.size >= MAX_FILE_ICON_CACHE && !FILE_ICON_CACHE.has(path)) {
    const oldest = FILE_ICON_CACHE.keys().next().value
    if (oldest !== undefined) FILE_ICON_CACHE.delete(oldest)
  }
  FILE_ICON_CACHE.set(path, src)
}

const HEADER_BAR_SX = {
  px: 1.5,
  py: 1,
  borderBottom: 1,
  borderColor: 'divider',
  display: 'flex',
  alignItems: 'center',
  gap: 0.75,
  flexShrink: 0
} as const
const ACTION_ROW_SX = { display: 'flex', alignItems: 'center', gap: 0.35, flexShrink: 0 } as const
const CONTENT_WRAPPER_SX = { flex: 1, minWidth: 0, minHeight: 0, display: 'flex' } as const
const PANE_ANIM_SX = {
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
  animation: `${contentFadeInKeyframes} ${MOTION_CONTENT_SETTLE_MS}ms ${MOTION_EASE_OUT}`,
  '@media (prefers-reduced-motion: reduce)': {
    animation: 'none'
  }
} as const
const FILE_PREVIEW_WORKSPACE_SX = {
  flex: 1,
  width: '100%',
  flexBasis: '100%',
  maxWidth: 'none',
  minWidth: 0,
  borderLeft: 0,
  borderColor: 'divider',
  bgcolor: 'transparent',
  display: 'flex',
  flexDirection: 'column',
  minHeight: 0,
  animation: `${surfaceFadeLiftKeyframes} ${MOTION_SURFACE_ENTER_MS}ms ${MOTION_EASE_OUT}`,
  '@media (prefers-reduced-motion: reduce)': {
    animation: 'none'
  }
} as const
const FILE_PREVIEW_SIDECAR_SX = {
  ...filePreviewPaneLayoutSx,
  borderLeft: 1,
  borderColor: 'divider',
  bgcolor: 'transparent',
  display: 'flex',
  flexDirection: 'column',
  minHeight: 0,
  animation: `${surfaceSlideInRightKeyframes} ${MOTION_SURFACE_ENTER_MS}ms ${MOTION_EASE_OUT}`,
  '@media (prefers-reduced-motion: reduce)': {
    animation: 'none'
  }
} as const

function FilePathBreadcrumb({
  rootLabel,
  displayPath,
  fullPath
}: {
  rootLabel: string
  displayPath: string
  fullPath: string
}): React.JSX.Element {
  const rawSegments = displayPath.split(/[\\/]+/).filter(Boolean)
  const segments = rawSegments[0] === rootLabel ? rawSegments.slice(1) : rawSegments
  const items = [rootLabel, ...segments]
  const shownItems = items.length > 4 ? [items[0], '...', ...items.slice(-2)] : items

  return (
    <Box
      aria-label={filePreviewCopy.filePath(items.join(' / '))}
      sx={{
        flex: 1,
        minWidth: 0,
        display: 'flex',
        alignItems: 'center',
        gap: 0.65,
        color: 'text.secondary',
        overflow: 'hidden'
      }}
    >
      {shownItems.map((item, index) => (
        <Box
          key={`${item}-${index}`}
          component="span"
          sx={{
            minWidth: 0,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 0.65,
            flexShrink: index === shownItems.length - 1 ? 1 : 0
          }}
        >
          {index > 0 ? (
            <BreadcrumbSeparatorIcon sx={{ fontSize: 16, color: 'text.disabled', flexShrink: 0 }} />
          ) : null}
          <Tooltip title={fullPath} placement="top-start" arrow slotProps={pathTooltipSlotProps}>
            <Typography
              component="span"
              variant="caption"
              sx={{
                minWidth: 0,
                maxWidth: index === shownItems.length - 1 ? '100%' : 140,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                color: index === shownItems.length - 1 ? 'text.primary' : 'text.secondary',
                fontWeight: index === shownItems.length - 1 ? 700 : 500
              }}
            >
              {item}
            </Typography>
          </Tooltip>
        </Box>
      ))}
    </Box>
  )
}

function FilePreviewActions({
  path,
  pathKind,
  onOpenDefaultPath,
  onRevealPath,
  onDownloadFile,
  showDownloadAction
}: {
  path: string
  pathKind: 'file' | 'directory'
  onOpenDefaultPath: (path: string, kind?: 'file' | 'directory') => void
  onRevealPath: (path: string, kind?: 'file' | 'directory') => void
  onDownloadFile?: (path: string) => void
  showDownloadAction?: boolean
}): React.JSX.Element {
  const isRemote = path.startsWith('ssh://')
  const revealLabel = fileManagerLabel()
  const cachedIcon = !isRemote && FILE_ICON_CACHE.has(path) ? FILE_ICON_CACHE.get(path) : undefined
  const [defaultAppIcon, setDefaultAppIcon] = useState<{ path: string; src: string | null } | null>(
    null
  )
  const defaultAppIconSrc =
    cachedIcon !== undefined
      ? cachedIcon
      : defaultAppIcon?.path === path
        ? defaultAppIcon.src
        : null

  useEffect(() => {
    let active = true

    if (
      isRemote ||
      FILE_ICON_CACHE.has(path) ||
      typeof window === 'undefined' ||
      typeof window.api?.getFileIcon !== 'function'
    ) {
      return () => {
        active = false
      }
    }

    void window.api
      .getFileIcon(path)
      .then((iconSrc) => {
        cacheFileIcon(path, iconSrc)
        if (active) setDefaultAppIcon({ path, src: iconSrc })
      })
      .catch(() => {
        cacheFileIcon(path, null)
        if (active) setDefaultAppIcon({ path, src: null })
      })

    return () => {
      active = false
    }
  }, [isRemote, path])

  if (isRemote) {
    return (
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.35, flexShrink: 0 }}>
        <Tooltip title={filePreviewCopy.copyRemotePath} enterDelay={400}>
          <IconButton
            size="small"
            aria-label={filePreviewCopy.copyRemotePath}
            onClick={() => {
              void navigator.clipboard.writeText(path).catch((error) => {
                console.error('Failed to copy remote path:', error)
              })
            }}
          >
            <PhiIcons.action.copy sx={{ fontSize: 17 }} />
          </IconButton>
        </Tooltip>
        <Tooltip title={filePreviewCopy.openFilePanel} enterDelay={400}>
          <IconButton
            size="small"
            aria-label={filePreviewCopy.openFilePanel}
            onClick={() => onOpenDefaultPath(path, pathKind)}
          >
            <DefaultOpenIcon sx={{ fontSize: 17 }} />
          </IconButton>
        </Tooltip>
        <Tooltip title={filePreviewCopy.locateProjectFile} enterDelay={400}>
          <IconButton
            size="small"
            aria-label={filePreviewCopy.locateProjectFile}
            onClick={() => onRevealPath(path, pathKind)}
          >
            <FolderIcon sx={{ fontSize: 17 }} />
          </IconButton>
        </Tooltip>
        {showDownloadAction && onDownloadFile ? (
          <Tooltip title={filePreviewCopy.downloadToComputer} enterDelay={400}>
            <IconButton
              size="small"
              aria-label={filePreviewCopy.downloadRemoteFile}
              onClick={() => onDownloadFile(path)}
            >
              <PhiIcons.action.download sx={{ fontSize: 17 }} />
            </IconButton>
          </Tooltip>
        ) : null}
      </Box>
    )
  }

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.35, flexShrink: 0 }}>
      <Tooltip title={filePreviewCopy.openDefaultApp} enterDelay={400}>
        <IconButton
          size="small"
          aria-label={filePreviewCopy.openDefaultApp}
          data-phi-file-open-default-button="true"
          onClick={() => onOpenDefaultPath(path, pathKind)}
          sx={{
            width: 34,
            height: 30,
            borderRadius: 2,
            color: 'text.secondary',
            '&:hover': {
              bgcolor: (theme) => alpha(theme.palette.text.primary, 0.08),
              color: 'text.primary'
            }
          }}
        >
          {defaultAppIconSrc ? (
            <Box
              component="img"
              src={defaultAppIconSrc}
              alt=""
              aria-hidden="true"
              data-phi-file-open-default-app-icon="system"
              sx={{
                width: 18,
                height: 18,
                objectFit: 'contain',
                flexShrink: 0
              }}
            />
          ) : (
            <DefaultOpenIcon sx={{ fontSize: 17 }} />
          )}
        </IconButton>
      </Tooltip>
      <Tooltip title={revealLabel} enterDelay={400}>
        <IconButton
          size="small"
          aria-label={revealLabel}
          data-phi-file-reveal-button="true"
          onClick={() => onRevealPath(path, pathKind)}
          sx={{
            width: 34,
            height: 30,
            borderRadius: 2,
            color: 'text.secondary',
            '&:hover': {
              bgcolor: (theme) => alpha(theme.palette.text.primary, 0.08),
              color: 'text.primary'
            }
          }}
        >
          <FolderIcon sx={{ fontSize: 17 }} />
        </IconButton>
      </Tooltip>
    </Box>
  )
}

function FilePreviewPanel({
  state,
  layout = 'sidecar',
  onOpenFile,
  onOpenDefaultPath,
  onRevealPath,
  onListDirectory,
  fileActions,
  treeRevision,
  onDownloadFile,
  downloadState,
  onCancelDownload
}: FilePreviewPanelProps): React.JSX.Element {
  useUiLanguage()
  const [actionHost, setActionHost] = useState<HTMLDivElement | null>(null)
  const path = previewFullPath(state)
  const displayPath = previewDisplayPath(state)
  const rootLabel = previewRootLabel(state)
  const previewIcon = previewIconForState(state)
  const isDirectoryState = state.status === 'directory'
  const availableDownload = downloadState?.status === 'running' ? undefined : onDownloadFile
  const actionsContextValue = useMemo(() => ({ target: actionHost, inHeader: true }), [actionHost])

  return (
    <FilePreviewActionsContext.Provider value={actionsContextValue}>
      <Box
        component="aside"
        aria-label={filePreviewCopy.filePreview}
        data-phi-file-kind={previewIcon.kind}
        data-phi-file-preview-layout={layout}
        sx={layout === 'workspace' ? FILE_PREVIEW_WORKSPACE_SX : FILE_PREVIEW_SIDECAR_SX}
      >
        <Box sx={HEADER_BAR_SX}>
          <FilePathBreadcrumb rootLabel={rootLabel} displayPath={displayPath} fullPath={path} />
          <Box ref={setActionHost} data-phi-file-editor-actions="true" sx={ACTION_ROW_SX} />
          <FilePreviewActions
            path={path}
            pathKind={isDirectoryState ? 'directory' : 'file'}
            onOpenDefaultPath={onOpenDefaultPath}
            onRevealPath={onRevealPath}
            onDownloadFile={availableDownload}
            showDownloadAction={state.status === 'ready' && state.file.kind !== 'metadata'}
          />
        </Box>

        <ResultDownloadStatus state={downloadState} onCancel={onCancelDownload} />

        <Box
          data-phi-file-preview-content={isDirectoryState ? 'directory' : 'split'}
          sx={CONTENT_WRAPPER_SX}
        >
          <Box
            key={`${state.status}:${path}`}
            data-phi-file-preview-pane={isDirectoryState ? 'directory' : 'file'}
            sx={PANE_ANIM_SX}
          >
            <FilePreviewBody
              state={state}
              onOpenFile={onOpenFile}
              onListDirectory={onListDirectory}
              fileActions={fileActions}
              treeRevision={treeRevision}
              onDownloadFile={availableDownload}
            />
          </Box>
        </Box>
      </Box>
    </FilePreviewActionsContext.Provider>
  )
}

export default memo(FilePreviewPanel)
