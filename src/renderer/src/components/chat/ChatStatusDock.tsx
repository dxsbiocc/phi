import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Box, ButtonBase, ClickAwayListener, IconButton, Paper, Popper } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { chatCopy } from '../../features/chat/lib/chatCopy'
import { PhiIcons } from '../../icons'
import { agentRunOverviewLabel, type AgentRunOverviewEntry } from '../../lib/agentRunsOverview'
import {
  CAROUSEL_SLIDE_MS,
  carouselSlideMotion,
  type SlideDirection
} from '../../lib/carouselMotion'
import { useUiLanguage } from '../../lib/i18n'
import { prefersReducedMotion } from '../../lib/motionTokens'
import { todoProgress, type TodoProgress } from '../../lib/todoPanel'
import type { TodoRunState, TodoSnapshot } from '../../lib/todoTypes'
import { AgentRunsListContent, AgentRunsPillContent } from './AgentRunsOverview'
import { composerPillGlassStyles, composerPopupPaperSx } from './composerControlStyles'
import { TodoListContent, TodoPillContent } from './TodoStepPanel'
import { useHoverIntent } from './useHoverIntent'

const HOVER_OPEN_DELAY_MS = 120
const HOVER_CLOSE_DELAY_MS = 220
const SLIDE_INTERVAL_MS = 7000
const STATUS_DOCK_PILL_WIDTH = 180
const STATUS_DOCK_POPOVER_MAX_WIDTH = 420
const STATUS_DOCK_POPOVER_PAPER_SX = composerPopupPaperSx({ overflow: 'hidden', borderRadius: 2 })

type StatusSlideKind = 'agents' | 'todo'

type StatusCarouselState = {
  active: number
  incoming: number | null
  direction: SlideDirection
  animate: boolean
  show: (next: number, direction?: SlideDirection) => void
}

const slideTrackItemSx = {
  width: '100%',
  minWidth: 0,
  maxHeight: '55vh',
  overflowX: 'hidden',
  overflowY: 'auto',
  '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
} as const

const dotBaseSx = {
  p: 0,
  border: 0,
  borderRadius: 999,
  cursor: 'pointer',
  width: 16,
  height: 5,
  transformOrigin: 'center',
  transition: 'transform 200ms ease, background-color 200ms ease'
} as const

function normalizeIndex(index: number, count: number): number {
  return ((index % count) + count) % count
}

function useStatusCarousel(count: number, paused: boolean): StatusCarouselState {
  const [active, setActive] = useState(0)
  const [incoming, setIncoming] = useState<number | null>(null)
  const [direction, setDirection] = useState<SlideDirection>(1)
  const [animate, setAnimate] = useState(false)
  const lockedRef = useRef(false)

  useEffect(() => {
    if (incoming === null) return
    let cancelled = false
    const frame = window.requestAnimationFrame(() => {
      if (cancelled) return
      lockedRef.current = true
      setActive(incoming)
      setIncoming(null)
      setAnimate(true)
    })
    return () => {
      cancelled = true
      window.cancelAnimationFrame(frame)
    }
  }, [incoming])

  useEffect(() => {
    if (!animate) return
    const timer = window.setTimeout(() => {
      lockedRef.current = false
    }, CAROUSEL_SLIDE_MS)
    return () => window.clearTimeout(timer)
  }, [animate, active])

  const show = useCallback(
    (next: number, nextDirection: SlideDirection = 1): void => {
      if (count < 2) return
      const normalized = normalizeIndex(next, count)
      const current = normalizeIndex(active, count)
      if (normalized === current || incoming !== null || lockedRef.current) return
      if (prefersReducedMotion()) {
        setActive(normalized)
        setAnimate(false)
        return
      }
      setDirection(nextDirection)
      setAnimate(false)
      setIncoming(normalized)
    },
    [active, count, incoming]
  )

  useEffect(() => {
    if (paused || count < 2 || prefersReducedMotion()) return
    const timer = window.setTimeout(() => show(active + 1, 1), SLIDE_INTERVAL_MS)
    return () => window.clearTimeout(timer)
  }, [active, count, paused, show])

  return {
    active: count < 2 ? 0 : normalizeIndex(active, count),
    incoming: count < 2 ? null : incoming,
    direction,
    animate: count < 2 ? false : animate,
    show
  }
}

