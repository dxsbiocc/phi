import { navigationCopy } from '../../lib/navigationCopy'
import { useUiLanguage } from '../../lib/i18n'
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type MouseEvent,
  type PointerEvent,
  type RefObject
} from 'react'
import {
  closestCenter,
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent
} from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import {
  Box,
  Collapse,
  Divider,
  IconButton,
  Link,
  ListItemButton,
  Menu,
  MenuItem,
  Stack,
  Tooltip,
  Typography
} from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import { PhiIcons } from '../../icons'
import {
  mergeSessionRuntimeIfNeeded,
  orderSessionsForDisplay,
  sessionPinKey
} from '../../lib/sessionOrder'
import { usePinnedSessions } from '../../lib/usePinnedSessions'
import { useSidebarDragOutDelete } from '../../lib/useSidebarDragOutDelete'
import { triggerPoofAnnihilation } from '../../lib/annihilation/domSnapshotSampler'
import {
  plainSidebarRowSx,
  ROW_LABEL_FONT_SIZE,
  ROW_META_FONT_SIZE,
  SIDEBAR_AUTO_SCROLL_OPTIONS,
  sessionTitle
} from '../../lib/sessionSidebarShared'
import { useSessionBackgroundActivity } from '../../features/jobs/hooks/useBackgroundJobsData'
import { withSessionBackgroundActivity } from '../../features/jobs/lib/sessionBackgroundActivity'
import { registerProjectSessions } from '../../lib/projectSessionRefresh'
import { recordProjectRowRender } from '../../lib/rendererPerfDiagnostics'
import { EMPTY_DELETING_SESSIONS, useSessionStore } from '../../stores/sessionStore'
import type { Project, SessionRuntimeState, SessionSummary } from '../../types'
import {
  loadProjectSessionsCached,
  shouldPrefetchProjectSessions,
  subscribeProjectSessionEviction
} from './projectSessionLoading'
import { ProjectHoverCard } from './ProjectHoverCard'
import { projectRowMetaLabel } from './projectHoverDetails'
import { SessionRow } from './SessionRow'
import {
  SidebarDragOverlay,
  SidebarDragOverlayCard,
  SortableSessionRow
} from './SortableSidebarRows'

const EMPTY_PROJECT_SESSIONS: readonly SessionSummary[] = []

const AddCommentIcon = PhiIcons.action.addSession
const ExpandMoreIcon = PhiIcons.action.expand
const FolderIcon = PhiIcons.entity.folder
const ServerIcon = PhiIcons.settings.remoteExecution
const MoreHorizIcon = PhiIcons.action.more
const DeleteIcon = PhiIcons.action.delete
const RefreshIcon = PhiIcons.action.refresh

const PROJECT_TOOLTIP_SLOT_PROPS = {
  tooltip: {
    sx: {
      maxWidth: 'min(360px, calc(100vw - 32px))',
      px: 1.5,
      py: 1.25,
      bgcolor: 'background.paper',
      color: 'text.primary',
      border: 1,
      borderColor: 'divider',
      boxShadow: (theme: Theme) => theme.customShadows?.dropdown ?? theme.shadows[4]
    }
  }
} as const

const PROJECT_MENU_SLOT_PROPS = {
  paper: {
    elevation: 0,
    sx: {
      minWidth: 160,
      borderRadius: 1.5,
      boxShadow: (theme: Theme) => theme.customShadows.dropdown
    }
  }
} as const

const projectMenuItemSx = {
  minHeight: 36,
  mx: 0.5,
  my: 0.25,
  px: 1.5,
  py: 1,
  gap: 1.5,
  borderRadius: 1,
  fontSize: ROW_LABEL_FONT_SIZE,
  fontWeight: 500
} as const

const PROJECT_DELETE_MENU_ITEM_SX: SxProps<Theme> = {
  ...projectMenuItemSx,
  color: 'error.main',
  '& svg': { flexShrink: 0, color: 'error.main' },
  '&:hover': { bgcolor: (theme: Theme) => alpha(theme.palette.error.main, 0.08) }
}

