import { Box, ButtonBase, IconButton, Paper, Typography } from '@mui/material'
import type { SxProps, Theme } from '@mui/material/styles'

import { PhiIcons } from '../../../icons'
import { GLASS_BACKDROP } from '../../../minimalTheme/tokens'
import { AnimatedList, AnimatedListItem } from './AnimatedList'
import type { BackgroundJobArrival } from '../hooks/useBackgroundJobArrivals'
import type { BackgroundJobDisplayItem } from '../lib/backgroundJobGroups'
import { jobOperation, jobTitle } from '../lib/backgroundJobLabels'
import { jobsCopy } from '../lib/jobsCopy'
import { BackgroundJobIcon } from './BackgroundJobIcon'
import { usePluginJobIcon } from '../hooks/pluginJobIcons'

const CloseIcon = PhiIcons.action.close

const ARRIVAL_PAPER_SX: SxProps<Theme> = (theme) => {
  const isDark = theme.palette.mode === 'dark'
  const base = isDark ? theme.palette.background.default : theme.palette.background.paper
  return {
    position: 'relative',
    mb: 0.75,
    borderRadius: 2,
    overflow: 'hidden',
    border: '1px solid',
    borderColor: isDark ? 'rgba(255, 255, 255, 0.24)' : 'rgba(255, 255, 255, 0.72)',
    backgroundImage: isDark
      ? 'linear-gradient(180deg, rgba(255, 255, 255, 0.08) 0%, rgba(255, 255, 255, 0.02) 100%)'
      : 'none',
    backgroundColor: isDark
      ? `color-mix(in srgb, color-mix(in srgb, var(--phi-workspace-bg-color, ${base}) 30%, #2B3646) 74%, transparent)`
      : `color-mix(in srgb, color-mix(in srgb, var(--phi-workspace-bg-color, ${base}) 28%, #ffffff) 68%, transparent)`,
    backdropFilter: GLASS_BACKDROP.medium,
    WebkitBackdropFilter: GLASS_BACKDROP.medium,
    boxShadow: isDark
      ? '0 0 0 0.5px rgba(0, 0, 0, 0.6), 0 16px 40px -6px rgba(0, 0, 0, 0.72), 0 6px 16px -2px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.22)'
      : '0 0 0 0.5px rgba(15, 23, 42, 0.08), 0 12px 32px -8px rgba(15, 23, 42, 0.16), 0 4px 10px -2px rgba(15, 23, 42, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.85)',
    '&:hover .phi-background-job-arrival-dismiss, &:focus-within .phi-background-job-arrival-dismiss':
      { opacity: 1 }
  }
}

const ARRIVAL_DISMISS_SX = {
  position: 'absolute',
  top: 4,
  right: 4,
  opacity: 0,
  transition: 'opacity 120ms ease',
  '&.Mui-focusVisible, &:focus-visible': { opacity: 1 }
} as const

export function ArrivalCard({
  item,
  phase,
  onOpen,
  onDismiss
}: {
  item: BackgroundJobDisplayItem
  phase: BackgroundJobArrival['phase']
  onOpen: () => void
  onDismiss: () => void
}): React.JSX.Element {
  const title = item.kind === 'workflow' ? item.title : jobTitle(item.job)
  const source = item.kind === 'workflow' ? jobsCopy.workflow : jobOperation(item.job)
  const pluginIcon = usePluginJobIcon(item.kind === 'workflow' ? '' : item.job.key)
  const status =
    phase === 'completed'
      ? jobsCopy.completed
      : phase === 'failed'
        ? jobsCopy.failed
        : jobsCopy.addedToBackgroundJobs
  return (
    <Paper elevation={5} sx={ARRIVAL_PAPER_SX}>
      <ButtonBase
        data-phi-background-job-arrival={item.key}
        onClick={onOpen}
        aria-label={jobsCopy.viewDetailsForValue(title)}
        sx={{ width: '100%', p: 1.25, gap: 1.25, textAlign: 'left', justifyContent: 'flex-start' }}
      >
        <BackgroundJobIcon
          kind={
            item.kind === 'workflow'
              ? 'wrapper'
              : item.job.kind === 'history'
                ? item.job.snapshot.sourceKind
                : item.job.kind
          }
          icon={pluginIcon}
          jobKey={item.kind === 'job' ? item.job.key : undefined}
          agentName={
            item.kind === 'job' &&
            (item.job.kind === 'agent' ||
              (item.job.kind === 'history' && item.job.snapshot.sourceKind === 'agent'))
              ? title
              : undefined
          }
        />
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }} noWrap title={title}>
            {title}
          </Typography>
          <Typography variant="caption" color="text.secondary" component="div" noWrap>
            {status} · {source}
          </Typography>
        </Box>
      </ButtonBase>
      {/* Kept outside ButtonBase: a button must not be nested inside another button. */}
      <IconButton
        className="phi-background-job-arrival-dismiss"
        data-phi-background-job-arrival-dismiss={item.key}
        size="small"
        aria-label={jobsCopy.close}
        onClick={onDismiss}
        sx={ARRIVAL_DISMISS_SX}
      >
        <CloseIcon fontSize="small" />
      </IconButton>
    </Paper>
  )
}

export function BackgroundJobArrivalList({
  arrivals,
  dismiss,
  onOpen
}: {
  arrivals: readonly BackgroundJobArrival[]
  dismiss: (key: string) => void
  onOpen: (item: BackgroundJobDisplayItem) => void
}): React.JSX.Element {
  return (
    <AnimatedList className="phi-background-job-arrival-list">
      {arrivals.map(({ item, phase }) => (
        <AnimatedListItem key={`${item.key}:${phase}`}>
          <ArrivalCard
            item={item}
            phase={phase}
            onOpen={() => {
              dismiss(item.key)
              onOpen(item)
            }}
            onDismiss={() => dismiss(item.key)}
          />
        </AnimatedListItem>
      ))}
    </AnimatedList>
  )
}