function CarouselArrowButton({
  label,
  flip,
  onClick,
  onMouseEnter,
  onMouseLeave
}: {
  label: string
  flip?: boolean
  onClick: () => void
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}): ReactNode {
  return (
    <IconButton
      size="small"
      aria-label={label}
      onClick={onClick}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      sx={(theme) => ({
        ...composerPillGlassStyles(theme),
        pointerEvents: 'auto',
        flexShrink: 0,
        width: 24,
        height: 24,
        border: 1,
        borderColor: 'divider',
        '&:hover': {
          bgcolor: alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.56 : 0.78),
          borderColor: 'primary.main'
        }
      })}
    >
      <Box
        component="span"
        sx={{ display: 'inline-flex', transform: flip ? 'rotate(180deg)' : undefined }}
      >
        <PhiIcons.action.back size={14} />
      </Box>
    </IconButton>
  )
}

function CarouselDots({
  labels,
  active,
  onSelect,
  onMouseEnter,
  onMouseLeave
}: {
  labels: string[]
  active: number
  onSelect: (index: number) => void
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}): ReactNode {
  return (
    <Box
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      sx={{
        pointerEvents: 'auto',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 0.75
      }}
    >
      {labels.map((label, slideIndex) => (
        <Box
          key={label}
          component="button"
          type="button"
          aria-label={label}
          aria-current={slideIndex === active ? 'true' : undefined}
          onClick={() => onSelect(slideIndex)}
          sx={{
            ...dotBaseSx,
            transform: slideIndex === active ? 'scaleX(1)' : 'scaleX(0.3125)',
            bgcolor: slideIndex === active ? 'primary.main' : 'action.disabled'
          }}
        />
      ))}
    </Box>
  )
}

function pillAriaLabel(
  kind: StatusSlideKind,
  runCount: number,
  progress: TodoProgress | undefined
): string {
  if (kind === 'agents') return chatCopy.valueViewDetails(agentRunOverviewLabel(runCount))
  return progress
    ? chatCopy.taskListValueCompletedViewDetails(`${progress.completed}/${progress.total}`)
    : ''
}

function StatusDockPillBar({
  activeKind,
  runCount,
  progress,
  todoRunState,
  hasCarousel,
  open,
  slideLabels,
  carousel,
  onAnchor,
  onEnter,
  onLeave,
  onClick
}: {
  activeKind: StatusSlideKind
  runCount: number
  progress: TodoProgress | undefined
  todoRunState: TodoRunState
  hasCarousel: boolean
  open: boolean
  slideLabels: string[]
  carousel: StatusCarouselState
  onAnchor: (el: HTMLElement | null) => void
  onEnter: () => void
  onLeave: () => void
  onClick: () => void
}): ReactNode {
  const keepPopoverEnter = open ? onEnter : undefined
  const keepPopoverLeave = open ? onLeave : undefined
  return (
    <>
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 0.75,
          maxWidth: '100%'
        }}
      >
        {hasCarousel ? (
          <CarouselArrowButton
            flip
            label={chatCopy.previous}
            onClick={() => carousel.show(carousel.active - 1, -1)}
            onMouseEnter={keepPopoverEnter}
            onMouseLeave={keepPopoverLeave}
          />
        ) : null}
        <ButtonBase
          ref={onAnchor}
          data-phi-status-dock-pill={activeKind}
          onMouseEnter={onEnter}
          onMouseLeave={onLeave}
          onClick={onClick}
          aria-haspopup="true"
          aria-expanded={open}
          aria-label={pillAriaLabel(activeKind, runCount, progress)}
          sx={(theme) => ({
            ...composerPillGlassStyles(theme),
            pointerEvents: 'auto',
            minWidth: 0,
            maxWidth: '100%',
            overflow: 'hidden',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 0.75,
            width: `min(${STATUS_DOCK_PILL_WIDTH}px, calc(100cqw - 112px), calc(100vw - 180px))`,
            height: 28,
            px: 1.25,
            borderRadius: 14,
            color: 'text.primary',
            border: 1,
            borderColor: open ? 'primary.main' : 'divider',
            '&:hover': { borderColor: 'primary.main' },
            '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' }
          })}
        >
          {activeKind === 'agents' ? (
            <AgentRunsPillContent count={runCount} />
          ) : progress ? (
            <TodoPillContent progress={progress} runState={todoRunState} />
          ) : null}
        </ButtonBase>
        {hasCarousel ? (
          <CarouselArrowButton
            label={chatCopy.next}
            onClick={() => carousel.show(carousel.active + 1, 1)}
            onMouseEnter={keepPopoverEnter}
            onMouseLeave={keepPopoverLeave}
          />
        ) : null}
      </Box>
      {hasCarousel ? (
        <CarouselDots
          labels={slideLabels}
          active={carousel.active}
          onSelect={(index) => carousel.show(index, index >= carousel.active ? 1 : -1)}
          onMouseEnter={keepPopoverEnter}
          onMouseLeave={keepPopoverLeave}
        />
      ) : null}
    </>
  )
}

