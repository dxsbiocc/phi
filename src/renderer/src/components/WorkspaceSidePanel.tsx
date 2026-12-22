import type { ReactNode } from 'react'
import { Box, IconButton, Tooltip, Typography } from '@mui/material'
import { GoScreenFull, GoScreenNormal, GoSync, GoX } from 'react-icons/go'
import { LuCheckCheck } from 'react-icons/lu'
import { PhiIcons } from '../icons'
import { useUiLanguage } from '../lib/i18n'
import { windowUiCopy } from '../lib/windowUiCopy'
import {
  workspacePanelActionSize,
  workspacePanelGap,
  workspacePanelHeaderHeight,
  workspacePanelText
} from '../layout'
import {
  workspaceSidePanelSlotPlacement,
  type WorkspaceSidePanelColumns,
  type WorkspaceSidePanelMode
} from '../lib/workspaceSidePanelMode'
import type { DirectoryListing } from '../types'
import type { FileTreeActions } from '../features/file-preview/lib/fileTreeActions'
import type { FileDownloadState } from '../features/file-preview/lib/filePreviewState'
import { ResultDownloadStatus } from '../features/file-preview/components/ResultDownloadStatus'
import { ProjectFileTree } from '../features/file-preview/components/ProjectFileTree'
import { useHasClearableBackgroundJobs } from '../features/jobs/hooks/useBackgroundJobsData'
import { jobsCopy } from '../features/jobs/lib/jobsCopy'
import { useMessages } from '../features/messages/hooks/useMessages'
import { unreadMessageCount } from '../features/messages/lib/messageReadState'
import { messageIdsForContent } from '../features/messages/lib/messages'
import { messagesCopy } from '../features/messages/lib/messagesCopy'

const ClearIcon = PhiIcons.action.delete
const DirectoryTreeIcon = PhiIcons.entity.directoryTree

const SLOT_ACTION_SX = {
  width: workspacePanelActionSize,
  height: workspacePanelActionSize,
  p: 0.5,
  borderRadius: 1,
  color: 'text.secondary',
  WebkitAppRegion: 'no-drag',
  '&:hover': { bgcolor: 'action.hover', color: 'text.primary' },
  '&.Mui-focusVisible': {
    bgcolor: 'action.hover',
    color: 'text.primary',
    outline: '2px solid',
    outlineColor: 'primary.main',
    outlineOffset: -2
  }
} as const

const workspacePanelLabels = windowUiCopy.panels

export interface WorkspaceSidePanelSlotRenderContext {
  headerActions: ReactNode
}

function JobsClearSlotAction({
  onClear,
  actionSx
}: {
  onClear: () => void
  actionSx: Record<string, unknown>
}): React.JSX.Element {
  useUiLanguage()
  const hasClearable = useHasClearableBackgroundJobs()
  return (
    <Tooltip title={jobsCopy.clearCompletedHistoryRunningJobsAreUnaffected}>
      <span style={{ display: 'inline-flex' }}>
        <IconButton
          type="button"
          aria-label={jobsCopy.clearCompleted}
          disabled={!hasClearable}
          onClick={onClear}
          sx={actionSx}
        >
          <ClearIcon size={14} />
        </IconButton>
      </span>
    </Tooltip>
  )
}

function MessagesHeaderSlotAction({
  actionSx
}: {
  actionSx: Record<string, unknown>
}): React.JSX.Element | null {
  useUiLanguage()
  const {
    packageUpdates,
    appUpdate,
    systemNotices,
    readIds,
    activeTab,
    markAllRead,
    clearReadMessages
  } = useMessages()
  const ids = messageIdsForContent(packageUpdates, appUpdate, systemNotices)
  const unreadCount = unreadMessageCount(ids, readIds)
  const readCount = ids.length - unreadCount

  if (activeTab === 'all' || activeTab === 'unread') {
    return (
      <Tooltip title={messagesCopy.markAllRead}>
        <span style={{ display: 'inline-flex' }}>
          <IconButton
            type="button"
            aria-label={messagesCopy.markAllRead}
            data-phi-messages-mark-all-read="true"
            disabled={unreadCount === 0}
            onClick={markAllRead}
            sx={actionSx}
          >
            <LuCheckCheck size={15} />
          </IconButton>
        </span>
      </Tooltip>
    )
  }
  if (activeTab === 'read') {
    return (
      <Tooltip title={messagesCopy.clearReadMessages}>
        <span style={{ display: 'inline-flex' }}>
          <IconButton
            type="button"
            aria-label={messagesCopy.clearReadMessages}
            data-phi-messages-clear-read="true"
            disabled={readCount === 0}
            onClick={clearReadMessages}
            sx={actionSx}
          >
            <ClearIcon size={14} />
          </IconButton>
        </span>
      </Tooltip>
    )
  }
  return null
}

