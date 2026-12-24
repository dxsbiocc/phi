import { memo, useCallback, type ReactNode } from 'react'
import { Box, IconButton, Tooltip, Typography } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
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
import { useWorkspaceSidePanelFlip } from '../lib/app-shell/workspaceSidePanelMotion'
import { useHasClearableBackgroundJobs } from '../features/jobs/hooks/useBackgroundJobsData'
import { jobsCopy } from '../features/jobs/lib/jobsCopy'
import { useMessages } from '../features/messages/hooks/useMessages'
import { messagesCopy } from '../features/messages/lib/messagesCopy'

const ClearIcon = PhiIcons.action.delete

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
  const { unreadCount, readCount, activeTab, markAllRead, clearReadMessages } = useMessages()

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

interface WorkspaceSidePanelSlotCardProps {
  mode: WorkspaceSidePanelMode
  gridColumn: number
  gridRow: string | number
  spansFullColumn: boolean
  maximized: boolean
  translucentHome?: boolean
  registerSlotElement: (mode: WorkspaceSidePanelMode, node: HTMLDivElement | null) => void
  onCloseSlot: (mode: WorkspaceSidePanelMode) => void
  onClearJobs?: () => void
  onRefreshJobs?: () => void
  onToggleMaximized: (mode: WorkspaceSidePanelMode) => void
  renderSlot: (
    mode: WorkspaceSidePanelMode,
    context: WorkspaceSidePanelSlotRenderContext
  ) => ReactNode
}

