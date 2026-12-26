import { useCallback, useMemo, type RefObject } from 'react'
import { PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core'
import { Box, Link, Typography } from '@mui/material'

import { useSessionBackgroundActivity } from '../../features/jobs/hooks/useBackgroundJobsData'
import { withSessionBackgroundActivity } from '../../features/jobs/lib/sessionBackgroundActivity'
import { navigationCopy } from '../../lib/navigationCopy'
import {
  mergeSessionRuntimeIfNeeded,
  orderSessionsForDisplay,
  sessionPinKey
} from '../../lib/sessionOrder'
import { ROW_META_FONT_SIZE } from '../../lib/sessionSidebarShared'
import { usePinnedSessions } from '../../lib/usePinnedSessions'
import { useSidebarDragOutDelete } from '../../lib/useSidebarDragOutDelete'
import type { Project, SessionRuntimeState, SessionSummary } from '../../types'
import { PinnedAndRecentSessionRows } from './PinnedAndRecentSessionRows'
import { useIdentityKeyedActionMap } from './useIdentityKeyedActionMap'
import { EMPTY_PROJECT_SESSIONS } from './useProjectRowSessions'

export type ProjectSessionListProps = {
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
  const sessionRowActionsByPath = useIdentityKeyedActionMap(
    orderedSessions,
    (session) => session.path,
    (session) => ({
      onSelect: () => onSelectSession(session.path, project.id),
      onRename: (name: string) => onRenameSession(session.path, name),
      onDelete: () => onDeleteSession(session, project.id),
      onExport: () => onExportSession(session),
      onTogglePin: () => togglePinSession(session)
    }),
    [
      onDeleteSession,
      onExportSession,
      onRenameSession,
      onSelectSession,
      project.id,
      togglePinSession
    ]
  )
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
      const droppedOutside = pinnedDragOutDelete.consumeDragEndOutside()
      if (droppedOutside) {
        const targetSession = pinnedSessions.find(
          (session) => sessionPinKey(session) === String(event.active.id)
        )
        if (targetSession) {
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
      {sessionsReady && (
        <PinnedAndRecentSessionRows
          pinnedSessions={pinnedSessions}
          unpinnedSessions={unpinnedSessions}
          pinnedSessionIds={pinnedSessionIds}
          canDragPinnedSessions={canDragPinnedSessions}
          sensors={sensors}
          activeDraggedSession={activeDraggedSession}
          dragDeleteId={pinnedDragOutDelete.dragDeleteId}
          onDragStart={pinnedDragOutDelete.handleDragStart}
          onDragEnd={handlePinnedSessionDragEnd}
          onDragCancel={pinnedDragOutDelete.handleDragCancel}
          deletingSessionsByPath={deletingSessionsByPath}
          sessionRowActionsByPath={sessionRowActionsByPath}
          activeSessionPath={activeSessionPath}
          deleteTargetPath={deleteTargetSessionPath}
          indent
        />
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
