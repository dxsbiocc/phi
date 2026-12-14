import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import {
  Box,
  ButtonBase,
  ClickAwayListener,
  Paper,
  Popper,
  Tooltip,
  Typography
} from '@mui/material'
import { memo, useEffect, useState, type ReactNode } from 'react'
import { PhiIcons, type PhiIconComponent } from '../../icons'
import {
  isClosedTodoTask,
  todoPillLabel,
  todoProgress,
  todoStatusLabel,
  type TodoProgress
} from '../../lib/todoPanel'
import type {
  TodoPhaseSnapshot,
  TodoRunState,
  TodoSnapshot,
  TodoTaskSnapshot
} from '../../lib/todoTypes'
import { useHoverIntent } from './useHoverIntent'

const TodoIcon = PhiIcons.entity.todo
const TODO_PANEL_MAX_WIDTH = 360

const STATUS_ICON: Record<TodoTaskSnapshot['status'], PhiIconComponent> = {
  pending: PhiIcons.state.pending,
  in_progress: PhiIcons.state.inProgress,
  completed: PhiIcons.state.done,
  abandoned: PhiIcons.state.abandoned,
  blocked: PhiIcons.state.blocked
}

const STATUS_COLOR: Record<TodoTaskSnapshot['status'], string> = {
  pending: 'text.disabled',
  in_progress: 'primary.main',
  completed: 'success.main',
  abandoned: 'text.disabled',
  blocked: 'warning.main'
}

function todoTaskBlockerTooltip(task: TodoTaskSnapshot): string | undefined {
  return task.status === 'blocked' && task.blocker ? chatCopy.blockedValue(task.blocker) : undefined
}

function taskRowPresentation(
  task: TodoTaskSnapshot,
  runState: TodoRunState
): {
  Icon: PhiIconComponent
  color: string
  spin: boolean
  ariaLabel: string
  emphasize: boolean
} {
  if (task.status !== 'in_progress') {
    return {
      Icon: STATUS_ICON[task.status],
      color: STATUS_COLOR[task.status],
      spin: false,
      ariaLabel: todoStatusLabel(task.status),
      emphasize: false
    }
  }
  if (runState === 'running') {
    return {
      Icon: PhiIcons.state.inProgress,
      color: 'primary.main',
      spin: true,
      ariaLabel: todoStatusLabel('in_progress'),
      emphasize: true
    }
  }
  if (runState === 'awaiting_user') {
    return {
      Icon: PhiIcons.state.blocked,
      color: 'warning.main',
      spin: false,
      ariaLabel: chatCopy.awaitingConfirmation,
      emphasize: true
    }
  }
  if (runState === 'paused') {
    return {
      Icon: PhiIcons.state.pending,
      color: 'text.secondary',
      spin: false,
      ariaLabel: chatCopy.paused,
      emphasize: false
    }
  }
  if (runState === 'failed') {
    return {
      Icon: PhiIcons.state.failed,
      color: 'error.main',
      spin: false,
      ariaLabel: chatCopy.failed,
      emphasize: true
    }
  }
  if (runState === 'interrupted') {
    return {
      Icon: PhiIcons.state.interrupted,
      color: 'warning.main',
      spin: false,
      ariaLabel: chatCopy.interrupted,
      emphasize: true
    }
  }
  return {
    Icon: PhiIcons.state.pending,
    color: 'text.secondary',
    spin: false,
    ariaLabel: chatCopy.incomplete,
    emphasize: false
  }
}

