import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  type DragStartEvent,
  type SensorDescriptor,
  type SensorOptions
} from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { Divider } from '@mui/material'

import { sessionPinKey } from '../../lib/sessionOrder'
import { SIDEBAR_AUTO_SCROLL_OPTIONS, sessionTitle } from '../../lib/sessionSidebarShared'
import type { SessionSummary } from '../../types'
import { SessionRow } from './SessionRow'
import {
  SidebarDragOverlay,
  SidebarDragOverlayCard,
  SortableSessionRow
} from './SortableSidebarRows'

export interface SessionRowBoundActions {
  onSelect: () => void
  onRename: (name: string) => void | Promise<void>
  onDelete: () => void
  onExport: () => void
  onTogglePin: () => void
}

export interface PinnedAndRecentSessionRowsProps {
  pinnedSessions: readonly SessionSummary[]
  unpinnedSessions: readonly SessionSummary[]
  pinnedSessionIds: readonly string[]
  canDragPinnedSessions: boolean
  sensors: SensorDescriptor<SensorOptions>[]
  activeDraggedSession: SessionSummary | null
  dragDeleteId: string | null
  onDragStart: (event: DragStartEvent) => void
  onDragEnd: (event: DragEndEvent) => void
  onDragCancel: () => void
  deletingSessionsByPath: ReadonlyMap<string, 'local' | 'remote'>
  sessionRowActionsByPath: ReadonlyMap<string, SessionRowBoundActions>
  activeSessionPath: string | null
  deleteTargetPath: string | null
  indent?: boolean
}

export function PinnedAndRecentSessionRows({
  pinnedSessions,
  unpinnedSessions,
  pinnedSessionIds,
  canDragPinnedSessions,
  sensors,
  activeDraggedSession,
  dragDeleteId,
  onDragStart,
  onDragEnd,
  onDragCancel,
  deletingSessionsByPath,
  sessionRowActionsByPath,
  activeSessionPath,
  deleteTargetPath,
  indent = false
}: PinnedAndRecentSessionRowsProps): React.JSX.Element | null {
  if (pinnedSessions.length === 0 && unpinnedSessions.length === 0) return null

  return (
    <>
      {pinnedSessions.length > 0 &&
        (canDragPinnedSessions ? (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            autoScroll={SIDEBAR_AUTO_SCROLL_OPTIONS}
            onDragStart={onDragStart}
            onDragEnd={onDragEnd}
            onDragCancel={onDragCancel}
          >
            <SortableContext
              items={pinnedSessionIds as string[]}
              strategy={verticalListSortingStrategy}
            >
              {pinnedSessions.map((session) => {
                const isDeleting = deletingSessionsByPath.get(session.path) === 'remote'
                const rowActions = sessionRowActionsByPath.get(session.path)!
                return (
                  <SortableSessionRow
                    key={session.path}
                    sortId={sessionPinKey(session)}
                    dragDisabled={isDeleting}
                    deleteArmed={dragDeleteId === sessionPinKey(session)}
                    session={session}
                    isActive={session.path === activeSessionPath}
                    isContextTarget={deleteTargetPath === session.path}
                    isDeleting={isDeleting}
                    isPinned
                    indent={indent}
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
                  deleteArmed={dragDeleteId === sessionPinKey(activeDraggedSession)}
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
                isContextTarget={deleteTargetPath === session.path}
                isDeleting={deletingSessionsByPath.get(session.path) === 'remote'}
                isPinned
                indent={indent}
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
        <Divider
          sx={indent ? { ml: 3, mr: 1, my: 0.5, opacity: 0.6 } : { mx: 1, my: 0.5, opacity: 0.6 }}
        />
      )}
      {unpinnedSessions.map((session) => {
        const rowActions = sessionRowActionsByPath.get(session.path)!
        return (
          <SessionRow
            key={session.path}
            session={session}
            isActive={session.path === activeSessionPath}
            isContextTarget={deleteTargetPath === session.path}
            isDeleting={deletingSessionsByPath.get(session.path) === 'remote'}
            indent={indent}
            onSelect={rowActions.onSelect}
            onRename={rowActions.onRename}
            onDelete={rowActions.onDelete}
            onExport={rowActions.onExport}
            onTogglePin={rowActions.onTogglePin}
          />
        )
      })}
    </>
  )
}
