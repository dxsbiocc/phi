import { chatCopy } from '../../features/chat/lib/chatCopy'
import { ThinkingOrb } from '../../features/chat/components/ThinkingOrb'
import { nestedFoldChevronRevealSx } from '../../features/chat/lib/nestedFoldChevronStyles'
import { useUiLanguage } from '../../lib/i18n'
import { splitPhiProtocolSegments, type PhiProtocolSegment } from '../../lib/phiProtocolTags'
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

const THINKING_TEXT_SX = {
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  fontStyle: 'italic',
  color: 'text.secondary',
  textAlign: 'left'
} as const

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

function hasPhiPrefixFrom(text: string, fromIndex: number): boolean {
  let idx = text.indexOf('<', Math.max(0, fromIndex))
  const limit = text.length - 4
  while (idx !== -1 && idx <= limit) {
    if (
      (text.charCodeAt(idx + 1) | 32) === 112 /* p */ &&
      (text.charCodeAt(idx + 2) | 32) === 104 /* h */ &&
      (text.charCodeAt(idx + 3) | 32) === 105 /* i */
    ) {
      return true
    }
    idx = text.indexOf('<', idx + 1)
  }
  return false
}

function lineHasOnlyClosedInlineCodePhiMentions(line: string): boolean {
  let idx = line.indexOf('<')
  const limit = line.length - 4
  while (idx !== -1 && idx <= limit) {
    if (
      (line.charCodeAt(idx + 1) | 32) === 112 &&
      (line.charCodeAt(idx + 2) | 32) === 104 &&
      (line.charCodeAt(idx + 3) | 32) === 105
    ) {
      // Check CommonMark inline code span enclosure on this completed single line.
      let i = 0
      let openTickLen = 0
      while (i < idx) {
        if (line.charCodeAt(i) === 96) {
          let run = 0
          while (i + run < idx && line.charCodeAt(i + run) === 96) run += 1
          if (openTickLen === 0) openTickLen = run
          else if (run === openTickLen) openTickLen = 0
          i += run
        } else {
          i += 1
        }
      }
      if (openTickLen === 0) return false
      let closed = false
      let j = idx + 4
      while (j < line.length) {
        if (line.charCodeAt(j) === 96) {
          let run = 0
          while (j + run < line.length && line.charCodeAt(j + run) === 96) run += 1
          if (run === openTickLen) {
            closed = true
            break
          }
          j += run
        } else {
          j += 1
        }
      }
      if (!closed) return false
    }
    idx = line.indexOf('<', idx + 1)
  }
  return true
}

function completedLinesAreProtocolInert(text: string, fromOffset: number, endExclusive: number): boolean {
  let cursor = fromOffset
  while (cursor < endExclusive) {
    const nl = text.indexOf('\n', cursor)
    const lineEnd = nl === -1 || nl > endExclusive ? endExclusive : nl
    if (hasPhiPrefixFrom(text.slice(cursor, lineEnd), 0)) {
      if (!lineHasOnlyClosedInlineCodePhiMentions(text.slice(cursor, lineEnd))) return false
    }
    cursor = lineEnd + 1
  }
  return true
}

export interface StreamingProtocolCacheState {
  readonly source: string
  readonly verifiedSafeOffset: number
  readonly segments: readonly PhiProtocolSegment[]
}

/**
 * Incrementally resolves `<phi_*>` protocol segments during live `isRunning` streaming
 * in O(delta) when completed prefix lines contain no open protocol tags or code fences,
 * falling back to full `splitPhiProtocolSegments` whenever a tag or fence is active.
 */
export function resolveStreamingThinkingSegments(
  content: string,
  isRunning: boolean,
  previous?: StreamingProtocolCacheState | null
): StreamingProtocolCacheState {
  if (!isRunning) {
    return {
      source: content,
      verifiedSafeOffset: 0,
      segments: splitPhiProtocolSegments(content, { settled: true })
    }
  }
  if (!content) {
    return { source: '', verifiedSafeOffset: 0, segments: EMPTY_PROTOCOL_SEGMENTS }
  }
  if (previous && previous.source === content) {
    return previous
  }

  const prevLen = previous?.source.length ?? 0
  const canFastResume =
    previous !== null &&
    previous !== undefined &&
    previous.verifiedSafeOffset > 0 &&
    content.length >= prevLen &&
    content.charCodeAt(0) === previous.source.charCodeAt(0) &&
    content.charCodeAt(previous.verifiedSafeOffset - 1) ===
      previous.source.charCodeAt(previous.verifiedSafeOffset - 1) &&
    content.charCodeAt(prevLen - 1) === previous.source.charCodeAt(prevLen - 1)

  if (canFastResume) {
    const scanStart = Math.max(0, previous.verifiedSafeOffset - 4)
    if (
      !content.includes('```', scanStart) &&
      !content.includes('~~~', scanStart) &&
      !hasPhiPrefixFrom(content, previous.verifiedSafeOffset)
    ) {
      const lastNl = content.lastIndexOf('\n')
      const nextSafe = lastNl >= previous.verifiedSafeOffset ? lastNl + 1 : previous.verifiedSafeOffset
      return {
        source: content,
        verifiedSafeOffset: nextSafe,
        segments: [{ kind: 'text', text: content }]
      }
    }
  }

  const segments = splitPhiProtocolSegments(content, { settled: false })
  let verifiedSafeOffset = 0
  if (
    segments.length === 1 &&
    segments[0].kind === 'text' &&
    segments[0].text === content &&
    !content.includes('```') &&
    !content.includes('~~~')
  ) {
    const lastNl = content.lastIndexOf('\n')
    if (lastNl > 0) {
      const baseVerified = canFastResume ? previous.verifiedSafeOffset : 0
      if (completedLinesAreProtocolInert(content, baseVerified, lastNl)) {
        verifiedSafeOffset = lastNl + 1
      }
    }
  }
  return { source: content, verifiedSafeOffset, segments }
}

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

