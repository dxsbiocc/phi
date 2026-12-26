import { Box, Button, Typography } from '@mui/material'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { defineCopy, useUiLanguage } from '../../../lib/i18n'
import {
  CARD_EASE_OUT,
  STACK_FALLBACK_HEIGHT,
  STACK_GAP,
  STACK_PEEK,
  STACK_VISIBLE_BEHIND
} from '../lib/notificationCardGestures'
import {
  ComposerNotificationCard,
  type ComposerNotificationItem,
  type ComposerNotificationTone
} from './ComposerNotificationCard'

export type { ComposerNotificationItem, ComposerNotificationTone }

const STACK_ROOT_SX = { width: '100%', mb: 1, overflowX: 'clip' } as const
const STACK_HEADER_SX = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  px: 0.75,
  mb: 0.75
} as const
const STACK_HEADER_TITLE_SX = {
  fontWeight: 600,
  color: 'text.secondary',
  fontSize: '0.76rem'
} as const
const STACK_HEADER_COUNT_SX = {
  ml: 0.75,
  opacity: 0.75,
  fontVariantNumeric: 'tabular-nums'
} as const
const STACK_HEADER_BTN_SX = {
  minWidth: 0,
  px: 0.75,
  py: 0.125,
  fontSize: '0.74rem',
  color: 'text.secondary',
  '&:hover': { color: 'text.primary' }
} as const
const STACK_LIST_SX = {
  position: 'relative',
  m: 0,
  p: 0,
  listStyle: 'none',
  transition: `height 280ms ${CARD_EASE_OUT}`,
  '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
} as const
const STACK_SLOT_SX = {
  position: 'absolute',
  inset: '0 0 auto 0',
  transformOrigin: 'top center',
  transition: `transform 280ms ${CARD_EASE_OUT}, opacity 220ms ${CARD_EASE_OUT}`,
  '@media (prefers-reduced-motion: reduce)': { transition: 'opacity 180ms ease' }
} as const

const stackCopy = defineCopy(
  {
    heading: 'Suggestions',
    showAll: 'Show all',
    showLess: 'Show less',
    dismiss: 'Dismiss'
  },
  {
    heading: '建议与提醒',
    showAll: '展开全部',
    showLess: '收起',
    dismiss: '关闭提示'
  }
)

function applyMeasuredHeights(
  prev: Record<string, number>,
  entries: Array<{ id?: string; height: number }>,
  activeIds: Set<string>,
  prune: boolean
): Record<string, number> {
  let next = prev
  if (prune) {
    for (const key of Object.keys(prev)) {
      if (activeIds.has(key)) continue
      if (next === prev) next = { ...prev }
      delete next[key]
    }
  }
  for (const { id, height } of entries) {
    if (!id || height <= 0 || next[id] === height) continue
    if (next === prev) next = { ...prev }
    next[id] = height
  }
  return next
}

function useMeasuredCardHeights(
  listRef: React.RefObject<HTMLOListElement | null>,
  itemIdsKey: string
): Record<string, number> {
  const [heights, setHeights] = useState<Record<string, number>>({})

  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const activeIds = new Set(itemIdsKey ? itemIdsKey.split('\u0000') : [])
    const measure = (entries: Array<{ id?: string; height: number }>, prune: boolean): void => {
      setHeights((prev) => applyMeasuredHeights(prev, entries, activeIds, prune))
    }
    const nodes = Array.from(list.children) as HTMLElement[]
    measure(
      nodes.map((node) => ({ id: node.dataset.id, height: node.offsetHeight })),
      true
    )
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      measure(
        entries.map((entry) => ({
          id: (entry.target as HTMLElement).dataset.id,
          height: Math.round(
            entry.borderBoxSize[0]?.blockSize ?? (entry.target as HTMLElement).offsetHeight
          )
        })),
        false
      )
    })
    for (const node of nodes) observer.observe(node)
    return () => observer.disconnect()
  }, [itemIdsKey, listRef])

  return heights
}

function StackHeader({
  count,
  expanded,
  onToggle
}: {
  count: number
  expanded: boolean
  onToggle: () => void
}): React.JSX.Element {
  return (
    <Box sx={STACK_HEADER_SX}>
      <Typography variant="caption" sx={STACK_HEADER_TITLE_SX}>
        {stackCopy.heading}
        <Box component="span" sx={STACK_HEADER_COUNT_SX}>
          {count}
        </Box>
      </Typography>
      <Button
        size="small"
        variant="text"
        color="inherit"
        aria-expanded={expanded}
        onClick={onToggle}
        sx={STACK_HEADER_BTN_SX}
      >
        {expanded ? stackCopy.showLess : stackCopy.showAll}
      </Button>
    </Box>
  )
}

interface ComputedStackLayout {
  laidOut: readonly ComposerNotificationItem[]
  indexById: Map<string, number>
  stackHeight: number
  frontHeight: number
  offsets: number[]
  heightOf: (id: string) => number
}

