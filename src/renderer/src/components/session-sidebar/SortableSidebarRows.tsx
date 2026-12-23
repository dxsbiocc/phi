import { memo, useMemo, type ComponentProps, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { DragOverlay } from '@dnd-kit/core'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Box, Typography } from '@mui/material'
import { alpha, useTheme, type Theme } from '@mui/material/styles'
import { GoPin, GoTrash } from 'react-icons/go'
import { PhiIcons } from '../../icons'
import { useUiLanguage } from '../../lib/i18n'
import { navigationCopy } from '../../lib/navigationCopy'
import { ROW_LABEL_FONT_SIZE, ROW_META_FONT_SIZE } from '../../lib/sessionSidebarShared'
import { ProjectRow } from './ProjectRow'
import { SessionRow } from './SessionRow'

const FolderIcon = PhiIcons.entity.folder
const ServerIcon = PhiIcons.settings.remoteExecution

type SortableSessionRowProps = ComponentProps<typeof SessionRow> & {
  sortId: string
  dragDisabled?: boolean
  deleteArmed?: boolean
}

export const SortableSessionRow = memo(function SortableSessionRow({
  sortId,
  dragDisabled = false,
  deleteArmed = false,
  ...rowProps
}: SortableSessionRowProps): React.JSX.Element {
  const theme = useTheme()
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sortId,
    disabled: dragDisabled
  })

  // Plain <div> avoids Emotion sx recalculation on 60-120Hz pointermove ticks,
  // and keeping the dragged slot stationary avoids redundant transform writes
  // while SidebarDragOverlay follows the pointer on the compositor layer.
  const style: CSSProperties = {
    transform: isDragging
      ? undefined
      : CSS.Transform.toString(transform ? { ...transform, x: 0 } : null),
    transition: isDragging ? undefined : transition,
    opacity: isDragging ? 0.3 : 1,
    position: 'relative',
    zIndex: isDragging ? 2 : undefined,
    borderRadius: 10,
    ...(deleteArmed
      ? {
          outline: `1.5px dashed ${theme.palette.error.main}`,
          backgroundColor: alpha(theme.palette.error.main, 0.08)
        }
      : null),
    ...({ WebkitAppRegion: 'no-drag' } as CSSProperties)
  }

  const dragHandleProps = useMemo(
    () => (dragDisabled ? undefined : { ...attributes, ...listeners }),
    [attributes, dragDisabled, listeners]
  )

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-phi-sortable-session={sortId}
      data-phi-dragging={isDragging ? 'true' : undefined}
      data-phi-drag-delete-armed={deleteArmed ? 'true' : undefined}
    >
      <SessionRow {...rowProps} dragHandleProps={dragHandleProps} suppressHover={isDragging} />
    </div>
  )
})

type SortableProjectRowProps = ComponentProps<typeof ProjectRow> & {
  dragDisabled?: boolean
  deleteArmed?: boolean
}

export const SortableProjectRow = memo(function SortableProjectRow({
  dragDisabled = false,
  deleteArmed = false,
  ...rowProps
}: SortableProjectRowProps): React.JSX.Element {
  const theme = useTheme()
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: rowProps.project.id,
    disabled: dragDisabled
  })

  const style: CSSProperties = {
    transform: isDragging
      ? undefined
      : CSS.Transform.toString(transform ? { ...transform, x: 0 } : null),
    transition: isDragging ? undefined : transition,
    opacity: isDragging ? 0.3 : 1,
    position: 'relative',
    zIndex: isDragging ? 2 : undefined,
    ...(deleteArmed
      ? {
          borderRadius: 10,
          outline: `1.5px dashed ${theme.palette.error.main}`,
          backgroundColor: alpha(theme.palette.error.main, 0.08)
        }
      : null)
  }

  const dragHandleProps = useMemo(
    () => (dragDisabled ? undefined : { ...attributes, ...listeners }),
    [attributes, dragDisabled, listeners]
  )

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-phi-sortable-project={rowProps.project.id}
      data-phi-dragging={isDragging ? 'true' : undefined}
      data-phi-drag-delete-armed={deleteArmed ? 'true' : undefined}
    >
      <ProjectRow {...rowProps} dragHandleProps={dragHandleProps} suppressHover={isDragging} />
    </div>
  )
})