function StatusDockPopover({
  open,
  anchor,
  slides,
  activeKind,
  runs,
  todoSnapshot,
  todoRunState,
  carousel,
  onEnter,
  onLeave,
  onOpenSession
}: {
  open: boolean
  anchor: HTMLElement | null
  slides: StatusSlideKind[]
  activeKind: StatusSlideKind
  runs: AgentRunOverviewEntry[]
  todoSnapshot: TodoSnapshot | undefined
  todoRunState: TodoRunState
  carousel: StatusCarouselState
  onEnter: () => void
  onLeave: () => void
  onOpenSession: (id: string) => void
}): ReactNode {
  return (
    <Popper
      open={open}
      anchorEl={anchor}
      placement="top"
      disablePortal
      modifiers={[{ name: 'offset', options: { offset: [0, 0] } }]}
      sx={{ zIndex: 4, pointerEvents: 'auto' }}
    >
      <Box
        data-phi-status-dock-popover="true"
        onMouseEnter={onEnter}
        onMouseLeave={onLeave}
        sx={{
          position: 'relative',
          pb: 1,
          width: `min(${STATUS_DOCK_POPOVER_MAX_WIDTH}px, calc(100cqw - 32px), calc(100vw - 32px))`
        }}
      >
        <Paper elevation={0} sx={STATUS_DOCK_POPOVER_PAPER_SX}>
          <Box sx={{ position: 'relative', overflow: 'hidden' }}>
            {slides.map((kind, slideIndex) => {
              const isActive = slideIndex === carousel.active
              return (
                <Box
                  key={kind}
                  data-phi-status-dock-slide={kind}
                  aria-hidden={!isActive}
                  inert={isActive ? undefined : true}
                  sx={{
                    ...slideTrackItemSx,
                    position: isActive ? 'relative' : 'absolute',
                    ...(isActive ? {} : { top: 0, left: 0, right: 0 }),
                    ...carouselSlideMotion(
                      slideIndex,
                      carousel.active,
                      carousel.incoming,
                      carousel.direction,
                      carousel.animate
                    ),
                    zIndex: isActive ? 1 : 0,
                    pointerEvents: isActive ? 'auto' : 'none'
                  }}
                >
                  {kind === 'agents' ? (
                    <AgentRunsListContent
                      runs={runs}
                      open={open && activeKind === 'agents'}
                      onOpenSession={onOpenSession}
                    />
                  ) : todoSnapshot ? (
                    <TodoListContent snapshot={todoSnapshot} runState={todoRunState} />
                  ) : null}
                </Box>
              )
            })}
          </Box>
        </Paper>
      </Box>
    </Popper>
  )
}

