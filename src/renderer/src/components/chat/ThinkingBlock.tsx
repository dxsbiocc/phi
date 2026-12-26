import { chatCopy } from '../../features/chat/lib/chatCopy'
import { ThinkingOrb } from '../../features/chat/components/ThinkingOrb'
import { nestedFoldChevronRevealSx } from '../../features/chat/lib/nestedFoldChevronStyles'
import { useUiLanguage } from '../../lib/i18n'
import {
  resolveStreamingProtocolSegments,
  type PhiProtocolSegment,
  type StreamingProtocolCacheState
} from '../../lib/phiProtocolTags'
import { Box, Collapse, Tooltip, Typography } from '@mui/material'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
const THINKING_CHUNK_TARGET_CHARS = 2_048
const THINKING_CHUNK_HARD_MAX_CHARS = 4_096
const EMPTY_PROTOCOL_SEGMENTS: readonly PhiProtocolSegment[] = Object.freeze([])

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
const THINKING_CHUNKS_BOX_SX = { minWidth: 0 } as const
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

/* eslint-disable react-refresh/only-export-components -- Re-exported for streaming thinking tests. */
export {
  resolveStreamingProtocolSegments as resolveStreamingThinkingSegments,
  type StreamingProtocolCacheState
}
/* eslint-enable react-refresh/only-export-components */

export interface StreamingThinkingChunkState {
  readonly source: string
  readonly frozenChunks: readonly string[]
  readonly tailOffset: number
  readonly chunks: readonly string[]
}

function matchesAppendAnchors(
  text: string,
  previous: StreamingThinkingChunkState,
  appendOnlyHint: boolean
): boolean {
  const prevLen = previous.source.length
  if (previous.tailOffset > text.length || text.length < prevLen) return false
  if (prevLen === 0) return true
  if (
    text.charCodeAt(0) !== previous.source.charCodeAt(0) ||
    text.charCodeAt(prevLen - 1) !== previous.source.charCodeAt(prevLen - 1) ||
    (previous.tailOffset < prevLen &&
      text.charCodeAt(previous.tailOffset) !== previous.source.charCodeAt(previous.tailOffset))
  ) {
    return false
  }
  return appendOnlyHint ? true : text.startsWith(previous.source)
}

function findNextChunkBreak(
  text: string,
  fromOffset: number,
  targetChars: number,
  hardMaxChars: number
): { chunkEnd: number; nextOffset: number } | null {
  const remaining = text.length - fromOffset
  if (remaining <= targetChars) return null
  const searchStart = fromOffset + targetChars
  const hardLimit = Math.min(text.length, fromOffset + hardMaxChars)
  const nlIdx = text.indexOf('\n', searchStart)
  if (nlIdx !== -1 && nlIdx < hardLimit) {
    return { chunkEnd: nlIdx, nextOffset: nlIdx + 1 }
  }
  if (remaining <= hardMaxChars) return null
  let cut = fromOffset + hardMaxChars
  const prevCode = text.charCodeAt(cut - 1)
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    cut -= 1
  }
  return { chunkEnd: cut, nextOffset: cut }
}

/**
 * Incrementally partitions long streaming thinking text into frozen ~2KB newline-aligned
 * prefix chunks + 1 active tail chunk in O(delta) time when `text` appends to `previous.source`.
 * Keeps React reconciliation and Chromium LayoutNG reflow O(1) per frame on 60KB+ streams.
 */
// eslint-disable-next-line react-refresh/only-export-components -- Pure helper exported for streaming thinking chunk tests.
export function splitStreamingThinkingChunks(
  text: string,
  previous?: StreamingThinkingChunkState | null,
  targetChars = THINKING_CHUNK_TARGET_CHARS,
  hardMaxChars = THINKING_CHUNK_HARD_MAX_CHARS,
  appendOnlyHint = false
): StreamingThinkingChunkState {
  if (text.length <= targetChars) {
    const single = text.length > 0 ? [text] : []
    return { source: text, frozenChunks: [], tailOffset: 0, chunks: single }
  }
  if (previous && previous.source === text) {
    return previous
  }
  const canAppend =
    previous !== null &&
    previous !== undefined &&
    matchesAppendAnchors(text, previous, appendOnlyHint)

  const frozen = canAppend ? previous.frozenChunks.slice() : []
  let cursor = canAppend ? previous.tailOffset : 0

  while (cursor < text.length) {
    const split = findNextChunkBreak(text, cursor, targetChars, hardMaxChars)
    if (!split) break
    frozen.push(text.slice(cursor, split.chunkEnd))
    cursor = split.nextOffset
  }

  const tail = text.slice(cursor)
  const chunks = frozen.length === 0 ? [tail] : [...frozen, tail]
  return {
    source: text,
    frozenChunks: frozen,
    tailOffset: cursor,
    chunks
  }
}

const ThinkingTextChunk = memo(function ThinkingTextChunk({ text }: { text: string }): ReactNode {
  return (
    <Typography component="div" variant="body2" sx={THINKING_TEXT_SX}>
      {text}
    </Typography>
  )
})

