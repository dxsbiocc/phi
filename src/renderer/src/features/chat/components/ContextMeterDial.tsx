import { Box, useTheme } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { motion, useReducedMotion } from 'motion/react'
import { useMemo } from 'react'
import type { ContextUsageSnapshot } from '../../../../../shared/contextUsageTypes'
import type { ContextUsageCategoryItem } from '../lib/contextUsageBreakdown'

export interface ContextMeterDialItem {
  id: string
  color: string
  tokens: number
}

interface DialSegmentSpec {
  id: string
  color: string
  endFraction: number
}

function buildDialSegments(
  items: readonly ContextMeterDialItem[],
  usage: ContextUsageSnapshot | null,
  fallbackColor: string
): { segments: DialSegmentSpec[]; max: number; total: number } {
  const max = Math.max(1, usage?.contextWindow ?? 1)
  if (items.length > 0) {
    let running = 0
    const segments = items.map((item) => {
      running += Math.max(0, Math.round(item.tokens))
      return { id: item.id, color: item.color, endFraction: running / max }
    })
    return { segments, max, total: running }
  }
  if (usage && usage.contextWindow > 0) {
    const total = Math.max(0, Math.round(usage.tokens))
    return {
      segments: [{ id: 'total', color: fallbackColor, endFraction: total / max }],
      max,
      total
    }
  }
  return { segments: [], max, total: 0 }
}

function formatDialPercent(tokens: number, max: number): string {
  const pct = Math.round((tokens / max) * 100)
  return pct > 999 ? '999%+' : `${pct}%`
}

function resolveTickStroke({
  index,
  tickCount,
  loading,
  hasUsage,
  hasCategories,
  over,
  hasChosen,
  segmentColor,
  primaryColor,
  alertColor,
  emptyColor
}: {
  index: number
  tickCount: number
  loading: boolean
  hasUsage: boolean
  hasCategories: boolean
  over: boolean
  hasChosen: boolean
  segmentColor?: string
  primaryColor: string
  alertColor: string
  emptyColor: string
}): string {
  if (loading && !hasUsage) {
    return index < Math.max(4, Math.round(tickCount * 0.28)) ? primaryColor : emptyColor
  }
  if (!segmentColor) return emptyColor
  if (over && !hasChosen && !hasCategories) return alertColor
  return segmentColor
}

interface DialTicksProps {
  tickCount: number
  segments: readonly DialSegmentSpec[]
  size: number
  loading: boolean
  hasUsage: boolean
  hasCategories: boolean
  over: boolean
  activeIndex: number
  hasChosen: boolean
  timeSec: number
  primaryColor: string
  alertColor: string
  emptyColor: string
}

function DialTicks(props: DialTicksProps): React.JSX.Element {
  const compact = props.size <= 28
  const strokeWidth = Math.min(5, (compact ? 168 : 138) / props.tickCount)
  const y1 = compact ? 5 : 3
  const baseY2 = compact ? 17 : 12
  const litY2 = compact ? 19 : 15

  return (
    <>
      {Array.from({ length: props.tickCount }, (_, i) => {
        const fraction = (i + 0.5) / props.tickCount
        const owner = props.segments.findIndex((segment) => segment.endFraction > fraction)
        const segment = owner >= 0 ? props.segments[owner] : undefined
        const lit = props.hasChosen && owner === props.activeIndex
        const stroke = resolveTickStroke({
          index: i,
          tickCount: props.tickCount,
          loading: props.loading,
          hasUsage: props.hasUsage,
          hasCategories: props.hasCategories,
          over: props.over,
          hasChosen: props.hasChosen,
          segmentColor: segment?.color,
          primaryColor: props.primaryColor,
          alertColor: props.alertColor,
          emptyColor: props.emptyColor
        })
        return (
          <g key={i} transform={`rotate(${(360 * i) / props.tickCount} 40 40)`}>
            <motion.line
              x1="40"
              y1={y1}
              x2="40"
              y2={baseY2}
              stroke={stroke}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              initial={false}
              animate={{ opacity: props.hasChosen && !lit ? 0.24 : 1, y2: lit ? litY2 : baseY2 }}
              transition={{
                duration: props.timeSec * 0.5,
                delay: lit ? (props.timeSec * 0.18 * i) / props.tickCount : 0
              }}
            />
          </g>
        )
      })}
    </>
  )
}

interface ContextMeterDialProps {
  usage: ContextUsageSnapshot | null
  items?: readonly ContextUsageCategoryItem[]
  size: number
  tickCount: number
  loading?: boolean
  activeIndex?: number
  showPercent?: boolean
  durationMs?: number
  progressValue?: number | null
}