function buildProjectRowButtonSx(projectContextOpen: boolean): SxProps<Theme> {
  return {
    ...plainSidebarRowSx,
    WebkitAppRegion: 'no-drag',
    // Cancel the global MuiListItemButton left/right margin (theme.ts) so this
    // top-level row's icon lines up flush with the "项目" header above it —
    // only nested SessionRows (indent prop) are meant to sit further in.
    marginLeft: 0,
    marginRight: 0,
    border: 1,
    borderColor: projectContextOpen
      ? (theme: Theme) =>
          alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.45 : 0.34)
      : 'transparent',
    backgroundColor: projectContextOpen
      ? (theme: Theme) =>
          `${alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.16 : 0.08)} !important`
      : 'transparent !important',
    boxShadow: projectContextOpen
      ? (theme: Theme) => theme.customShadows?.listItem ?? theme.shadows[2]
      : 'none',
    borderRadius: 1.25,
    minHeight: 40,
    px: 1,
    py: 0.25,
    transition: 'background-color 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease',
    // plainSidebarRowSx forces a transparent resting background, so the
    // lift only reads once hover paints the surface.
    '&:hover, &.Mui-focusVisible, &:has(.project-actions :focus-visible)': {
      backgroundColor: (theme: Theme) =>
        `${alpha(
          theme.palette.primary.main,
          theme.palette.mode === 'dark'
            ? projectContextOpen
              ? 0.2
              : 0.14
            : projectContextOpen
              ? 0.11
              : 0.065
        )} !important`,
      borderColor: (theme: Theme) =>
        alpha(
          theme.palette.primary.main,
          projectContextOpen ? (theme.palette.mode === 'dark' ? 0.5 : 0.38) : 0.32
        ),
      boxShadow: (theme: Theme) => theme.customShadows?.listItem ?? theme.shadows[2]
    },
    '&.Mui-focusVisible': {
      outline: '2px solid',
      outlineColor: 'primary.main',
      outlineOffset: 1
    },
    '&:hover .project-actions': {
      opacity: 1,
      pointerEvents: 'auto'
    },
    '&:hover .project-row-meta': {
      opacity: 0
    },
    '&:hover .project-toggle-icon, &.Mui-focusVisible .project-toggle-icon, &[data-phi-project-target="true"] .project-toggle-icon':
      { opacity: 1 }
  }
}

const PROJECT_ROW_BUTTON_IDLE_SX = buildProjectRowButtonSx(false)
const PROJECT_ROW_BUTTON_ACTIVE_SX = buildProjectRowButtonSx(true)

const PROJECT_LEADING_ICON_SX = { mr: 1, flexShrink: 0, color: 'text.secondary' } as const
const PROJECT_TITLE_WRAP_SX = {
  display: 'inline-flex',
  minWidth: 0,
  flex: 1,
  alignItems: 'center',
  gap: 0.5
} as const
const PROJECT_TITLE_IDLE_SX = { minWidth: 0, fontSize: ROW_LABEL_FONT_SIZE } as const
const PROJECT_TITLE_ACTIVE_SX = {
  minWidth: 0,
  fontSize: ROW_LABEL_FONT_SIZE,
  fontWeight: 600
} as const
const PROJECT_TOGGLE_ICON_BASE_SX = {
  flexShrink: 0,
  fontSize: '1rem',
  color: 'text.secondary',
  transition: 'opacity 0.15s ease, transform 0.15s ease'
} as const
const PROJECT_TRAILING_WIDE_SX = {
  position: 'relative',
  width: 104,
  height: 32,
  minWidth: 0,
  flexShrink: 0
} as const
const PROJECT_TRAILING_COMPACT_SX = {
  position: 'relative',
  width: 68,
  height: 32,
  minWidth: 0,
  flexShrink: 0
} as const

const PROJECT_META_BASE_SX = {
  position: 'absolute',
  inset: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  textAlign: 'right',
  minWidth: 0,
  fontSize: ROW_META_FONT_SIZE,
  transition: 'opacity 0.15s ease'
} as const
const PROJECT_META_CLEAN_VISIBLE_SX = {
  ...PROJECT_META_BASE_SX,
  color: 'text.secondary',
  opacity: 1
} as const
const PROJECT_META_CLEAN_HIDDEN_SX = {
  ...PROJECT_META_BASE_SX,
  color: 'text.secondary',
  opacity: 0
} as const
const PROJECT_META_DIRTY_VISIBLE_SX = {
  ...PROJECT_META_BASE_SX,
  color: 'warning.main',
  opacity: 1
} as const
const PROJECT_META_DIRTY_HIDDEN_SX = {
  ...PROJECT_META_BASE_SX,
  color: 'warning.main',
  opacity: 0
} as const

