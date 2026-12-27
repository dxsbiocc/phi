import { memo, useState } from 'react'
import { jobsCopy } from '../lib/jobsCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { alpha, Box, IconButton, LinearProgress, Tooltip, type Theme } from '@mui/material'

import { PhiIcons } from '../../../icons'
import { ELEVATED_OVERLAY_SURFACE } from '../../../minimalTheme/tokens'
import { LabeledIconButton } from '../../../components/LabeledIconButton'
import { SidePanelCard } from '../../../components/SidePanelCard'
import type { UnifiedBackgroundJob } from '../lib/backgroundJobs'
import {
  backgroundJobVisualState,
  type BackgroundJobVisualState
} from '../lib/backgroundJobCategories'
import { BackgroundJobIcon } from './BackgroundJobIcon'
import { usePluginJobIcon } from '../hooks/pluginJobIcons'
import { jobRowStateSx } from '../lib/jobRowStyles'
import {
  canStopJob,
  jobPercent,
  jobStatus,
  jobSubtitle,
  jobTitle,
  stopAriaLabel,
  stopTooltip,
  JOB_TONE_COLOR
} from '../lib/backgroundJobLabels'

const StopIcon = PhiIcons.action.stop
const RunningIcon = PhiIcons.state.inProgress
const DoneIcon = PhiIcons.state.done
const ErrorIcon = PhiIcons.state.blocked
const CancelledIcon = PhiIcons.state.abandoned

export function JobStateIcon({ state }: { state: BackgroundJobVisualState }): React.JSX.Element {
  if (state === 'running') {
    return (
      <Box
        component="span"
        aria-hidden
        sx={{
          display: 'inline-flex',
          alignItems: 'center',
          '@keyframes phiJobSpin': {
            '0%': { transform: 'rotate(0deg)' },
            '100%': { transform: 'rotate(360deg)' }
          },
          animation: 'phiJobSpin 1.2s linear infinite',
          '@media (prefers-reduced-motion: reduce)': { animation: 'none' }
        }}
      >
        <RunningIcon size={14} />
      </Box>
    )
  }
  if (state === 'error') return <ErrorIcon size={14} aria-hidden />
  if (state === 'cancelled') return <CancelledIcon size={14} aria-hidden />
  return <DoneIcon size={14} aria-hidden />
}

/** One job in the list. The whole row opens its detail inside the panel. */
const JOB_ROW_HOVER_SX = {
  '&:hover .phi-job-status-icon, &:focus-within .phi-job-status-icon': {
    opacity: 0,
    pointerEvents: 'none'
  },
  '&:hover .phi-job-hover-action, &:focus-within .phi-job-hover-action': {
    opacity: 1,
    pointerEvents: 'auto'
  }
} as const

function JobRowHoverActionButton({
  item,
  canStop,
  busy,
  onStop,
  onRetry
}: {
  item: UnifiedBackgroundJob
  canStop: boolean
  busy: boolean
  onStop: (item: UnifiedBackgroundJob) => void
  onRetry?: (item: UnifiedBackgroundJob) => void
}): React.JSX.Element | null {
  if (canStop) {
    return (
      <Tooltip title={stopTooltip(item)}>
        <span>
          <IconButton
            size="small"
            aria-label={stopAriaLabel(item)}
            aria-disabled={busy || undefined}
            onClick={(event) => {
              event.stopPropagation()
              if (busy) return
              onStop(item)
            }}
            sx={(theme) => ({
              p: 0.3,
              color: 'text.secondary',
              opacity: busy ? 0.45 : 1,
              cursor: busy ? 'default' : 'pointer',
              '&:hover': busy
                ? undefined
                : { color: 'error.main', bgcolor: alpha(theme.palette.error.main, 0.1) }
            })}
          >
            <StopIcon size={13} />
          </IconButton>
        </span>
      </Tooltip>
    )
  }
  if (!onRetry || item.kind === 'history') return null
  return (
    <LabeledIconButton
      label={jobsCopy.retry}
      size="small"
      aria-disabled={busy || undefined}
      onClick={(event) => {
        event.stopPropagation()
        if (busy) return
        onRetry(item)
      }}
      sx={busy ? { opacity: 0.45, cursor: 'default' } : undefined}
    >
      <PhiIcons.action.refresh size={14} aria-hidden />
    </LabeledIconButton>
  )
}

