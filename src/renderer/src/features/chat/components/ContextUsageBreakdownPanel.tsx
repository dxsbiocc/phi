import { chatCopy } from '../lib/chatCopy'
import { useUiLanguage } from '../../../lib/i18n'
import {
  alpha,
  Box,
  Button,
  IconButton,
  Typography,
  useTheme,
  type SxProps,
  type Theme
} from '@mui/material'
import { keyframes } from '@mui/system'
import { memo, useCallback, useMemo, useState, type KeyboardEvent } from 'react'
import type { ContextUsageSnapshot } from '../../../../../shared/contextUsageTypes'
import { PhiIcons } from '../../../icons'
import { MOTION_EASE_OUT, prefersReducedMotion } from '../../../lib/motionTokens'
import { contextUsageCategories, type ContextUsageCategoryItem } from '../lib/contextUsageBreakdown'
import { contextUsagePresentation, formatTokens } from '../lib/contextUsagePresentation'
import { ContextMeterDial } from './ContextMeterDial'

const DETAIL_DIAL_SIZE = 68
const DETAIL_DIAL_TICKS = 48
const DETAIL_MOTION_MS = 360

const categoryBarRevealKeyframes = keyframes`
  from {
    transform: scaleX(0);
  }
  to {
    transform: scaleX(var(--phi-bar-scale, 0));
  }
`

const CATEGORY_ROW_SX: SxProps<Theme> = (theme) => ({
  boxSizing: 'border-box',
  cursor: 'pointer',
  width: '100%',
  border: 0,
  m: 0,
  px: 1.25,
  height: 36,
  display: 'grid',
  gridTemplateColumns: '9px minmax(0, 1fr) 62px 96px',
  alignItems: 'center',
  columnGap: 1,
  minWidth: 0,
  borderRadius: '11px',
  color: 'inherit',
  bgcolor: 'transparent',
  textAlign: 'left',
  fontFamily: 'inherit',
  fontVariantNumeric: 'tabular-nums',
  transition: 'background-color 160ms ease',
  '&[data-active]': {
    bgcolor: alpha(theme.palette.text.primary, 0.07)
  },
  '&:focus-visible': {
    outline: `2px solid ${alpha(theme.palette.text.primary, 0.35)}`,
    outlineOffset: 1
  },
  '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
})

function ContextCompactButton({
  compacting,
  disabled,
  onCompact
}: {
  compacting: boolean
  disabled: boolean
  onCompact: () => void
}): React.JSX.Element {
  return (
    <Button
      type="button"
      fullWidth
      data-phi-context-compact="true"
      aria-label={chatCopy.compactTheCurrentConversationContext}
      aria-busy={compacting || undefined}
      disabled={disabled || compacting}
      onClick={onCompact}
      startIcon={<PhiIcons.action.compact size={16} aria-hidden />}
      sx={(theme) => {
        const isDark = theme.palette.mode === 'dark'
        return {
          mt: 1,
          minHeight: 36,
          py: 0.75,
          px: 1.5,
          borderRadius: '14px',
          fontWeight: 550,
          fontSize: 13,
          color: 'text.primary',
          bgcolor: alpha(theme.palette.text.primary, isDark ? 0.08 : 0.05),
          border: 1,
          borderColor: alpha(theme.palette.text.primary, 0.08),
          '&:hover': {
            bgcolor: alpha(theme.palette.text.primary, isDark ? 0.14 : 0.09),
            borderColor: alpha(theme.palette.text.primary, 0.14)
          },
          '&.Mui-disabled': {
            color: 'text.disabled',
            bgcolor: alpha(theme.palette.text.primary, isDark ? 0.05 : 0.035),
            borderColor: alpha(theme.palette.text.primary, 0.06)
          }
        }
      }}
    >
      {compacting ? chatCopy.compacting : chatCopy.compactContext}
    </Button>
  )
}

interface ContextCategoryRowProps {
  category: ContextUsageCategoryItem
  index: number
  barDenominator: number
  isLargest: boolean
  isActive: boolean
  isPinned: boolean
  dimmed: boolean
  timeSec: number
  onHover: (index: number) => void
  onFocus: (index: number) => void
  onBlur: () => void
  onTogglePin: (index: number) => void
}