const PROJECT_ACTIONS_HIDDEN_SX = {
  position: 'absolute',
  inset: 0,
  alignItems: 'center',
  justifyContent: 'flex-end',
  opacity: 0,
  pointerEvents: 'none',
  transition: 'opacity 0.15s ease'
} as const
const PROJECT_ACTIONS_VISIBLE_SX = {
  position: 'absolute',
  inset: 0,
  alignItems: 'center',
  justifyContent: 'flex-end',
  opacity: 1,
  pointerEvents: 'auto',
  transition: 'opacity 0.15s ease'
} as const

const PROJECT_ACTION_BTN_SX = { width: 32, height: 32, p: 0.5 } as const
const PROJECT_MORE_BTN_ACTIVE_SX: SxProps<Theme> = {
  width: 32,
  height: 32,
  p: 0.5,
  color: 'primary.main',
  bgcolor: (theme: Theme) =>
    alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.2 : 0.12)
}

function stopPointerDownPropagation(event: PointerEvent<HTMLElement>): void {
  event.stopPropagation()
}

function useProjectRowUiState({
  onToggleExpanded,
  onStartChat,
  onRefreshGitStatus,
  onDeleteProject
}: {
  onToggleExpanded: () => void
  onStartChat: () => void
  onRefreshGitStatus?: () => void | Promise<void>
  onDeleteProject: () => void
}): {
  menuAnchor: HTMLElement | null
  hoverDetailsOpen: boolean
  retryNonce: number
  handleRowClick: () => void
  handleTooltipOpen: () => void
  handleTooltipClose: () => void
  handleMoreClick: (event: MouseEvent<HTMLButtonElement>) => void
  handleNewChatClick: (event: MouseEvent<HTMLButtonElement>) => void
  closeProjectMenu: () => void
  handleRefreshGitClick: () => void
  handleDeleteProjectClick: () => void
  handleRetryLoad: () => void
} {
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
  const [hoverDetailsOpen, setHoverDetailsOpen] = useState(false)
  const [retryNonce, setRetryNonce] = useState(0)

  const handleRowClick = useCallback((): void => {
    setHoverDetailsOpen(false)
    onToggleExpanded()
  }, [onToggleExpanded])

  const handleTooltipOpen = useCallback((): void => {
    setHoverDetailsOpen(true)
  }, [])

  const handleTooltipClose = useCallback((): void => {
    setHoverDetailsOpen(false)
  }, [])

  const handleMoreClick = useCallback((event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation()
    setHoverDetailsOpen(false)
    setMenuAnchor(event.currentTarget)
  }, [])

  const handleNewChatClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>): void => {
      event.stopPropagation()
      setHoverDetailsOpen(false)
      onStartChat()
    },
    [onStartChat]
  )

  const closeProjectMenu = useCallback((): void => {
    setMenuAnchor(null)
  }, [])

  const handleRefreshGitClick = useCallback((): void => {
    setMenuAnchor(null)
    void onRefreshGitStatus?.()
  }, [onRefreshGitStatus])

  const handleDeleteProjectClick = useCallback((): void => {
    setMenuAnchor(null)
    onDeleteProject()
  }, [onDeleteProject])

  const handleRetryLoad = useCallback((): void => {
    setRetryNonce((value) => value + 1)
  }, [])

  return {
    menuAnchor,
    hoverDetailsOpen,
    retryNonce,
    handleRowClick,
    handleTooltipOpen,
    handleTooltipClose,
    handleMoreClick,
    handleNewChatClick,
    closeProjectMenu,
    handleRefreshGitClick,
    handleDeleteProjectClick,
    handleRetryLoad
  }
}

type ProjectRowProps = {
  project: Project
  expanded: boolean
  isContextTarget?: boolean
  deleteTargetSessionPath?: string | null
  refreshKey?: number
  searchSessions?: SessionSummary[]
  onToggleExpanded: () => void
  activeSessionPath: string | null
  onStartChat: () => void
  onSelectSession: (path: string, projectId: string) => void
  onRenameSession: (path: string, name: string) => void | Promise<void>
  onDeleteSession: (session: SessionSummary, projectId: string) => void
  onExportSession: (session: SessionSummary) => void
  onDeleteProject: () => void
  onRefreshGitStatus?: () => void | Promise<void>
  onFetchSessions: (workingDirectory: string, projectId?: string) => Promise<SessionSummary[]>
  getSessionRuntimeState?: (
    path: string,
    cwd: string,
    phiSessionId?: string | null
  ) => SessionRuntimeState | null
  dragHandleProps?: HTMLAttributes<HTMLElement>
  sidebarBoundsRef?: RefObject<HTMLElement | null>
  suppressHover?: boolean
}