const ThinkingTextChunk = memo(function ThinkingTextChunk({
  text
}: {
  text: string
}): ReactNode {
  return (
    <Typography component="div" variant="body2" sx={THINKING_TEXT_SX}>
      {text}
    </Typography>
  )
})

function ThinkingTextSegment({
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
  const prev = cacheRef.current
  const state = splitStreamingThinkingChunks(
    text,
    prev?.state ?? null,
    THINKING_CHUNK_TARGET_CHARS,
    THINKING_CHUNK_HARD_MAX_CHARS,
    isRunning && prev?.wasRunning === true
  )
  cacheRef.current = { wasRunning: isRunning, state }
  if (state.chunks.length <= 1) {
    return (
      <Typography variant="body2" sx={THINKING_TEXT_SX}>
        {text}
      </Typography>
    )
  }
  return (
    <Box sx={{ minWidth: 0 }}>
      {state.chunks.map((chunk, chunkIndex) => (
        <ThinkingTextChunk key={chunkIndex} text={chunk} />
      ))}
    </Box>
  )
}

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
      sx={{
        ...THINKING_TOGGLE_BASE_SX,
        color: isRunning ? 'primary.main' : 'text.secondary'
      }}
    >
      <ThinkingIcon active={isRunning} label={iconLabel} />
      <Typography component="span" variant="body2" noWrap sx={{ flex: '0 1 auto', minWidth: 0 }}>
        {label}
      </Typography>
      <ChevronRightIcon
        className="phi-nested-fold-chevron"
        data-phi-thinking-chevron="true"
        sx={{
          fontSize: 16,
          flexShrink: 0,
          transform: expanded ? 'rotate(90deg)' : 'none'
        }}
      />
    </Box>
  )
})

export function ThinkingBlock({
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
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const notifyContentResize = useCollapseResizeNotifier(onContentResize)
  const shouldRenderBody = expanded || isExiting
  const protocolCacheRef = useRef<StreamingProtocolCacheState | null>(null)
  const segments = useMemo(() => {
    if (!shouldRenderBody) return EMPTY_PROTOCOL_SEGMENTS
    const resolved = resolveStreamingThinkingSegments(content, isRunning, protocolCacheRef.current)
    protocolCacheRef.current = resolved
    return resolved.segments
  }, [content, isRunning, shouldRenderBody])
  const toggle = useCallback((): void => {
    setExpanded((value) => {
      if (value) setIsExiting(true)
      return !value
    })
    notifyContentResize()
  }, [notifyContentResize, setExpanded])
  const handleExited = useCallback((): void => {
    setIsExiting(false)
    notifyContentResize()
  }, [notifyContentResize])
  const label = isRunning ? chatCopy.thinkingInProgress : formatThinkingDuration(durationMs)
  const iconLabel = chatCopy.thinking

  const handleScroll = (): void => {
    const el = scrollRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    stickToBottomRef.current = distanceFromBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD
  }

  useEffect(() => {
    if (!expanded || !isRunning) return
    const el = scrollRef.current
    if (!el || !stickToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [content, expanded, isRunning])

  return (
    <Box sx={{ alignSelf: 'stretch', minWidth: 0 }}>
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
          <TimelineRail sx={{ py: 1 }}>
            <Box
              ref={scrollRef}
              onScroll={handleScroll}
              data-phi-thinking-scroll="true"
              sx={{
                maxHeight: THINKING_SCROLL_MAX_HEIGHT,
                overflowY: 'auto',
                pr: 0.75,
                display: 'flex',
                flexDirection: 'column',
                gap: 1
              }}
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
}

function ThinkingIcon({
  size = 16,
  active = false,
  label
}: {
  size?: number
  active?: boolean
  label: string
}): ReactNode {
  return (
    <Tooltip title={label} enterDelay={500}>
      <Box
        component="span"
        role="img"
        aria-label={label}
        data-phi-thinking-icon="true"
        sx={{
          width: size + 2,
          height: size + 2,
          flexShrink: 0,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center'
        }}
      >
        <ThinkingOrb size={size} active={active} />
      </Box>
    </Tooltip>
  )
}