function ContextCategoryBar({
  category,
  index,
  barDenominator,
  dimmed,
  timeSec
}: {
  category: ContextUsageCategoryItem
  index: number
  barDenominator: number
  dimmed: boolean
  timeSec: number
}): React.JSX.Element {
  const rawRatio = Math.min(1, Math.max(0, category.tokens / barDenominator))
  const fillScale = category.tokens > 0 ? Math.max(2 / 62, rawRatio) : 0
  const durationMs = Math.round(timeSec * 1000)
  const delayMs = Math.round(durationMs * 0.045 * Math.min(index, 5))
  return (
    <Box
      aria-hidden="true"
      sx={(theme) => ({
        display: 'flex',
        width: 62,
        height: 5,
        flexShrink: 0,
        borderRadius: 5,
        bgcolor: alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.14 : 0.11),
        overflow: 'hidden'
      })}
    >
      <Box
        component="span"
        data-phi-context-segment={category.id}
        title={`${category.label} ${formatTokens(category.tokens)} tokens`}
        sx={{
          '--phi-bar-scale': String(fillScale),
          display: 'block',
          width: '100%',
          height: '100%',
          borderRadius: 'inherit',
          bgcolor: category.color,
          opacity: dimmed ? 0.45 : 1,
          transform: `scaleX(${fillScale})`,
          transformOrigin: 'left center',
          animation:
            durationMs > 0
              ? `${categoryBarRevealKeyframes} ${durationMs}ms ${MOTION_EASE_OUT} ${delayMs}ms backwards`
              : 'none',
          transition:
            durationMs > 0
              ? `transform ${durationMs}ms ${MOTION_EASE_OUT}, opacity 160ms ease`
              : 'none',
          '@media (prefers-reduced-motion: reduce)': { animation: 'none', transition: 'none' }
        }}
      />
    </Box>
  )
}

const ContextCategoryRow = memo(function ContextCategoryRow({
  category,
  index,
  barDenominator,
  isLargest,
  isActive,
  isPinned,
  dimmed,
  timeSec,
  onHover,
  onFocus,
  onBlur,
  onTogglePin
}: ContextCategoryRowProps): React.JSX.Element {
  return (
    <Box
      component="button"
      type="button"
      data-phi-context-category={category.id}
      data-active={isActive ? '' : undefined}
      aria-pressed={isPinned}
      onPointerMove={(event) => {
        if (event.pointerType === 'mouse') onHover(index)
      }}
      onFocus={(event) => {
        if (event.currentTarget.matches(':focus-visible')) onFocus(index)
      }}
      onBlur={onBlur}
      onClick={() => onTogglePin(index)}
      sx={CATEGORY_ROW_SX}
    >
      <Box
        sx={{ width: 9, height: 9, flexShrink: 0, borderRadius: '3px', bgcolor: category.color }}
      />
      <Typography
        variant="body2"
        noWrap
        sx={{ minWidth: 0, fontSize: 13, fontWeight: isLargest ? 600 : 450 }}
      >
        {category.label}
      </Typography>
      <ContextCategoryBar
        category={category}
        index={index}
        barDenominator={barDenominator}
        dimmed={dimmed}
        timeSec={timeSec}
      />
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{
          textAlign: 'right',
          fontSize: 12,
          fontWeight: 500,
          whiteSpace: 'nowrap'
        }}
      >
        {formatTokens(category.tokens)} · {category.windowPercent.toFixed(1)}%
      </Typography>
    </Box>
  )
})

interface ContextBreakdownHeaderProps {
  usage: ContextUsageSnapshot | null
  categories: readonly ContextUsageCategoryItem[]
  activeIndex: number
  headline: string
  caption: string | null
  usageSummary: string
  loading: boolean
  over: boolean
  onClose?: () => void
}

function ContextBreakdownHeader({
  usage,
  categories,
  activeIndex,
  headline,
  caption,
  usageSummary,
  loading,
  over,
  onClose
}: ContextBreakdownHeaderProps): React.JSX.Element {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, px: 1, py: 0.75 }}>
      <ContextMeterDial
        usage={usage}
        items={categories}
        size={DETAIL_DIAL_SIZE}
        tickCount={DETAIL_DIAL_TICKS}
        loading={loading}
        activeIndex={activeIndex}
        showPercent
        durationMs={DETAIL_MOTION_MS}
      />
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography
          variant="subtitle1"
          noWrap
          sx={{ fontWeight: 600, fontSize: 14, lineHeight: '20px' }}
        >
          {headline}
        </Typography>
        {caption && (
          <Typography
            variant="caption"
            noWrap
            sx={{
              display: 'block',
              mt: 0.25,
              fontSize: 12,
              lineHeight: '17px',
              color: over && activeIndex < 0 ? 'error.main' : 'text.secondary'
            }}
          >
            {caption}
          </Typography>
        )}
        <Typography
          variant="caption"
          noWrap
          sx={{
            display: 'block',
            fontSize: 11.5,
            lineHeight: '16px',
            color: 'text.secondary',
            opacity: 0.85
          }}
        >
          {usageSummary}
        </Typography>
      </Box>
      {onClose && (
        <IconButton
          size="small"
          aria-label={chatCopy.closeContextDetails}
          onClick={onClose}
          sx={{ alignSelf: 'flex-start', color: 'text.secondary', p: 0.5 }}
        >
          <PhiIcons.action.close size={16} />
        </IconButton>
      )}
    </Box>
  )
}