function projectRowPropsMatch(left: ProjectRowProps, right: ProjectRowProps): boolean {
  return (
    left.project === right.project &&
    left.expanded === right.expanded &&
    left.isContextTarget === right.isContextTarget &&
    (!left.expanded || left.deleteTargetSessionPath === right.deleteTargetSessionPath) &&
    (!left.expanded || left.activeSessionPath === right.activeSessionPath) &&
    left.refreshKey === right.refreshKey &&
    left.searchSessions === right.searchSessions &&
    left.onToggleExpanded === right.onToggleExpanded &&
    left.onStartChat === right.onStartChat &&
    left.onDeleteProject === right.onDeleteProject &&
    left.onRefreshGitStatus === right.onRefreshGitStatus &&
    left.onDeleteSession === right.onDeleteSession &&
    left.onSelectSession === right.onSelectSession &&
    left.onRenameSession === right.onRenameSession &&
    left.onExportSession === right.onExportSession &&
    left.onFetchSessions === right.onFetchSessions &&
    left.getSessionRuntimeState === right.getSessionRuntimeState &&
    left.dragHandleProps === right.dragHandleProps &&
    left.sidebarBoundsRef === right.sidebarBoundsRef &&
    left.suppressHover === right.suppressHover
  )
}

type ProjectSessionListProps = {
  project: Project
  expanded: boolean
  sessionsReady: boolean
  loadFailed: boolean
  rawProjectSessions: readonly SessionSummary[]
  deletingSessionsByPath: ReadonlyMap<string, 'local' | 'remote'>
  effectiveRefreshKey: number
  searchSessions?: SessionSummary[]
  activeSessionPath: string | null
  deleteTargetSessionPath: string | null
  boundsRef: RefObject<HTMLElement | null>
  onSelectSession: (path: string, projectId: string) => void
  onRenameSession: (path: string, name: string) => void | Promise<void>
  onDeleteSession: (session: SessionSummary, projectId: string) => void
  onExportSession: (session: SessionSummary) => void
  getSessionRuntimeState?: (
    path: string,
    cwd: string,
    phiSessionId?: string | null
  ) => SessionRuntimeState | null
  onRetryLoad: () => void
}

