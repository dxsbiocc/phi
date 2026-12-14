import { alpha, Box, ButtonBase, Collapse, Stack, Typography } from '@mui/material'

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
  const activeStep = workflow.jobs.find((job) => job.active)
  const activeStepName = activeStep
    ? activeStep.run.workflow?.step || activeStep.run.runName || activeStep.run.wrapper.shortId
    : undefined
  const waiting = workflow.active && !activeStep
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
      sx={{ mb: 0.5, minWidth: 0 }}
    >
      <ButtonBase
        onClick={onToggle}
        aria-expanded={expanded}
        aria-label={workflow.title}
        sx={[
          {
            width: '100%',
            minHeight: 40,
            px: 1,
            py: 0.5,
            gap: 1,
            borderRadius: 1.25,
            bgcolor: 'transparent',
            textAlign: 'left',
            justifyContent: 'flex-start',
            alignItems: 'center'
          },
          jobRowStateSx(visualState)
        ]}
      >
        <BackgroundJobIcon kind="wrapper" size={24} />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography
            variant="body2"
            sx={{ fontWeight: 600, fontSize: '0.82rem', lineHeight: 1.22, minWidth: 0 }}
            noWrap
            title={workflow.title}
          >
            {workflow.title}
          </Typography>
          <Stack
            direction="row"
            spacing={0.75}
            sx={{
              minWidth: 0,
              color: 'text.secondary',
              '& .MuiTypography-caption': { fontSize: '0.7rem', lineHeight: 1.2 }
            }}
          >
            {!expanded && activeStepName && (
              <Typography variant="caption" noWrap sx={{ color: 'primary.main', maxWidth: 110 }}>
                {activeStepName}
              </Typography>
            )}
            <Typography variant="caption" noWrap sx={{ flexShrink: 0 }}>
              {workflow.expectedSteps === undefined
                ? jobsCopy.workflowCompletedSteps(completed)
                : jobsCopy.workflowProgress(completed, workflow.expectedSteps)}
            </Typography>
            {failed > 0 && (
              <Typography variant="caption" sx={{ color: 'error.main', flexShrink: 0 }}>
                {jobsCopy.workflowFailed(failed)}
              </Typography>
            )}
            {onSlurm && (
              <Typography variant="caption" sx={{ flexShrink: 0 }}>
                {jobsCopy.workflowSlurm}
              </Typography>
            )}
            {waiting && (
              <Typography variant="caption" sx={{ flexShrink: 0 }}>
                {jobsCopy.workflowWaiting}
              </Typography>
            )}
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
          data-phi-background-workflow-tree="true"
          sx={{
            display: 'flex',
            flexDirection: 'column',
            pl: '32px'
          }}
        >
          {workflow.jobs.map((job, index) => {
            const isLast = index === workflow.jobs.length - 1
            return (
              <Box
                key={job.key}
                sx={(theme) => {
                  const lineColor = alpha(
                    theme.palette.text.secondary,
                    theme.palette.mode === 'dark' ? 0.28 : 0.24
                  )
                  return {
                    position: 'relative',
                    py: '1px',
                    ...(!isLast
                      ? {
                          '&::before': {
                            content: '""',
                            position: 'absolute',
                            left: '-12px',
                            top: 0,
                            bottom: 0,
                            width: '1px',
                            bgcolor: lineColor,
                            pointerEvents: 'none'
                          }
                        }
                      : null),
                    '&::after': {
                      content: '""',
                      position: 'absolute',
                      left: '-12px',
                      top: 0,
                      height: '50%',
                      width: '10px',
                      borderLeft: `1px solid ${lineColor}`,
                      borderBottom: `1px solid ${lineColor}`,
                      borderBottomLeftRadius: '6px',
                      pointerEvents: 'none'
                    }
                  }
                }}
              >
                {renderChild(job)}
              </Box>
            )
          })}
        </Box>
      </Collapse>
    </Box>
  )
}
