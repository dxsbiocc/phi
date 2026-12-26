import { useEffect, useRef } from 'react'
import {
  projectedRenderGroupAt,
  type ChatTranscriptProjection
} from '../features/chat/lib/chatTranscriptProjection'
import { useSessionStore } from '../stores/sessionStore'
import { useSearchJumpStore } from './searchJumpStore'

const PENDING_JUMP_TTL_MS = 15_000
const HIGHLIGHT_DURATION_MS = 2400

interface UseSearchJumpScrollOptions {
  scrollContainer: HTMLDivElement | null
  projection: ChatTranscriptProjection
  onDisableStickToBottom: () => void
  historyPaging?: {
    loading: boolean
    blocked: boolean
    onLoadAll: () => void
  }
}

function findGroupMatchForEvent(
  projection: ChatTranscriptProjection,
  eventId: string
): { index: number; groupKey: string } | null {
  for (let i = 0; i < projection.virtualItems.length; i += 1) {
    const group = projectedRenderGroupAt(projection, i)
    if (group.key === eventId) return { index: i, groupKey: group.key }
    if (group.kind === 'single' && group.item.id === eventId) {
      return { index: i, groupKey: group.key }
    }
    if (group.kind !== 'single' && group.items.some((item) => item.id === eventId)) {
      return { index: i, groupKey: group.key }
    }
  }
  return null
}

function scrollGroupIntoView(
  scrollContainer: HTMLDivElement,
  groupKey: string,
  index: number,
  totalItems: number
): number | null {
  const tryCenter = (): boolean => {
    const escapedKey = CSS.escape(groupKey)
    const targetEl = scrollContainer.querySelector<HTMLElement>(
      `[data-phi-group-key="${escapedKey}"]`
    )
    if (!targetEl) return false
    targetEl.scrollIntoView({ block: 'center', behavior: 'smooth' })
    return true
  }

  if (tryCenter()) return null

  const ratio = index / Math.max(1, totalItems)
  const estimatedTop = Math.max(
    0,
    Math.round(ratio * scrollContainer.scrollHeight - scrollContainer.clientHeight * 0.4)
  )
  scrollContainer.scrollTo({ top: estimatedTop })
  return window.requestAnimationFrame(() => {
    tryCenter()
  })
}

export function useSearchJumpScroll({
  scrollContainer,
  projection,
  onDisableStickToBottom,
  historyPaging
}: UseSearchJumpScrollOptions): string | null {
  const currentSessionPath = useSessionStore((state) => state.activeSessionPath)
  const pendingJump = useSearchJumpStore((state) => state.pendingJump)
  const highlightedEventId = useSearchJumpStore((state) => state.highlightedEventId)
  const clearSearchJump = useSearchJumpStore((state) => state.clearSearchJump)
  const setHighlightedEventId = useSearchJumpStore((state) => state.setHighlightedEventId)

  const requestedLoadAllForRef = useRef<number | null>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollRafRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!pendingJump || !scrollContainer) return

    // Expire stale jump requests (e.g. if session switch was cancelled or failed).
    if (Date.now() - pendingJump.requestedAt > PENDING_JUMP_TTL_MS) {
      clearSearchJump()
      return
    }

    // Never jump or trigger history load on the wrong session while target session is still switching.
    if (currentSessionPath !== pendingJump.sessionPath) return

    const match = findGroupMatchForEvent(projection, pendingJump.eventId)
    if (!match) {
      if (
        historyPaging &&
        !historyPaging.loading &&
        !historyPaging.blocked &&
        requestedLoadAllForRef.current !== pendingJump.requestedAt
      ) {
        requestedLoadAllForRef.current = pendingJump.requestedAt
        historyPaging.onLoadAll()
      }
      return
    }

    onDisableStickToBottom()
    if (scrollRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRafRef.current)
    }
    scrollRafRef.current = scrollGroupIntoView(
      scrollContainer,
      match.groupKey,
      match.index,
      projection.virtualItems.length
    )
    setHighlightedEventId(match.groupKey)
    clearSearchJump()

    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null
      setHighlightedEventId(null)
    }, HIGHLIGHT_DURATION_MS)
  }, [
    clearSearchJump,
    currentSessionPath,
    historyPaging,
    onDisableStickToBottom,
    pendingJump,
    projection,
    scrollContainer,
    setHighlightedEventId
  ])

  return highlightedEventId
}