const ThinkingTextSegment = memo(function ThinkingTextSegment({
  text,
  isRunning
}: {
  text: string
  isRunning: boolean
}): ReactNode {
  const cacheRef = useRef<{
    wasRunning: boolean
    state: StreamingThinkingChunkState
  } | null>(null)
  /* eslint-disable react-hooks/refs -- Intentional render-time incremental chunk cache for streaming thinking text. */
  const prev = cacheRef.current
  const state = splitStreamingThinkingChunks(
    text,
    prev?.state ?? null,
    THINKING_CHUNK_TARGET_CHARS,
    THINKING_CHUNK_HARD_MAX_CHARS,
    isRunning && prev?.wasRunning === true
  )
  cacheRef.current = { wasRunning: isRunning, state }
  /* eslint-enable react-hooks/refs */
  if (state.chunks.length <= 1) {
    return (
      <Typography variant="body2" sx={THINKING_TEXT_SX}>
        {text}
      </Typography>
    )
  }
  return (
    <Box sx={THINKING_CHUNKS_BOX_SX}>
      {state.chunks.map((chunk, chunkIndex) => (
        <ThinkingTextChunk key={chunkIndex} text={chunk} />
      ))}
    </Box>
  )
})

const ThinkingToggleHeader = memo(function ThinkingToggleHeader({
  expanded,
  isRunning,
  label,
  iconLabel,
  onToggle
}: {
  expanded: boolean
  isRunning: boolean
  label: string
  iconLabel: string
  onToggle: () => void
}): ReactNode {
  return (
    <Box
      component="button"
      type="button"
      onClick={onToggle}
      aria-label={label}
      aria-expanded={expanded}
      data-phi-thinking-status={isRunning ? 'running' : 'complete'}
      sx={isRunning ? THINKING_TOGGLE_RUNNING_SX : THINKING_TOGGLE_IDLE_SX}
    >
      <ThinkingIcon active={isRunning} label={iconLabel} />
      <Typography component="span" variant="body2" noWrap sx={THINKING_LABEL_SX}>
        {label}
      </Typography>
      <ChevronRightIcon
        className="phi-nested-fold-chevron"
        data-phi-thinking-chevron="true"
        sx={expanded ? THINKING_CHEVRON_EXPANDED_SX : THINKING_CHEVRON_COLLAPSED_SX}
      />
    </Box>
  )
})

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
  const [isExiting, setIsExiting] = useState(false)
  const expandedRef = useRef(expanded)
  useEffect(() => {
    expandedRef.current = expanded
  }, [expanded])
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const notifyContentResize = useCollapseResizeNotifier(onContentResize)
  const shouldRenderBody = expanded || isExiting
  const protocolCacheRef = useRef<StreamingProtocolCacheState | null>(null)
  /* eslint-disable react-hooks/refs -- Intentional render-time incremental cache for streaming protocol segments. */
  const segments = useMemo(() => {
    if (!shouldRenderBody) return EMPTY_PROTOCOL_SEGMENTS
    const resolved = resolveStreamingProtocolSegments(content, isRunning, protocolCacheRef.current)
    protocolCacheRef.current = resolved
    return resolved.segments
  }, [content, isRunning, shouldRenderBody])
  /* eslint-enable react-hooks/refs */
  const toggle = useCallback((): void => {
    const wasExpanded = expandedRef.current
    if (wasExpanded) setIsExiting(true)
    setExpanded(!wasExpanded)
    notifyContentResize()
  }, [notifyContentResize, setExpanded])
  const handleExited = useCallback((): void => {
    setIsExiting(false)
    notifyContentResize()
  }, [notifyContentResize])
  const label = isRunning ? chatCopy.thinkingInProgress : formatThinkingDuration(durationMs)
  const iconLabel = chatCopy.thinking

  const handleScroll = useCallback((): void => {
    const el = scrollRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    stickToBottomRef.current = distanceFromBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD
  }, [])

  useEffect(() => {
    if (!expanded || !isRunning) return undefined
    const el = scrollRef.current
    if (!el || !stickToBottomRef.current) return undefined
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      el.scrollTop = el.scrollHeight
      return undefined
    }
    const frame = window.requestAnimationFrame(() => {
      const current = scrollRef.current
      if (current && stickToBottomRef.current) {
        current.scrollTop = current.scrollHeight
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [content, expanded, isRunning])

  return (
    <Box sx={THINKING_ROOT_SX}>
      <ThinkingToggleHeader
        expanded={expanded}
        isRunning={isRunning}
        label={label}
        iconLabel={iconLabel}
        onToggle={toggle}
      />
      {shouldRenderBody ? (
        <Collapse
          in={expanded}
          unmountOnExit
          onEnter={notifyContentResize}
          onEntering={notifyContentResize}
          onEntered={notifyContentResize}
          onExit={notifyContentResize}
          onExiting={notifyContentResize}
          onExited={handleExited}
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
                  <ThinkingTextSegment
                    key={`text-${index}`}
                    text={segment.text}
                    isRunning={isRunning}
                  />
                )
              )}
            </Box>
          </TimelineRail>
        </Collapse>
      ) : null}
    </Box>
  )
})

const ThinkingIcon = memo(function ThinkingIcon({
  size = 16,
  active = false,
  label
}: {
  size?: number
  active?: boolean
  label: string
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
    <Tooltip title={label} enterDelay={500}>
      <Box component="span" role="img" aria-label={label} data-phi-thinking-icon="true" sx={boxSx}>
        <ThinkingOrb size={size} active={active} />
      </Box>
    </Tooltip>
  )
})
