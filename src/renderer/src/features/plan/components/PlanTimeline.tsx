import { Box, Collapse, IconButton, Typography } from '@mui/material'
import { alpha, useTheme, type Theme } from '@mui/material/styles'
import { useMediaQuery } from '@mui/material'
import * as ReactModule from 'react'
import { useCallback, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'

import { PhiIcons } from '../../../icons'
import { useUiLanguage } from '../../../lib/i18n'
import { planCopy } from '../lib/planCopy'
import { FacetBloomLoader } from './FacetBloomLoader'

const safeMemo: typeof ReactModule.memo =
  typeof ReactModule.memo === 'function'
    ? ReactModule.memo
    : (((component: unknown) => component) as typeof ReactModule.memo)

export type PlanTimelineTone = 'success' | 'active' | 'error' | 'warning' | 'pending' | 'neutral'

const SPIN = 'phi-plan-spin 0.9s linear infinite'
const ENTER = 'phi-plan-step-in 0.45s ease both'

function toneColors(theme: Theme, tone: PlanTimelineTone): { background: string; color: string } {
  if (tone === 'success') {
    return {
      background: alpha(theme.palette.success.main, 0.16),
      color: theme.palette.success.main
    }
  }
  if (tone === 'active') {
    return {
      background: alpha(theme.palette.primary.main, 0.14),
      color: theme.palette.primary.main
    }
  }
  if (tone === 'error') {
    return {
      background: alpha(theme.palette.error.main, 0.14),
      color: theme.palette.error.main
    }
  }
  if (tone === 'warning') {
    return {
      background: alpha(theme.palette.warning.main, 0.16),
      color: theme.palette.warning.main
    }
  }
  if (tone === 'pending') {
    return { background: theme.palette.action.hover, color: theme.palette.text.disabled }
  }
  return { background: theme.palette.action.selected, color: theme.palette.text.secondary }
}

export const PlanTimelineIcon = safeMemo(function PlanTimelineIcon({
  tone,
  spinning = false,
  icon,
  label,
  mark
}: {
  tone: PlanTimelineTone
  spinning?: boolean
  icon?: ReactNode
  label?: string
  mark?: string
}): React.JSX.Element {
  const Icon =
    tone === 'success'
      ? PhiIcons.state.check
      : tone === 'active'
        ? PhiIcons.state.inProgress
        : tone === 'error'
          ? PhiIcons.state.warning
          : tone === 'warning'
            ? PhiIcons.state.interrupted
            : tone === 'pending'
              ? PhiIcons.state.draft
              : PhiIcons.state.pending
  return (
    <Box
      aria-hidden={label ? undefined : true}
      role={label ? 'img' : undefined}
      aria-label={label}
      data-phi-step-mark={mark}
      sx={(theme) => {
        const colors = toneColors(theme, tone)
        return {
          position: 'relative',
          zIndex: 1,
          flex: 'none',
          width: 24,
          height: 24,
          mt: 0.25,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: '50%',
          bgcolor: colors.background,
          color: colors.color,
          boxShadow: `0 0 0 4px ${theme.palette.background.paper}`,
          '@keyframes phi-plan-spin': { to: { transform: 'rotate(360deg)' } },
          '& .phi-plan-spin-icon': spinning
            ? {
                animation: SPIN,
                '@media (prefers-reduced-motion: reduce)': { animation: 'none' }
              }
            : undefined
        }
      }}
    >
      {icon ?? (
        <Icon aria-hidden className={spinning ? 'phi-plan-spin-icon' : undefined} size={14} />
      )}
    </Box>
  )
})

const PlanTimelineConnector = safeMemo(function PlanTimelineConnector(): React.JSX.Element {
  return (
    <Box
      aria-hidden
      sx={{
        position: 'absolute',
        left: '11px',
        top: 28,
        bottom: -6,
        width: '2px',
        bgcolor: 'divider',
        zIndex: 0
      }}
    />
  )
})

const PlanTimelineStepTitle = safeMemo(function PlanTimelineStepTitle({
  title,
  titleEnd,
  meta,
  interactive,
  expanded,
  onToggle,
  toggleLabel
}: {
  title: string
  titleEnd?: ReactNode
  meta?: ReactNode
  interactive: boolean
  expanded?: boolean
  onToggle?: () => void
  toggleLabel?: string
}): React.JSX.Element {
  const ToggleIcon = expanded ? PhiIcons.action.collapse : PhiIcons.action.expand
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      onToggle?.()
    },
    [onToggle]
  )
  return (
    <Box
      role={interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-expanded={interactive ? expanded : undefined}
      aria-label={toggleLabel}
      onClick={interactive ? onToggle : undefined}
      onKeyDown={interactive ? handleKeyDown : undefined}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        flex: 1,
        minWidth: 0,
        maxWidth: '100%',
        px: 0.5,
        py: 0.25,
        borderRadius: 1,
        cursor: interactive ? 'pointer' : 'default',
        '&:hover': interactive ? { bgcolor: 'action.hover' } : undefined
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, flex: 1 }}>
        <Typography variant="body2" noWrap sx={{ minWidth: 0, fontWeight: 650 }}>
          {title}
        </Typography>
        {titleEnd ? <Box sx={{ flex: 'none', display: 'inline-flex' }}>{titleEnd}</Box> : null}
      </Box>
      {meta ? (
        <Box sx={{ flex: '0 1 auto', minWidth: 0, display: 'flex', alignItems: 'center' }}>
          {meta}
        </Box>
      ) : null}
      {interactive ? <ToggleIcon size={16} aria-hidden /> : null}
    </Box>
  )
})