function JobRowTrailing({
  item,
  visualState,
  statusLabel,
  statusColor,
  trailingSize,
  hasHoverAction,
  canStop,
  busy,
  onStop,
  onRetry,
  onHoverChange
}: {
  item: UnifiedBackgroundJob
  visualState: BackgroundJobVisualState
  statusLabel: string
  statusColor: string
  trailingSize: number
  hasHoverAction: boolean
  canStop: boolean
  busy: boolean
  onStop: (item: UnifiedBackgroundJob) => void
  onRetry?: (item: UnifiedBackgroundJob) => void
  onHoverChange?: (active: boolean) => void
}): React.JSX.Element {
  return (
    <Box
      onMouseEnter={onHoverChange ? () => onHoverChange(true) : undefined}
      onMouseLeave={onHoverChange ? () => onHoverChange(false) : undefined}
      onFocus={onHoverChange ? () => onHoverChange(true) : undefined}
      onBlur={onHoverChange ? () => onHoverChange(false) : undefined}
      sx={{
        position: 'relative',
        width: trailingSize,
        height: trailingSize,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0
      }}
    >
      <Tooltip title={statusLabel}>
        <Box
          component="span"
          className="phi-job-status-icon"
          role="img"
          aria-label={statusLabel}
          sx={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: statusColor,
            transition: 'opacity 140ms ease',
            '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
          }}
        >
          <JobStateIcon state={visualState} />
        </Box>
      </Tooltip>
      {hasHoverAction ? (
        <Box
          className="phi-job-hover-action"
          sx={{
            position: 'absolute',
            inset: 0,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            opacity: 0,
            pointerEvents: 'none',
            transition: 'opacity 140ms ease',
            '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
          }}
        >
          <JobRowHoverActionButton
            item={item}
            canStop={canStop}
            busy={busy}
            onStop={onStop}
            onRetry={onRetry}
          />
        </Box>
      ) : null}
    </Box>
  )
}

function JobRowProgressFooter({
  item,
  percent
}: {
  item: UnifiedBackgroundJob
  percent: number | undefined
}): React.JSX.Element | null {
  if (
    (item.kind !== 'environment' && item.kind !== 'upload' && item.kind !== 'plugin') ||
    !item.active
  ) {
    return null
  }
  return (
    <LinearProgress
      variant={percent === undefined ? 'indeterminate' : 'determinate'}
      value={percent ?? 0}
      aria-label={
        item.kind === 'upload'
          ? jobsCopy.fileUploadProgress
          : item.kind === 'plugin'
            ? jobsCopy.pluginInstallProgress
            : jobsCopy.environmentBuildProgress
      }
      sx={PROGRESS_FOOTER_SX}
    />
  )
}

const PROGRESS_FOOTER_SX = {
  position: 'absolute',
  bottom: 0,
  left: 0,
  width: '100%',
  height: 2
} as const

const SHELL_COMMAND_CODE_SX = {
  display: 'block',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  fontSize: '0.74rem',
  lineHeight: 1.45,
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word'
} as const

const SHELL_COMMAND_TOOLTIP_SLOT_PROPS = {
  tooltip: {
    sx: (theme: Theme) => ({
      maxWidth: 440,
      px: 1.25,
      py: 0.9,
      borderRadius: 1.5,
      border: 1,
      borderColor: theme.palette.mode === 'dark' ? alpha('#FFFFFF', 0.14) : 'divider',
      bgcolor:
        theme.palette.mode === 'dark' ? ELEVATED_OVERLAY_SURFACE.dark.solidBg : 'background.paper',
      color: theme.palette.mode === 'dark' ? ELEVATED_OVERLAY_SURFACE.dark.text : 'text.primary',
      boxShadow:
        theme.palette.mode === 'dark'
          ? ELEVATED_OVERLAY_SURFACE.dark.shadow
          : '0 8px 24px rgba(15, 23, 42, 0.14)'
    })
  }
} as const

