import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
  type Modifier
} from '@dnd-kit/core'
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Box, Button, IconButton, Stack, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties
} from 'react'
import { createPortal } from 'react-dom'
import { FiArrowUp, FiEdit2 } from 'react-icons/fi'
import { TbGripVertical } from 'react-icons/tb'
import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import { chatCopy } from '../lib/chatCopy'

const CloseIcon = PhiIcons.action.close

export type PromptQueueItem = {
  id: string
  text: string
  canSendNow?: boolean
}

export type PromptQueuePanelProps = {
  items: readonly PromptQueueItem[]
  paused?: boolean
  compact?: boolean
  editDisabled?: boolean
  sendNowDisabled?: boolean
  onDraggingChange?: (dragging: boolean) => void
  onReorder?: (fromId: string, toId: string) => void
  onSendNow?: (id: string) => Promise<void> | void
  onEdit?: (id: string) => void
  onRemove?: (id: string) => void
  onClear?: () => void
}

const restrictToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0
})

const DRAG_OVERLAY_STYLE: CSSProperties = {
  willChange: 'transform',
  pointerEvents: 'none'
}

const ACTION_BUTTON_SX = {
  width: 24,
  height: 24,
  p: 0,
  color: 'text.secondary',
  borderRadius: '999px',
  transition: 'color 120ms ease, background-color 120ms ease',
  '&:hover': {
    color: 'text.primary',
    bgcolor: 'action.hover'
  },
  '&.Mui-disabled': {
    color: 'action.disabled'
  }
} as const

type QueuePillContentProps = {
  index: number
  text: string
  canReorder: boolean
  isOverlay?: boolean
}

function QueuePillContent({
  index,
  text,
  canReorder,
  isOverlay = false
}: QueuePillContentProps): React.JSX.Element {
  return (
    <>
      <Box
        component="span"
        className="phi-queue-drag-handle"
        aria-hidden="true"
        sx={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
          color: isOverlay ? 'text.secondary' : 'text.disabled',
          opacity: canReorder ? 1 : 0.45,
          transition: 'color 120ms ease'
        }}
      >
        <TbGripVertical size={15} />
      </Box>
      <Typography
        component="span"
        sx={{
          fontSize: '0.78rem',
          fontWeight: 500,
          lineHeight: 1,
          fontVariantNumeric: 'tabular-nums',
          color: 'text.disabled',
          minWidth: 14,
          textAlign: 'center',
          flexShrink: 0
        }}
      >
        {index + 1}
      </Typography>
      <Typography
        variant="body2"
        noWrap
        title={isOverlay ? undefined : text}
        sx={{
          flex: 1,
          minWidth: 0,
          fontSize: '0.84rem',
          lineHeight: 1.4,
          color: 'text.primary'
        }}
      >
        {text}
      </Typography>
    </>
  )
}

type SortableQueuedPromptRowProps = {
  item: PromptQueueItem
  index: number
  canReorder: boolean
  anyDragging: boolean
  editDisabled: boolean
  sendNowDisabled: boolean
  onSendNow?: (id: string) => Promise<void> | void
  onEdit?: (id: string) => void
  onRemove?: (id: string) => void
}