function ContextBreakdownFooterRows({
  freeTokens,
  freePercent,
  over,
  deferredMcpTokens,
  isDark,
  onClearHover
}: {
  freeTokens: number
  freePercent: number
  over: boolean
  deferredMcpTokens?: number
  isDark: boolean
  onClearHover: () => void
}): React.JSX.Element {
  const rowSx = {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 1,
    px: 1.25,
    fontSize: 12,
    lineHeight: '16px',
    fontVariantNumeric: 'tabular-nums'
  } as const
  return (
    <>
      <Box
        title={chatCopy.unusedCapacityIncludesTheAutoCompactionReserve}
        onPointerEnter={onClearHover}
        sx={{
          ...rowSx,
          pt: 1,
          pb: 0.875,
          color: over ? (isDark ? '#ff8888' : '#ba3538') : 'text.secondary'
        }}
      >
        <span>{chatCopy.unusedCapacity}</span>
        <span style={{ whiteSpace: 'nowrap' }}>
          {formatTokens(freeTokens)} · {freePercent.toFixed(1)}%
        </span>
      </Box>
      {deferredMcpTokens !== undefined && deferredMcpTokens > 0 && (
        <Box
          data-phi-context-deferred-mcp="true"
          title={chatCopy.potentialFullSchemaOverheadIsExcludedFromCurrentUsageCatalog}
          onPointerEnter={onClearHover}
          sx={{
            ...rowSx,
            py: 0.875,
            borderTop: 1,
            borderColor: 'divider',
            color: 'text.secondary'
          }}
        >
          <span>{chatCopy.mCPToolsNotInjected}</span>
          <span style={{ whiteSpace: 'nowrap' }}>{formatTokens(deferredMcpTokens)} · —</span>
        </Box>
      )}
    </>
  )
}

interface ContextBreakdownListProps {
  usage: ContextUsageSnapshot | null
  categories: readonly ContextUsageCategoryItem[]
  barDenominator: number
  largestId?: string
  freeTokens: number
  freePercent: number
  over: boolean
  current: number
  pinned: number
  timeSec: number
  fallbackDetail: string
  onHover: (index: number) => void
  onFocus: (index: number) => void
  onBlur: () => void
  onTogglePin: (index: number) => void
}

function ContextBreakdownList(props: ContextBreakdownListProps): React.JSX.Element {
  const isDark = useTheme().palette.mode === 'dark'
  return (
    <Box
      aria-label={chatCopy.contextUsageByCategory}
      onPointerLeave={() => props.onHover(-1)}
      sx={{
        display: 'grid',
        gap: 0.25,
        maxHeight: 248,
        overflowY: 'auto',
        p: 0.625,
        mt: 0.625,
        borderRadius: '15px',
        backgroundClip: 'padding-box',
        bgcolor: isDark ? alpha('#000000', 0.22) : alpha('#ffffff', 0.28),
        boxShadow: isDark
          ? `inset 0 0 0 1px ${alpha('#ffffff', 0.07)}`
          : 'inset 0 0 0 1px rgba(15, 23, 42, 0.06)'
      }}
    >
      {props.categories.length > 0 ? (
        <>
          {props.categories.map((category, index) => (
            <ContextCategoryRow
              key={category.id}
              category={category}
              index={index}
              barDenominator={props.barDenominator}
              isLargest={category.id === props.largestId}
              isActive={props.current === index}
              isPinned={props.pinned === index}
              dimmed={props.current >= 0 && props.current !== index}
              timeSec={props.timeSec}
              onHover={props.onHover}
              onFocus={props.onFocus}
              onBlur={props.onBlur}
              onTogglePin={props.onTogglePin}
            />
          ))}
          <ContextBreakdownFooterRows
            freeTokens={props.freeTokens}
            freePercent={props.freePercent}
            over={props.over}
            deferredMcpTokens={props.usage?.deferredMcpTokens}
            isDark={isDark}
            onClearHover={() => props.onHover(-1)}
          />
        </>
      ) : (
        <Typography variant="body2" color="text.secondary" sx={{ px: 1.25, py: 1 }}>
          {props.usage
            ? chatCopy.theCurrentRuntimeProvidesTotalsOnlyCategoryDetailsAreUnavailable
            : props.fallbackDetail}
        </Typography>
      )}
    </Box>
  )
}