function TodoTaskRow({
  task,
  runState
}: {
  task: TodoTaskSnapshot
  runState: TodoRunState
}): ReactNode {
  useUiLanguage()
  const presentation = taskRowPresentation(task, runState)
  const StatusIcon = presentation.Icon
  const closed = isClosedTodoTask(task)
  const blockerTooltip = todoTaskBlockerTooltip(task)

  const row = (
    <Box
      component="li"
      sx={{
        listStyle: 'none',
        display: 'flex',
        alignItems: 'flex-start',
        gap: 0.75,
        minWidth: 0
      }}
    >
      <StatusIcon
        aria-label={presentation.ariaLabel}
        sx={{
          fontSize: 14,
          mt: '3px',
          flexShrink: 0,
          color: presentation.color,
          '@keyframes phi-todo-spin': { to: { transform: 'rotate(360deg)' } },
          '@media (prefers-reduced-motion: no-preference)': {
            animation: presentation.spin ? 'phi-todo-spin 1.1s linear infinite' : 'none'
          }
        }}
      />
      <Typography
        variant="body2"
        sx={{
          minWidth: 0,
          overflowWrap: 'anywhere',
          color: closed ? 'text.disabled' : 'text.primary',
          textDecoration: closed ? 'line-through' : 'none',
          fontWeight: presentation.emphasize ? 600 : 400
        }}
      >
        {task.content}
      </Typography>
    </Box>
  )

  return blockerTooltip ? (
    <Tooltip title={blockerTooltip} enterDelay={400} placement="left">
      {row}
    </Tooltip>
  ) : (
    row
  )
}

function TodoPhaseSection({
  phase,
  runState,
  showHeader,
  isFirst
}: {
  phase: TodoPhaseSnapshot
  runState: TodoRunState
  showHeader: boolean
  isFirst: boolean
}): ReactNode {
  useUiLanguage()
  if (phase.tasks.length === 0) return null
  return (
    <Box component="li" sx={{ listStyle: 'none' }}>
      {showHeader ? (
        <Typography
          variant="caption"
          component="div"
          sx={{
            px: 1,
            pt: isFirst ? 0.25 : 1,
            pb: 0.25,
            color: 'text.secondary',
            fontWeight: 600
          }}
        >
          {phase.name}
        </Typography>
      ) : null}
      <Box
        component="ul"
        sx={{ m: 0, p: 0, px: 1, display: 'flex', flexDirection: 'column', gap: 0.5 }}
      >
        {phase.tasks.map((task, index) => (
          // Task content is the stablest identity the tool exposes; ops rewrite phases wholesale.
          <TodoTaskRow
            key={`${phase.name}-${index}-${task.content}`}
            task={task}
            runState={runState}
          />
        ))}
      </Box>
    </Box>
  )
}

function pillPresentation(
  progress: TodoProgress,
  runState: TodoRunState
): { Icon: PhiIconComponent; color: string; spin: boolean } {
  const allDone = progress.total > 0 && progress.completed === progress.total
  if (allDone) return { Icon: TodoIcon, color: 'success.main', spin: false }
  if (runState === 'awaiting_user') {
    return { Icon: PhiIcons.state.blocked, color: 'warning.main', spin: false }
  }
  if (runState === 'paused') {
    return { Icon: TodoIcon, color: 'text.secondary', spin: false }
  }
  if (runState === 'failed') {
    return { Icon: PhiIcons.state.failed, color: 'error.main', spin: false }
  }
  if (runState === 'interrupted') {
    return { Icon: PhiIcons.state.interrupted, color: 'warning.main', spin: false }
  }
  if (runState === 'completed') {
    if (!progress.currentTask) {
      return { Icon: PhiIcons.state.blocked, color: 'warning.main', spin: false }
    }
    return { Icon: TodoIcon, color: 'text.secondary', spin: false }
  }
  const inProgress = progress.currentTask?.status === 'in_progress'
  if (inProgress) {
    return { Icon: PhiIcons.state.inProgress, color: 'primary.main', spin: true }
  }
  const blocked = !progress.currentTask || progress.currentTask.status === 'blocked'
  if (blocked) {
    return { Icon: PhiIcons.state.blocked, color: 'warning.main', spin: false }
  }
  return { Icon: TodoIcon, color: 'primary.main', spin: false }
}

