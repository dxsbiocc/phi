import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Box, IconButton, Tooltip, Typography } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import { GoScreenFull, GoScreenNormal, GoSync, GoX } from 'react-icons/go'
import { LuCheckCheck } from 'react-icons/lu'
import { PhiIcons } from '../icons'
import { useUiLanguage } from '../lib/i18n'
import { GLASS_BACKDROP } from '../minimalTheme/tokens'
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
import { warmIdleSidePanelSlots } from '../lib/app-shell/sidePanelPreload'
import { useWorkspaceSidePanelFlip } from '../lib/app-shell/workspaceSidePanelMotion'
import {
  workspacePanelCardBorderColor,
  workspacePanelCardSurface
} from '../lib/workspaceAtmosphere'
import { useHasClearableBackgroundJobs } from '../features/jobs/hooks/useBackgroundJobsData'
import { jobsCopy } from '../features/jobs/lib/jobsCopy'
import { useMessagesHeaderState } from '../features/messages/hooks/useMessages'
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
const IDLE_WARM_SLOT_MODES: readonly WorkspaceSidePanelMode[] = ['messages', 'jobs']
const HIDDEN_SLOT_PLACEMENT = {
  gridColumn: 1,
  gridRow: 1,
  spansFullColumn: true
} as const

interface WorkspaceSidePanelSlotRenderContext {
  headerActions: ReactNode
  visible: boolean
}

function JobsClearSlotAction({
  enabled,
  onClear,
  actionSx
}: {
  enabled: boolean
  onClear: () => void
  actionSx: Record<string, unknown>
}): React.JSX.Element {
  useUiLanguage()
  const hasClearable = useHasClearableBackgroundJobs(enabled)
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
  enabled,
  actionSx
}: {
  enabled: boolean
  actionSx: Record<string, unknown>
}): React.JSX.Element | null {
  useUiLanguage()
  const { hasUnread, hasRead, activeTab, markAllRead, clearReadMessages } =
    useMessagesHeaderState(enabled)

  if (activeTab === 'all' || activeTab === 'unread') {
    return (
      <Tooltip title={messagesCopy.markAllRead}>
        <span style={{ display: 'inline-flex' }}>
          <IconButton
            type="button"
            aria-label={messagesCopy.markAllRead}
            data-phi-messages-mark-all-read="true"
            disabled={!hasUnread}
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
            disabled={!hasRead}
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
  visible,
  maximized,
  showLayoutAction,
  onClearJobs,
  onRefreshJobs,
  onToggleMaximized,
  onClose
}: {
  mode: WorkspaceSidePanelMode
  visible: boolean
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
        <JobsClearSlotAction enabled={visible} onClear={onClearJobs} actionSx={SLOT_ACTION_SX} />
      ) : null}
      {mode === 'messages' ? (
        <MessagesHeaderSlotAction enabled={visible} actionSx={SLOT_ACTION_SX} />
      ) : null}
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
  visible?: boolean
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
  visible = true,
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
      registerSlotElement(mode, visible ? node : null)
    },
    [mode, registerSlotElement, visible]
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
      visible={visible}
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
      data-phi-workspace-side-panel-slot={visible ? mode : undefined}
      data-phi-workspace-side-panel-retained={!visible ? mode : undefined}
      aria-hidden={!visible || undefined}
      inert={!visible || undefined}
      role={visible ? 'region' : undefined}
      aria-label={visible ? workspacePanelLabels[mode] : undefined}
      sx={(muiTheme) => ({
        position: 'relative',
        zIndex: 20,
        gridColumn,
        gridRow,
        minWidth: 0,
        minHeight: spansFullColumn ? 0 : 240,
        display: visible ? 'flex' : 'none',
        flexDirection: 'column',
        overflow: 'hidden',
        border: 1,
        backgroundClip: 'padding-box',
        borderColor: glassSlot
          ? muiTheme.palette.mode === 'dark'
            ? alpha(muiTheme.palette.common.white, 0.14)
            : alpha(muiTheme.palette.common.black, 0.09)
          : workspacePanelCardBorderColor(muiTheme),
        borderRadius: '16px',
        ...(glassSlot
          ? {
              backgroundColor: alpha(
                muiTheme.palette.background.paper,
                muiTheme.palette.mode === 'dark' ? 0.32 : 0.36
              ),
              backgroundImage: 'none'
            }
          : workspacePanelCardSurface()),
        backdropFilter: visible && glassSlot ? GLASS_BACKDROP.heavy : 'none',
        boxShadow: glassSlot
          ? muiTheme.palette.mode === 'dark'
            ? 'inset 0 1px 0 rgba(255, 255, 255, 0.08)'
            : 'inset 0 1px 0 rgba(255, 255, 255, 0.42)'
          : 'none',
        transition: 'border-color 220ms ease, background-color 320ms ease',
        '@media (prefers-reduced-motion: reduce)': {
          transition: 'none'
        }
      })}
    >
      {mode === 'browser' || mode === 'terminal' ? (
        renderSlot(mode, { headerActions: actions, visible })
      ) : (
        <>
          <WorkspaceSidePanelSlotHeader mode={mode} actions={actions} />
          <Box sx={{ flex: 1, minHeight: 0, display: 'flex' }}>
            {renderSlot(mode, { headerActions: actions, visible })}
          </Box>
        </>
      )}
    </Box>
  )
})