const PlanTimelineStepBody = safeMemo(function PlanTimelineStepBody({
  interactive,
  expanded,
  reduceMotion,
  children
}: {
  interactive: boolean
  expanded?: boolean
  reduceMotion: boolean
  children?: ReactNode
}): React.JSX.Element | null {
  if (!children) return null
  if (!interactive) {
    return <Box sx={{ px: 0.5, minWidth: 0, maxWidth: '100%' }}>{children}</Box>
  }
  return (
    <Collapse
      in={expanded}
      timeout={reduceMotion ? 0 : 280}
      unmountOnExit={false}
      sx={{
        minWidth: 0,
        '& .MuiCollapse-wrapper, & .MuiCollapse-wrapperInner': { minWidth: 0 }
      }}
    >
      <Box sx={{ pt: 0.75, px: 0.5, minWidth: 0, maxWidth: '100%' }}>{children}</Box>
    </Collapse>
  )
})

type PlanTimelineStepProps = {
  isLast: boolean
  tone: PlanTimelineTone
  index: number
  dimmed?: boolean
  icon?: ReactNode
  iconLabel?: string
  mark?: string
  title: string
  titleEnd?: ReactNode
  meta?: ReactNode
  trailingAction?: ReactNode
  expanded?: boolean
  onToggle?: () => void
  toggleLabel?: string
  children?: ReactNode
}