const DRAG_OVERLAY_STYLE: CSSProperties = {
  willChange: 'transform',
  pointerEvents: 'none'
}

export function SidebarDragOverlay({ children }: { children: ReactNode }): React.JSX.Element {
  const overlay = (
    <DragOverlay dropAnimation={null} zIndex={1500} style={DRAG_OVERLAY_STYLE}>
      {children}
    </DragOverlay>
  )
  // Portal to document.body so the floating card escapes .app-sidebar-shell's
  // overflow: hidden and zIndex: 1 stacking context when dragged over main UI.
  return typeof document !== 'undefined' && document.body
    ? createPortal(overlay, document.body)
    : overlay
}

type SidebarDragOverlayCardProps = {
  kind: 'project' | 'session'
  label: string
  isRemote?: boolean
  deleteArmed?: boolean
}

function SidebarDragOverlayCardImpl({
  kind,
  label,
  isRemote = false,
  deleteArmed = false
}: SidebarDragOverlayCardProps): React.JSX.Element {
  useUiLanguage()

  return (
    <Box
      data-phi-drag-overlay-card={kind}
      data-phi-drag-delete-armed={deleteArmed ? 'true' : undefined}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        minHeight: 40,
        maxWidth: 260,
        px: 1.25,
        py: 0.5,
        borderRadius: 1.25,
        border: 1,
        borderColor: deleteArmed ? 'error.main' : 'divider',
        // Keep an opaque paper base with an error tint overlay so the floating
        // card stays readable when dragged over busy main-workspace content.
        backgroundColor: (theme: Theme) => theme.palette.background.paper,
        backgroundImage: (theme: Theme) =>
          deleteArmed
            ? `linear-gradient(${alpha(theme.palette.error.main, theme.palette.mode === 'dark' ? 0.24 : 0.12)}, ${alpha(theme.palette.error.main, theme.palette.mode === 'dark' ? 0.24 : 0.12)})`
            : 'none',
        color: deleteArmed ? 'error.main' : 'text.primary',
        boxShadow: (theme: Theme) => theme.customShadows?.dropdown ?? theme.shadows[8],
        pointerEvents: 'none',
        cursor: 'grabbing',
        userSelect: 'none',
        transition: 'border-color 0.12s ease, background-color 0.12s ease, color 0.12s ease'
      }}
    >
      {deleteArmed ? (
        <GoTrash aria-hidden size={15} style={{ flexShrink: 0 }} />
      ) : kind === 'project' ? (
        isRemote ? (
          <ServerIcon fontSize="small" sx={{ flexShrink: 0, color: 'text.secondary' }} />
        ) : (
          <FolderIcon fontSize="small" sx={{ flexShrink: 0, color: 'text.secondary' }} />
        )
      ) : (
        <GoPin aria-hidden size={14} style={{ flexShrink: 0, opacity: 0.72 }} />
      )}
      <Typography
        component="span"
        noWrap
        sx={{
          minWidth: 0,
          flex: 1,
          fontSize: ROW_LABEL_FONT_SIZE,
          fontWeight: 500
        }}
      >
        {label}
      </Typography>
      {deleteArmed ? (
        <Typography
          component="span"
          noWrap
          sx={{
            flexShrink: 0,
            fontSize: ROW_META_FONT_SIZE,
            fontWeight: 600,
            color: 'error.main'
          }}
        >
          {navigationCopy.releaseToDelete}
        </Typography>
      ) : null}
    </Box>
  )
}

export const SidebarDragOverlayCard = memo(SidebarDragOverlayCardImpl)