// Mounted strictly inside <Collapse in={expanded} unmountOnExit> so collapsed
// projects pay zero hook/sorting/subscription cost while keeping the real
// session rows intact throughout the collapse exit transition (avoiding a
// transient "No conversations yet" flash on frame 0 of collapsing).
export function ProjectSessionList({
  project,
  expanded,
  sessionsReady,
  loadFailed,
  rawProjectSessions,
  deletingSessionsByPath,
  effectiveRefreshKey,
  searchSessions,
  activeSessionPath,
  deleteTargetSessionPath,
  boundsRef,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onExportSession,
  getSessionRuntimeState,
  onRetryLoad
}: ProjectSessionListProps): React.JSX.Element {
  const pinnedDragOutDelete = useSidebarDragOutDelete(boundsRef)
  const sessionBackgroundActivity = useSessionBackgroundActivity(true)
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }))
  const orderedSessions = useMemo(() => {
    void effectiveRefreshKey
    const sourceSessions =
      deletingSessionsByPath.size === 0
        ? rawProjectSessions
        : rawProjectSessions.filter(
            (session) => deletingSessionsByPath.get(session.path) !== 'local'
          )
    if (sourceSessions.length === 0) return EMPTY_PROJECT_SESSIONS as SessionSummary[]
    return orderSessionsForDisplay(
      sourceSessions.map((session) =>
        withSessionBackgroundActivity(
          mergeSessionRuntimeIfNeeded(
            session,
            getSessionRuntimeState?.(session.path, project.workingDirectory, session.phiSessionId)
          ),
          sessionBackgroundActivity
        )
      )
    )
  }, [
    deletingSessionsByPath,
    effectiveRefreshKey,
    getSessionRuntimeState,
    project.workingDirectory,
    rawProjectSessions,
    sessionBackgroundActivity
  ])
  const { pinnedSessions, unpinnedSessions, togglePinSession, reorderPinnedSessions } =
    usePinnedSessions(`project:${project.id}`, orderedSessions, {
      allowPrune:
        expanded &&
        sessionsReady &&
        !loadFailed &&
        searchSessions === undefined &&
        deletingSessionsByPath.size === 0
    })
  const sessionRowActionsByPath = useMemo(() => {
    const map = new Map<
      string,
      {
        onSelect: () => void
        onRename: (name: string) => void | Promise<void>
        onDelete: () => void
        onExport: () => void
        onTogglePin: () => void
      }
    >()
    for (const session of orderedSessions) {
      map.set(session.path, {
        onSelect: () => onSelectSession(session.path, project.id),
        onRename: (name) => onRenameSession(session.path, name),
        onDelete: () => onDeleteSession(session, project.id),
        onExport: () => onExportSession(session),
        onTogglePin: () => togglePinSession(session)
      })
    }
    return map
  }, [
    onDeleteSession,
    onExportSession,
    onRenameSession,
    onSelectSession,
    orderedSessions,
    project.id,
    togglePinSession
  ])
  const pinnedSessionIds = useMemo(
    () => pinnedSessions.map((session) => sessionPinKey(session)),
    [pinnedSessions]
  )
  const canDragPinnedSessions = searchSessions === undefined && pinnedSessions.length > 0
  const isPinnedDragging = pinnedDragOutDelete.activeDragId !== null
  const activeDraggedSession = pinnedDragOutDelete.activeDragId
    ? (pinnedSessions.find(
        (session) => sessionPinKey(session) === pinnedDragOutDelete.activeDragId
      ) ?? null)
    : null
  const handlePinnedSessionDragEnd = useCallback(
    (event: DragEndEvent): void => {
      const { outside: droppedOutside, point } = pinnedDragOutDelete.consumeDragEndOutsidePoint()
      if (droppedOutside) {
        const targetSession = pinnedSessions.find(
          (session) => sessionPinKey(session) === String(event.active.id)
        )
        if (targetSession) {
          triggerPoofAnnihilation(point)
          onDeleteSession(targetSession, project.id)
        }
        return
      }
      const { active, over } = event
      if (!over || active.id === over.id) return
      reorderPinnedSessions(String(active.id), String(over.id))
    },
    [onDeleteSession, pinnedDragOutDelete, pinnedSessions, project.id, reorderPinnedSessions]
  )

  return (
    <Box sx={{ pt: 0.75, pointerEvents: isPinnedDragging ? 'none' : undefined }}>
      {!sessionsReady && (
        <Typography
          variant="body2"
          color="text.secondary"
          sx={{ pl: 4, pr: 1, py: 0.75, fontSize: ROW_META_FONT_SIZE }}
        >
          {navigationCopy.loadingConversations}
        </Typography>
      )}
      {sessionsReady && (pinnedSessions.length > 0 || unpinnedSessions.length > 0) && (
        <>
          {pinnedSessions.length > 0 &&
            (canDragPinnedSessions ? (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                autoScroll={SIDEBAR_AUTO_SCROLL_OPTIONS}
                onDragStart={pinnedDragOutDelete.handleDragStart}
                onDragEnd={handlePinnedSessionDragEnd}
                onDragCancel={pinnedDragOutDelete.handleDragCancel}
              >
                <SortableContext items={pinnedSessionIds} strategy={verticalListSortingStrategy}>
                  {pinnedSessions.map((session) => {
                    const isDeleting = deletingSessionsByPath.get(session.path) === 'remote'
                    const rowActions = sessionRowActionsByPath.get(session.path)!
                    return (
                      <SortableSessionRow
                        key={session.path}
                        sortId={sessionPinKey(session)}
                        dragDisabled={isDeleting}
                        deleteArmed={pinnedDragOutDelete.dragDeleteId === sessionPinKey(session)}
                        session={session}
                        isActive={session.path === activeSessionPath}
                        isContextTarget={deleteTargetSessionPath === session.path}
                        isDeleting={isDeleting}
                        isPinned
                        indent
                        onSelect={rowActions.onSelect}
                        onRename={rowActions.onRename}
                        onDelete={rowActions.onDelete}
                        onExport={rowActions.onExport}
                        onTogglePin={rowActions.onTogglePin}
                      />
                    )
                  })}
                </SortableContext>
                <SidebarDragOverlay>
                  {activeDraggedSession ? (
                    <SidebarDragOverlayCard
                      kind="session"
                      label={sessionTitle(activeDraggedSession)}
                      deleteArmed={
                        pinnedDragOutDelete.dragDeleteId === sessionPinKey(activeDraggedSession)
                      }
                    />
                  ) : null}
                </SidebarDragOverlay>
              </DndContext>
            ) : (
              pinnedSessions.map((session) => {
                const rowActions = sessionRowActionsByPath.get(session.path)!
                return (
                  <SessionRow
                    key={session.path}
                    session={session}
                    isActive={session.path === activeSessionPath}
                    isContextTarget={deleteTargetSessionPath === session.path}
                    isDeleting={deletingSessionsByPath.get(session.path) === 'remote'}
                    isPinned
                    indent
                    onSelect={rowActions.onSelect}
                    onRename={rowActions.onRename}
                    onDelete={rowActions.onDelete}
                    onExport={rowActions.onExport}
                    onTogglePin={rowActions.onTogglePin}
                  />
                )
              })
            ))}
          {pinnedSessions.length > 0 && unpinnedSessions.length > 0 && (
            <Divider sx={{ ml: 3, mr: 1, my: 0.5, opacity: 0.6 }} />
          )}
          {unpinnedSessions.map((session) => {
            const rowActions = sessionRowActionsByPath.get(session.path)!
            return (
              <SessionRow
                key={session.path}
                session={session}
                isActive={session.path === activeSessionPath}
                isContextTarget={deleteTargetSessionPath === session.path}
                isDeleting={deletingSessionsByPath.get(session.path) === 'remote'}
                indent
                onSelect={rowActions.onSelect}
                onRename={rowActions.onRename}
                onDelete={rowActions.onDelete}
                onExport={rowActions.onExport}
                onTogglePin={rowActions.onTogglePin}
              />
            )
          })}
        </>
      )}
      {sessionsReady && loadFailed && searchSessions === undefined && (
        <Typography
          variant="body2"
          color="error"
          sx={{ pl: 4, pr: 1, py: 0.75, fontSize: ROW_META_FONT_SIZE }}
        >
          {navigationCopy.conversationsLoadFailed}{' '}
          <Link
            component="button"
            type="button"
            underline="hover"
            onClick={onRetryLoad}
            sx={{ fontSize: 'inherit', verticalAlign: 'baseline' }}
          >
            {navigationCopy.retryLoadConversations}
          </Link>
        </Typography>
      )}
      {sessionsReady &&
        !(loadFailed && searchSessions === undefined) &&
        orderedSessions.length === 0 && (
          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ pl: 4, pr: 1, py: 0.75, fontSize: ROW_META_FONT_SIZE }}
          >
            {navigationCopy.noConversationsYet}
          </Typography>
        )}
    </Box>
  )
}