const TOOLTIP_CARD_WRAP_SX = { minWidth: 0 } as const

export const BackgroundJobRow = memo(function BackgroundJobRow({
  item,
  busy,
  compact = false,
  onOpen,
  onStop,
  onRetry
}: {
  item: UnifiedBackgroundJob
  busy: boolean
  /** Compact row height for tighter lists. */
  compact?: boolean
  onOpen: (item: UnifiedBackgroundJob) => void
  onStop: (item: UnifiedBackgroundJob) => void
  onRetry?: (item: UnifiedBackgroundJob) => void
}): React.JSX.Element {
  useUiLanguage()
  const [suppressCommandTooltip, setSuppressCommandTooltip] = useState(false)
  const title = jobTitle(item)
  const status = jobStatus(item)
  const subtitle = jobSubtitle(item)
  const pluginIcon = usePluginJobIcon(item.key)
  const percent = jobPercent(item)
  const canStop = canStopJob(item)
  const canRetryJob = Boolean(onRetry && item.kind !== 'history')
  const hasHoverAction = canStop || canRetryJob
  const kind = item.kind === 'history' ? item.snapshot.sourceKind : item.kind
  const visualState = backgroundJobVisualState(item)
  const statusColor = visualState === 'running' ? 'primary.main' : JOB_TONE_COLOR[status.tone]
  const trailingSize = compact ? 22 : 24

  const shellCommandTooltip = item.kind === 'shell' ? item.run.command.trim() : ''

  const trailing = (
    <JobRowTrailing
      item={item}
      visualState={visualState}
      statusLabel={status.label}
      statusColor={statusColor}
      trailingSize={trailingSize}
      hasHoverAction={hasHoverAction}
      canStop={canStop}
      busy={busy}
      onStop={onStop}
      onRetry={onRetry}
      onHoverChange={shellCommandTooltip ? setSuppressCommandTooltip : undefined}
    />
  )

  const card = (
    <SidePanelCard
      role="button"
      tabIndex={0}
      aria-label={jobsCopy.viewDetailsForValue(title)}
      data-phi-background-job={item.key}
      data-phi-background-job-state={visualState}
      onClick={() => onOpen(item)}
      onKeyDown={(event) => {
        if (event.currentTarget !== event.target) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen(item)
        }
      }}
      icon={
        <BackgroundJobIcon
          kind={kind}
          icon={pluginIcon}
          jobKey={item.key}
          agentName={kind === 'agent' ? title : undefined}
          size={compact ? 20 : 24}
        />
      }
      title={title}
      subtitle={subtitle}
      compact={compact}
      disableTitleTooltip={Boolean(shellCommandTooltip)}
      trailing={trailing}
      sx={[jobRowStateSx(visualState), ...(hasHoverAction ? [JOB_ROW_HOVER_SX] : [])]}
      footer={<JobRowProgressFooter item={item} percent={percent} />}
    />
  )

  if (!shellCommandTooltip) return card

  return (
    <Tooltip
      open={suppressCommandTooltip ? false : undefined}
      title={
        <Box component="code" sx={SHELL_COMMAND_CODE_SX}>
          {shellCommandTooltip}
        </Box>
      }
      placement="left"
      enterDelay={350}
      enterNextDelay={150}
      slotProps={SHELL_COMMAND_TOOLTIP_SLOT_PROPS}
    >
      <Box sx={TOOLTIP_CARD_WRAP_SX}>{card}</Box>
    </Tooltip>
  )
})