function WorkspaceSidePanelSlotActions({
  mode,
  maximized,
  showLayoutAction,
  onClearJobs,
  onRefreshJobs,
  onToggleMaximized,
  onClose
}: {
  mode: WorkspaceSidePanelMode
  maximized: boolean
  showLayoutAction: boolean
  onClearJobs?: () => void
  onRefreshJobs?: () => void
  onToggleMaximized: () => void
  onClose: () => void
}): React.JSX.Element {
  useUiLanguage()
  const label = workspacePanelLabels[mode]

  return (
    <Box
      data-phi-workspace-side-panel-slot-actions={mode}
      sx={{ display: 'flex', alignItems: 'center', gap: 0.25, flexShrink: 0 }}
    >
      {mode === 'jobs' && onClearJobs ? (
        <JobsClearSlotAction onClear={onClearJobs} actionSx={SLOT_ACTION_SX} />
      ) : null}
      {mode === 'messages' ? <MessagesHeaderSlotAction actionSx={SLOT_ACTION_SX} /> : null}
      {showLayoutAction ? (
        <Tooltip title={maximized ? windowUiCopy.restorePanels : windowUiCopy.expandPanel(label)}>
          <IconButton
            type="button"
            aria-label={maximized ? windowUiCopy.restorePanels : windowUiCopy.expandPanel(label)}
            aria-pressed={maximized}
            onClick={onToggleMaximized}
            sx={SLOT_ACTION_SX}
          >
            {maximized ? <GoScreenNormal size={16} /> : <GoScreenFull size={16} />}
          </IconButton>
        </Tooltip>
      ) : null}
      {mode === 'jobs' && onRefreshJobs ? (
        <Tooltip title={windowUiCopy.refreshJobs}>
          <IconButton
            type="button"
            aria-label={windowUiCopy.refreshJobs}
            onClick={onRefreshJobs}
            sx={SLOT_ACTION_SX}
          >
            <GoSync size={16} style={{ transform: 'scale(0.72)' }} />
          </IconButton>
        </Tooltip>
      ) : null}
      <Tooltip title={windowUiCopy.closePanel(label)}>
        <IconButton
          type="button"
          aria-label={windowUiCopy.closePanel(label)}
          onClick={onClose}
          sx={SLOT_ACTION_SX}
        >
          <GoX size={16} />
        </IconButton>
      </Tooltip>
    </Box>
  )
}

function WorkspaceSidePanelSlotHeader({
  mode,
  actions
}: {
  mode: Exclude<WorkspaceSidePanelMode, 'browser'>
  actions: ReactNode
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Box
      data-phi-workspace-side-panel-slot-header={mode}
      sx={{
        height: workspacePanelHeaderHeight,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        gap: 0.5,
        pl: 1,
        pr: 0.5,
        WebkitAppRegion: 'drag'
      }}
    >
      <Typography
        variant="subtitle2"
        sx={{ ...workspacePanelText.heading, flex: 1, minWidth: 0 }}
        noWrap
      >
        {workspacePanelLabels[mode]}
      </Typography>
      {actions}
    </Box>
  )
}

export function WorkspaceFilesPane({
  rootPath,
  activePath,
  treeRevision,
  remoteConnectionUnavailable = false,
  onOpenFile,
  onSelectDirectory,
  onDropLocalPaths,
  onListDirectory,
  fileActions,
  downloadState,
  onCancelDownload,
  onInteractionOpenChange,
  onDialogOpenChange
}: {
  rootPath?: string | null
  activePath?: string | null
  treeRevision: number
  remoteConnectionUnavailable?: boolean
  onOpenFile?: (path: string) => void
  onSelectDirectory?: (path: string) => void
  onDropLocalPaths?: (paths: string[], destinationPath: string) => void
  fileActions?: FileTreeActions
  downloadState?: FileDownloadState | null
  onCancelDownload?: () => void
  onListDirectory?: (path: string) => Promise<DirectoryListing>
  onInteractionOpenChange?: (open: boolean) => void
  onDialogOpenChange?: (open: boolean) => void
}): React.JSX.Element {
  useUiLanguage()
  if (!rootPath || !onOpenFile || !onListDirectory) {
    return (
      <Box
        sx={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          px: 2.5,
          textAlign: 'center'
        }}
      >
        <Box sx={{ maxWidth: 260 }}>
          <DirectoryTreeIcon sx={{ fontSize: 28, color: 'text.disabled', mb: 1 }} />
          <Typography variant="body2" sx={{ fontWeight: 800 }}>
            {windowUiCopy.noWorkspace}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
            {windowUiCopy.selectWorkspace}
          </Typography>
        </Box>
      </Box>
    )
  }

  return (
    <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <ResultDownloadStatus state={downloadState} onCancel={onCancelDownload} />
      <ProjectFileTree
        key={`${rootPath}:${treeRevision}`}
        rootPath={rootPath}
        activePath={activePath ?? rootPath}
        remoteConnectionUnavailable={remoteConnectionUnavailable}
        onOpenFile={onOpenFile}
        onSelectDirectory={onSelectDirectory}
        onDropLocalPaths={onDropLocalPaths}
        onListDirectory={onListDirectory}
        fileActions={fileActions}
        onInteractionOpenChange={onInteractionOpenChange}
        onDialogOpenChange={onDialogOpenChange}
        variant="standalone"
      />
    </Box>
  )
}