export const PlanTimelineStep = safeMemo(function PlanTimelineStep({
  isLast,
  tone,
  index,
  dimmed = false,
  icon,
  iconLabel,
  mark,
  title,
  titleEnd,
  meta,
  trailingAction,
  expanded,
  onToggle,
  toggleLabel,
  children
}: PlanTimelineStepProps): React.JSX.Element {
  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
  const interactive = Boolean(onToggle && children)
  return (
    <Box sx={{ opacity: dimmed ? 0.62 : 1, minWidth: 0 }}>
      <Box
        sx={{
          position: 'relative',
          display: 'flex',
          gap: 1,
          minWidth: 0,
          animation: reduceMotion ? 'none' : ENTER,
          animationDelay: reduceMotion ? undefined : `${index * 70}ms`,
          '@keyframes phi-plan-step-in': {
            from: { opacity: 0, transform: 'translateY(-6px)' },
            to: { opacity: 1, transform: 'none' }
          },
          '@media (prefers-reduced-motion: reduce)': { animation: 'none' }
        }}
      >
        {isLast ? null : <PlanTimelineConnector />}
        <PlanTimelineIcon
          tone={tone}
          spinning={tone === 'active' && !icon}
          icon={icon}
          label={iconLabel}
          mark={mark}
        />
        <Box sx={{ flex: 1, minWidth: 0, pb: isLast ? 0 : 2 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
            <PlanTimelineStepTitle
              title={title}
              titleEnd={titleEnd}
              meta={meta}
              interactive={interactive}
              expanded={expanded}
              onToggle={onToggle}
              toggleLabel={toggleLabel}
            />
            {trailingAction ? (
              <Box sx={{ flex: 'none', display: 'inline-flex', alignItems: 'center' }}>
                {trailingAction}
              </Box>
            ) : null}
          </Box>
          <PlanTimelineStepBody
            interactive={interactive}
            expanded={expanded}
            reduceMotion={reduceMotion}
          >
            {children}
          </PlanTimelineStepBody>
        </Box>
      </Box>
    </Box>
  )
})

const PlanTimelineHeaderIcon = safeMemo(function PlanTimelineHeaderIcon({
  tone,
  icon
}: {
  tone: PlanTimelineTone
  icon?: ReactNode
}): React.JSX.Element {
  const theme = useTheme()
  useUiLanguage()
  if (tone !== 'active') return <PlanTimelineIcon tone={tone} icon={icon} />
  return (
    <Box
      sx={{
        flex: 'none',
        width: 24,
        height: 24,
        mt: 0.25,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center'
      }}
    >
      <FacetBloomLoader
        size={24}
        accent={theme.palette.primary.main}
        label={planCopy.runStatus('running')}
      />
    </Box>
  )
})

const HEADER_TRAILING_HOVER_SX = {
  '& [data-phi-plan-header-actions="true"]': {
    opacity: 0,
    pointerEvents: 'none',
    transition: 'opacity 120ms ease',
    '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
  },
  '&:hover [data-phi-plan-header-actions="true"], & [data-phi-plan-header-actions="true"]:has(:focus-visible)':
    {
      opacity: 1,
      pointerEvents: 'auto'
    },
  '@media (hover: none)': {
    '& [data-phi-plan-header-actions="true"]': {
      opacity: 1,
      pointerEvents: 'auto'
    }
  }
} as const

function stopHeaderActionClick(event: MouseEvent<HTMLElement>): void {
  event.stopPropagation()
}

export const PlanTimelineHeader = safeMemo(function PlanTimelineHeader({
  tone,
  title,
  subtitle,
  expanded,
  expandLabel,
  onToggle,
  trailing,
  icon
}: {
  tone: PlanTimelineTone
  /** Overrides the tone's default symbol, e.g. a stop square for a stopped run. */
  icon?: ReactNode
  title: string
  subtitle?: ReactNode
  expanded?: boolean
  expandLabel?: string
  onToggle?: () => void
  trailing?: ReactNode
}): React.JSX.Element {
  const handleToggleButton = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation()
      onToggle?.()
    },
    [onToggle]
  )
  return (
    <Box
      onClick={onToggle}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1.25,
        px: 1.75,
        py: 1.35,
        cursor: onToggle ? 'pointer' : 'default',
        bgcolor: expanded ? 'action.hover' : 'transparent',
        borderBottom: expanded ? 1 : 0,
        borderColor: 'divider',
        '&:hover': onToggle ? { bgcolor: 'action.hover' } : undefined,
        ...(trailing ? HEADER_TRAILING_HOVER_SX : null)
      }}
    >
      <PlanTimelineHeaderIcon tone={tone} icon={icon} />
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography variant="subtitle2" noWrap title={title} sx={{ fontWeight: 700 }}>
          {title}
        </Typography>
        {subtitle ? (
          <Typography variant="caption" color="text.secondary" component="div">
            {subtitle}
          </Typography>
        ) : null}
      </Box>
      {trailing ? (
        <Box
          data-phi-plan-header-actions="true"
          onClick={stopHeaderActionClick}
          sx={{ display: 'flex', flexShrink: 0 }}
        >
          {trailing}
        </Box>
      ) : null}
      {onToggle ? (
        <IconButton
          size="small"
          aria-label={expandLabel}
          onClick={handleToggleButton}
          sx={{ color: 'text.secondary', flexShrink: 0 }}
        >
          {expanded ? (
            <PhiIcons.action.collapse size={18} aria-hidden />
          ) : (
            <PhiIcons.action.expand size={18} aria-hidden />
          )}
        </IconButton>
      ) : null}
    </Box>
  )
})