function SortableQueuedPromptRow({
  item,
  index,
  canReorder,
  anyDragging,
  editDisabled,
  sendNowDisabled,
  onSendNow,
  onEdit,
  onRemove
}: SortableQueuedPromptRowProps): React.JSX.Element {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: item.id,
    disabled: !canReorder
  })

  const style: CSSProperties = {
    transform: isDragging
      ? undefined
      : CSS.Transform.toString(transform ? { ...transform, x: 0 } : null),
    transition: isDragging ? undefined : transition,
    position: 'relative',
    zIndex: isDragging ? 2 : undefined
  }

  const hasActions = Boolean(onEdit || onSendNow || onRemove)

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-phi-queued-prompt-id={item.id}
      data-phi-queued-prompt-dragging={isDragging ? 'true' : undefined}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          position: 'relative',
          minWidth: 0,
          minHeight: 36,
          px: 1.125,
          py: 0.5,
          borderRadius: '18px',
          border: '1px solid',
          borderStyle: isDragging ? 'dashed' : 'solid',
          borderColor: (theme) =>
            isDragging
              ? alpha(theme.palette.primary.main, 0.5)
              : theme.palette.mode === 'dark'
                ? 'rgba(241, 246, 246, 0.12)'
                : 'rgba(15, 42, 48, 0.11)',
          bgcolor: (theme) =>
            isDragging
              ? alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.08 : 0.04)
              : 'background.paper',
          opacity: isDragging ? 0.45 : 1,
          userSelect: 'none',
          transition: 'border-color 140ms ease, background-color 140ms ease, opacity 140ms ease',
          '&:hover': !anyDragging
            ? {
                borderColor: (theme) =>
                  theme.palette.mode === 'dark'
                    ? 'rgba(241, 246, 246, 0.22)'
                    : 'rgba(15, 42, 48, 0.2)'
              }
            : undefined,
          '&:hover .phi-queue-drag-handle':
            canReorder && !anyDragging ? { color: 'text.secondary' } : undefined,
          '&:hover .phi-queue-row-actions, &:has(:focus-visible) .phi-queue-row-actions':
            !anyDragging
              ? {
                  opacity: 1,
                  pointerEvents: 'auto'
                }
              : undefined
        }}
      >
        <Box
          {...(canReorder ? attributes : undefined)}
          {...(canReorder ? listeners : undefined)}
          aria-label={canReorder ? `${chatCopy.reorderQueuedMessage}: ${item.text}` : undefined}
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 0.75,
            flex: 1,
            minWidth: 0,
            cursor: canReorder ? (isDragging ? 'grabbing' : 'grab') : 'default',
            borderRadius: '14px',
            '&:focus-visible': {
              outline: '2px solid',
              outlineColor: 'primary.main',
              outlineOffset: 2
            }
          }}
        >
          <QueuePillContent index={index} text={item.text} canReorder={canReorder} />
        </Box>
        {hasActions && !isDragging ? (
          <Box
            className="phi-queue-row-actions"
            data-phi-queued-prompt-actions="true"
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            sx={{
              position: 'absolute',
              right: 5,
              top: '50%',
              transform: 'translateY(-50%)',
              display: 'flex',
              alignItems: 'center',
              gap: 0.25,
              pl: 3,
              pr: 0.25,
              py: 0.25,
              borderRadius: '0 16px 16px 0',
              background: (theme) =>
                `linear-gradient(90deg, transparent 0%, ${theme.palette.background.paper} 30%)`,
              opacity: 0,
              pointerEvents: 'none',
              transition: 'opacity 140ms ease'
            }}
          >
            {onEdit ? (
              <Box
                component="span"
                title={
                  editDisabled
                    ? chatCopy.clearComposerToEditQueuedMessage
                    : chatCopy.editQueuedMessage
                }
                sx={{ display: 'inline-flex' }}
              >
                <IconButton
                  size="small"
                  aria-label={chatCopy.editQueuedMessage}
                  disabled={editDisabled}
                  onClick={() => onEdit(item.id)}
                  sx={ACTION_BUTTON_SX}
                >
                  <FiEdit2 size={13.5} aria-hidden="true" />
                </IconButton>
              </Box>
            ) : null}
            {onSendNow && item.canSendNow !== false ? (
              <IconButton
                size="small"
                aria-label={chatCopy.sendQueuedMessageNow}
                title={chatCopy.sendQueuedMessageNow}
                disabled={sendNowDisabled}
                onClick={() => {
                  if (sendNowDisabled) return
                  void onSendNow(item.id)
                }}
                sx={ACTION_BUTTON_SX}
              >
                <FiArrowUp size={15} aria-hidden="true" />
              </IconButton>
            ) : null}
            {onRemove ? (
              <IconButton
                size="small"
                aria-label={chatCopy.removeQueuedMessage}
                title={chatCopy.removeQueuedMessage}
                onClick={() => onRemove(item.id)}
                sx={{
                  ...ACTION_BUTTON_SX,
                  '&:hover': {
                    color: 'error.main',
                    bgcolor: (theme) => alpha(theme.palette.error.main, 0.08)
                  }
                }}
              >
                <CloseIcon size={15} />
              </IconButton>
            ) : null}
          </Box>
        ) : null}
      </Box>
    </div>
  )
}

