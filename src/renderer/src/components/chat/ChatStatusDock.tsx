import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Box, ButtonBase, ClickAwayListener, IconButton, Paper, Popper } from '@mui/material'
import { chatCopy } from '../../features/chat/lib/chatCopy'
import { PhiIcons } from '../../icons'
import { agentRunOverviewLabel, type AgentRunOverviewEntry } from '../../lib/agentRunsOverview'
import {
  CAROUSEL_SLIDE_MS,
  carouselSlideMotion,
  type SlideDirection
} from '../../lib/carouselMotion'
import { useUiLanguage } from '../../lib/i18n'
import { todoPillLabel, todoProgress, type TodoProgress } from '../../lib/todoPanel'
import type { TodoSnapshot } from '../../lib/todoTypes'
import { AgentRunsListContent, AgentRunsPillContent } from './AgentRunsOverview'
import { TodoListContent, TodoPillContent } from './TodoStepPanel'
import { useHoverIntent } from './useHoverIntent'

const HOVER_OPEN_DELAY_MS = 120
const HOVER_CLOSE_DELAY_MS = 220
const SLIDE_INTERVAL_MS = 7000
const STATUS_DOCK_MAX_WIDTH = 420

type StatusSlideKind = 'agents' | 'todo'

type StatusCarouselState = {
  active: number
  incoming: number | null
  direction: SlideDirection
  animate: boolean
  show: (next: number, direction?: SlideDirection) => void
}

const slideTrackItemSx = {
  gridColumn: 1,
  gridRow: 1,
  width: '100%',
  minWidth: 0,
  maxHeight: '55vh',
  overflowY: 'auto',
  '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
} as const

const dotBaseSx = {
  p: 0,
  border: 0,
  borderRadius: 999,
  cursor: 'pointer',
  transition: 'width 200ms ease, background-color 200ms ease'
} as const

function normalizeIndex(index: number, count: number): number {
  return ((index % count) + count) % count
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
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
    const timer = window.setInterval(() => show(active + 1, 1), SLIDE_INTERVAL_MS)
    return () => window.clearInterval(timer)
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
  size,
  onClick,
  sx
}: {
  label: string
  flip?: boolean
  size: 'compact' | 'popover'
  onClick: () => void
  sx?: object
}): ReactNode {
  const dimension = size === 'compact' ? 24 : 32
  const iconSize = size === 'compact' ? 14 : 16
  return (
    <IconButton
      size="small"
      aria-label={label}
      onClick={onClick}
      sx={{
        pointerEvents: 'auto',
        flexShrink: 0,
        width: dimension,
        height: dimension,
        bgcolor: 'background.paper',
        border: 1,
        borderColor: 'divider',
        boxShadow: size === 'compact' ? 1 : 2,
        '&:hover': { bgcolor: 'action.hover', borderColor: 'primary.main' },
        ...sx
      }}
    >
      <Box
        component="span"
        sx={{ display: 'inline-flex', transform: flip ? 'rotate(180deg)' : undefined }}
      >
        <PhiIcons.action.back size={iconSize} />
      </Box>
    </IconButton>
  )
}