export function TodoPillContent({
  progress,
  runState = 'running'
}: {
  progress: TodoProgress
  runState?: TodoRunState
}): ReactNode {
  useUiLanguage()
  const { Icon: PillIcon, color: iconColor, spin } = pillPresentation(progress, runState)
  const label = todoPillLabel(progress, runState)
  return (
    <>
      <PillIcon
        sx={{
          fontSize: 14,
          flexShrink: 0,
          color: iconColor,
          '@keyframes phi-todo-spin': { to: { transform: 'rotate(360deg)' } },
          '@media (prefers-reduced-motion: no-preference)': {
            animation: spin ? 'phi-todo-spin 1.1s linear infinite' : 'none'
          }
        }}
      />
      <Typography variant="caption" noWrap sx={{ fontWeight: 600, lineHeight: 1, minWidth: 0 }}>
        {label}
      </Typography>
    </>
  )
}

export function TodoListContent({
  snapshot,
  runState = 'running'
}: {
  snapshot: TodoSnapshot
  runState?: TodoRunState
}): ReactNode {
  useUiLanguage()
  return (
    <Box sx={{ p: 0.75, textAlign: 'left' }}>
      <Box component="ul" sx={{ m: 0, p: 0, py: 0.25, display: 'flex', flexDirection: 'column' }}>
        {snapshot.phases.map((phase, index) => (
          <TodoPhaseSection
            key={phase.name}
            phase={phase}
            runState={runState}
            showHeader={snapshot.phases.length > 1}
            isFirst={index === 0}
          />
        ))}
      </Box>
    </Box>
  )
}

type TodoStepPanelProps = {
  snapshot: TodoSnapshot | undefined
  runState?: TodoRunState
}

/**
 * A small pill centered above the composer showing progress through the main agent's current
 * todo list. Resting the pointer on it, or clicking it, opens the full checklist above the pill,
 * grouped by phase. Renders nothing while there is no todo list yet.
 */
function TodoStepPanel({ snapshot, runState = 'running' }: TodoStepPanelProps): ReactNode {
  useUiLanguage()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [pinned, setPinned] = useState(false)
  const hover = useHoverIntent({ openDelayMs: 120, closeDelayMs: 220 })
  const progress = snapshot ? todoProgress(snapshot) : undefined
  const open = (hover.hovering || pinned) && !!progress && progress.total > 0
  const { reset: resetHover } = hover

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setPinned(false)
      resetHover()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, resetHover])

  if (!snapshot || !progress || progress.total === 0) return null

  const close = (): void => {
    setPinned(false)
    resetHover()
  }

  return (
    <ClickAwayListener onClickAway={close}>
      <Box sx={{ display: 'contents' }}>
        <ButtonBase
          ref={setAnchor}
          onMouseEnter={hover.onEnter}
          onMouseLeave={hover.onLeave}
          onClick={() => {
            if (pinned) {
              close()
              return
            }
            setPinned(true)
          }}
          aria-haspopup="true"
          aria-expanded={open}
          aria-label={chatCopy.taskListValueCompletedViewDetails(
            `${progress.completed}/${progress.total}`
          )}
          sx={{
            pointerEvents: 'auto',
            minWidth: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 0.75,
            height: 28,
            maxWidth: `min(${TODO_PANEL_MAX_WIDTH}px, 100%)`,
            px: 1.25,
            borderRadius: 14,
            color: 'text.primary',
            bgcolor: 'background.paper',
            border: 1,
            borderColor: open ? 'primary.main' : 'divider',
            boxShadow: 1,
            '&:hover': { borderColor: 'primary.main' },
            '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' }
          }}
        >
          <TodoPillContent progress={progress} runState={runState} />
        </ButtonBase>
        <Popper
          open={open}
          anchorEl={anchor}
          placement="top"
          disablePortal
          modifiers={[{ name: 'offset', options: { offset: [0, 8] } }]}
          sx={{ zIndex: 4, pointerEvents: 'auto' }}
        >
          <Paper
            elevation={8}
            onMouseEnter={hover.onEnter}
            onMouseLeave={hover.onLeave}
            sx={{
              width: `min(${TODO_PANEL_MAX_WIDTH}px, calc(100vw - 32px))`,
              maxHeight: '60vh',
              overflowY: 'auto'
            }}
          >
            <TodoListContent snapshot={snapshot} runState={runState} />
          </Paper>
        </Popper>
      </Box>
    </ClickAwayListener>
  )
}

export default memo(TodoStepPanel)
