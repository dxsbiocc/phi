import { navigationCopy } from '../lib/navigationCopy'
import { useUiLanguage } from '../lib/i18n'
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction
} from 'react'
import {
  closestCenter,
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent
} from '@dnd-kit/core'
import { arrayMove, SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { Box, Button, Divider, List, Stack } from '@mui/material'
import { PhiIcons } from '../icons'
import { resolveProjectExpandedIds, type ProjectExpansionOverrides } from '../lib/projectSidebar'
import type { ProjectSidebarScrollTarget } from '../lib/app-shell/useWorkspaceSidebar'
import { ProjectRow } from './session-sidebar/ProjectRow'
import { SessionDeleteDialogs } from './session-sidebar/SessionDeleteDialogs'
import { SessionRow } from './session-sidebar/SessionRow'
import {
  SidebarDragOverlay,
  SidebarDragOverlayCard,
  SortableProjectRow,
  SortableSessionRow
} from './session-sidebar/SortableSidebarRows'
import {
  ROW_LABEL_FONT_SIZE,
  SIDEBAR_AUTO_SCROLL_OPTIONS,
  sessionTitle
} from '../lib/sessionSidebarShared'
import {
  mergeSessionRuntimeIfNeeded,
  orderSessionsForDisplay,
  sessionPinKey
} from '../lib/sessionOrder'
import { usePinnedSessions } from '../lib/usePinnedSessions'
import { useSidebarDragOutDelete } from '../lib/useSidebarDragOutDelete'
import {
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  useAnimatedList
} from '../lib/useAnimatedList'
import {
  triggerElementAnnihilation,
  triggerPoofAnnihilation
} from '../lib/annihilation/domSnapshotSampler'
import {
  createTrustedDialogRequestCoordinator,
  type TrustedOverlayRequest
} from '../lib/trustedOverlayRequests'
import { preloadNewProjectDialog } from '../lib/app-shell/sidePanelPreload'
import { useSessionBackgroundActivity } from '../features/jobs/hooks/useBackgroundJobsData'
import { withSessionBackgroundActivity } from '../features/jobs/lib/sessionBackgroundActivity'
import { EMPTY_DELETING_SESSIONS, useSessionStore } from '../stores/sessionStore'
import type { Project, SessionRuntimeState, SessionSummary } from '../types'

const AddIcon = PhiIcons.action.add
const AddCommentIcon = PhiIcons.action.addSession
const CONTENT_TOP_GAP = 1
const SESSION_DELETE_OVERLAY_KEY = 'session-delete'
const PROJECT_DELETE_OVERLAY_KEY = 'project-delete'
const CONVERSATION_PIN_SCOPE = 'conversation'

// macOS's traffic-light window controls float over the top-left of the window
// (see the frameless BrowserWindow setup in main/index.ts) — reserve room so
// nothing sits under them, and make this strip draggable.
const isMac = typeof window !== 'undefined' && window.platform === 'darwin'

type SessionSidebarProps = {
  mode: 'conversations' | 'projects'
  requestTrustedOverlay?: TrustedOverlayRequest
  cancelTrustedOverlay?: (key: string) => void
  sessions: SessionSummary[]
  activeSessionPath: string | null
  activeCwd: string
  activeProjectId?: string | null
  projects: Project[]
  projectSessionRefreshKey?: number
  projectExpansionOverrides?: ProjectExpansionOverrides
  onChangeProjectExpansionOverrides?: Dispatch<SetStateAction<ProjectExpansionOverrides>>
  scrollToProjectTarget?: ProjectSidebarScrollTarget | null
  onProjectScrolled?: (nonce: number) => void
  onNewChat: () => void | Promise<void>
  onNewProject: () => void
  onSelectSession: (path: string) => void | Promise<void>
  onRenameSession: (path: string, name: string) => void | Promise<void>
  onDeleteSession: (path: string, confirmed: true) => void | Promise<void>
  onExportSession: (session: SessionSummary) => void
  onStartProjectChat: (project: Project) => void | Promise<void>
  onDeleteProject: (project: Project) => void | Promise<void>
  onReorderProjects?: (orderedIds: string[]) => void | Promise<void>
  onRefreshProjects?: () => void | Promise<void>
  onFetchProjectSessions: (
    workingDirectory: string,
    projectId?: string
  ) => Promise<SessionSummary[]>
  getSessionRuntimeState?: (
    path: string,
    cwd: string,
    phiSessionId?: string | null
  ) => SessionRuntimeState | null
}

const EMPTY_SESSIONS: SessionSummary[] = []

function findElementByDataset(
  container: HTMLElement | null,
  selector: string,
  key: string,
  value: string
): HTMLElement | null {
  if (!container) return null
  for (const el of container.querySelectorAll<HTMLElement>(selector)) {
    if (el.dataset[key] === value) return el
  }
  return null
}

function SessionSidebarImpl({
  mode,
  requestTrustedOverlay,
  cancelTrustedOverlay,
  sessions,
  activeSessionPath,
  activeCwd,
  activeProjectId = null,
  projects,
  projectSessionRefreshKey = 0,
  projectExpansionOverrides: controlledProjectExpansionOverrides,
  onChangeProjectExpansionOverrides,
  scrollToProjectTarget = null,
  onProjectScrolled,
  onNewChat,
  onNewProject,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onExportSession,
  onStartProjectChat,
  onDeleteProject,
  onReorderProjects,
  onRefreshProjects,
  onFetchProjectSessions,
  getSessionRuntimeState
}: SessionSidebarProps): React.JSX.Element {
  useUiLanguage()
  const sessionBackgroundActivity = useSessionBackgroundActivity(mode === 'conversations')
  const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null)
  const [deleteProjectTarget, setDeleteProjectTarget] = useState<Project | null>(null)
  const trustedDialogs = useMemo(
    () =>
      createTrustedDialogRequestCoordinator({
        request: requestTrustedOverlay,
        cancel: cancelTrustedOverlay
      }),
    [cancelTrustedOverlay, requestTrustedOverlay]
  )
  const [uncontrolledProjectExpansionOverrides, setUncontrolledProjectExpansionOverrides] =
    useState<ProjectExpansionOverrides>({})
  const projectExpansionOverrides =
    controlledProjectExpansionOverrides ?? uncontrolledProjectExpansionOverrides
  const setProjectExpansionOverrides =
    onChangeProjectExpansionOverrides ?? setUncontrolledProjectExpansionOverrides
  const listRef = useRef<HTMLUListElement | null>(null)
  const listTrackRef = useRef<HTMLDivElement | null>(null)
  const expandedProjectIds = useMemo(
    () =>
      resolveProjectExpandedIds(
        projectExpansionOverrides,
        mode,
        projects,
        activeCwd,
        activeProjectId
      ),
    [activeCwd, activeProjectId, mode, projectExpansionOverrides, projects]
  )
  const hasDeletingSessions = useSessionStore((state) => state.deletingSessionsByPath.size > 0)
  const deletingSessionsByPath = useSessionStore((state) => {
    if (mode !== 'conversations' || state.deletingSessionsByPath.size === 0) {
      return EMPTY_DELETING_SESSIONS
    }
    for (const deletionMode of state.deletingSessionsByPath.values()) {
      if (deletionMode === 'remote') return state.deletingSessionsByPath
    }
    return EMPTY_DELETING_SESSIONS
  })
  const orderedSessions = useMemo(
    () =>
      mode !== 'conversations'
        ? EMPTY_SESSIONS
        : orderSessionsForDisplay(
            sessions.map((session) =>
              withSessionBackgroundActivity(
                mergeSessionRuntimeIfNeeded(
                  session,
                  getSessionRuntimeState?.(session.path, activeCwd, session.phiSessionId)
                ),
                sessionBackgroundActivity
              )
            )
          ),
    [activeCwd, getSessionRuntimeState, mode, sessionBackgroundActivity, sessions]
  )
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }))
  const { pinnedSessions, unpinnedSessions, togglePinSession, reorderPinnedSessions } =
    usePinnedSessions(CONVERSATION_PIN_SCOPE, orderedSessions, {
      allowPrune: mode === 'conversations' && sessions.length > 0 && !hasDeletingSessions
    })
  const projectIds = useMemo(() => projects.map((project) => project.id), [projects])
  const pinnedSessionIds = useMemo(
    () => pinnedSessions.map((session) => sessionPinKey(session)),
    [pinnedSessions]
  )
  const canDragProjects = projects.length > 0 && Boolean(onReorderProjects)
  const projectDragOutDelete = useSidebarDragOutDelete(listRef)
  const pinnedSessionDragOutDelete = useSidebarDragOutDelete(listRef)
  const isSidebarDragging =
    projectDragOutDelete.activeDragId !== null || pinnedSessionDragOutDelete.activeDragId !== null
  useAnimatedList(listRef, {
    contentRef: listTrackRef,
    resetKey: mode,
    disabled: isSidebarDragging
  })
  const activeDraggedProject = projectDragOutDelete.activeDragId
    ? (projects.find((project) => project.id === projectDragOutDelete.activeDragId) ?? null)
    : null
  const activeDraggedSession = pinnedSessionDragOutDelete.activeDragId
    ? (pinnedSessions.find(
        (session) => sessionPinKey(session) === pinnedSessionDragOutDelete.activeDragId
      ) ?? null)
    : null

  const requestSessionDelete = useCallback(
    (session: SessionSummary, projectId?: string): void => {
      if (projectId) {
        setProjectExpansionOverrides((previous) => ({ ...previous, [projectId]: true }))
      }
      trustedDialogs.request(SESSION_DELETE_OVERLAY_KEY, () => setDeleteTarget(session))
    },
    [setProjectExpansionOverrides, trustedDialogs]
  )

  const handleProjectDragEnd = useCallback(
    (event: DragEndEvent): void => {
      const { outside: droppedOutside, point } = projectDragOutDelete.consumeDragEndOutsidePoint()
      if (droppedOutside) {
        const targetProject = projects.find((project) => project.id === String(event.active.id))
        if (targetProject) {
          triggerPoofAnnihilation(point)
          trustedDialogs.request(PROJECT_DELETE_OVERLAY_KEY, () => {
            setDeleteProjectTarget(targetProject)
          })
        }
        return
      }
      if (!onReorderProjects) return
      const { active, over } = event
      if (!over || active.id === over.id) return
      const fromIndex = projectIds.indexOf(String(active.id))
      const toIndex = projectIds.indexOf(String(over.id))
      if (fromIndex < 0 || toIndex < 0) return
      void onReorderProjects(arrayMove(projectIds, fromIndex, toIndex))
    },
    [onReorderProjects, projectDragOutDelete, projectIds, projects, trustedDialogs]
  )

  const handlePinnedSessionDragEnd = useCallback(
    (event: DragEndEvent): void => {
      const { outside: droppedOutside, point } =
        pinnedSessionDragOutDelete.consumeDragEndOutsidePoint()
      if (droppedOutside) {
        const targetSession = pinnedSessions.find(
          (session) => sessionPinKey(session) === String(event.active.id)
        )
        if (targetSession) {
          triggerPoofAnnihilation(point)
          requestSessionDelete(targetSession)
        }
        return
      }
      const { active, over } = event
      if (!over || active.id === over.id) return
      reorderPinnedSessions(String(active.id), String(over.id))
    },
    [pinnedSessionDragOutDelete, pinnedSessions, reorderPinnedSessions, requestSessionDelete]
  )
  // Elapsed time is only rendered inside hovered SessionRow tooltips
  // (SessionHoverStatusText), which owns its own live clock subscription
  // while open — avoiding 1Hz full-sidebar re-renders during active runs.
  const sessionRowActionsCacheRef = useRef<{
    deps: readonly [
      typeof onSelectSession,
      typeof onRenameSession,
      typeof requestSessionDelete,
      typeof onExportSession,
      typeof togglePinSession
    ]
    entries: Map<
      string,
      {
        session: SessionSummary
        actions: {
          onSelect: () => void
          onRename: (name: string) => void | Promise<void>
          onDelete: () => void
          onExport: () => void
          onTogglePin: () => void
        }
      }
    >
  } | null>(null)
  /* eslint-disable react-hooks/refs -- Intentional render-time incremental cache to preserve per-session action callback identity. */
  const sessionRowActionsByPath = useMemo(() => {
    const prev = sessionRowActionsCacheRef.current
    const depsSame =
      prev !== null &&
      prev.deps[0] === onSelectSession &&
      prev.deps[1] === onRenameSession &&
      prev.deps[2] === requestSessionDelete &&
      prev.deps[3] === onExportSession &&
      prev.deps[4] === togglePinSession
    const nextEntries = new Map<
      string,
      {
        session: SessionSummary
        actions: {
          onSelect: () => void
          onRename: (name: string) => void | Promise<void>
          onDelete: () => void
          onExport: () => void
          onTogglePin: () => void
        }
      }
    >()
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
      const cached = depsSame ? prev.entries.get(session.path) : undefined
      const actions =
        cached && cached.session === session
          ? cached.actions
          : {
              onSelect: () => {
                void onSelectSession(session.path)
              },
              onRename: (name: string) => onRenameSession(session.path, name),
              onDelete: () => requestSessionDelete(session),
              onExport: () => onExportSession(session),
              onTogglePin: () => togglePinSession(session)
            }
      nextEntries.set(session.path, { session, actions })
      map.set(session.path, actions)
    }
    sessionRowActionsCacheRef.current = {
      deps: [
        onSelectSession,
        onRenameSession,
        requestSessionDelete,
        onExportSession,
        togglePinSession
      ],
      entries: nextEntries
    }
    return map
  }, [
    onExportSession,
    onRenameSession,
    onSelectSession,
    orderedSessions,
    requestSessionDelete,
    togglePinSession
  ])
  /* eslint-enable react-hooks/refs */

  useEffect(() => () => trustedDialogs.dispose(), [trustedDialogs])

  useEffect(() => {
    if (mode !== 'projects' || !scrollToProjectTarget) return
    const listElement = listRef.current
    if (!listElement) return
    if (!projects.some((project) => project.id === scrollToProjectTarget.projectId)) return
    if (projects[0]?.id === scrollToProjectTarget.projectId) {
      listElement.scrollTop = 0
    } else {
      findElementByDataset(
        listElement,
        '[data-phi-project-id]',
        'phiProjectId',
        scrollToProjectTarget.projectId
      )?.scrollIntoView({ block: 'nearest' })
    }
    onProjectScrolled?.(scrollToProjectTarget.nonce)
  }, [mode, onProjectScrolled, projects, scrollToProjectTarget])

  const toggleProjectExpanded = useCallback(
    (id: string): void => {
      setProjectExpansionOverrides((prev) => {
        const resolved = resolveProjectExpandedIds(prev, mode, projects, activeCwd, activeProjectId)
        return { ...prev, [id]: !resolved.has(id) }
      })
    },
    [activeCwd, activeProjectId, mode, projects, setProjectExpansionOverrides]
  )

  const selectProjectSession = useCallback(
    (path: string, projectId: string): void => {
      setProjectExpansionOverrides((previous) => ({ ...previous, [projectId]: true }))
      void onSelectSession(path)
    },
    [onSelectSession, setProjectExpansionOverrides]
  )

  const projectRowActionsCacheRef = useRef<{
    deps: readonly [typeof onStartProjectChat, typeof toggleProjectExpanded, typeof trustedDialogs]
    entries: Map<
      string,
      {
        project: Project
        actions: {
          onToggleExpanded: () => void
          onStartChat: () => void
          onDeleteProject: () => void
        }
      }
    >
  } | null>(null)
  /* eslint-disable react-hooks/refs -- Intentional render-time incremental cache to preserve per-project action callback identity. */
  const projectRowActionsById = useMemo(() => {
    const prev = projectRowActionsCacheRef.current
    const depsSame =
      prev !== null &&
      prev.deps[0] === onStartProjectChat &&
      prev.deps[1] === toggleProjectExpanded &&
      prev.deps[2] === trustedDialogs
    const nextEntries = new Map<
      string,
      {
        project: Project
        actions: {
          onToggleExpanded: () => void
          onStartChat: () => void
          onDeleteProject: () => void
        }
      }
    >()
    const map = new Map<
      string,
      {
        onToggleExpanded: () => void
        onStartChat: () => void
        onDeleteProject: () => void
      }
    >()
    for (const project of projects) {
      const cached = depsSame ? prev.entries.get(project.id) : undefined
      const actions =
        cached && cached.project === project
          ? cached.actions
          : {
              onToggleExpanded: () => toggleProjectExpanded(project.id),
              onStartChat: () => onStartProjectChat(project),
              onDeleteProject: () => {
                trustedDialogs.request(PROJECT_DELETE_OVERLAY_KEY, () => {
                  setDeleteProjectTarget(project)
                })
              }
            }
      nextEntries.set(project.id, { project, actions })
      map.set(project.id, actions)
    }
    projectRowActionsCacheRef.current = {
      deps: [onStartProjectChat, toggleProjectExpanded, trustedDialogs],
      entries: nextEntries
    }
    return map
  }, [onStartProjectChat, projects, toggleProjectExpanded, trustedDialogs])
  /* eslint-enable react-hooks/refs */

  const isProjectsMode = mode === 'projects'
  const isConversationsMode = mode === 'conversations'

  return (
    <Box
      className="app-sidebar-surface"
      data-phi-session-sidebar-variant="sidebar"
      sx={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        minWidth: 0,
        height: '100%',
        backgroundColor: 'background.default'
      }}
    >
      {/* No label here by design — this strip exists only so macOS's traffic
          lights have room, and so the window has something to drag by. */}
      <Box
        sx={{
          flexShrink: 0,
          minHeight: 44,
          pl: isMac ? '80px' : '16px',
          WebkitAppRegion: 'drag'
        }}
      />

      <Stack
        spacing={1}
        sx={{
          pl: 0.5,
          pr: 1.5,
          pt: CONTENT_TOP_GAP,
          pb: 1,
          flexShrink: 0,
          backgroundColor: 'transparent !important',
          WebkitAppRegion: 'drag'
        }}
      >
        {isProjectsMode ? (
          <Button
            fullWidth
            variant="outlined"
            startIcon={<AddIcon />}
            onPointerEnter={preloadNewProjectDialog}
            onFocus={preloadNewProjectDialog}
            onPointerDown={preloadNewProjectDialog}
            onClick={onNewProject}
            sx={{
              minHeight: 44,
              justifyContent: 'flex-start',
              fontSize: ROW_LABEL_FONT_SIZE,
              WebkitAppRegion: 'no-drag'
            }}
          >
            {navigationCopy.newProject}
          </Button>
        ) : (
          <Button
            fullWidth
            variant="outlined"
            startIcon={<AddCommentIcon />}
            onClick={onNewChat}
            sx={{
              minHeight: 44,
              justifyContent: 'flex-start',
              fontSize: ROW_LABEL_FONT_SIZE,
              WebkitAppRegion: 'no-drag'
            }}
          >
            {navigationCopy.newConversation}
          </Button>
        )}
      </Stack>

      <List
        ref={listRef}
        data-phi-animated-list="true"
        style={ANIMATED_LIST_VIEWPORT_STYLE}
        sx={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          overflowX: 'hidden',
          overflowY: 'auto',
          ...ANIMATED_LIST_VIEWPORT_SX,
          // Disable pointer hit-testing on child rows during drag (not on the
          // List itself) so wheel scrolling still works while :hover/Tooltips
          // on underlying rows stay completely silent.
          ...(isSidebarDragging && { '& > *': { pointerEvents: 'none' } }),
          pl: 0.5,
          pr: 1.5,
          pb: 1,
          backgroundColor: 'transparent !important'
        }}
        disablePadding
      >
        <Box ref={listTrackRef}>
          {isProjectsMode &&
            (canDragProjects ? (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                autoScroll={SIDEBAR_AUTO_SCROLL_OPTIONS}
                onDragStart={projectDragOutDelete.handleDragStart}
                onDragEnd={handleProjectDragEnd}
                onDragCancel={projectDragOutDelete.handleDragCancel}
              >
                <SortableContext items={projectIds} strategy={verticalListSortingStrategy}>
                  {projects.map((project) => {
                    const projectActions = projectRowActionsById.get(project.id)!
                    const isExpanded = expandedProjectIds.has(project.id)
                    return (
                      <SortableProjectRow
                        key={project.id}
                        project={project}
                        deleteArmed={projectDragOutDelete.dragDeleteId === project.id}
                        sidebarBoundsRef={listRef}
                        expanded={isExpanded}
                        isContextTarget={deleteProjectTarget?.id === project.id}
                        deleteTargetSessionPath={isExpanded ? (deleteTarget?.path ?? null) : null}
                        refreshKey={projectSessionRefreshKey}
                        onToggleExpanded={projectActions.onToggleExpanded}
                        activeSessionPath={isExpanded ? activeSessionPath : null}
                        onStartChat={projectActions.onStartChat}
                        onSelectSession={selectProjectSession}
                        onRenameSession={onRenameSession}
                        onDeleteSession={requestSessionDelete}
                        onExportSession={onExportSession}
                        onDeleteProject={projectActions.onDeleteProject}
                        onRefreshGitStatus={onRefreshProjects}
                        onFetchSessions={onFetchProjectSessions}
                        getSessionRuntimeState={getSessionRuntimeState}
                      />
                    )
                  })}
                </SortableContext>
                <SidebarDragOverlay>
                  {activeDraggedProject ? (
                    <SidebarDragOverlayCard
                      kind="project"
                      label={activeDraggedProject.name}
                      isRemote={activeDraggedProject.location?.kind === 'ssh'}
                      deleteArmed={projectDragOutDelete.dragDeleteId === activeDraggedProject.id}
                    />
                  ) : null}
                </SidebarDragOverlay>
              </DndContext>
            ) : (
              projects.map((project) => {
                const projectActions = projectRowActionsById.get(project.id)!
                const isExpanded = expandedProjectIds.has(project.id)
                return (
                  <ProjectRow
                    key={project.id}
                    project={project}
                    sidebarBoundsRef={listRef}
                    expanded={isExpanded}
                    isContextTarget={deleteProjectTarget?.id === project.id}
                    deleteTargetSessionPath={isExpanded ? (deleteTarget?.path ?? null) : null}
                    refreshKey={projectSessionRefreshKey}
                    onToggleExpanded={projectActions.onToggleExpanded}
                    activeSessionPath={isExpanded ? activeSessionPath : null}
                    onStartChat={projectActions.onStartChat}
                    onSelectSession={selectProjectSession}
                    onRenameSession={onRenameSession}
                    onDeleteSession={requestSessionDelete}
                    onExportSession={onExportSession}
                    onDeleteProject={projectActions.onDeleteProject}
                    onRefreshGitStatus={onRefreshProjects}
                    onFetchSessions={onFetchProjectSessions}
                    getSessionRuntimeState={getSessionRuntimeState}
                  />
                )
              })
            ))}

          {isConversationsMode && (pinnedSessions.length > 0 || unpinnedSessions.length > 0) && (
            <>
              {pinnedSessions.length > 0 && (
                <DndContext
                  sensors={sensors}
                  collisionDetection={closestCenter}
                  autoScroll={SIDEBAR_AUTO_SCROLL_OPTIONS}
                  onDragStart={pinnedSessionDragOutDelete.handleDragStart}
                  onDragEnd={handlePinnedSessionDragEnd}
                  onDragCancel={pinnedSessionDragOutDelete.handleDragCancel}
                >
                  <SortableContext items={pinnedSessionIds} strategy={verticalListSortingStrategy}>
                    {pinnedSessions.map((session) => {
                      const rowActions = sessionRowActionsByPath.get(session.path)!
                      const isDeleting = deletingSessionsByPath.get(session.path) === 'remote'
                      return (
                        <SortableSessionRow
                          key={session.path}
                          sortId={sessionPinKey(session)}
                          dragDisabled={isDeleting}
                          deleteArmed={
                            pinnedSessionDragOutDelete.dragDeleteId === sessionPinKey(session)
                          }
                          session={session}
                          isActive={session.path === activeSessionPath}
                          isContextTarget={deleteTarget?.path === session.path}
                          isDeleting={isDeleting}
                          isPinned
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
                          pinnedSessionDragOutDelete.dragDeleteId ===
                          sessionPinKey(activeDraggedSession)
                        }
                      />
                    ) : null}
                  </SidebarDragOverlay>
                </DndContext>
              )}
              {pinnedSessions.length > 0 && unpinnedSessions.length > 0 && (
                <Divider sx={{ mx: 1, my: 0.5, opacity: 0.6 }} />
              )}
              {unpinnedSessions.map((session) => {
                const rowActions = sessionRowActionsByPath.get(session.path)!
                return (
                  <SessionRow
                    key={session.path}
                    session={session}
                    isActive={session.path === activeSessionPath}
                    isContextTarget={deleteTarget?.path === session.path}
                    isDeleting={deletingSessionsByPath.get(session.path) === 'remote'}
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
        </Box>
      </List>

      <SessionDeleteDialogs
        deleteSessionOpen={deleteTarget !== null}
        deleteSessionTitle={deleteTarget ? sessionTitle(deleteTarget) : ''}
        deleteProjectOpen={deleteProjectTarget !== null}
        deleteProjectName={deleteProjectTarget?.name ?? ''}
        onCancelSessionDelete={() => {
          trustedDialogs.cancel(SESSION_DELETE_OVERLAY_KEY)
          setDeleteTarget(null)
        }}
        onConfirmSessionDelete={() => {
          if (deleteTarget) {
            const rowEl = findElementByDataset(
              listRef.current,
              '[data-phi-session-row-shell="true"]',
              'phiSessionPath',
              deleteTarget.path
            )
            triggerElementAnnihilation(rowEl)
            onDeleteSession(deleteTarget.path, true)
          }
          trustedDialogs.cancel(SESSION_DELETE_OVERLAY_KEY)
          setDeleteTarget(null)
        }}
        onCancelProjectDelete={() => {
          trustedDialogs.cancel(PROJECT_DELETE_OVERLAY_KEY)
          setDeleteProjectTarget(null)
        }}
        onConfirmProjectDelete={() => {
          if (deleteProjectTarget) {
            const projectEl = findElementByDataset(
              listRef.current,
              '[data-phi-project-id]',
              'phiProjectId',
              deleteProjectTarget.id
            )
            triggerElementAnnihilation(projectEl)
            onDeleteProject(deleteProjectTarget)
          }
          trustedDialogs.cancel(PROJECT_DELETE_OVERLAY_KEY)
          setDeleteProjectTarget(null)
        }}
      />
    </Box>
  )
}

const SessionSidebar = memo(SessionSidebarImpl)

export default SessionSidebar
