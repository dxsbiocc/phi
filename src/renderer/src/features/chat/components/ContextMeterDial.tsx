import { Box, useTheme } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { keyframes } from '@mui/system'
import { memo, useMemo } from 'react'
import type { ContextUsageSnapshot } from '../../../../../shared/contextUsageTypes'
import { MOTION_EASE_OUT, prefersReducedMotion } from '../../../lib/motionTokens'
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

const EMPTY_ITEMS: readonly ContextUsageCategoryItem[] = []

const dialSpinKeyframes = keyframes`
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
`

const DIAL_ROOT_SX = {
  position: 'relative',
  display: 'grid',
  placeItems: 'center',
  flexShrink: 0,
  fontVariantNumeric: 'tabular-nums'
} as const

const DIAL_SVG_STATIC_SX = {
  display: 'block',
  animation: 'none'
} as const

const DIAL_SVG_SPIN_SX = {
  display: 'block',
  animation: `${dialSpinKeyframes} 1.4s linear infinite`,
  '@media (prefers-reduced-motion: reduce)': { animation: 'none' }
} as const

const DIAL_PERCENT_SX = {
  position: 'absolute',
  fontSize: 13,
  fontWeight: 650,
  letterSpacing: '-0.03em',
  color: 'text.primary',
  pointerEvents: 'none',
  userSelect: 'none'
} as const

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
  durationMs: number
  primaryColor: string
  alertColor: string
  emptyColor: string
}

function resolveTickOwners(tickCount: number, segments: readonly DialSegmentSpec[]): number[] {
  const owners = new Array<number>(tickCount)
  let cursor = 0
  for (let i = 0; i < tickCount; i += 1) {
    const fraction = (i + 0.5) / tickCount
    while (cursor < segments.length && segments[cursor].endFraction <= fraction) {
      cursor += 1
    }
    owners[i] = cursor < segments.length ? cursor : -1
  }
  return owners
}

const DialTicks = memo(function DialTicks(props: DialTicksProps): React.JSX.Element {
  const compact = props.size <= 28
  const strokeWidth = Math.min(5, (compact ? 168 : 138) / props.tickCount)
  const y1 = compact ? 5 : 3
  const baseY2 = compact ? 17 : 12
  const litScaleY = ((compact ? 19 : 15) - y1) / (baseY2 - y1)
  const transitionMs = Math.round(props.durationMs * 0.5)
  const tickTransition =
    transitionMs > 0
      ? `opacity ${transitionMs}ms ease, transform ${transitionMs}ms ${MOTION_EASE_OUT}`
      : 'none'
  const owners = useMemo(
    () => resolveTickOwners(props.tickCount, props.segments),
    [props.tickCount, props.segments]
  )

  return (
    <>
      {owners.map((owner, i) => {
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
        const delayMs =
          lit && transitionMs > 0 ? Math.round((props.durationMs * 0.18 * i) / props.tickCount) : 0
        return (
          <g key={i} transform={`rotate(${(360 * i) / props.tickCount} 40 40)`}>
            <line
              x1="40"
              y1={y1}
              x2="40"
              y2={baseY2}
              stroke={stroke}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              style={{
                opacity: props.hasChosen && !lit ? 0.24 : 1,
                transform: lit ? `scaleY(${litScaleY.toFixed(4)})` : 'scaleY(1)',
                transformOrigin: `40px ${y1}px`,
                transition: tickTransition,
                transitionDelay: delayMs > 0 ? `${delayMs}ms` : undefined
              }}
            />
          </g>
        )
      })}
    </>
  )
})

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
  effectiveDurationMs: number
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
    effectiveDurationMs: reduceMotion ? 0 : Math.max(0, durationMs),
    spin: loading && !reduceMotion,
    emptyColor: alpha(textPrimary, isDark ? 0.16 : 0.14),
    alertColor: isDark ? '#ff8888' : '#ba3538'
  }
}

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
  const reduceMotion = prefersReducedMotion()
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

export const ContextMeterDial = memo(function ContextMeterDial({
  usage,
  items = EMPTY_ITEMS,
  size,
  tickCount,
  loading = false,
  activeIndex = -1,
  showPercent = false,
  durationMs = 360,
  progressValue = null
}: ContextMeterDialProps): React.JSX.Element {
  const dial = useDialRenderState({ usage, items, activeIndex, loading, durationMs })
  const rootStyle = useMemo<React.CSSProperties>(() => ({ width: size, height: size }), [size])
  const overAlert = dial.over && !dial.hasChosen
  const percentStyle = useMemo<React.CSSProperties | undefined>(
    () => (overAlert ? { color: dial.alertColor } : undefined),
    [overAlert, dial.alertColor]
  )

  return (
    <Box {...dialProgressAttrs(progressValue)} sx={DIAL_ROOT_SX} style={rootStyle}>
      <Box
        component="svg"
        viewBox="0 0 80 80"
        width="100%"
        height="100%"
        aria-hidden="true"
        sx={dial.spin ? DIAL_SVG_SPIN_SX : DIAL_SVG_STATIC_SX}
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
          durationMs={dial.effectiveDurationMs}
          primaryColor={dial.primaryColor}
          alertColor={dial.alertColor}
          emptyColor={dial.emptyColor}
        />
      </Box>
      {showPercent && (
        <Box component="span" sx={DIAL_PERCENT_SX} style={percentStyle}>
          {dial.pctText}
        </Box>
      )}
    </Box>
  )
})