function dialProgressAttrs(progressValue: number | null): Record<string, unknown> {
  if (progressValue === null) return { 'aria-hidden': true }
  return {
    role: 'progressbar',
    'aria-valuenow': Math.round(progressValue),
    'aria-valuemin': 0,
    'aria-valuemax': 100
  }
}

interface DialRenderState {
  segments: DialSegmentSpec[]
  over: boolean
  hasChosen: boolean
  pctText: string
  timeSec: number
  spin: boolean
  emptyColor: string
  alertColor: string
}

function deriveDialRenderState({
  usage,
  items,
  activeIndex,
  loading,
  durationMs,
  reduceMotion,
  isDark,
  primaryColor,
  textPrimary
}: {
  usage: ContextUsageSnapshot | null
  items: readonly ContextUsageCategoryItem[]
  activeIndex: number
  loading: boolean
  durationMs: number
  reduceMotion: boolean
  isDark: boolean
  primaryColor: string
  textPrimary: string
}): DialRenderState {
  const { segments, max, total } = buildDialSegments(items, usage, primaryColor)
  const chosen = activeIndex >= 0 ? items[activeIndex] : undefined
  return {
    segments,
    over: usage !== null && total > max,
    hasChosen: Boolean(chosen),
    pctText: usage ? formatDialPercent(chosen?.tokens ?? total, max) : '—',
    timeSec: reduceMotion ? 0 : Math.max(0, durationMs) / 1000,
    spin: loading && !reduceMotion,
    emptyColor: alpha(textPrimary, isDark ? 0.16 : 0.14),
    alertColor: isDark ? '#ff8888' : '#ba3538'
  }
}

const DIAL_PERCENT_SX = {
  position: 'absolute',
  fontSize: 13,
  fontWeight: 650,
  letterSpacing: '-0.03em',
  pointerEvents: 'none',
  userSelect: 'none'
} as const

function useDialRenderState({
  usage,
  items,
  activeIndex,
  loading,
  durationMs
}: {
  usage: ContextUsageSnapshot | null
  items: readonly ContextUsageCategoryItem[]
  activeIndex: number
  loading: boolean
  durationMs: number
}): DialRenderState & { primaryColor: string } {
  const theme = useTheme()
  const reduceMotion = Boolean(useReducedMotion())
  const primaryColor = theme.palette.primary.main
  const textPrimary = theme.palette.text.primary
  const isDark = theme.palette.mode === 'dark'
  const state = useMemo(
    () =>
      deriveDialRenderState({
        usage,
        items,
        activeIndex,
        loading,
        durationMs,
        reduceMotion,
        isDark,
        primaryColor,
        textPrimary
      }),
    [
      activeIndex,
      durationMs,
      isDark,
      items,
      loading,
      primaryColor,
      reduceMotion,
      textPrimary,
      usage
    ]
  )
  return { ...state, primaryColor }
}

export function ContextMeterDial({
  usage,
  items = [],
  size,
  tickCount,
  loading = false,
  activeIndex = -1,
  showPercent = false,
  durationMs = 360,
  progressValue = null
}: ContextMeterDialProps): React.JSX.Element {
  const dial = useDialRenderState({ usage, items, activeIndex, loading, durationMs })
  return (
    <Box
      {...dialProgressAttrs(progressValue)}
      sx={{
        position: 'relative',
        display: 'grid',
        placeItems: 'center',
        width: size,
        height: size,
        flexShrink: 0,
        fontVariantNumeric: 'tabular-nums'
      }}
    >
      <motion.svg
        viewBox="0 0 80 80"
        width="100%"
        height="100%"
        aria-hidden="true"
        animate={dial.spin ? { rotate: 360 } : { rotate: 0 }}
        transition={
          dial.spin ? { duration: 1.4, ease: 'linear', repeat: Infinity } : { duration: 0.2 }
        }
      >
        <DialTicks
          tickCount={tickCount}
          segments={dial.segments}
          size={size}
          loading={loading}
          hasUsage={usage !== null}
          hasCategories={items.length > 0}
          over={dial.over}
          activeIndex={activeIndex}
          hasChosen={dial.hasChosen}
          timeSec={dial.timeSec}
          primaryColor={dial.primaryColor}
          alertColor={dial.alertColor}
          emptyColor={dial.emptyColor}
        />
      </motion.svg>
      {showPercent && (
        <Box
          component="span"
          sx={{
            ...DIAL_PERCENT_SX,
            color: dial.over && !dial.hasChosen ? dial.alertColor : 'text.primary'
          }}
        >
          {dial.pctText}
        </Box>
      )}
    </Box>
  )
}