export const PromptQueuePanel = memo(function PromptQueuePanel({
  items,
  paused = false,
  compact = false,
  editDisabled = false,
  sendNowDisabled = false,
  onDraggingChange,
  onReorder,
  onSendNow,
  onEdit,
  onRemove,
  onClear
}: PromptQueuePanelProps): React.JSX.Element | null {
  useUiLanguage()
  const [activeId, setActiveId] = useState<string | null>(null)
  const [sendingId, setSendingId] = useState<string | null>(null)
  const sendingIdRef = useRef<string | null>(null)
  const isMountedRef = useRef(true)
  const isDraggingRef = useRef(false)
  const onDraggingChangeRef = useRef(onDraggingChange)
  useLayoutEffect(() => {
    onDraggingChangeRef.current = onDraggingChange
  }, [onDraggingChange])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      if (isDraggingRef.current) {
        isDraggingRef.current = false
        onDraggingChangeRef.current?.(false)
      }
    }
  }, [])

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 4 }
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates
    })
  )

  const itemIds = useMemo(() => items.map((item) => item.id), [items])
  const canReorder = Boolean(onReorder) && items.length > 1

  const activeEntry = useMemo(() => {
    if (!activeId) return null
    const index = items.findIndex((item) => item.id === activeId)
    if (index < 0) return null
    return { item: items[index], index }
  }, [activeId, items])

  useEffect(() => {
    if (activeEntry === null && isDraggingRef.current) {
      isDraggingRef.current = false
      setActiveId(null)
      onDraggingChangeRef.current?.(false)
    }
  }, [activeEntry])

  const finishDragging = useCallback((): void => {
    setActiveId(null)
    if (isDraggingRef.current) {
      isDraggingRef.current = false
      onDraggingChangeRef.current?.(false)
    }
  }, [])

  const handleDragStart = useCallback((event: DragStartEvent): void => {
    setActiveId(String(event.active.id))
    if (!isDraggingRef.current) {
      isDraggingRef.current = true
      onDraggingChangeRef.current?.(true)
    }
  }, [])

  const handleDragEnd = useCallback(
    (event: DragEndEvent): void => {
      const { active, over } = event
      if (over && active.id !== over.id) {
        onReorder?.(String(active.id), String(over.id))
      }
      finishDragging()
    },
    [finishDragging, onReorder]
  )

  const handleDragCancel = useCallback((): void => {
    finishDragging()
  }, [finishDragging])

  const handleSendNow = useCallback(
    async (id: string): Promise<void> => {
      if (!onSendNow || sendNowDisabled || sendingIdRef.current !== null) return
      sendingIdRef.current = id
      setSendingId(id)
      try {
        await onSendNow(id)
      } finally {
        sendingIdRef.current = null
        if (isMountedRef.current) setSendingId(null)
      }
    },
    [onSendNow, sendNowDisabled]
  )

  if (items.length === 0) return null

  const overlay = (
    <DragOverlay dropAnimation={null} zIndex={1500} style={DRAG_OVERLAY_STYLE}>
      {activeEntry ? (
        <Box
          data-phi-queued-prompt-overlay="true"
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 0.75,
            minWidth: 0,
            minHeight: 36,
            px: 1.125,
            py: 0.5,
            borderRadius: '18px',
            border: '1px solid',
            borderColor: 'primary.main',
            bgcolor: 'background.paper',
            boxShadow: (theme) => theme.customShadows?.dropdown ?? theme.shadows[8],
            cursor: 'grabbing',
            userSelect: 'none'
          }}
        >
          <QueuePillContent
            index={activeEntry.index}
            text={activeEntry.item.text}
            canReorder
            isOverlay
          />
        </Box>
      ) : null}
    </DragOverlay>
  )

  return (
    <Box
      role="region"
      aria-label={chatCopy.messageQueue}
      data-phi-prompt-queue="true"
      data-phi-composer-surface-ignore="true"
      sx={{
        px: compact ? 1.25 : 1.5,
        pt: 1,
        pb: 1.25,
        borderBottom: 1,
        borderColor: 'divider',
        bgcolor: (theme) =>
          theme.palette.mode === 'dark' ? 'rgba(255, 255, 255, 0.025)' : 'rgba(15, 42, 48, 0.02)',
        cursor: 'default'
      }}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 1,
          px: 0.5,
          mb: 0.75
        }}
      >
        <Typography
          variant="caption"
          color="text.secondary"
          sx={{ fontSize: '0.78rem', fontWeight: 500, letterSpacing: '0.01em' }}
        >
          {paused
            ? chatCopy.valuePausedResumesAfterANewMessageIsSent(items.length)
            : chatCopy.valueQueued(items.length)}
        </Typography>
        {onClear ? (
          <Button
            size="small"
            variant="text"
            color="inherit"
            onClick={onClear}
            sx={{
              minWidth: 0,
              px: 0.75,
              py: 0.125,
              fontSize: '0.78rem',
              fontWeight: 500,
              lineHeight: 1.4,
              color: 'text.secondary',
              borderRadius: 1,
              '&:hover': {
                color: 'text.primary',
                bgcolor: 'action.hover'
              }
            }}
          >
            {chatCopy.clearQueue}
          </Button>
        ) : null}
      </Box>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis]}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        <SortableContext items={itemIds} strategy={verticalListSortingStrategy}>
          <Stack
            spacing={0.625}
            sx={{
              maxHeight: 210,
              overflowY: 'auto',
              pr: 0.25
            }}
          >
            {items.map((item, index) => (
              <SortableQueuedPromptRow
                key={item.id}
                item={item}
                index={index}
                canReorder={canReorder}
                anyDragging={activeEntry !== null}
                editDisabled={editDisabled}
                sendNowDisabled={sendNowDisabled || sendingId !== null}
                onSendNow={onSendNow ? handleSendNow : undefined}
                onEdit={onEdit}
                onRemove={onRemove}
              />
            ))}
          </Stack>
        </SortableContext>
        {typeof document !== 'undefined' && document.body
          ? createPortal(overlay, document.body)
          : overlay}
      </DndContext>
    </Box>
  )
})
