import { chatCopy } from '../../features/chat/lib/chatCopy'
import { ThinkingOrb } from '../../features/chat/components/ThinkingOrb'
import { nestedFoldChevronRevealSx } from '../../features/chat/lib/nestedFoldChevronStyles'
import { useUiLanguage } from '../../lib/i18n'
import { splitPhiProtocolSegments } from '../../lib/phiProtocolTags'
import { Box, Collapse, Tooltip, Typography } from '@mui/material'
import { memo, useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { usePersistedExpanded } from '../../lib/tabViewState'
import { PhiIcons } from '../../icons'
import { PhiProtocolBlock } from './PhiProtocolBlock'
import {
  useCollapseResizeNotifier,
  type ChatContentResizeHandler
} from './useCollapseResizeNotifier'
import { TimelineRail } from './TimelineRail'

const ChevronRightIcon = PhiIcons.action.back
const THINKING_SCROLL_MAX_HEIGHT = 240
const AUTO_SCROLL_BOTTOM_THRESHOLD = 24

const THINKING_ROOT_SX = { alignSelf: 'stretch', minWidth: 0 } as const
const THINKING_TOGGLE_BASE_SX = {
  display: 'flex',
  alignItems: 'center',
  gap: 0.75,
  width: '100%',
  minWidth: 0,
  py: 0.5,
  px: 0.5,
  border: 0,
  borderRadius: 1,
  bgcolor: 'transparent',
  fontFamily: 'inherit',
  textAlign: 'left',
  cursor: 'pointer',
  transition: 'color 150ms',
  ...nestedFoldChevronRevealSx,
  '&:hover': { color: 'text.primary' },
  '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' }
} as const
const THINKING_TOGGLE_RUNNING_SX = { ...THINKING_TOGGLE_BASE_SX, color: 'primary.main' } as const
const THINKING_TOGGLE_IDLE_SX = { ...THINKING_TOGGLE_BASE_SX, color: 'text.secondary' } as const
const THINKING_LABEL_SX = { flex: '0 1 auto', minWidth: 0 } as const
const THINKING_CHEVRON_EXPANDED_SX = {
  fontSize: 16,
  flexShrink: 0,
  transform: 'rotate(90deg)'
} as const
const THINKING_CHEVRON_COLLAPSED_SX = {
  fontSize: 16,
  flexShrink: 0,
  transform: 'none'
} as const
const THINKING_RAIL_SX = { py: 1 } as const
const THINKING_SCROLL_SX = {
  maxHeight: THINKING_SCROLL_MAX_HEIGHT,
  overflowY: 'auto',
  pr: 0.75,
  display: 'flex',
  flexDirection: 'column',
  gap: 1
} as const
const THINKING_TEXT_SX = {
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  fontStyle: 'italic',
  color: 'text.secondary',
  textAlign: 'left'
} as const
const THINKING_ICON_DEFAULT_SX = {
  width: 18,
  height: 18,
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center'
} as const

function formatThinkingDuration(durationMs?: number): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) return chatCopy.thinking
  if (durationMs < 1000) return chatCopy.thoughtFor1S

  const totalSeconds = Math.max(1, Math.round(durationMs / 1000))
  if (totalSeconds < 60) return chatCopy.thoughtForValueS(totalSeconds)

  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds > 0
    ? chatCopy.thoughtForValueMValueS(minutes, seconds)
    : chatCopy.thoughtForValueM(minutes)
}

export const ThinkingBlock = memo(function ThinkingBlock({
  persistKey,
  content,
  durationMs,
  isRunning = false,
  onContentResize
}: {
  persistKey?: string
  content: string
  durationMs?: number
  isRunning?: boolean
  onContentResize?: ChatContentResizeHandler
}): ReactNode {
  useUiLanguage()
  const [expanded, setExpanded] = usePersistedExpanded(persistKey, false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const notifyContentResize = useCollapseResizeNotifier(onContentResize)
  const segments = useMemo(
    () => splitPhiProtocolSegments(content, { settled: !isRunning }),
    [content, isRunning]
  )
  const toggle = useCallback((): void => {
    setExpanded((value) => !value)
    notifyContentResize()
  }, [notifyContentResize, setExpanded])
  const label = isRunning ? chatCopy.thinkingInProgress : formatThinkingDuration(durationMs)

  const handleScroll = useCallback((): void => {
    const el = scrollRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    stickToBottomRef.current = distanceFromBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD
  }, [])

  useEffect(() => {
    if (!expanded || !isRunning) return
    const el = scrollRef.current
    if (!el || !stickToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [content, expanded, isRunning])

  return (
    <Box sx={THINKING_ROOT_SX}>
      <Box
        component="button"
        type="button"
        onClick={toggle}
        aria-label={label}
        aria-expanded={expanded}
        data-phi-thinking-status={isRunning ? 'running' : 'complete'}
        sx={isRunning ? THINKING_TOGGLE_RUNNING_SX : THINKING_TOGGLE_IDLE_SX}
      >
        <ThinkingIcon active={isRunning} />
        <Typography component="span" variant="body2" noWrap sx={THINKING_LABEL_SX}>
          {label}
        </Typography>
        <ChevronRightIcon
          className="phi-nested-fold-chevron"
          data-phi-thinking-chevron="true"
          sx={expanded ? THINKING_CHEVRON_EXPANDED_SX : THINKING_CHEVRON_COLLAPSED_SX}
        />
      </Box>
      <Collapse
        in={expanded}
        unmountOnExit
        onEnter={notifyContentResize}
        onEntering={notifyContentResize}
        onEntered={notifyContentResize}
        onExit={notifyContentResize}
        onExiting={notifyContentResize}
        onExited={notifyContentResize}
      >
        <TimelineRail sx={THINKING_RAIL_SX}>
          <Box
            ref={scrollRef}
            onScroll={handleScroll}
            data-phi-thinking-scroll="true"
            sx={THINKING_SCROLL_SX}
          >
            {segments.map((segment, index) =>
              segment.kind === 'protocol' ? (
                <PhiProtocolBlock
                  key={`protocol-${segment.tag}-${index}`}
                  tag={segment.tag}
                  body={segment.body}
                  attributes={segment.attributes}
                  onContentResize={onContentResize}
                />
              ) : (
                <Typography key={`text-${index}`} variant="body2" sx={THINKING_TEXT_SX}>
                  {segment.text}
                </Typography>
              )
            )}
          </Box>
        </TimelineRail>
      </Collapse>
    </Box>
  )
})

const ThinkingIcon = memo(function ThinkingIcon({
  size = 16,
  active = false
}: {
  size?: number
  active?: boolean
}): ReactNode {
  const boxSx = useMemo(
    () =>
      size === 16
        ? THINKING_ICON_DEFAULT_SX
        : {
            width: size + 2,
            height: size + 2,
            flexShrink: 0,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center'
          },
    [size]
  )
  return (
    <Tooltip title={chatCopy.thinking} enterDelay={500}>
      <Box
        component="span"
        role="img"
        aria-label={chatCopy.thinking}
        data-phi-thinking-icon="true"
        sx={boxSx}
      >
        <ThinkingOrb size={size} active={active} />
      </Box>
    </Tooltip>
  )
})