function computeStackLayout(
  items: readonly ComposerNotificationItem[],
  leavingY: Record<string, number>,
  heights: Record<string, number>,
  expanded: boolean
): ComputedStackLayout {
  const laidOut = items.filter((item) => !(item.id in leavingY))
  const indexById = new Map<string, number>()
  const heightOf = (id: string): number => heights[id] ?? STACK_FALLBACK_HEIGHT
  const frontHeight = laidOut[0] ? heightOf(laidOut[0].id) : STACK_FALLBACK_HEIGHT
  const stackHeight = expanded
    ? laidOut.reduce((sum, item) => sum + heightOf(item.id), 0) +
      Math.max(laidOut.length - 1, 0) * STACK_GAP
    : frontHeight + Math.min(Math.max(laidOut.length - 1, 0), STACK_VISIBLE_BEHIND) * STACK_PEEK

  const offsets: number[] = []
  let runningY = 0
  for (let i = 0; i < laidOut.length; i += 1) {
    const item = laidOut[i]
    indexById.set(item.id, i)
    offsets.push(runningY)
    runningY += heightOf(item.id) + STACK_GAP
  }
  return { laidOut, indexById, stackHeight, frontHeight, offsets, heightOf }
}

function StackSlotItem({
  item,
  layout,
  totalCount,
  expanded,
  leavingY,
  onDismissStart,
  onDismissComplete
}: {
  item: ComposerNotificationItem
  layout: ComputedStackLayout
  totalCount: number
  expanded: boolean
  leavingY: Record<string, number>
  onDismissStart: (id: string, y: number) => void
  onDismissComplete: (id: string) => void
}): React.JSX.Element {
  const index = layout.indexById.get(item.id) ?? -1
  const isLeaving = index === -1
  const depth = Math.max(index, 0)
  const hiddenBehind = !(expanded || depth <= STACK_VISIBLE_BEHIND)
  const scale = expanded || isLeaving ? 1 : 1 - depth * 0.035
  const restingY = expanded
    ? (layout.offsets[depth] ?? 0)
    : layout.frontHeight + depth * STACK_PEEK - layout.heightOf(item.id) * scale
  const y = isLeaving ? (leavingY[item.id] ?? 0) : restingY
  const slotStyle = useMemo(
    () => ({
      transform: `translateY(${y}px) scale(${scale})`,
      opacity: hiddenBehind ? 0 : 1,
      zIndex: totalCount - depth,
      pointerEvents: (hiddenBehind || isLeaving ? 'none' : 'auto') as 'none' | 'auto'
    }),
    [depth, hiddenBehind, isLeaving, scale, totalCount, y]
  )
  const isInteractive = !hiddenBehind && !isLeaving && (expanded || depth === 0)
  const handleDismissStart = useCallback(
    (id: string): void => onDismissStart(id, restingY),
    [onDismissStart, restingY]
  )

  return (
    <Box component="li" data-id={item.id} style={slotStyle} sx={STACK_SLOT_SX}>
      <ComposerNotificationCard
        item={item}
        defaultDismissLabel={stackCopy.dismiss}
        muted={!expanded && depth > 0}
        interactive={isInteractive}
        canSwipe={Boolean(item.onDismiss) && isInteractive}
        onDismissStart={handleDismissStart}
        onDismissComplete={onDismissComplete}
      />
    </Box>
  )
}

export interface ComposerNotificationStackProps {
  items: readonly ComposerNotificationItem[]
}

export const ComposerNotificationStack = memo(function ComposerNotificationStack({
  items
}: ComposerNotificationStackProps): React.JSX.Element | null {
  useUiLanguage()

  const listRef = useRef<HTMLOListElement | null>(null)
  const itemsRef = useRef(items)
  useLayoutEffect(() => {
    itemsRef.current = items
  }, [items])

  const [pinned, setPinned] = useState(false)
  const [leavingY, setLeavingY] = useState<Record<string, number>>({})
  const itemIdsKey = useMemo(() => items.map((item) => item.id).join('\u0000'), [items])
  const heights = useMeasuredCardHeights(listRef, itemIdsKey)
  const handleTogglePinned = useCallback((): void => setPinned((prev) => !prev), [])
  const handleDismissStart = useCallback((id: string, y: number): void => {
    setLeavingY((prev) => ({ ...prev, [id]: y }))
  }, [])
  const handleDismissComplete = useCallback((id: string): void => {
    setLeavingY((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
    const remaining = itemsRef.current.filter((item) => item.id !== id).length
    if (remaining <= 1) setPinned(false)
  }, [])

  if (items.length === 0) return null

  const activeCount = items.filter((item) => !(item.id in leavingY)).length
  const isStacked = activeCount > 1
  const expanded = pinned && isStacked
  const layout = computeStackLayout(items, leavingY, heights, expanded)

  return (
    <Box sx={STACK_ROOT_SX}>
      {isStacked && (
        <StackHeader
          count={layout.laidOut.length}
          expanded={expanded}
          onToggle={handleTogglePinned}
        />
      )}
      <Box
        component="ol"
        ref={listRef}
        aria-label={stackCopy.heading}
        style={{ height: layout.stackHeight }}
        sx={STACK_LIST_SX}
      >
        {items.map((item) => (
          <StackSlotItem
            key={item.id}
            item={item}
            layout={layout}
            totalCount={items.length}
            expanded={expanded}
            leavingY={leavingY}
            onDismissStart={handleDismissStart}
            onDismissComplete={handleDismissComplete}
          />
        ))}
      </Box>
    </Box>
  )
})
