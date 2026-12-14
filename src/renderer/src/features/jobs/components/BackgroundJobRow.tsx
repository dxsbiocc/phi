import { jobsCopy } from '../lib/jobsCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { alpha, Box, IconButton, LinearProgress, Tooltip, type Theme } from '@mui/material'
import type { SystemStyleObject } from '@mui/system'

import { PhiIcons } from '../../../icons'
import { LabeledIconButton } from '../../../components/LabeledIconButton'
import { SidePanelCard } from '../../../components/SidePanelCard'
import type { UnifiedBackgroundJob } from '../lib/backgroundJobs'
import {
  backgroundJobVisualState,
  type BackgroundJobVisualState
} from '../lib/backgroundJobCategories'
import { BackgroundJobIcon } from './BackgroundJobIcon'
import { usePluginJobIcon } from '../hooks/pluginJobIcons'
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

export function jobRowStateSx(
  state: BackgroundJobVisualState
): (theme: Theme) => SystemStyleObject<Theme> {
  if (state === 'running') {
    return () => ({
      border: 'none',
      boxShadow: 'none',
      bgcolor: 'transparent',
      '&:hover': {
        bgcolor: 'action.hover',
        boxShadow: 'none'
      }
    })
  }
  if (state === 'error') {
    return (theme) => ({
      border: 'none',
      boxShadow: 'none',
      bgcolor: 'transparent',
      '& .MuiTypography-body2': {
        fontWeight: 500,
        color: 'text.secondary',
        textDecoration: 'line-through',
        textDecorationColor: alpha(
          theme.palette.text.secondary,
          theme.palette.mode === 'dark' ? 0.75 : 0.65
        )
      },
      '&:hover': {
        bgcolor: 'action.hover',
        boxShadow: 'none'
      }
    })
  }
  return () => ({
    border: 'none',
    boxShadow: 'none',
    bgcolor: 'transparent',
    '& .MuiTypography-body2': {
      fontWeight: 500,
      ...(state === 'cancelled' ? { color: 'text.secondary' } : null)
    },
    '&:hover': {
      bgcolor: 'action.hover',
      boxShadow: 'none'
    }
  })
}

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
export function BackgroundJobRow({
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

  const trailing = (
    <Box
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
      <Tooltip title={status.label}>
        <Box
          component="span"
          className="phi-job-status-icon"
          role="img"
          aria-label={status.label}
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
          {canStop ? (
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
                      : {
                          color: 'error.main',
                          bgcolor: alpha(theme.palette.error.main, 0.1)
                        }
                  })}
                >
                  <StopIcon size={13} />
                </IconButton>
              </span>
            </Tooltip>
          ) : onRetry && item.kind !== 'history' ? (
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
          ) : null}
        </Box>
      ) : null}
    </Box>
  )

  return (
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
      trailing={trailing}
      sx={[
        jobRowStateSx(visualState),
        ...(hasHoverAction
          ? [
              {
                '&:hover .phi-job-status-icon, &:focus-within .phi-job-status-icon': {
                  opacity: 0,
                  pointerEvents: 'none'
                },
                '&:hover .phi-job-hover-action, &:focus-within .phi-job-hover-action': {
                  opacity: 1,
                  pointerEvents: 'auto'
                }
              }
            ]
          : [])
      ]}
      footer={
        (item.kind === 'environment' || item.kind === 'upload') && item.active ? (
          <LinearProgress
            variant={percent === undefined ? 'indeterminate' : 'determinate'}
            value={percent ?? 0}
            aria-label={
              item.kind === 'upload'
                ? jobsCopy.fileUploadProgress
                : jobsCopy.environmentBuildProgress
            }
            sx={{ position: 'absolute', bottom: 0, left: 0, width: '100%', height: 2 }}
          />
        ) : null
      }
    />
  )
}
