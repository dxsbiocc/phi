import { jobsCopy } from '../lib/jobsCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { alpha, Box, IconButton, LinearProgress, Stack, Tooltip, type Theme } from '@mui/material'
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
    return (theme) => {
      const dark = theme.palette.mode === 'dark'
      return {
        position: 'relative',
        overflow: 'hidden',
        bgcolor: alpha(theme.palette.primary.main, dark ? 0.12 : 0.055),
        borderColor: alpha(theme.palette.primary.main, dark ? 0.34 : 0.24),
        '&::before': {
          content: '""',
          position: 'absolute',
          left: 0,
          top: 0,
          bottom: 0,
          width: 3,
          bgcolor: theme.palette.primary.main,
          pointerEvents: 'none'
        },
        '&:hover': {
          bgcolor: alpha(theme.palette.primary.main, dark ? 0.17 : 0.085),
          borderColor: alpha(theme.palette.primary.main, dark ? 0.48 : 0.36)
        }
      }
    }
  }
  if (state === 'error') {
    return (theme) => {
      const dark = theme.palette.mode === 'dark'
      return {
        position: 'relative',
        overflow: 'hidden',
        bgcolor: alpha(theme.palette.error.main, dark ? 0.12 : 0.05),
        borderColor: alpha(theme.palette.error.main, dark ? 0.36 : 0.28),
        '&::before': {
          content: '""',
          position: 'absolute',
          left: 0,
          top: 0,
          bottom: 0,
          width: 3,
          bgcolor: theme.palette.error.main,
          pointerEvents: 'none'
        },
        '&:hover': {
          bgcolor: alpha(theme.palette.error.main, dark ? 0.17 : 0.085),
          borderColor: alpha(theme.palette.error.main, dark ? 0.5 : 0.4)
        }
      }
    }
  }
  return (theme) => ({
    bgcolor: 'transparent',
    borderColor: alpha(theme.palette.divider, 0.8),
    boxShadow: 'none',
    '& .MuiTypography-body2': {
      fontWeight: 500,
      ...(state === 'cancelled' ? { color: 'text.secondary' } : null)
    },
    '&:hover': {
      bgcolor: 'action.hover',
      borderColor: 'divider'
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
        <RunningIcon size={13} />
      </Box>
    )
  }
  if (state === 'error') return <ErrorIcon size={14} aria-hidden />
  if (state === 'cancelled') return <CancelledIcon size={13} aria-hidden />
  return <DoneIcon size={13} aria-hidden />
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
  nowMs: number
  busy: boolean
  /** Workflow steps show the tool name and status, without the source line. */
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
  const kind = item.kind === 'history' ? item.snapshot.sourceKind : item.kind
  const visualState = backgroundJobVisualState(item)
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
      icon={<BackgroundJobIcon kind={kind} icon={pluginIcon} jobKey={item.key} />}
      title={title}
      status={status.label}
      statusIcon={<JobStateIcon state={visualState} />}
      statusColor={visualState === 'running' ? 'primary.main' : JOB_TONE_COLOR[status.tone]}
      subtitle={subtitle}
      compact={compact}
      reserveActionSpace={canStop || canRetryJob}
      sx={jobRowStateSx(visualState)}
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
      actions={
        canStop || canRetryJob ? (
          <Stack
            direction="row"
            spacing={0.25}
            sx={{
              position: 'absolute',
              right: 5,
              ...(compact ? { top: '50%', transform: 'translateY(-50%)' } : { bottom: 2 })
            }}
          >
            {onRetry && item.kind !== 'history' && (
              <LabeledIconButton
                label={jobsCopy.retry}
                size="small"
                disabled={busy}
                onClick={(event) => {
                  event.stopPropagation()
                  onRetry(item)
                }}
              >
                <PhiIcons.action.refresh size={15} aria-hidden />
              </LabeledIconButton>
            )}
            {canStop && (
              <Tooltip title={stopTooltip(item)}>
                <span>
                  <IconButton
                    size="small"
                    aria-label={stopAriaLabel(item)}
                    disabled={busy}
                    onClick={(event) => {
                      event.stopPropagation()
                      onStop(item)
                    }}
                  >
                    <StopIcon size={15} />
                  </IconButton>
                </span>
              </Tooltip>
            )}
          </Stack>
        ) : null
      }
    />
  )
}