interface StaticContextBreakdownMetrics {
  presentation: ReturnType<typeof contextUsagePresentation>
  categories: ContextUsageCategoryItem[]
  barDenominator: number
  freeTokens: number
  freePercent: number
  over: boolean
  largestId?: string
  defaultCaption: string | null
  usageSummary: string
}

function deriveStaticContextBreakdownMetrics(
  usage: ContextUsageSnapshot | null,
  loading: boolean
): StaticContextBreakdownMetrics {
  const presentation = contextUsagePresentation(usage, loading)
  const categories = contextUsageCategories(usage)
  const barDenominator = usage ? Math.max(usage.contextWindow, usage.tokens) : 1
  const freeTokens = usage ? Math.max(0, usage.contextWindow - usage.tokens) : 0
  const freePercent = usage ? (freeTokens / usage.contextWindow) * 100 : 0
  const over = usage !== null && usage.tokens > usage.contextWindow
  const largestId = categories.find((category) => category.tokens > 0)?.id
  const defaultCaption = usage
    ? `${formatTokens(usage.tokens)} / ${formatTokens(usage.contextWindow)} tokens`
    : null
  const usageSummary = usage ? chatCopy.valueUsed(Math.round(usage.percent)) : presentation.label
  return {
    presentation,
    categories,
    barDenominator,
    freeTokens,
    freePercent,
    over,
    largestId,
    defaultCaption,
    usageSummary
  }
}

interface ContextUsageBreakdownPanelProps {
  usage: ContextUsageSnapshot | null
  loading: boolean
  compacting?: boolean
  compactDisabled?: boolean
  onCompact?: () => void
  onClose?: () => void
}

export function ContextUsageBreakdownPanel({
  usage,
  loading,
  compacting = false,
  compactDisabled = false,
  onCompact,
  onClose
}: ContextUsageBreakdownPanelProps): React.JSX.Element {
  const language = useUiLanguage()
  const reduceMotion = prefersReducedMotion()
  const [hover, setHover] = useState(-1)
  const [focused, setFocused] = useState(-1)
  const [pinned, setPinned] = useState(-1)
  const current = hover >= 0 ? hover : focused >= 0 ? focused : pinned
  const staticMetrics = useMemo(() => {
    void language
    return deriveStaticContextBreakdownMetrics(usage, loading)
  }, [language, loading, usage])
  const chosen = current >= 0 ? staticMetrics.categories[current] : undefined
  const headline = chosen?.label ?? chatCopy.contextUsage
  const caption = chosen ? `${formatTokens(chosen.tokens)} tokens` : staticMetrics.defaultCaption
  const timeSec = reduceMotion ? 0 : DETAIL_MOTION_MS / 1000
  const handleBlur = useCallback((): void => setFocused(-1), [])
  const handleTogglePin = useCallback(
    (index: number): void => setPinned((prev) => (prev === index ? -1 : index)),
    []
  )

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape' && pinned >= 0) {
      event.stopPropagation()
      setPinned(-1)
      setHover(-1)
      setFocused(-1)
    }
  }

  return (
    <Box
      data-phi-context-breakdown-panel="true"
      onKeyDown={handleKeyDown}
      sx={{
        width: 'min(340px, calc(100vw - 40px))',
        maxWidth: 'calc(100vw - 40px)',
        p: '6px',
        borderRadius: '20px',
        bgcolor: 'transparent',
        color: 'text.primary',
        fontVariantNumeric: 'tabular-nums'
      }}
    >
      <ContextBreakdownHeader
        usage={usage}
        categories={staticMetrics.categories}
        activeIndex={current}
        headline={headline}
        caption={caption}
        usageSummary={staticMetrics.usageSummary}
        loading={loading}
        over={staticMetrics.over}
        onClose={onClose}
      />
      <ContextBreakdownList
        usage={usage}
        categories={staticMetrics.categories}
        barDenominator={staticMetrics.barDenominator}
        largestId={staticMetrics.largestId}
        freeTokens={staticMetrics.freeTokens}
        freePercent={staticMetrics.freePercent}
        over={staticMetrics.over}
        current={current}
        pinned={pinned}
        timeSec={timeSec}
        fallbackDetail={staticMetrics.presentation.detail}
        onHover={setHover}
        onFocus={setFocused}
        onBlur={handleBlur}
        onTogglePin={handleTogglePin}
      />
      {onCompact && (
        <ContextCompactButton
          compacting={compacting}
          disabled={compactDisabled}
          onCompact={onCompact}
        />
      )}
    </Box>
  )
}