function ProjectRowImpl({
  project,
  expanded,
  isContextTarget = false,
  deleteTargetSessionPath = null,
  refreshKey = 0,
  searchSessions,
  onToggleExpanded,
  activeSessionPath,
  onStartChat,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onExportSession,
  onDeleteProject,
  onRefreshGitStatus,
  onFetchSessions,
  getSessionRuntimeState,
  dragHandleProps,
  sidebarBoundsRef,
  suppressHover = false
}: ProjectRowProps): React.JSX.Element {
  recordProjectRowRender()
  useUiLanguage()
  const fallbackBoundsRef = useRef<HTMLDivElement | null>(null)
  const storeRefreshKey = useSessionStore(
    (state) =>
      state.projectSessionRefreshKey + (state.projectSessionRefreshVersions[project.id] ?? 0)
  )
  const effectiveRefreshKey = refreshKey + storeRefreshKey
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null)
  const knownSessions = searchSessions ?? sessions ?? EMPTY_PROJECT_SESSIONS
  const deletingSessionsByPath = useSessionStore((state) => {
    if (state.deletingSessionsByPath.size === 0) return EMPTY_DELETING_SESSIONS
    for (let i = 0; i < knownSessions.length; i += 1) {
      if (state.deletingSessionsByPath.has(knownSessions[i].path)) {
        return state.deletingSessionsByPath
      }
    }
    return EMPTY_DELETING_SESSIONS
  })
  // A failed read is not an empty project; keep it distinct so it can be retried.
  const [loadFailed, setLoadFailed] = useState(false)
  const ui = useProjectRowUiState({
    onToggleExpanded,
    onStartChat,
    onRefreshGitStatus,
    onDeleteProject
  })
  const isRemote = project.location?.kind === 'ssh'
  const rowMetaLabel = projectRowMetaLabel(project)
  const sessionsReady = searchSessions !== undefined || sessions !== null
  const rawProjectSessions = searchSessions ?? sessions ?? EMPTY_PROJECT_SESSIONS
  const projectSessionCount = useMemo(() => {
    if (deletingSessionsByPath.size === 0) return rawProjectSessions.length
    let count = 0
    for (let i = 0; i < rawProjectSessions.length; i += 1) {
      if (deletingSessionsByPath.get(rawProjectSessions[i].path) !== 'local') count += 1
    }
    return count
  }, [deletingSessionsByPath, rawProjectSessions])

  useEffect(() => {
    if (!shouldPrefetchProjectSessions(expanded, searchSessions !== undefined)) return
    let cancelled = false
    void loadProjectSessionsCached(project.id, effectiveRefreshKey, () =>
      onFetchSessions(project.workingDirectory, project.id)
    ).then(
      (nextSessions) => {
        if (cancelled) return
        registerProjectSessions(project.id, nextSessions)
        setLoadFailed(false)
        setSessions(nextSessions)
      },
      () => {
        if (cancelled) return
        setLoadFailed(true)
        setSessions([])
      }
    )
    return () => {
      cancelled = true
    }
  }, [
    effectiveRefreshKey,
    expanded,
    onFetchSessions,
    project.id,
    project.workingDirectory,
    ui.retryNonce,
    searchSessions
  ])

  useEffect(
    () =>
      subscribeProjectSessionEviction(project.id, (removedPath) => {
        setSessions((previous) => {
          if (!previous) return previous
          const next = previous.filter((session) => session.path !== removedPath)
          return next.length === previous.length ? previous : next
        })
      }),
    [project.id]
  )

  const projectContextOpen = ui.menuAnchor !== null || isContextTarget
  const metaSx = project.gitStatus?.dirty
    ? projectContextOpen
      ? PROJECT_META_DIRTY_HIDDEN_SX
      : PROJECT_META_DIRTY_VISIBLE_SX
    : projectContextOpen
      ? PROJECT_META_CLEAN_HIDDEN_SX
      : PROJECT_META_CLEAN_VISIBLE_SX

  return (
    <Box ref={fallbackBoundsRef}>
      <Box data-phi-animated-row="true">
        <Tooltip
          describeChild
          open={
            ui.hoverDetailsOpen && ui.menuAnchor === null && !projectContextOpen && !suppressHover
          }
          onOpen={ui.handleTooltipOpen}
          onClose={ui.handleTooltipClose}
          placement="right"
          enterDelay={450}
          enterNextDelay={250}
          disableTouchListener
          title={
            ui.menuAnchor === null && !projectContextOpen ? (
              <ProjectHoverCard
                project={project}
                sessionsReady={sessionsReady}
                sessionCount={projectSessionCount}
              />
            ) : (
              ''
            )
          }
          slotProps={PROJECT_TOOLTIP_SLOT_PROPS}
        >
          <ListItemButton
            {...dragHandleProps}
            data-phi-project-row="true"
            data-phi-project-target={projectContextOpen ? 'true' : undefined}
            data-phi-project-id={project.id}
            aria-expanded={expanded}
            onClick={ui.handleRowClick}
            sx={projectContextOpen ? PROJECT_ROW_BUTTON_ACTIVE_SX : PROJECT_ROW_BUTTON_IDLE_SX}
          >
            {isRemote ? (
              <ServerIcon fontSize="small" sx={PROJECT_LEADING_ICON_SX} />
            ) : (
              <FolderIcon fontSize="small" sx={PROJECT_LEADING_ICON_SX} />
            )}
            <Box sx={PROJECT_TITLE_WRAP_SX}>
              <Typography
                component="span"
                noWrap
                sx={projectContextOpen ? PROJECT_TITLE_ACTIVE_SX : PROJECT_TITLE_IDLE_SX}
              >
                {project.name}
              </Typography>
              <ExpandMoreIcon
                className="project-toggle-icon"
                sx={PROJECT_TOGGLE_ICON_BASE_SX}
                style={{
                  opacity: expanded ? 1 : 0,
                  transform: expanded ? 'rotate(0deg)' : 'rotate(-90deg)'
                }}
              />
            </Box>
            <Box sx={rowMetaLabel ? PROJECT_TRAILING_WIDE_SX : PROJECT_TRAILING_COMPACT_SX}>
              {rowMetaLabel ? (
                <Typography
                  component="span"
                  className="project-row-meta"
                  noWrap
                  title={rowMetaLabel}
                  sx={metaSx}
                >
                  {rowMetaLabel}
                </Typography>
              ) : null}
              <Stack
                direction="row"
                className="project-actions"
                spacing={0.25}
                sx={projectContextOpen ? PROJECT_ACTIONS_VISIBLE_SX : PROJECT_ACTIONS_HIDDEN_SX}
              >
                <Tooltip title={navigationCopy.more} disableFocusListener>
                  <IconButton
                    size="small"
                    aria-label={navigationCopy.moreProjectActions}
                    aria-haspopup="menu"
                    aria-expanded={ui.menuAnchor !== null}
                    sx={projectContextOpen ? PROJECT_MORE_BTN_ACTIVE_SX : PROJECT_ACTION_BTN_SX}
                    onPointerDown={stopPointerDownPropagation}
                    onClick={ui.handleMoreClick}
                  >
                    <MoreHorizIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
                <Tooltip title={navigationCopy.newConversation} disableFocusListener>
                  <span>
                    <IconButton
                      size="small"
                      data-testid="gui-e2e-new-project-session"
                      aria-label={navigationCopy.newProjectConversation}
                      sx={PROJECT_ACTION_BTN_SX}
                      onPointerDown={stopPointerDownPropagation}
                      onClick={ui.handleNewChatClick}
                    >
                      <AddCommentIcon fontSize="small" />
                    </IconButton>
                  </span>
                </Tooltip>
              </Stack>
            </Box>
          </ListItemButton>
        </Tooltip>
      </Box>

      {ui.menuAnchor !== null ? (
        <Menu
          anchorEl={ui.menuAnchor}
          open
          onClose={ui.closeProjectMenu}
          slotProps={PROJECT_MENU_SLOT_PROPS}
        >
          {!isRemote && onRefreshGitStatus ? (
            <MenuItem sx={projectMenuItemSx} onClick={ui.handleRefreshGitClick}>
              <RefreshIcon aria-hidden fontSize="small" />
              {navigationCopy.refreshGitStatus}
            </MenuItem>
          ) : null}
          <MenuItem sx={PROJECT_DELETE_MENU_ITEM_SX} onClick={ui.handleDeleteProjectClick}>
            <DeleteIcon aria-hidden fontSize="small" />
            {navigationCopy.deleteProject}
          </MenuItem>
        </Menu>
      ) : null}

      {/* A small gap keeps the first session's fill from touching the project row. */}
      <Collapse in={expanded} unmountOnExit>
        <ProjectSessionList
          project={project}
          expanded={expanded}
          sessionsReady={sessionsReady}
          loadFailed={loadFailed}
          rawProjectSessions={rawProjectSessions}
          deletingSessionsByPath={deletingSessionsByPath}
          effectiveRefreshKey={effectiveRefreshKey}
          searchSessions={searchSessions}
          activeSessionPath={activeSessionPath}
          deleteTargetSessionPath={deleteTargetSessionPath}
          boundsRef={sidebarBoundsRef ?? fallbackBoundsRef}
          onSelectSession={onSelectSession}
          onRenameSession={onRenameSession}
          onDeleteSession={onDeleteSession}
          onExportSession={onExportSession}
          getSessionRuntimeState={getSessionRuntimeState}
          onRetryLoad={ui.handleRetryLoad}
        />
      </Collapse>
    </Box>
  )
}

// Memoized against projectRowPropsMatch so unrelated stream ticks skip row + DnD setup.
export const ProjectRow = memo(ProjectRowImpl, projectRowPropsMatch)