const WorkspaceSidePanelSlotCard = memo(function WorkspaceSidePanelSlotCard({
  mode,
  gridColumn,
  gridRow,
  spansFullColumn,
  maximized,
  translucentHome = false,
  registerSlotElement,
  onCloseSlot,
  onClearJobs,
  onRefreshJobs,
  onToggleMaximized,
  renderSlot
}: WorkspaceSidePanelSlotCardProps): React.JSX.Element {
  const glassSlot = translucentHome && !maximized
  const slotRef = useCallback(
    (node: HTMLDivElement | null) => {
      registerSlotElement(mode, node)
    },
    [mode, registerSlotElement]
  )
  const handleToggleMaximized = useCallback(() => {
    onToggleMaximized(mode)
  }, [mode, onToggleMaximized])
  const handleClose = useCallback(() => {
    onCloseSlot(mode)
  }, [mode, onCloseSlot])

  const actions = (
    <WorkspaceSidePanelSlotActions
      mode={mode}
      maximized={maximized}
      showLayoutAction
      onClearJobs={onClearJobs}
      onRefreshJobs={onRefreshJobs}
      onToggleMaximized={handleToggleMaximized}
      onClose={handleClose}
    />
  )
  return (
    <Box
      ref={slotRef}
      data-phi-workspace-side-panel-slot={mode}
      role="region"
      aria-label={workspacePanelLabels[mode]}
      sx={{
        position: 'relative',
        zIndex: 20,
        gridColumn,
        gridRow,
        minWidth: 0,
        minHeight: spansFullColumn ? 0 : 240,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        border: 1,
        backgroundClip: 'padding-box',
        borderColor: (muiTheme) =>
          glassSlot
            ? muiTheme.palette.mode === 'dark'
              ? alpha(muiTheme.palette.common.white, 0.14)
              : alpha(muiTheme.palette.common.black, 0.09)
            : muiTheme.palette.divider,
        borderRadius: '16px',
        bgcolor: (muiTheme) =>
          glassSlot
            ? alpha(
                muiTheme.palette.background.paper,
                muiTheme.palette.mode === 'dark' ? 0.32 : 0.36
              )
            : muiTheme.palette.background.paper,
        backdropFilter: glassSlot ? 'blur(26px) saturate(170%)' : 'none',
        boxShadow: (muiTheme) =>
          glassSlot
            ? muiTheme.palette.mode === 'dark'
              ? 'inset 0 1px 0 rgba(255, 255, 255, 0.08)'
              : 'inset 0 1px 0 rgba(255, 255, 255, 0.42)'
            : 'none',
        transition: 'border-color 220ms ease, background-color 320ms ease',
        '@media (prefers-reduced-motion: reduce)': {
          transition: 'none'
        }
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
})

interface WorkspaceSidePanelProps {
  width: number | string
  slots: WorkspaceSidePanelMode[]
  columns?: WorkspaceSidePanelColumns
  maximized: WorkspaceSidePanelMode | null
  singleVisibleMode?: WorkspaceSidePanelMode | null
  isResizing?: boolean
  translucentHome?: boolean
  onCloseSlot: (mode: WorkspaceSidePanelMode) => void
  onClearJobs?: () => void
  onRefreshJobs?: () => void
  onToggleMaximized: (mode: WorkspaceSidePanelMode) => void
  renderSlot: (
    mode: WorkspaceSidePanelMode,
    context: WorkspaceSidePanelSlotRenderContext
  ) => ReactNode
}

function sidePanelContainerSx({
  width,
  isMaximized,
  hasVisibleSlots,
  columnCount,
  rowCount,
  isResizing,
  translucentHome
}: {
  width: number | string
  isMaximized: boolean
  hasVisibleSlots: boolean
  columnCount: number
  rowCount: number
  isResizing: boolean
  translucentHome: boolean
}): SxProps<Theme> {
  const height = isMaximized ? '100%' : '100vh'
  const glassShell = translucentHome && !isMaximized
  return {
    width,
    flex: isMaximized ? 1 : undefined,
    height,
    maxHeight: height,
    boxSizing: 'border-box',
    flexShrink: 0,
    display: 'grid',
    gridTemplateColumns: !hasVisibleSlots
      ? 'none'
      : columnCount > 1
        ? 'repeat(2, minmax(0, 1fr))'
        : 'minmax(0, 1fr)',
    gridTemplateRows: hasVisibleSlots ? `repeat(${rowCount}, minmax(0, 1fr))` : 'none',
    minHeight: 0,
    gap: workspacePanelGap,
    p: workspacePanelGap,
    pt: isMaximized ? 0 : workspacePanelGap,
    bgcolor: (muiTheme) => (glassShell ? 'transparent' : muiTheme.palette.background.default),
    transition: isResizing ? 'none' : 'background-color 220ms ease',
    '@media (prefers-reduced-motion: reduce)': {
      transition: 'none'
    }
  }
}

export const WorkspaceSidePanel = memo(function WorkspaceSidePanel({
  width,
  slots,
  columns,
  maximized,
  singleVisibleMode = null,
  isResizing = false,
  translucentHome = false,
  onCloseSlot,
  onClearJobs,
  onRefreshJobs,
  onToggleMaximized,
  renderSlot
}: WorkspaceSidePanelProps): React.JSX.Element {
  useUiLanguage()
  const selectedMode = maximized ?? singleVisibleMode
  const visibleSlots = selectedMode ? slots.filter((mode) => mode === selectedMode) : slots
  const visibleColumns = selectedMode ? undefined : columns
  const isMaximized = maximized !== null
  const columnCount = visibleSlots.length > 2 ? 2 : 1
  const rowCount = Math.min(2, visibleSlots.length)
  const hasVisibleSlots = visibleSlots.length > 0
  const registerSlotElement = useWorkspaceSidePanelFlip({
    visibleSlots,
    columnCount,
    maximized,
    width,
    isResizing
  })

  return (
    <Box
      data-phi-workspace-tools-side-panel="true"
      data-phi-workspace-side-panel-modes={slots.join(',')}
      data-phi-workspace-side-panel-columns={hasVisibleSlots ? String(columnCount) : undefined}
      data-phi-workspace-side-panel-maximized={maximized ?? undefined}
      data-phi-workspace-side-panel-translucent={
        translucentHome && !isMaximized ? 'true' : undefined
      }
      sx={sidePanelContainerSx({
        width,
        isMaximized,
        hasVisibleSlots,
        columnCount,
        rowCount,
        isResizing,
        translucentHome
      })}
    >
      {visibleSlots.map((mode, index) => {
        const placement = workspaceSidePanelSlotPlacement(
          index,
          visibleSlots.length,
          visibleColumns
        )
        return (
          <WorkspaceSidePanelSlotCard
            key={mode}
            mode={mode}
            gridColumn={placement.gridColumn}
            gridRow={placement.gridRow}
            spansFullColumn={placement.spansFullColumn}
            maximized={maximized === mode}
            translucentHome={translucentHome}
            registerSlotElement={registerSlotElement}
            onCloseSlot={onCloseSlot}
            onClearJobs={onClearJobs}
            onRefreshJobs={onRefreshJobs}
            onToggleMaximized={onToggleMaximized}
            renderSlot={renderSlot}
          />
        )
      })}
    </Box>
  )
})