export interface WorkspaceSidePanelProps {
  width: number | string
  slots: WorkspaceSidePanelMode[]
  columns?: WorkspaceSidePanelColumns
  maximized: WorkspaceSidePanelMode | null
  singleVisibleMode?: WorkspaceSidePanelMode | null
  isResizing?: boolean
  translucentHome?: boolean
  /**
   * Keeps visited slots mounted in `display: 'none'` across close/reopen and
   * silently pre-mounts lightweight UI slots (`messages`, `jobs`) on idle so
   * first open & reopen pay 0ms cold Fiber/Emotion mount latency without
   * pre-spawning PTY shells or Browser views.
   */
  retainMountedSlots?: boolean
  onCloseSlot: (mode: WorkspaceSidePanelMode) => void
  onClearJobs?: () => void
  onRefreshJobs?: () => void
  onToggleMaximized: (mode: WorkspaceSidePanelMode) => void
  renderSlot: (
    mode: WorkspaceSidePanelMode,
    context: WorkspaceSidePanelSlotRenderContext
  ) => ReactNode
}

const SIDE_PANEL_CONTAINER_SX_CACHE = new Map<string, SxProps<Theme>>()

function sidePanelContainerSx({
  isMaximized,
  hasVisibleSlots,
  columnCount,
  rowCount,
  isResizing
}: {
  isMaximized: boolean
  hasVisibleSlots: boolean
  columnCount: number
  rowCount: number
  isResizing: boolean
}): SxProps<Theme> {
  const cacheKey = `${isMaximized ? 1 : 0}:${hasVisibleSlots ? 1 : 0}:${columnCount}:${rowCount}:${isResizing ? 1 : 0}`
  const cached = SIDE_PANEL_CONTAINER_SX_CACHE.get(cacheKey)
  if (cached) return cached
  const height = isMaximized ? '100%' : '100vh'
  const next: SxProps<Theme> = {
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
    bgcolor: 'transparent',
    backgroundImage: 'none',
    transition: isResizing ? 'none' : 'background-color 220ms ease',
    '@media (prefers-reduced-motion: reduce)': {
      transition: 'none'
    }
  }
  SIDE_PANEL_CONTAINER_SX_CACHE.set(cacheKey, next)
  return next
}

function useRetainedSidePanelModes(
  visibleSlots: readonly WorkspaceSidePanelMode[],
  retainMountedSlots: boolean
): readonly WorkspaceSidePanelMode[] {
  const [retainedModes, setRetainedModes] = useState<WorkspaceSidePanelMode[]>(() =>
    retainMountedSlots ? [...visibleSlots] : []
  )

  let effectiveRetainedModes = retainedModes
  if (retainMountedSlots) {
    for (const mode of visibleSlots) {
      if (!effectiveRetainedModes.includes(mode)) {
        if (effectiveRetainedModes === retainedModes) {
          effectiveRetainedModes = [...retainedModes]
        }
        effectiveRetainedModes.push(mode)
      }
    }
    if (effectiveRetainedModes !== retainedModes) {
      setRetainedModes(effectiveRetainedModes)
    }
  }

  useEffect(() => {
    if (!retainMountedSlots || typeof window === 'undefined') return
    let cancelled = false
    let idleId: number | null = null
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    void warmIdleSidePanelSlots().then(() => {
      if (cancelled) return
      const mountWarmSlots = (): void => {
        if (cancelled) return
        setRetainedModes((prev) => {
          let next = prev
          for (const mode of IDLE_WARM_SLOT_MODES) {
            if (!next.includes(mode)) {
              if (next === prev) next = [...prev]
              next.push(mode)
            }
          }
          return next
        })
      }
      if (typeof win.requestIdleCallback === 'function') {
        idleId = win.requestIdleCallback(mountWarmSlots, { timeout: 900 })
      } else {
        mountWarmSlots()
      }
    })
    return () => {
      cancelled = true
      if (idleId !== null) win.cancelIdleCallback?.(idleId)
    }
  }, [retainMountedSlots])

  return retainMountedSlots ? effectiveRetainedModes : visibleSlots
}

export const WorkspaceSidePanel = memo(function WorkspaceSidePanel({
  width,
  slots,
  columns,
  maximized,
  singleVisibleMode = null,
  isResizing = false,
  translucentHome = false,
  retainMountedSlots = false,
  onCloseSlot,
  onClearJobs,
  onRefreshJobs,
  onToggleMaximized,
  renderSlot
}: WorkspaceSidePanelProps): React.JSX.Element {
  useUiLanguage()
  const selectedMode = maximized ?? singleVisibleMode
  const visibleSlots = useMemo(
    () => (selectedMode ? slots.filter((mode) => mode === selectedMode) : slots),
    [selectedMode, slots]
  )
  const visibleColumns = selectedMode ? undefined : columns
  const isMaximized = maximized !== null
  const columnCount = visibleSlots.length > 2 ? 2 : 1
  const rowCount = Math.min(2, visibleSlots.length)
  const hasVisibleSlots = visibleSlots.length > 0

  const renderedModes = useRetainedSidePanelModes(visibleSlots, retainMountedSlots)

  const registerSlotElement = useWorkspaceSidePanelFlip({
    visibleSlots,
    columnCount,
    maximized,
    width,
    isResizing
  })

  const rootStyle = useMemo(() => ({ width }), [width])
  const containerSx = sidePanelContainerSx({
    isMaximized,
    hasVisibleSlots,
    columnCount,
    rowCount,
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
      style={rootStyle}
      sx={containerSx}
    >
      {renderedModes.map((mode) => {
        const visibleIndex = visibleSlots.indexOf(mode)
        const isVisible = visibleIndex >= 0
        const placement = isVisible
          ? workspaceSidePanelSlotPlacement(visibleIndex, visibleSlots.length, visibleColumns)
          : HIDDEN_SLOT_PLACEMENT
        return (
          <WorkspaceSidePanelSlotCard
            key={mode}
            mode={mode}
            visible={isVisible}
            gridColumn={placement.gridColumn}
            gridRow={placement.gridRow}
            spansFullColumn={placement.spansFullColumn}
            maximized={isVisible && maximized === mode}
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
