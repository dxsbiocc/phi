import { useMemo, type ComponentProps, type CSSProperties } from 'react'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Box, Typography } from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'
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

export function SortableSessionRow({
  sortId,
  dragDisabled = false,
  deleteArmed = false,
  ...rowProps
}: SortableSessionRowProps): React.JSX.Element {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sortId,
    disabled: dragDisabled
  })

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform ? { ...transform, x: 0 } : null),
    transition,
    opacity: isDragging ? 0.3 : 1,
    position: 'relative',
    zIndex: isDragging ? 2 : undefined
  }

  return (
    <Box
      ref={setNodeRef}
      style={style}
      data-phi-sortable-session={sortId}
      data-phi-dragging={isDragging ? 'true' : undefined}
      data-phi-drag-delete-armed={deleteArmed ? 'true' : undefined}
      sx={{
        WebkitAppRegion: 'no-drag',
        borderRadius: 1.25,
        ...(deleteArmed && {
          outline: '1.5px dashed',
          outlineColor: 'error.main',
          backgroundColor: (theme: Theme) => alpha(theme.palette.error.main, 0.08)
        })
      }}
      {...(dragDisabled ? {} : attributes)}
      {...(dragDisabled ? {} : listeners)}
    >
      <SessionRow {...rowProps} />
    </Box>
  )
}

type SortableProjectRowProps = ComponentProps<typeof ProjectRow> & {
  dragDisabled?: boolean
  deleteArmed?: boolean
}

export function SortableProjectRow({
  dragDisabled = false,
  deleteArmed = false,
  ...rowProps
}: SortableProjectRowProps): React.JSX.Element {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: rowProps.project.id,
    disabled: dragDisabled
  })

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform ? { ...transform, x: 0 } : null),
    transition,
    opacity: isDragging ? 0.3 : 1,
    position: 'relative',
    zIndex: isDragging ? 2 : undefined
  }

  const dragHandleProps = useMemo(
    () => (dragDisabled ? undefined : { ...attributes, ...listeners }),
    [attributes, dragDisabled, listeners]
  )

  return (
    <Box
      ref={setNodeRef}
      style={style}
      data-phi-sortable-project={rowProps.project.id}
      data-phi-dragging={isDragging ? 'true' : undefined}
      data-phi-drag-delete-armed={deleteArmed ? 'true' : undefined}
      sx={
        deleteArmed
          ? {
              borderRadius: 1.25,
              outline: '1.5px dashed',
              outlineColor: 'error.main',
              backgroundColor: (theme: Theme) => alpha(theme.palette.error.main, 0.08)
            }
          : undefined
      }
    >
      <ProjectRow {...rowProps} dragHandleProps={dragHandleProps} />
    </Box>
  )
}

type SidebarDragOverlayCardProps = {
  kind: 'project' | 'session'
  label: string
  isRemote?: boolean
  deleteArmed?: boolean
}

export function SidebarDragOverlayCard({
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
        backgroundColor: (theme: Theme) =>
          deleteArmed
            ? alpha(theme.palette.error.main, theme.palette.mode === 'dark' ? 0.22 : 0.1)
            : theme.palette.background.paper,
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
