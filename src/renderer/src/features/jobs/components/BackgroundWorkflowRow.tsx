import { Box, ButtonBase, Collapse, Stack, Typography } from '@mui/material'

import { useUiLanguage } from '../../../lib/i18n'
import { PhiIcons } from '../../../icons'
import { displayItemVisualState } from '../lib/backgroundJobCategories'
import { workflowStepCounts, type BackgroundJobDisplayItem } from '../lib/backgroundJobGroups'
import { jobsCopy } from '../lib/jobsCopy'
import { BackgroundJobIcon } from './BackgroundJobIcon'
import { JobStateIcon, jobRowStateSx } from './BackgroundJobRow'

type Workflow = Extract<BackgroundJobDisplayItem, { kind: 'workflow' }>

export function BackgroundWorkflowRow({
  workflow,
  expanded,
  onToggle,
  renderChild
}: {
  workflow: Workflow
  expanded: boolean
  onToggle: () => void
  renderChild: (job: Workflow['jobs'][number]) => React.ReactNode
}): React.JSX.Element {
  useUiLanguage()
  const { completed, failed } = workflowStepCounts(workflow.jobs)
  const onSlurm = workflow.jobs.some((job) =>
    ['slurm', 'slurm-controller'].includes(job.run.executor)
  )
  const waiting = workflow.active && !workflow.jobs.some((job) => job.active)
  const visualState = displayItemVisualState(workflow)
  const stateColor =
    visualState === 'running'
      ? 'primary.main'
      : visualState === 'error'
        ? 'error.main'
        : visualState === 'cancelled'
          ? 'text.disabled'
          : 'success.main'
  const ToggleIcon = expanded ? PhiIcons.action.collapse : PhiIcons.action.expand
  return (
    <Box
      data-phi-background-workflow={workflow.key}
      data-phi-background-workflow-state={visualState}
      sx={{ mb: 0.6, minWidth: 0 }}
    >
      <ButtonBase
        onClick={onToggle}
        aria-expanded={expanded}
        aria-label={workflow.title}
        sx={[
          {
            width: '100%',
            minHeight: 48,
            px: 1,
            py: 0.65,
            gap: 1,
            border: 1,
            borderColor: 'divider',
            borderRadius: 1.25,
            bgcolor: 'background.paper',
            textAlign: 'left',
            justifyContent: 'flex-start',
            alignItems: 'center'
          },
          jobRowStateSx(visualState)
        ]}
      >
        <BackgroundJobIcon kind="wrapper" size={28} />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography
            variant="body2"
            sx={{ fontWeight: 600, fontSize: '0.84rem', lineHeight: 1.3, minWidth: 0 }}
            noWrap
            title={workflow.title}
          >
            {workflow.title}
          </Typography>
          <Stack
            direction="row"
            spacing={0.75}
            sx={{ minWidth: 0, color: 'text.secondary', '& .MuiTypography-caption': { fontSize: '0.72rem', lineHeight: 1.25 } }}
          >
            <Typography variant="caption" noWrap>
              {workflow.expectedSteps === undefined
                ? jobsCopy.workflowCompletedSteps(completed)
                : jobsCopy.workflowProgress(completed, workflow.expectedSteps)}
            </Typography>
            {failed > 0 && (
              <Typography variant="caption" color="error.main">
                {jobsCopy.workflowFailed(failed)}
              </Typography>
            )}
            {onSlurm && <Typography variant="caption">{jobsCopy.workflowSlurm}</Typography>}
            {waiting && <Typography variant="caption">{jobsCopy.workflowWaiting}</Typography>}
          </Stack>
        </Box>
        <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', flexShrink: 0 }}>
          <Box
            sx={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: stateColor
            }}
          >
            <JobStateIcon state={visualState} />
          </Box>
          <ToggleIcon size={15} />
        </Stack>
      </ButtonBase>
      <Collapse in={expanded} unmountOnExit>
        <Box
          sx={{
            display: 'flex',
            flexDirection: 'column',
            gap: 0.5,
            mt: 0.5,
            ml: 2.25,
            pl: 1.25,
            borderLeft: 1,
            borderColor: 'divider'
          }}
        >
          {workflow.jobs.map((job) => (
            <Box key={job.key}>{renderChild(job)}</Box>
          ))}
        </Box>
      </Collapse>
    </Box>
  )
}