type ChatStatusDockProps = {
  runs: AgentRunOverviewEntry[]
  todoSnapshot: TodoSnapshot | undefined
  todoRunState: TodoRunState
  onOpenSession: (id: string) => void
}

/**
 * Unified floating status dock above the chat composer. When only running agents or only a todo
 * list is present, it shows a single pill and popover. When both exist together, it merges them
 * into a single HomeCarousel-style carousel with left/right arrows and pill dot indicators.
 */
function ChatStatusDock({
  runs,
  todoSnapshot,
  todoRunState,
  onOpenSession
}: ChatStatusDockProps): ReactNode {
  useUiLanguage()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [pinned, setPinned] = useState(false)
  const [focused, setFocused] = useState(false)
  const hover = useHoverIntent({
    openDelayMs: HOVER_OPEN_DELAY_MS,
    closeDelayMs: HOVER_CLOSE_DELAY_MS
  })

  const progress = useMemo(
    () => (todoSnapshot ? todoProgress(todoSnapshot) : undefined),
    [todoSnapshot]
  )
  const slides = useMemo<StatusSlideKind[]>(() => {
    const next: StatusSlideKind[] = []
    if (runs.length > 0) next.push('agents')
    if (todoSnapshot && progress && progress.total > 0) next.push('todo')
    return next
  }, [runs.length, todoSnapshot, progress])

  const hasCarousel = slides.length > 1
  const open = (hover.hovering || pinned) && slides.length > 0
  const { reset: resetHover } = hover
  const carousel = useStatusCarousel(slides.length, open || focused)

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setPinned(false)
        resetHover()
      } else if (hasCarousel && event.key === 'ArrowLeft') {
        carousel.show(carousel.active - 1, -1)
      } else if (hasCarousel && event.key === 'ArrowRight') {
        carousel.show(carousel.active + 1, 1)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [carousel, hasCarousel, open, resetHover])

  if (slides.length === 0) return null

  const activeKind = slides[carousel.active] ?? slides[0]
  const slideLabels = slides.map((kind) =>
    kind === 'agents' ? chatCopy.runningAgents : chatCopy.taskList.replace(/\s*·\s*$/, '')
  )

  const close = (): void => {
    setPinned(false)
    resetHover()
  }

  const handlePillClick = (): void => {
    if (!hasCarousel && activeKind === 'agents' && runs.length === 1) {
      close()
      onOpenSession(runs[0].id)
      return
    }
    if (pinned) {
      close()
      return
    }
    setPinned(true)
  }

  return (
    <Box
      data-phi-chat-status-dock="true"
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      sx={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 12,
        zIndex: 3,
        px: '56px',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 0.5,
        pointerEvents: 'none'
      }}
    >
      <ClickAwayListener onClickAway={close}>
        <Box
          sx={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 0.5,
            maxWidth: '100%'
          }}
        >
          <StatusDockPillBar
            activeKind={activeKind}
            runCount={runs.length}
            progress={progress}
            todoRunState={todoRunState}
            hasCarousel={hasCarousel}
            open={open}
            slideLabels={slideLabels}
            carousel={carousel}
            onAnchor={setAnchor}
            onEnter={hover.onEnter}
            onLeave={hover.onLeave}
            onClick={handlePillClick}
          />
          <StatusDockPopover
            open={open}
            anchor={anchor}
            slides={slides}
            activeKind={activeKind}
            runs={runs}
            todoSnapshot={todoSnapshot}
            todoRunState={todoRunState}
            carousel={carousel}
            onEnter={hover.onEnter}
            onLeave={hover.onLeave}
            onOpenSession={(id) => {
              close()
              onOpenSession(id)
            }}
          />
        </Box>
      </ClickAwayListener>
    </Box>
  )
}

export default memo(ChatStatusDock)