function CarouselDots({
  labels,
  active,
  size,
  onSelect
}: {
  labels: string[]
  active: number
  size: 'compact' | 'popover'
  onSelect: (index: number) => void
}): ReactNode {
  const dotHeight = size === 'compact' ? 5 : 6
  const activeWidth = size === 'compact' ? 16 : 22
  return (
    <Box
      sx={{
        pointerEvents: 'auto',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: size === 'compact' ? 0.75 : 1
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
            height: dotHeight,
            width: slideIndex === active ? activeWidth : dotHeight,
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
  return progress ? chatCopy.taskListValueCompletedViewDetails(todoPillLabel(progress)) : ''
}

function StatusDockPillBar({
  activeKind,
  runCount,
  progress,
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
  hasCarousel: boolean
  open: boolean
  slideLabels: string[]
  carousel: StatusCarouselState
  onAnchor: (el: HTMLElement | null) => void
  onEnter: () => void
  onLeave: () => void
  onClick: () => void
}): ReactNode {
  const showCompactControls = hasCarousel && !open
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
        {showCompactControls ? (
          <CarouselArrowButton
            size="compact"
            flip
            label={chatCopy.previous}
            onClick={() => carousel.show(carousel.active - 1, -1)}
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
          sx={{
            pointerEvents: 'auto',
            minWidth: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 0.75,
            height: 28,
            maxWidth: `min(${STATUS_DOCK_MAX_WIDTH}px, 100%)`,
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
          {activeKind === 'agents' ? (
            <AgentRunsPillContent count={runCount} />
          ) : progress ? (
            <TodoPillContent progress={progress} />
          ) : null}
        </ButtonBase>
        {showCompactControls ? (
          <CarouselArrowButton
            size="compact"
            label={chatCopy.next}
            onClick={() => carousel.show(carousel.active + 1, 1)}
          />
        ) : null}
      </Box>
      {showCompactControls ? (
        <CarouselDots
          size="compact"
          labels={slideLabels}
          active={carousel.active}
          onSelect={(index) => carousel.show(index, index >= carousel.active ? 1 : -1)}
        />
      ) : null}
    </>
  )
}

function StatusDockPopover({
  open,
  anchor,
  slides,
  slideLabels,
  activeKind,
  runs,
  todoSnapshot,
  progress,
  carousel,
  onEnter,
  onLeave,
  onOpenSession
}: {
  open: boolean
  anchor: HTMLElement | null
  slides: StatusSlideKind[]
  slideLabels: string[]
  activeKind: StatusSlideKind
  runs: AgentRunOverviewEntry[]
  todoSnapshot: TodoSnapshot | undefined
  progress: TodoProgress | undefined
  carousel: StatusCarouselState
  onEnter: () => void
  onLeave: () => void
  onOpenSession: (id: string) => void
}): ReactNode {
  const hasCarousel = slides.length > 1
  return (
    <Popper
      open={open}
      anchorEl={anchor}
      placement="top"
      disablePortal
      modifiers={[{ name: 'offset', options: { offset: [0, 8] } }]}
      sx={{ zIndex: 4, pointerEvents: 'auto' }}
    >
      <Box
        data-phi-status-dock-popover="true"
        onMouseEnter={onEnter}
        onMouseLeave={onLeave}
        sx={{
          position: 'relative',
          width: hasCarousel
            ? `min(${STATUS_DOCK_MAX_WIDTH}px, calc(100vw - 104px))`
            : `min(${STATUS_DOCK_MAX_WIDTH}px, calc(100vw - 32px))`
        }}
      >
        {hasCarousel ? (
          <CarouselArrowButton
            size="popover"
            flip
            label={chatCopy.previous}
            onClick={() => carousel.show(carousel.active - 1, -1)}
            sx={{
              position: 'absolute',
              top: '50%',
              left: -40,
              transform: 'translateY(-50%)',
              zIndex: 2
            }}
          />
        ) : null}
        <Paper elevation={8} sx={{ overflow: 'hidden', borderRadius: 2 }}>
          <Box sx={{ display: 'grid', alignItems: 'stretch', overflow: 'hidden' }}>
            {slides.map((kind, slideIndex) => (
              <Box
                key={kind}
                data-phi-status-dock-slide={kind}
                aria-hidden={slideIndex !== carousel.active}
                inert={slideIndex === carousel.active ? undefined : true}
                sx={{
                  ...slideTrackItemSx,
                  ...carouselSlideMotion(
                    slideIndex,
                    carousel.active,
                    carousel.incoming,
                    carousel.direction,
                    carousel.animate
                  ),
                  zIndex: slideIndex === carousel.active ? 1 : 0,
                  pointerEvents: slideIndex === carousel.active ? 'auto' : 'none'
                }}
              >
                {kind === 'agents' ? (
                  <AgentRunsListContent
                    runs={runs}
                    open={open && activeKind === 'agents'}
                    onOpenSession={onOpenSession}
                  />
                ) : todoSnapshot && progress ? (
                  <TodoListContent snapshot={todoSnapshot} progress={progress} />
                ) : null}
              </Box>
            ))}
          </Box>
          {hasCarousel ? (
            <Box sx={{ pt: 0.25, pb: 1 }}>
              <CarouselDots
                size="popover"
                labels={slideLabels}
                active={carousel.active}
                onSelect={(index) => carousel.show(index, index >= carousel.active ? 1 : -1)}
              />
            </Box>
          ) : null}
        </Paper>
        {hasCarousel ? (
          <CarouselArrowButton
            size="popover"
            label={chatCopy.next}
            onClick={() => carousel.show(carousel.active + 1, 1)}
            sx={{
              position: 'absolute',
              top: '50%',
              right: -40,
              transform: 'translateY(-50%)',
              zIndex: 2
            }}
          />
        ) : null}
      </Box>
    </Popper>
  )
}

type ChatStatusDockProps = {
  runs: AgentRunOverviewEntry[]
  todoSnapshot: TodoSnapshot | undefined
  onOpenSession: (id: string) => void
}

/**
 * Unified floating status dock above the chat composer. When only running agents or only a todo
 * list is present, it shows a single pill and popover. When both exist together, it merges them
 * into a single HomeCarousel-style carousel with left/right arrows and pill dot indicators.
 */
function ChatStatusDock({ runs, todoSnapshot, onOpenSession }: ChatStatusDockProps): ReactNode {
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
            slideLabels={slideLabels}
            activeKind={activeKind}
            runs={runs}
            todoSnapshot={todoSnapshot}
            progress={progress}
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