export function WorkspaceSidePanel({
  width,
  slots,
  columns,
  maximized,
  singleVisibleMode = null,
  onCloseSlot,
  onClearJobs,
  onRefreshJobs,
  onToggleMaximized,
  renderSlot
}: {
  width: number | string
  slots: WorkspaceSidePanelMode[]
  columns?: WorkspaceSidePanelColumns
  maximized: WorkspaceSidePanelMode | null
  singleVisibleMode?: WorkspaceSidePanelMode | null
  onCloseSlot: (mode: WorkspaceSidePanelMode) => void
  onClearJobs?: () => void
  onRefreshJobs?: () => void
  onToggleMaximized: (mode: WorkspaceSidePanelMode) => void
  renderSlot: (
    mode: WorkspaceSidePanelMode,
    context: WorkspaceSidePanelSlotRenderContext
  ) => ReactNode
}): React.JSX.Element {
  useUiLanguage()
  const selectedMode = maximized ?? singleVisibleMode
  const visibleSlots = selectedMode ? slots.filter((mode) => mode === selectedMode) : slots
  const visibleColumns = selectedMode ? undefined : columns
  const isMaximized = maximized !== null
  const columnCount = visibleSlots.length > 2 ? 2 : 1
  const rowCount = Math.min(2, visibleSlots.length)
  return (
    <Box
      data-phi-workspace-tools-side-panel="true"
      data-phi-workspace-side-panel-modes={slots.join(',')}
      data-phi-workspace-side-panel-columns={
        visibleSlots.length > 0 ? String(columnCount) : undefined
      }
      data-phi-workspace-side-panel-maximized={maximized ?? undefined}
      sx={{
        width,
        flex: isMaximized ? 1 : undefined,
        height: isMaximized ? '100%' : '100vh',
        maxHeight: isMaximized ? '100%' : '100vh',
        boxSizing: 'border-box',
        flexShrink: 0,
        display: 'grid',
        gridTemplateColumns:
          visibleSlots.length > 0
            ? columnCount > 1
              ? 'repeat(2, minmax(0, 1fr))'
              : 'minmax(0, 1fr)'
            : 'none',
        gridTemplateRows: visibleSlots.length > 0 ? `repeat(${rowCount}, minmax(0, 1fr))` : 'none',
        minHeight: 0,
        gap: workspacePanelGap,
        p: workspacePanelGap,
        pt: isMaximized ? 0 : workspacePanelGap,
        bgcolor: 'background.default'
      }}
    >
      {visibleSlots.map((mode, index) => {
        const placement = workspaceSidePanelSlotPlacement(
          index,
          visibleSlots.length,
          visibleColumns
        )
        const actions = (
          <WorkspaceSidePanelSlotActions
            mode={mode}
            maximized={maximized === mode}
            showLayoutAction
            onClearJobs={onClearJobs}
            onRefreshJobs={onRefreshJobs}
            onToggleMaximized={() => onToggleMaximized(mode)}
            onClose={() => onCloseSlot(mode)}
          />
        )
        return (
          <Box
            key={mode}
            data-phi-workspace-side-panel-slot={mode}
            role="region"
            aria-label={workspacePanelLabels[mode]}
            sx={{
              gridColumn: placement.gridColumn,
              gridRow: placement.gridRow,
              minWidth: 0,
              minHeight: placement.spansFullColumn ? 0 : 240,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              border: 1,
              borderColor: 'divider',
              borderRadius: '16px',
              bgcolor: 'background.paper'
            }}
          >
            {mode === 'browser' || mode === 'terminal' ? (
              renderSlot(mode, { headerActions: actions })
            ) : (
              <>
                <WorkspaceSidePanelSlotHeader mode={mode} actions={actions} />
                <Box sx={{ flex: 1, minHeight: 0, display: 'flex' }}>
                  {renderSlot(mode, { headerActions: actions })}
                </Box>
              </>
            )}
          </Box>
        )
      })}
    </Box>
  )
}
